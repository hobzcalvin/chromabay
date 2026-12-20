import { browser } from '$app/environment';
import { Capacitor } from '@capacitor/core';
import { dev } from '$app/environment';

import { checkForAppUpdate, resetUpdateSession } from '$lib/appUpdate';

// Enable iOS swipe back gesture using proper plugin
if (browser && Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios') {
  // Use the dedicated plugin for WebView configuration
  import('capacitor-plugin-ios-webview-configurator').then(({ setBackForwardNavigationGestures }) => {
    setBackForwardNavigationGestures(true);
    console.log('📱 iOS swipe back gesture enabled');
  }).catch(error => {
    console.log('📱 Swipe back plugin not available:', error);
  });
}

// Initialize live updates when app loads (only for native platforms and NOT in development).
// VITE_LOCAL is set by `build:dev` (the `ios:phone`/`ios`/`ios:sim` local-test builds), so a
// locally side-loaded build runs its OWN bundled assets instead of pulling the deployed GitHub
// Pages bundle over them — essential when testing an unpushed branch. Release/deploy builds use
// `build` (no VITE_LOCAL) so live updates stay on in production.
const isLocalBuild = import.meta.env.VITE_LOCAL === '1';
if (browser && Capacitor.isNativePlatform() && !dev && !isLocalBuild) {
  import('@capawesome/capacitor-live-update').then(({ LiveUpdate }) => {
    // Import App plugin for foreground detection
    import('@capacitor/app').then(({ App }) => {
      // The check itself lives in $lib/appUpdate (also run by tapping the version on Devices).
      const checkForUpdates = () => { void checkForAppUpdate({ manual: false }); };

      // One-time reconcile: if a NEW native binary was installed (build code changed), drop any
      // stale downloaded live-update bundle so the freshly-built built-in wins. Without this, a
      // native reinstall is silently overridden by an old downloaded bundle (the trap that froze
      // the app at the domain cutover). Only fires when the code actually changed vs last launch.
      const reconcileNativeBuild = async (): Promise<boolean> => {
        try {
          const { versionCode } = await LiveUpdate.getVersionCode();
          const stored = localStorage.getItem('nativeBuildCode');
          localStorage.setItem('nativeBuildCode', String(versionCode));
          if (stored != null && stored !== String(versionCode)) {
            const cur = await LiveUpdate.getCurrentBundle().catch(() => ({ bundleId: null as string | null }));
            if (cur?.bundleId) {
              console.log('📱 UPDATE: new native build → dropping stale bundle', cur.bundleId);
              await LiveUpdate.reset();
              await LiveUpdate.reload();
              return true; // reloading into the built-in bundle; don't continue this launch
            }
          }
        } catch (e) {
          console.error('📱 UPDATE: native-build reconcile failed', e);
        }
        return false;
      };

      // Reconcile a fresh native build first, then check for updates on app start.
      reconcileNativeBuild().then((didReset) => { if (!didReset) checkForUpdates(); });

      // Check for updates when app comes to foreground
      App.addListener('appStateChange', (state: { isActive: boolean }) => {
        if (state.isActive) {
          console.log('📱 UPDATE: App foregrounded, checking for updates...');
          resetUpdateSession(); // a declined update is offered again on the next foreground
          // Check for updates
          checkForUpdates();
        }
      });

    }).catch((error) => {
      console.error('📱 UPDATE: Failed to load App plugin:', error);
    });

    // Mark app as ready to prevent automatic rollback
    LiveUpdate.ready().catch((error) => {
      console.error('📱 UPDATE: Failed to mark app as ready:', error);
    });
  }).catch((error) => {
    console.error('📱 UPDATE: Failed to load LiveUpdate plugin:', error);
  });
} else if (dev) {
  console.log('📱 UPDATE: Live updates disabled in development mode');
}

// Save a pending pattern edit before the app can be killed: backgrounding (native) or hiding
// the page (web) comes before any force-quit, swipe-away or reload.
if (browser) {
  const flush = () => { import('$lib/flowStore').then(({ flushAutoSave }) => flushAutoSave()).catch(() => {}); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('pagehide', flush);
  if (Capacitor.isNativePlatform()) {
    import('@capacitor/app').then(({ App }) => {
      App.addListener('appStateChange', ({ isActive }) => { if (!isActive) flush(); });
    }).catch(() => {});
  }
}

// Handle app state changes - leave Interact view when foregrounded
if (browser && Capacitor.isNativePlatform()) {
  import('@capacitor/app').then(({ App }) => {
    App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        // App was foregrounded - check if we're on interact page
        if (window.location.pathname === '/interact') {
          // Navigate to home page
          window.location.href = '/';
        }
      }
    });
  }).catch(error => {
    console.log('📱 Failed to add app state listener:', error);
  });
}

// Android's back button or gesture: the previous page, or out of the app from the first one
// (the plugin's default does nothing there). iOS never fires this.
if (browser && Capacitor.getPlatform() === 'android') {
  import('@capacitor/app').then(({ App }) => {
    App.addListener('backButton', ({ canGoBack }) => {
      if (canGoBack) window.history.back();
      else void App.minimizeApp();
    });
  }).catch(() => {});
}

// Disable prerendering since the app uses browser-specific APIs
export const prerender = false;
export const ssr = false; 