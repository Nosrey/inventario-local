const EPSILON = 1e-6;

export const to2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const safeNumber = (n) => {
  const num = typeof n === 'number' ? n : parseFloat(String(n ?? '').replace(',', '.'));
  return Number.isFinite(num) ? num : 0;
};

export const formatUSD = (v) =>
  (Number.isFinite(Number(v)) ? Number(v) : 0).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

export const formatBs = (v) =>
  `${Math.max(0, Math.round(Number(v) || 0)).toLocaleString('es-VE')} Bs.`;

/**
 * Splits a Bs amount into integer USD bills + remaining Bs using the BCV rate.
 * Guarantees: usdInt * bcvRate + bsRest ≈ totalBs (within 1 Bs rounding).
 */
export const splitBsIntoUsdAndBs = (amountBs, bcvRate) => {
  const bs = Math.max(0, Math.round(safeNumber(amountBs)));
  const bcv = safeNumber(bcvRate);

  if (bs <= 0 || bcv <= 0) {
    return { usdExact: 0, usdInt: 0, usdIntBs: 0, bsRest: bs };
  }

  const usdExactRaw = bs / bcv;
  const usdExact = to2(usdExactRaw);
  let usdInt = Math.floor(usdExactRaw + EPSILON);
  let usdIntBs = Math.round(usdInt * bcv);
  let bsRest = Math.max(0, bs - usdIntBs);

  // Evitar mostrar "$8.00" y a la vez "$7 + 944 Bs." por 1–5 Bs. de diferencia
  // o colas insignificantes como "$8 + 2 Bs.". El total en Bs. se mantiene intacto.
  const snapThresholdBs = Math.max(5, Math.round(bcv * 0.005));
  const distToNextUsd = Math.round((usdInt + 1) * bcv) - bs;

  if (
    (bsRest > 0 && distToNextUsd <= snapThresholdBs) ||
    (usdExact >= usdInt + 1 - EPSILON && bsRest > 0)
  ) {
    usdInt += 1;
    usdIntBs = Math.round(usdInt * bcv);
    bsRest = 0;
  } else if (usdInt > 0 && bsRest > 0 && bsRest <= snapThresholdBs) {
    bsRest = 0;
  }

  return {
    usdExact,
    usdInt: Math.max(0, usdInt),
    usdIntBs: Math.max(0, usdIntBs),
    bsRest,
  };
};

/**
 * Formats a bill+Bs split nicely for Venezuela (no USD cents):
 * - $5 + 60 Bs.
 * - $5 (when bsRest === 0)
 * - 60 Bs. (when usdInt === 0)
 */
export const formatSplitUsdBs = (usdInt, bsRest) => {
  const u = Math.max(0, Math.floor(safeNumber(usdInt)));
  const b = Math.max(0, Math.round(safeNumber(bsRest)));
  if (u > 0 && b > 0) return `$${u} + ${formatBs(b)}`;
  if (u > 0) return `$${u}`;
  return formatBs(b);
};

/**
 * Computes per-unit pricing from base USD price using BCV and Paralelo rates.
 * Preserves the store's fixed unit pricing policy (Bs rounded up to next multiple of 10)
 * so Cashier, ProductSearchModal, Inventory, Buys, and Transfers always agree 100%.
 */
export const calculateAmounts = (amountUSD, bcvRate, paraleloRate) => {
  const usd = safeNumber(amountUSD);
  const bcv = safeNumber(bcvRate);
  const par = safeNumber(paraleloRate);

  if (usd <= 0 || bcv <= 0 || par <= 0) {
    const usdInt = Math.max(0, Math.floor(usd + EPSILON));
    return { bs: 0, usdAdjusted: to2(usd), usdInt, bsDecimals: 0 };
  }

  const precioBsExact = usd * par;
  const bsRaw = Math.ceil(precioBsExact);
  const bsRounded10 = Math.ceil(bsRaw / 10) * 10;

  const usdAdjusted = precioBsExact / bcv;
  const split = splitBsIntoUsdAndBs(bsRounded10, bcv);

  return {
    bs: bsRounded10,
    usdAdjusted,
    usdInt: split.usdInt,
    bsDecimals: split.bsRest,
  };
};

/**
 * Computes consistent cart totals (Bs, BCV-adjusted USD, base divisa USD, and Mixto split).
 * Fixes the bug where bsDecimals summed per-unit decimals independently of total usdInt.
 */
