import {
  collection,
  doc,
  getDocs,
  increment,
  runTransaction,
  serverTimestamp,
} from 'firebase/firestore';
import { safeNumber, splitBsIntoUsdAndBs, to2 } from './currency';

export const to4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

export const generateDebtId = () =>
  `debt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

export const generateDebtPaymentId = () =>
  `dpay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

/**
 * Computes today's live valuation of a base-USD-indexed debt using current rates.
 * Option A policy: debt is stored in base USD (original USD), then multiplied by
 * current dolarParalelo to obtain today's Bs, and divided by current dolarBCV
 * to obtain today's BCV-adjusted USD and bills+Bs split.
 */
export const evaluateDebtAtCurrentRates = (debt, bcvRate, paraleloRate) => {
  const bcv = safeNumber(bcvRate);
  const par = safeNumber(paraleloRate);
  const originalBaseUsd = Math.max(0, safeNumber(debt?.originalUsd));
  const remainingBaseUsd = Math.max(0, safeNumber(debt?.remainingUsd));
  const paidBaseUsd = Math.max(0, to4(originalBaseUsd - remainingBaseUsd));

  const fallbackPar = safeNumber(debt?.ratesUsedOriginal?.paralelo) || par;
  const fallbackBcv = safeNumber(debt?.ratesUsedOriginal?.bcv) || bcv;
  const effectivePar = par > 0 ? par : fallbackPar;
  const effectiveBcv = bcv > 0 ? bcv : fallbackBcv;

  const originalBsToday = effectivePar > 0 ? Math.round(originalBaseUsd * effectivePar) : 0;
  const remainingBsToday = effectivePar > 0 ? Math.round(remainingBaseUsd * effectivePar) : 0;
  const paidBsEquivalentToday = Math.max(0, originalBsToday - remainingBsToday);

  const remainingSplit = splitBsIntoUsdAndBs(remainingBsToday, effectiveBcv);
  const originalSplit = splitBsIntoUsdAndBs(originalBsToday, effectiveBcv);
  const paidSplit = splitBsIntoUsdAndBs(paidBsEquivalentToday, effectiveBcv);

  const progressPct = originalBaseUsd > 0
    ? Math.min(100, Math.max(0, Math.round((paidBaseUsd / originalBaseUsd) * 100)))
    : (debt?.status === 'paid' ? 100 : 0);

  return {
    originalBaseUsd: to4(originalBaseUsd),
    remainingBaseUsd: to4(remainingBaseUsd),
    paidBaseUsd: to4(paidBaseUsd),
    originalBsToday,
    remainingBsToday,
    paidBsEquivalentToday,
    remainingUsdBcvToday: remainingSplit.usdExact,
    remainingUsdInt: remainingSplit.usdInt,
    remainingBsRest: remainingSplit.bsRest,
    originalUsdBcvToday: originalSplit.usdExact,
    paidUsdBcvToday: paidSplit.usdExact,
    progressPct,
    effectivePar,
    effectiveBcv,
  };
};

/**
 * Converts a Bs payment amount made today into base-USD credit against the debt,
 * using today's dolarParalelo rate.
 */
export const computeBaseUsdCreditFromPaymentBs = (paymentBs, currentRemainingBaseUsd, paraleloRate) => {
  const bs = Math.max(0, Math.round(safeNumber(paymentBs)));
  const rem = Math.max(0, safeNumber(currentRemainingBaseUsd));
  const par = safeNumber(paraleloRate);
  if (bs <= 0 || par <= 0) {
    return { creditedBaseUsd: 0, nextRemainingBaseUsd: rem, settlesDebt: rem <= 0.005 };
  }

  const rawCredit = to4(bs / par);
  const todayFullBs = Math.round(rem * par);

  // Tolerance: if payment covers within 1 Bs or $0.01 of remaining balance, settle cleanly to 0
  if (bs >= todayFullBs - 1 || rawCredit >= rem - 0.005) {
    return {
      creditedBaseUsd: to4(rem),
      nextRemainingBaseUsd: 0,
      settlesDebt: true,
    };
  }

  return {
    creditedBaseUsd: rawCredit,
    nextRemainingBaseUsd: to4(Math.max(0, rem - rawCredit)),
    settlesDebt: false,
  };
};

