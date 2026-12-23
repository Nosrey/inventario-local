import { collection, getDocs, limit, orderBy, query, startAfter, Timestamp, where } from 'firebase/firestore';
import { toMillisSafe } from './productTracker';

/**
 * Shared in-memory paginated cache for `history/main/{sells|buys|transfers}`.
 *
 * Why this exists:
 * - Scanning a fixed `limit(500)` only covers ~10-14 days of a busy store, causing
 *   charts for 30d/90d to display false zeros for earlier weeks.
 * - Re-querying Firestore every time the user selects another product wastes reads.
 *
 * How it saves reads:
 * - Fetches in cursor-paginated pages of `PAGE_SIZE` until `targetStartMs` is reached
 *   (bounded by a safe per-fetch cap) and caches the compact docs in memory for the session.
 * - Inspecting a 2nd, 3rd, or 50th product (or narrowing from 90d -> 30d) uses 0 extra reads!
 * - Also supports refreshing only newer docs since `newestLoadedMs`, or explicitly loading
 *   older history on demand ("Cargar más antiguo").
 */

const PAGE_SIZE = 400;
const NEWEST_REFRESH_TTL_MS = 60 * 1000;

const cacheState = {
  sells: createBucket(),
  buys: createBucket(),
  transfers: createBucket(),
};

function createBucket() {
  return {
    docsById: new Map(),
    docsList: [],
    cursor: null,
    oldestLoadedMs: null,
    newestLoadedMs: null,
    lastNewestRefreshAt: 0,
    exhausted: false,
    inFlight: null,
  };
}

function compactDoc(colName, docSnap) {
  const d = docSnap.data() || {};
  const tsRaw =
    colName === 'sells'
      ? (d.soldAt || d.soldAtISO)
      : colName === 'buys'
        ? (d.boughtAt || d.boughtAtISO)
        : (d.transferredAt || d.transferredAtISO);
  const tsMs = toMillisSafe(tsRaw);
  const items = Array.isArray(d.items)
    ? d.items.map((it) => ({
        productDocId: it?.productDocId ?? null,
        productId: it?.productId ?? null,
        quantity: Number(it?.quantity) || 0,
        subtotalBs: Number(it?.subtotalBs) || 0,
        unitPriceUsdAdjusted: it?.unitPriceUsdAdjusted,
        unitPriceUSD: it?.unitPriceUSD,
        unitCostUSD: it?.unitCostUSD,
        inventoryName: it?.inventoryName || '',
      }))
    : [];

  return {
    id: docSnap.id,
    _tsMs: tsMs,
    soldAt: colName === 'sells' ? tsMs : undefined,
    boughtAt: colName === 'buys' ? tsMs : undefined,
    transferredAt: colName === 'transfers' ? tsMs : undefined,
    userId: d.userId || null,
    refunded: !!d.refunded,
    isStockAdjustment: !!d.isStockAdjustment,
    inventoryId: d.inventoryId || null,
    inventoryName: d.inventoryName || '',
    fromInventoryId: d.fromInventoryId || null,
    fromInventoryName: d.fromInventoryName || '',
    toInventoryId: d.toInventoryId || null,
    toInventoryName: d.toInventoryName || '',
    paymentMethod: d.paymentMethod || '',
    customer: d.customer ? { name: d.customer.name || '' } : null,
    notes: d.notes || '',
    items,
  };
}

function rebuildList(bucket) {
  bucket.docsList = Array.from(bucket.docsById.values());
  let minMs = null;
  let maxMs = null;
  for (const item of bucket.docsList) {
    if (item._tsMs > 0) {
      if (minMs === null || item._tsMs < minMs) minMs = item._tsMs;
      if (maxMs === null || item._tsMs > maxMs) maxMs = item._tsMs;
    }
  }
  bucket.oldestLoadedMs = minMs;
  bucket.newestLoadedMs = maxMs;
}

