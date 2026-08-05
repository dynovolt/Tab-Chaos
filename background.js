/**
 * Tab Chaos - Background Service Worker (Manifest V3)
 * Tracks tab lifecycle events, categorizes tab URLs, calculates active duration,
 * detects Overheaters/Gremlins/Tab Squeeze, applies Group Shelter modifiers,
 * and hosts the game points loop engine using chrome.alarms.
 */

// Initialize storage state and points alarm on installation
chrome.runtime.onInstalled.addListener(async () => {
  console.log("Tab Chaos extension installed.");
  
  // Set default configurations if not already set (prevents race condition / data wipe)
  const data = await chrome.storage.local.get([
    "overheatThresholdMs", "gremlinThresholdMs", "gameState", "tabMetadata"
  ]);
  
  const updates = {};
  if (data.overheatThresholdMs === undefined) updates.overheatThresholdMs = 10 * 60 * 1000; // 10 minutes
  if (data.gremlinThresholdMs === undefined) updates.gremlinThresholdMs = 15 * 60 * 1000; // 15 minutes
  if (data.gameState === undefined) {
    updates.gameState = {
      points: 100,
      lastEvaluatedAt: Date.now(),
      isTabCrush: false
    };
  }
  if (data.tabMetadata === undefined) {
    updates.tabMetadata = {};
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.local.set(updates);
  }

  // Setup periodic points engine alarm (runs every 1 minute)
  chrome.alarms.create("pointsEngineAlarm", { periodInMinutes: 1 });

  // Reconcile open tabs immediately on install
  await initializeOpenTabsMetadata();
});

// Run initialization on browser startup to reconcile open tabs
chrome.runtime.onStartup.addListener(initializeOpenTabsMetadata);

// Listener for points evaluation alarm
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "pointsEngineAlarm") {
    evaluatePointsLoop();
  }
});

// Listener for runtime messages from popup, background, or content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("Background received message:", message);

  if (message.action === "autoGroup") {
    handleAutoGroup(sendResponse);
    return true; // Keep message channel open
  }

  if (message.action === "sortTabs") {
    handleSortTabs(message.criteria, sendResponse);
    return true;
  }

  if (message.action === "ungroupAll") {
    handleUngroupAll(sendResponse);
    return true;
  }

  if (message.action === "getGameStatus") {
    handleGetGameStatus(sendResponse);
    return true; // Keep message channel open
  }

  if (message.action === "mergeDuplicates") {
    handleMergeDuplicates(sendResponse);
    return true;
  }

  if (message.action === "snoozeHeavy") {
    handleSnoozeHeavy(sendResponse);
    return true;
  }

  if (message.action === "getCurrentTabStatus") {
    handleGetCurrentTabStatus(sender, sendResponse);
    return true;
  }

  // Fallback
  sendResponse({ status: "ignored" });
});

/* ==========================================================================
   Tab Event Listeners & State Tracking
   ========================================================================== */

// 1. Tab Created
chrome.tabs.onCreated.addListener(async (tab) => {
  try {
    const data = await chrome.storage.local.get("tabMetadata");
    const metadata = data.tabMetadata || {};
    
    // Check if the current window is active/focused to establish initial activation state
    let isCurrentlyActive = false;
    if (tab.active) {
      try {
        const window = await chrome.windows.get(tab.windowId);
        isCurrentlyActive = window.focused;
      } catch (e) {
        // Fallback
      }
    }
    
    const now = Date.now();
    metadata[tab.id] = {
      id: tab.id,
      url: tab.url || "",
      title: tab.title || "New Tab",
      category: classifyUrl(tab.url),
      createdAt: now,
      lastTouchedAt: now,
      activeDuration: 0,
      lastActivatedAt: isCurrentlyActive ? now : null,
      isOverheating: false,
      isGremlin: false,
      groupId: tab.groupId || -1
    };
    
    await chrome.storage.local.set({ tabMetadata: metadata });
  } catch (err) {
    console.error("Error in onCreated listener:", err);
  }
});

