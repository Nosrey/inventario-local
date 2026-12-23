import { doc, serverTimestamp, writeBatch } from 'firebase/firestore';

const MAX_BATCH_OPS = 400;

export const VARIANT_COLOR_PALETTE = [
  '#e11d48', // crimson rose
  '#ec4899', // pink
  '#a855f7', // purple
  '#6366f1', // indigo
  '#0ea5e9', // sky
  '#14b8a6', // teal
  '#10b981', // emerald
  '#84cc16', // lime
  '#eab308', // gold
  '#f97316', // orange
  '#ef4444', // red
  '#be123c', // burgundy
  '#db2777', // magenta
  '#9333ea', // violet
  '#3b82f6', // blue
  '#06b6d4', // cyan
  '#059669', // forest
  '#d97706', // amber
  '#b45309', // copper
  '#78350f', // cocoa
];

/**
 * Picks the next color from VARIANT_COLOR_PALETTE that isn't already in `usedColors`.
 * Cycles deterministically if all 20 palette colors are already used.
 */
export function pickNextDistinctColor(usedColors = []) {
  const used = new Set(
    (Array.isArray(usedColors) ? usedColors : [])
      .map((c) => String(c || '').trim().toLowerCase())
      .filter(Boolean)
  );
  for (const hex of VARIANT_COLOR_PALETTE) {
    if (!used.has(hex.toLowerCase())) return hex;
  }
  return VARIANT_COLOR_PALETTE[used.size % VARIANT_COLOR_PALETTE.length];
}

function stripDiacritics(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Precise, non-fuzzy token matcher for mass-grouping in Inventory.
 * - Splits query into words (e.g. "esmalte t" -> ["esmalte", "t"]).
 * - Single-character tokens (like "t") must match as a standalone word (so "esmalte t"
 *   matches "ESMALTE T 001", "ESMALTE T-022", "ESMALTE T 001 A", and NEVER "TOP COAT").
 * - Multi-character tokens match start-of-word boundaries (accent-insensitive).
 * - Numeric tokens also match product ID.
 */
export function matchesExactInventoryQuery(product, rawQuery) {
  const q = stripDiacritics(rawQuery).trim();
  if (!q) return true;
  if (!product) return false;

  const idStr = String(product.id ?? '').toLowerCase();
  if (idStr && idStr === q) return true;

  const haystack = stripDiacritics(
    `${product.name || ''} ${product.variantLabel || ''} ${product.groupName || ''} ${idStr}`
  );
  // Extract alphanumeric word tokens from haystack
  const haystackWords = haystack.split(/[^a-z0-9]+/).filter(Boolean);
  const queryTokens = q.split(/\s+/).filter(Boolean);

  for (const rawTok of queryTokens) {
    const tok = rawTok.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
    if (!tok) continue;
    if (tok.length === 1) {
      // Single-char token: require exact standalone word match (e.g. "t" matches "T 001", NOT "TOP")
      if (!haystackWords.includes(tok)) return false;
    } else {
      // Multi-char token: match start of any word (e.g. "esmalte" matches "ESMALTES", "001" matches "001")
      if (!haystackWords.some((w) => w.startsWith(tok))) return false;
    }
  }
  return true;
}

/**
 * Natural alphanumeric comparator so variant labels like "T 2" sort before "T 10".
 */
export function compareVariantLabels(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'es', {
    numeric: true,
    sensitivity: 'base',
  });
}

/**
 * Normalizes any product name, group name, or variant label to canonical UPPERCASE
 * (Spanish locale so ñ -> Ñ and accented vowels stay proper uppercase).
 */
