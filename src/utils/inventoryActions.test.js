import {
  buildProductEditChanges,
  buildTransferFingerprint,
  formatRestockClipboardList,
  getDefaultPosInventory,
  getDefaultWarehouseInventory,
  getInventoryRole,
  INVENTORY_ROLES,
  isPosInventory,
  isWarehouseInventory,
  isProductHiddenByOutOfStockAge,
} from './inventoryActions';
import {
  buildSalesChartBuckets,
  extractProductEvents,
} from './productTracker';

describe('inventoryActions helpers', () => {
  test('buildProductEditChanges only includes fields that actually changed', () => {
    const prev = { name: 'Labial Mate', price: 4, cost: 2.5, minQuantity: 3, brandId: 'b1' };
    const next = { name: 'Labial Mate Pro', price: 4.5, cost: 2.5, minQuantity: 3, brandId: 'b2' };
    const stockDiffs = [
      { inventoryId: 'local', inventoryName: 'Local', before: 5, after: 8 },
      { inventoryId: 'dep', inventoryName: 'Deposito', before: 2, after: 2 },
    ];

    const changes = buildProductEditChanges({ prevProduct: prev, nextPayload: next, stockDiffs });

    expect(changes).toEqual({
      name: { before: 'Labial Mate', after: 'Labial Mate Pro' },
      price: { before: 4, after: 4.5 },
      brandId: { before: 'b1', after: 'b2' },
      stock: [{ inventoryId: 'local', inventoryName: 'Local', before: 5, after: 8 }],
    });
  });

  test('formatRestockClipboardList produces WhatsApp-ready numbered list', () => {
    expect(formatRestockClipboardList([])).toBe('');
    const text = formatRestockClipboardList([
      { id: 101, name: 'Rimel WaterProof', stock: 0, restockNote: 'Traer 12 uds' },
      { id: 205, name: 'Polvo Compacto', stock: 1 },
    ]);
    expect(text).toContain('Lista por traer (2)');
    expect(text).toContain('1. [#101] Rimel WaterProof (Stock: 0) — Traer 12 uds');
    expect(text).toContain('2. [#205] Polvo Compacto (Stock: 1)');
  });

  test('isProductHiddenByOutOfStockAge respects 45-day threshold, fallback timestamps, stock > 0, and disable (0)', () => {
    const now = new Date('2026-12-20T12:00:00Z').getTime();
    const day = 24 * 60 * 60 * 1000;

    // In stock -> never hidden even with old timestamp
    expect(isProductHiddenByOutOfStockAge({ outOfStockSince: now - 90 * day }, 1, 45, now)).toBe(false);
    // Out of stock 44 days -> still visible
    expect(isProductHiddenByOutOfStockAge({ outOfStockSince: now - 44 * day }, 0, 45, now)).toBe(false);
    // Out of stock 45 days -> hidden
    expect(isProductHiddenByOutOfStockAge({ outOfStockSince: now - 45 * day }, 0, 45, now)).toBe(true);
    // Legacy zero-stock product without outOfStockSince falls back to updatedAt / createdAt
    expect(isProductHiddenByOutOfStockAge({ updatedAt: now - 60 * day }, 0, 45, now)).toBe(true);
    expect(isProductHiddenByOutOfStockAge({ createdAt: now - 10 * day }, 0, 45, now)).toBe(false);
    // Disabled when threshold is 0
    expect(isProductHiddenByOutOfStockAge({ outOfStockSince: now - 200 * day }, 0, 0, now)).toBe(false);
  });

  test('inventory role helpers default safely to POS and distinguish warehouse inventories', () => {
    const invs = [
      { id: 'dep', name: 'Depósito', role: INVENTORY_ROLES.WAREHOUSE },
      { id: 'loc', name: 'Local' }, // legacy without role defaults to POS
      { id: 'loc2', name: 'Sucursal 2', role: INVENTORY_ROLES.POS },
    ];
    expect(getInventoryRole(invs[0])).toBe('warehouse');
    expect(isWarehouseInventory(invs[0])).toBe(true);
    expect(isPosInventory(invs[0])).toBe(false);

    expect(getInventoryRole(invs[1])).toBe('pos');
    expect(isPosInventory(invs[1])).toBe(true);
    expect(isWarehouseInventory(invs[1])).toBe(false);

    expect(getDefaultPosInventory(invs)?.id).toBe('loc');
    expect(getDefaultWarehouseInventory(invs, 'loc')?.id).toBe('dep');
    // When excluding the only warehouse, falls back to another inventory
    expect(getDefaultWarehouseInventory(invs, 'dep')?.id).toBe('loc');
  });

  test('buildTransferFingerprint is deterministic regardless of item key order', () => {
    const fpA = buildTransferFingerprint({
      fromInventoryId: 'dep',
      toInventoryId: 'loc',
      sums: { p2: 3, p1: 5 },
    });
    const fpB = buildTransferFingerprint({
      fromInventoryId: 'dep',
      toInventoryId: 'loc',
      sums: { p1: 5, p2: 3 },
    });
    const fpDiff = buildTransferFingerprint({
      fromInventoryId: 'dep',
      toInventoryId: 'loc',
      sums: { p1: 5, p2: 4 },
    });
    expect(fpA).toBe(fpB);
    expect(fpA).not.toBe(fpDiff);
  });
});