// 2. Tab Updated (handles URL loading, title loading, navigation transitions)
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  try {
    const data = await chrome.storage.local.get("tabMetadata");
    const metadata = data.tabMetadata || {};
    const now = Date.now();
    
    // Initialize if missing (e.g. extension was loaded after tab existed)
    if (!metadata[tabId]) {
      metadata[tabId] = {
        id: tab.id,
        url: tab.url || "",
        title: tab.title || "New Tab",
        category: classifyUrl(tab.url),
        createdAt: now,
        lastTouchedAt: now,
        activeDuration: 0,
        lastActivatedAt: null,
        isOverheating: false,
        isGremlin: false,
        groupId: tab.groupId || -1
      };
    }

    // Apply URL change and re-evaluate category
    if (changeInfo.url !== undefined) {
      metadata[tabId].url = changeInfo.url;
      metadata[tabId].category = classifyUrl(changeInfo.url);
      metadata[tabId].lastTouchedAt = now;
    }
    
    // Apply Title change
    if (changeInfo.title !== undefined) {
      metadata[tabId].title = changeInfo.title;
      metadata[tabId].lastTouchedAt = now;
    }

    // Sync group association
    if (tab.groupId !== undefined) {
      metadata[tabId].groupId = tab.groupId;
    }
    
    await chrome.storage.local.set({ tabMetadata: metadata });
  } catch (err) {
    console.error("Error in onUpdated listener:", err);
  }
});

// 3. Tab Removed (handles tab closures and duration finalization)
chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
  try {
    const data = await chrome.storage.local.get("tabMetadata");
    const metadata = data.tabMetadata || {};
    
    if (metadata[tabId]) {
      const tabData = metadata[tabId];
      // Finalize active focus duration if it was active
      if (tabData.lastActivatedAt) {
        const elapsed = Date.now() - tabData.lastActivatedAt;
        tabData.activeDuration += elapsed;
      }
      
      console.log(`Tab closed: "${tabData.title}". Active focus duration: ${tabData.activeDuration}ms`);
      
      // Delete from storage
      delete metadata[tabId];
      await chrome.storage.local.set({ tabMetadata: metadata });
    }
  } catch (err) {
    console.error("Error in onRemoved listener:", err);
  }
});

// 4. Tab Activated (tracks switching between tabs in the same window)
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const now = Date.now();
    const data = await chrome.storage.local.get("tabMetadata");
    const metadata = data.tabMetadata || {};
    
    // Pause duration calculation on previous active tab
    for (const id in metadata) {
      if (metadata[id].lastActivatedAt) {
        const elapsed = now - metadata[id].lastActivatedAt;
        metadata[id].activeDuration += elapsed;
        metadata[id].lastActivatedAt = null;
      }
    }
    
    // Start duration logging on new tab if window is currently focused
    const tab = await chrome.tabs.get(activeInfo.tabId);
    const window = await chrome.windows.get(tab.windowId);
    
    if (metadata[activeInfo.tabId]) {
      metadata[activeInfo.tabId].lastActivatedAt = window.focused ? now : null;
      metadata[activeInfo.tabId].lastTouchedAt = now;
      metadata[activeInfo.tabId].groupId = tab.groupId || -1;
    } else {
      metadata[activeInfo.tabId] = {
        id: activeInfo.tabId,
        url: tab.url || "",
        title: tab.title || "Active Tab",
        category: classifyUrl(tab.url),
        createdAt: now,
        lastTouchedAt: now,
        activeDuration: 0,
        lastActivatedAt: window.focused ? now : null,
        isOverheating: false,
        isGremlin: false,
        groupId: tab.groupId || -1
      };
    }
    
    await chrome.storage.local.set({ tabMetadata: metadata });

    // Notify the newly active tab that it is touched (no longer a gremlin)
    chrome.tabs.sendMessage(activeInfo.tabId, {
      action: "tabStatusUpdated",
      isOverheating: !!metadata[activeInfo.tabId]?.isOverheating,
      isGremlin: false
    }).catch(() => {});
  } catch (err) {
    console.error("Error in onActivated listener:", err);
  }
});