/**
 * Creates a debt sale from Cashier atomically:
 * 1. Deducts stock from inventories/{inventoryId} (with stockBefore/stockAfter audit)
 * 2. Creates debtors/{debtId}
 * 3. Creates history/main/sells/{saleId} with paymentMethod: 'debt' and totals = 0 (so cash totals stay accurate)
 * 4. If an initial payment was provided (> 0 Bs), creates debtors/{debtId}/payments/{payId}
 *    AND a matching history/main/sells/{payHistoryId} with paymentMethod: 'debt_payment' so today's cash registers it.
 */
export const createDebtSaleInFirestore = async (
  db,
  {
    debtId,
    saleId,
    userId,
    inventoryId,
    inventoryName,
    customerName,
    customerPhone = '',
    customerAddress = '',
    receivedBy,
    notes = '',
    dueNote = '',
    items = [],
    originalBaseUsd,
    originalTotals,
    discountPercent = 0,
    discountBs = 0,
    ratesUsed,
    initialPayments = [], // normalized payment entries from payments.js
    initialPaidBs = 0,
  }
) => {
  const safeDebtId = debtId || generateDebtId();
  const safeSaleId = saleId || `sell_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const validItems = (items || []).filter((it) => it?.productDocId && Number(it.quantity) > 0);
  if (validItems.length === 0) {
    throw new Error('La venta a deuda debe incluir al menos un producto.');
  }

  const bcv = safeNumber(ratesUsed?.bcv);
  const par = safeNumber(ratesUsed?.paralelo);
  const baseUsdExact = to4(originalBaseUsd);
  const hasInitialPayment = Number(initialPaidBs) > 0 && Array.isArray(initialPayments) && initialPayments.length > 0;

  const credit = hasInitialPayment
    ? computeBaseUsdCreditFromPaymentBs(initialPaidBs, baseUsdExact, par)
    : { creditedBaseUsd: 0, nextRemainingBaseUsd: baseUsdExact, settlesDebt: false };

  const initialPayId = hasInitialPayment ? generateDebtPaymentId() : null;
  const initialPayHistoryId = hasInitialPayment ? `sell_dpay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` : null;

  const saleRef = doc(db, 'history', 'main', 'sells', safeSaleId);
  const debtRef = doc(db, 'debtors', safeDebtId);
  const inventoryDocRef = doc(db, 'inventories', inventoryId);

  await runTransaction(db, async (tx) => {
    const existingSale = await tx.get(saleRef);
    if (existingSale.exists()) return;

    const invSnap = await tx.get(inventoryDocRef);
    const invProducts = invSnap.exists() ? (invSnap.data()?.products || {}) : {};

    const qtyByProduct = Object.create(null);
    for (const item of validItems) {
      const pid = item.productDocId;
      qtyByProduct[pid] = (qtyByProduct[pid] || 0) + Number(item.quantity);
    }

    const invUpdates = { updatedAt: serverTimestamp() };
    for (const [pid, totalQty] of Object.entries(qtyByProduct)) {
      invUpdates[`products.${pid}.quantity`] = increment(-totalQty);
    }

    const itemsWithAudit = validItems.map((item) => {
      const before = Number(invProducts?.[item.productDocId]?.quantity) || 0;
      const qty = Number(item.quantity) || 0;
      return {
        ...item,
        stockBefore: before,
        stockAfter: before - qty,
      };
    });

    if (invSnap.exists()) {
      tx.update(inventoryDocRef, invUpdates);
    } else {
      const initProducts = {};
      for (const [pid, totalQty] of Object.entries(qtyByProduct)) {
        initProducts[pid] = { quantity: -totalQty };
      }
      tx.set(inventoryDocRef, { products: initProducts, updatedAt: serverTimestamp() }, { merge: true });
    }

    const nowISO = new Date().toISOString();
    const initialStatus = credit.settlesDebt ? 'paid' : 'open';

    // 1. Debt document
    tx.set(debtRef, {
      id: safeDebtId,
      saleId: safeSaleId,
      isManualDebt: false,
      status: initialStatus,
      createdAt: serverTimestamp(),
      createdAtISO: nowISO,
      updatedAt: serverTimestamp(),
      paidAt: credit.settlesDebt ? serverTimestamp() : null,
      userId: userId || null,
      receivedBy: String(receivedBy || '').trim(),
      customerName: String(customerName || '').trim(),
      customerNameLower: String(customerName || '').trim().toLowerCase(),
      customerPhone: String(customerPhone || '').trim(),
      customerAddress: String(customerAddress || '').trim(),
      notes: String(notes || '').trim(),
      dueNote: String(dueNote || '').trim(),
      inventoryId,
      inventoryName: inventoryName || '',
      items: itemsWithAudit,
      originalUsd: baseUsdExact,
      remainingUsd: credit.nextRemainingBaseUsd,
      originalBsAtSale: Math.round(safeNumber(originalTotals?.bs)),
      originalUsdBcvAtSale: to2(originalTotals?.usdAdjusted),
      discountPercent: Number(discountPercent) || 0,
      discountBs: Math.round(safeNumber(discountBs)),
      ratesUsedOriginal: { bcv: to2(bcv), paralelo: to2(par) },
      paymentsCount: hasInitialPayment ? 1 : 0,
      paidBsHistoryTotal: hasInitialPayment ? Math.round(initialPaidBs) : 0,
    });

    // 2. History sale document (totals = 0 so it doesn't add uncollected money to daily cash totals)
    tx.set(saleRef, {
      id: safeSaleId,
      recordType: 'debt_sale',
      debtId: safeDebtId,
      soldAt: serverTimestamp(),
      soldAtISO: nowISO,
      userId: userId || null,
      inventoryId,
      inventoryName: inventoryName || '',
      customer: {
        name: String(customerName || '').trim(),
        phone: String(customerPhone || '').trim(),
        id: '',
        address: String(customerAddress || '').trim(),
      },
      receivedBy: String(receivedBy || '').trim(),
      notes: [dueNote, notes].filter(Boolean).join(' · '),
      paymentMethod: 'debt',
      paymentRef: '',
      discountPercent: Number(discountPercent) || 0,
      discountBs: Math.round(safeNumber(discountBs)),
      items: itemsWithAudit,
      totals: {
        bs: 0,
        usdAdjusted: 0,
        usdInt: 0,
        bsDecimals: 0,
      },
      debtOriginalTotals: {
        bs: Math.round(safeNumber(originalTotals?.bs)),
        usdAdjusted: to2(originalTotals?.usdAdjusted),
        baseUsd: baseUsdExact,
      },
      ratesUsed: { bcv: to2(bcv), paralelo: to2(par) },
      summary: {
        itemCount: itemsWithAudit.reduce((n, i) => n + i.quantity, 0),
        productLines: itemsWithAudit.length,
      },
    });

    // 3. Optional initial payment (subcollection + History cash entry)
    if (hasInitialPayment) {
      const payRef = doc(db, 'debtors', safeDebtId, 'payments', initialPayId);
      const payHistoryRef = doc(db, 'history', 'main', 'sells', initialPayHistoryId);
      const paidBsRounded = Math.round(initialPaidBs);
      const split = splitBsIntoUsdAndBs(paidBsRounded, bcv);
      const combinedRef = initialPayments.map((p) => p.ref).filter(Boolean).join(' / ');

      tx.set(payRef, {
        id: initialPayId,
        debtId: safeDebtId,
        historySaleId: initialPayHistoryId,
        paidAt: serverTimestamp(),
        paidAtISO: nowISO,
        userId: userId || null,
        receivedBy: String(receivedBy || '').trim(),
        amountBs: paidBsRounded,
        amountUsd: credit.creditedBaseUsd,
        amountUsdBcv: split.usdExact,
        payments: initialPayments,
        paymentRef: combinedRef,
        notes: 'Abono inicial en caja',
        ratesUsed: { bcv: to2(bcv), paralelo: to2(par) },
        isInitialPayment: true,
        refunded: false,
      });

      tx.set(payHistoryRef, {
        id: initialPayHistoryId,
        recordType: 'debt_payment',
        debtId: safeDebtId,
        paymentId: initialPayId,
        soldAt: serverTimestamp(),
        soldAtISO: nowISO,
        userId: userId || null,
        inventoryId,
        inventoryName: inventoryName || '',
        customer: {
          name: String(customerName || '').trim(),
          phone: String(customerPhone || '').trim(),
          id: '',
          address: '',
        },
        receivedBy: String(receivedBy || '').trim(),
        notes: 'Abono inicial de deuda',
        paymentMethod: 'debt_payment',
        payments: initialPayments,
        paymentRef: combinedRef,
        items: [],
        totals: {
          bs: paidBsRounded,
          usdAdjusted: split.usdExact,
          usdInt: split.usdInt,
          bsDecimals: split.bsRest,
        },
        ratesUsed: { bcv: to2(bcv), paralelo: to2(par) },
        summary: {
          itemCount: 0,
          productLines: 0,
        },
      });
    }
  });

  return { debtId: safeDebtId, saleId: safeSaleId };
};

/**
 * Creates a manual debt (migrated from paper notebook) WITHOUT deducting inventory.
 */
export const createManualDebtInFirestore = async (
  db,
  {
    userId,
    inventoryId = 'manual',
    inventoryName = 'Cuaderno',
    customerName,
    customerPhone = '',
    receivedBy,
    description = '',
    notes = '',
    dueNote = '',
    originalBaseUsd,
    ratesUsed,
  }
) => {
  const debtId = generateDebtId();
  const baseUsdExact = to4(originalBaseUsd);
  if (baseUsdExact <= 0) {
    throw new Error('El monto de la deuda debe ser mayor a 0.');
  }
  const bcv = safeNumber(ratesUsed?.bcv);
  const par = safeNumber(ratesUsed?.paralelo);
  const originalBs = par > 0 ? Math.round(baseUsdExact * par) : 0;
  const originalUsdBcv = bcv > 0 ? to2(originalBs / bcv) : to2(baseUsdExact);

  const debtRef = doc(db, 'debtors', debtId);
  await runTransaction(db, async (tx) => {
    tx.set(debtRef, {
      id: debtId,
      saleId: null,
      isManualDebt: true,
      status: 'open',
      createdAt: serverTimestamp(),
      createdAtISO: new Date().toISOString(),
      updatedAt: serverTimestamp(),
      paidAt: null,
      userId: userId || null,
      receivedBy: String(receivedBy || '').trim(),
      customerName: String(customerName || '').trim(),
      customerNameLower: String(customerName || '').trim().toLowerCase(),
      customerPhone: String(customerPhone || '').trim(),
      customerAddress: '',
      manualDescription: String(description || '').trim(),
      notes: String(notes || '').trim(),
      dueNote: String(dueNote || '').trim(),
      inventoryId,
      inventoryName,
      items: [],
      originalUsd: baseUsdExact,
      remainingUsd: baseUsdExact,
      originalBsAtSale: originalBs,
      originalUsdBcvAtSale: originalUsdBcv,
      discountPercent: 0,
      discountBs: 0,
      ratesUsedOriginal: { bcv: to2(bcv), paralelo: to2(par) },
      paymentsCount: 0,
      paidBsHistoryTotal: 0,
    });
  });

  return { debtId };
};

/**
 * Registers a payment (partial or full, single or multi-method) on an open debt atomically.
 * Adds the payment under debtors/{debtId}/payments AND adds a 'debt_payment' record to history/main/sells.
 */
export const addDebtPaymentInFirestore = async (
  db,
  {
    debtId,
    userId,
    receivedBy,
    payments, // normalized payment entries
    paidBs,
    notes = '',
    ratesUsed,
  }
) => {
  const bcv = safeNumber(ratesUsed?.bcv);
  const par = safeNumber(ratesUsed?.paralelo);
  const paidBsRounded = Math.max(0, Math.round(safeNumber(paidBs)));
  if (paidBsRounded <= 0 || !Array.isArray(payments) || payments.length === 0) {
    throw new Error('Ingresa al menos un pago mayor a 0.');
  }

  const paymentId = generateDebtPaymentId();
  const historySaleId = `sell_dpay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const debtRef = doc(db, 'debtors', debtId);
  const payRef = doc(db, 'debtors', debtId, 'payments', paymentId);
  const payHistoryRef = doc(db, 'history', 'main', 'sells', historySaleId);

  let settled = false;

  await runTransaction(db, async (tx) => {
    const debtSnap = await tx.get(debtRef);
    if (!debtSnap.exists()) throw new Error('La deuda ya no existe.');
    const debt = debtSnap.data();
    if (debt.status === 'cancelled') throw new Error('No se puede abonar a una deuda anulada.');
    if (debt.status === 'paid' || safeNumber(debt.remainingUsd) <= 0) {
      throw new Error('Esta deuda ya está saldada.');
    }

    const credit = computeBaseUsdCreditFromPaymentBs(paidBsRounded, debt.remainingUsd, par);
    settled = credit.settlesDebt;
    const nowISO = new Date().toISOString();
    const split = splitBsIntoUsdAndBs(paidBsRounded, bcv);
    const combinedRef = payments.map((p) => p.ref).filter(Boolean).join(' / ');

    tx.update(debtRef, {
      remainingUsd: credit.nextRemainingBaseUsd,
      status: credit.settlesDebt ? 'paid' : 'open',
      paidAt: credit.settlesDebt ? serverTimestamp() : null,
      paymentsCount: increment(1),
      paidBsHistoryTotal: increment(paidBsRounded),
      updatedAt: serverTimestamp(),
    });

    tx.set(payRef, {
      id: paymentId,
      debtId,
      historySaleId,
      paidAt: serverTimestamp(),
      paidAtISO: nowISO,
      userId: userId || null,
      receivedBy: String(receivedBy || '').trim(),
      amountBs: paidBsRounded,
      amountUsd: credit.creditedBaseUsd,
      amountUsdBcv: split.usdExact,
      payments,
      paymentRef: combinedRef,
      notes: String(notes || '').trim(),
      ratesUsed: { bcv: to2(bcv), paralelo: to2(par) },
      refunded: false,
    });

    tx.set(payHistoryRef, {
      id: historySaleId,
      recordType: 'debt_payment',
      debtId,
      paymentId,
      soldAt: serverTimestamp(),
      soldAtISO: nowISO,
      userId: userId || null,
      inventoryId: debt.inventoryId || 'manual',
      inventoryName: debt.inventoryName || 'Deudas',
      customer: {
        name: debt.customerName || '',
        phone: debt.customerPhone || '',
        id: '',
        address: debt.customerAddress || '',
      },
      receivedBy: String(receivedBy || '').trim(),
      notes: notes ? `Abono deuda · ${notes}` : 'Abono a deuda',
      paymentMethod: 'debt_payment',
      payments,
      paymentRef: combinedRef,
      items: [],
      totals: {
        bs: paidBsRounded,
        usdAdjusted: split.usdExact,
        usdInt: split.usdInt,
        bsDecimals: split.bsRest,
      },
      ratesUsed: { bcv: to2(bcv), paralelo: to2(par) },
      summary: {
        itemCount: 0,
        productLines: 0,
      },
    });
  });

  return { paymentId, historySaleId, settled };
};

