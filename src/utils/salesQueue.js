import { doc, increment, runTransaction, serverTimestamp } from 'firebase/firestore';

export const SALES_QUEUE_EVENT = 'sales-queue-changed';
const DEFAULT_TIMEOUT_MS = 25000;
const VALID_PAYMENT_METHODS = new Set([
  'punto',
  'pago_movil',
  'divisa',
  'efectivo',
  'mixto',
  'debt',
  'debt_payment',
]);

export const sanitizeTotalsForFirestore = (rawTotals = {}) => {
  const bs = Math.max(0, Math.round(Number(rawTotals?.bs) || 0));
  const subtotalBs = Math.max(0, Math.round(Number(rawTotals?.subtotalBs ?? bs) || 0));
  const usdAdjustedNum = Number(rawTotals?.usdAdjusted);
  const baseUsdNum = Number(rawTotals?.baseUsd);
  const usdInt = Math.max(0, Math.trunc(Number(rawTotals?.usdInt) || 0));
  const bsDecimals = Math.max(0, Math.round(Number(rawTotals?.bsDecimals) || 0));
  return {
    bs,
    subtotalBs,
    usdAdjusted: Number.isFinite(usdAdjustedNum) && usdAdjustedNum >= 0 ? usdAdjustedNum : 0,
    baseUsd: Number.isFinite(baseUsdNum) && baseUsdNum >= 0 ? baseUsdNum : 0,
    usdInt,
    bsDecimals,
  };
};

export const resetStuckSyncingSales = (uid) => {
  const current = loadSalesQueue(uid);
  if (!current.some((s) => s?.status === 'syncing')) return current;
  const next = current.map((s) => (s?.status === 'syncing' ? { ...s, status: 'pending' } : s));
  return saveSalesQueue(uid, next);
};

export const getSalesQueueStorageKey = (uid) =>
  uid ? `cashier:outbox:${uid}` : 'cashier:outbox:anon';

