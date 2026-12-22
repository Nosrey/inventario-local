import { doc, runTransaction, serverTimestamp, setDoc } from 'firebase/firestore';

/**
 * Pure helper: computes a structured diff between a previous product document
 * and the new payload, plus any inventory stock changes.
 */
export function buildProductEditChanges({ prevProduct = null, nextPayload = {}, stockDiffs = [] } = {}) {
  const changes = {};
  const prev = prevProduct || {};

  const prevName = String(prev.name || '').trim();
  const nextName = String(nextPayload.name || '').trim();
  if (prevName !== nextName) {
    changes.name = { before: prevName, after: nextName };
  }

  const prevPrice = Number(prev.price ?? 0);
  const nextPrice = Number(nextPayload.price ?? 0);
  if (Number.isFinite(nextPrice) && prevPrice !== nextPrice) {
    changes.price = { before: prevPrice, after: nextPrice };
  }

  const prevCost = Number(prev.cost ?? 0);
  const nextCost = Number(nextPayload.cost ?? 0);
  if (Number.isFinite(nextCost) && prevCost !== nextCost) {
    changes.cost = { before: prevCost, after: nextCost };
  }

  const prevMin = Number(prev.minQuantity ?? 0);
  const nextMin = Number(nextPayload.minQuantity ?? 0);
  if (Number.isFinite(nextMin) && prevMin !== nextMin) {
    changes.minQuantity = { before: prevMin, after: nextMin };
  }

  const prevBrand = prev.brandId || null;
  const nextBrand = nextPayload.brandId || null;
  if (prevBrand !== nextBrand) {
    changes.brandId = { before: prevBrand, after: nextBrand };
  }

  const validStockDiffs = (Array.isArray(stockDiffs) ? stockDiffs : [])
    .filter((s) => s && s.inventoryId && Number(s.before) !== Number(s.after))
    .map((s) => ({
      inventoryId: s.inventoryId,
      inventoryName: s.inventoryName || s.inventoryId,
      before: Math.max(0, Math.trunc(Number(s.before) || 0)),
      after: Math.max(0, Math.trunc(Number(s.after) || 0)),
    }));

  if (validStockDiffs.length > 0) {
    changes.stock = validStockDiffs;
  }

  return changes;
}

/**
 * Pure helper: formats products marked as "Por traer" into a clean WhatsApp-ready list.
 */
