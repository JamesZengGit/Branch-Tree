// BranchTree background worker.
//
// The whole product lives in the content script (the on-page overlay reads the
// conversation, stores the tree, and drives the site's own branch arrows).
// The worker's only job is the toolbar button: clicking it shows/hides the
// overlay in the current tab.

chrome.action.onClicked.addListener((tab) => {
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: 'BT_TOGGLE_OVERLAY' }).catch(() => {
    // No content script in this tab (not a chat site) — nothing to toggle.
  });
});
