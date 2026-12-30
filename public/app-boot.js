// SeraVault boot script — loaded synchronously from <head> in index.html.
//
// This used to be two inline <script> blocks. It is an external file so the
// Content-Security-Policy can omit script-src 'unsafe-inline': with inline
// script allowed, any HTML-injection bug becomes script execution next to the
// unlocked vault key.

// Immediate version check before any app code loads
(function() {
  // The version comes from <meta name="app-version"> in index.html, which is
  // always fetched fresh (no-cache). This file itself is version-free, so a
  // cached copy of it can never report a stale version.
  const meta = document.querySelector('meta[name="app-version"]');
  const APP_VERSION = meta && meta.getAttribute('content');
  if (!APP_VERSION) return;
  const lastVersion = localStorage.getItem('app_version');

  if (lastVersion && lastVersion !== APP_VERSION) {
    console.log('🔄 Version mismatch detected in HTML, clearing stale app cache...');

    // Set new version FIRST to prevent reload loop
    localStorage.setItem('app_version', APP_VERSION);

    // Clear stale localStorage — but PRESERVE durable credential and
    // identity state. Wiping these on every deploy destroys the local
    // biometric/hardware credential list (prf_credentials_*), device
    // identity, and unlock-convenience state, which is what caused
    // "no passkeys available" / the fingerprint option disappearing
    // after updates. A version bump swaps ASSETS; it must not evict the
    // data users need to unlock their vault.
    //
    // Match by prefix so per-user (`${uid}`-suffixed) keys are covered.
    const keepPrefixes = [
      'app_version',
      'prf_credentials_',            // PRF credential list (fingerprint / hardware key)
      'biometric_credential_',       // legacy single-credential hint
      'biometric_key_',              // legacy key hint
      'biometric_prompt_dismissed_', // per-user prompt dismissal
      'biometric_prompt_snoozed_until_',
      'sv_device_id',                // stable per-device identity
      'sv_auto_unlock_optout_',      // per-user: user cancelled the load-time unlock prompt
      'sv_last_unlock_method_',      // per-user: how the vault was last unlocked here
      'rememberChoice_',             // remembered unlock method
      'rememberPrivateKey_',         // remembered-key opt-in
      'privateKeyExpiry',            // remembered-key expiry
      'i18nextLng',                  // language preference
      'seravault-supabase-session',  // sign-in
    ];
    const shouldKeep = (key) => keepPrefixes.some((p) => key === p || key.startsWith(p));
    const keys = Object.keys(localStorage);
    keys.forEach(key => {
      if (!shouldKeep(key)) {
        localStorage.removeItem(key);
      }
    });

    // Clear sessionStorage
    sessionStorage.clear();

    // Perform async cleanup operations
    const cleanupPromises = [];

    // Unregister service workers
    if ('serviceWorker' in navigator) {
      cleanupPromises.push(
        navigator.serviceWorker.getRegistrations().then(regs => {
          return Promise.all(regs.map(reg => reg.unregister()));
        })
      );
    }

    // Clear all caches
    if ('caches' in window) {
      cleanupPromises.push(
        caches.keys().then(names => {
          return Promise.all(names.map(name => caches.delete(name)));
        })
      );
    }

    // Wait for cleanup to complete, then reload
    Promise.all(cleanupPromises).finally(() => {
      // Force reload without any cache. Keep the rest of the address: emailed
      // links carry their token or invitation in it.
      const url = new URL(window.location.href);
      url.searchParams.set('nocache', String(Date.now()));
      window.location.href = url.href;
    });
  } else {
    localStorage.setItem('app_version', APP_VERSION);
  }
})();

// PWA service worker registration: navigator.serviceWorker.register('/sw.js')
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/sw.js');
  });
}
