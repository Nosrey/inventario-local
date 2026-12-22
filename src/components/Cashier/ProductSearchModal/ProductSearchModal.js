import React, { useState, useEffect, useMemo, useCallback, useRef, useLayoutEffect } from 'react';
import './ProductSearchModal.css';
import { createSearcher } from '../../../utils/smartSearch';
import { doc, setDoc } from 'firebase/firestore';
import { db } from '../../../firebase.js';
import PhotoPromptModal from '../PhotoPromptModal/PhotoPromptModal.js';
import QuickStockModal from '../../UI/QuickStockModal.jsx';
import { useData } from '../../../context/DataProvider.jsx';
import {
  getDefaultPosInventory,
  isPosInventory,
  isWarehouseInventory,
  toggleProductNeedsRestock,
} from '../../../utils/inventoryActions.js';
import { calculateAmounts, formatBs } from '../../../utils/currency.js';

/*
  Mejoras:
  - Input ya se limpia al añadir (estaba implementado).
  - Virtualización manual (windowing) para ~1800 productos.
    Renderiza solo los visibles + buffer => gran reducción de nodos y re-render.
  - Debounce ligero de búsqueda (120ms) para evitar recalcular mientras se escribe rápido.
*/

const DEBOUNCE_MS = 120;
const BUFFER_ROWS = 6; // filas extra arriba/abajo

