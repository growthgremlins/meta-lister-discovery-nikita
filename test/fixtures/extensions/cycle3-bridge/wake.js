// Loading this extension page sends one message, which starts the service worker if it was stopped.
chrome.runtime.sendMessage({ dreidas: 'wake' }).catch(() => {});
