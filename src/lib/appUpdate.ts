// App updates: the native app downloads newer web bundles from GitHub Pages (Capawesome
// LiveUpdate) and asks before restarting into one. The web app is always the latest on reload,
// so there it only checks whether a reload would bring something new.
//
// Run automatically at launch and on every foreground ($routes/+layout.ts), and by hand by
// tapping the version on the Devices page (`manual`), which also reports "up to date".
//
// We ask rather than auto-apply because applying restarts the app: anything typed but not yet
// sent (a Wi-Fi password, a half-entered LED count) would be lost without warning.
import { Capacitor } from '@capacitor/core';
import { dev } from '$app/environment';

let askedThisSession = false;
let checking = false;

/** A declined update is offered again after this (the app came back to the foreground). */
export function resetUpdateSession() { askedThisSession = false; }

// Numeric semver compare (drops any 'v' prefix): >0 when a > b. We only ever offer a STRICTLY
// higher version: the App Store build ships as X.Y.0 and deploys use the X.Y.N line, so each
// new deployment is eligible while older/incompatible lines can't replace the released binary.
export function cmpVersion(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

async function fetchManifest(): Promise<{ version?: string; downloadUrl?: string } | null> {
  // Follow this build's own channel: main, or the experimental branch it came from.
  const { liveUpdateManifestUrl } = await import('$lib/channel');
  const res = await fetch(`${liveUpdateManifestUrl()}?t=${Date.now()}`, { cache: 'no-cache' });
  return res.ok ? res.json() : null;
}

/**
 * Check for a newer app and offer it. Returns a sentence for the user when `manual`
 * (what happened), or null when there's nothing to say.
 */
export async function checkForAppUpdate({ manual }: { manual: boolean }): Promise<string | null> {
  if (checking) return manual ? 'Already checking for an update…' : null;
  if (!manual && askedThisSession) return null;
  const native = Capacitor.isNativePlatform();
  if (dev) return manual ? 'This is a development build; it updates from your dev server.' : null;
  if (native && import.meta.env.VITE_LOCAL === '1') {
    return manual ? 'This is a locally installed build, so it doesn’t take live updates.' : null;
  }

  checking = true;
  let accepted = false;
  try {
    if (!native) {
      const manifest = await fetchManifest();
      const running = import.meta.env.VITE_VERSION as string | undefined;
      if (manifest?.version && running && cmpVersion(manifest.version, running) > 0) {
        if (confirm(`Version ${manifest.version} is available (you have ${running}). Reload now?`)) location.reload();
        return null;
      }
      return manual ? `You have the latest version (${running ?? 'unknown'}).` : null;
    }

    const { LiveUpdate } = await import('@capawesome/capacitor-live-update');
    const [versionInfo, readyInfo] = await Promise.all([
      LiveUpdate.getVersionName(),
      LiveUpdate.ready().catch(() => ({ currentBundleId: null as string | null })),
    ]);
    // A downloaded bundle's id carries its version; a fresh install runs the binary's own.
    const current = readyInfo.currentBundleId?.startsWith('github-pages-')
      ? readyInfo.currentBundleId.replace('github-pages-', '')
      : versionInfo.versionName;

    const manifest = await fetchManifest();
    if (!manifest?.version || cmpVersion(manifest.version, current) <= 0) {
      console.log('📱 UPDATE: up to date', current, manifest?.version);
      return manual ? `You have the latest version (${current}).` : null;
    }

    askedThisSession = true;
    if (!confirm(`A new version (${manifest.version}) is available. Update and restart the app now?`)) return null;
    accepted = true;

    const bundleId = `github-pages-${manifest.version}`;
    const download = () => LiveUpdate.downloadBundle({ url: manifest.downloadUrl!, bundleId });
    try {
      await download();
    } catch (e: any) {
      if (!e?.errorMessage?.includes('bundle already exists') && !String(e?.message ?? '').includes('already exists')) throw e;
      await LiveUpdate.deleteBundle({ bundleId });
      await download();
    }
    await LiveUpdate.setNextBundle({ bundleId });
    await LiveUpdate.reload();
    return null;
  } catch (error) {
    console.error('📱 UPDATE: check failed', error);
    if (accepted) { alert('Couldn’t download or apply the update. Please try again later.'); return null; }
    if (manual) return 'Couldn’t check for an update. Are you online?';
    return null;
  } finally {
    checking = false;
  }
}
