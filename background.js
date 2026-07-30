/**
 * Tab Chaos - Background Service Worker (Manifest V3)
 * Tracks tab lifecycle events, categorizes tab URLs, calculates active duration,
 * and hosts the game points loop engine using chrome.alarms.
 */

// Initialize storage state and points alarm on installation
chrome.runtime.onInstalled.addListener(() => {
  console.log("Tab Chaos extension installed.");
  
  // Set default configurations and initial gamestate
  chrome.storage.local.set({
    autoGroupEnabled: true,
    lastChaosSort: null,
    chaosThreshold: 10,
    gameState: {
      points: 100,
      lastEvaluatedAt: Date.now()
    },
    tabMetadata: {}
  });

  // Setup periodic points engine alarm (runs every 1 minute)
  chrome.alarms.create("pointsEngineAlarm", { periodInMinutes: 1 });
});

// Run initialization on startup/activation to reconcile open tabs
initializeOpenTabsMetadata();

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
      const window = await chrome.windows.get(tab.windowId);
      isCurrentlyActive = window.focused;
    }
    
    const now = Date.now();
    metadata[tab.id] = {
      id: tab.id,
      url: tab.url || "",
      title: tab.title || "New Tab",
      category: classifyUrl(tab.url),
      createdAt: now,
      activeDuration: 0,
      lastActivatedAt: isCurrentlyActive ? now : null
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
    
    // Initialize if missing (e.g. extension was loaded after tab existed)
    if (!metadata[tabId]) {
      metadata[tabId] = {
        id: tab.id,
        url: tab.url || "",
        title: tab.title || "New Tab",
        category: classifyUrl(tab.url),
        createdAt: Date.now(),
        activeDuration: 0,
        lastActivatedAt: null
      };
    }

    // Apply URL change and re-evaluate category
    if (changeInfo.url !== undefined) {
      metadata[tabId].url = changeInfo.url;
      metadata[tabId].category = classifyUrl(changeInfo.url);
    }
    
    // Apply Title change
    if (changeInfo.title !== undefined) {
      metadata[tabId].title = changeInfo.title;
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
    } else {
      metadata[activeInfo.tabId] = {
        id: activeInfo.tabId,
        url: tab.url || "",
        title: tab.title || "Active Tab",
        category: classifyUrl(tab.url),
        createdAt: now,
        activeDuration: 0,
        lastActivatedAt: window.focused ? now : null
      };
    }
    
    await chrome.storage.local.set({ tabMetadata: metadata });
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
        } else {
          metadata[activeTab.id] = {
            id: activeTab.id,
            url: activeTab.url || "",
            title: activeTab.title || "Focused Tab",
            category: classifyUrl(activeTab.url),
            createdAt: now,
            activeDuration: 0,
            lastActivatedAt: now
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
   Points Engine Game Loop
   ========================================================================== */

/**
 * Periodically called (every minute) to adjust game points based on open tab configurations.
 */
async function evaluatePointsLoop() {
  try {
    const now = Date.now();
    const data = await chrome.storage.local.get(["tabMetadata", "gameState"]);
    const metadata = data.tabMetadata || {};
    const gameState = data.gameState || { points: 100, lastEvaluatedAt: now };
    
    let numProductivity = 0;
    let numSocial = 0;
    let numOther = 0;
    let activeTabCategory = "Other";

    // 1. Sync focus duration accumulator for active tab and count categories
    for (const id in metadata) {
      const tab = metadata[id];
      
      if (tab.category === "Productivity") numProductivity++;
      else if (tab.category === "Social/Resource") numSocial++;
      else numOther++;
      
      // Update running activation accumulator to ensure duration calculations are accurate
      if (tab.lastActivatedAt !== null) {
        activeTabCategory = tab.category;
        const elapsed = now - tab.lastActivatedAt;
        tab.activeDuration += elapsed;
        tab.lastActivatedAt = now; // advance activation pointer
      }
    }

    // 2. Score calculations
    // Passive: Productivity +1/tab, Social/Resource -2/tab
    const passiveAdjustment = (numProductivity * 1) - (numSocial * 2);
    
    // Active: Focus on Productivity +2, Focus on Social -4
    let activeAdjustment = 0;
    if (activeTabCategory === "Productivity") {
      activeAdjustment = 2;
    } else if (activeTabCategory === "Social/Resource") {
      activeAdjustment = -4;
    }

    const netAdjustment = passiveAdjustment + activeAdjustment;
    const previousPoints = gameState.points;
    const finalPoints = Math.max(0, previousPoints + netAdjustment); // floor points to 0

    gameState.points = finalPoints;
    gameState.lastEvaluatedAt = now;

    // 3. Persist State updates
    await chrome.storage.local.set({
      tabMetadata: metadata,
      gameState: gameState
    });

    console.log(`[Points Engine] Update complete. Score: ${previousPoints} -> ${finalPoints} (Net change: ${netAdjustment}). ` +
                `Active Category: ${activeTabCategory}, Productivity: ${numProductivity}, Social: ${numSocial}`);

    // 4. Notify open popup instances
    chrome.runtime.sendMessage({
      action: "gameStateUpdated",
      gameState: gameState,
      stats: {
        numProductivity,
        numSocial,
        numOther,
        activeTabCategory
      }
    }).catch(() => {
      // Catch error when no popup listener is active (popup closed)
    });
  } catch (err) {
    console.error("Error running evaluatePointsLoop:", err);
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
        gameState: { points: 100, lastEvaluatedAt: now }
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
          activeDuration: 0,
          lastActivatedAt: isCurrentlyFocused ? now : null
        };
      } else {
        // Sync URL/Title details if changed, restore activation state
        metadata[tab.id].url = tab.url || metadata[tab.id].url;
        metadata[tab.id].title = tab.title || metadata[tab.id].title;
        metadata[tab.id].category = classifyUrl(tab.url || metadata[tab.id].url);
        
        if (isCurrentlyFocused) {
          if (!metadata[tab.id].lastActivatedAt) {
            metadata[tab.id].lastActivatedAt = now;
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