function ProductSearchModal({
  isOpen,
  onClose,
  onAddProduct,
  allProducts,
  inventories,
  activeInventoryId,
  onInventoryChange,
  appSettings,
  user,
  cart, /* carrito de la pestaña activa */
  reservedMap = {}, /* mapa de reservas por otras pestañas: { docId: qty } */
  autoCloseAfterAdd = false,
  useSmartSearch = false,
  onSmartSearchChange,
  photoPromptEnabled = true,
}) {
  const { usersMap, isOnline } = useData();
  const canQuickEditStock = Number(usersMap?.[user?.uid]?.accessLevel || 0) >= 2;

  const [rawSearch, setRawSearch] = useState('');
  const [search, setSearch] = useState('');
  const rawSearchRef = useRef(rawSearch);
  rawSearchRef.current = rawSearch;
  // Default smart search OFF unless explicitly enabled in stored prefs
  const [localUseSmartSearch, setLocalUseSmartSearch] = useState(useSmartSearch);
  const [focusIndex, setFocusIndex] = useState(-1);
  const [modalNotice, setModalNotice] = useState(null); // {message,type}
  const [qtyDialog, setQtyDialog] = useState(null); // { product, quantity, max }
  const [qtyInputValue, setQtyInputValue] = useState(''); // NUEVO: valor crudo del input ('' = mostrar vacío, significa 1)
  const [photoPrompt, setPhotoPrompt] = useState(null); // { product } or null
  const [quickStockProduct, setQuickStockProduct] = useState(null);
  const [togglingRestockId, setTogglingRestockId] = useState(null);
  const [viewInventoryId, setViewInventoryId] = useState(activeInventoryId || '');

  // Keep viewInventoryId synced with Cashier's activeInventoryId whenever modal opens or Cashier switches
  useEffect(() => {
    if (isOpen) {
      setViewInventoryId(activeInventoryId || '');
    }
  }, [isOpen, activeInventoryId]);

  // Virtualization state
  const listWrapperRef = useRef(null);
  const listRef = useRef(null);
  const backdropRef = useRef(null);
  const inputRef = useRef(null);
  const qtyInputRef = useRef(null);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(420);
  const [rowHeight, setRowHeight] = useState(74); // fallback; se ajusta tras montar

  // Debounce búsqueda y resetear scroll a 0 para evitar saltos/parpadeos al acortar resultados
  useEffect(() => {
    const h = setTimeout(() => {
      setSearch(rawSearch);
      setScrollTop(0);
      if (listRef.current) listRef.current.scrollTop = 0;
    }, DEBOUNCE_MS);
    return () => clearTimeout(h);
  }, [rawSearch]);

  // Reset al cerrar
  useEffect(() => {
    if (!isOpen) {
      setRawSearch('');
      setSearch('');
      setFocusIndex(-1);
      setScrollTop(0);
      setPhotoPrompt(null);
      setQuickStockProduct(null);
    }
  }, [isOpen]);

  // Auto focus
  useEffect(() => {
    if (isOpen) {
      const t = setTimeout(() => inputRef.current?.focus(), 40);
      return () => clearTimeout(t);
    }
  }, [isOpen]);

  // Keep the modal checkbox in sync with the cashier preference (gear button).
  useEffect(() => {
    setLocalUseSmartSearch(useSmartSearch);
    setSearch(rawSearchRef.current);
    setFocusIndex(-1);
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [useSmartSearch]);

  // Escape cierra primero sub-modales (foto / cantidad) y luego el buscador
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e) => {
      if (e.key !== 'Escape') return;
      if (quickStockProduct) {
        setQuickStockProduct(null);
      } else if (photoPrompt) {
        setPhotoPrompt(null);
      } else if (qtyDialog) {
        setQtyDialog(null);
        setQtyInputValue('');
        requestAnimationFrame(() => inputRef.current?.focus());
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isOpen, onClose, qtyDialog, photoPrompt, quickStockProduct]);

  // Inventario visualizado (puede ser un Almacén en modo solo consulta sin afectar el carrito de Caja)
  const effectiveInventoryId = viewInventoryId || activeInventoryId || '';
  const activeInventory = useMemo(
    () => inventories.find(i => i.id === effectiveInventoryId),
    [inventories, effectiveInventoryId]
  );
  const isViewingWarehouse = isWarehouseInventory(activeInventory);
  const isViewingCashierInv = effectiveInventoryId === activeInventoryId;
  const fallbackPosInventory = useMemo(() => {
    const candidate = getDefaultPosInventory(inventories);
    return candidate && isPosInventory(candidate) ? candidate : null;
  }, [inventories]);
  const inventoryProductMap = activeInventory?.products || null;

  // Mapa rápido docId -> cantidad en carrito (solo aplica al inventario activo de venta)
  const cartQtyMap = useMemo(() => {
    const m = Object.create(null);
    if (!isViewingCashierInv) return m;
    if (Array.isArray(cart)) {
      for (const item of cart) {
        if (item?.docId) m[item.docId] = (m[item.docId] || 0) + (item.quantity || 0);
      }
    }
    return m;
  }, [cart, isViewingCashierInv]);

  // Productos + stock (restando lo ya en carrito y lo reservado en otras pestañas solo en el inventario de venta)
  const stockByDocId = useMemo(() => {
    const m = Object.create(null);
    if (!allProducts?.length) return m;
    for (const p of allProducts) {
      const key = p.docId || p.id;
      const invStock = Number(inventoryProductMap?.[key]?.quantity) || 0;
      const inCart = Number(cartQtyMap[key]) || 0;
      const reservedInOthers = isViewingCashierInv ? (Number(reservedMap[key]) || 0) : 0;
      m[key] = {
        stock: Math.max(0, invStock - inCart - reservedInOthers),
        originalStock: invStock,
      };
    }
    return m;
  }, [allProducts, inventoryProductMap, cartQtyMap, reservedMap, isViewingCashierInv]);

  const productsWithStock = useMemo(() => {
    if (!allProducts?.length) return [];
    return allProducts.map((p) => {
      const key = p.docId || p.id;
      const s = stockByDocId[key] || { stock: 0, originalStock: 0 };
      return {
        ...p,
        stock: s.stock,
        originalStock: s.originalStock,
      };
    });
  }, [allProducts, stockByDocId]);

  const handleClear = () => {
    setRawSearch('');
    setSearch('');
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const handleToggleRestock = useCallback(async (product) => {
    const productDocId = product?.docId || (product?.id != null ? String(product.id) : null);
    if (!productDocId || togglingRestockId) return;
    if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      setModalNotice({ message: 'Sin conexión: necesitas internet para marcar Por traer.', type: 'error' });
      return;
    }
    const nextVal = !product.needsRestock;
    setTogglingRestockId(productDocId);
    try {
      await toggleProductNeedsRestock({ db, user, productDocId, nextValue: nextVal });
      setModalNotice({
        message: nextVal ? `"${product.name}" añadido a Por traer.` : `"${product.name}" quitado de Por traer.`,
        type: 'success',
      });
    } catch (err) {
      setModalNotice({ message: err?.message || 'No se pudo actualizar Por traer.', type: 'error' });
    } finally {
      setTogglingRestockId(null);
    }
  }, [isOnline, togglingRestockId, user]);

  // Construir índice fuzzy SOLO cuando la búsqueda inteligente está activada y SOLO desde allProducts
  // (evita reconstruir 2.500 productos en cada cambio de carrito o venta en otra caja)
  const searcher = useMemo(() => {
    if (!localUseSmartSearch) return null;
    return createSearcher(allProducts || [], {
      keys: ['name', 'id', 'docId', 'variantLabel', 'groupName'],
      nameKey: 'name',
      maxResults: 800,
      minScore: 8,
    });
  }, [allProducts, localUseSmartSearch]);

  const filtered = useMemo(() => {
    if (!search.trim()) return productsWithStock;
    const q = search.toLowerCase();
    if (!localUseSmartSearch || !searcher) {
      return productsWithStock.filter(
        (p) =>
          (p.name || '').toLowerCase().includes(q) ||
          (p.variantLabel || '').toLowerCase().includes(q) ||
          (p.groupName || '').toLowerCase().includes(q) ||
          String(p.id).includes(q) ||
          (p.docId && String(p.docId).includes(q))
      );
    }
    try {
      const results = searcher.search(search, { maxResults: 800, minScore: 6 });
      return results.map((r) => {
        const p = r.item;
        const key = p.docId || p.id;
        const s = stockByDocId[key] || { stock: 0, originalStock: 0 };
        return { ...p, stock: s.stock, originalStock: s.originalStock };
      });
    } catch (e) {
      return productsWithStock.filter((p) => (p.name || '').toLowerCase().includes(q) || String(p.id).includes(q));
    }
  }, [search, productsWithStock, searcher, localUseSmartSearch, stockByDocId]);

  // Ajuste focus si cambia longitud
  useEffect(() => {
    if (focusIndex >= filtered.length) setFocusIndex(filtered.length - 1);
  }, [filtered, focusIndex]);

  // Medición viewport estable observando el contenedor fijo (listWrapperRef)
  // en lugar de la lista interna cuyo alto varía al escribir (evita bucles de parpadeo)
  useLayoutEffect(() => {
    if (!isOpen) return;
    const wrapperEl = listWrapperRef.current || listRef.current;
    if (!wrapperEl) return;

    const compute = () => {
      const nextH = wrapperEl.clientHeight || 420;
      setViewportHeight((prev) => (Math.abs(prev - nextH) >= 4 ? nextH : prev));
      const styles = window.getComputedStyle(listRef.current || wrapperEl);
      const cssVar = styles.getPropertyValue('--lps-row-height').trim();
      const parsed = parseInt(cssVar, 10);
      if (parsed > 20 && parsed < 300) {
        setRowHeight((prev) => (prev !== parsed ? parsed : prev));
      }
    };
    compute();

    const ro = new ResizeObserver(compute);
    ro.observe(wrapperEl);
    window.addEventListener('orientationchange', compute);
    window.addEventListener('resize', compute);

    return () => {
      ro.disconnect();
      window.removeEventListener('orientationchange', compute);
      window.removeEventListener('resize', compute);
    };
  }, [isOpen]);

  // Scroll handler (throttle simple via rAF)
  useEffect(() => {
    if (!isOpen) return;
    const el = listRef.current;
    if (!el) return;
    let ticking = false;
    const onScroll = () => {
      if (!ticking) {
        requestAnimationFrame(() => {
          setScrollTop(el.scrollTop);
          ticking = false;
        });
        ticking = true;
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [isOpen]);

  // Cálculo indices visibles
  const total = filtered.length;
  const startIndex = useMemo(
    () => Math.max(0, Math.floor(scrollTop / rowHeight) - BUFFER_ROWS),
    [scrollTop, rowHeight]
  );
  const endIndex = useMemo(
    () => Math.min(
      total,
      Math.ceil((scrollTop + viewportHeight) / rowHeight) + BUFFER_ROWS
    ),
    [scrollTop, viewportHeight, rowHeight, total]
  );

  // NUEVO: slice sin posiciones absolutas (spacers arriba/abajo)
  const visibleSlice = useMemo(() => {
    if (total === 0) return [];
    const slice = filtered.slice(startIndex, endIndex);
    return slice.map((product, i) => ({ product, index: startIndex + i }));
  }, [filtered, startIndex, endIndex, total]);

  const startOffset = startIndex * rowHeight;
  const endOffset = (total - endIndex) * rowHeight;

  // Navegación con teclado (flechas ↑/↓ + Enter)
  const moveFocus = useCallback((dir) => {
    if (!filtered.length) return;
    setFocusIndex((prev) => {
      let next = prev + dir;
      if (next < 0) next = filtered.length - 1;
      if (next >= filtered.length) next = 0;
      const el = listRef.current;
      if (el) {
        const targetTop = next * rowHeight;
        const targetBottom = targetTop + rowHeight;
        if (targetTop < el.scrollTop) {
          el.scrollTop = targetTop;
        } else if (targetBottom > el.scrollTop + el.clientHeight) {
          el.scrollTop = targetBottom - el.clientHeight;
        }
      }
      return next;
    });
  }, [filtered.length, rowHeight]);

  const showModalNotice = useCallback((message, type = 'error', ms = 2600) => {
    setModalNotice({ message, type });
    if (showModalNotice._t) clearTimeout(showModalNotice._t);
    showModalNotice._t = setTimeout(() => setModalNotice(null), ms);
  }, []);

  // Guard reentrante para confirmar y cantidad pendiente si se abre PhotoPrompt
  const confirmingRef = useRef(false);
  const pendingPhotoQtyRef = useRef(1);

  const finalizeAddProduct = useCallback((productObj, qty) => {
    const key = productObj.docId || productObj.id;
    onAddProduct(
      { ...productObj, docId: key, totalStock: productObj.originalStock },
      qty
    );

    showModalNotice(
      `Añadida${qty === 1 ? '' : 's'} ${qty} unidad${qty === 1 ? '' : 'es'} de "${productObj.name}".`,
      'success',
      2200
    );

    setQtyDialog(null);
    setQtyInputValue('');
    setRawSearch('');
    setSearch('');
    setFocusIndex(-1);
    setPhotoPrompt(null);

    if (autoCloseAfterAdd) {
      requestAnimationFrame(() => {
        confirmingRef.current = false;
        try { onClose(); } catch (e) { /* ignore */ }
      });
      return;
    }

    requestAnimationFrame(() => {
      inputRef.current?.focus();
      confirmingRef.current = false;
    });
  }, [onAddProduct, showModalNotice, autoCloseAfterAdd, onClose]);

  const quickAddOne = useCallback((product) => {
    if (confirmingRef.current) return;
    if (isViewingWarehouse) {
      showModalNotice(
        `No se puede vender desde "${activeInventory?.name || 'Almacén'}" (es un Almacén). Elige un punto de venta o cambia su tipo en Configuración.`,
        'error',
        4200
      );
      return;
    }
    if (!product || product.stock <= 0) {
      showModalNotice('No se puede añadir: sin stock disponible.', 'error', 1800);
      return;
    }
    confirmingRef.current = true;
    const hasPhotos = !!(product.thumbnailWebp || product.thumbnail || product.image || (product.images && product.images.length > 0));
    if (!hasPhotos && photoPromptEnabled) {
      pendingPhotoQtyRef.current = 1;
      setPhotoPrompt(product);
      confirmingRef.current = false;
      return;
    }
    finalizeAddProduct(product, 1);
  }, [isViewingWarehouse, activeInventory?.name, photoPromptEnabled, showModalNotice, finalizeAddProduct]);

  // ==== CONFIRM ====
  const confirmAddQuantity = useCallback(() => {
    if (confirmingRef.current) return;
    if (!qtyDialog) return;
    confirmingRef.current = true;

    const { product, quantity } = qtyDialog;
    const chosen = quantity;
    if (chosen <= 0) {
      showModalNotice('Cantidad inválida.', 'error', 1800);
      confirmingRef.current = false;
      return;
    }
    const toAdd = Math.min(chosen, product.stock);
    if (toAdd <= 0) {
      showModalNotice('Sin stock disponible.', 'error', 1800);
      confirmingRef.current = false;
      return;
    }

    const hasPhotos = !!(product.thumbnailWebp || product.thumbnail || product.image || (product.images && product.images.length > 0));
    if (!hasPhotos && photoPromptEnabled) {
      pendingPhotoQtyRef.current = toAdd;
      setPhotoPrompt(product);
      confirmingRef.current = false;
      return;
    }

    finalizeAddProduct(product, toAdd);
  }, [qtyDialog, photoPromptEnabled, showModalNotice, finalizeAddProduct]);

  // Handle photo prompt completion (either photo added or skipped)
  const handlePhotoPromptComplete = useCallback((productWithPhotos) => {
    const toAdd = qtyDialog
      ? Math.min(qtyDialog.quantity, qtyDialog.product.stock)
      : Math.max(1, pendingPhotoQtyRef.current || 1);
    finalizeAddProduct(productWithPhotos, toAdd);
  }, [qtyDialog, finalizeAddProduct]);

  const handlePhotoUploaded = useCallback((updatedProduct, uploaded) => {
    // Show success message
    showModalNotice('Foto añadida correctamente.', 'success', 2000);
    
    // Add product to cart after photo upload
    handlePhotoPromptComplete(updatedProduct);
  }, [showModalNotice, handlePhotoPromptComplete]);

  // === Funciones faltantes (añadidas) ===
  const openQtyDialog = useCallback((p) => {
    if (isViewingWarehouse) {
      showModalNotice(
        `No se puede vender desde "${activeInventory?.name || 'Almacén'}" (es un Almacén). Elige un punto de venta o cambia su tipo en Configuración.`,
        'error',
        4200
      );
      return;
    }
    if (p.stock <= 0) {
      showModalNotice('No se puede añadir: sin stock disponible.', 'error');
      return;
    }
    setQtyDialog({ product: p, quantity: 1, max: p.stock });
    setQtyInputValue(''); // vacío -> representa 1 por defecto
  }, [isViewingWarehouse, activeInventory?.name, showModalNotice]);

  const closeQtyDialog = useCallback(() => {
    setQtyDialog(null);
    setQtyInputValue('');
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const changeQuantity = useCallback((delta) => {
    setQtyDialog(d => {
      if (!d) return d;
      let base = d.quantity;            // d.quantity siempre mantiene el valor efectivo (1 si input vacío)
      let q = base + delta;
      if (q < 1) q = 1;
      if (q > d.max) q = d.max;
      setQtyInputValue(String(q));      // refleja el nuevo valor explícito
      return { ...d, quantity: q };
    });
  }, []);

  const setQuantityFromInput = useCallback((raw) => {
    // Permitimos solo dígitos
    const cleaned = raw.replace(/[^\d]/g, '');
    setQtyInputValue(cleaned);

    setQtyDialog(d => {
      if (!d) return d;
      if (cleaned === '') {
        // Input vacío -> mostrar vacío pero internamente mantenemos quantity = 1 (valor por defecto)
        return { ...d, quantity: 1 };
      }
      let q = parseInt(cleaned, 10);
      if (isNaN(q)) q = 1;
      if (q < 0) q = 0; // si escribe 0 -> queda 0 (botón añadir se deshabilita)
      if (q > d.max) q = d.max;
      // Si usuario escribió 0 mantenemos qty=0 (para bloquear añadir)
      return { ...d, quantity: q };
    });
  }, []);

  // Enfocar SOLO al abrir el diálogo de cantidad para un producto (nunca en cada + / - o dígito,
  // que hacía rebotar el teclado virtual en tablets y móviles)
  const qtyDialogProductKey = qtyDialog?.product?.docId || qtyDialog?.product?.id || null;
  useEffect(() => {
    if (qtyDialogProductKey) {
      const t = setTimeout(() => {
        qtyInputRef.current?.focus();
      }, 40);
      return () => clearTimeout(t);
    }
  }, [qtyDialogProductKey]);

  // Reemplazar attemptSelect para abrir diálogo
  const attemptSelect = useCallback((p) => {
    openQtyDialog(p);
  }, [openQtyDialog]);

  const handleBackdrop = (e) => {
    if (e.target === backdropRef.current) onClose();
  };

  if (!isOpen) return null;

  return (
    <div
      ref={backdropRef}
      className="lps-backdrop cashier-product-search-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Buscar y añadir producto"
      onMouseDown={handleBackdrop}
    >
      <div className="lps-modal cashier-product-search">
        {modalNotice && (
          <div
            className={`app-toast ${modalNotice.type}`}
            data-icon={modalNotice.type === 'success' ? '✓' : '✕'}
            role="status"
            aria-live="polite"
          >
            {modalNotice.message}
          </div>
        )}

        {/* Diálogo de cantidad */}
        {qtyDialog && (
          <div className="lps-qty-overlay" role="dialog" aria-modal="true" aria-label="Seleccionar cantidad">
            <div className="lps-qty-panel">
              <h3 className="lps-qty-title">{qtyDialog.product.name}</h3>
              <p className="lps-qty-stock">
                Stock disponible: <strong>{qtyDialog.max}</strong>
              </p>
              <div className="lps-qty-control">
                <button
                  type="button"
                  className="lps-qty-btn"
                  onClick={() => changeQuantity(-1)}
                  disabled={qtyDialog.quantity <= 1} /* si input vacío => quantity=1 */
                  aria-label="Disminuir cantidad"
                >−</button>
                <input
                  ref={qtyInputRef}
                  className="lps-qty-input"
                  type="text"
                  inputMode="numeric"
                  placeholder="1"              /* muestra 1 como placeholder */
                  min="1"
                  max={qtyDialog.max}
                  value={qtyInputValue}
                  onChange={(e) => setQuantityFromInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      confirmAddQuantity();
                    }
                  }}
                />
                <button
                  type="button"
                  className="lps-qty-btn"
                  onClick={() => changeQuantity(1)}
                  disabled={qtyDialog.quantity >= qtyDialog.max}
                  aria-label="Aumentar cantidad"
                >+</button>
              </div>
              <div className="lps-qty-actions">
                <button
                  type="button"
                  className="lps-btn secondary"
                  onClick={closeQtyDialog}
                >Cancelar</button>
                <button
                  type="button"
                  className="lps-btn primary"
                  onClick={confirmAddQuantity}
                  disabled={qtyDialog.quantity < 1 || confirmingRef.current}
                >
                  Añadir {qtyDialog.quantity === 1 && qtyInputValue === '' ? 1 : qtyDialog.quantity}
                </button>
              </div>
            </div>
          </div>
        )}

        <header className="lps-header">
          <h2 className="lps-title">Añadir Producto</h2>
          <div className="lps-header-controls">
            <label className={`lps-smart-search-toggle ${localUseSmartSearch ? 'is-enabled' : ''}`}>
              <input
                type="checkbox"
                checked={!!localUseSmartSearch}
                onChange={async (e) => {
                  const val = !!e.target.checked;
                  setLocalUseSmartSearch(val);
                  setSearch(rawSearch);
                  setFocusIndex(-1);
                  setScrollTop(0);
                  if (listRef.current) listRef.current.scrollTop = 0;
                  try {
                    if (onSmartSearchChange) {
                      await onSmartSearchChange(val);
                    } else if (typeof user === 'object' && user?.uid) {
                      // persist under users/{uid}.prefs.useSmartProductSearch
                      const uRef = doc(db, 'users', user.uid);
                      // merge prefs safely
                      await setDoc(uRef, { prefs: { useSmartProductSearch: val } }, { merge: true });
                    } else {
                      localStorage.setItem('prefs:useSmartProductSearch', val ? '1' : '0');
                    }
                  } catch (err) {
                    // Don't block the UI; show ephemeral notice
                    console.debug('Could not persist smartSearch pref', err);
                  }
                }}
              />
              <span className="lps-smart-label-full">Búsqueda inteligente</span>
              <span className="lps-smart-label-short">Inteligente</span>
            </label>
            <button type="button" className="lps-close" aria-label="Cerrar" onClick={onClose}>×</button>
          </div>
        </header>

        <div className="lps-filters">
          <div className="lps-field lps-field-inv">
            <label htmlFor="inv" className="lps-label">Inventario</label>
            <div className="lps-inv-row">
              <select
                id="inv"
                className={`lps-select${isViewingWarehouse ? ' is-warehouse-view' : ''}`}
                value={effectiveInventoryId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setViewInventoryId(nextId);
                  setFocusIndex(-1);
                  const targetInv = inventories.find((i) => i.id === nextId);
                  // Solo cambiamos el inventario activo de Caja si es un Punto de venta;
                  // si es Almacén, queda en modo consulta sin alterar el carrito.
                  if (targetInv && !isWarehouseInventory(targetInv)) {
                    onInventoryChange(nextId);
                  }
                }}
              >
                {inventories.map(inv => (
                  <option key={inv.id} value={inv.id}>
                    {inv.name}{isWarehouseInventory(inv) ? ' (Almacén · consulta)' : ''}
                  </option>
                ))}
              </select>
              <span className="lps-count-chip" aria-live="polite">
                {filtered.length.toLocaleString('es-VE')} {filtered.length === 1 ? 'prod.' : 'prods.'}
              </span>
            </div>
          </div>
          <div className="lps-field grow lps-field-search">
            <label htmlFor="search" className="lps-label">Buscar</label>
            <div className="input-container lps-search-box">
              <svg
                className="lps-search-icon"
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="8"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
              <input
                id="search"
                ref={inputRef}
                className="lps-input"
                type="search"
                placeholder="Buscar por nombre, tono o ID..."
                value={rawSearch}
                onChange={(e) => {
                  setRawSearch(e.target.value);
                  setFocusIndex(-1);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    moveFocus(1);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    moveFocus(-1);
                  } else if (e.key === 'Enter') {
                    if (!filtered.length) return;
                    e.preventDefault();
                    const target = focusIndex >= 0 && focusIndex < filtered.length ? filtered[focusIndex] : filtered[0];
                    if (target) attemptSelect(target);
                  }
                }}
                autoComplete="off"
              />
              {rawSearch && (
                // botón para limpiar el input
                <button
                  type="button"
                  onClick={handleClear}
                  className="btn btn-outline search-clear-btn"
                  aria-label="Limpiar búsqueda"
                >
                  {/* Ícono SVG simple para la X */}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                  </svg>
                </button>
              )}
            </div>

          </div>
        </div>

        {isViewingWarehouse && (
          <div className="lps-warehouse-banner" role="alert">
            <div className="lps-warehouse-banner-text">
              <strong>Solo consulta · Almacén ({activeInventory?.name || 'Almacén'})</strong>
              <span>No se pueden hacer ventas desde un almacén. Cambia a un punto de venta o edita su tipo en Configuración.</span>
            </div>
            {fallbackPosInventory && (
              <button
                type="button"
                className="lps-warehouse-back-btn"
                onClick={() => {
                  setViewInventoryId(fallbackPosInventory.id);
                  if (activeInventoryId !== fallbackPosInventory.id) {
                    onInventoryChange(fallbackPosInventory.id);
                  }
                }}
              >
                Ir a {fallbackPosInventory.name}
              </button>
            )}
          </div>
        )}

        <div className="lps-list-wrapper" ref={listWrapperRef}>
          {!effectiveInventoryId && <p className="lps-hint">Selecciona un inventario.</p>}
          {effectiveInventoryId && filtered.length === 0 && <p className="lps-hint">No se encontraron productos.</p>}

          <div
            ref={listRef}
            className="lps-list lps-virt-scroll"
            role="listbox"
            aria-label="Resultados de productos"
          >
            {/* Spacer superior */}
            {startOffset > 0 && (
              <div style={{ height: startOffset }} aria-hidden="true" />
            )}

            {visibleSlice.map(({ product, index }) => {
              const unit = calculateAmounts(product.price, appSettings?.dolarBCV, appSettings?.dolarParalelo);
              const adjusted = unit.usdAdjusted;
              const adjustedBsLabel = formatBs(unit.bs);
              const focused = index === focusIndex;
              return (
                <ProductRow
                  key={product.docId || product.id || index}
                  index={index}
                  focused={focused}
                  product={product}
                  adjusted={adjusted}
                  adjustedBsLabel={adjustedBsLabel}
                  canQuickEditStock={canQuickEditStock}
                  readOnlyWarehouse={isViewingWarehouse}
                  togglingRestock={togglingRestockId === (product.docId || String(product.id))}
                  onSelect={() => attemptSelect(product)}
                  onQuickAdd={() => quickAddOne(product)}
                  onQuickStock={() => setQuickStockProduct(product)}
                  onToggleRestock={() => handleToggleRestock(product)}
                />
              );
            })}

            {/* Spacer inferior */}
            {endOffset > 0 && (
              <div style={{ height: endOffset }} aria-hidden="true" />
            )}
          </div>
        </div>

        <footer className="lps-footer">
          <span className="lps-footer-hint">Toca un producto para elegir cantidad</span>
          <button className="lps-btn" type="button" onClick={onClose}>Cerrar</button>
        </footer>
      </div>
      
      {/* Photo Prompt Modal */}
      <PhotoPromptModal
        isOpen={!!photoPrompt}
        onClose={() => setPhotoPrompt(null)}
        product={photoPrompt}
        onPhotoUploaded={handlePhotoUploaded}
        onPhotoSkipped={() => {
          if (photoPrompt) {
            handlePhotoPromptComplete(photoPrompt);
          }
        }}
        user={user}
      />

      {/* Quick Stock Adjust Modal (level 2+) */}
      <QuickStockModal
        isOpen={!!quickStockProduct}
        onClose={() => setQuickStockProduct(null)}
        product={quickStockProduct}
        inventories={inventories}
        initialInventoryId={effectiveInventoryId}
        db={db}
        user={user}
        isOnline={isOnline}
        onSuccess={(res) => {
          if (res?.changed) {
            setModalNotice({
              message: res.isQuickRestock
                ? `Reposición rápida: ${res.sourceInventoryName} (${res.sourceBefore} → ${res.sourceAfter}) → ${res.inventoryName} (${res.before} → ${res.after})`
                : `Stock corregido en ${res.inventoryName}: ${res.before} → ${res.after}`,
              type: 'success',
            });
          }
        }}
        onError={(msg) => setModalNotice({ message: msg, type: 'error' })}
      />
    </div>
  );
}

const ProductRow = React.memo(function ProductRow({
  product,
  adjusted,
  focused,
  adjustedBsLabel,
  canQuickEditStock,
  readOnlyWarehouse,
  togglingRestock,
  onSelect,
  onQuickAdd,
  onQuickStock,
  onToggleRestock,
  index
}) {
  const out = product.stock === 0;
  const lowStock = product.stock > 0 && product.stock <= 3;
  const isRestock = product.needsRestock === true;
  const handleKey = (e) => {
    if ((e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      onSelect();
    }
  };
  return (
    <div
      data-row-index={index}
      className={
        'lps-row lps-cashier-row' +
        (canQuickEditStock ? ' has-qstock' : '') +
        (out ? ' out' : '') +
        (lowStock ? ' low-stock' : '') +
        (focused ? ' focused' : '')
      }
      role="option"
      aria-selected={focused}
      tabIndex={focused ? 0 : -1}
      aria-disabled={out || undefined}
      onClick={onSelect}
      onKeyDown={handleKey}
    >
      {canQuickEditStock && (
        <div className="lps-left-action">
          <button
            type="button"
            className="lps-qstock-btn"
            title={`Ajustar stock de ${product.name}`}
            aria-label={`Ajustar stock de ${product.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onQuickStock();
            }}
          >
            ±
          </button>
        </div>
      )}
      <div className="lps-thumb">
        {(product.thumbnailWebp || product.thumbnail || product.image) ? (
          <img
            src={product.thumbnailWebp || product.thumbnail || product.image}
            alt={product.name}
            loading="lazy"
            onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }}
          />
        ) : (
          <span className="lps-thumb-ph" aria-hidden="true">?</span>
        )}
      </div>
      <div className="lps-info">
        <span className="lps-name">{product.name}</span>
        <div className="lps-meta">
          <span className="lps-stock">
            {out ? 'Sin stock' : `Stock: ${product.stock}`}
          </span>
          <span className="lps-id">ID {product.id}</span>
          {product.groupId && product.variantLabel && (
            <span className="lps-variant-pill" title={product.groupName || ''}>
              {product.variantColorHex && (
                <span
                  className="lps-variant-dot"
                  style={{ backgroundColor: product.variantColorHex }}
                  aria-hidden="true"
                />
              )}
              {product.variantLabel}
            </span>
          )}
          {isRestock && <span className="lps-restock-pill">Por traer</span>}
        </div>
      </div>
      <div className="lps-price-col">
        <span className="lps-price">
          ${adjusted.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        </span>
        <span className="lps-price-bs" aria-hidden="true">
          {adjustedBsLabel}
        </span>
      </div>
      <div className="lps-quick-col">
        <button
          type="button"
          className={`lps-restock-btn${isRestock ? ' active' : ''}`}
          disabled={togglingRestock}
          title={isRestock ? 'Quitar de Por traer' : 'Marcar como Por traer'}
          aria-label={isRestock ? `Quitar ${product.name} de Por traer` : `Marcar ${product.name} como Por traer`}
          onClick={(e) => {
            e.stopPropagation();
            onToggleRestock();
          }}
        >
          <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill={isRestock ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
          </svg>
        </button>
        <button
          type="button"
          className="lps-quick-add-btn"
          disabled={out || readOnlyWarehouse}
          title={
            readOnlyWarehouse
              ? 'Almacén: solo consulta'
              : out
                ? 'Sin stock'
                : `Añadir 1 unidad de ${product.name}`
          }
          aria-label={`Añadir 1 unidad de ${product.name}`}
          onClick={(e) => {
            e.stopPropagation();
            onQuickAdd();
          }}
        >
          {readOnlyWarehouse ? 'Almacén' : '+1'}
        </button>
      </div>
    </div>
  );
});

export default ProductSearchModal;