// 5. Window Focus Changed (handles chrome app focus changes, backgrounding)
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  try {
    const now = Date.now();
    const data = await chrome.storage.local.get("tabMetadata");
    const metadata = data.tabMetadata || {};
    
    if (windowId === chrome.windows.WINDOW_ID_NONE) {
      // Browser lost focus: Pause active accumulation for all tabs
      for (const id in metadata) {
        if (metadata[id].lastActivatedAt) {
          const elapsed = now - metadata[id].lastActivatedAt;
          metadata[id].activeDuration += elapsed;
          metadata[id].lastActivatedAt = null;
        }
      }
    } else {
      // Gained focus: Resume active focus tracking on the window's active tab
      const tabs = await chrome.tabs.query({ windowId: windowId, active: true });
      if (tabs.length > 0) {
        const activeTab = tabs[0];
        
        // Ensure other active timers are paused (sanitization check)
        for (const id in metadata) {
          if (metadata[id].lastActivatedAt) {
            const elapsed = now - metadata[id].lastActivatedAt;
            metadata[id].activeDuration += elapsed;
            metadata[id].lastActivatedAt = null;
          }
        }
        
        if (metadata[activeTab.id]) {
          metadata[activeTab.id].lastActivatedAt = now;
          metadata[activeTab.id].lastTouchedAt = now;
          metadata[activeTab.id].groupId = activeTab.groupId || -1;
        } else {
          metadata[activeTab.id] = {
            id: activeTab.id,
            url: activeTab.url || "",
            title: activeTab.title || "Focused Tab",
            category: classifyUrl(activeTab.url),
            createdAt: now,
            lastTouchedAt: now,
            activeDuration: 0,
            lastActivatedAt: now,
            isOverheating: false,
            isGremlin: false,
            groupId: activeTab.groupId || -1
          };
        }
      }
    }
    
    await chrome.storage.local.set({ tabMetadata: metadata });
  } catch (err) {
    console.error("Error in onFocusChanged listener:", err);
  }
});

/* ==========================================================================
   Points Engine Game Loop & Mechanics
   ========================================================================== */

/**
 * Periodically called (every minute) to adjust game points based on open tab configurations,
 * evaluating Overheaters, Gremlins, Tab Squeeze, and Group Shelters.
 */
