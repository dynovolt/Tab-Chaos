/**
 * Tab Chaos - Popup Script
 * Coordinates tab visualization, search filtering, command message passing,
 * and handles UI interactive elements.
 */

document.addEventListener("DOMContentLoaded", () => {
  // UI Elements
  const chaosBadge = document.getElementById("chaosBadge");
  const chaosValue = document.getElementById("chaosValue");
  const chaosBar = document.getElementById("chaosBar");
  const tabCountEl = document.getElementById("tabCount");
  const groupCountEl = document.getElementById("groupCount");
  const searchInput = document.getElementById("searchInput");
  const tabsListContainer = document.getElementById("tabsList");
  const activeTabStats = document.getElementById("activeTabStats");

  // Breakdown metrics
  const statProductivity = document.getElementById("statProductivity");
  const statGremlins = document.getElementById("statGremlins");
  const statSheltered = document.getElementById("statSheltered");

  // Action Buttons
  const btnAutoGroup = document.getElementById("btnAutoGroup");
  const btnSortDomain = document.getElementById("btnSortDomain");
  const btnSortTitle = document.getElementById("btnSortTitle");
  const btnUngroup = document.getElementById("btnUngroup");
  const btnMergeDuplicates = document.getElementById("btnMergeDuplicates");
  const btnSnoozeHeavy = document.getElementById("btnSnoozeHeavy");

  // Global popup state
  let allTabs = [];
  let allGroups = [];
  let currentFilter = "";
  let tabMetadata = {};

  // Listen for runtime updates from points engine alarm
  chrome.runtime.onMessage.addListener((message) => {
    if (message.action === "gameStateUpdated") {
      loadTabsAndGroups();
    }
  });

  // Initialize and load data
  loadTabsAndGroups();

  // Search input event
  searchInput.addEventListener("input", (e) => {
    currentFilter = e.target.value.toLowerCase().trim();
    renderTabs();
  });

  // Action Button Listeners
  btnAutoGroup.addEventListener("click", () => {
    sendActionToBackground("autoGroup");
  });

  btnSortDomain.addEventListener("click", () => {
    sendActionToBackground("sortTabs", { criteria: "domain" });
  });

  btnSortTitle.addEventListener("click", () => {
    sendActionToBackground("sortTabs", { criteria: "title" });
  });

  btnUngroup.addEventListener("click", () => {
    sendActionToBackground("ungroupAll");
  });

  btnMergeDuplicates.addEventListener("click", () => {
    sendActionToBackground("mergeDuplicates");
  });

  btnSnoozeHeavy.addEventListener("click", () => {
    sendActionToBackground("snoozeHeavy");
  });

  /**
   * Helper to send actions to the background service worker and reload UI
   * @param {string} action 
   * @param {object} extraData 
   */
  function sendActionToBackground(action, extraData = {}) {
    setLoadingState(true);
    chrome.runtime.sendMessage({ action, ...extraData }, (response) => {
      setLoadingState(false);
      if (response && response.success) {
        loadTabsAndGroups();
      } else {
        console.error("Action failed:", response?.error || "Unknown error");
      }
    });
  }

  /**
   * Toggles buttons loading visual state
   * @param {boolean} isLoading 
   */
  function setLoadingState(isLoading) {
    const buttons = [btnAutoGroup, btnSortDomain, btnSortTitle, btnUngroup, btnMergeDuplicates, btnSnoozeHeavy];
    buttons.forEach(btn => {
      btn.disabled = isLoading;
      btn.style.opacity = isLoading ? "0.6" : "1";
    });
  }

  /**
   * Queries active tabs and tab groups in current window, utilizing background API
   */
  function loadTabsAndGroups() {
    chrome.runtime.sendMessage({ action: "getGameStatus" }, async (response) => {
      try {
        if (!response || !response.success) {
          // Fallback to local storage if API call fails
          const storage = await chrome.storage.local.get(["gameState", "tabMetadata"]);
          tabMetadata = storage.tabMetadata || {};
          const points = storage.gameState?.points !== undefined ? storage.gameState.points : 100;
          updatePointsBadge(points, false);
          
          allTabs = await chrome.tabs.query({ currentWindow: true });
          allGroups = await chrome.tabGroups.query({ windowId: chrome.windows.WINDOW_ID_CURRENT });
          
          // Compute metrics from tabMetadata
          let numProductivity = 0;
          let numSocial = 0;
          let numOther = 0;
          let numOverheaters = 0;
          let numGremlins = 0;
          let shelteredCount = 0;

          for (const id in tabMetadata) {
            const tab = tabMetadata[id];
            if (tab.groupId !== undefined && tab.groupId !== -1 && tab.groupId !== chrome.tabs.TAB_GROUP_ID_NONE) {
              shelteredCount++;
            }
            if (tab.isOverheating) numOverheaters++;
            if (tab.isGremlin) numGremlins++;
            
            if (tab.category === "Productivity") numProductivity++;
            else if (tab.category === "Social/Resource") numSocial++;
            else numOther++;
          }

          if (statProductivity) statProductivity.textContent = numProductivity;
          if (statGremlins) statGremlins.textContent = numGremlins;
          if (statSheltered) statSheltered.textContent = shelteredCount;

          const isTabCrush = allTabs.length > 15;
          updateChaosMeter(isTabCrush, numOverheaters, numGremlins);
          renderTabs();
          return;
        }

        tabMetadata = response.tabMetadata || {};
        const gameState = response.gameState || { points: 100, isTabCrush: false };
        updatePointsBadge(gameState.points, gameState.isTabCrush);
        
        allTabs = await chrome.tabs.query({ currentWindow: true });
        allGroups = await chrome.tabGroups.query({ windowId: chrome.windows.WINDOW_ID_CURRENT });
        
        // Count sheltered (grouped) tabs
        let shelteredCount = 0;
        for (const id in tabMetadata) {
          const tab = tabMetadata[id];
          if (tab.groupId !== undefined && tab.groupId !== -1 && tab.groupId !== chrome.tabs.TAB_GROUP_ID_NONE) {
            shelteredCount++;
          }
        }

        // Update breakdown numbers
        const metrics = response.metrics || {};
        if (statProductivity) statProductivity.textContent = metrics.productivityTabs || 0;
        if (statGremlins) statGremlins.textContent = metrics.gremlinTabsCount || 0;
        if (statSheltered) statSheltered.textContent = shelteredCount;

        const overheatingCount = metrics.overheatingTabsCount || 0;
        const gremlinCount = metrics.gremlinTabsCount || 0;
        
        updateChaosMeter(gameState.isTabCrush, overheatingCount, gremlinCount);
        renderTabs();
      } catch (err) {
        console.error("Error loading tabs/groups:", err);
      }
    });
  }

  /**
   * Updates the visual points badge with the current game score and applies warning animation if crush active
   * @param {number} points 
   * @param {boolean} isTabCrush
   */
  function updatePointsBadge(points, isTabCrush = false) {
    const badge = document.getElementById("pointsBadge");
    if (badge) {
      badge.innerHTML = `💎 ${points}`;
      if (isTabCrush) {
        badge.classList.add("animate-pulse");
        badge.style.border = "2px solid var(--accent-magenta)";
        badge.style.color = "var(--accent-magenta)";
        badge.style.background = "rgba(255, 0, 127, 0.05)";
        badge.style.boxShadow = "0 0 15px rgba(255, 0, 127, 0.4)";
        badge.title = "TAB SQUEEZE ACTIVE! -5 PTS/MIN";
      } else {
        badge.style.border = "";
        badge.style.color = "";
        badge.style.background = "";
        badge.style.boxShadow = "";
        badge.title = "RAM Crystals";
      }
    }
  }

  /**
   * Calculates chaos metrics and updates the UI header and bar
   * @param {boolean} isTabCrush
   * @param {number} overheatingCount
   * @param {number} gremlinCount
   */
  function updateChaosMeter(isTabCrush = false, overheatingCount = 0, gremlinCount = 0) {
    const tabCount = allTabs.length;
    const groupCount = allGroups.length;

    tabCountEl.textContent = `${tabCount} TABS`;
    groupCountEl.textContent = `${groupCount} GROUPS`;

    // Chaos level is percentage of overheating + gremlin tabs to total tabs
    const chaosPct = tabCount > 0 ? Math.min(100, Math.round((overheatingCount + gremlinCount) / tabCount * 100)) : 0;
    
    chaosValue.textContent = `${chaosPct}%`;
    chaosBar.style.width = `${chaosPct}%`;

    // Apply color states & badges based on chaos percentage
    chaosBadge.className = "chaos-badge"; // Reset classes
    if (isTabCrush) {
      chaosBadge.classList.add("chaos");
      chaosBadge.textContent = "CRUSH!";
      chaosBar.style.backgroundColor = "var(--accent-magenta)";
    } else if (chaosPct <= 35) {
      chaosBadge.classList.add("calm");
      chaosBadge.textContent = "CALM";
      chaosBar.style.backgroundColor = "var(--accent-green)";
    } else if (chaosPct <= 75) {
      chaosBadge.classList.add("moderate");
      chaosBadge.textContent = "MESSY";
      chaosBar.style.backgroundColor = "var(--accent-yellow)";
    } else {
      chaosBadge.classList.add("chaos");
      chaosBadge.textContent = "CHAOS";
      chaosBar.style.backgroundColor = "var(--accent-magenta)";
    }
  }

  /**
   * Render the list of tabs, grouped by tabGroups if applicable
   */
  function renderTabs() {
    tabsListContainer.innerHTML = "";

    // Filter tabs based on search keyword
    const filteredTabs = allTabs.filter(tab => {
      if (!currentFilter) return true;
      const titleMatch = (tab.title || "").toLowerCase().includes(currentFilter);
      const urlMatch = (tab.url || "").toLowerCase().includes(currentFilter);
      return titleMatch || urlMatch;
    });

    if (filteredTabs.length === 0) {
      tabsListContainer.innerHTML = `<div class="footer-hint" style="padding: 20px 0;">No tabs match your search.</div>`;
      return;
    }

    // Map of groupID -> array of filtered tabs
    const groupedTabsMap = {};
    const looseTabs = [];

    filteredTabs.forEach(tab => {
      if (tab.groupId && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
        if (!groupedTabsMap[tab.groupId]) {
          groupedTabsMap[tab.groupId] = [];
        }
        groupedTabsMap[tab.groupId].push(tab);
      } else {
        looseTabs.push(tab);
      }
    });

    // Render Grouped Cards
    allGroups.forEach(group => {
      const groupTabs = groupedTabsMap[group.id];
      // Only render group if it contains matching filtered tabs
      if (groupTabs && groupTabs.length > 0) {
        const groupCard = createGroupCard(group, groupTabs);
        tabsListContainer.appendChild(groupCard);
      }
    });

    // Render Loose (Ungrouped) Tabs
    looseTabs.forEach(tab => {
      const tabItem = createTabElement(tab);
      tabsListContainer.appendChild(tabItem);
    });
  }

  /**
   * Creates a Group Card DOM element container
   * @param {chrome.tabGroups.TabGroup} group 
   * @param {Array<chrome.tabs.Tab>} tabs 
   * @returns {HTMLElement} Group card element
   */
  function createGroupCard(group, tabs) {
    const groupCard = document.createElement("div");
    groupCard.className = `tab-group-card group-${group.color}`;

    const header = document.createElement("div");
    header.className = "group-header";

    const dot = document.createElement("span");
    dot.className = `group-dot dot-${group.color}`;
    dot.innerHTML = "&#9679;"; // Bullet symbol for color indication

    const title = document.createElement("span");
    title.className = "group-title";
    title.textContent = group.title || `Group #${group.id}`;

    const badge = document.createElement("span");
    badge.className = "group-badge";
    badge.textContent = `${tabs.length} Tab${tabs.length !== 1 ? 's' : ''}`;

    header.appendChild(dot);
    header.appendChild(title);
    header.appendChild(badge);
    groupCard.appendChild(header);

    const groupList = document.createElement("div");
    groupList.className = "group-tabs-list";

    tabs.forEach(tab => {
      const tabEl = createTabElement(tab);
      groupList.appendChild(tabEl);
    });

    groupCard.appendChild(groupList);
    return groupCard;
  }

  /**
   * Creates a single Tab Row element
   * @param {chrome.tabs.Tab} tab 
   * @returns {HTMLElement} Tab element
   */
  function createTabElement(tab) {
    const item = document.createElement("div");
    item.className = "tab-item";
    if (tab.active) {
      item.classList.add("active-tab");
    }

    // Favicon image or fallback SVG
    const img = document.createElement("img");
    img.className = "tab-favicon";
    if (tab.favIconUrl && !tab.favIconUrl.startsWith("chrome://")) {
      img.src = tab.favIconUrl;
    } else {
      // Use clean standard fallback letter/globe representation
      img.src = `chrome://favicon/size/16@1x/${tab.url || "https://google.com"}`;
    }
    img.onerror = () => {
      // Inline generic fallback image if Chrome internal favicon fails
      img.src = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' width='16' height='16'><path d='M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.53c-.26-.81-1-1.4-1.9-1.4h-1v-3c0-.55-.45-1-1-1h-6v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.4z' fill='%236b7280'/></svg>";
    };

    const info = document.createElement("div");
    info.className = "tab-info";

    const titleSpan = document.createElement("span");
    titleSpan.className = "tab-title";
    titleSpan.textContent = tab.title || "Untitled Tab";

    const urlSpan = document.createElement("span");
    urlSpan.className = "tab-url";
    urlSpan.textContent = cleanUrlDisplay(tab.url || "");

    info.appendChild(titleSpan);
    info.appendChild(urlSpan);

    const actions = document.createElement("div");
    actions.className = "tab-actions";

    const btnClose = document.createElement("button");
    btnClose.className = "tab-btn-close";
    btnClose.title = "Close tab";
    // Close icon SVG
    btnClose.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" fill="currentColor"/></svg>`;
    
    // Stop propagation so clicking the button doesn't trigger tab activation
    btnClose.addEventListener("click", (e) => {
      e.stopPropagation();
      chrome.tabs.remove(tab.id, () => {
        loadTabsAndGroups();
      });
    });

    actions.appendChild(btnClose);

    const metadata = tabMetadata[tab.id] || {};
    const category = metadata.category || "Other";

    // Setup indicators container for badges (flames, gremlins, shields)
    const indicators = document.createElement("div");
    indicators.className = "tab-indicators";
    indicators.style.display = "flex";
    indicators.style.alignItems = "center";
    indicators.style.gap = "4px";

    // Group Shelter Status Indicator
    const isGrouped = tab.groupId !== undefined && tab.groupId !== -1 && tab.groupId !== chrome.tabs.TAB_GROUP_ID_NONE;
    if (isGrouped) {
      const shield = document.createElement("span");
      shield.textContent = "🛡️";
      shield.title = "Group Shelter active (enhanced productivity gains, halved penalties)";
      shield.style.cursor = "help";
      indicators.appendChild(shield);
    }

    // Overheating Alert Badge
    if (metadata.isOverheating) {
      const flame = document.createElement("span");
      flame.textContent = "🔥";
      flame.title = "Overheating! Social tab open for over 10 minutes (-3 pts/min)";
      flame.className = "tab-badge-overheat";
      flame.style.cursor = "help";
      flame.style.animation = "shake 0.4s infinite alternate";
      indicators.appendChild(flame);
      
      item.style.borderColor = "rgba(239, 68, 68, 0.4)";
      item.style.boxShadow = "rgba(239, 68, 68, 0.1) 0px 0px 8px";
    }

    // Forgotten Gremlin Alert Badge
    if (metadata.isGremlin) {
      const gremlin = document.createElement("span");
      gremlin.textContent = "👾";
      gremlin.title = "Forgotten Gremlin! Untouched tab open for over 15 minutes (-2 pts/min)";
      gremlin.className = "tab-badge-gremlin";
      gremlin.style.cursor = "help";
      indicators.appendChild(gremlin);
      
      item.style.borderColor = "rgba(168, 85, 247, 0.4)";
      item.style.boxShadow = "rgba(168, 85, 247, 0.1) 0px 0px 8px";
    }

    const tag = document.createElement("span");
    tag.className = `tab-category-tag tag-${category.toLowerCase().replace('/', '-')}`;
    tag.textContent = category;

    item.appendChild(img);
    item.appendChild(info);
    item.appendChild(indicators);
    item.appendChild(tag);
    item.appendChild(actions);

    // Click item to activate tab
    item.addEventListener("click", () => {
      chrome.tabs.update(tab.id, { active: true }, () => {
        // Highlight active visually
        document.querySelectorAll(".tab-item").forEach(el => el.classList.remove("active-tab"));
        item.classList.add("active-tab");
        
        // Fetch stats from active tab
        fetchTabContentStats(tab);
      });
    });

    return item;
  }

  /**
   * Strips prefix info from URLs to make them display cleaner
   * @param {string} urlStr 
   */
  function cleanUrlDisplay(urlStr) {
    if (!urlStr) return "";
    try {
      const url = new URL(urlStr);
      return url.hostname + (url.pathname !== "/" ? url.pathname : "");
    } catch {
      return urlStr;
    }
  }

  /**
   * Formats a duration in milliseconds to a readable string (e.g. "2m 14s active")
   * @param {number} ms 
   */
  function formatDuration(ms) {
    if (!ms || ms < 0) return "0s active";
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds}s active`;
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return `${minutes}m ${remainingSeconds}s active`;
  }

  /**
   * Sends a message to the clicked tab's content script to compute stats (word count, reading time)
   * @param {chrome.tabs.Tab} tab 
   */
  function fetchTabContentStats(tab) {
    // Show placeholder status
    activeTabStats.innerHTML = `
      <div class="stats-card">
        <div class="stats-title">${tab.title || "Loading..."}</div>
        <div style="font-size: 10px; color: var(--text-muted);">Analyzing page contents...</div>
      </div>
    `;

    // Content scripts can't run on chrome:// pages, file:// pages or extension pages
    if (!tab.url || tab.url.startsWith("chrome://") || tab.url.startsWith("chrome-extension://") || tab.url.startsWith("edge://") || tab.url.startsWith("about:")) {
      showFallbackStats(tab, "Content analysis unavailable");
      return;
    }

    // Try requesting statistics from content script
    chrome.tabs.sendMessage(tab.id, { action: "getPageStats" }, (response) => {
      if (chrome.runtime.lastError || !response || !response.success) {
        console.warn("Content script communication error:", chrome.runtime.lastError?.message);
        showFallbackStats(tab, "Content stats unavailable (refresh tab)");
      } else {
        renderStatsCard(tab.id, response.title || tab.title, response.wordCount, response.readingTime);
      }
    });
  }

  /**
   * Renders fallback stats when content script is not injected
   */
  function showFallbackStats(tab, message) {
    let durationMs = 0;
    if (tabMetadata[tab.id]) {
      durationMs = tabMetadata[tab.id].activeDuration;
      if (tabMetadata[tab.id].lastActivatedAt) {
        durationMs += (Date.now() - tabMetadata[tab.id].lastActivatedAt);
      }
    }
    const durationText = formatDuration(durationMs);

    activeTabStats.innerHTML = `
      <div class="stats-card">
        <div class="stats-title">${tab.title || "Untitled Tab"}</div>
        <div class="stats-details">
          <div class="stats-item">
            <svg viewBox="0 0 24 24" width="10" height="10"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z" fill="currentColor"/></svg>
            <span>${durationText}</span>
          </div>
          <span style="color: var(--text-muted); font-style: italic;">(${message})</span>
        </div>
      </div>
    `;
  }

  /**
   * Populates the footer active tab stats block with data
   * @param {number} tabId
   * @param {string} title 
   * @param {number} wordCount 
   * @param {string} readTime 
   */
  function renderStatsCard(tabId, title, wordCount, readTime) {
    let durationMs = 0;
    if (tabMetadata[tabId]) {
      durationMs = tabMetadata[tabId].activeDuration;
      if (tabMetadata[tabId].lastActivatedAt) {
        durationMs += (Date.now() - tabMetadata[tabId].lastActivatedAt);
      }
    }
    const durationText = formatDuration(durationMs);

    activeTabStats.innerHTML = `
      <div class="stats-card">
        <div class="stats-title" title="${title}">${title}</div>
        <div class="stats-details">
          <div class="stats-item">
            <svg viewBox="0 0 24 24" width="10" height="10"><path d="M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z" fill="currentColor"/></svg>
            <span>${wordCount.toLocaleString()} words</span>
          </div>
          <div class="stats-item">
            <svg viewBox="0 0 24 24" width="10" height="10"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" fill="currentColor"/></svg>
            <span>${readTime}</span>
          </div>
          <div class="stats-item">
            <svg viewBox="0 0 24 24" width="10" height="10"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z" fill="currentColor"/></svg>
            <span>${durationText}</span>
          </div>
        </div>
      </div>
    `;
  }
});