export function formatRestockClipboardList(items = []) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '';
  const today = new Date().toLocaleDateString('es-VE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const header = `Lista por traer (${list.length}) - ${today}`;
  const lines = list.map((item, idx) => {
    const idTag = item.id != null ? `[#${item.id}] ` : '';
    const stockTag = `Stock: ${Number(item.stock) || 0}`;
    const noteTag = item.restockNote ? ` — ${String(item.restockNote).trim()}` : '';
    return `${idx + 1}. ${idTag}${item.name || 'Producto'} (${stockTag})${noteTag}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

export const STOCK_ADJUST_SENTINEL = '__stock_adjust__';
export const DEFAULT_HIDE_OUT_OF_STOCK_DAYS = 45;

export const INVENTORY_ROLES = {
  POS: 'pos',
  WAREHOUSE: 'warehouse',
};

/**
 * Pure helper: normalizes an inventory's role ('pos' | 'warehouse').
 * Existing inventories without an explicit `role` default to 'pos' so
 * nothing breaks until the admin configures them in Settings.
 */
export function getInventoryRole(inv) {
  return inv?.role === INVENTORY_ROLES.WAREHOUSE ? INVENTORY_ROLES.WAREHOUSE : INVENTORY_ROLES.POS;
}

export function isWarehouseInventory(inv) {
  return getInventoryRole(inv) === INVENTORY_ROLES.WAREHOUSE;
}

export function isPosInventory(inv) {
  return getInventoryRole(inv) === INVENTORY_ROLES.POS;
}

export function getInventoryRoleLabel(inv) {
  return isWarehouseInventory(inv) ? 'Almacén' : 'Punto de venta';
}

export function getDefaultPosInventory(inventories = []) {
  const real = (Array.isArray(inventories) ? inventories : []).filter((i) => i && i.id && i.id !== 'total');
  return real.find((i) => isPosInventory(i)) || real[0] || null;
}

export function getDefaultWarehouseInventory(inventories = [], excludeId = null) {
  const real = (Array.isArray(inventories) ? inventories : []).filter(
    (i) => i && i.id && i.id !== 'total' && i.id !== excludeId
  );
  return real.find((i) => isWarehouseInventory(i)) || real[0] || null;
}

/**
 * Pure helper: deterministic fingerprint for a transfer draft so idempotency keys
 * in localStorage never collide with a subsequent different transfer.
 */
export function buildTransferFingerprint({ fromInventoryId = '', toInventoryId = '', sums = {} } = {}) {
  const pairs = Object.entries(sums || {})
    .filter(([k, q]) => k && Number(q) > 0)
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
    .map(([k, q]) => `${k}:${Math.trunc(Number(q))}`);
  return `${fromInventoryId}->${toInventoryId}|${pairs.join(',')}`;
}

function toEpochMsSafe(ts) {
  if (!ts) return 0;
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.toDate === 'function') {
    const ms = ts.toDate().getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  if (ts instanceof Date) {
    const ms = ts.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  const parsed = Date.parse(String(ts));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Pure helper (mirrored identically in public `catalogo`):
 * Returns true if a product with total stock <= 0 has been out of stock for
 * at least `hideAfterDays` days (using `outOfStockSince`, falling back to
 * `updatedAt` or `createdAt` for pre-existing zero-stock products).
 */
export function isProductHiddenByOutOfStockAge(
  product,
  totalStock,
  hideAfterDays = DEFAULT_HIDE_OUT_OF_STOCK_DAYS,
  nowMs = Date.now()
) {
  const days = Number(hideAfterDays);
  if (!Number.isFinite(days) || days <= 0) return false;
  if ((Number(totalStock) || 0) > 0) return false;
  if (!product) return false;
  const refMs =
    toEpochMsSafe(product.outOfStockSince) ||
    toEpochMsSafe(product.updatedAt) ||
    toEpochMsSafe(product.createdAt);
  if (!refMs || refMs <= 0) return false;
  return nowMs - refMs >= days * 24 * 60 * 60 * 1000;
}

/**
 * Atomically updates a product's stock in a single inventory and records BOTH:
 * 1) A structured audit entry in `history/main/inventoryEdits`
 * 2) A revertible stock-adjustment entry in `history/main/transfers` (with reason & before/after)
 */
export async function quickAdjustProductStock({
  db,
  user,
  productDocId,
  productNumericId = null,
  productName,
  inventoryId,
  inventoryName,
  nextQuantity,
  otherInventoriesStock = 0,
  reason = '',
}) {
  if (!db) throw new Error('Base de datos no disponible.');
  if (!productDocId) throw new Error('Producto inválido.');
  if (!inventoryId || inventoryId === 'total') {
    throw new Error('Selecciona un inventario específico para ajustar el stock.');
  }
  const cleanQty = Math.max(0, Math.trunc(Number(nextQuantity)));
  if (!Number.isFinite(cleanQty)) {
    throw new Error('Cantidad inválida.');
  }

  const cleanReason = String(reason || '').trim();
  const cleanName = String(productName || '').trim() || String(productDocId);
  const invLabel = inventoryName || inventoryId;
  const opId = `inv_qadj_${productDocId}_${inventoryId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const invRef = doc(db, 'inventories', inventoryId);
  const prodRef = doc(db, 'products', productDocId);
  const histRef = doc(db, 'history', 'main', 'inventoryEdits', opId);
  const transferRef = doc(db, 'history', 'main', 'transfers', opId);

  let result = { before: 0, after: cleanQty, changed: false };

  await runTransaction(db, async (tx) => {
    const [invSnap, histSnap, prodSnap] = await Promise.all([
      tx.get(invRef),
      tx.get(histRef),
      tx.get(prodRef),
    ]);
    if (histSnap.exists()) return;

    const currentQty = invSnap.exists()
      ? Math.max(0, Math.trunc(Number(invSnap.data()?.products?.[productDocId]?.quantity) || 0))
      : 0;

    if (currentQty === cleanQty) {
      result = { before: currentQty, after: cleanQty, changed: false };
      return;
    }

    const delta = cleanQty - currentQty;
    const absDelta = Math.abs(delta);

    if (invSnap.exists()) {
      tx.update(invRef, {
        [`products.${productDocId}.quantity`]: cleanQty,
        updatedAt: serverTimestamp(),
      });
    } else {
      tx.set(invRef, {
        products: { [productDocId]: { quantity: cleanQty } },
        updatedAt: serverTimestamp(),
      });
    }

    // Keep outOfStockSince accurate for public catalog auto-hide rule
    if (prodSnap.exists()) {
      const nextTotalStock = cleanQty + Math.max(0, Number(otherInventoriesStock) || 0);
      const existingOutSince = prodSnap.data()?.outOfStockSince || null;
      if (nextTotalStock <= 0 && !existingOutSince) {
        tx.update(prodRef, { outOfStockSince: serverTimestamp() });
      } else if (nextTotalStock > 0 && existingOutSince) {
        tx.update(prodRef, { outOfStockSince: null });
      }
    }

    // 1) Audit log in inventoryEdits
    tx.set(histRef, {
      id: opId,
      type: 'quick_stock_adjust',
      productId: productDocId,
      productName: cleanName,
      reason: cleanReason,
      changes: {
        stock: [
          {
            inventoryId,
            inventoryName: invLabel,
            before: currentQty,
            after: cleanQty,
          },
        ],
      },
      userId: user?.uid || null,
      createdAt: serverTimestamp(),
    });

    // 2) Revertible entry in history/main/transfers
    // Satisfies Firestore rule: fromInventoryId != toInventoryId, non-empty strings, items.size() > 0, totals map
    const isIncrease = delta > 0;
    tx.set(transferRef, {
      id: opId,
      isStockAdjustment: true,
      adjustmentType: isIncrease ? 'increase' : 'decrease',
      targetInventoryId: inventoryId,
      targetInventoryName: invLabel,
      beforeQty: currentQty,
      afterQty: cleanQty,
      delta,
      reason: cleanReason,
      transferredAt: serverTimestamp(),
      transferredAtISO: new Date().toISOString(),
      userId: user?.uid || null,
      fromInventoryId: isIncrease ? STOCK_ADJUST_SENTINEL : inventoryId,
      fromInventoryName: isIncrease ? 'Ajuste de stock' : invLabel,
      toInventoryId: isIncrease ? inventoryId : STOCK_ADJUST_SENTINEL,
      toInventoryName: isIncrease ? invLabel : 'Ajuste de stock',
      items: [
        {
          productDocId,
          productId: productNumericId ?? null,
          name: cleanName,
          quantity: absDelta,
          originBefore: isIncrease ? null : currentQty,
          originAfter: isIncrease ? null : cleanQty,
          destBefore: isIncrease ? currentQty : null,
          destAfter: isIncrease ? cleanQty : null,
        },
      ],
      totals: { bs: 0, usdAdjusted: 0, usdInt: 0, bsDecimals: 0 },
      summary: { itemCount: absDelta, productLines: 1, totalUnits: absDelta },
    });

    result = { before: currentQty, after: cleanQty, changed: true };
  });

  return result;
}

/**
 * Atomically restocks a target inventory (e.g. Local / POS) by deducting from a source
 * inventory (e.g. Depósito / Almacén), clearing "Por traer" and outOfStockSince, and
 * recording a real revertible transfer in `history/main/transfers` plus an audit log
 * in `history/main/inventoryEdits`.
 */
export async function quickRestockFromInventory({
  db,
  user,
  productDocId,
  productNumericId = null,
  productName,
  sourceInventoryId,
  sourceInventoryName,
  targetInventoryId,
  targetInventoryName,
  quantityToAdd,
  reason = 'Reposición rápida',
}) {
  if (!db) throw new Error('Base de datos no disponible.');
  if (!productDocId) throw new Error('Producto inválido.');
  if (!sourceInventoryId || !targetInventoryId || sourceInventoryId === targetInventoryId) {
    throw new Error('Selecciona inventarios de origen y destino distintos.');
  }
  const addQty = Math.trunc(Number(quantityToAdd));
  if (!Number.isFinite(addQty) || addQty <= 0) {
    throw new Error('La cantidad a reponer debe ser mayor a 0.');
  }

  const cleanReason = String(reason || 'Reposición rápida').trim() || 'Reposición rápida';
  const cleanName = String(productName || '').trim() || String(productDocId);
  const srcLabel = sourceInventoryName || sourceInventoryId;
  const dstLabel = targetInventoryName || targetInventoryId;
  const opId = `tr_qrestock_${productDocId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const srcRef = doc(db, 'inventories', sourceInventoryId);
  const dstRef = doc(db, 'inventories', targetInventoryId);
  const prodRef = doc(db, 'products', productDocId);
  const transferRef = doc(db, 'history', 'main', 'transfers', opId);
  const histRef = doc(db, 'history', 'main', 'inventoryEdits', opId);

  let result = {
    changed: false,
    before: 0,
    after: 0,
    sourceBefore: 0,
    sourceAfter: 0,
    deductedFromSource: 0,
    addedToTarget: addQty,
  };

  await runTransaction(db, async (tx) => {
    const [srcSnap, dstSnap, prodSnap, trSnap] = await Promise.all([
      tx.get(srcRef),
      tx.get(dstRef),
      tx.get(prodRef),
      tx.get(transferRef),
    ]);
    if (trSnap.exists()) return;

    const sourceBefore = srcSnap.exists()
      ? Math.max(0, Math.trunc(Number(srcSnap.data()?.products?.[productDocId]?.quantity) || 0))
      : 0;
    const targetBefore = dstSnap.exists()
      ? Math.max(0, Math.trunc(Number(dstSnap.data()?.products?.[productDocId]?.quantity) || 0))
      : 0;

    const deducted = Math.min(sourceBefore, addQty);
    const sourceAfter = Math.max(0, sourceBefore - deducted);
    const targetAfter = targetBefore + addQty;

    if (srcSnap.exists()) {
      tx.update(srcRef, {
        [`products.${productDocId}.quantity`]: sourceAfter,
        updatedAt: serverTimestamp(),
      });
    } else {
      tx.set(srcRef, {
        products: { [productDocId]: { quantity: sourceAfter } },
        updatedAt: serverTimestamp(),
      });
    }

    if (dstSnap.exists()) {
      tx.update(dstRef, {
        [`products.${productDocId}.quantity`]: targetAfter,
        updatedAt: serverTimestamp(),
      });
    } else {
      tx.set(dstRef, {
        products: { [productDocId]: { quantity: targetAfter } },
        updatedAt: serverTimestamp(),
      });
    }

    if (prodSnap.exists()) {
      const pData = prodSnap.data() || {};
      const prodUpdates = {};
      if (pData.outOfStockSince) prodUpdates.outOfStockSince = null;
      if (pData.needsRestock === true) {
        prodUpdates.needsRestock = false;
        prodUpdates.restockNote = '';
        prodUpdates.restockMarkedAt = null;
      }
      if (Object.keys(prodUpdates).length > 0) {
        tx.update(prodRef, { ...prodUpdates, updatedAt: serverTimestamp() });
      }
    }

    // Real revertible transfer record in history/main/transfers
    tx.set(transferRef, {
      id: opId,
      isQuickRestock: true,
      reason: cleanReason,
      transferredAt: serverTimestamp(),
      transferredAtISO: new Date().toISOString(),
      userId: user?.uid || null,
      fromInventoryId: sourceInventoryId,
      fromInventoryName: srcLabel,
      toInventoryId: targetInventoryId,
      toInventoryName: dstLabel,
      items: [
        {
          productDocId,
          productId: productNumericId ?? null,
          name: cleanName,
          quantity: addQty,
          deductedFromOrigin: deducted,
          originBefore: sourceBefore,
          originAfter: sourceAfter,
          destBefore: targetBefore,
          destAfter: targetAfter,
        },
      ],
      totals: { bs: 0, usdAdjusted: 0, usdInt: 0, bsDecimals: 0 },
      summary: { itemCount: addQty, productLines: 1, totalUnits: addQty },
    });

    // Matching audit log in history/main/inventoryEdits
    tx.set(histRef, {
      id: opId,
      type: 'quick_restock',
      productId: productDocId,
      productName: cleanName,
      reason: `${cleanReason} (${srcLabel} → ${dstLabel})`,
      changes: {
        stock: [
          {
            inventoryId: sourceInventoryId,
            inventoryName: srcLabel,
            before: sourceBefore,
            after: sourceAfter,
          },
          {
            inventoryId: targetInventoryId,
            inventoryName: dstLabel,
            before: targetBefore,
            after: targetAfter,
          },
        ],
      },
      userId: user?.uid || null,
      createdAt: serverTimestamp(),
    });

    result = {
      changed: true,
      isQuickRestock: true,
      before: targetBefore,
      after: targetAfter,
      sourceBefore,
      sourceAfter,
      sourceInventoryId,
      sourceInventoryName: srcLabel,
      deductedFromSource: deducted,
      addedToTarget: addQty,
    };
  });

  return result;
}

/**
 * Toggles the "Por traer" (needsRestock) flag on a product.
 * Allowed for any active staff member (level 1+).
 */
export async function toggleProductNeedsRestock({
  db,
  user,
  productDocId,
  nextValue,
  note = '',
}) {
  if (!db) throw new Error('Base de datos no disponible.');
  if (!productDocId) throw new Error('Producto inválido.');
  const flag = !!nextValue;
  const prodRef = doc(db, 'products', productDocId);
  await setDoc(
    prodRef,
    {
      needsRestock: flag,
      restockNote: flag ? String(note || '').trim() : '',
      restockMarkedAt: flag ? serverTimestamp() : null,
      restockMarkedBy: flag ? (user?.uid || null) : null,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
  return flag;
}