async function evaluatePointsLoop() {
  try {
    const now = Date.now();
    const data = await chrome.storage.local.get([
      "tabMetadata", "gameState", "overheatThresholdMs", "gremlinThresholdMs"
    ]);
    
    const metadata = data.tabMetadata || {};
    const gameState = data.gameState || { points: 100, lastEvaluatedAt: now, isTabCrush: false };
    const overheatThreshold = data.overheatThresholdMs || 10 * 60 * 1000;
    const gremlinThreshold = data.gremlinThresholdMs || 15 * 60 * 1000;
    
    let numProductivity = 0;
    let numSocial = 0;
    let numOther = 0;
    let numOverheaters = 0;
    let numGremlins = 0;
    let activeTabCategory = "Other";
    let activeTabId = null;

    // 1. Sync active duration and count metrics
    for (const id in metadata) {
      const tab = metadata[id];
      
      // Update running activation duration if tab is active
      if (tab.lastActivatedAt !== null) {
        activeTabId = tab.id;
        activeTabCategory = tab.category;
        const elapsed = now - tab.lastActivatedAt;
        tab.activeDuration += elapsed;
        tab.lastActivatedAt = now; // advance activation pointer
        tab.lastTouchedAt = now;   // tab is currently being touched
      }

      // Check Overheaters: social/video domain open for > overheatThreshold
      const tabAge = now - tab.createdAt;
      if (tab.category === "Social/Resource" && tabAge >= overheatThreshold) {
        tab.isOverheating = true;
        numOverheaters++;
      } else {
        tab.isOverheating = false;
      }

      // Check Gremlins: untouched tab open for > gremlinThreshold
      const untouchedDuration = now - (tab.lastTouchedAt || tab.createdAt);
      // Pinned tabs or the currently active tab are untouched exempt
      const isUntouchedExempt = tab.id === activeTabId;
      if (!isUntouchedExempt && untouchedDuration >= gremlinThreshold) {
        tab.isGremlin = true;
        numGremlins++;
      } else {
        tab.isGremlin = false;
      }

      // Group counting
      if (tab.category === "Productivity") numProductivity++;
      else if (tab.category === "Social/Resource") numSocial++;
      else numOther++;
    }

    // 2. Score Calculations (incorporating Group Shelters)
    let pointsAdjustment = 0;

    for (const id in metadata) {
      const tab = metadata[id];
      const isGrouped = tab.groupId !== undefined && tab.groupId !== -1 && tab.groupId !== chrome.tabs.TAB_GROUP_ID_NONE;
      
      // A. Passive tab existence scoring
      if (tab.category === "Productivity") {
        // Group Shelter Multiplier: productivity tabs in a group gain +2 points instead of +1
        pointsAdjustment += isGrouped ? 2 : 1;
      } else if (tab.category === "Social/Resource") {
        // Group Shelter Multiplier: social tab penalty is halved if grouped (-1 instead of -2)
        pointsAdjustment += isGrouped ? -1 : -2;
      }

      // B. Special debuffs: Overheaters & Gremlins penalties
      if (tab.isOverheating) {
        // Overheating penalty: -3 points (-2 if grouped in a shelter)
        pointsAdjustment += isGrouped ? -2 : -3;
      }
      if (tab.isGremlin) {
        // Forgotten Gremlin penalty: -2 points (-1 if grouped in a shelter)
        pointsAdjustment += isGrouped ? -1 : -2;
      }
    }

    // C. Active tab focus bonus/penalty (with Group Shelter modifier)
    let activeAdjustment = 0;
    if (activeTabId !== null) {
      const activeTab = metadata[activeTabId];
      const isActiveGrouped = activeTab && activeTab.groupId !== undefined && activeTab.groupId !== -1 && activeTab.groupId !== chrome.tabs.TAB_GROUP_ID_NONE;
      
      if (activeTabCategory === "Productivity") {
        activeAdjustment = isActiveGrouped ? 3 : 2; // +3 if grouped, +2 if loose
      } else if (activeTabCategory === "Social/Resource") {
        activeAdjustment = isActiveGrouped ? -2 : -4; // -2 if grouped, -4 if loose
      }
    }
    pointsAdjustment += activeAdjustment;

    // D. Tab Squeeze Check (Crush Event State)
    const openTabsCount = Object.keys(metadata).length;
    const isTabCrush = openTabsCount > 15;
    gameState.isTabCrush = isTabCrush;
    
    if (isTabCrush) {
      // Tab Crush flat penalty
      pointsAdjustment -= 5;
    }

    // 3. Finalize score limits
    const previousPoints = gameState.points;
    const finalPoints = Math.max(0, previousPoints + pointsAdjustment);

    gameState.points = finalPoints;
    gameState.lastEvaluatedAt = now;

    // 4. Save and persist updates
    await chrome.storage.local.set({
      tabMetadata: metadata,
      gameState: gameState
    });

    console.log(`[Points Engine] Update complete. Score: ${previousPoints} -> ${finalPoints} (Net change: ${pointsAdjustment}). ` +
                `Active Category: ${activeTabCategory}, Overheaters: ${numOverheaters}, Gremlins: ${numGremlins}, Tab Crush: ${isTabCrush}`);

    // Notify each tab's content script of its current status
    for (const id in metadata) {
      const tId = parseInt(id);
      const tab = metadata[id];
      chrome.tabs.sendMessage(tId, {
        action: "tabStatusUpdated",
        isOverheating: !!tab.isOverheating,
        isGremlin: !!tab.isGremlin
      }).catch(() => {
        // Ignore failures for browser internal pages or loading tabs
      });
    }

    // 5. Broadcast updates to any listening popups
    chrome.runtime.sendMessage({
      action: "gameStateUpdated",
      gameState: gameState,
      stats: {
        numProductivity,
        numSocial,
        numOther,
        activeTabCategory,
        numOverheaters,
        numGremlins,
        isTabCrush
      }
    }).catch(() => {
      // Catch error when no popup listener is active (popup closed)
    });
  } catch (err) {
    console.error("Error running evaluatePointsLoop:", err);
  }
}

/* ==========================================================================
   Game API Message Handlers
   ========================================================================== */

/**
 * Handles getGameStatus requests to expose extension metrics and gamification state.
 * @param {function} sendResponse 
 */