export const generateSaleId = () =>
  `sell_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

export const loadSalesQueue = (uid) => {
  try {
    const raw = localStorage.getItem(getSalesQueueStorageKey(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

export const saveSalesQueue = (uid, queue) => {
  const safeQueue = Array.isArray(queue) ? queue : [];
  try {
    localStorage.setItem(getSalesQueueStorageKey(uid), JSON.stringify(safeQueue));
  } catch (e) {
    console.warn('No se pudo guardar la cola de ventas pendientes:', e);
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(SALES_QUEUE_EVENT, { detail: { uid, count: safeQueue.length } }));
    } catch {
      // ignore environments without CustomEvent
    }
  }
  return safeQueue;
};

export const enqueueSale = (uid, saleRecord) => {
  if (!saleRecord || !saleRecord.saleId) {
    throw new Error('La venta a encolar debe tener un saleId único.');
  }
  const current = loadSalesQueue(uid);
  if (current.some((s) => s.saleId === saleRecord.saleId)) {
    return current;
  }
  const entry = {
    ...saleRecord,
    status: saleRecord.status || 'pending',
    attempts: Number(saleRecord.attempts) || 0,
    lastError: saleRecord.lastError || null,
    lastAttemptAt: saleRecord.lastAttemptAt || null,
    queuedAt: saleRecord.queuedAt || Date.now(),
  };
  return saveSalesQueue(uid, [...current, entry]);
};

export const removeSaleFromQueue = (uid, saleId) => {
  const current = loadSalesQueue(uid);
  const next = current.filter((s) => s.saleId !== saleId);
  return saveSalesQueue(uid, next);
};

export const updateQueuedSale = (uid, saleId, patch) => {
  const current = loadSalesQueue(uid);
  const next = current.map((s) => (s.saleId === saleId ? { ...s, ...patch } : s));
  return saveSalesQueue(uid, next);
};

/**
 * Returns { [productDocId]: qtyPending } for all unsynced sales in the queue
 * belonging to the specified inventoryId.
 */
export const getPendingReservedMap = (queue, inventoryId) => {
  const map = Object.create(null);
  if (!Array.isArray(queue) || !inventoryId) return map;
  for (const sale of queue) {
    if (!sale || sale.inventoryId !== inventoryId) continue;
    for (const item of sale.items || []) {
      const pid = item?.productDocId;
      const qty = Number(item?.quantity) || 0;
      if (!pid || qty <= 0) continue;
      map[pid] = (map[pid] || 0) + qty;
    }
  }
  return map;
};

export const isRetryableSyncError = (err) => {
  if (!err) return true;
  const code = String(err.code || '').toLowerCase();
  const msg = String(err.message || '').toLowerCase();
  if (code === 'invalid-argument') return false;
  if (code === 'permission-denied') return false;
  if (
    code === 'unavailable' ||
    code === 'unauthenticated' ||
    code === 'deadline-exceeded' ||
    code === 'aborted' ||
    code === 'failed-precondition' ||
    code === 'network-request-failed' ||
    code === 'resource-exhausted' ||
    code === 'internal' ||
    code === 'unknown' ||
    code === 'cancelled' ||
    code === 'timeout' ||
    msg.includes('timeout') ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('failed to fetch') ||
    msg.includes('failed to get document') ||
    msg.includes('client is offline')
  ) {
    return true;
  }
  return true;
};

const withTimeout = (promise, timeoutMs) => {
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error('Tiempo de espera agotado al conectar con el servidor.');
      err.code = 'timeout';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId) clearTimeout(timerId);
  });
};

/**
 * Commits a single sale record atomically and idempotently to Firestore.
 * - Checks history/main/sells/{saleId} first so retries can never double-deduct stock.
 * - Reads the inventory doc inside the transaction to record stockBefore/stockAfter audit fields.
 * - Deducts stock via increment(-qty) on inventories/{inventoryId}.
 */
export const commitSaleToFirestore = async (
  db,
  saleRecord,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    runTx = runTransaction,
    docFn = doc,
    incrementFn = increment,
    timestampFn = serverTimestamp,
  } = {}
) => {
  if (!saleRecord || !saleRecord.saleId) {
    throw new Error('Venta inválida: falta saleId.');
  }
  if (!saleRecord.inventoryId) {
    throw new Error('Venta inválida: falta inventoryId.');
  }
  const validItems = (saleRecord.items || []).filter((it) => it?.productDocId && Number(it.quantity) > 0);
  if (validItems.length === 0) {
    throw new Error('Venta inválida: no hay productos con cantidad mayor a 0.');
  }

  const saleRef = docFn(db, 'history', 'main', 'sells', saleRecord.saleId);
  const inventoryDocRef = docFn(db, 'inventories', saleRecord.inventoryId);

  let alreadyProcessed = false;

  const txPromise = runTx(db, async (tx) => {
    const existing = await tx.get(saleRef);
    if (existing.exists()) {
      alreadyProcessed = true;
      return;
    }

    const invSnap = await tx.get(inventoryDocRef);
    const invProducts = invSnap.exists() ? (invSnap.data()?.products || {}) : {};

    // Consolidate quantities by productDocId to guarantee one atomic increment per product
    const qtyByProduct = Object.create(null);
    for (const item of validItems) {
      const pid = item.productDocId;
      qtyByProduct[pid] = (qtyByProduct[pid] || 0) + Number(item.quantity);
    }

    const updates = {};
    for (const [pid, totalQty] of Object.entries(qtyByProduct)) {
      updates[`products.${pid}.quantity`] = incrementFn(-totalQty);
    }
    updates.updatedAt = timestampFn();

    const itemsWithAudit = validItems.map((item) => {
      const pid = item.productDocId;
      const before = Number(invProducts?.[pid]?.quantity) || 0;
      const qty = Number(item.quantity) || 0;
      return {
        ...item,
        stockBefore: before,
        stockAfter: before - qty,
      };
    });

    // Determine products that will reach 0 total stock and READ them before any writes
    // (Firestore requires all tx.get calls before tx.update/tx.set, and missing product docs must never abort a sale)
    const oosCandidateRefs = [];
    if (saleRecord.otherStockByProduct && typeof saleRecord.otherStockByProduct === 'object') {
      for (const [pid, totalQty] of Object.entries(qtyByProduct)) {
        const before = Number(invProducts?.[pid]?.quantity) || 0;
        const afterInInv = before - totalQty;
        const otherStock = Math.max(0, Number(saleRecord.otherStockByProduct[pid]) || 0);
        if (afterInInv <= 0 && otherStock <= 0) {
          oosCandidateRefs.push(docFn(db, 'products', pid));
        }
      }
    }
    const oosCandidateSnaps = oosCandidateRefs.length > 0
      ? await Promise.all(oosCandidateRefs.map((ref) => tx.get(ref)))
      : [];

    if (invSnap.exists()) {
      tx.update(inventoryDocRef, updates);
    } else {
      const productsInit = {};
      for (const [pid, totalQty] of Object.entries(qtyByProduct)) {
        productsInit[pid] = { quantity: -totalQty };
      }
      tx.set(inventoryDocRef, { products: productsInit, updatedAt: timestampFn() }, { merge: true });
    }

    // Track exact moment a product reaches 0 total stock across all inventories (only if product doc exists)
    for (let i = 0; i < oosCandidateRefs.length; i++) {
      if (oosCandidateSnaps[i]?.exists()) {
        tx.update(oosCandidateRefs[i], { outOfStockSince: timestampFn() });
      }
    }

    const safePaymentMethod = VALID_PAYMENT_METHODS.has(saleRecord.paymentMethod)
      ? saleRecord.paymentMethod
      : 'efectivo';
    const safeTotals = sanitizeTotalsForFirestore(saleRecord.totals);

    tx.set(saleRef, {
      id: saleRecord.saleId,
      soldAt: timestampFn(),
      soldAtISO: saleRecord.soldAtISO || new Date().toISOString(),
      userId: saleRecord.userId || null,
      inventoryId: saleRecord.inventoryId,
      inventoryName: String(saleRecord.inventoryName || ''),
      customer: {
        name: saleRecord.customer?.name || '',
        phone: saleRecord.customer?.phone || '',
        id: saleRecord.customer?.id || '',
        address: saleRecord.customer?.address || '',
      },
      notes: saleRecord.notes || '',
      paymentRef: saleRecord.paymentRef || '',
      paymentMethod: safePaymentMethod,
      payments: Array.isArray(saleRecord.payments) ? saleRecord.payments : [],
      paymentDetails: saleRecord.paymentDetails || null,
      discountPercent: Number(saleRecord.discountPercent) || 0,
      discountBs: Math.max(0, Math.round(Number(saleRecord.discountBs) || 0)),
      items: itemsWithAudit,
      totals: safeTotals,
      ratesUsed: saleRecord.ratesUsed || { bcv: 0, paralelo: 0 },
      summary: {
        itemCount: validItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0),
        productLines: validItems.length,
      },
      syncedFromQueue: Boolean(saleRecord.queuedOffline),
    });
  });

  await withTimeout(txPromise, timeoutMs);
  return { saleId: saleRecord.saleId, alreadyProcessed };
};

// Per-user re-entrancy lock so simultaneous online events / timers don't race
const activeSyncLocks = new Map();

/**
 * Processes all queued sales for `uid` in strict FIFO order.
 * - By default skips items already marked permanent `'failed'` during background auto-sync
 *   so one rejected sale never blocks healthy sales behind it.
 * - Pass `includeFailed: true` (e.g. manual "Sincronizar ahora" or after auth refresh) to retry all items.
 * Returns { syncedCount, failedCount, remainingCount, lastError, syncedSales }.
 */
export const processSalesQueue = async ({
  db,
  uid,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  commitFn = commitSaleToFirestore,
  beforeSync = null,
  includeFailed = false,
} = {}) => {
  const lockKey = getSalesQueueStorageKey(uid);
  if (activeSyncLocks.has(lockKey)) {
    return activeSyncLocks.get(lockKey);
  }

  const run = (async () => {
    let syncedCount = 0;
    let failedCount = 0;
    let lastError = null;
    const syncedSales = [];

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const queue = loadSalesQueue(uid);
      return {
        syncedCount: 0,
        failedCount: 0,
        remainingCount: queue.length,
        lastError: 'Sin conexión a internet.',
        syncedSales,
      };
    }

    resetStuckSyncingSales(uid);

    if (typeof beforeSync === 'function') {
      try {
        await beforeSync();
      } catch {
        // Soft ignore: let Firestore attempt with current session
      }
    }

    const initialQueue = loadSalesQueue(uid);
    for (const sale of initialQueue) {
      // Re-check queue in case another call removed it
      const fresh = loadSalesQueue(uid).find((s) => s.saleId === sale.saleId);
      if (!fresh) continue;
      if (!includeFailed && fresh.status === 'failed') continue;

      updateQueuedSale(uid, sale.saleId, {
        status: 'syncing',
        lastAttemptAt: Date.now(),
      });

      try {
        await commitFn(db, { ...fresh, queuedOffline: true }, { timeoutMs });
        removeSaleFromQueue(uid, sale.saleId);
        syncedCount += 1;
        syncedSales.push(fresh);
      } catch (err) {
        failedCount += 1;
        lastError = err?.message || 'Error al sincronizar venta.';
        const retryable = isRetryableSyncError(err);
        updateQueuedSale(uid, sale.saleId, {
          status: retryable ? 'pending' : 'failed',
          attempts: (Number(fresh.attempts) || 0) + 1,
          lastError,
          lastAttemptAt: Date.now(),
        });
        // If connection dropped, stop trying remaining sales in this cycle
        if (retryable) break;
      }
    }

    const remainingCount = loadSalesQueue(uid).length;
    return { syncedCount, failedCount, remainingCount, lastError, syncedSales };
  })();

  activeSyncLocks.set(lockKey, run);
  try {
    return await run;
  } finally {
    activeSyncLocks.delete(lockKey);
  }
};

/**
 * Retries a single queued sale (even if previously marked 'failed').
 */
export const retrySingleSale = async ({
  db,
  uid,
  saleId,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  commitFn = commitSaleToFirestore,
  beforeSync = null,
} = {}) => {
  const lockKey = getSalesQueueStorageKey(uid);
  if (activeSyncLocks.has(lockKey)) {
    return activeSyncLocks.get(lockKey);
  }

  const run = (async () => {
    const fresh = loadSalesQueue(uid).find((s) => s.saleId === saleId);
    if (!fresh) {
      return { syncedCount: 0, failedCount: 0, remainingCount: loadSalesQueue(uid).length, lastError: null, syncedSales: [] };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        syncedCount: 0,
        failedCount: 0,
        remainingCount: loadSalesQueue(uid).length,
        lastError: 'Sin conexión a internet.',
        syncedSales: [],
      };
    }

    if (typeof beforeSync === 'function') {
      try { await beforeSync(); } catch { /* ignore */ }
    }

    updateQueuedSale(uid, saleId, { status: 'syncing', lastAttemptAt: Date.now() });

    try {
      await commitFn(db, { ...fresh, queuedOffline: true }, { timeoutMs });
      removeSaleFromQueue(uid, saleId);
      return {
        syncedCount: 1,
        failedCount: 0,
        remainingCount: loadSalesQueue(uid).length,
        lastError: null,
        syncedSales: [fresh],
      };
    } catch (err) {
      const lastError = err?.message || 'Error al sincronizar venta.';
      const retryable = isRetryableSyncError(err);
      updateQueuedSale(uid, saleId, {
        status: retryable ? 'pending' : 'failed',
        attempts: (Number(fresh.attempts) || 0) + 1,
        lastError,
        lastAttemptAt: Date.now(),
      });
      return {
        syncedCount: 0,
        failedCount: 1,
        remainingCount: loadSalesQueue(uid).length,
        lastError,
        syncedSales: [],
      };
    }
  })();

  activeSyncLocks.set(lockKey, run);
  try {
    return await run;
  } finally {
    activeSyncLocks.delete(lockKey);
  }
};
