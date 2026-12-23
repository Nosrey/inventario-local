export const VERSION_QUERY_PARAM = '_v';

/**
 * Checks whether a remote version.json payload represents a different (newer) build
 * than the currently running bundle.
 */
export function isNewerRemoteVersion(currentVersion, remotePayload) {
  const cur = String(currentVersion || '').trim();
  const next = String(remotePayload?.version || '').trim();
  if (!cur || !next) return false;
  return cur !== next;
}

/**
 * Builds a cache-busting URL placing `?_v=<version>` BEFORE any `#hash` route,
 * so HashRouter preserves the exact active page while forcing Chrome/Safari/WebView
 * to fetch the fresh index.html instead of a cached copy.
 */
export function buildCacheBustedUrl(currentHref, version) {
  try {
    const url = new URL(currentHref);
    url.searchParams.set(VERSION_QUERY_PARAM, String(version || Date.now()));
    return url.toString();
  } catch {
    return currentHref;
  }
}

/**
 * Removes the temporary `?_v=...` query param from the address bar after reload
 * without reloading the page or changing the active HashRouter route.
 */
export function stripVersionQueryParam(win = typeof window !== 'undefined' ? window : null) {
  if (!win || !win.location || !win.history?.replaceState) return;
  try {
    const url = new URL(win.location.href);
    if (!url.searchParams.has(VERSION_QUERY_PARAM)) return;
    url.searchParams.delete(VERSION_QUERY_PARAM);
    win.history.replaceState(win.history.state, '', url.toString());
  } catch {
    // ignore URL manipulation errors
  }
}

/**
 * Detects Webpack / React.lazy chunk load failures that occur when an open tab
 * tries to load a lazy route whose JS/CSS chunk hash changed after a new deploy.
 */
export function isChunkLoadError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const msg = String(err.message || err || '');
  return (
    name === 'ChunkLoadError' ||
    /loading chunk \S+ failed/i.test(msg) ||
    /loading css chunk \S+ failed/i.test(msg) ||
    /failed to fetch dynamically imported module/i.test(msg)
  );
}

/**
 * Clears any HTTP Cache Storage entries (preserving localStorage/IndexedDB completely)
 * and navigates to a cache-busted URL on the exact same route.
 */
export async function applyHardAppUpdate(targetVersion) {
  if (typeof window === 'undefined') return;
  try {
    // Trigger pagehide so any debounced localStorage saves flush before navigation
    window.dispatchEvent(new Event('pagehide'));
  } catch {
    // ignore
  }

  try {
    if (typeof window.caches !== 'undefined' && typeof window.caches.keys === 'function') {
      const keys = await window.caches.keys();
      await Promise.all(keys.map((k) => window.caches.delete(k).catch(() => false)));
    }
  } catch {
    // ignore cache clear failures
  }

  const nextUrl = buildCacheBustedUrl(window.location.href, targetVersion || Date.now());
  window.location.replace(nextUrl);
}
