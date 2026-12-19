import { safeNumber, to2 } from './currency';

export const SINGLE_PAYMENT_METHODS = [
  { id: 'punto', label: 'Punto', currency: 'BS' },
  { id: 'pago_movil', label: 'Pago móvil', currency: 'BS' },
  { id: 'divisa', label: 'Divisa ($)', currency: 'USD' },
  { id: 'efectivo', label: 'Efectivo Bs', currency: 'BS' },
];

export const ALL_PAYMENT_LABELS = {
  punto: 'Punto',
  pago_movil: 'Pago móvil',
  divisa: 'Divisa ($)',
  efectivo: 'Efectivo Bs',
  mixto: 'Mixto',
  debt: 'Deuda',
  debt_payment: 'Abono deuda',
};

export const getMethodCurrency = (methodId) => (methodId === 'divisa' ? 'USD' : 'BS');

export const createPaymentLine = (method = 'pago_movil', amount = '', ref = '') => ({
  id: `payline_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
  method,
  amount: String(amount ?? ''),
  ref: String(ref ?? ''),
});

/**
 * Normalizes multi-payment lines into standardized Firestore payment entries.
 * - For `divisa`, user types USD -> converted to Bs at BCV rate.
 * - For Bs methods (`punto`, `pago_movil`, `efectivo`), user types Bs -> converted to USD at BCV rate.
 */
export const normalizePaymentLines = (lines, bcvRate) => {
  const bcv = safeNumber(bcvRate);
  const result = [];

  for (const line of Array.isArray(lines) ? lines : []) {
    if (!line || !line.method) continue;
    const rawAmt = Math.max(0, safeNumber(line.amount));
    if (rawAmt <= 0) continue;

    const currency = getMethodCurrency(line.method);
    const amountUsd = currency === 'USD'
      ? to2(rawAmt)
      : (bcv > 0 ? to2(rawAmt / bcv) : 0);
    const amountBs = currency === 'USD'
      ? Math.round(rawAmt * bcv)
      : Math.round(rawAmt);

    result.push({
      method: line.method,
      currency,
      amountUsd,
      amountBs,
      ref: String(line.ref || '').trim(),
    });
  }

  return result;
};

/**
 * Summarizes normalized payment lines against a target totalBs.
 */
export const summarizePaymentLines = (lines, totalBs, bcvRate) => {
  const targetBs = Math.max(0, Math.round(safeNumber(totalBs)));
  const bcv = safeNumber(bcvRate);
  const normalized = normalizePaymentLines(lines, bcv);

  const paidBs = normalized.reduce((sum, p) => sum + (Number(p.amountBs) || 0), 0);
  const paidUsdBcv = bcv > 0 ? to2(paidBs / bcv) : to2(normalized.reduce((s, p) => s + (Number(p.amountUsd) || 0), 0));
  const diffBs = paidBs - targetBs;

  const uniqueMethods = Array.from(new Set(normalized.map((p) => p.method)));
  const resolvedMethod = uniqueMethods.length > 1 ? 'mixto' : (uniqueMethods[0] || '');

  return {
    normalized,
    paidBs,
    paidUsdBcv,
    diffBs,
    remainingBs: diffBs < 0 ? Math.abs(diffBs) : 0,
    changeBs: diffBs > 0 ? diffBs : 0,
    isExact: Math.abs(diffBs) <= 1 && paidBs > 0,
    isCovered: diffBs >= -1 && targetBs > 0 && paidBs > 0,
    resolvedMethod,
    combinedRef: normalized.map((p) => p.ref).filter(Boolean).join(' / '),
  };
};

/**
 * Formats an array of payment entries into a human-readable summary.
 */
export const formatPaymentsSummary = (payments) => {
  if (!Array.isArray(payments) || payments.length === 0) return '';
  return payments
    .map((p) => {
      const label = ALL_PAYMENT_LABELS[p.method] || p.method;
      const amt = p.currency === 'USD'
        ? `$${to2(p.amountUsd).toFixed(2)}`
        : `${Math.round(Number(p.amountBs) || 0).toLocaleString('es-VE')} Bs.`;
      return p.ref ? `${label}: ${amt} (Ref ${p.ref})` : `${label}: ${amt}`;
    })
    .join(' + ');
};