/**
 * Undoes a single debt payment atomically:
 * - Marks payment doc as refunded
 * - Marks its linked history/main/sells doc as refunded
 * - Restores amountUsd back to debt.remainingUsd and re-opens the debt if it was marked paid
 */
export const undoDebtPaymentInFirestore = async (db, { debtId, paymentId }) => {
  const debtRef = doc(db, 'debtors', debtId);
  const payRef = doc(db, 'debtors', debtId, 'payments', paymentId);

  await runTransaction(db, async (tx) => {
    const [debtSnap, paySnap] = await Promise.all([tx.get(debtRef), tx.get(payRef)]);
    if (!debtSnap.exists() || !paySnap.exists()) {
      throw new Error('No se encontró la deuda o el pago.');
    }
    const debt = debtSnap.data();
    const pay = paySnap.data();
    if (pay.refunded === true) return;
    if (debt.status === 'cancelled') {
      throw new Error('La deuda ya fue anulada por completo.');
    }

    const histRef = pay.historySaleId ? doc(db, 'history', 'main', 'sells', pay.historySaleId) : null;
    const histSnap = histRef ? await tx.get(histRef) : null;

    const restoredRemaining = to4(
      Math.min(
        safeNumber(debt.originalUsd),
        safeNumber(debt.remainingUsd) + safeNumber(pay.amountUsd)
      )
    );

    tx.update(payRef, { refunded: true, refundedAt: serverTimestamp() });

    if (histSnap && histSnap.exists() && histSnap.data()?.refunded !== true) {
      tx.update(histRef, { refunded: true, refundedAt: serverTimestamp() });
    }

    tx.update(debtRef, {
      remainingUsd: restoredRemaining,
      status: 'open',
      paidAt: null,
      paymentsCount: Math.max(0, (Number(debt.paymentsCount) || 1) - 1),
      paidBsHistoryTotal: Math.max(0, (Number(debt.paidBsHistoryTotal) || 0) - (Number(pay.amountBs) || 0)),
      updatedAt: serverTimestamp(),
    });
  });
};