export function normalizeProductName(str) {
  return String(str || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleUpperCase('es-VE');
}

/**
 * Builds the canonical full product name from `groupName` + `variantLabel` in UPPERCASE.
 * Example: ("Esmalte Tiffany", "Rojo M44") -> "ESMALTE TIFFANY ROJO M44".
 * Avoids duplicating the prefix if `variantLabel` already starts with `groupName`.
 */
export function buildVariantFullName(groupName, variantLabel) {
  const grp = normalizeProductName(groupName);
  const lbl = normalizeProductName(variantLabel);
  if (!grp) return lbl;
  if (!lbl) return grp;
  if (lbl === grp) return grp;
  if (lbl.startsWith(`${grp} `)) return lbl;
  return `${grp} ${lbl}`;
}

/**
 * Detects the longest common word-level prefix across a list of selected products
 * to auto-suggest a Group Name and clean per-product Variant Labels.
 */
export function detectCommonPrefixAndLabels(selectedProducts = []) {
  const list = (Array.isArray(selectedProducts) ? selectedProducts : []).filter(Boolean);
  if (list.length === 0) {
    return { suggestedGroupName: '', suggestedVariants: [] };
  }

  const tokenize = (str) =>
    String(str || '')
      .trim()
      .replace(/\s+/g, ' ')
      .split(' ')
      .filter(Boolean);

  const tokenLists = list.map((p) => tokenize(p.name || ''));
  let commonLen = 0;

  if (list.length >= 2) {
    const minLen = Math.min(...tokenLists.map((t) => t.length));
    for (let i = 0; i < minLen; i += 1) {
      const candidate = tokenLists[0][i].toLowerCase();
      const allMatch = tokenLists.every((tokens) => tokens[i].toLowerCase() === candidate);
      if (allMatch) {
        commonLen = i + 1;
      } else {
        break;
      }
    }
    if (commonLen > 0 && tokenLists.some((t) => t.length === commonLen) && commonLen > 1) {
      commonLen -= 1;
    }
  }

  const cleanTrailingSeparators = (s) =>
    String(s || '')
      .replace(/[\s\-–—/:·,]+$/g, '')
      .trim();

  const cleanLeadingSeparators = (s) =>
    String(s || '')
      .replace(/^[\s\-–—/:·,]+/g, '')
      .trim();

  const rawPrefix = commonLen > 0 ? tokenLists[0].slice(0, commonLen).join(' ') : '';
  const suggestedGroupName = normalizeProductName(cleanTrailingSeparators(rawPrefix));

  const usedColors = list
    .map((p) => String(p.variantColorHex || '').trim())
    .filter(Boolean);

  const suggestedVariants = list.map((p, idx) => {
    const existingLabel = normalizeProductName(p.variantLabel || '');
    const tokens = tokenLists[idx];
    const remainder =
      commonLen > 0 ? cleanLeadingSeparators(tokens.slice(commonLen).join(' ')) : String(p.name || '').trim();
    let colorHex = String(p.variantColorHex || '').trim();
    if (!colorHex) {
      colorHex = pickNextDistinctColor(usedColors);
      usedColors.push(colorHex);
    }
    return {
      docId: p.docId || String(p.id),
      id: p.id,
      name: normalizeProductName(p.name || ''),
      price: Number(p.price) || 0,
      cost: Number(p.cost) || 0,
      priceException: Boolean(p.priceException),
      variantLabel: existingLabel || normalizeProductName(remainder || p.name || `OPCIÓN ${idx + 1}`),
      variantColorHex: colorHex,
    };
  });

  suggestedVariants.sort((a, b) => compareVariantLabels(a.variantLabel, b.variantLabel));

  return {
    suggestedGroupName,
    suggestedVariants,
  };
}

/**
 * Derives all active product variant groups directly from the loaded `products` array.
 * Zero extra Firestore collections or reads required.
 */
export function deriveProductGroups(products = [], inventories = []) {
  const map = new Map();

  for (const p of products || []) {
    if (!p || !p.groupId) continue;
    const gid = String(p.groupId).trim();
    if (!gid) continue;
    const docId = p.docId || String(p.id);
    const stock = (inventories || []).reduce(
      (acc, inv) => acc + Math.max(0, Number(inv?.products?.[docId]?.quantity) || 0),
      0
    );

    let entry = map.get(gid);
    if (!entry) {
      entry = {
        groupId: gid,
        groupName: normalizeProductName(p.groupName || '') || 'GRUPO SIN NOMBRE',
        groupDisplayMode: p.groupDisplayMode === 'separate' ? 'separate' : 'grouped',
        groupSyncPrice: p.groupSyncPrice !== false,
        brandId: p.brandId || null,
        members: [],
        totalStock: 0,
        availableCount: 0,
        exceptionsCount: 0,
        minPrice: Infinity,
        maxPrice: 0,
      };
      map.set(gid, entry);
    }

    const price = Number(p.price) || 0;
    entry.members.push({ ...p, docId, _totalStock: stock });
    entry.totalStock += stock;
    if (stock > 0) entry.availableCount += 1;
    if (p.priceException) entry.exceptionsCount += 1;
    if (p.groupSyncPrice !== false) entry.groupSyncPrice = true;
    if (price < entry.minPrice) entry.minPrice = price;
    if (price > entry.maxPrice) entry.maxPrice = price;
  }

  const groups = Array.from(map.values()).map((g) => {
    g.members.sort((a, b) =>
      compareVariantLabels(a.variantLabel || a.name, b.variantLabel || b.name)
    );
    return {
      ...g,
      memberCount: g.members.length,
      minPrice: g.minPrice === Infinity ? 0 : g.minPrice,
    };
  });

  groups.sort((a, b) => a.groupName.localeCompare(b.groupName, 'es', { sensitivity: 'base' }));
  return groups;
}

export function generateGroupId() {
  return `grp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

async function commitOperationsInChunks(db, operations) {
  for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
    const slice = operations.slice(i, i + MAX_BATCH_OPS);
    const batch = writeBatch(db);
    for (const op of slice) {
      if (op.type === 'set') {
        batch.set(op.ref, op.data, op.options || {});
      } else {
        batch.update(op.ref, op.data);
      }
    }
    await batch.commit();
  }
}

/**
 * Creates or updates a product variant group across all member `products/{docId}` documents.
 * Supports:
 * - Name formula (`buildVariantFullName(groupName, variantLabel)`) when `applyNameFormula` is true.
 * - Per-member manual `price`, `cost`, and `priceException` flags.
 * - Safe ungrouping of `removedMembers` keeping their full descriptive name intact.
 */
export async function saveProductGroupBatch({
  db,
  user,
  groupId,
  groupName,
  groupDisplayMode = 'grouped',
  groupSyncPrice = true,
  applyNameFormula = true,
  members = [],
  removedMembers = [],
  removedDocIds = [],
}) {
  if (!db) throw new Error('Base de datos no disponible.');
  const cleanGroupName = normalizeProductName(groupName);
  if (!cleanGroupName) throw new Error('Escribe un nombre para el grupo de variantes.');
  if (!Array.isArray(members) || members.length === 0) {
    throw new Error('Selecciona al menos un producto para el grupo.');
  }

  const finalGroupId = groupId || generateGroupId();
  const displayMode = groupDisplayMode === 'separate' ? 'separate' : 'grouped';
  const syncPriceFlag = Boolean(groupSyncPrice);
  const ops = [];

  for (const m of members) {
    const docId = m.docId || String(m.id);
    if (!docId) continue;
    const label = normalizeProductName(m.variantLabel || '');
    const patch = {
      groupId: finalGroupId,
      groupName: cleanGroupName,
      groupDisplayMode: displayMode,
      groupSyncPrice: syncPriceFlag,
      priceException: Boolean(m.priceException),
      variantLabel: label || normalizeProductName(m.name || ''),
      variantColorHex: String(m.variantColorHex || '').trim(),
      updatedAt: serverTimestamp(),
    };
    if (applyNameFormula) {
      const fullName = buildVariantFullName(cleanGroupName, label || m.name);
      if (fullName) patch.name = fullName;
    } else if (m.name) {
      patch.name = normalizeProductName(m.name);
    }
    if (m.price !== undefined && m.price !== null && Number.isFinite(Number(m.price)) && Number(m.price) >= 0) {
      patch.price = Number(m.price);
    }
    if (m.cost !== undefined && m.cost !== null && Number.isFinite(Number(m.cost)) && Number(m.cost) >= 0) {
      patch.cost = Number(m.cost);
    }
    ops.push({ type: 'update', ref: doc(db, 'products', docId), data: patch });
  }

  // Safely ungroup any removed products while guaranteeing their full name (Group + Label) is preserved
  const removedMap = new Map();
  for (const rm of removedMembers || []) {
    if (rm && (rm.docId || rm.id)) {
      removedMap.set(String(rm.docId || rm.id), rm);
    }
  }
  for (const id of removedDocIds || []) {
    if (id && !removedMap.has(String(id))) {
      removedMap.set(String(id), { docId: String(id) });
    }
  }

  for (const [rDocId, rm] of removedMap.entries()) {
    const preservedName =
      rm.groupName || rm.variantLabel
        ? buildVariantFullName(rm.groupName || cleanGroupName, rm.variantLabel || rm.name)
        : (rm.name ? normalizeProductName(rm.name) : null);

    const detachPatch = {
      groupId: null,
      groupName: null,
      groupDisplayMode: null,
      groupSyncPrice: false,
      priceException: false,
      variantLabel: '',
      variantColorHex: '',
      updatedAt: serverTimestamp(),
    };
    if (preservedName) {
      detachPatch.name = preservedName;
    }
    ops.push({ type: 'update', ref: doc(db, 'products', rDocId), data: detachPatch });
  }

  const opId = `inv_grp_${finalGroupId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  ops.push({
    type: 'set',
    ref: doc(db, 'history', 'main', 'inventoryEdits', opId),
    data: {
      id: opId,
      type: 'group_update',
      productId: members[0]?.docId || finalGroupId,
      productName: `Grupo: ${cleanGroupName} (${members.length} variantes)`,
      reason: `Catálogo: ${displayMode === 'grouped' ? 'Agrupado' : 'Separado'}${syncPriceFlag ? ' · Precios vinculados' : ''}`,
      changes: {},
      userId: user?.uid || null,
      createdAt: serverTimestamp(),
    },
  });

  await commitOperationsInChunks(db, ops);
  return { groupId: finalGroupId, count: members.length };
}

/**
 * Ungroups a list of products while ALWAYS preserving their full descriptive name
 * (`GroupName + VariantLabel`) so no product is ever left named just "M44".
 */
export async function ungroupProductsBatch({ db, docIds = [], productsMap = null }) {
  if (!db) throw new Error('Base de datos no disponible.');
  const uniqueIds = Array.from(new Set((docIds || []).filter(Boolean).map(String)));
  if (uniqueIds.length === 0) return 0;

  const ops = uniqueIds.map((docId) => {
    const p = productsMap?.[docId] || null;
    const patch = {
      groupId: null,
      groupName: null,
      groupDisplayMode: null,
      groupSyncPrice: false,
      priceException: false,
      variantLabel: '',
      variantColorHex: '',
      updatedAt: serverTimestamp(),
    };
    if (p) {
      const fullName = buildVariantFullName(p.groupName, p.variantLabel || p.name);
      if (fullName) patch.name = fullName;
    }
    return {
      type: 'update',
      ref: doc(db, 'products', docId),
      data: patch,
    };
  });

  await commitOperationsInChunks(db, ops);
  return uniqueIds.length;
}

/**
 * Independently syncs price and/or cost to sibling products in a group,
 * automatically skipping any sibling marked with `priceException: true`.
 */
export async function syncGroupPricesBatch({
  db,
  siblings = [],
  price = null,
  cost = null,
}) {
  if (!db) throw new Error('Base de datos no disponible.');
  const patch = { updatedAt: serverTimestamp() };
  if (price !== null && price !== undefined && Number.isFinite(Number(price)) && Number(price) >= 0) {
    patch.price = Number(price);
  }
  if (cost !== null && cost !== undefined && Number.isFinite(Number(cost)) && Number(cost) >= 0) {
    patch.cost = Number(cost);
  }
  if (Object.keys(patch).length <= 1) return { updated: 0, skippedExceptions: 0 };

  let skippedExceptions = 0;
  const ops = [];
  for (const sib of siblings || []) {
    if (!sib) continue;
    const docId = typeof sib === 'string' ? sib : (sib.docId || String(sib.id || ''));
    if (!docId) continue;
    if (typeof sib === 'object' && sib.priceException === true) {
      skippedExceptions += 1;
      continue;
    }
    ops.push({ type: 'update', ref: doc(db, 'products', docId), data: patch });
  }

  if (ops.length > 0) {
    await commitOperationsInChunks(db, ops);
  }
  return { updated: ops.length, skippedExceptions };
}