export const calculateCartTotals = (
  cart,
  bcvRate,
  paraleloRate,
  discountPercent = 0,
  discountBsOverride = null
) => {
  const items = Array.isArray(cart) ? cart : [];
  const bcv = safeNumber(bcvRate);
  const par = safeNumber(paraleloRate);
  const rawDiscPct = Math.min(90, Math.max(0, safeNumber(discountPercent)));

  let subtotalBs = 0;
  let subtotalBaseUsd = 0;

  for (const item of items) {
    const qty = Math.max(0, safeNumber(item?.quantity));
    if (qty <= 0) continue;
    const price = Math.max(0, safeNumber(item?.price));
    const hasCustomBs =
      item?.customBs !== undefined &&
      item?.customBs !== null &&
      String(item.customBs).trim() !== '' &&
      safeNumber(item.customBs) >= 0;

    if (hasCustomBs) {
      const unitBs = Math.max(0, Math.round(safeNumber(item.customBs)));
      subtotalBs += unitBs * qty;
      subtotalBaseUsd += (par > 0 ? unitBs / par : price) * qty;
    } else {
      const unit = calculateAmounts(price, bcv, par);
      const unitBsRounded = Math.max(0, Math.round(unit.bs));
      subtotalBs += unitBsRounded * qty;
      subtotalBaseUsd += price * qty;
    }
  }

  const subtotalBsRounded = Math.round(subtotalBs);
  const hasBsOverride =
    discountBsOverride !== null &&
    discountBsOverride !== undefined &&
    safeNumber(discountBsOverride) > 0;

  let totalBs;
  let discountBs;
  let discPct;

  if (hasBsOverride && subtotalBsRounded > 0) {
    discountBs = Math.min(subtotalBsRounded, Math.round(safeNumber(discountBsOverride)));
    totalBs = Math.max(0, subtotalBsRounded - discountBs);
    discPct = to2((discountBs / subtotalBsRounded) * 100);
  } else {
    discPct = rawDiscPct;
    const factor = 1 - discPct / 100;
    totalBs = discPct > 0
      ? Math.max(0, Math.round(subtotalBsRounded * factor))
      : subtotalBsRounded;
    discountBs = Math.max(0, subtotalBsRounded - totalBs);
  }

  const effectiveFactor = subtotalBsRounded > 0 ? totalBs / subtotalBsRounded : 1;
  const baseUsd = to2(subtotalBaseUsd * effectiveFactor);

  if (bcv > 0 && par > 0) {
    const split = splitBsIntoUsdAndBs(totalBs, bcv);
    const subtotalUsdAdjusted = to2(subtotalBsRounded / bcv);
    return {
      bs: totalBs,
      subtotalBs: subtotalBsRounded,
      discountPercent: discPct,
      discountBs,
      baseUsd,
      subtotalBaseUsd: to2(subtotalBaseUsd),
      usdAdjusted: split.usdExact,
      subtotalUsdAdjusted,
      usdInt: split.usdInt,
      bsDecimals: split.bsRest,
    };
  }

  const fallbackUsd = to2(baseUsd);
  const usdInt = Math.max(0, Math.floor(fallbackUsd + EPSILON));
  return {
    bs: totalBs,
    subtotalBs: subtotalBsRounded,
    discountPercent: discPct,
    discountBs,
    baseUsd,
    subtotalBaseUsd: to2(subtotalBaseUsd),
    usdAdjusted: fallbackUsd,
    subtotalUsdAdjusted: to2(subtotalBaseUsd),
    usdInt,
    bsDecimals: 0,
  };
};

/**
 * Interactive payment & change calculator for Venezuela (USD bills + Bs).
 * Uses BCV rate to reconcile USD bills handed by the customer against totalBs.
 */
export const calculatePaymentChange = ({ totalBs, bcvRate, tenderUsd, tenderBs }) => {
  const targetBs = Math.max(0, Math.round(safeNumber(totalBs)));
  const bcv = safeNumber(bcvRate);
  const paidUsd = Math.max(0, safeNumber(tenderUsd));
  const paidBs = Math.max(0, safeNumber(tenderBs));

  if (paidUsd <= 0 && paidBs <= 0) {
    return {
      hasInput: false,
      status: 'idle',
      paidUsd: 0,
      paidBs: 0,
      paidTotalBs: 0,
      diffBs: -targetBs,
      remainingBs: targetBs,
      remainingUsdExact: bcv > 0 ? to2(targetBs / bcv) : 0,
      remainingUsdInt: 0,
      remainingBsRest: targetBs,
      changeBs: 0,
      changeUsdExact: 0,
      changeUsdInt: 0,
      changeBsRest: 0,
    };
  }

  const paidTotalBs = Math.round(paidUsd * bcv + paidBs);
  const diffBs = paidTotalBs - targetBs;

  if (Math.abs(diffBs) < 1) {
    return {
      hasInput: true,
      status: 'exact',
      paidUsd: to2(paidUsd),
      paidBs: Math.round(paidBs),
      paidTotalBs,
      diffBs: 0,
      remainingBs: 0,
      remainingUsdExact: 0,
      remainingUsdInt: 0,
      remainingBsRest: 0,
      changeBs: 0,
      changeUsdExact: 0,
      changeUsdInt: 0,
      changeBsRest: 0,
    };
  }

  if (diffBs < 0) {
    const remainingBs = Math.abs(diffBs);
    const split = splitBsIntoUsdAndBs(remainingBs, bcv);
    return {
      hasInput: true,
      status: 'remaining',
      paidUsd: to2(paidUsd),
      paidBs: Math.round(paidBs),
      paidTotalBs,
      diffBs,
      remainingBs,
      remainingUsdExact: split.usdExact,
      remainingUsdInt: split.usdInt,
      remainingUsdIntBs: split.usdIntBs,
      remainingBsRest: split.bsRest,
      changeBs: 0,
      changeUsdExact: 0,
      changeUsdInt: 0,
      changeUsdIntBs: 0,
      changeBsRest: 0,
    };
  }

  const changeBs = diffBs;
  const split = splitBsIntoUsdAndBs(changeBs, bcv);
  return {
    hasInput: true,
    status: 'change',
    paidUsd: to2(paidUsd),
    paidBs: Math.round(paidBs),
    paidTotalBs,
    diffBs,
    remainingBs: 0,
    remainingUsdExact: 0,
    remainingUsdInt: 0,
    remainingUsdIntBs: 0,
    remainingBsRest: 0,
    changeBs,
    changeUsdExact: split.usdExact,
    changeUsdInt: split.usdInt,
    changeUsdIntBs: split.usdIntBs,
    changeBsRest: split.bsRest,
  };
};