/**
 * Cancels an entire debt atomically:
 * - Restores product stock to inventoryId (unless isManualDebt === true)
 * - Marks debt as cancelled
 * - Marks original history/main/sells/{saleId} as refunded
 * - Marks all active payments & their history/main/sells records as refunded
 */
export const cancelFullDebtInFirestore = async (db, { debtId }) => {
  const debtRef = doc(db, 'debtors', debtId);
  // Pre-list payments subcollection so we can read & update all inside the transaction
  const paymentsSnap = await getDocs(collection(db, 'debtors', debtId, 'payments'));
  const paymentIds = paymentsSnap.docs.map((d) => d.id);

  await runTransaction(db, async (tx) => {
    const debtSnap = await tx.get(debtRef);
    if (!debtSnap.exists()) throw new Error('La deuda ya no existe.');
    const debt = debtSnap.data();
    if (debt.status === 'cancelled') return;

    // All reads must happen before any writes in Firestore transactions
    const saleRef = debt.saleId ? doc(db, 'history', 'main', 'sells', debt.saleId) : null;
    const saleSnap = saleRef ? await tx.get(saleRef) : null;

    const payRefs = paymentIds.map((pid) => doc(db, 'debtors', debtId, 'payments', pid));
    const paySnaps = await Promise.all(payRefs.map((r) => tx.get(r)));

    const histPayRefs = [];
    for (const ps of paySnaps) {
      if (ps.exists() && ps.data()?.refunded !== true && ps.data()?.historySaleId) {
        histPayRefs.push(doc(db, 'history', 'main', 'sells', ps.data().historySaleId));
      }
    }
    const histPaySnaps = await Promise.all(histPayRefs.map((r) => tx.get(r)));

    // 1. Return stock to inventory if this debt came from a real sale
    if (!debt.isManualDebt && debt.inventoryId && Array.isArray(debt.items) && debt.items.length > 0) {
      const invRef = doc(db, 'inventories', debt.inventoryId);
      const invUpdates = { updatedAt: serverTimestamp() };
      const qtyByProduct = Object.create(null);
      for (const it of debt.items) {
        if (!it?.productDocId) continue;
        const q = Number(it.quantity) || 0;
        if (q <= 0) continue;
        qtyByProduct[it.productDocId] = (qtyByProduct[it.productDocId] || 0) + q;
      }
      for (const [pid, qty] of Object.entries(qtyByProduct)) {
        invUpdates[`products.${pid}.quantity`] = increment(qty);
      }
      if (Object.keys(qtyByProduct).length > 0) {
        tx.update(invRef, invUpdates);
      }
    }

    // 2. Mark debt cancelled
    tx.update(debtRef, {
      status: 'cancelled',
      remainingUsd: 0,
      cancelledAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    // 3. Mark original sale refunded
    if (saleSnap && saleSnap.exists() && saleSnap.data()?.refunded !== true) {
      tx.update(saleRef, { refunded: true, refundedAt: serverTimestamp() });
    }

    // 4. Mark all active sub-payments refunded
    for (let i = 0; i < paySnaps.length; i++) {
      const ps = paySnaps[i];
      if (ps.exists() && ps.data()?.refunded !== true) {
        tx.update(payRefs[i], { refunded: true, refundedAt: serverTimestamp() });
      }
    }

    // 5. Mark all linked payment history entries refunded
    for (let i = 0; i < histPaySnaps.length; i++) {
      const hs = histPaySnaps[i];
      if (hs.exists() && hs.data()?.refunded !== true) {
        tx.update(histPayRefs[i], { refunded: true, refundedAt: serverTimestamp() });
      }
    }
  });
};
