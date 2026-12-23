import React, { useState, useEffect, useMemo } from 'react';
import { doc, setDoc, writeBatch, runTransaction, deleteField, serverTimestamp, getDoc, getDocFromServer, collection, addDoc, query, where, getDocs, orderBy, limit, startAfter, Timestamp } from 'firebase/firestore';
import { getStorage, ref as storageRef, uploadBytesResumable, getDownloadURL, deleteObject, listAll } from 'firebase/storage';
import { db } from '../../firebase.js';
import { useData } from '../../context/DataProvider.jsx';
import AddProductButton from '../AddProductButton/AddProductButton.js';
import NewModalAddProductModal from '../NewModalAddProductModal/NewModalAddProductModal.js';
import ProductSearchBar from '../ProductSearchBar/ProductSearchBar.js';
import { createSearcher } from '../../utils/smartSearch';
import { FixedSizeList as List } from 'react-window';
import './Inventory.css';
// --- NUEVO: reutilizamos estilos y layout de ProductSearchModal para mejor legibilidad ---
import '../Cashier/ProductSearchModal/ProductSearchModal.css';
import ImageViewerModal from '../ImageViewerModal/ImageViewerModal.js';
import QuickStockModal from '../UI/QuickStockModal.jsx';
import VariantGroupModal from './VariantGroupModal.jsx';
import {
  buildProductEditChanges,
  formatRestockClipboardList,
  toggleProductNeedsRestock,
} from '../../utils/inventoryActions.js';
import {
  buildVariantFullName,
  compareVariantLabels,
  generateGroupId,
  matchesExactInventoryQuery,
  normalizeProductName,
  pickNextDistinctColor,
  syncGroupPricesBatch,
  ungroupProductsBatch,
} from '../../utils/productVariants.js';

function clonePlainObject(obj) {
  if (!obj || typeof obj !== 'object') return {};
  if (typeof structuredClone === 'function') {
    try { return structuredClone(obj); } catch { /* fallback below */ }
  }
  try { return JSON.parse(JSON.stringify(obj)); } catch { return { ...obj }; }
}

const LOW_STOCK_MAX = 5;
const SALES_PAGE_SIZE = 300;
const SALES_DOC_CAP = 3000;
const FILTERS_STORAGE_KEY = 'inventory:filters';

const DEFAULT_FILTERS = {
  noPhoto: false,
  stockZero: false,
  stockLow: false,
  withStock: false,
  needsRestock: false,
  groupFilter: 'all', // 'all' | 'ungrouped' | 'grouped'
  brandId: 'all',
  sortBy: 'id',
  salesPeriod: 90,
};

function loadStoredFilters() {
  try {
    const raw = localStorage.getItem(FILTERS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_FILTERS };
    const parsed = JSON.parse(raw);
    const period = Number(parsed.salesPeriod);
    return {
      ...DEFAULT_FILTERS,
      ...parsed,
      salesPeriod: period === 30 ? 30 : 90,
    };
  } catch {
    return { ...DEFAULT_FILTERS };
  }
}

function persistFilters(next) {
  try { localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify(next)); } catch { }
}

function soldAtMs(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  const d = ts instanceof Date ? ts : new Date(ts);
  const n = d.getTime();
  return Number.isFinite(n) ? n : 0;
}

function extractProductImageFields(source) {
  if (!source || typeof source !== 'object') return null;
  const fullList = [];
  const thumbList = [];

  if (Array.isArray(source.images)) {
    source.images.forEach((u) => { if (typeof u === 'string' && u.trim()) fullList.push(u.trim()); });
  }
  if (typeof source.image === 'string' && source.image.trim() && !fullList.includes(source.image.trim())) {
    fullList.unshift(source.image.trim());
  }
  if (typeof source.imageUrl === 'string' && source.imageUrl.trim() && !fullList.includes(source.imageUrl.trim())) {
    fullList.push(source.imageUrl.trim());
  }
  if (typeof source.photoURL === 'string' && source.photoURL.trim() && !fullList.includes(source.photoURL.trim())) {
    fullList.push(source.photoURL.trim());
  }

  if (Array.isArray(source.thumbnailsWebp)) {
    source.thumbnailsWebp.forEach((u) => { if (typeof u === 'string' && u.trim()) thumbList.push(u.trim()); });
  }
  if (Array.isArray(source.thumbnails)) {
    source.thumbnails.forEach((u) => { if (typeof u === 'string' && u.trim() && !thumbList.includes(u.trim())) thumbList.push(u.trim()); });
  }
  if (typeof source.thumbnailWebp === 'string' && source.thumbnailWebp.trim() && !thumbList.includes(source.thumbnailWebp.trim())) {
    thumbList.unshift(source.thumbnailWebp.trim());
  }
  if (typeof source.thumbnail === 'string' && source.thumbnail.trim() && !thumbList.includes(source.thumbnail.trim())) {
    thumbList.unshift(source.thumbnail.trim());
  }

  const primaryFull = fullList[0] || thumbList[0] || null;
  const primaryThumb = thumbList[0] || fullList[0] || null;
  if (!primaryFull && !primaryThumb) return null;

  return {
    images: fullList.length > 0 ? fullList : [primaryFull],
    thumbnailsWebp: thumbList.length > 0 ? thumbList : [primaryThumb],
    image: primaryFull,
    thumbnail: primaryThumb,
    thumbnailWebp: primaryThumb,
  };
}

function hasProductPhoto(product) {
  return !!extractProductImageFields(product);
}

async function fetchSalesCounts(periodDays) {
  const startMs = Date.now() - Number(periodDays) * 24 * 60 * 60 * 1000;
  const startTs = Timestamp.fromMillis(startMs);
  const colRef = collection(db, 'history', 'main', 'sells');
  const counts = Object.create(null);
  let cursor = null;
  let loaded = 0;
  let useRange = true;

  while (loaded < SALES_DOC_CAP) {
    const clauses = [];
    if (useRange) clauses.push(where('soldAt', '>=', startTs));
    clauses.push(orderBy('soldAt', 'desc'));
    if (cursor) clauses.push(startAfter(cursor));
    clauses.push(limit(SALES_PAGE_SIZE));

    let snap;
    try {
      snap = await getDocs(query(colRef, ...clauses));
    } catch (e) {
      if (useRange) {
        useRange = false;
        cursor = null;
        loaded = 0;
        Object.keys(counts).forEach((k) => { delete counts[k]; });
        continue;
      }
      console.warn('fetchSalesCounts failed', e?.message || e);
      break;
    }

    if (snap.empty) break;

    let passedPeriod = false;
    snap.forEach((docSnap) => {
      if (passedPeriod) return;
      const data = docSnap.data() || {};
      const ms = soldAtMs(data.soldAt);
      if (ms && ms < startMs) {
        passedPeriod = true;
        return;
      }
      if (data.refunded) return;
      const items = Array.isArray(data.items) ? data.items : [];
      for (const item of items) {
        const id = item.productDocId;
        if (!id) continue;
        counts[id] = (counts[id] || 0) + (Number(item.quantity) || 0);
      }
    });

    loaded += snap.size;
    cursor = snap.docs[snap.docs.length - 1];
    if (passedPeriod || snap.size < SALES_PAGE_SIZE) break;
  }

  return counts;
}

function countActiveFilters(filters) {
  let n = 0;
  if (filters.noPhoto) n += 1;
  if (filters.stockZero) n += 1;
  if (filters.stockLow) n += 1;
  if (filters.withStock) n += 1;
  if (filters.needsRestock) n += 1;
  if (filters.groupFilter && filters.groupFilter !== 'all') n += 1;
  if (filters.brandId && filters.brandId !== 'all') n += 1;
  if (filters.sortBy && filters.sortBy !== 'id') n += 1;
  return n;
}

