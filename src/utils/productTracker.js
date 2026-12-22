/**
 * Pure helpers for History -> "Rastrear producto" timeline and sales popularity chart.
 */

export function toMillisSafe(ts) {
  if (!ts) return 0;
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  if (ts instanceof Date) {
    const ms = ts.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  const d = new Date(ts);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function itemMatchesProduct(item, productDocId, productNumericId) {
  if (!item) return false;
  if (productDocId && String(item.productDocId || '') === String(productDocId)) return true;
  if (
    productNumericId != null &&
    item.productId != null &&
    String(item.productId) === String(productNumericId)
  ) {
    return true;
  }
  return false;
}

export function formatEditDiffs(ed, brandsMap = {}) {
  const diffs = [];
  const ch = ed?.changes || null;

  if (ch && typeof ch === 'object') {
    if (ch.name) {
      diffs.push(
        ch.name.before == null
          ? `Nombre inicial: "${ch.name.after}"`
          : `Nombre: "${ch.name.before}" → "${ch.name.after}"`
      );
    }
    if (ch.price) {
      const a = Number(ch.price.after || 0).toFixed(2);
      diffs.push(
        ch.price.before == null
          ? `Precio inicial: $${a}`
          : `Precio: $${Number(ch.price.before || 0).toFixed(2)} → $${a}`
      );
    }
    if (ch.cost) {
      const a = Number(ch.cost.after || 0).toFixed(2);
      diffs.push(
        ch.cost.before == null
          ? `Costo inicial: $${a}`
          : `Costo: $${Number(ch.cost.before || 0).toFixed(2)} → $${a}`
      );
    }
    if (ch.minQuantity) {
      diffs.push(`Stock mínimo: ${ch.minQuantity.before} → ${ch.minQuantity.after}`);
    }
    if (ch.brandId) {
      const bBefore = ch.brandId.before ? (brandsMap[ch.brandId.before] || ch.brandId.before) : 'Sin marca';
      const bAfter = ch.brandId.after ? (brandsMap[ch.brandId.after] || ch.brandId.after) : 'Sin marca';
      diffs.push(`Marca: ${bBefore} → ${bAfter}`);
    }
    if (Array.isArray(ch.stock)) {
      for (const s of ch.stock) {
        const delta = Number(s.after) - Number(s.before);
        const sign = delta > 0 ? `+${delta}` : `${delta}`;
        diffs.push(`Stock ${s.inventoryName || s.inventoryId}: ${s.before} → ${s.after} (${sign})`);
      }
    }
  } else if (ed?.payload) {
    const p = ed.payload;
    if (p.price != null) diffs.push(`Precio guardado: $${Number(p.price).toFixed(2)}`);
    if (p.cost != null) diffs.push(`Costo guardado: $${Number(p.cost).toFixed(2)}`);
    if (Array.isArray(p.inventories) && p.inventories.length) {
      for (const iq of p.inventories) {
        diffs.push(`Stock (${iq.inventoryId}): ${iq.quantity}`);
      }
    }
  } else if (ed?.snapshot) {
    const sn = ed.snapshot;
    if (sn.price != null) diffs.push(`Precio previo: $${Number(sn.price).toFixed(2)}`);
    if (sn.cost != null) diffs.push(`Costo previo: $${Number(sn.cost).toFixed(2)}`);
  }

  return diffs;
}

export function getEditTypeLabel(type) {
  if (type === 'quick_stock_adjust') return 'Ajuste rápido';
  if (type === 'quick_restock') return 'Reposición rápida';
  if (type === 'product_create') return 'Creación';
  if (type === 'product_delete') return 'Eliminación';
  if (type === 'group_update') return 'Grupo de variantes';
  return 'Edición';
}

/**
 * Combines sells, buys, transfers, and inventoryEdits for a single product into
 * a unified reverse-chronological timeline.
 */
export function extractProductEvents({
  productDocId,
  productNumericId = null,
  sells = [],
  buys = [],
  transfers = [],
  inventoryEdits = [],
  brandsMap = {},
}) {
  const events = [];

  // 1) Sales
  for (const sale of sells || []) {
    const items = Array.isArray(sale.items) ? sale.items : [];
    const matched = items.filter((it) => itemMatchesProduct(it, productDocId, productNumericId));
    if (!matched.length) continue;

    const totalQty = matched.reduce((acc, it) => acc + (Number(it.quantity) || 0), 0);
    const totalBs = matched.reduce((acc, it) => acc + (Number(it.subtotalBs) || 0), 0);
    const unitUsd = Number(matched[0]?.unitPriceUsdAdjusted ?? matched[0]?.unitPriceUSD ?? 0);
    const ts = toMillisSafe(sale.soldAt || sale.soldAtISO);
    const isDebt = sale.paymentMethod === 'debt';

    events.push({
      id: `sale:${sale.id}`,
      kind: 'sale',
      subType: isDebt ? 'debt_sale' : 'sale',
      timestampMs: ts,
      userId: sale.userId || null,
      refunded: !!sale.refunded,
      inventoryName: sale.inventoryName || sale.inventoryId || '',
      title: isDebt ? 'Venta a crédito (Deuda)' : 'Venta en caja',
      qtyDelta: -totalQty,
      unitsSold: sale.refunded ? 0 : totalQty,
      revenueBs: sale.refunded ? 0 : Math.round(totalBs),
      unitUsd,
      paymentMethod: sale.paymentMethod || '',
      customerName: sale.customer?.name || '',
      note: sale.notes || '',
      diffs: [],
    });
  }

  // 2) Buys
  for (const buy of buys || []) {
    const items = Array.isArray(buy.items) ? buy.items : [];
    const matched = items.filter((it) => itemMatchesProduct(it, productDocId, productNumericId));
    if (!matched.length) continue;

    const totalQty = matched.reduce((acc, it) => acc + (Number(it.quantity) || 0), 0);
    const totalBs = matched.reduce((acc, it) => acc + (Number(it.subtotalBs) || 0), 0);
    const unitCostUsd = Number(matched[0]?.unitCostUSD ?? 0);
    const ts = toMillisSafe(buy.boughtAt || buy.boughtAtISO);

    events.push({
      id: `buy:${buy.id}`,
      kind: 'buy',
      subType: 'buy',
      timestampMs: ts,
      userId: buy.userId || null,
      refunded: !!buy.refunded,
      inventoryName: matched[0]?.inventoryName || buy.inventoryName || buy.inventoryId || '',
      title: 'Compra / ingreso de mercancía',
      qtyDelta: totalQty,
      unitsBought: buy.refunded ? 0 : totalQty,
      costBs: Math.round(totalBs),
      unitCostUsd,
      diffs: [],
    });
  }

  // 3) Transfers (skip quick stock adjustments here because they are already shown via inventoryEdits)
  for (const tr of transfers || []) {
    if (tr.isStockAdjustment) continue;
    const items = Array.isArray(tr.items) ? tr.items : [];
    const matched = items.filter((it) => itemMatchesProduct(it, productDocId, productNumericId));
    if (!matched.length) continue;

    const totalQty = matched.reduce((acc, it) => acc + (Number(it.quantity) || 0), 0);
    const ts = toMillisSafe(tr.transferredAt || tr.transferredAtISO);

    events.push({
      id: `transfer:${tr.id}`,
      kind: 'transfer',
      subType: 'transfer',
      timestampMs: ts,
      userId: tr.userId || null,
      refunded: !!tr.refunded,
      inventoryName: `${tr.fromInventoryName || tr.fromInventoryId || '?'} → ${tr.toInventoryName || tr.toInventoryId || '?'}`,
      title: tr.isQuickRestock ? 'Reposición rápida desde almacén' : 'Transferencia entre inventarios',
      reason: tr.reason || '',
      qtyDelta: totalQty,
      unitsTransferred: tr.refunded ? 0 : totalQty,
      diffs: [],
    });
  }

  // 4) Inventory edits / quick stock adjustments / create / delete
  // Skip `quick_restock` here because it is already displayed as a revertible transfer above
  for (const ed of inventoryEdits || []) {
    if (ed.type === 'quick_restock') continue;
    const ts = toMillisSafe(ed.createdAt);
    const diffs = formatEditDiffs(ed, brandsMap);

    let title = 'Edición de producto';
    if (ed.type === 'quick_stock_adjust') title = 'Ajuste rápido de stock';
    else if (ed.type === 'product_create') title = 'Producto creado';
    else if (ed.type === 'product_delete') title = 'Producto eliminado';

    events.push({
      id: `edit:${ed.id}`,
      kind: 'edit',
      subType: ed.type || 'product_edit',
      timestampMs: ts,
      userId: ed.userId || null,
      refunded: false,
      inventoryName: '',
      title,
      reason: ed.reason || '',
      diffs,
    });
  }

  events.sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0));
  return events;
}