async function handleGetGameStatus(sendResponse) {
  try {
    const data = await chrome.storage.local.get([
      "gameState", "tabMetadata", "overheatThresholdMs", "gremlinThresholdMs"
    ]);
    
    const gameState = data.gameState || { points: 100, lastEvaluatedAt: Date.now(), isTabCrush: false };
    const metadata = data.tabMetadata || {};
    const overheatThreshold = data.overheatThresholdMs || 10 * 60 * 1000;
    const gremlinThreshold = data.gremlinThresholdMs || 15 * 60 * 1000;
    
    const now = Date.now();
    let numProductivity = 0;
    let numSocial = 0;
    let numOther = 0;
    let numOverheaters = 0;
    let numGremlins = 0;
    
    // Evaluate current states in real-time to guarantee freshness
    for (const id in metadata) {
      const tab = metadata[id];
      const age = now - tab.createdAt;
      const idleTime = now - (tab.lastTouchedAt || tab.createdAt);
      
      tab.isOverheating = tab.category === "Social/Resource" && age >= overheatThreshold;
      
      // Mark as gremlin unless it's the active tab in focused window
      tab.isGremlin = tab.lastActivatedAt === null && idleTime >= gremlinThreshold;

      if (tab.isOverheating) numOverheaters++;
      if (tab.isGremlin) numGremlins++;
      
      if (tab.category === "Productivity") numProductivity++;
      else if (tab.category === "Social/Resource") numSocial++;
      else numOther++;
    }

    const openTabs = await chrome.tabs.query({});
    const totalTabsCount = openTabs.length;
    const isTabCrush = totalTabsCount > 15;
    
    sendResponse({
      success: true,
      gameState: {
        ...gameState,
        isTabCrush
      },
      metrics: {
        totalTabs: totalTabsCount,
        productivityTabs: numProductivity,
        socialTabs: numSocial,
        otherTabs: numOther,
        overheatingTabsCount: numOverheaters,
        gremlinTabsCount: numGremlins
      },
      tabMetadata: metadata
    });
  } catch (err) {
    console.error("Error in handleGetGameStatus:", err);
    sendResponse({ success: false, error: err.message });
  }
}

/* ==========================================================================
   Helper Functions & Tab Initialization
   ========================================================================== */

/**
 * Reconciles storage state with currently open browser tabs during extension initialization/updates.
 */
async function initializeOpenTabsMetadata() {
  try {
    const now = Date.now();
    const data = await chrome.storage.local.get(["tabMetadata", "gameState"]);
    const metadata = data.tabMetadata || {};
    
    if (!data.gameState) {
      await chrome.storage.local.set({
        gameState: { points: 100, lastEvaluatedAt: now, isTabCrush: false }
      });
    }
    
    const tabs = await chrome.tabs.query({});
    let focusedWindow = null;
    try {
      focusedWindow = await chrome.windows.getLastFocused();
    } catch {
      // Fallback if no window has been loaded yet
    }
    
    tabs.forEach(tab => {
      const isCurrentlyFocused = focusedWindow && tab.active && tab.windowId === focusedWindow.id && focusedWindow.focused;
      
      if (!metadata[tab.id]) {
        metadata[tab.id] = {
          id: tab.id,
          url: tab.url || "",
          title: tab.title || "New Tab",
          category: classifyUrl(tab.url),
          createdAt: now,
          lastTouchedAt: now,
          activeDuration: 0,
          lastActivatedAt: isCurrentlyFocused ? now : null,
          isOverheating: false,
          isGremlin: false,
          groupId: tab.groupId || -1
        };
      } else {
        // Sync URL/Title details if changed, restore activation state
        metadata[tab.id].url = tab.url || metadata[tab.id].url;
        metadata[tab.id].title = tab.title || metadata[tab.id].title;
        metadata[tab.id].category = classifyUrl(tab.url || metadata[tab.id].url);
        metadata[tab.id].groupId = tab.groupId !== undefined ? tab.groupId : (metadata[tab.id].groupId || -1);
        
        if (isCurrentlyFocused) {
          if (!metadata[tab.id].lastActivatedAt) {
            metadata[tab.id].lastActivatedAt = now;
            metadata[tab.id].lastTouchedAt = now;
          }
        } else {
          metadata[tab.id].lastActivatedAt = null;
        }
      }
    });

    // Cleanup lingering tabs that are no longer active
    const openTabIds = new Set(tabs.map(t => t.id));
    for (const id in metadata) {
      if (!openTabIds.has(parseInt(id))) {
        delete metadata[id];
      }
    }

    await chrome.storage.local.set({ tabMetadata: metadata });
    console.log("Tab metadata reconciliation complete. Total active records:", Object.keys(metadata).length);
  } catch (err) {
    console.error("Error in initializeOpenTabsMetadata:", err);
  }
}

/**
 * Classifies a URL into a category
 * @param {string} urlStr 
 * @returns {string} Productivity | Social/Resource | Other
 */