// Eliminamos listeners locales: usamos el contexto global
function Inventory({ user }) {
  const { loading, productsMap, productGroups, productGroupsMap, inventories, brands, settings, usersMap, isOnline } = useData();
  const canQuickEditStock = Number(usersMap?.[user?.uid]?.accessLevel ?? 2) >= 2;

  // Delete all files under products/{productId} except items in archive/ (best-effort)
  const deleteFilesInProductFolder = async (productId) => {
    if (!productId) return;
    const storage = getStorage();
    const rootRef = storageRef(storage, `products/${productId}`);

    const deleteRecursive = async (ref) => {
      try {
        const res = await listAll(ref);
        // delete items (files)
        for (const itemRef of res.items) {
          try {
            // skip archive folder files
            if ((itemRef.fullPath || '').includes('/archive/')) continue;
            await deleteObject(itemRef);
          } catch (e) {
            // continue on individual failures
            console.warn('deleteFilesInProductFolder: could not delete', itemRef.fullPath, e?.message || e);
          }
        }
        // recurse into prefixes (subfolders)
        for (const prefixRef of res.prefixes) {
          // if prefix is archive, skip
          if ((prefixRef.fullPath || '').includes('/archive/')) continue;
          await deleteRecursive(prefixRef);
        }
      } catch (e) {
        console.warn('deleteFilesInProductFolder listAll failed for', ref.fullPath, e?.message || e);
      }
    };

    await deleteRecursive(rootRef);
  };

  // NOTE: The client queues archive jobs (download URLs) to localStorage because
  // fetching and re-uploading public download URLs from the browser commonly
  // triggers CORS errors or 404s. Run a backend job / Cloud Function to process
  // these queues and move files server-side into products/{productId}/archive/.
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [notification, setNotification] = useState({ message: '', type: '' });

  const showNotification = (message, type = 'error', duration = 4000) => {
    setNotification({ message, type });
    try { window.clearTimeout(showNotification._t); } catch (e) { }
    showNotification._t = window.setTimeout(() => setNotification({ message: '', type: '' }), duration);
  };
  const [selectedInventoryId, setSelectedInventoryId] = useState('total');
  const [productToEdit, setProductToEdit] = useState(null);
  const editInitialQuantitiesRef = React.useRef({});
  const [searchTerm, setSearchTerm] = useState('');
  const [exactSearch, setExactSearch] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewerSrc, setViewerSrc] = useState(null);
  const [quickStockProduct, setQuickStockProduct] = useState(null);
  const [togglingRestockId, setTogglingRestockId] = useState(null);
  const [isMobileList, setIsMobileList] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 680 : false
  );
  const [mobileListHeight, setMobileListHeight] = useState(() =>
    typeof window !== 'undefined' ? Math.max(480, window.innerHeight - 138) : 600
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = () => {
      setIsMobileList(window.innerWidth <= 680);
      setMobileListHeight(Math.max(480, window.innerHeight - 138));
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [groupModal, setGroupModal] = useState({ open: false, products: [], existingGroup: null });
  const [activeView, setActiveView] = useState('products'); // 'products' | 'groups'
  const [expandedGroupIds, setExpandedGroupIds] = useState(() => new Set());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filters, setFilters] = useState(loadStoredFilters);
  const [salesCounts, setSalesCounts] = useState({});
  const [salesLoading, setSalesLoading] = useState(false);
  const salesCacheRef = React.useRef({});

  // Ensure page background matches the inventory list while this component is mounted
  React.useEffect(() => {
    try {
      document?.body?.classList?.add('inventory-bg');
      document?.documentElement?.classList?.add('inventory-bg');
      document?.body?.classList?.add('app-theme-active');
      document?.documentElement?.classList?.add('app-theme-active');
    } catch (e) { }
    return () => {
      try {
        document?.body?.classList?.remove('inventory-bg');
        document?.documentElement?.classList?.remove('inventory-bg');
        document?.body?.classList?.remove('app-theme-active');
        document?.documentElement?.classList?.remove('app-theme-active');
      } catch (e) { }
    };
  }, []);

  const updateFilters = (patch) => {
    setFilters((prev) => {
      const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch };
      persistFilters(next);
      return next;
    });
  };

  const toggleChip = (key) => {
    if (key === 'needsRestock') {
      const turningOn = !filters.needsRestock;
      if (turningOn) {
        setActiveView('products');
        setSelectMode(false);
        setSelectedIds(new Set());
      }
    }
    updateFilters((prev) => {
      const stockKeys = ['stockZero', 'stockLow', 'withStock'];
      if (stockKeys.includes(key)) {
        const turningOn = !prev[key];
        return {
          ...prev,
          stockZero: false,
          stockLow: false,
          withStock: false,
          [key]: turningOn,
        };
      }
      return { ...prev, [key]: !prev[key] };
    });
  };

  const clearFilters = () => {
    updateFilters({ ...DEFAULT_FILTERS });
  };

  const needsSalesData = filtersOpen || filters.sortBy === 'sales-desc' || filters.sortBy === 'sales-asc';

  useEffect(() => {
    if (!needsSalesData) return;
    const period = Number(filters.salesPeriod) || 90;
    const cached = salesCacheRef.current[period];
    if (cached) {
      setSalesCounts(cached);
      setSalesLoading(false);
      return;
    }
    let cancelled = false;
    setSalesLoading(true);
    fetchSalesCounts(period).then((counts) => {
      salesCacheRef.current[period] = counts;
      if (cancelled) return;
      setSalesCounts(counts);
      setSalesLoading(false);
    }).catch(() => {
      if (cancelled) return;
      setSalesCounts({});
      setSalesLoading(false);
    });
    return () => { cancelled = true; };
  }, [needsSalesData, filters.salesPeriod]);

  useEffect(() => {
    // Si el inventario seleccionado ya no existe, volver a 'total'
    const allIds = new Set(['total', ...inventories.map(i => i.id)]);
    if (!allIds.has(selectedInventoryId)) setSelectedInventoryId('total');
  }, [inventories, selectedInventoryId]);

  // Persist selected inventory per-user (localStorage + Firestore)
  const userInteractedRef = React.useRef(false); // evita sobrescribir tras interacción manual

  useEffect(() => {
    if (!inventories.length) return;
    if (userInteractedRef.current) return;

    const lsKey = user?.uid ? `inventoryPickedInventory:${user.uid}` : null;

    (async () => {
      let candidate = null;

      // 1) Try server-stored pick
      if (user?.uid) {
        try {
          let userSnap;
          try {
            userSnap = await getDocFromServer(doc(db, 'users', user.uid));
          } catch (_) {
            userSnap = await getDoc(doc(db, 'users', user.uid));
          }
          if (userSnap && userSnap.exists()) {
            const data = userSnap.data() || {};
            const picked = data.inventoryPickedInventory;
            if (picked && (picked === 'total' || inventories.some(i => i.id === picked))) {
              candidate = picked;
            }
          }
        } catch (e) {
          // ignore and fallback
        }
      }

      // 2) fallback: localStorage
      if (!candidate && lsKey) {
        const lsVal = localStorage.getItem(lsKey);
        if (lsVal && (lsVal === 'total' || inventories.some(i => i.id === lsVal))) candidate = lsVal;
      }

      // 3) fallback: current state
      if (!candidate && selectedInventoryId && (selectedInventoryId === 'total' || inventories.some(i => i.id === selectedInventoryId))) {
        candidate = selectedInventoryId;
      }

      // 4) final fallback: first available inventory or 'total'
      if (!candidate) candidate = inventories[0]?.id || 'total';

      if (candidate !== selectedInventoryId) setSelectedInventoryId(candidate);
    })();
  }, [inventories, selectedInventoryId, user]);

  const handleInventoryChange = async (newInventoryId) => {
    if (newInventoryId === selectedInventoryId) return;
    userInteractedRef.current = true;
    setSelectedInventoryId(newInventoryId);
    const lsKey = user?.uid ? `inventoryPickedInventory:${user.uid}` : null;
    if (lsKey) localStorage.setItem(lsKey, newInventoryId);
    if (user?.uid) {
      try {
        await setDoc(doc(db, 'users', user.uid), { inventoryPickedInventory: newInventoryId }, { merge: true });
      } catch (err) {
        console.error('Could not persist inventory pick for user:', err);
      }
    }
  };

  const handleEditClick = (productDocId) => {
    const productData = clonePlainObject(productsMap[productDocId] || {});

    // Incluir TODOS los inventarios, incluso los que tienen 0, y guardar snapshot inicial
    const initialMap = {};
    const inventoryQuantities = inventories.map(inv => {
      const qty = Number(inv.products?.[productDocId]?.quantity) || 0;
      initialMap[inv.id] = qty;
      return {
        inventoryId: inv.id,
        quantity: qty
      };
    });
    editInitialQuantitiesRef.current = initialMap;

    setProductToEdit({ ...productData, docId: productDocId, inventories: inventoryQuantities });
    setIsModalOpen(true);
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setProductToEdit(null);
    editInitialQuantitiesRef.current = {};
  };

  // Normaliza un nombre: trim, colapsa espacios y convierte a Title Case (Max Glow)
  const normalizeName = (s) => {
    if (!s && s !== '') return '';
    return String(s || '').trim().replace(/\s+/g, ' ').split(' ').map(w => w ? (w[0].toUpperCase() + w.slice(1).toLowerCase()) : '').join(' ');
  };
  // Reemplaza COMPLETO handleAddProduct por seteo EXACTO (sin incrementos, sin deltas)
  // NOTE: We accept (productData, progressCb) when called by the modal.
  const handleAddProduct = async (productData, progressCb = () => { }) => {
    if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      const msg = 'Sin conexión: necesitas internet para guardar cambios en Inventario. Tu formulario sigue abierto sin perderse.';
      showNotification(msg, 'error', 6000);
      throw new Error(msg);
    }
    setIsUpdating(true);
    let savedOk = false;
    try {
      const { docId, name, price, cost, minQuantity, brandId, inventories: targetInvs = [] } = productData;
      const imageFiles = productData.imageFiles || []; // array of File

      const toInt = (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
      };

      const payload = {
        name: normalizeProductName(name),
        price: Number(price) || 0,
        cost: Number(cost) || 0,
        minQuantity: toInt(minQuantity),
        brandId: brandId || null,
      };
      if ('groupId' in productData) {
        if (productData.groupId) {
          const grp = productGroupsMap?.[productData.groupId];
          payload.groupId = productData.groupId;
          payload.groupName = normalizeProductName(grp?.groupName || productData.groupName || '');
          payload.groupDisplayMode = grp?.groupDisplayMode || productData.groupDisplayMode || 'grouped';
          payload.groupSyncPrice = grp ? grp.groupSyncPrice !== false : Boolean(productData.groupSyncPrice);
          payload.priceException = Boolean(productData.priceException);
          payload.variantLabel = normalizeProductName(productData.variantLabel || '');
          payload.variantColorHex = String(productData.variantColorHex || '').trim();
        } else {
          payload.groupId = null;
          payload.groupName = null;
          payload.groupDisplayMode = null;
          payload.groupSyncPrice = false;
          payload.priceException = false;
          payload.variantLabel = '';
          payload.variantColorHex = '';
        }
      }

      // Reusable image compression + Firebase Storage upload helper (edit, create, and inline versions)
      const compressAndUploadProductImages = async (files, destProductId, onProg = () => {}) => {
        const variants = [
          { name: 'full_jpeg', maxDim: 1080, quality: 0.8, mime: 'image/jpeg' },
          { name: 'thumb_webp', maxDim: 300, quality: 0.8, mime: 'image/webp' },
        ];
        const workerCode = `self.addEventListener('message', async (ev) => { const data = ev.data || {}; const files = data.files || []; const variants = data.variants || []; const results = []; for (const f of files) { try { const arr = f.arrayBuffer; const bitmap = await createImageBitmap(new Blob([arr], { type: f.type })); const variantsOut = []; for (const v of variants) { try { const maxDim = v.maxDim || 1080; const quality = typeof v.quality === 'number' ? v.quality : 0.8; const mime = v.mime || 'image/jpeg'; let w = bitmap.width; let h = bitmap.height; if (Math.max(w, h) > maxDim) { if (w >= h) { const scale = maxDim / w; w = Math.max(1, Math.round(w * scale)); h = Math.max(1, Math.round(h * scale)); } else { const scale = maxDim / h; h = Math.max(1, Math.round(h * scale)); w = Math.max(1, Math.round(w * scale)); } } const oc = new OffscreenCanvas(w, h); const ctx = oc.getContext('2d'); ctx.drawImage(bitmap, 0, 0, w, h); let blob = null; if (oc.convertToBlob) { blob = await oc.convertToBlob({ type: mime, quality }); } else { blob = await (async () => { throw new Error('convertToBlob not supported in worker'); })(); } variantsOut.push({ name: v.name, blob, mime }); } catch (e) { variantsOut.push({ name: v.name, error: String(e) }); } } try { bitmap.close(); } catch(e){} results.push({ fileName: f.name, variants: variantsOut }); } catch (err) { results.push({ fileName: f.name, error: String(err) }); } } self.postMessage({ results }); });`;
        let worker = null;
        try {
          const blob = new Blob([workerCode], { type: 'application/javascript' });
          const url = URL.createObjectURL(blob);
          worker = new Worker(url);
        } catch (e) {
          worker = null;
        }
        const filesData = await Promise.all(
          files.map(async (f) => ({ name: f.name, type: f.type || 'application/octet-stream', arrayBuffer: await f.arrayBuffer() }))
        );
        let workerResults = null;
        if (worker) {
          worker.postMessage({ files: filesData, variants }, filesData.map((f) => f.arrayBuffer));
          workerResults = await new Promise((res) => {
            worker.addEventListener('message', (ev) => { res(ev.data.results); });
            setTimeout(() => { try { worker.terminate(); } catch (e) {} res(null); }, 10000);
          });
          try { worker.terminate(); } catch (e) {}
        }
        if (!workerResults) {
          const fallbackResults = [];
          for (const f of files) {
            try {
              const imgUrl = URL.createObjectURL(f);
              const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = imgUrl; });
              const variantsOut = [];
              for (const v of variants) {
                const maxDim = v.maxDim || 1080;
                const quality = typeof v.quality === 'number' ? v.quality : 0.8;
                const mime = v.mime || 'image/jpeg';
                const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                const w = Math.max(1, Math.round(img.width * scale));
                const h = Math.max(1, Math.round(img.height * scale));
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, w, h);
                const blob = await new Promise((res2) => canvas.toBlob(res2, mime, quality));
                variantsOut.push({ name: v.name, blob, mime });
              }
              URL.revokeObjectURL(imgUrl);
              fallbackResults.push({ fileName: f.name, variants: variantsOut });
            } catch (err) {
              fallbackResults.push({ fileName: f.name, error: String(err) });
            }
          }
          workerResults = fallbackResults;
        }
        const uploaded = { full: [], thumbsWebp: [] };
        for (let fi = 0; fi < workerResults.length; fi++) {
          const r = workerResults[fi];
          if (r.error) continue;
          const baseName = `${Date.now()}_${r.fileName.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
          const fullObj = r.variants.find((v) => v.name === 'full_jpeg');
          const thumbWebpObj = r.variants.find((v) => v.name === 'thumb_webp');
          if (fullObj && fullObj.blob) {
            const fullRef = storageRef(getStorage(), `products/${destProductId}/${baseName}_full.jpg`);
            const task = uploadBytesResumable(fullRef, fullObj.blob, { contentType: fullObj.mime || 'image/jpeg', cacheControl: 'public, max-age=31536000' });
            await new Promise((res, rej) => {
              task.on('state_changed', (snap) => {
                const pct = snap.totalBytes ? (snap.bytesTransferred / snap.totalBytes) * 100 : 0;
                onProg({ fileIndex: fi, variant: 'full', percent: pct });
              }, (err) => rej(err), async () => { try { uploaded.full.push(await getDownloadURL(fullRef)); res(); } catch (e) { rej(e); } });
            });
          }
          if (thumbWebpObj && thumbWebpObj.blob) {
            const tref = storageRef(getStorage(), `products/${destProductId}/${baseName}_thumb.webp`);
            const task = uploadBytesResumable(tref, thumbWebpObj.blob, { contentType: thumbWebpObj.mime || 'image/webp', cacheControl: 'public, max-age=31536000' });
            await new Promise((res, rej) => {
              task.on('state_changed', (snap) => {
                const pct = snap.totalBytes ? (snap.bytesTransferred / snap.totalBytes) * 100 : 0;
                onProg({ fileIndex: fi, variant: 'thumb_webp', percent: pct });
              }, (err) => rej(err), async () => { try { uploaded.thumbsWebp.push(await getDownloadURL(tref)); res(); } catch (e) { rej(e); } });
            });
          }
        }
        return uploaded;
      };

      let savedParentDocId = docId !== undefined && docId !== null ? String(docId) : null;
      let parentImageFields = null;
      if (savedParentDocId) {
        parentImageFields =
          extractProductImageFields(productsMap[savedParentDocId]) ||
          extractProductImageFields(productToEdit) ||
          extractProductImageFields(productData.existingImageFallback) ||
          null;
      } else if (productData.existingImageFallback) {
        parentImageFields = extractProductImageFields(productData.existingImageFallback);
      }

      // Use strict null/undefined check to decide edit vs create (avoids falsy pitfalls)
      if (docId !== undefined && docId !== null) {
        // EDITAR PRODUCTO: solo actualizar stock en los inventarios cuya cantidad REALMENTE cambió
        // (evita pisar ventas hechas en Cashier mientras se editaba nombre, precio o foto)
        const initialQtyMap = editInitialQuantitiesRef.current || {};
        const changedInvs = (targetInvs || []).filter((iq) => {
          const initialQty = initialQtyMap[iq.inventoryId];
          const nextQty = toInt(iq.quantity);
          if (initialQty === undefined) return true;
          return nextQty !== Number(initialQty);
        });

        // Verificar si algún inventario con cantidad modificada cambió en tiempo real mientras el modal estuvo abierto
        const concurrentChanges = [];
        for (const iq of changedInvs) {
          const invObj = inventories.find((i) => i.id === iq.inventoryId);
          const liveQty = Number(invObj?.products?.[docId]?.quantity) || 0;
          const initialQty = Number(initialQtyMap[iq.inventoryId] ?? liveQty);
          if (liveQty !== initialQty) {
            concurrentChanges.push(
              `${invObj?.name || iq.inventoryId}: era ${initialQty}, ahora es ${liveQty} (vas a poner ${toInt(iq.quantity)})`
            );
          }
        }
        if (concurrentChanges.length > 0) {
          const proceed = window.confirm(
            `Atención: el stock cambió mientras editabas este producto (posible venta en caja):\n${concurrentChanges.join('\n')}\n\n¿Seguro que deseas sobrescribirlo con el nuevo valor?`
          );
          if (!proceed) {
            setIsUpdating(false);
            return;
          }
        }

        // Use a per-product pending key and transaction to make the edit idempotent
        const pendingKey = user?.uid ? `inventory:pending:product:${docId}:${user.uid}` : `inventory:pending:product:${docId}:anon`;
        let stored = null;
        try { stored = JSON.parse(localStorage.getItem(pendingKey) || 'null'); } catch (e) { stored = null; }
        const opId = stored?.opId || `inv_edit_${docId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        try { localStorage.setItem(pendingKey, JSON.stringify({ opId, createdAt: Date.now() })); } catch (e) { }

        const prevProduct = productsMap[docId] || {};
        try {
          await runTransaction(db, async (tx) => {
            const histRef = doc(db, 'history', 'main', 'inventoryEdits', opId);
            const existing = await tx.get(histRef);
            if (existing.exists()) return; // already applied

            // Read ONLY changed inventory docs (Firestore requires all reads before writes)
            const invRefs = changedInvs.map(iq => doc(db, 'inventories', iq.inventoryId));
            const invSnaps = await Promise.all(invRefs.map(r => tx.get(r)));

            const prodRef = doc(db, 'products', docId);
            const changedMap = new Map(changedInvs.map((iq) => [iq.inventoryId, toInt(iq.quantity)]));
            const nextTotalStock = (inventories || []).reduce((acc, inv) => {
              const q = changedMap.has(inv.id)
                ? changedMap.get(inv.id)
                : Math.max(0, Number(inv.products?.[docId]?.quantity) || 0);
              return acc + q;
            }, 0);
            const outOfStockPatch = {};
            if (nextTotalStock <= 0 && !prevProduct.outOfStockSince) {
              outOfStockPatch.outOfStockSince = serverTimestamp();
            } else if (nextTotalStock > 0 && prevProduct.outOfStockSince) {
              outOfStockPatch.outOfStockSince = null;
            }
            tx.set(prodRef, { ...payload, ...outOfStockPatch, updatedAt: serverTimestamp() }, { merge: true });

            // Apply inventory assignments ONLY for inventories whose quantity actually changed
            const stockDiffs = [];
            for (let i = 0; i < changedInvs.length; i++) {
              const iq = changedInvs[i];
              const q = toInt(iq.quantity);
              const invRef = invRefs[i];
              const invSnap = invSnaps[i];
              const beforeQty = invSnap.exists()
                ? (Number(invSnap.data()?.products?.[docId]?.quantity) || 0)
                : 0;
              const invName = inventories.find((inv) => inv.id === iq.inventoryId)?.name || iq.inventoryId;
              if (beforeQty !== q) {
                stockDiffs.push({ inventoryId: iq.inventoryId, inventoryName: invName, before: beforeQty, after: q });
              }
              if (!invSnap.exists()) {
                tx.set(invRef, { products: { [docId]: { quantity: q } }, updatedAt: serverTimestamp() });
              } else {
                tx.update(invRef, { [`products.${docId}`]: { quantity: q }, updatedAt: serverTimestamp() });
              }
            }

            const changes = buildProductEditChanges({ prevProduct, nextPayload: payload, stockDiffs });

            // write a history entry so future retries are no-ops
            tx.set(histRef, {
              id: opId,
              type: 'product_edit',
              productId: docId,
              productName: payload.name,
              changes,
              payload: { ...payload, inventories: changedInvs },
              userId: user?.uid || null,
              createdAt: serverTimestamp()
            });
          });
        } finally {
          try { localStorage.removeItem(pendingKey); } catch (e) { }
        }

        // Optional explicit opt-in: sync ONLY price and/or ONLY cost across non-exception siblings
        if (
          (productData.syncPriceOnlyToGroup || productData.syncCostOnlyToGroup) &&
          payload.groupId &&
          productGroupsMap?.[payload.groupId]
        ) {
          const siblings = (productGroupsMap[payload.groupId].members || []).filter(
            (m) => (m.docId || String(m.id)) !== docId
          );
          if (siblings.length > 0) {
            try {
              const syncRes = await syncGroupPricesBatch({
                db,
                siblings,
                price: productData.syncPriceOnlyToGroup ? payload.price : null,
                cost: productData.syncCostOnlyToGroup ? payload.cost : null,
              });
              if (syncRes.updated > 0) {
                showNotification(
                  `Actualizadas ${syncRes.updated} variantes del grupo${syncRes.skippedExceptions ? ` (${syncRes.skippedExceptions} excepciones respetadas)` : ''}.`,
                  'success',
                  4200
                );
              }
            } catch (syncErr) {
              console.warn('No se pudo sincronizar precio/costo a las variantes hermanas:', syncErr);
            }
          }
        }

        // If there are images selected, compress & upload both thumbnail and full versions,
        // then update product doc with image URLs (thumbnail + full) and cache-control metadata
        if (imageFiles && imageFiles.length > 0) {
          try {
            const prevFull = productToEdit?.images || [];
            const prevThumbs = productToEdit?.thumbnailsWebp || [];

            try { await deleteFilesInProductFolder(docId); } catch (e) { /* ignore */ }
            const uploaded = await compressAndUploadProductImages(imageFiles, docId, progressCb);
            const nextUploadedFields = extractProductImageFields({
              images: uploaded.full,
              thumbnailsWebp: uploaded.thumbsWebp,
              image: uploaded.full[0] || null,
              thumbnail: uploaded.thumbsWebp[0] || null,
              thumbnailWebp: uploaded.thumbsWebp[0] || null,
            });
            if (nextUploadedFields) {
              parentImageFields = nextUploadedFields;
              await setDoc(doc(db, 'products', docId), { ...parentImageFields, updatedAt: serverTimestamp() }, { merge: true });
            }

            try {
              const jobs = [];
              for (const u of prevFull || []) jobs.push({ url: u });
              for (const u of prevThumbs || []) jobs.push({ url: u });
              for (const j of jobs) {
                try {
                  await addDoc(collection(db, 'archiveJobs'), { productId: docId, url: j.url, status: 'pending', createdAt: serverTimestamp() });
                } catch (e) {
                  try {
                    const key = `inventory:archiveJobs:${docId}`;
                    const cur = JSON.parse(localStorage.getItem(key) || '[]');
                    cur.push({ url: j.url, createdAt: Date.now() });
                    localStorage.setItem(key, JSON.stringify(cur));
                  } catch (er) { }
                }
              }
            } catch (e) { /* ignore */ }
          } catch (e) {
            console.error('Error uploading product images:', e);
          }
        }
      } else {
        // CREAR PRODUCTO (nueva lógica con contador)
        const statsRef = doc(db, 'stats', 'productCounter');

        // 1. Transacción para obtener y actualizar el contador atómicamente
        const newProductId = await runTransaction(db, async (transaction) => {
          const statsDoc = await transaction.get(statsRef);
          if (!statsDoc.exists()) {
            throw new Error("El contador de productos ('stats/productCounter') no existe.");
          }
          const currentNumber = Number(statsDoc.data().productNumber) || 0;
          const newNumber = currentNumber + 1;

          // Actualiza el contador
          transaction.update(statsRef, { productNumber: newNumber });

          return newNumber;
        });

        // 2. Crear el nuevo producto con el ID del contador
        const initialTotalStock = (targetInvs || []).reduce((acc, iq) => acc + toInt(iq.quantity), 0);
        const newProductRef = doc(db, 'products', String(newProductId));
        savedParentDocId = newProductRef.id;
        await setDoc(newProductRef, {
          ...payload,
          id: newProductId,
          outOfStockSince: initialTotalStock <= 0 ? serverTimestamp() : null,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        // 3. Asignar cantidades a inventarios y registrar auditoría de creación
        const batch = writeBatch(db);
        const initialStockDiffs = [];
        for (const iq of targetInvs) {
          const q = toInt(iq.quantity);
          if (q > 0) {
            const invRef = doc(db, 'inventories', iq.inventoryId);
            const invName = inventories.find((inv) => inv.id === iq.inventoryId)?.name || iq.inventoryId;
            initialStockDiffs.push({ inventoryId: iq.inventoryId, inventoryName: invName, before: 0, after: q });
            batch.update(invRef, { [`products.${newProductRef.id}`]: { quantity: q }, updatedAt: serverTimestamp() });
          }
        }
        const createOpId = `inv_create_${newProductRef.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const createHistRef = doc(db, 'history', 'main', 'inventoryEdits', createOpId);
        batch.set(createHistRef, {
          id: createOpId,
          type: 'product_create',
          productId: newProductRef.id,
          productName: payload.name,
          changes: {
            name: { before: null, after: payload.name },
            price: { before: null, after: payload.price },
            cost: { before: null, after: payload.cost },
            ...(initialStockDiffs.length ? { stock: initialStockDiffs } : {}),
          },
          payload: { ...payload, id: newProductId },
          userId: user?.uid || null,
          createdAt: serverTimestamp(),
        });
        await batch.commit();

        if (imageFiles && imageFiles.length > 0) {
          try {
            try { await deleteFilesInProductFolder(newProductRef.id); } catch (e) { /* ignore */ }
            const uploaded = await compressAndUploadProductImages(imageFiles, newProductRef.id, progressCb);
            const nextUploadedFields = extractProductImageFields({
              images: uploaded.full,
              thumbnailsWebp: uploaded.thumbsWebp,
              image: uploaded.full[0] || null,
              thumbnail: uploaded.thumbsWebp[0] || null,
              thumbnailWebp: uploaded.thumbsWebp[0] || null,
            });
            if (nextUploadedFields) {
              parentImageFields = nextUploadedFields;
              await setDoc(doc(db, 'products', newProductRef.id), { ...parentImageFields, updatedAt: serverTimestamp() }, { merge: true });
            }
          } catch (e) {
            console.error('Error uploading product images:', e);
          }
        }
      }

      // === CREAR VERSIONES INLINE COMO PRODUCTOS INDEPENDIENTES EN INVENTARIO ===
      const inlineVersions = Array.isArray(productData.inlineVersions) ? productData.inlineVersions : [];
      if (inlineVersions.length > 0 && savedParentDocId) {
        // Safety net: if parent image wasn't found in local map yet, read directly from Firestore
        if (!parentImageFields) {
          try {
            const parentSnap = await getDoc(doc(db, 'products', savedParentDocId));
            if (parentSnap.exists()) {
              parentImageFields = extractProductImageFields(parentSnap.data());
            }
          } catch { /* ignore */ }
        }

        const cfg = productData.inlineGroupConfig || {};
        const targetGroupId = payload.groupId || generateGroupId();
        const targetGroupName = normalizeProductName(payload.groupName || cfg.groupName || payload.name || '');
        const targetDisplayMode = (payload.groupDisplayMode || cfg.displayMode) === 'separate' ? 'separate' : 'carousel';

        // If parent product wasn't grouped yet, promote it into this group cleanly
        if (!payload.groupId) {
          const origLabel = normalizeProductName(cfg.originalLabel || 'ORIGINAL') || 'ORIGINAL';
          const origColor = cfg.originalColorHex || pickNextDistinctColor([]);
          const origFullName = buildVariantFullName(targetGroupName, origLabel);
          await setDoc(
            doc(db, 'products', savedParentDocId),
            {
              name: origFullName,
              groupId: targetGroupId,
              groupName: targetGroupName,
              groupDisplayMode: targetDisplayMode,
              groupSyncPrice: true,
              priceException: false,
              variantLabel: origLabel,
              variantColorHex: origColor,
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );
        }

        // Reserve sequential numeric IDs for all new versions in ONE atomic transaction
        const statsRef = doc(db, 'stats', 'productCounter');
        const firstVerId = await runTransaction(db, async (tx) => {
          const statsSnap = await tx.get(statsRef);
          if (!statsSnap.exists()) {
            throw new Error("El contador de productos ('stats/productCounter') no existe.");
          }
          const currentNum = Number(statsSnap.data().productNumber) || 0;
          tx.update(statsRef, { productNumber: currentNum + inlineVersions.length });
          return currentNum + 1;
        });

        const verBatch = writeBatch(db);
        const versionImageTasks = [];

        for (let i = 0; i < inlineVersions.length; i++) {
          const ver = inlineVersions[i];
          const verNumId = firstVerId + i;
          const verDocId = String(verNumId);
          const verName = buildVariantFullName(targetGroupName, ver.label);
          const verPrice = Number.isFinite(Number(ver.price)) ? Number(ver.price) : payload.price;
          const verCost = Number.isFinite(Number(ver.cost)) ? Number(ver.cost) : payload.cost;
          const verInvs = Array.isArray(ver.inventories) ? ver.inventories : [];
          const verTotalStock = verInvs.reduce((acc, iq) => acc + toInt(iq.quantity), 0);

          const verDocPayload = {
            id: verNumId,
            name: verName,
            price: verPrice,
            cost: verCost,
            minQuantity: payload.minQuantity ?? 0,
            brandId: payload.brandId || null,
            groupId: targetGroupId,
            groupName: targetGroupName,
            groupDisplayMode: targetDisplayMode,
            groupSyncPrice: true,
            priceException: Boolean(ver.hasCustomPrice),
            variantLabel: normalizeProductName(ver.label || ''),
            variantColorHex: ver.colorHex || '',
            ...(parentImageFields && !ver.imageFile ? parentImageFields : {}),
            outOfStockSince: verTotalStock <= 0 ? serverTimestamp() : null,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };

          verBatch.set(doc(db, 'products', verDocId), verDocPayload);

          const verStockDiffs = [];
          for (const iq of verInvs) {
            const q = toInt(iq.quantity);
            if (q > 0) {
              const invName = inventories.find((inv) => inv.id === iq.inventoryId)?.name || iq.inventoryId;
              verStockDiffs.push({ inventoryId: iq.inventoryId, inventoryName: invName, before: 0, after: q });
              verBatch.update(doc(db, 'inventories', iq.inventoryId), {
                [`products.${verDocId}`]: { quantity: q },
                updatedAt: serverTimestamp(),
              });
            }
          }

          const verHistId = `inv_create_${verDocId}_${Date.now()}_${i}`;
          verBatch.set(doc(db, 'history', 'main', 'inventoryEdits', verHistId), {
            id: verHistId,
            type: 'product_create',
            productId: verDocId,
            productName: verName,
            changes: {
              name: { before: null, after: verName },
              price: { before: null, after: verPrice },
              cost: { before: null, after: verCost },
              ...(verStockDiffs.length ? { stock: verStockDiffs } : {}),
            },
            payload: verDocPayload,
            userId: user?.uid || null,
            createdAt: serverTimestamp(),
          });

          if (ver.imageFile) {
            versionImageTasks.push({ verDocId, file: ver.imageFile });
          }
        }

        await verBatch.commit();

        // Upload custom version photos (for versions that didn't reuse parent's image)
        for (const task of versionImageTasks) {
          try {
            const uploaded = await compressAndUploadProductImages([task.file], task.verDocId);
            await setDoc(
              doc(db, 'products', task.verDocId),
              {
                images: uploaded.full,
                thumbnailsWebp: uploaded.thumbsWebp,
                image: uploaded.full[0] || null,
                thumbnail: uploaded.thumbsWebp[0] || null,
                thumbnailWebp: uploaded.thumbsWebp[0] || null,
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
          } catch (verImgErr) {
            console.error(`Error uploading image for version ${task.verDocId}:`, verImgErr);
          }
        }
      }

      // Listeners globales actualizarán la UI
      savedOk = true;
      try {
        showNotification(
          inlineVersions.length > 0
            ? `Producto guardado con ${inlineVersions.length} versión${inlineVersions.length === 1 ? '' : 'es'} nueva${inlineVersions.length === 1 ? '' : 's'} en inventario.`
            : 'Producto guardado con éxito.',
          'success',
          5000
        );
      } catch (e) { }
    } catch (err) {
      console.error('Error guardando producto:', err);
      showNotification(err?.message || 'No se pudo guardar el producto. Tus cambios siguen abiertos.', 'error', 6000);
      throw err;
    } finally {
      setIsUpdating(false);
      if (savedOk) {
        setIsModalOpen(false);
        setProductToEdit(null);
      }
    }
  };

  // NUEVO: eliminar producto (producto + referencia en todos los inventarios)
  const handleDeleteProduct = async (productDocId) => {
    if (!productDocId) return;
    if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      showNotification('Sin conexión: necesitas internet para eliminar un producto.', 'error', 5000);
      return;
    }
    setIsUpdating(true);
    let deletedOk = false;
    try {
      // Use a per-product pending key + transaction to make delete idempotent
      const pendingKey = user?.uid ? `inventory:pending:product_delete:${productDocId}:${user.uid}` : `inventory:pending:product_delete:${productDocId}:anon`;
      let stored = null;
      try { stored = JSON.parse(localStorage.getItem(pendingKey) || 'null'); } catch (e) { stored = null; }
      const opId = stored?.opId || `inv_del_${productDocId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      try { localStorage.setItem(pendingKey, JSON.stringify({ opId, createdAt: Date.now() })); } catch (e) { }

      const prevProduct = productsMap[productDocId] || {};
      try {
        await runTransaction(db, async (tx) => {
          const histRef = doc(db, 'history', 'main', 'inventoryEdits', opId);
          const existing = await tx.get(histRef);
          if (existing.exists()) return; // already applied

          const prodRef = doc(db, 'products', productDocId);
          tx.delete(prodRef);

          for (const inv of inventories) {
            const invRef = doc(db, 'inventories', inv.id);
            tx.update(invRef, { [`products.${productDocId}`]: deleteField(), updatedAt: serverTimestamp() });
          }

          tx.set(histRef, {
            id: opId,
            type: 'product_delete',
            productId: productDocId,
            productName: prevProduct.name || '',
            snapshot: {
              id: prevProduct.id ?? null,
              name: prevProduct.name || '',
              price: Number(prevProduct.price) || 0,
              cost: Number(prevProduct.cost) || 0,
            },
            userId: user?.uid || null,
            createdAt: serverTimestamp()
          });
        });
      } finally {
        try { localStorage.removeItem(pendingKey); } catch (e) { }
      }
      deletedOk = true;
      showNotification('Producto eliminado correctamente.', 'success', 4000);
    } catch (err) {
      console.error('Error eliminando producto:', err);
      showNotification(err?.message || 'No se pudo eliminar el producto.', 'error');
    } finally {
      setIsUpdating(false);
      if (deletedOk) {
        setIsModalOpen(false);
        setProductToEdit(null);
      }
    }
  };

  // Crear nuevo inventario desde el modal (devuelve el objeto creado o null)
  const handleCreateInventory = async (inventoryName) => {
    if (!inventoryName || !String(inventoryName).trim()) return null;
    try {
      const normalized = normalizeName(inventoryName);
      // Verifica duplicados en Firestore buscando todos y comparando normalizados
      const snapAll = await getDocs(collection(db, 'inventories'));
      const existing = snapAll.docs.map(d => ({ id: d.id, ...d.data() })).find(d => normalizeName(d.name) === normalized);
      if (existing) return existing;

      const payload = { name: normalized, products: {}, updatedAt: serverTimestamp() };
      const ref = await addDoc(collection(db, 'inventories'), payload);
      return { id: ref.id, ...payload };
    } catch (err) {
      console.error('Error creando inventario:', err);
      showNotification(err?.message || 'No se pudo crear el inventario', 'error');
      return null;
    }
  };

  // Crear nueva marca desde el modal (devuelve el objeto creado o null)
  const handleCreateBrand = async (brandName) => {
    if (!brandName || !String(brandName).trim()) return null;
    try {
      const normalized = normalizeName(brandName);
      const snapAll = await getDocs(collection(db, 'brands'));
      const existing = snapAll.docs.map(d => ({ id: d.id, ...d.data() })).find(d => normalizeName(d.name) === normalized);
      if (existing) return existing;

      const payload = { name: normalized };
      const ref = await addDoc(collection(db, 'brands'), payload);
      return { id: ref.id, ...payload };
    } catch (err) {
      console.error('Error creando marca:', err);
      showNotification(err?.message || 'No se pudo crear la marca', 'error');
      return null;
    }
  };

  const sortedInventories = useMemo(
    () => [...inventories].sort((a, b) => a.id.localeCompare(b.id)),
    [inventories]
  );

  const brandsById = useMemo(() => {
    const map = new Map();
    for (const b of brands || []) map.set(b.id, b);
    return map;
  }, [brands]);

  const totalInventory = useMemo(() => {
    const productsAgg = Object.create(null);
    for (const inv of inventories) {
      const invProds = inv.products || {};
      for (const productDocId in invProds) {
        const q = Number(invProds[productDocId]?.quantity) || 0;
        productsAgg[productDocId] = { quantity: (productsAgg[productDocId]?.quantity || 0) + q };
      }
    }
    return { id: 'total', name: 'Total', products: productsAgg };
  }, [inventories]);

  const displayInventories = useMemo(
    () => [totalInventory, ...sortedInventories],
    [totalInventory, sortedInventories]
  );
  const selectedInventory = useMemo(
    () => displayInventories.find(inv => inv.id === selectedInventoryId),
    [displayInventories, selectedInventoryId]
  );

  // Prepare products array for searcher (include docId)
  const productsArray = React.useMemo(() => {
    return Object.keys(productsMap || {}).map(docId => ({ ...(productsMap[docId] || {}), docId }));
  }, [productsMap]);

  // createSearcher pre-processes items for fuzzy search; rebuild when productsArray changes
  const productSearcher = React.useMemo(() => createSearcher(productsArray || [], { keys: ['name', 'id', 'docId', 'variantLabel', 'groupName'], nameKey: 'name', maxResults: 2000, minScore: 22 }), [productsArray]);

  const filteredAndSortedKeys = React.useMemo(() => {
    const stockQty = (docId) => Number(selectedInventory?.products?.[docId]?.quantity) || 0;

    const passesFilters = (docId) => {
      const product = productsMap[docId];
      if (!product) return false;
      if (filters.noPhoto && hasProductPhoto(product)) return false;
      if (filters.needsRestock && !product.needsRestock) return false;
      if (filters.groupFilter === 'ungrouped' && product.groupId) return false;
      if (filters.groupFilter === 'grouped' && !product.groupId) return false;
      if (filters.brandId && filters.brandId !== 'all' && product.brandId !== filters.brandId) return false;
      const qty = stockQty(docId);
      if (filters.stockZero && qty !== 0) return false;
      if (filters.stockLow && !(qty > 0 && qty <= LOW_STOCK_MAX)) return false;
      if (filters.withStock && qty <= 0) return false;
      return true;
    };

    let keys;
    const term = String(searchTerm || '').trim();
    if (term) {
      if (exactSearch) {
        keys = Object.keys(productsMap).filter((docId) =>
          matchesExactInventoryQuery(productsMap[docId], term)
        );
      } else {
        try {
          const results = productSearcher.search(term, { maxResults: 2000, minScore: 22 });
          const seen = new Set();
          keys = [];
          for (const r of results) {
            const k = r.item?.docId || String(r.item?.id || '');
            if (!k || seen.has(k)) continue;
            seen.add(k);
            keys.push(k);
          }
        } catch {
          keys = Object.keys(productsMap).filter((productDocId) =>
            (productsMap[productDocId]?.name || '').toLowerCase().includes(term.toLowerCase())
          );
        }
      }
    } else {
      keys = Object.keys(productsMap);
    }

    keys = keys.filter(passesFilters);

    const sortBy = filters.sortBy || 'id';
    const cmpId = (a, b) => (productsMap[a]?.id ?? 0) - (productsMap[b]?.id ?? 0);
    const nameOf = (id) => String(productsMap[id]?.name || '').toLocaleLowerCase('es');
    const priceOf = (id) => Number(productsMap[id]?.price);
    const salesOf = (id) => Number(salesCounts[id]) || 0;

    if (!term || sortBy !== 'id' || exactSearch) {
      keys = [...keys];
      keys.sort((a, b) => {
        switch (sortBy) {
          case 'name-asc': return nameOf(a).localeCompare(nameOf(b), 'es') || cmpId(a, b);
          case 'name-desc': return nameOf(b).localeCompare(nameOf(a), 'es') || cmpId(a, b);
          case 'price-asc': {
            const pa = priceOf(a); const pb = priceOf(b);
            const na = Number.isFinite(pa); const nb = Number.isFinite(pb);
            if (na !== nb) return na ? -1 : 1;
            return (pa - pb) || cmpId(a, b);
          }
          case 'price-desc': {
            const pa = priceOf(a); const pb = priceOf(b);
            const na = Number.isFinite(pa); const nb = Number.isFinite(pb);
            if (na !== nb) return na ? -1 : 1;
            return (pb - pa) || cmpId(a, b);
          }
          case 'stock-asc': return (stockQty(a) - stockQty(b)) || cmpId(a, b);
          case 'stock-desc': return (stockQty(b) - stockQty(a)) || cmpId(a, b);
          case 'sales-desc': {
            const sa = salesOf(a); const sb = salesOf(b);
            if (sa !== sb) return sb - sa;
            if ((sa === 0) !== (sb === 0)) return sa === 0 ? 1 : -1;
            return cmpId(a, b);
          }
          case 'sales-asc': {
            const sa = salesOf(a); const sb = salesOf(b);
            if (sa !== sb) return sa - sb;
            return cmpId(a, b);
          }
          default:
            return cmpId(a, b);
        }
      });
    }

    // Keep members of the same variant group naturally contiguous (both browsing AND searching!)
    if (sortBy === 'id' || sortBy === 'name-asc' || sortBy === 'name-desc') {
      const membersByGroup = new Map();
      for (const k of keys) {
        const gid = productsMap[k]?.groupId;
        if (!gid) continue;
        if (!membersByGroup.has(gid)) membersByGroup.set(gid, []);
        membersByGroup.get(gid).push(k);
      }
      membersByGroup.forEach((arr) => {
        arr.sort((a, b) =>
          compareVariantLabels(
            productsMap[a]?.variantLabel || productsMap[a]?.name,
            productsMap[b]?.variantLabel || productsMap[b]?.name
          )
        );
      });
      const emitted = new Set();
      const clustered = [];
      for (const k of keys) {
        const gid = productsMap[k]?.groupId;
        if (!gid) {
          clustered.push(k);
        } else if (!emitted.has(gid)) {
          emitted.add(gid);
          clustered.push(...(membersByGroup.get(gid) || [k]));
        }
      }
      return clustered;
    }

    return keys;
  }, [searchTerm, exactSearch, productsMap, productSearcher, filters, selectedInventory, salesCounts]);

  const activeFilterCount = countActiveFilters(filters);
  const showSalesUnits = filters.sortBy === 'sales-desc' || filters.sortBy === 'sales-asc';

  const restockCount = React.useMemo(
    () => Object.values(productsMap || {}).filter((p) => p?.needsRestock === true).length,
    [productsMap]
  );

  const toggleSelectId = (docId) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(docId)) next.delete(docId);
      else next.add(docId);
      return next;
    });
  };

  const handleToggleSelectMode = () => {
    setSelectMode((prev) => {
      if (prev) {
        setSelectedIds(new Set());
        return false;
      }
      setActiveView('products');
      setExactSearch(true);
      updateFilters((f) => (f.needsRestock ? { ...f, needsRestock: false } : f));
      return true;
    });
  };

  const handleSelectAllFiltered = () => {
    setSelectedIds(new Set(filteredAndSortedKeys));
  };

  const handleOpenGroupFromSelection = () => {
    const picked = Array.from(selectedIds)
      .map((docId) => (productsMap[docId] ? { ...productsMap[docId], docId } : null))
      .filter(Boolean);
    if (picked.length < 2 && productGroups.length === 0) {
      showNotification('Selecciona al menos 2 productos para crear un grupo de variantes.', 'info', 3500);
      return;
    }
    if (picked.length === 0) {
      showNotification('Selecciona al menos un producto primero.', 'info', 3000);
      return;
    }
    setGroupModal({ open: true, products: picked, existingGroup: null });
  };

  const handleUngroupSelection = async () => {
    const groupedIds = Array.from(selectedIds).filter((id) => Boolean(productsMap[id]?.groupId));
    if (groupedIds.length === 0) {
      showNotification('Ninguno de los productos seleccionados pertenece a un grupo.', 'info', 3000);
      return;
    }
    if (!window.confirm(`¿Separar ${groupedIds.length} producto(s) de su grupo?\n\nCada producto conservará su nombre completo pero dejará de estar ligado al grupo.`)) return;
    try {
      await ungroupProductsBatch({ db, docIds: groupedIds, productsMap });
      setSelectedIds(new Set());
      showNotification(`${groupedIds.length} producto(s) separados con su nombre completo.`, 'success', 3200);
    } catch (err) {
      showNotification(err?.message || 'No se pudo desagrupar.', 'error', 4000);
    }
  };

  const filteredGroups = React.useMemo(() => {
    const q = String(searchTerm || '').trim().toLowerCase();
    if (!q) return productGroups;
    return productGroups.filter((g) => {
      if (String(g.groupName || '').toLowerCase().includes(q)) return true;
      return (g.members || []).some((m) =>
        String(m.name || '').toLowerCase().includes(q) ||
        String(m.variantLabel || '').toLowerCase().includes(q) ||
        String(m.id ?? '').includes(q)
      );
    });
  }, [productGroups, searchTerm]);

  const toggleGroupExpand = (gid) => {
    setExpandedGroupIds((prev) => {
      const next = new Set(prev);
      if (next.has(gid)) next.delete(gid);
      else next.add(gid);
      return next;
    });
  };

  const handleToggleRestock = async (productDocId) => {
    if (!productDocId || togglingRestockId) return;
    if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      showNotification('Sin conexión: necesitas internet para marcar productos por traer.', 'error', 4000);
      return;
    }
    const product = productsMap[productDocId];
    if (!product) return;
    const nextVal = !product.needsRestock;
    setTogglingRestockId(productDocId);
    try {
      await toggleProductNeedsRestock({ db, user, productDocId, nextValue: nextVal });
      showNotification(
        nextVal ? `"${product.name}" añadido a Por traer.` : `"${product.name}" quitado de Por traer.`,
        'success',
        2600
      );
    } catch (err) {
      console.error('Error toggling needsRestock:', err);
      showNotification(err?.message || 'No se pudo actualizar Por traer.', 'error', 4000);
    } finally {
      setTogglingRestockId(null);
    }
  };

  const handleCopyRestockList = async () => {
    const items = filteredAndSortedKeys
      .map((docId) => {
        const p = productsMap[docId];
        if (!p || !p.needsRestock) return null;
        const qty = Number(selectedInventory?.products?.[docId]?.quantity) || 0;
        return { id: p.id, name: p.name, stock: qty, restockNote: p.restockNote || '' };
      })
      .filter(Boolean);
    if (!items.length) {
      showNotification('No hay productos marcados por traer en esta vista.', 'error', 3000);
      return;
    }
    const text = formatRestockClipboardList(items);
    try {
      await navigator.clipboard.writeText(text);
      showNotification(`Lista copiada (${items.length} producto${items.length === 1 ? '' : 's'}).`, 'success', 3000);
    } catch {
      showNotification('No se pudo copiar al portapapeles.', 'error', 3500);
    }
  };

  const emptyListMessage = React.useMemo(() => {
    if (searchTerm) return `No se encontraron productos que coincidan con "${searchTerm}".`;
    const bits = [];
    if (filters.needsRestock) bits.push('marcado por traer');
    if (filters.groupFilter === 'ungrouped') bits.push('sin agrupar');
    if (filters.groupFilter === 'grouped') bits.push('en grupo de variantes');
    if (filters.noPhoto) bits.push('sin foto');
    if (filters.stockZero) bits.push('en cero');
    if (filters.stockLow) bits.push('con stock bajo');
    if (filters.withStock) bits.push('con stock');
    if (filters.brandId && filters.brandId !== 'all') {
      const brandName = brands.find((b) => b.id === filters.brandId)?.name;
      if (brandName) bits.push(`de marca ${brandName}`);
    }
    if (bits.length) return `Ningún producto ${bits.join(', ')} en este inventario.`;
    return 'No hay productos en el sistema.';
  }, [searchTerm, filters, brands]);

  return (
    <>
      {notification.message && (
        <div
          className={`app-toast app-toast-fixed ${notification.type}`}
          data-icon={notification.type === 'success' ? '✓' : notification.type === 'error' ? '✕' : 'ℹ'}
          role="status"
          aria-live="polite"
        >
          {notification.message}
        </div>
      )}
      <section className="inventory-page">
        <header>
          <h1>Inventario de Productos</h1>
          <p className="muted">Consulta y gestiona los productos disponibles.</p>
        </header>

        {loading && <article aria-busy="true">Cargando...</article>}

        {!loading && (
          <div>
            <div className="inventory-controls">
              <div className="inventory-controls-row">
                <div className="inv-search-wrap">
                  <ProductSearchBar searchTerm={searchTerm} onSearchChange={setSearchTerm} />
                  <button
                    type="button"
                    className={`inv-exact-toggle${exactSearch ? ' active' : ''}`}
                    aria-pressed={exactSearch}
                    onClick={() => setExactSearch((v) => !v)}
                    title='Búsqueda precisa por palabra exacta (ej. "esmalte t" trae solo T 001, T 022 y NO TOP COAT)'
                  >
                    {exactSearch ? '✓ Exacta' : 'Exacta'}
                  </button>
                </div>
                <div className="inventory-controls-actions">
                  <button
                    type="button"
                    className={`inv-group-toggle outline secondary${selectMode ? ' active' : ''}`}
                    aria-pressed={selectMode}
                    onClick={handleToggleSelectMode}
                    title="Seleccionar varios productos para agruparlos como variantes"
                  >
                    Agrupar
                    {productGroups.length > 0 && !selectMode && (
                      <span className="inv-group-count-badge">{productGroups.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`inv-restock-toggle outline secondary${filters.needsRestock ? ' active' : ''}`}
                    aria-pressed={filters.needsRestock}
                    onClick={() => toggleChip('needsRestock')}
                    title="Ver productos marcados como pendientes por traer"
                  >
                    Por traer
                    {restockCount > 0 && (
                      <span className="inv-restock-badge">{restockCount}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`inv-filters-toggle outline secondary${filtersOpen ? ' active' : ''}`}
                    aria-expanded={filtersOpen}
                    aria-controls="inventory-filters-panel"
                    onClick={() => setFiltersOpen((open) => !open)}
                  >
                    Filtros
                    {activeFilterCount > 0 && (
                      <span className="inv-filters-badge" aria-label={`${activeFilterCount} filtros activos`}>{activeFilterCount}</span>
                    )}
                  </button>
                </div>
              </div>

              {selectMode && (
                <div className="inv-select-bar">
                  <div className="inv-select-bar-info">
                    <strong>Modo agrupar variantes:</strong> {selectedIds.size} seleccionado{selectedIds.size === 1 ? '' : 's'}
                    {exactSearch && (
                      <small style={{ display: 'block', opacity: 0.78, fontSize: '0.75rem' }}>
                        Búsqueda exacta activa (ej. &ldquo;esmalte t&rdquo; trae solo letras T sueltas, sin &ldquo;TOP COAT&rdquo;).
                      </small>
                    )}
                  </div>
                  <div className="inv-select-bar-actions">
                    <button
                      type="button"
                      className="inv-sel-btn"
                      onClick={handleSelectAllFiltered}
                      disabled={filteredAndSortedKeys.length === 0}
                    >
                      Sel. filtrados ({filteredAndSortedKeys.length})
                    </button>
                    {selectedIds.size > 0 && (
                      <button
                        type="button"
                        className="inv-sel-btn"
                        onClick={() => setSelectedIds(new Set())}
                      >
                        Limpiar
                      </button>
                    )}
                    {productGroups.length > 0 && (
                      <button
                        type="button"
                        className="inv-sel-btn"
                        onClick={() => { setSelectMode(false); setActiveView('groups'); }}
                      >
                        Ver grupos ({productGroups.length})
                      </button>
                    )}
                    <button
                      type="button"
                      className="inv-sel-btn primary"
                      disabled={selectedIds.size === 0}
                      onClick={handleOpenGroupFromSelection}
                    >
                      Agrupar ({selectedIds.size})
                    </button>
                    {Array.from(selectedIds).some((id) => productsMap[id]?.groupId) && (
                      <button
                        type="button"
                        className="inv-sel-btn danger"
                        onClick={handleUngroupSelection}
                      >
                        Desagrupar
                      </button>
                    )}
                  </div>
                </div>
              )}

              {filters.needsRestock && (
                <div className="inv-restock-banner">
                  <span>
                    <strong>Lista por traer:</strong> {filteredAndSortedKeys.length} producto{filteredAndSortedKeys.length === 1 ? '' : 's'} en esta vista
                    {restockCount !== filteredAndSortedKeys.length ? ` (${restockCount} total)` : ''}.
                  </span>
                  <div className="inv-restock-banner-actions">
                    <button
                      type="button"
                      className="inv-restock-copy-btn"
                      onClick={handleCopyRestockList}
                      disabled={filteredAndSortedKeys.length === 0}
                    >
                      Copiar lista
                    </button>
                    <button
                      type="button"
                      className="inv-restock-exit-btn"
                      onClick={() => toggleChip('needsRestock')}
                    >
                      Ver todos
                    </button>
                  </div>
                </div>
              )}

              {filtersOpen && (
                <div id="inventory-filters-panel" className="inv-filters-panel" role="region" aria-label="Filtros de inventario">
                  <div className="inv-filters-chips" role="group" aria-label="Filtros rápidos">
                    <button type="button" className={`inv-chip${filters.needsRestock ? ' active' : ''}`} aria-pressed={filters.needsRestock} onClick={() => toggleChip('needsRestock')}>
                      Por traer{restockCount > 0 ? ` (${restockCount})` : ''}
                    </button>
                    <button type="button" className={`inv-chip${filters.noPhoto ? ' active' : ''}`} aria-pressed={filters.noPhoto} onClick={() => toggleChip('noPhoto')}>Sin foto</button>
                    <button type="button" className={`inv-chip${filters.stockZero ? ' active' : ''}`} aria-pressed={filters.stockZero} onClick={() => toggleChip('stockZero')}>Stock en cero</button>
                    <button type="button" className={`inv-chip${filters.stockLow ? ' active' : ''}`} aria-pressed={filters.stockLow} onClick={() => toggleChip('stockLow')}>Stock bajo</button>
                    <button type="button" className={`inv-chip${filters.withStock ? ' active' : ''}`} aria-pressed={filters.withStock} onClick={() => toggleChip('withStock')}>Con stock</button>
                    <button
                      type="button"
                      className={`inv-chip${filters.groupFilter === 'ungrouped' ? ' active' : ''}`}
                      aria-pressed={filters.groupFilter === 'ungrouped'}
                      onClick={() => updateFilters((prev) => ({ ...prev, groupFilter: prev.groupFilter === 'ungrouped' ? 'all' : 'ungrouped' }))}
                    >
                      Sin agrupar
                    </button>
                    <button
                      type="button"
                      className={`inv-chip${filters.groupFilter === 'grouped' ? ' active' : ''}`}
                      aria-pressed={filters.groupFilter === 'grouped'}
                      onClick={() => updateFilters((prev) => ({ ...prev, groupFilter: prev.groupFilter === 'grouped' ? 'all' : 'grouped' }))}
                    >
                      En grupo ({productGroups.length})
                    </button>
                    {productGroups.length > 0 && (
                      <button
                        type="button"
                        className="inv-chip"
                        onClick={() => setActiveView('groups')}
                      >
                        Ver grupos ({productGroups.length}) →
                      </button>
                    )}
                  </div>

                  <div className="inv-filters-fields">
                    <label className="inv-filter-field">
                      <span>Marca</span>
                      <select
                        value={filters.brandId}
                        onChange={(e) => updateFilters({ brandId: e.target.value })}
                      >
                        <option value="all">Todas</option>
                        {brands.map((b) => (
                          <option key={b.id} value={b.id}>{b.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="inv-filter-field">
                      <span>Ordenar</span>
                      <select
                        value={filters.sortBy}
                        onChange={(e) => updateFilters({ sortBy: e.target.value })}
                      >
                        <option value="id">ID</option>
                        <option value="name-asc">Nombre A–Z</option>
                        <option value="name-desc">Nombre Z–A</option>
                        <option value="price-asc">Precio menor</option>
                        <option value="price-desc">Precio mayor</option>
                        <option value="stock-asc">Stock menor</option>
                        <option value="stock-desc">Stock mayor</option>
                        <option value="sales-desc">Más vendidos</option>
                        <option value="sales-asc">Menos vendidos</option>
                      </select>
                    </label>
                    <label className="inv-filter-field">
                      <span>Ventas</span>
                      <select
                        value={String(filters.salesPeriod)}
                        onChange={(e) => updateFilters({ salesPeriod: Number(e.target.value) })}
                      >
                        <option value="30">30 días</option>
                        <option value="90">90 días</option>
                      </select>
                    </label>
                  </div>

                  <div className="inv-filters-footer">
                    {salesLoading && <span className="inv-filters-hint">Cargando ventas…</span>}
                    {!salesLoading && showSalesUnits && (
                      <span className="inv-filters-hint">Unidades vendidas en el periodo elegido</span>
                    )}
                    <button type="button" className="inv-filters-clear outline secondary" onClick={clearFilters} disabled={activeFilterCount === 0}>
                      Limpiar
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="inv-view-bar">
              <div className="inv-view-switcher" role="tablist" aria-label="Vista de inventario">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === 'products'}
                  className={`inv-view-tab${activeView === 'products' ? ' active' : ''}`}
                  onClick={() => setActiveView('products')}
                >
                  Productos ({filteredAndSortedKeys.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === 'groups'}
                  className={`inv-view-tab${activeView === 'groups' ? ' active' : ''}`}
                  onClick={() => setActiveView('groups')}
                >
                  Grupos de variantes ({productGroups.length})
                </button>
              </div>
              {activeView === 'groups' && (
                <button
                  type="button"
                  className="inv-new-group-cta"
                  onClick={() => {
                    setActiveView('products');
                    setSelectMode(true);
                  }}
                >
                  + Seleccionar productos para agrupar
                </button>
              )}
            </div>

            {activeView === 'groups' ? (
              <article className="inv-groups-article">
                <div className="inv-groups-article-head">
                  <div>
                    <h2>Grupos de variantes</h2>
                    <p className="muted" style={{ margin: 0, fontSize: '0.86rem' }}>
                      Edita precios/costos por grupo, marca excepciones individuales o elige cómo se muestran en el catálogo público.
                    </p>
                  </div>
                </div>

                {filteredGroups.length === 0 ? (
                  <div className="inv-groups-empty">
                    {productGroups.length === 0
                      ? 'Todavía no tienes grupos creados. Usa el botón "Agrupar" para seleccionar varios productos (ej. tonos de esmalte) y unirlos.'
                      : `No hay grupos que coincidan con "${searchTerm}".`}
                  </div>
                ) : (
                  <div className="inv-groups-grid">
                    {filteredGroups.map((g) => {
                      const isExpanded = expandedGroupIds.has(g.groupId);
                      const swatches = (g.members || []).map((m) => m.variantColorHex).filter(Boolean);
                      const repThumb = (g.members || []).find((m) => m.thumbnailWebp || m.thumbnail || m.image);
                      const thumbUrl = repThumb?.thumbnailWebp || repThumb?.thumbnail || repThumb?.image || '';
                      return (
                        <div key={g.groupId} className="inv-grp-panel">
                          <div className="inv-grp-panel-top">
                            <div className="inv-grp-thumb">
                              {thumbUrl ? <img src={thumbUrl} alt="" loading="lazy" /> : <span>?</span>}
                            </div>
                            <div className="inv-grp-info">
                              <div className="inv-grp-title-row">
                                <strong>{g.groupName}</strong>
                                <span className={`inv-group-mode-tag${g.groupDisplayMode === 'separate' ? ' sep' : ''}`}>
                                  {g.groupDisplayMode === 'separate' ? 'Separado en catálogo' : 'Carrusel en catálogo'}
                                </span>
                                {g.exceptionsCount > 0 && (
                                  <span className="inv-group-exc-tag">
                                    🔒 {g.exceptionsCount} excepción{g.exceptionsCount === 1 ? '' : 'es'}
                                  </span>
                                )}
                              </div>
                              <div className="inv-grp-meta">
                                <span>{g.memberCount} variantes</span>
                                <span>· {g.availableCount} con stock ({g.totalStock} uds)</span>
                                <span>
                                  · {g.minPrice === g.maxPrice
                                    ? `$${g.minPrice.toFixed(2)}`
                                    : `$${g.minPrice.toFixed(2)} – $${g.maxPrice.toFixed(2)}`}
                                </span>
                              </div>
                              {swatches.length > 0 && (
                                <div className="inv-grp-swatches">
                                  {swatches.slice(0, 10).map((hex, i) => (
                                    <span key={`${hex}-${i}`} className="inv-var-dot" style={{ backgroundColor: hex }} />
                                  ))}
                                  {swatches.length > 10 && <small>+{swatches.length - 10}</small>}
                                </div>
                              )}
                            </div>

                            <div className="inv-grp-actions">
                              <button
                                type="button"
                                className="inv-sel-btn primary"
                                onClick={() => setGroupModal({ open: true, products: [], existingGroup: g })}
                              >
                                Editar grupo / precios
                              </button>
                              <button
                                type="button"
                                className="inv-sel-btn"
                                onClick={() => toggleGroupExpand(g.groupId)}
                              >
                                {isExpanded ? 'Ocultar variantes' : `Ver variantes (${g.memberCount})`}
                              </button>
                            </div>
                          </div>

                          {isExpanded && (
                            <div className="inv-grp-members-list">
                              {(g.members || []).map((m) => {
                                const docId = m.docId || String(m.id);
                                const stockInSelected = Number(selectedInventory?.products?.[docId]?.quantity) || 0;
                                return (
                                  <div key={docId} className="inv-grp-member-row">
                                    <div className="inv-gm-left">
                                      {m.variantColorHex && (
                                        <span className="inv-var-dot" style={{ backgroundColor: m.variantColorHex }} />
                                      )}
                                      <strong>{m.variantLabel || m.name}</strong>
                                      <small>#{m.id ?? docId}</small>
                                      {m.priceException && <span className="inv-gm-exc">🔒 Propio</span>}
                                    </div>
                                    <div className="inv-gm-right">
                                      <span>Stock: <strong>{stockInSelected}</strong></span>
                                      <span>Costo: ${Number(m.cost || 0).toFixed(2)}</span>
                                      <span>Precio: <strong>${Number(m.price || 0).toFixed(2)}</strong></span>
                                      {canQuickEditStock && (
                                        <button
                                          type="button"
                                          className="inv-gm-btn"
                                          title="Ajuste rápido de stock"
                                          onClick={() => setQuickStockProduct({ ...m, docId })}
                                        >
                                          ±
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        className="inv-gm-btn"
                                        onClick={() => handleEditClick(docId)}
                                      >
                                        Editar
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            ) : (
            <>
            <nav className="inventory-nav-wrap">
              <ul className="inventory-nav">
                {displayInventories.map(inventory => (
                  <li key={inventory.id}>
                    <a
                      href="#!"
                      onClick={(e) => { e.preventDefault(); handleInventoryChange(inventory.id); }}
                      className={`inventory-tab ${selectedInventoryId === inventory.id ? 'active' : ''}`}
                      aria-current={selectedInventoryId === inventory.id ? 'page' : undefined}
                    >
                      {inventory.name || inventory.id}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>

            {selectedInventory && (
              <article key={selectedInventory.id} className="inv-list-article">
                <div className="inv-list-article-head">
                  <h2 style={{ textTransform: 'capitalize' }}>{selectedInventory.name || selectedInventory.id}</h2>
                  <span className="inv-list-count-chip">
                    {filteredAndSortedKeys.length.toLocaleString('es-VE')} {filteredAndSortedKeys.length === 1 ? 'prod.' : 'prods.'}
                  </span>
                </div>
                {filteredAndSortedKeys.length === 0 ? (
                  <p>{emptyListMessage}</p>
                ) : (
                  <div className="inventory-lps" style={{ width: '100%' }}>
                    <List
                      className="rw-outer"
                      height={isMobileList ? mobileListHeight : 600}
                      itemCount={filteredAndSortedKeys.length}
                      itemSize={isMobileList ? 136 : 78}
                      width={'100%'}
                    >
                      {({ index, style }) => {
                        const productDocId = filteredAndSortedKeys[index];
                        const productInfo = productsMap[productDocId];
                        const inventoryProductData = selectedInventory?.products?.[productDocId];
                        const quantity = Number(inventoryProductData?.quantity) || 0;
                        const lowStock = quantity > 0 && quantity <= 3;
                        const brand = productInfo?.brandId ? brandsById.get(productInfo.brandId) : null;
                        const imgFields = extractProductImageFields(productInfo);
                        const priceLabel = productInfo?.price != null ? `$${Number(productInfo.price).toFixed(2)}` : 'N/A';
                        const isRestock = productInfo?.needsRestock === true;
                        const isSelected = selectMode && selectedIds.has(productDocId);
                        const hasLeftAction = selectMode || canQuickEditStock;
                        const groupObj = productInfo?.groupId ? productGroupsMap?.[productInfo.groupId] : null;
                        const prevDocId = index > 0 ? filteredAndSortedKeys[index - 1] : null;
                        const nextDocId = index < filteredAndSortedKeys.length - 1 ? filteredAndSortedKeys[index + 1] : null;
                        const samePrevGroup = Boolean(productInfo?.groupId && prevDocId && productsMap[prevDocId]?.groupId === productInfo.groupId);
                        const sameNextGroup = Boolean(productInfo?.groupId && nextDocId && productsMap[nextDocId]?.groupId === productInfo.groupId);
                        const grpPosClass = groupObj
                          ? (samePrevGroup && sameNextGroup
                              ? ' inv-grp-member inv-grp-mid'
                              : !samePrevGroup && sameNextGroup
                                ? ' inv-grp-member inv-grp-first'
                                : samePrevGroup && !sameNextGroup
                                  ? ' inv-grp-member inv-grp-last'
                                  : ' inv-grp-member inv-grp-single')
                          : '';

                        return (
                          <div key={productDocId} style={style}>
                            <div
                              className={`lps-row inv-product-row${hasLeftAction ? ' has-left-action' : ''}${quantity === 0 ? ' out' : ''}${lowStock ? ' low-stock' : ''}${isRestock ? ' inv-row-restock' : ''}${isSelected ? ' inv-row-selected' : ''}${grpPosClass}`}
                              role="article"
                              aria-label={productInfo?.name || 'Producto'}
                              onClick={() => {
                                if (selectMode) {
                                  toggleSelectId(productDocId);
                                } else {
                                  handleEditClick(productDocId);
                                }
                              }}
                              style={{ cursor: 'pointer' }}
                            >
                              {selectMode ? (
                                <div className="inv-left-action" onClick={(e) => e.stopPropagation()}>
                                  <input
                                    type="checkbox"
                                    className="inv-select-checkbox"
                                    checked={isSelected}
                                    onChange={() => toggleSelectId(productDocId)}
                                    aria-label={`Seleccionar ${productInfo?.name || ''}`}
                                  />
                                </div>
                              ) : (canQuickEditStock && (
                                <div className="inv-left-action">
                                  <button
                                    type="button"
                                    className="row-qstock-btn"
                                    title={`Ajustar stock rápido de ${productInfo?.name || ''}`}
                                    aria-label={`Ajustar stock rápido de ${productInfo?.name || ''}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setQuickStockProduct({ ...(productInfo || {}), docId: productDocId });
                                    }}
                                  >
                                    ±
                                  </button>
                                </div>
                              ))}

                              <div className="lps-thumb">
                                {imgFields ? (() => {
                                  const thumbUrl = imgFields.thumbnailWebp || imgFields.thumbnail || imgFields.image;
                                  const fullUrl = imgFields.image || thumbUrl;
                                  return (
                                    <img
                                      src={thumbUrl}
                                      srcSet={(thumbUrl ? thumbUrl + ' 300w, ' : '') + (fullUrl ? fullUrl + ' 1080w' : '')}
                                      sizes="(max-width:600px) 120px, 54px"
                                      width={54}
                                      height={54}
                                      alt={productInfo?.name || ''}
                                      loading="lazy"
                                      style={{ cursor: 'zoom-in' }}
                                      onClick={(e) => { e.stopPropagation(); setViewerSrc(fullUrl); setViewerOpen(true); }}
                                      onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }}
                                    />
                                  );
                                })() : (
                                  <span className="lps-thumb-ph" aria-hidden="true">?</span>
                                )}
                              </div>

                              <div className="inv-info">
                                <span className="lps-name">{productInfo?.name || 'N/A'}</span>
                                <div className="inv-meta">
                                  <span className="lps-stock">
                                    {quantity === 0 ? 'Sin stock' : `Stock: ${quantity}`}
                                  </span>
                                  <span className="lps-id">ID {productInfo?.id ?? 'N/A'}</span>
                                  {groupObj && (
                                    <button
                                      type="button"
                                      className="inv-variant-pill"
                                      title={`Grupo: ${groupObj.groupName} (${groupObj.memberCount} variantes) · Clic para editar grupo`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setGroupModal({ open: true, products: [], existingGroup: groupObj });
                                      }}
                                    >
                                      {productInfo?.variantColorHex && (
                                        <span
                                          className="inv-var-dot"
                                          style={{ backgroundColor: productInfo.variantColorHex }}
                                          aria-hidden="true"
                                        />
                                      )}
                                      {productInfo?.variantLabel || 'Variante'}
                                      {productInfo?.priceException ? ' 🔒' : ''}
                                    </button>
                                  )}
                                  {isRestock && (
                                    <span className="inv-restock-pill">Por traer</span>
                                  )}
                                  {showSalesUnits && (
                                    <span className="lps-sales">{salesCounts[productDocId] || 0} uds</span>
                                  )}
                                </div>
                              </div>

                              <div className="inv-price-col">
                                <span className="lps-price">{priceLabel}</span>
                                {brand?.name && (
                                  <span className="inv-brand-sub" title={brand.name}>
                                    {brand.name}
                                  </span>
                                )}
                              </div>

                              <div className="inv-right-actions">
                                <button
                                  type="button"
                                  disabled={togglingRestockId === productDocId}
                                  onClick={(e) => { e.stopPropagation(); handleToggleRestock(productDocId); }}
                                  className={`row-restock-btn${isRestock ? ' active' : ''}`}
                                  title={isRestock ? 'Quitar de Por traer' : 'Marcar como Por traer'}
                                  aria-label={isRestock ? `Quitar ${productInfo?.name || ''} de Por traer` : `Marcar ${productInfo?.name || ''} como Por traer`}
                                >
                                  <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill={isRestock ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
                                  </svg>
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => { e.stopPropagation(); handleEditClick(productDocId); }}
                                  className="outline secondary row-edit-btn"
                                  title={`Editar ${productInfo?.name || ''}`}
                                  aria-label={`Editar ${productInfo?.name || ''}`}
                                >
                                  <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      }}
                    </List>
                  </div>
                )}
              </article>
            )}
            </>
            )}
          </div>
        )}
      </section>

      <AddProductButton onClick={() => setIsModalOpen(true)} />
      <NewModalAddProductModal
        isOpen={isModalOpen}
        onClose={handleCloseModal}
        onAddProduct={handleAddProduct}
        onDeleteProduct={handleDeleteProduct}
        inventories={sortedInventories}
        brands={brands}
        loading={isUpdating}
        onCreateInventory={handleCreateInventory}
        onCreateBrand={handleCreateBrand}
        productToEdit={productToEdit}
        appSettings={settings}
        productGroups={productGroups}
      />
      <ImageViewerModal isOpen={viewerOpen} src={viewerSrc} onClose={() => { setViewerOpen(false); setViewerSrc(null); }} />
      <VariantGroupModal
        isOpen={groupModal.open}
        onClose={() => setGroupModal({ open: false, products: [], existingGroup: null })}
        selectedProducts={groupModal.products}
        existingGroup={groupModal.existingGroup}
        allGroups={productGroups}
        productsMap={productsMap}
        db={db}
        user={user}
        isOnline={isOnline}
        onSaved={(res) => {
          setSelectedIds(new Set());
          setSelectMode(false);
          if (res?.dissolved) {
            showNotification(`Grupo "${res.groupName}" separado (${res.count} productos con nombre completo).`, 'success', 3500);
          } else {
            showNotification(`Grupo "${res.groupName}" guardado (${res.count} variantes).`, 'success', 3500);
          }
        }}
        onError={(msg) => showNotification(msg, 'error', 4500)}
      />
      <QuickStockModal
        isOpen={!!quickStockProduct}
        onClose={() => setQuickStockProduct(null)}
        product={quickStockProduct}
        inventories={inventories}
        initialInventoryId={selectedInventoryId}
        db={db}
        user={user}
        isOnline={isOnline}
        onSuccess={(res) => {
          if (res?.changed) {
            showNotification(
              res.isQuickRestock
                ? `Reposición rápida: ${res.sourceInventoryName} (${res.sourceBefore} → ${res.sourceAfter}) → ${res.inventoryName} (${res.before} → ${res.after})`
                : `Stock actualizado en ${res.inventoryName}: ${res.before} → ${res.after}`,
              'success',
              3600
            );
          }
        }}
        onError={(msg) => showNotification(msg, 'error', 4500)}
      />
    </>
  );
}

export default Inventory;