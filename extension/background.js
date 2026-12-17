// Open the side panel when the toolbar icon is clicked. The side panel stays
// open while the reply streams, unlike a popup that closes on blur.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
