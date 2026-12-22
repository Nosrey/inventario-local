import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { db } from '../firebase';
import { collection, disableNetwork, doc, enableNetwork, onSnapshot } from 'firebase/firestore';
import {
  SALES_QUEUE_EVENT,
  loadSalesQueue,
  processSalesQueue,
  removeSaleFromQueue,
} from '../utils/salesQueue';
import { deriveProductGroups } from '../utils/productVariants';

const DataContext = createContext(null);

export function DataProvider({ children, user }) {
  const uid = user?.uid || null;

  const [productsMap, setProductsMap] = useState({});   // {docId: { docId, ... }}
  const [inventories, setInventories] = useState([]);   // [{id, ...}]
  const [brands, setBrands] = useState([]);             // [{id, ...}]
  const [usersMap, setUsersMap] = useState({});         // {uid: { uid, ... }}
  const [debtors, setDebtors] = useState([]);           // [{id, ...}]
  const [settings, setSettings] = useState({ dolarBCV: 0, dolarParalelo: 0 });
  const [loading, setLoading] = useState(true);

  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );
  const [pendingSales, setPendingSales] = useState(() => loadSalesQueue(uid));
  const [isSyncingQueue, setIsSyncingQueue] = useState(false);
  const firestoreNetworkEnabledRef = useRef(true);
  const probeInFlightRef = useRef(null);
  const consecutiveFailuresRef = useRef(0);

  const setFirestoreNetwork = useCallback(async (shouldBeOnline) => {
    if (process.env.NODE_ENV === 'test') return;
    if (firestoreNetworkEnabledRef.current === shouldBeOnline) return;
    firestoreNetworkEnabledRef.current = shouldBeOnline;
    try {
      if (shouldBeOnline) {
        await enableNetwork(db);
      } else {
        await disableNetwork(db);
      }
    } catch {
      // ignore network toggle errors
    }
  }, []);

  // Active reachability probe using Image (avoids window.fetch so browser extensions
  // wrapping fetch never throw unhandled rejections while offline).
  // Requires 2 consecutive timeouts before disabling Firestore so brief Wi-Fi hiccups
  // never cause network flapping / full snapshot re-renders.
  const checkConnectivity = useCallback(async ({ immediateOffline = false } = {}) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      consecutiveFailuresRef.current = 2;
      setIsOnline(false);
      await setFirestoreNetwork(false);
      return false;
    }
    if (typeof Image === 'undefined' || process.env.NODE_ENV === 'test') {
      consecutiveFailuresRef.current = 0;
      setIsOnline(true);
      return true;
    }
    if (probeInFlightRef.current) {
      return probeInFlightRef.current;
    }

    const probePromise = new Promise((resolve) => {
      let done = false;
      const img = new Image();
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 6500);
      img.onload = () => finish(true);
      img.onerror = () => finish(false);
      img.src = `https://www.gstatic.com/images/branding/product/1x/googleg_16dp.png?t=${Date.now()}`;
    }).then(async (reachable) => {
      if (reachable) {
        consecutiveFailuresRef.current = 0;
        setIsOnline(true);
        await setFirestoreNetwork(true);
        return true;
      }
      consecutiveFailuresRef.current += 1;
      if (immediateOffline || consecutiveFailuresRef.current >= 2) {
        setIsOnline(false);
        await setFirestoreNetwork(false);
        return false;
      }
      return true;
    }).finally(() => {
      probeInFlightRef.current = null;
    });

    probeInFlightRef.current = probePromise;
    return probePromise;
  }, [setFirestoreNetwork]);

  const reportConnectionIssue = useCallback(() => {
    consecutiveFailuresRef.current = 2;
    setIsOnline(false);
    setFirestoreNetwork(false);
    setTimeout(() => {
      checkConnectivity({ immediateOffline: true }).catch(() => {});
    }, 3500);
  }, [checkConnectivity, setFirestoreNetwork]);

  // Sync browser online/offline events + periodic active reachability check
  useEffect(() => {
    const handleOnline = () => {
      checkConnectivity().catch(() => {});
    };
    const handleOffline = () => {
      consecutiveFailuresRef.current = 2;
      setIsOnline(false);
      setFirestoreNetwork(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    checkConnectivity().catch(() => {});
    const probeInterval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      checkConnectivity().catch(() => {});
    }, 25000);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      clearInterval(probeInterval);
    };
  }, [checkConnectivity, setFirestoreNetwork]);

  // Keep pendingSales in sync with localStorage changes (same tab + cross-tab)
  useEffect(() => {
    setPendingSales(loadSalesQueue(uid));
    const refresh = () => setPendingSales(loadSalesQueue(uid));
    window.addEventListener(SALES_QUEUE_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(SALES_QUEUE_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [uid]);

  const syncPendingSales = useCallback(async () => {
    const current = loadSalesQueue(uid);
    if (current.length === 0) {
      return { syncedCount: 0, failedCount: 0, remainingCount: 0, lastError: null };
    }
    setIsSyncingQueue(true);
    try {
      await setFirestoreNetwork(true);
      const res = await processSalesQueue({ db, uid });
      setPendingSales(loadSalesQueue(uid));
      return res;
    } finally {
      setIsSyncingQueue(false);
    }
  }, [uid, setFirestoreNetwork]);

  const discardPendingSale = useCallback((saleId) => {
    const next = removeSaleFromQueue(uid, saleId);
    setPendingSales(next);
  }, [uid]);

  // Auto-sync when coming back online or on periodic check while pending sales exist
  useEffect(() => {
    if (!isOnline || pendingSales.length === 0) return undefined;
    // Try shortly after online/pending change
    const initialTimer = setTimeout(() => {
      syncPendingSales().catch(() => {});
    }, 1200);
    const interval = setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      syncPendingSales().catch(() => {});
    }, 20000);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [isOnline, pendingSales.length, syncPendingSales]);

  useEffect(() => {
    let gotP = false, gotI = false, gotB = false, gotS = false;
    const maybeDone = () => { if (gotP && gotI && gotB && gotS) setLoading(false); };

    const unsubProducts = onSnapshot(collection(db, 'products'), (snap) => {
      const changes = snap.docChanges();
      if (changes.length > 0) {
        setProductsMap(prev => {
          const next = { ...prev };
          changes.forEach(c => {
            const id = c.doc.id;
            if (c.type === 'removed') delete next[id];
            else next[id] = { docId: id, ...c.doc.data() };
          });
          return next;
        });
      }
      gotP = true; maybeDone();
    }, () => { gotP = true; maybeDone(); });

    const unsubInventories = onSnapshot(collection(db, 'inventories'), (snap) => {
      const changes = snap.docChanges();
      if (changes.length > 0) {
        setInventories(prev => {
          const map = new Map(prev.map(i => [i.id, i]));
          changes.forEach(c => {
            const id = c.doc.id;
            if (c.type === 'removed') map.delete(id);
            else map.set(id, { id, ...c.doc.data() });
          });
          return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
        });
      }
      gotI = true; maybeDone();
    }, () => { gotI = true; maybeDone(); });

    const unsubBrands = onSnapshot(collection(db, 'brands'), (snap) => {
      const changes = snap.docChanges();
      if (changes.length > 0) {
        setBrands(prev => {
          const map = new Map(prev.map(b => [b.id, b]));
          changes.forEach(c => {
            const id = c.doc.id;
            if (c.type === 'removed') map.delete(id);
            else map.set(id, { id, ...c.doc.data() });
          });
          return Array.from(map.values()).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        });
      }
      gotB = true; maybeDone();
    }, () => { gotB = true; maybeDone(); });

    const unsubSettings = onSnapshot(
      doc(db, 'settings', 'main'),
      { includeMetadataChanges: true },
      (snap) => {
        const data = snap.exists() ? snap.data() : {};
        const nextBcv = parseFloat(data.dolarBCV) || 0;
        const nextPar = parseFloat(data.dolarParalelo) || 0;
        setSettings((prev) =>
          prev.dolarBCV === nextBcv && prev.dolarParalelo === nextPar
            ? prev
            : { dolarBCV: nextBcv, dolarParalelo: nextPar }
        );
        // If Firestore drops to cache-only after initial load, trigger a real connectivity probe
        if (gotS && snap.metadata?.fromCache) {
          checkConnectivity().catch(() => {});
        } else if (snap.metadata && snap.metadata.fromCache === false) {
          consecutiveFailuresRef.current = 0;
          setIsOnline(true);
        }
        gotS = true; maybeDone();
      },
      () => { gotS = true; maybeDone(); }
    );

    const unsubUsers = onSnapshot(collection(db, 'users'), (snap) => {
      const changes = snap.docChanges();
      if (changes.length === 0) return;
      setUsersMap(prev => {
        const next = { ...prev };
        changes.forEach(c => {
          const id = c.doc.id;
          if (c.type === 'removed') delete next[id];
          else next[id] = { uid: id, ...c.doc.data() };
        });
        return next;
      });
    }, () => {/* ignore users errors */});

    const unsubDebtors = onSnapshot(collection(db, 'debtors'), (snap) => {
      const changes = snap.docChanges();
      if (changes.length === 0) return;
      setDebtors(prev => {
        const map = new Map(prev.map(d => [d.id, d]));
        changes.forEach(c => {
          const id = c.doc.id;
          if (c.type === 'removed') map.delete(id);
          else map.set(id, { id, ...c.doc.data() });
        });
        const toMs = (d) => {
          const ts = d?.createdAt;
          if (ts && typeof ts.toMillis === 'function') return ts.toMillis();
          if (ts && typeof ts.seconds === 'number') return ts.seconds * 1000;
          const parsed = d?.createdAtISO ? Date.parse(d.createdAtISO) : 0;
          return Number.isFinite(parsed) ? parsed : 0;
        };
        return Array.from(map.values()).sort((a, b) => toMs(b) - toMs(a));
      });
    }, () => {/* ignore debtors errors */});

    return () => {
      try { unsubProducts(); } catch {}
      try { unsubInventories(); } catch {}
      try { unsubBrands(); } catch {}
      try { unsubSettings(); } catch {}
      try { unsubUsers(); } catch {}
      try { unsubDebtors(); } catch {}
    };
  }, [checkConnectivity]);

  const products = useMemo(() => Object.values(productsMap), [productsMap]);
  const productGroups = useMemo(
    () => deriveProductGroups(products, inventories),
    [products, inventories]
  );
  const productGroupsMap = useMemo(() => {
    const m = {};
    for (const g of productGroups) m[g.groupId] = g;
    return m;
  }, [productGroups]);
  const openDebtsCount = useMemo(
    () => debtors.filter((d) => d?.status === 'open').length,
    [debtors]
  );

  const value = useMemo(() => ({
    loading,
    products,
    productsMap,
    productGroups,
    productGroupsMap,
    inventories,
    brands,
    settings,
    usersMap,
    debtors,
    openDebtsCount,
    isOnline,
    pendingSales,
    isSyncingQueue,
    syncPendingSales,
    discardPendingSale,
    reportConnectionIssue,
    checkConnectivity,
  }), [
    loading,
    products,
    productsMap,
    productGroups,
    productGroupsMap,
    inventories,
    brands,
    settings,
    usersMap,
    debtors,
    openDebtsCount,
    isOnline,
    pendingSales,
    isSyncingQueue,
    syncPendingSales,
    discardPendingSale,
    reportConnectionIssue,
    checkConnectivity,
  ]);

  return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
}

export function useData() {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used within DataProvider');
  return ctx;
}
