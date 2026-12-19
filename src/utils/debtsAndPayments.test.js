import {
  createPaymentLine,
  formatPaymentsSummary,
  summarizePaymentLines,
} from './payments';
import {
  computeBaseUsdCreditFromPaymentBs,
  evaluateDebtAtCurrentRates,
} from './debts';

describe('multi-payment & debt devaluation utilities', () => {
  test('summarizes 2+ payment methods (USD divisa + Bs pago movil) accurately', () => {
    const lines = [
      createPaymentLine('divisa', '4', ''),
      createPaymentLine('pago_movil', '510', '1234'),
    ];
    // Total 4300 Bs, BCV = 947.40 -> $4 = 3790 Bs + 510 Bs = 4300 Bs exact!
    const sum = summarizePaymentLines(lines, 4300, 947.4);
    expect(sum.paidBs).toBe(4300);
    expect(sum.isExact).toBe(true);
    expect(sum.isCovered).toBe(true);
    expect(sum.resolvedMethod).toBe('mixto');
    expect(sum.combinedRef).toBe('1234');
    expect(formatPaymentsSummary(sum.normalized)).toContain('Divisa ($): $4.00');
    expect(formatPaymentsSummary(sum.normalized)).toContain('Pago móvil: 510 Bs. (Ref 1234)');
  });

  test('protects debt balance against devaluation when dolarParalelo increases', () => {
    // Day 1: product worth $10 base USD when paralelo was 1000 (10,000 Bs)
    const debt = {
      originalUsd: 10,
      remainingUsd: 10,
      status: 'open',
      ratesUsedOriginal: { bcv: 900, paralelo: 1000 },
    };

    // Day 2: paralelo rises to 1500, BCV rises to 1200
    const liveDay2 = evaluateDebtAtCurrentRates(debt, 1200, 1500);
    expect(liveDay2.remainingBsToday).toBe(15000);
    expect(liveDay2.remainingUsdBcvToday).toBe(12.5);
    expect(liveDay2.remainingUsdInt).toBe(12);
    expect(liveDay2.remainingBsRest).toBe(600);
    expect(liveDay2.progressPct).toBe(0);

    // Client pays half today: 7,500 Bs at paralelo 1500 -> credits $5.00 base USD
    const credit = computeBaseUsdCreditFromPaymentBs(7500, debt.remainingUsd, 1500);
    expect(credit.creditedBaseUsd).toBe(5);
    expect(credit.nextRemainingBaseUsd).toBe(5);
    expect(credit.settlesDebt).toBe(false);

    // Day 3: paralelo rises to 2000 -> remaining $5 base USD is now 10,000 Bs!
    const liveDay3 = evaluateDebtAtCurrentRates({ ...debt, remainingUsd: credit.nextRemainingBaseUsd }, 1600, 2000);
    expect(liveDay3.remainingBsToday).toBe(10000);
    expect(liveDay3.progressPct).toBe(50);

    // Client pays remaining 10,000 Bs -> settles cleanly to 0
    const finalCredit = computeBaseUsdCreditFromPaymentBs(10000, credit.nextRemainingBaseUsd, 2000);
    expect(finalCredit.settlesDebt).toBe(true);
    expect(finalCredit.nextRemainingBaseUsd).toBe(0);
  });
});