function classifyUrl(urlStr) {
  if (!urlStr) return "Other";
  const urlLower = urlStr.toLowerCase();
  
  // Productivity triggers
  const productivityTriggers = [
    "github.com", "gitlab.com", "stackoverflow.com", 
    "docs.google.com", "google.com/document", "google.com/spreadsheets", "google.com/presentation",
    "notion.so", "notion.site", "figma.com", 
    "jira.com", "atlassian.net", "trello.com", 
    "slack.com", "zoom.us", "teams.microsoft.com", "teams.live.com",
    "linkedin.com", "meet.google.com", "developer.chrome.com", "npm.im", "npmjs.com"
  ];
  
  // Social/Resource (Entertainment/Time-sink) triggers
  const socialTriggers = [
    "youtube.com", "youtu.be", "facebook.com", "x.com", 
    "twitter.com", "instagram.com", "reddit.com", 
    "netflix.com", "twitch.tv", "pinterest.com", 
    "tiktok.com", "spotify.com", "hulu.com", "disneyplus.com", "hbo.com"
  ];

  if (productivityTriggers.some(trigger => urlLower.includes(trigger))) {
    return "Productivity";
  }
  
  if (socialTriggers.some(trigger => urlLower.includes(trigger))) {
    return "Social/Resource";
  }
  
  return "Other";
}

/* ==========================================================================
   Tab Actions (Grouping, Sorting, Ungrouping)
   ========================================================================== */

/**
 * Automatically groups tabs by their domain name
 * @param {function} sendResponse - Callback function to send response back to caller
 */
async function handleAutoGroup(sendResponse) {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true, pinned: false });
    
    const domainMap = {};
    tabs.forEach(tab => {
      if (!tab.url) return;
      try {
        const urlObj = new URL(tab.url);
        if (urlObj.protocol === "http:" || urlObj.protocol === "https:") {
          const domain = urlObj.hostname.replace("www.", "");
          if (!domainMap[domain]) domainMap[domain] = [];
          domainMap[domain].push(tab.id);
        }
      } catch (e) {
        console.error("Invalid URL:", tab.url, e);
      }
    });

    let groupedCount = 0;
    let groupCreatedCount = 0;

    for (const [domain, tabIds] of Object.entries(domainMap)) {
      if (tabIds.length >= 2) {
        const groupId = await chrome.tabs.group({ tabIds: tabIds });
        await chrome.tabGroups.update(groupId, {
          title: domain.charAt(0).toUpperCase() + domain.slice(1),
          collapsed: false
        });
        groupedCount += tabIds.length;
        groupCreatedCount++;
      }
    }

    sendResponse({ 
      success: true, 
      message: `Grouped ${groupedCount} tabs into ${groupCreatedCount} domain group(s).`,
      groupedCount,
      groupCreatedCount
    });
  } catch (error) {
    console.error("Error in handleAutoGroup:", error);
    sendResponse({ success: false, error: error.message });
  }
}

/**
 * Sorts tabs in the current window by domain or title
 * @param {string} criteria - The sorting criteria ("domain" or "title")
 * @param {function} sendResponse - Callback function
 */
async function handleSortTabs(criteria, sendResponse) {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true, pinned: false });
    
    tabs.sort((a, b) => {
      if (criteria === "domain") {
        const domainA = getDomain(a.url);
        const domainB = getDomain(b.url);
        return domainA.localeCompare(domainB);
      } else {
        const titleA = a.title || "";
        const titleB = b.title || "";
        return titleA.localeCompare(titleB);
      }
    });

    for (let i = 0; i < tabs.length; i++) {
      await chrome.tabs.move(tabs[i].id, { index: i });
    }

    sendResponse({ success: true, message: `Sorted tabs by ${criteria}.` });
  } catch (error) {
    console.error("Error sorting tabs:", error);
    sendResponse({ success: false, error: error.message });
  }
}

/**
 * Ungroups all grouped tabs in the current window
 * @param {function} sendResponse - Callback function
 */
async function handleUngroupAll(sendResponse) {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const tabIdsToUngroup = tabs
      .filter(tab => tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)
      .map(tab => tab.id);

    if (tabIdsToUngroup.length > 0) {
      await chrome.tabs.ungroup(tabIdsToUngroup);
    }
    
    sendResponse({ success: true, message: `Ungrouped ${tabIdsToUngroup.length} tabs.` });
  } catch (error) {
    console.error("Error ungrouping tabs:", error);
    sendResponse({ success: false, error: error.message });
  }
}

/**
 * Helper to extract domain from URL
 * @param {string} urlStr 
 * @returns {string} Domain name
 */
