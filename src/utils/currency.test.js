import {
  calculateAmounts,
  calculateCartTotals,
  calculatePaymentChange,
  formatSplitUsdBs,
  splitBsIntoUsdAndBs,
} from './currency';

describe('currency utilities', () => {
  test('keeps fixed store unit pricing (multiple of 10) and consistent split across all views', () => {
    // 1 USD * 135 paralelo = 135 -> store fixed unit price rounds up to 140 Bs
    // At BCV 100 -> $1 (100 Bs) + 40 Bs
    const res = calculateAmounts(1, 100, 135);
    expect(res.bs).toBe(140);
    expect(res.usdInt).toBe(1);
    expect(res.bsDecimals).toBe(40);
  });

  test('computes exact transparent change breakdown with real BCV rate (947.40)', () => {
    // Total 4300 Bs with -5% -> 4085 Bs
    // Client hands $10 (9474 Bs) -> change = 5389 Bs = $5 (4737 Bs) + 652 Bs
    const c1 = calculatePaymentChange({ totalBs: 4085, bcvRate: 947.4, tenderUsd: '10', tenderBs: '' });
    expect(c1.paidTotalBs).toBe(9474);
    expect(c1.changeBs).toBe(5389);
    expect(c1.changeUsdInt).toBe(5);
    expect(c1.changeUsdIntBs).toBe(4737);
    expect(c1.changeBsRest).toBe(652);
    expect(c1.changeUsdIntBs + c1.changeBsRest).toBe(c1.changeBs);

    // Client adds 500 Bs ($10 + 500 = 9974 Bs) -> change = 5889 Bs = $6 (5684 Bs) + 205 Bs
    const c2 = calculatePaymentChange({ totalBs: 4085, bcvRate: 947.4, tenderUsd: '10', tenderBs: '500' });
    expect(c2.paidTotalBs).toBe(9974);
    expect(c2.changeBs).toBe(5889);
    expect(c2.changeUsdInt).toBe(6);
    expect(c2.changeUsdIntBs).toBe(5684);
    expect(c2.changeBsRest).toBe(205);
    expect(c2.changeUsdIntBs + c2.changeBsRest).toBe(c2.changeBs);
  });

  test('fixes the old Mixto overflow bug when buying multiple units', () => {
    // 1 unit at price 1.6 USD, BCV=100, Paralelo=100 -> 160 Bs per unit
    // 3 units -> 480 Bs -> $4 + 80 Bs (NOT $4 + 180 Bs!)
    const cart = [{ docId: 'p1', price: 1.6, quantity: 3 }];
    const totals = calculateCartTotals(cart, 100, 100, 0);
    expect(totals.bs).toBe(480);
    expect(totals.usdAdjusted).toBe(4.8);
    expect(totals.usdInt).toBe(4);
    expect(totals.bsDecimals).toBe(80);
    expect(totals.usdInt * 100 + totals.bsDecimals).toBe(totals.bs);
  });

  test('ignores zero-quantity items in cart totals', () => {
    const cart = [
      { docId: 'p1', price: 10, quantity: 2 },
      { docId: 'p2', price: 50, quantity: 0 },
    ];
    const totals = calculateCartTotals(cart, 100, 100, 0);
    expect(totals.bs).toBe(2000);
    expect(totals.baseUsd).toBe(20);
  });

  test('applies optional flexible discount cleanly without forcing multiples of 10', () => {
    // 4300 Bs with -5% discount -> 4085 Bs (exact integer, not rounded to 4090)
    const cart = [{ docId: 'p1', price: 43, quantity: 1 }];
    const totals = calculateCartTotals(cart, 100, 100, 5);
    expect(totals.subtotalBs).toBe(4300);
    expect(totals.bs).toBe(4085);
    expect(totals.discountBs).toBe(215);
    expect(totals.usdInt).toBe(40);
    expect(totals.bsDecimals).toBe(85);
  });

  test('calculates change in USD bills + Bs cents when customer pays with larger USD bill', () => {
    // Total = 1440 Bs ($14.40 at BCV 100). Customer hands $20 bill (2000 Bs).
    // Change = 560 Bs -> $5 + 60 Bs
    const change = calculatePaymentChange({
      totalBs: 1440,
      bcvRate: 100,
      tenderUsd: '20',
      tenderBs: '',
    });
    expect(change.status).toBe('change');
    expect(change.changeBs).toBe(560);
    expect(change.changeUsdInt).toBe(5);
    expect(change.changeBsRest).toBe(60);
    expect(formatSplitUsdBs(change.changeUsdInt, change.changeBsRest)).toBe('$5 + 60 Bs.');
  });

  test('calculates remaining amount when customer pays partial USD + Bs', () => {
    // Total = 1440 Bs. Customer hands $10 bill (1000 Bs) -> Remaining = 440 Bs ($4 + 40 Bs)
    const change = calculatePaymentChange({
      totalBs: 1440,
      bcvRate: 100,
      tenderUsd: '10',
      tenderBs: '',
    });
    expect(change.status).toBe('remaining');
    expect(change.remainingBs).toBe(440);
    expect(change.remainingUsdInt).toBe(4);
    expect(change.remainingBsRest).toBe(40);
  });

  test('recognizes exact mixed payment ($14 + 40 Bs = 1440 Bs)', () => {
    const change = calculatePaymentChange({
      totalBs: 1440,
      bcvRate: 100,
      tenderUsd: '14',
      tenderBs: '40',
    });
    expect(change.status).toBe('exact');
    expect(change.changeBs).toBe(0);
    expect(change.remainingBs).toBe(0);
  });

  test('handles floating point edge cases in splitBsIntoUsdAndBs without stray 1 Bs', () => {
    const split = splitBsIntoUsdAndBs(500, 50);
    expect(split.usdInt).toBe(10);
    expect(split.bsRest).toBe(0);
    expect(formatSplitUsdBs(split.usdInt, split.bsRest)).toBe('$10');
  });

  test('snaps near-whole USD amounts so $8.00 never displays as "$7 + 944 Bs."', () => {
    // Real user screenshot case: 7.576 Bs at BCV 947.40 -> 7.9966 USD -> $8.00 and "$8"
    const split = splitBsIntoUsdAndBs(7576, 947.4);
    expect(split.usdExact).toBe(8);
    expect(split.usdInt).toBe(8);
    expect(split.bsRest).toBe(0);
    expect(formatSplitUsdBs(split.usdInt, split.bsRest)).toBe('$8');

    // Tiny sliver above whole dollar (7581 Bs = $8 + 2 Bs) snaps cleanly to $8
    const splitOver = splitBsIntoUsdAndBs(7581, 947.4);
    expect(splitOver.usdInt).toBe(8);
    expect(splitOver.bsRest).toBe(0);
  });

  test('supports direct per-item Bs override and exact discountBsOverride in calculateCartTotals', () => {
    const cart = [{ docId: 'p1', price: 4, customBs: 4100, quantity: 1 }];
    const t1 = calculateCartTotals(cart, 947.4, 1075, 0);
    expect(t1.bs).toBe(4100);

    // Client pays 4000 out of 4100 -> exact discountBsOverride = 100
    const t2 = calculateCartTotals(cart, 947.4, 1075, 0, 100);
    expect(t2.bs).toBe(4000);
    expect(t2.discountBs).toBe(100);
    expect(t2.discountPercent).toBe(2.44);
  });
});
