import React, { useState, useRef, useEffect, useCallback } from 'react';
import './Transfers.css';
import AddProductButton from '../AddProductButton/AddProductButton.js';
import QtyButton from '../UI/QtyButton';
import ProductSearchModalTransfers from './ProductSearchModalTransfers/ProductSearchModalTransfers.js';
import ImageViewerModal from '../ImageViewerModal/ImageViewerModal';
import { useData } from '../../context/DataProvider.jsx';
import { doc, serverTimestamp, runTransaction } from 'firebase/firestore';
import { db } from '../../firebase.js';
import {
  buildTransferFingerprint,
  getDefaultPosInventory,
  getDefaultWarehouseInventory,
  getInventoryRoleLabel,
} from '../../utils/inventoryActions.js';

function Transfers({ user }) {
  const { products, productsMap, inventories, settings, isOnline, reportConnectionIssue } = useData();
  useEffect(() => {
    document.body.classList.add('app-theme-active');
    document.documentElement.classList.add('app-theme-active');
    return () => {
      document.body.classList.remove('app-theme-active');
      document.documentElement.classList.remove('app-theme-active');
    };
  }, []);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [items, setItems] = useState([]); // reserved items for transfer
  const [fromInventoryId, setFromInventoryId] = useState(inventories?.[0]?.id || '');
  const [toInventoryId, setToInventoryId] = useState(inventories?.[1]?.id || (inventories?.[0]?.id || ''));
  const [showFromMenu, setShowFromMenu] = useState(false);
  const [showToMenu, setShowToMenu] = useState(false);

  const fromRef = useRef(null);
  const toRef = useRef(null);

  // --- local cache & interaction guards ---
  const isMountedRef = useRef(true);
  const userInteractedRef = useRef(false);
  const quickLoadedRef = useRef(false);
  const loadedFromCacheRef = useRef(false);
  const [transferNotice, setTransferNotice] = useState(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [isTransferring, setIsTransferring] = useState(false);
  const transferringRef = useRef(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewerSrc, setViewerSrc] = useState(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const makeCacheKeys = useCallback(() => {
    const keys = [];
    if (user?.uid) keys.push(`transfers:state:${user.uid}`);
    keys.push('transfers:state:anon');
    return keys;
  }, [user?.uid]);

  const persistTransfersStateSync = useCallback((nextItems, nextFromId, nextToId) => {
    try {
      const payload = {
        items: Array.isArray(nextItems) ? nextItems : [],
        fromInventoryId: nextFromId || '',
        toInventoryId: nextToId || '',
        savedAt: Date.now(),
      };
      const serialized = JSON.stringify(payload);
      if (user?.uid) localStorage.setItem(`transfers:state:${user.uid}`, serialized);
      localStorage.setItem('transfers:state:anon', serialized);
    } catch (e) {
      console.warn('Could not persist transfers cache:', e);
    }
  }, [user?.uid]);

  // Quick load on mount to restore UI state fast (doesn't depend on inventories)
  useEffect(() => {
    if (quickLoadedRef.current) return;
    try {
      const keys = makeCacheKeys();
      let raw = null;
      for (const k of keys) {
        const r = localStorage.getItem(k);
        if (r) { raw = r; break; }
      }
      if (!raw) { quickLoadedRef.current = true; return; }
      const parsed = JSON.parse(raw);
      if (!parsed) { quickLoadedRef.current = true; return; }
      if (Array.isArray(parsed.items)) {
        setItems(parsed.items.map(it => ({ ...it, quantity: Number(it.quantity) || 0 })).filter(it => it.quantity > 0));
      }
      if (parsed.fromInventoryId) setFromInventoryId(parsed.fromInventoryId);
      if (parsed.toInventoryId) setToInventoryId(parsed.toInventoryId);
    } catch (e) {
      console.warn('Error quick-loading transfers cache:', e);
    } finally { quickLoadedRef.current = true; }
  }, [makeCacheKeys]);

  // Ensure sensible defaults when inventories load (prefers Almacén -> Punto de venta)
  useEffect(() => {
    if (!inventories || !inventories.length) return;
    const defaultPos = getDefaultPosInventory(inventories);
    const defaultWh = getDefaultWarehouseInventory(inventories, defaultPos?.id || null);
    const fallbackFrom = defaultWh?.id || inventories[0]?.id || '';
    const fallbackTo =
      (defaultPos && defaultPos.id !== fallbackFrom ? defaultPos.id : null) ||
      inventories.find(i => i.id !== fallbackFrom)?.id ||
      fallbackFrom;

    if (!loadedFromCacheRef.current) {
      setFromInventoryId(prev => (prev && inventories.some(i => i.id === prev) ? prev : fallbackFrom));
      setToInventoryId(prev => {
        const validPrev = prev && inventories.some(i => i.id === prev) ? prev : null;
        if (validPrev && validPrev !== (inventories.some(i => i.id === fromInventoryId) ? fromInventoryId : fallbackFrom)) {
          return validPrev;
        }
        return fallbackTo;
      });
      loadedFromCacheRef.current = true;
    }
  }, [inventories, fromInventoryId]);

  const availableOriginQtyFor = (item) => {
    if (item?.originStock !== undefined && item?.originStock !== null) {
      const override = Number(item.originStock);
      if (Number.isFinite(override)) return Math.max(0, override);
    }
    return Number((inventories.find(i => i.id === fromInventoryId)?.products || {})[item?.docId]?.quantity) || 0;
  };

  const addItem = (product, quantity = 1) => {
    userInteractedRef.current = true;
    const desired = Number(quantity) || 1;
    const originQty = availableOriginQtyFor(product);
    const allowed = Math.min(desired, originQty);
    if (allowed !== desired) setTransferNotice({ message: 'Cantidad ajustada al stock disponible del inventario de origen.', type: 'info' });

    const { price, cost, originStock, destStock, ...baseProduct } = product;
    const updates = {};
    if (price !== undefined && price !== null) updates.price = price;
    if (cost !== undefined && cost !== null) updates.cost = cost;
    if (originStock !== undefined && originStock !== null) updates.originStock = originStock;
    if (destStock !== undefined && destStock !== null) updates.destStock = destStock;

    setItems(prev => {
      const found = prev.find(p => p.docId === product.docId);
      if (found) {
        return prev.map(p => {
          if (p.docId !== product.docId) return p;
          const merged = { ...p, ...updates };
          const nextQty = Math.min((Number(p.quantity) || 0) + allowed, availableOriginQtyFor(merged));
          return { ...merged, quantity: nextQty };
        });
      }
      return [...prev, { ...baseProduct, quantity: allowed, ...updates }];
    });
  };

  // When the modal changes the selected source inventory, validate so we don't
  // allow source === destination. If user selects the current destination as
  // source, swap source and destination (keeps intent but prevents local->local).
  const handleFromInventoryChange = (newFromId) => {
    userInteractedRef.current = true;
    setFromInventoryId((prevFrom) => {
      // If selecting the same as current destination, swap
      if (newFromId && newFromId === toInventoryId) {
        setToInventoryId(prevFrom || newFromId);
      }
      return newFromId;
    });
  };

  // Symmetric handler for changing the destination from a selector: if the
  // user selects the current source as destination, swap them to preserve intent.
  const handleToInventoryChange = (newToId) => {
    userInteractedRef.current = true;
    setToInventoryId((prevTo) => {
      if (newToId && newToId === fromInventoryId) {
        setFromInventoryId(prevTo || newToId);
      }
      return newToId;
    });
  };

  // Close menus on outside click
  useEffect(() => {
    function onDocClick(e) {
      if (fromRef.current && !fromRef.current.contains(e.target)) setShowFromMenu(false);
      if (toRef.current && !toRef.current.contains(e.target)) setShowToMenu(false);
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const removeItem = (docId) => {
    if (isTransferring) return;
    userInteractedRef.current = true;
    setItems(prev => {
      const next = prev.filter(p => p.docId !== docId);
      persistTransfersStateSync(next, fromInventoryId, toInventoryId);
      return next;
    });
  };

  const clearAllItems = () => {
    if (isTransferring) return;
    userInteractedRef.current = true;
    persistTransfersStateSync([], fromInventoryId, toInventoryId);
    setItems([]);
  };

  const incrementQty = (docId) => {
    if (isTransferring) return;
    setItems(prev => prev.map(p => {
      if (p.docId !== docId) return p;
      const originQty = availableOriginQtyFor(p);
      const cur = Number(p.quantity) || 0;
      const next = Math.min(cur + 1, originQty);
      if (next === cur) return p;
      userInteractedRef.current = true;
      return { ...p, quantity: next };
    }));
  };

  const decrement = (docId) => {
    if (isTransferring) return;
    userInteractedRef.current = true;
    setItems(prev => prev.map(p => p.docId === docId ? { ...p, quantity: Math.max(1, (Number(p.quantity) || 1) - 1) } : p));
  };

  // Persist transfers state conservatively (never clobber on initial mount before cache load)
  const persistReadyRef = useRef(false);
  useEffect(() => {
    if (!persistReadyRef.current) {
      persistReadyRef.current = true;
      return;
    }
    if (!quickLoadedRef.current) return;
    const currentCount = Array.isArray(items) ? items.reduce((s, it) => s + (Number(it.quantity) || 0), 0) : 0;
    if (currentCount === 0 && !userInteractedRef.current) {
      return;
    }
    persistTransfersStateSync(items, fromInventoryId, toInventoryId);
  }, [items, fromInventoryId, toInventoryId, persistTransfersStateSync]);

  // Destination inventory product map for showing resulting totals
  const destInventory = inventories.find(i => i.id === toInventoryId) || null;
  const destInventoryProductMap = destInventory?.products || {};

  // Origin inventory product map for showing resulting totals
  const originInventory = inventories.find(i => i.id === fromInventoryId) || null;
  const originInventoryProductMap = originInventory?.products || {};

  // Reconcile existing item quantities ONLY when the user switches the origin inventory.
  const prevFromRef = useRef(fromInventoryId);
  useEffect(() => {
    if (prevFromRef.current === fromInventoryId) return;
    prevFromRef.current = fromInventoryId;
    if (!inventories || !inventories.length) return;
    const originMap = (inventories.find(i => i.id === fromInventoryId)?.products) || {};
    setItems(prev => {
      let changed = false;
      const next = prev.map(it => {
        const originQty = (it.originStock !== undefined && it.originStock !== null)
          ? Number(it.originStock) || 0
          : Number(originMap?.[it.docId]?.quantity) || 0;
        const cur = Number(it.quantity) || 0;
        const clamped = Math.min(cur, originQty);
        if (clamped !== cur) { changed = true; return { ...it, quantity: clamped }; }
        return it;
      });
      if (changed) {
        setTimeout(() => {
          if (isMountedRef.current) {
            setTransferNotice({ message: 'Se ajustaron las cantidades según el stock del inventario de origen.', type: 'info' });
          }
        }, 30);
      }
      return next;
    });
  }, [fromInventoryId, inventories]);

  const handleConfirm = () => {
    // guard: nothing to confirm
    const totalQty = items.reduce((s,i)=>s+Number(i.quantity||0),0);
    if (totalQty === 0) return;
    setShowConfirm(true);
  };

  const confirmTransfer = async () => {
    if (transferringRef.current || isTransferring) return;
    setShowConfirm(false);
    if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      setTransferNotice({ message: 'Sin conexión: necesitas internet para confirmar transferencias. Tu lista sigue guardada.', type: 'error' });
      return;
    }
    // basic guards
    if (!fromInventoryId || !toInventoryId || fromInventoryId === toInventoryId) {
      setTransferNotice({ message: 'Selecciona inventarios de origen y destino válidos.', type: 'error' });
      return;
    }
    const totalQty = items.reduce((s,i) => s + Number(i.quantity || 0), 0);
    if (totalQty === 0) {
      setTransferNotice({ message: 'No hay cantidades a transferir.', type: 'error' });
      return;
    }

    // validate against local inventory snapshot and adjust quantities if needed
    const originInv = inventories.find(i => i.id === fromInventoryId);
    if (!originInv) { setTransferNotice({ message: 'Inventario de origen no encontrado.', type: 'error' }); return; }

    let adjustedItems = [...items];
    let hadAdjustments = false;
    for (const it of adjustedItems) {
      const avail = availableOriginQtyFor(it);
      const requested = Number(it.quantity) || 0;
      if (requested > avail) {
        it.quantity = avail;
        hadAdjustments = true;
      }
    }

    if (hadAdjustments) {
      setItems(adjustedItems);
      setTransferNotice({ message: 'Se ajustaron las cantidades al stock disponible. Por favor confirma nuevamente.', type: 'info' });
      return;
    }

    transferringRef.current = true;
    userInteractedRef.current = true;
    setIsTransferring(true);
    try {
      const originRef = doc(db, 'inventories', fromInventoryId);
      const destRef = doc(db, 'inventories', toInventoryId);

      // Consolidate quantities by product key (docId || id) to avoid duplicate field writes
      const sums = {};
      for (const it of items) {
        const key = String(it?.docId || it?.id || '');
        if (!key) continue;
        const qty = Math.trunc(Number(it.quantity) || 0);
        if (qty <= 0) continue;
        sums[key] = (sums[key] || 0) + qty;
      }

      const productKeys = Object.keys(sums);
      if (productKeys.length === 0) {
        if (isMountedRef.current) setTransferNotice({ message: 'No hay cambios a aplicar.', type: 'info' });
        return;
      }

      // Collect product price/cost updates and inventory quantity overrides
      const productUpdates = {};
      const inventoryQtyOverrides = { origin: {}, dest: {} };

      for (const it of items) {
        const key = String(it?.docId || it?.id || '');
        if (!key) continue;

        const prodUpdate = {};
        if (it.price !== undefined && it.price !== null) prodUpdate.price = it.price;
        if (it.cost !== undefined && it.cost !== null) prodUpdate.cost = it.cost;
        if (it.needsRestock === true || productsMap?.[key]?.needsRestock === true) {
          prodUpdate.needsRestock = false;
          prodUpdate.restockNote = '';
          prodUpdate.restockMarkedAt = null;
        }
        if (Object.keys(prodUpdate).length > 0) {
          productUpdates[key] = prodUpdate;
        }

        if (it.originStock !== undefined && it.originStock !== null) {
          inventoryQtyOverrides.origin[key] = Math.max(0, Math.trunc(Number(it.originStock) || 0));
        }
        if (it.destStock !== undefined && it.destStock !== null) {
          inventoryQtyOverrides.dest[key] = Math.max(0, Math.trunc(Number(it.destStock) || 0));
        }
      }

      const transferTotals = { bs: 0, usdAdjusted: 0, usdInt: 0, bsDecimals: 0 };
      const fromName = inventories.find(i => i.id === fromInventoryId)?.name || '';
      const toName = inventories.find(i => i.id === toInventoryId)?.name || '';

      // Stable transfer id ONLY when retrying the exact same payload within 10 minutes
      const fingerprint = buildTransferFingerprint({ fromInventoryId, toInventoryId, sums });
      const pendingKey = user?.uid ? `transfers:pending:${user.uid}` : 'transfers:pending:anon';
      let stored = null;
      try { stored = JSON.parse(localStorage.getItem(pendingKey) || 'null'); } catch (e) { stored = null; }
      const isMatchingRecentPending =
        stored?.transferId &&
        stored?.fingerprint === fingerprint &&
        Date.now() - Number(stored.createdAt || 0) < 10 * 60 * 1000;
      const stableTransferId = isMatchingRecentPending
        ? stored.transferId
        : `transfer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      try {
        localStorage.setItem(
          pendingKey,
          JSON.stringify({ transferId: stableTransferId, fingerprint, createdAt: Date.now() })
        );
      } catch (e) { /* ignore */ }

      const otherInventoriesStockByKey = {};
      for (const key of productKeys) {
        otherInventoriesStockByKey[key] = (inventories || []).reduce((acc, inv) => {
          if (!inv || inv.id === fromInventoryId || inv.id === toInventoryId) return acc;
          return acc + Math.max(0, Number(inv.products?.[key]?.quantity) || 0);
        }, 0);
      }

      // Atomic transaction with 12s timeout guard so Wi-Fi drops mid-submit never hang UI
      let txTimer = null;
      const txPromise = runTransaction(db, async (tx) => {
        const transferRef = doc(db, 'history', 'main', 'transfers', stableTransferId);
        const [existing, originSnap, destSnap] = await Promise.all([
          tx.get(transferRef),
          tx.get(originRef),
          tx.get(destRef),
        ]);
        if (existing.exists()) {
          return; // already applied
        }

        const liveOriginProducts = originSnap.exists() ? (originSnap.data()?.products || {}) : {};
        const liveDestProducts = destSnap.exists() ? (destSnap.data()?.products || {}) : {};

        // Read product docs we need to update (for price/cost/needsRestock/outOfStockSince)
        const prodSnaps = {};
        await Promise.all(
          productKeys.map(async (key) => {
            const pRef = doc(db, 'products', key);
            prodSnaps[key] = await tx.get(pRef);
          })
        );

        const finalOriginUpdate = {};
        const finalDestUpdate = {};
        const historyItems = [];

        for (const key of productKeys) {
          const requestedQty = Number(sums[key]) || 0;
          if (requestedQty <= 0) continue;

          const found = items.find(it => String(it.docId || it.id) === key);
          const name = found?.name || key;
          const liveOrigin = Math.max(0, Math.trunc(Number(liveOriginProducts?.[key]?.quantity) || 0));
          const liveDest = Math.max(0, Math.trunc(Number(liveDestProducts?.[key]?.quantity) || 0));

          const originBefore =
            inventoryQtyOverrides.origin[key] !== undefined ? inventoryQtyOverrides.origin[key] : liveOrigin;
          const destBefore =
            inventoryQtyOverrides.dest[key] !== undefined ? inventoryQtyOverrides.dest[key] : liveDest;

          // Never let origin stock drop below 0 even if another register sold simultaneously
          const effectiveTransferQty = Math.min(requestedQty, originBefore);
          const originAfter = Math.max(0, originBefore - effectiveTransferQty);
          const destAfter = destBefore + effectiveTransferQty;

          if (effectiveTransferQty <= 0 && inventoryQtyOverrides.origin[key] === undefined && inventoryQtyOverrides.dest[key] === undefined) {
            continue;
          }

          finalOriginUpdate[`products.${key}.quantity`] = originAfter;
          finalDestUpdate[`products.${key}.quantity`] = destAfter;

          historyItems.push({
            productDocId: key,
            productId: found?.id ?? null,
            name,
            quantity: effectiveTransferQty,
            originBefore,
            originAfter,
            destBefore,
            destAfter,
          });

          // Sync product updates + outOfStockSince accurately
          const pSnap = prodSnaps[key];
          if (pSnap && pSnap.exists()) {
            const pData = pSnap.data() || {};
            const pUpdates = { ...(productUpdates[key] || {}) };
            const totalAfter = originAfter + destAfter + (Number(otherInventoriesStockByKey[key]) || 0);
            if (totalAfter <= 0 && !pData.outOfStockSince) {
              pUpdates.outOfStockSince = serverTimestamp();
            } else if (totalAfter > 0 && pData.outOfStockSince) {
              pUpdates.outOfStockSince = null;
            }
            if (Object.keys(pUpdates).length > 0) {
              tx.update(doc(db, 'products', key), { ...pUpdates, updatedAt: serverTimestamp() });
            }
          }
        }

        if (historyItems.length === 0) {
          throw new Error('No queda stock disponible en el inventario de origen para transferir.');
        }

        const itemCount = historyItems.reduce((s, i) => s + (Number(i.quantity) || 0), 0);

        if (Object.keys(finalOriginUpdate).length) {
          tx.update(originRef, { ...finalOriginUpdate, updatedAt: serverTimestamp() });
        }
        if (Object.keys(finalDestUpdate).length) {
          tx.update(destRef, { ...finalDestUpdate, updatedAt: serverTimestamp() });
        }

        tx.set(transferRef, {
          id: stableTransferId,
          transferredAt: serverTimestamp(),
          transferredAtISO: new Date().toISOString(),
          userId: user?.uid || null,
          fromInventoryId,
          fromInventoryName: fromName,
          toInventoryId,
          toInventoryName: toName,
          items: historyItems,
          totals: transferTotals,
          ratesUsed: { bcv: Number(settings?.dolarBCV) || 0, paralelo: Number(settings?.dolarParalelo) || 0 },
          summary: { itemCount, productLines: historyItems.length, totalUnits: itemCount },
        });
      });

      const timeoutPromise = new Promise((_, reject) => {
        txTimer = setTimeout(() => {
          const timeoutErr = new Error('Tiempo de espera agotado al conectar con el servidor. Tu lista sigue guardada; reintenta al volver internet.');
          timeoutErr.code = 'timeout';
          reject(timeoutErr);
        }, 12000);
      });
      try {
        await Promise.race([txPromise, timeoutPromise]);
      } finally {
        if (txTimer) clearTimeout(txTimer);
      }

      // CRITICAL: Clear pending marker AND persisted draft SYNCHRONOUSLY right after commit
      // so navigating away quickly NEVER resurrects already-transferred items!
      try { localStorage.removeItem(pendingKey); } catch (e) {}
      persistTransfersStateSync([], fromInventoryId, toInventoryId);
      if (isMountedRef.current) {
        setItems([]);
        setIsModalOpen(false);
        setTransferNotice({ message: 'Transferencia confirmada.', type: 'success' });
      }
    } catch (err) {
      console.error('confirmTransfer error', err);
      const isConnErr =
        err?.code === 'timeout' ||
        err?.code === 'unavailable' ||
        /network|offline|fetch|timeout/i.test(String(err?.message || ''));
      if (isConnErr && typeof reportConnectionIssue === 'function') {
        reportConnectionIssue();
      }
      if (isMountedRef.current) {
        setTransferNotice({
          message: err?.message || 'No se pudo confirmar la transferencia. Tu lista sigue guardada.',
          type: 'error',
        });
      }
    } finally {
      transferringRef.current = false;
      if (isMountedRef.current) {
        setIsTransferring(false);
      }
    }
  };

  // Auto-dismiss transfer notices after a delay (mobile/desktop consistent)
  useEffect(() => {
    if (!transferNotice) return;
    const timeout = setTimeout(() => setTransferNotice(null), 6000);
    return () => clearTimeout(timeout);
  }, [transferNotice]);

  return (
    <div className="cashier-container">
      <div className="cashier-header">
        <h2>Transferencias</h2>
        {transferNotice && (
          <div
            className={`app-toast app-toast-fixed ${transferNotice.type}`}
            data-icon={transferNotice.type === 'success' ? '✓' : transferNotice.type === 'error' ? '✕' : 'ℹ'}
            role="status"
            aria-live="polite"
            style={{ marginLeft: 16 }}
          >{transferNotice.message}</div>
        )}
      </div>

      <section className="transfers-body">
        <article className="cart-area transfers-card">
      <div style={{ marginBottom: 12 }} className="transfer-selectors">
        <div className="selector from">
                <label className="label">Enviar desde</label>
                {inventories.length === 0 ? (
                  <div className="pill-select"><button disabled>No hay inventarios</button></div>
                ) : (
                  <div className="pill-select" ref={fromRef}>
                    <button type="button" className={"active"} disabled={isTransferring} onClick={() => { setShowFromMenu(v => !v); setShowToMenu(false); }}>{inventories.find(i=>i.id===fromInventoryId)?.name || 'Seleccionar'}</button>
                    {showFromMenu && (
                      <div className="pill-menu">
                        {inventories.map(inv => (
                          <button key={inv.id} type="button" className={inv.id === fromInventoryId ? 'menu-item active' : 'menu-item'} onClick={() => { handleFromInventoryChange(inv.id); setShowFromMenu(false); }}>
                            {inv.name} · {getInventoryRoleLabel(inv)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="transfer-arrow" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                  <path d="M3 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M13 6l6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>

              <div className="selector to">
                <label className="label">Enviar hacia</label>
                {inventories.length < 2 ? (
                  <div className="pill-select"><button disabled>No disponible</button></div>
                ) : (
                  <div className="pill-select" ref={toRef}>
                    <button type="button" className={"active"} disabled={isTransferring} onClick={() => { setShowToMenu(v => !v); setShowFromMenu(false); }}>{inventories.find(i=>i.id===toInventoryId)?.name || 'Seleccionar'}</button>
                    {showToMenu && (
                      <div className="pill-menu">
                        {inventories.map(inv => (
                          <button key={inv.id} type="button" className={inv.id === toInventoryId ? 'menu-item active' : 'menu-item'} onClick={() => { handleToInventoryChange(inv.id); setShowToMenu(false); }}>
                            {inv.name} · {getInventoryRoleLabel(inv)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="transfer-note muted small">Añade productos y confirma la transferencia entre inventarios.</div>
            </div>

          <div className="transfers-list" aria-label="Productos para transferir">
            {items.length > 0 && (
              <div className="cart-header-row">
                <div>Producto</div>
                <div>En destino (antes)</div>
                <div>Cant.</div>
                <div>Total en destino</div>
                <div></div>
              </div>
            )}

            <div className="cart-body">
              {items.length === 0 ? (
                <div className="cart-empty">No hay productos añadidos. Usa el botón + para buscar productos.</div>
              ) : (
                items.map(item => {
                  // Use override values if provided, otherwise use current inventory values
                  const destBefore = item.destStock !== undefined && item.destStock !== null 
                    ? Number(item.destStock) 
                    : Number(destInventoryProductMap?.[item.docId]?.quantity) || 0;
                  const originBefore = item.originStock !== undefined && item.originStock !== null
                    ? Number(item.originStock)
                    : Number(originInventoryProductMap?.[item.docId]?.quantity) || 0;
                  const qty = Number(item.quantity) || 0;
                  const destAfter = destBefore + qty;
                  const originAfter = Math.max(0, originBefore - qty);
                  const hasPriceUpdate = item.price !== undefined && item.price !== null;
                  const hasCostUpdate = item.cost !== undefined && item.cost !== null;
                  const hasOriginQtyUpdate = item.originStock !== undefined && item.originStock !== null;
                  const hasDestQtyUpdate = item.destStock !== undefined && item.destStock !== null;
                  return (
                  <div className="cart-row" key={item.docId}>
                    <div className="cart-cell">
                      {(item.thumbnailWebp || item.thumbnail || item.image) && (
                        <button
                          className="cart-thumb-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            const src = item.thumbnailWebp || item.thumbnail || item.image;
                            setViewerSrc(src);
                            setViewerOpen(true);
                          }}
                          aria-label={`Previsualizar ${item.name || 'imagen'}`}
                        >
                          <img className="cart-thumb" src={item.thumbnailWebp || item.thumbnail || item.image} alt={item.name || 'Imagen'} />
                        </button>
                      )}
                      <div className="cart-name">
                        {item.name}
                        {(hasPriceUpdate || hasCostUpdate || hasOriginQtyUpdate || hasDestQtyUpdate) && (
                          <div className="cart-badges">
                            {hasPriceUpdate && <span className="cart-badge price-badge">Precio: ${item.price}</span>}
                            {hasCostUpdate && <span className="cart-badge cost-badge">Costo: ${item.cost}</span>}
                            {hasOriginQtyUpdate && <span className="cart-badge qty-badge">Origen: {item.originStock}</span>}
                            {hasDestQtyUpdate && <span className="cart-badge qty-badge">Destino: {item.destStock}</span>}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="cart-cell price">
                      <div style={{ fontSize: '0.95rem', color: 'var(--c-text-dim)' }}>Antes: <strong style={{ color: 'var(--c-text)' }}>{destBefore}</strong></div>
                      {hasOriginQtyUpdate && (
                        <div style={{ fontSize: '0.85rem', color: 'var(--c-text-dim)', marginTop: '0.2rem' }}>
                          Origen: {originBefore} → {originAfter}
                        </div>
                      )}
                    </div>
                    <div className="cart-cell quantity">
                      <div className="qty-control">
                        <QtyButton variant="minus" onClick={() => { decrement(item.docId); }} ariaLabel={`Restar 1 a ${item.name}`} disabled={item.quantity <= 1} />
                        <div className="qty-number">{item.quantity}</div>
                        <QtyButton variant="plus" onClick={() => { incrementQty(item.docId); }} ariaLabel={`Sumar 1 a ${item.name}`} disabled={qty >= originBefore} />
                      </div>
                    </div>
                    <div className="cart-cell subtotal"><span style={{ fontWeight: 600 }}>Total: {destAfter}</span></div>
                    <div className="cart-cell remove"><button className="remove-btn" onClick={() => removeItem(item.docId)} aria-label={`Eliminar ${item.name}`}>&times;</button></div>
                  </div>
                  );
                })
              )}
            </div>

            <div className="cart-footer">
              <div className="totals-block">
                <div className="totals-line">Total items: <strong>{items.reduce((s,i)=>s+Number(i.quantity||0),0)}</strong></div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                {items.length > 0 && (
                  <button
                    type="button"
                    className="nmapm-btn"
                    onClick={clearAllItems}
                    disabled={isTransferring}
                  >
                    Vaciar
                  </button>
                )}
                <button
                  className="confirm-btn"
                  onClick={handleConfirm}
                  disabled={isTransferring || items.reduce((s,i)=>s+Number(i.quantity||0),0) === 0}
                >
                  {isTransferring
                    ? 'Transfiriendo…'
                    : items.reduce((s,i)=>s+Number(i.quantity||0),0) === 0
                      ? 'Nada que confirmar'
                      : 'Confirmar Transferencia'}
                </button>
              </div>
            </div>
          </div>
        </article>
      </section>

  <AddProductButton onClick={() => setIsModalOpen(true)} />
  <ProductSearchModalTransfers isOpen={isModalOpen} onClose={() => setIsModalOpen(false)} onAddProduct={(p,q)=>addItem(p,q)} allProducts={products} inventories={inventories} activeInventoryId={fromInventoryId} destInventoryId={toInventoryId} onInventoryChange={handleFromInventoryChange} appSettings={settings} cart={items} reservedMap={{}} />

  <ImageViewerModal isOpen={viewerOpen} onClose={() => { setViewerOpen(false); setViewerSrc(null); }} src={viewerSrc} alt="Imagen" />

      {showConfirm && (
        <div className="nmapm-confirm" role="dialog" aria-modal="true">
          <div className="nmapm-confirm-card">
            <div className="nmapm-confirm-text">¿Confirmar transferencia de <strong>{items.length}</strong> producto(s)?</div>
            <div className="nmapm-confirm-actions">
              <button className="nmapm-btn" onClick={() => setShowConfirm(false)}>No</button>
              <button className="nmapm-btn primary" onClick={confirmTransfer} disabled={isTransferring}>
                {isTransferring ? 'Procesando…' : 'Sí, confirmar'}
              </button>
            </div>
          </div>
        </div>
      )}

        </div>
  );
}

export default Transfers;