const SHORT_MONTHS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

/**
 * Groups non-refunded sales events into weekly (30d/90d) or monthly (all) buckets
 * for a lightweight pure-SVG bar chart.
 * If `oldestCoveredMs` is provided and `!exhausted`, weeks ending strictly before
 * `oldestCoveredMs` are marked `uncovered: true` so the chart never pretends
 * un-fetched history had 0 sales.
 */
export function buildSalesChartBuckets({
  events = [],
  period = '90',
  nowMs = Date.now(),
  oldestCoveredMs = null,
  exhausted = true,
} = {}) {
  const salesEvents = (events || []).filter((e) => e.kind === 'sale' && !e.refunded && e.timestampMs > 0);

  if (period === 'all') {
    // Group by YYYY-MM over up to the last 12 months that have activity
    const bucketsMap = new Map();
    for (const ev of salesEvents) {
      const d = new Date(ev.timestampMs);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const label = `${SHORT_MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(-2)}`;
      const cur = bucketsMap.get(key) || { key, label, units: 0, revenueBs: 0, uncovered: false };
      cur.units += Number(ev.unitsSold) || 0;
      cur.revenueBs += Number(ev.revenueBs) || 0;
      bucketsMap.set(key, cur);
    }
    const sorted = Array.from(bucketsMap.values())
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(-12);
    const maxUnits = sorted.reduce((m, b) => Math.max(m, b.units), 0);
    return sorted.map((b) => ({ ...b, isPeak: maxUnits > 0 && b.units === maxUnits }));
  }

  // Weekly buckets for 30d (5 weeks) or 90d (12 weeks)
  const numWeeks = period === '30' ? 5 : 12;
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const buckets = [];
  for (let i = numWeeks - 1; i >= 0; i -= 1) {
    const end = nowMs - i * weekMs;
    const start = end - weekMs;
    const dStart = new Date(start);
    const label = `${String(dStart.getDate()).padStart(2, '0')} ${SHORT_MONTHS[dStart.getMonth()]}`;
    const uncovered = !exhausted && oldestCoveredMs != null && end < oldestCoveredMs;
    buckets.push({ key: `w${i}`, label, start, end, units: 0, revenueBs: 0, uncovered });
  }

  for (const ev of salesEvents) {
    const t = ev.timestampMs;
    const target = buckets.find((b) => t >= b.start && t <= b.end);
    if (target) {
      target.units += Number(ev.unitsSold) || 0;
      target.revenueBs += Number(ev.revenueBs) || 0;
    }
  }

  const maxUnits = buckets.reduce((m, b) => Math.max(m, b.units), 0);
  return buckets.map((b) => ({ ...b, isPeak: maxUnits > 0 && b.units === maxUnits }));
}
