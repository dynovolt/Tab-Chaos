/**
 * Tab Chaos - Content Script
 * Injected into matching web pages to interact with page content, report stats,
 * and draw floating pixel HUD overlays when tabs overheat or become gremlins.
 */

console.log("Tab Chaos content script loaded on:", window.location.href);

let hudRoot = null;

// Initialize: Query current tab status from background on page load
chrome.runtime.sendMessage({ action: "getCurrentTabStatus" }, (response) => {
  if (chrome.runtime.lastError) {
    console.warn("Could not retrieve initial tab status:", chrome.runtime.lastError.message);
    return;
  }
  if (response && response.success) {
    updateOverlay(response.isOverheating, response.isGremlin);
  }
});

// Listen for messages from the popup or background script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("Content script received message:", message);

  if (message.action === "getPageStats") {
    const stats = getPageStats();
    sendResponse(stats);
  }

  if (message.action === "tabStatusUpdated") {
    updateOverlay(message.isOverheating, message.isGremlin);
  }
  
  return true; // Keep message channel open
});

/**
 * Renders or updates a floating pixel-art HUD overlay inside the DOM.
 * @param {boolean} isOverheating 
 * @param {boolean} isGremlin 
 */
function updateOverlay(isOverheating, isGremlin) {
  // If neither state is active, dismantle the overlay
  if (!isOverheating && !isGremlin) {
    if (hudRoot) {
      hudRoot.remove();
      hudRoot = null;
    }
    return;
  }

  // Create HUD root structure if not present
  if (!hudRoot) {
    hudRoot = document.createElement("div");
    hudRoot.id = "tab-chaos-hud-root";
    
    // Inject Stylesheet
    const style = document.createElement("style");
    style.textContent = `
      #tab-chaos-hud-root {
        position: fixed;
        bottom: 24px;
        right: 24px;
        z-index: 2147483647;
        pointer-events: none;
        font-family: 'Share Tech Mono', 'Courier New', Courier, monospace;
        display: flex;
        flex-direction: column;
        gap: 8px;
        user-select: none;
      }
      .tc-widget {
        background: #000000;
        border: 3px double #ffffff;
        padding: 8px 12px;
        display: flex;
        align-items: center;
        gap: 10px;
        color: #ffffff;
        font-size: 11px;
        font-weight: bold;
        letter-spacing: 0.05em;
        box-shadow: 4px 4px 0px rgba(0, 0, 0, 0.8);
        image-rendering: pixelated;
        opacity: 0.92;
        animation: tc-slide-in 0.25s ease-out;
      }
      .tc-widget-overheat {
        border-color: #ff0055;
        color: #ff0055;
        box-shadow: 0 0 10px rgba(255, 0, 85, 0.4), 4px 4px 0px rgba(0, 0, 0, 0.8);
      }
      .tc-widget-gremlin {
        border-color: #a855f7;
        color: #a855f7;
        box-shadow: 0 0 10px rgba(168, 85, 247, 0.4), 4px 4px 0px rgba(0, 0, 0, 0.8);
      }
      .tc-emoji {
        font-size: 14px;
        display: inline-block;
      }
      .tc-flame-wrapper {
        position: relative;
        display: inline-flex;
      }
      .tc-smoke-particle {
        position: absolute;
        top: -4px;
        left: 4px;
        width: 3px;
        height: 3px;
        background: #ff0055;
        opacity: 0;
        animation: tc-smoke-rise 1.2s infinite linear;
      }
      .tc-smoke-2 {
        left: 8px;
        background: #fff300;
        animation-delay: 0.4s;
      }
      .tc-smoke-3 {
        left: 2px;
        background: #ff9900;
        animation-delay: 0.8s;
      }
      @keyframes tc-slide-in {
        from { transform: translateX(120px); opacity: 0; }
        to { transform: translateX(0); opacity: 0.92; }
      }
      @keyframes tc-smoke-rise {
        0% {
          transform: translateY(0) scale(1);
          opacity: 0.8;
        }
        50% {
          transform: translateY(-8px) translateX(2px) scale(1.3);
          opacity: 0.5;
        }
        100% {
          transform: translateY(-16px) translateX(-2px) scale(0.7);
          opacity: 0;
        }
      }
      .tc-float-anim {
        animation: tc-hover 2s infinite ease-in-out;
      }
      @keyframes tc-hover {
        0%, 100% { transform: translateY(0); }
        50% { transform: translateY(-4px); }
      }
    `;
    hudRoot.appendChild(style);
    
    // Safety check: wait for body to load if document isn't fully ready
    if (document.body) {
      document.body.appendChild(hudRoot);
    } else {
      window.addEventListener("DOMContentLoaded", () => {
        document.body.appendChild(hudRoot);
      });
    }
  }

  // Clear existing items in HUD container (retaining style)
  const existingWidgets = hudRoot.querySelectorAll(".tc-widget");
  existingWidgets.forEach(w => w.remove());

  // Render Overheating Alert Widget
  if (isOverheating) {
    const overheatWidget = document.createElement("div");
    overheatWidget.className = "tc-widget tc-widget-overheat tc-float-anim";
    overheatWidget.innerHTML = `
      <div class="tc-flame-wrapper">
        <span class="tc-emoji">🔥</span>
        <div class="tc-smoke-particle"></div>
        <div class="tc-smoke-particle tc-smoke-2"></div>
        <div class="tc-smoke-particle tc-smoke-3"></div>
      </div>
      <span>TAB OVERHEATING! [-3 PTS]</span>
    `;
    hudRoot.appendChild(overheatWidget);
  }

  // Render Gremlin Alert Widget
  if (isGremlin) {
    const gremlinWidget = document.createElement("div");
    gremlinWidget.className = "tc-widget tc-widget-gremlin tc-float-anim";
    gremlinWidget.innerHTML = `
      <span class="tc-emoji" style="animation: shake 0.4s infinite alternate;">👾</span>
      <span>FORGOTTEN GREMLIN! [-2 PTS]</span>
    `;
    hudRoot.appendChild(gremlinWidget);
  }
}

/**
 * Calculates page statistics like word count and estimated reading time
 * @returns {object} Page statistics
 */
function getPageStats() {
  try {
    const bodyText = document.body.innerText || "";
    // Clean up text and split by spaces to get words
    const words = bodyText.trim().split(/\s+/).filter(word => word.length > 0);
    const wordCount = words.length;
    
    // Average reading speed is 200 words per minute
    const readingTimeMinutes = Math.max(1, Math.round(wordCount / 200));

    return {
      success: true,
      wordCount: wordCount,
      readingTime: `${readingTimeMinutes} min read`,
      title: document.title,
      url: window.location.href
    };
  } catch (error) {
    console.error("Error calculating page stats:", error);
    return {
      success: false,
      error: error.message
    };
  }
}
