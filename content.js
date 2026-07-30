/**
 * Tab Chaos - Content Script
 * Injected into matching web pages to interact with page content and report statistics back to the extension popup.
 */

console.log("Tab Chaos content script loaded on:", window.location.href);

// Listen for messages from the popup or background script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("Content script received message:", message);

  if (message.action === "getPageStats") {
    const stats = getPageStats();
    sendResponse(stats);
  }
  
  return true; // Keep message channel open
});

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