export function getHistoryCacheSnapshot(colName) {
  const b = cacheState[colName];
  if (!b) return { docs: [], oldestLoadedMs: null, exhausted: true, count: 0 };
  return {
    docs: b.docsList,
    oldestLoadedMs: b.oldestLoadedMs,
    exhausted: b.exhausted,
    count: b.docsList.length,
  };
}

export function clearHistoryCache() {
  cacheState.sells = createBucket();
  cacheState.buys = createBucket();
  cacheState.transfers = createBucket();
}

/**
 * Ensures the in-memory cache for `colName` covers back to `targetStartMs`
 * (or loads up to `maxAdditionalDocs` older docs when `forceLoadMore` is true).
 */
export async function ensureHistoryCoverage({
  db,
  colName,
  timeField,
  targetStartMs = null,
  maxAdditionalDocs = 2400,
  forceLoadMore = false,
  onProgress = null,
}) {
  const bucket = cacheState[colName];
  if (!bucket) throw new Error(`Unknown history collection: ${colName}`);

  const isAlreadyCovered = () => {
    if (bucket.exhausted) return true;
    if (forceLoadMore) return false;
    if (targetStartMs == null) return bucket.docsList.length > 0;
    return bucket.oldestLoadedMs !== null && bucket.oldestLoadedMs <= targetStartMs;
  };

  const refreshNewestIfStale = async () => {
    if (!bucket.newestLoadedMs) return;
    if (Date.now() - bucket.lastNewestRefreshAt < NEWEST_REFRESH_TTL_MS) return;
    bucket.lastNewestRefreshAt = Date.now();
    try {
      const colRef = collection(db, 'history', 'main', colName);
      const snap = await getDocs(
        query(
          colRef,
          where(timeField, '>', Timestamp.fromMillis(bucket.newestLoadedMs)),
          orderBy(timeField, 'desc'),
          limit(200)
        )
      );
      if (!snap.empty) {
        snap.docs.forEach((docSnap) => {
          const entry = compactDoc(colName, docSnap);
          bucket.docsById.set(entry.id, entry);
        });
        rebuildList(bucket);
      }
    } catch {
      // Soft ignore if offline or index missing; existing cached docs remain available
    }
  };

  if (isAlreadyCovered()) {
    await refreshNewestIfStale();
    return getHistoryCacheSnapshot(colName);
  }

  // Deduplicate concurrent loads for the same collection
  if (bucket.inFlight) {
    await bucket.inFlight;
    if (isAlreadyCovered()) {
      return getHistoryCacheSnapshot(colName);
    }
  }

  const runLoad = async () => {
    const colRef = collection(db, 'history', 'main', colName);
    let fetchedThisCall = 0;

    while (!bucket.exhausted && fetchedThisCall < maxAdditionalDocs) {
      if (!forceLoadMore && targetStartMs != null && bucket.oldestLoadedMs !== null && bucket.oldestLoadedMs <= targetStartMs) {
        break;
      }

      const remainingAllowance = Math.min(PAGE_SIZE, maxAdditionalDocs - fetchedThisCall);
      const clauses = [orderBy(timeField, 'desc')];
      if (bucket.cursor) clauses.push(startAfter(bucket.cursor));
      clauses.push(limit(remainingAllowance));

      const snap = await getDocs(query(colRef, ...clauses));
      if (snap.empty) {
        bucket.exhausted = true;
        break;
      }

      snap.docs.forEach((docSnap) => {
        const entry = compactDoc(colName, docSnap);
        bucket.docsById.set(entry.id, entry);
      });

      bucket.cursor = snap.docs[snap.docs.length - 1];
      fetchedThisCall += snap.size;
      rebuildList(bucket);

      if (snap.size < remainingAllowance) {
        bucket.exhausted = true;
      }

      if (typeof onProgress === 'function') {
        onProgress({
          colName,
          count: bucket.docsList.length,
          oldestLoadedMs: bucket.oldestLoadedMs,
          exhausted: bucket.exhausted,
        });
      }
    }
  };

  const promise = runLoad().finally(() => {
    bucket.inFlight = null;
  });
  bucket.inFlight = promise;
  await promise;

  return getHistoryCacheSnapshot(colName);
}