describe('productTracker helpers', () => {
  const now = new Date('2026-12-20T12:00:00Z').getTime();
  const day = 24 * 60 * 60 * 1000;

  test('extractProductEvents merges sells, buys, transfers, and edits sorted descending', () => {
    const events = extractProductEvents({
      productDocId: '42',
      productNumericId: 42,
      brandsMap: { b1: 'Salome', b2: 'Dolce Bella' },
      sells: [
        {
          id: 's1',
          soldAt: new Date(now - 2 * day),
          userId: 'u1',
          inventoryName: 'Local',
          paymentMethod: 'pago_movil',
          items: [{ productDocId: '42', quantity: 2, subtotalBs: 8000 }],
        },
        {
          id: 's2',
          soldAt: new Date(now - 1 * day),
          refunded: true,
          userId: 'u1',
          inventoryName: 'Local',
          paymentMethod: 'divisa',
          items: [{ productDocId: '42', quantity: 3, subtotalBs: 12000 }],
        },
      ],
      buys: [
        {
          id: 'b1',
          boughtAt: new Date(now - 5 * day),
          userId: 'u2',
          inventoryName: 'Local',
          items: [{ productDocId: '42', quantity: 10, unitCostUSD: 2.2, subtotalBs: 22000 }],
        },
      ],
      transfers: [
        {
          id: 't1',
          transferredAt: new Date(now - 3 * day),
          userId: 'u2',
          fromInventoryName: 'Deposito',
          toInventoryName: 'Local',
          items: [{ productDocId: '42', quantity: 4 }],
        },
      ],
      inventoryEdits: [
        {
          id: 'e1',
          type: 'quick_stock_adjust',
          createdAt: new Date(now - 4 * day),
          userId: 'u1',
          reason: 'Conteo físico',
          changes: {
            price: { before: 4, after: 4.5 },
            brandId: { before: 'b1', after: 'b2' },
            stock: [{ inventoryId: 'local', inventoryName: 'Local', before: 10, after: 8 }],
          },
        },
      ],
    });

    expect(events).toHaveLength(5);
    expect(events.map((e) => e.id)).toEqual(['sale:s2', 'sale:s1', 'transfer:t1', 'edit:e1', 'buy:b1']);

    // Refunded sale should contribute 0 active units/revenue
    const refundedSale = events.find((e) => e.id === 'sale:s2');
    expect(refundedSale.unitsSold).toBe(0);
    expect(refundedSale.revenueBs).toBe(0);

    // Edit diffs should be human-readable
    const editEv = events.find((e) => e.id === 'edit:e1');
    expect(editEv.diffs).toContain('Precio: $4.00 → $4.50');
    expect(editEv.diffs).toContain('Marca: Salome → Dolce Bella');
    expect(editEv.diffs).toContain('Stock Local: 10 → 8 (-2)');
  });

  test('buildSalesChartBuckets highlights peak sales week, excludes refunded sales, and marks uncovered weeks', () => {
    const events = [
      { kind: 'sale', refunded: false, timestampMs: now - 2 * day, unitsSold: 6, revenueBs: 6000 },
      { kind: 'sale', refunded: false, timestampMs: now - 10 * day, unitsSold: 2, revenueBs: 2000 },
      { kind: 'sale', refunded: true, timestampMs: now - 10 * day, unitsSold: 20, revenueBs: 20000 },
    ];
    const buckets = buildSalesChartBuckets({
      events,
      period: '30',
      nowMs: now,
      oldestCoveredMs: now - 15 * day,
      exhausted: false,
    });
    expect(buckets).toHaveLength(5);
    const peak = buckets.find((b) => b.isPeak);
    expect(peak).toBeTruthy();
    expect(peak.units).toBe(6);
    expect(buckets[0].uncovered).toBe(true);
    expect(buckets[buckets.length - 1].uncovered).toBe(false);
  });

  test('extractProductEvents skips stock-adjustment transfer mirror to avoid duplicating quick_stock_adjust', () => {
    const events = extractProductEvents({
      productDocId: '42',
      transfers: [
        { id: 'adj1', isStockAdjustment: true, transferredAt: new Date(now), items: [{ productDocId: '42', quantity: 2 }] },
      ],
      inventoryEdits: [
        { id: 'adj1', type: 'quick_stock_adjust', createdAt: new Date(now), changes: { stock: [{ inventoryId: 'local', inventoryName: 'Local', before: 5, after: 7 }] } },
      ],
    });
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('edit');
  });
});
