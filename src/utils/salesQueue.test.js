import {
  commitSaleToFirestore,
  enqueueSale,
  generateSaleId,
  getPendingReservedMap,
  loadSalesQueue,
  processSalesQueue,
  saveSalesQueue,
} from './salesQueue';

describe('salesQueue offline outbox & idempotency', () => {
  const uid = 'test-user-1';

  beforeEach(() => {
    localStorage.clear();
  });

  const makeSampleSale = (overrides = {}) => ({
    saleId: generateSaleId(),
    createdAt: Date.now(),
    inventoryId: 'inv-local',
    inventoryName: 'Local',
    paymentMethod: 'pago_movil',
    paymentRef: '1234',
    items: [
      { productDocId: 'prod-1', name: 'Labial', quantity: 2, unitPriceUSD: 5, subtotalBs: 1000 },
    ],
    totals: { bs: 1000, usdAdjusted: 10, usdInt: 10, bsDecimals: 0 },
    ratesUsed: { bcv: 100, paralelo: 100 },
    ...overrides,
  });

  test('enqueues multiple independent sales with unique saleIds and computes stock reservations', () => {
    const s1 = makeSampleSale({ saleId: 'sell_A' });
    const s2 = makeSampleSale({
      saleId: 'sell_B',
      items: [
        { productDocId: 'prod-1', name: 'Labial', quantity: 3, unitPriceUSD: 5, subtotalBs: 1500 },
        { productDocId: 'prod-2', name: 'Polvo', quantity: 1, unitPriceUSD: 8, subtotalBs: 800 },
      ],
    });

    enqueueSale(uid, s1);
    enqueueSale(uid, s2);

    const queue = loadSalesQueue(uid);
    expect(queue).toHaveLength(2);
    expect(queue[0].saleId).toBe('sell_A');
    expect(queue[1].saleId).toBe('sell_B');

    const reserved = getPendingReservedMap(queue, 'inv-local');
    expect(reserved['prod-1']).toBe(5);
    expect(reserved['prod-2']).toBe(1);
    expect(getPendingReservedMap(queue, 'inv-other')).toEqual({});
  });

  test('commitSaleToFirestore is strictly idempotent: skips stock deduction if saleId already exists', async () => {
    const sale = makeSampleSale({ saleId: 'sell_already_done' });
    const updateSpy = jest.fn();
    const setSpy = jest.fn();

    const fakeRunTx = async (_db, callback) => {
      const tx = {
        get: async () => ({ exists: () => true, data: () => ({ id: 'sell_already_done' }) }),
        update: updateSpy,
        set: setSpy,
      };
      return callback(tx);
    };

    const res = await commitSaleToFirestore({}, sale, {
      runTx: fakeRunTx,
      docFn: (_db, ...parts) => parts.join('/'),
      incrementFn: (n) => ({ __inc: n }),
      timestampFn: () => 'SERVER_TS',
    });

    expect(res.alreadyProcessed).toBe(true);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
  });

  test('commitSaleToFirestore deducts stock and records stockBefore/stockAfter audit fields', async () => {
    const sale = makeSampleSale({ saleId: 'sell_fresh_1' });
    const updateSpy = jest.fn();
    const setSpy = jest.fn();

    const fakeRunTx = async (_db, callback) => {
      const tx = {
        get: async (ref) => {
          if (ref.startsWith('history/')) return { exists: () => false };
          return { exists: () => true, data: () => ({ products: { 'prod-1': { quantity: 10 } } }) };
        },
        update: updateSpy,
        set: setSpy,
      };
      return callback(tx);
    };

    const res = await commitSaleToFirestore({}, sale, {
      runTx: fakeRunTx,
      docFn: (_db, ...parts) => parts.join('/'),
      incrementFn: (n) => ({ __inc: n }),
      timestampFn: () => 'SERVER_TS',
    });

    expect(res.alreadyProcessed).toBe(false);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith('inventories/inv-local', {
      'products.prod-1.quantity': { __inc: -2 },
      updatedAt: 'SERVER_TS',
    });
    expect(setSpy).toHaveBeenCalledTimes(1);
    const savedSale = setSpy.mock.calls[0][1];
    expect(savedSale.items[0].stockBefore).toBe(10);
    expect(savedSale.items[0].stockAfter).toBe(8);
    expect(savedSale.paymentRef).toBe('1234');
  });

  test('processSalesQueue syncs FIFO and stops gracefully on network failure preserving unsynced sales', async () => {
    saveSalesQueue(uid, [
      makeSampleSale({ saleId: 'sell_1' }),
      makeSampleSale({ saleId: 'sell_2' }),
      makeSampleSale({ saleId: 'sell_3' }),
    ]);

    const committed = [];
    const mockCommit = async (_db, sale) => {
      if (sale.saleId === 'sell_2') {
        const err = new Error('Network unavailable');
        err.code = 'unavailable';
        throw err;
      }
      committed.push(sale.saleId);
      return { saleId: sale.saleId, alreadyProcessed: false };
    };

    const result1 = await processSalesQueue({ db: {}, uid, commitFn: mockCommit });
    expect(result1.syncedCount).toBe(1);
    expect(result1.failedCount).toBe(1);
    expect(result1.remainingCount).toBe(2);
    expect(committed).toEqual(['sell_1']);

    // Next attempt when network recovers syncs sell_2 and sell_3 in order
    const mockCommitRecovered = async (_db, sale) => {
      committed.push(sale.saleId);
      return { saleId: sale.saleId, alreadyProcessed: false };
    };
    const result2 = await processSalesQueue({ db: {}, uid, commitFn: mockCommitRecovered });
    expect(result2.syncedCount).toBe(2);
    expect(result2.remainingCount).toBe(0);
    expect(committed).toEqual(['sell_1', 'sell_2', 'sell_3']);
    expect(loadSalesQueue(uid)).toHaveLength(0);
  });

  test('commitSaleToFirestore stamps outOfStockSince only when total stock across all inventories hits 0', async () => {
    const updateSpy = jest.fn();
    const setSpy = jest.fn();
    const fakeRunTx = async (_db, callback) => {
      const tx = {
        get: async (ref) => {
          if (ref.startsWith('history/')) return { exists: () => false };
          return {
            exists: () => true,
            data: () => ({ products: { 'prod-1': { quantity: 2 }, 'prod-2': { quantity: 1 } } }),
          };
        },
        update: updateSpy,
        set: setSpy,
      };
      return callback(tx);
    };

    const sale = makeSampleSale({
      saleId: 'sell_oos_test',
      otherStockByProduct: { 'prod-1': 0, 'prod-2': 5 },
      items: [
        { productDocId: 'prod-1', name: 'Labial', quantity: 2, unitPriceUSD: 5, subtotalBs: 1000 },
        { productDocId: 'prod-2', name: 'Polvo', quantity: 1, unitPriceUSD: 8, subtotalBs: 800 },
      ],
    });

    await commitSaleToFirestore({}, sale, {
      runTx: fakeRunTx,
      docFn: (_db, ...parts) => parts.join('/'),
      incrementFn: (n) => ({ __inc: n }),
      timestampFn: () => 'SERVER_TS',
    });

    // prod-1 hit 0 total stock -> should stamp outOfStockSince
    expect(updateSpy).toHaveBeenCalledWith('products/prod-1', { outOfStockSince: 'SERVER_TS' });
    // prod-2 still has 5 in another inventory -> must NOT stamp outOfStockSince
    expect(updateSpy).not.toHaveBeenCalledWith('products/prod-2', { outOfStockSince: 'SERVER_TS' });
  });
});
