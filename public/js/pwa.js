// Registers the service worker (installable app + offline shell). Browsers
// only allow it on HTTPS or localhost; elsewhere this quietly does nothing.
if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('[pwa] service worker not registered:', err.message));
  });
}