function getDomain(urlStr) {
  if (!urlStr) return "";
  try {
    const url = new URL(urlStr);
    return url.hostname.replace("www.", "");
  } catch (e) {
    return "";
  }
}

/**
 * Closes tabs with duplicate URLs in the current window.
 * Keeps the active or earliest tab.
 * @param {function} sendResponse 
 */
async function handleMergeDuplicates(sendResponse) {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const urlMap = {};
    
    tabs.forEach(tab => {
      if (!tab.url) return;
      const normUrl = tab.url.split('#')[0];
      if (!urlMap[normUrl]) {
        urlMap[normUrl] = [];
      }
      urlMap[normUrl].push(tab);
    });

    const tabIdsToRemove = [];
    let mergedCount = 0;

    for (const [url, tabList] of Object.entries(urlMap)) {
      if (tabList.length > 1) {
        tabList.sort((a, b) => {
          if (a.active) return -1;
          if (b.active) return 1;
          return a.id - b.id;
        });

        for (let i = 1; i < tabList.length; i++) {
          tabIdsToRemove.push(tabList[i].id);
          mergedCount++;
        }
      }
    }

    if (tabIdsToRemove.length > 0) {
      await chrome.tabs.remove(tabIdsToRemove);
      const data = await chrome.storage.local.get("tabMetadata");
      const metadata = data.tabMetadata || {};
      tabIdsToRemove.forEach(id => {
        delete metadata[id];
      });
      await chrome.storage.local.set({ tabMetadata: metadata });
    }

    sendResponse({ success: true, message: `Merged ${mergedCount} duplicate tabs.`, mergedCount });
  } catch (err) {
    console.error("Error in handleMergeDuplicates:", err);
    sendResponse({ success: false, error: err.message });
  }
}

/**
 * Snoozes (discards) social media or overheating/gremlin tabs to free up RAM.
 * Excludes active tab.
 * @param {function} sendResponse 
 */
async function handleSnoozeHeavy(sendResponse) {
  try {
    const data = await chrome.storage.local.get("tabMetadata");
    const metadata = data.tabMetadata || {};
    
    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTabId = activeTabs.length > 0 ? activeTabs[0].id : null;
    
    let snoozedCount = 0;
    
    for (const id in metadata) {
      const tab = metadata[id];
      const tabId = parseInt(id);
      
      if (tabId !== activeTabId && (tab.isOverheating || tab.isGremlin || tab.category === "Social/Resource")) {
        try {
          await chrome.tabs.discard(tabId);
          snoozedCount++;
        } catch (e) {
          console.warn(`Could not discard tab ${tabId}:`, e);
        }
      }
    }
    
    sendResponse({ success: true, message: `Snoozed ${snoozedCount} heavy tabs to free up RAM.`, snoozedCount });
  } catch (err) {
    console.error("Error in handleSnoozeHeavy:", err);
    sendResponse({ success: false, error: err.message });
  }
}

/**
 * Exposes current tab status (overheating & gremlin) for page content script queries.
 * @param {object} sender 
 * @param {function} sendResponse 
 */
async function handleGetCurrentTabStatus(sender, sendResponse) {
  try {
    if (!sender.tab || !sender.tab.id) {
      sendResponse({ success: false, error: "No sender tab details available." });
      return;
    }
    const tabId = sender.tab.id;
    const data = await chrome.storage.local.get(["tabMetadata", "overheatThresholdMs", "gremlinThresholdMs"]);
    const metadata = data.tabMetadata || {};
    const tabData = metadata[tabId];
    
    if (!tabData) {
      sendResponse({ success: true, isOverheating: false, isGremlin: false });
      return;
    }

    const now = Date.now();
    const overheatThreshold = data.overheatThresholdMs || 10 * 60 * 1000;
    const gremlinThreshold = data.gremlinThresholdMs || 15 * 60 * 1000;
    
    const age = now - tabData.createdAt;
    const idleTime = now - (tabData.lastTouchedAt || tabData.createdAt);
    
    const isOverheating = tabData.category === "Social/Resource" && age >= overheatThreshold;
    const isGremlin = tabData.lastActivatedAt === null && idleTime >= gremlinThreshold;

    sendResponse({
      success: true,
      isOverheating,
      isGremlin
    });
  } catch (err) {
    console.error("Error in handleGetCurrentTabStatus:", err);
    sendResponse({ success: false, error: err.message });
  }
}
