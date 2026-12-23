import { useCallback, useEffect, useRef, useState } from 'react';
import { APP_BUILD_VERSION } from '../buildVersion';
import {
  applyHardAppUpdate,
  isNewerRemoteVersion,
  stripVersionQueryParam,
} from '../utils/appUpdate';

const MIN_CHECK_GAP_MS = 3 * 60 * 1000;  // At most once every 3 min on wake/focus
const SNOOZE_DURATION_MS = 15 * 60 * 1000;

/**
 * Watches `${PUBLIC_URL}/version.json` (static 70-byte file on GitHub Pages — 0 Firestore reads,
 * 0 background polling timers). Only checks on boot, when returning to the app/tab, or when
 * internet reconnects. Never fires while offline and never interrupts an active sale.
 */
export function useAppUpdate({ isOnline = true } = {}) {
  const [availableVersion, setAvailableVersion] = useState(null); // { version, builtAt }
  const [snoozedUntil, setSnoozedUntil] = useState(0);
  const [isApplying, setIsApplying] = useState(false);

  const lastCheckAtRef = useRef(0);
  const inFlightRef = useRef(false);

  // Clean temporary ?_v=... query param right after landing on a freshly reloaded build
  useEffect(() => {
    stripVersionQueryParam();
  }, []);

  const checkForUpdate = useCallback(async ({ force = false } = {}) => {
    if (process.env.NODE_ENV !== 'production') return false;
    if (typeof window === 'undefined' || typeof fetch !== 'function') return false;
    if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) return false;
    if (inFlightRef.current) return false;

    const now = Date.now();
    if (!force && now - lastCheckAtRef.current < MIN_CHECK_GAP_MS) {
      return false;
    }

    inFlightRef.current = true;
    lastCheckAtRef.current = now;

    try {
      const basePath = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
      const url = `${basePath}/version.json?t=${now}`;
      const res = await fetch(url, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (isNewerRemoteVersion(APP_BUILD_VERSION, data)) {
        setAvailableVersion({
          version: String(data.version),
          builtAt: data.builtAt || null,
        });
        return true;
      }
      return false;
    } catch {
      // Soft ignore while offline / flaky network
      return false;
    } finally {
      inFlightRef.current = false;
    }
  }, [isOnline]);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return undefined;
    if (!isOnline) return undefined;

    // 1. Check once shortly after mount (catches tabs left open since yesterday)
    const initialTimer = setTimeout(() => {
      checkForUpdate({ force: true }).catch(() => {});
    }, 8000);

    // 2. Check when user wakes/returns to the app or reconnects (event-driven, zero polling)
    const handleResume = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      checkForUpdate().catch(() => {});
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('focus', handleResume);
    window.addEventListener('online', handleResume);

    return () => {
      clearTimeout(initialTimer);
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('online', handleResume);
    };
  }, [isOnline, checkForUpdate]);

  const applyUpdate = useCallback(async () => {
    setIsApplying(true);
    await applyHardAppUpdate(availableVersion?.version || Date.now());
  }, [availableVersion]);

  const snoozeUpdate = useCallback(() => {
    setSnoozedUntil(Date.now() + SNOOZE_DURATION_MS);
  }, []);

  // Re-surface the banner after snooze expires if still not updated
  useEffect(() => {
    if (!availableVersion || !snoozedUntil) return undefined;
    const waitMs = snoozedUntil - Date.now();
    if (waitMs <= 0) {
      setSnoozedUntil(0);
      return undefined;
    }
    const timer = setTimeout(() => setSnoozedUntil(0), waitMs);
    return () => clearTimeout(timer);
  }, [availableVersion, snoozedUntil]);

  const isUpdateVisible = Boolean(availableVersion) && Date.now() >= snoozedUntil;

  return {
    hasUpdate: Boolean(availableVersion),
    isUpdateVisible,
    availableVersion,
    isApplying,
    checkForUpdate,
    applyUpdate,
    snoozeUpdate,
  };
}
