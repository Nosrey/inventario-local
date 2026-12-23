import React, { useState, useEffect, useMemo, useCallback, useRef, useLayoutEffect } from 'react';
import '../../Cashier/ProductSearchModal/ProductSearchModal.css';
import './ProductSearchModalBuys.css';
import QtyButton from '../../UI/QtyButton';
import { createSearcher } from '../../../utils/smartSearch';
import { normalizeProductName } from '../../../utils/productVariants';

function ProductSearchModalBuys({
  isOpen,
  onClose,
  onAddProduct,
  allProducts,
  inventories,
  activeInventoryId,
  onInventoryChange,
  appSettings,
  brands = [],
  onSaveProduct,
  onCreateBrand
}) {
  // Reuse almost all logic from the cashier modal but prefer cost field when present
  const [rawSearch, setRawSearch] = useState('');
  const [search, setSearch] = useState('');
  const [focusIndex, setFocusIndex] = useState(-1);
  const [modalNotice, setModalNotice] = useState(null);
  const [qtyDialog, setQtyDialog] = useState(null);
  const [qtyInputValue, setQtyInputValue] = useState('1');
  const [editName, setEditName] = useState('');
  const [editCost, setEditCost] = useState('');
  const [editPrice, setEditPrice] = useState('');
  const [editMargin, setEditMargin] = useState(100);
  const [editBrandId, setEditBrandId] = useState('');
  const [brandOptions, setBrandOptions] = useState(brands);
  const [newBrandName, setNewBrandName] = useState('');
  const [isCreatingBrand, setIsCreatingBrand] = useState(false);
  const [inventoryQuantities, setInventoryQuantities] = useState([]);
  const initialInventoryQuantitiesRef = useRef({});
  const [photoFile, setPhotoFile] = useState(null);
  const [photoPreview, setPhotoPreview] = useState('');
  const [isSavingProduct, setIsSavingProduct] = useState(false);
  const galleryPhotoRef = useRef(null);
  const cameraPhotoRef = useRef(null);

  const listRef = useRef(null);
  const listWrapperRef = useRef(null);
  const backdropRef = useRef(null);
  const inputRef = useRef(null);
  const qtyInputRef = useRef(null);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [rowHeight, setRowHeight] = useState(74);

  useEffect(() => {
    const h = setTimeout(() => {
      setSearch(rawSearch);
      if (listRef.current && listRef.current.scrollTop !== 0) {
        listRef.current.scrollTop = 0;
      }
      setScrollTop(0);
    }, 120);
    return () => clearTimeout(h);
  }, [rawSearch]);
  useEffect(() => {
    if (isOpen) return;
    setRawSearch('');
    setSearch('');
    setFocusIndex(-1);
    setScrollTop(0);
    setQtyDialog(null);
    setPhotoFile(null);
    setPhotoPreview('');
  }, [isOpen]);
  useEffect(() => { setBrandOptions(brands); }, [brands]);
  useEffect(() => () => {
    if (photoPreview) URL.revokeObjectURL(photoPreview);
  }, [photoPreview]);
  useEffect(() => { if (isOpen) { const t = setTimeout(() => inputRef.current?.focus(), 40); return () => clearTimeout(t); } }, [isOpen]);
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e) => {
      if (e.key !== 'Escape') return;
      if (qtyDialog) {
        setQtyDialog(null);
        requestAnimationFrame(() => inputRef.current?.focus());
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isOpen, onClose, qtyDialog]);

  const activeInventory = useMemo(() => inventories.find(i => i.id === activeInventoryId), [inventories, activeInventoryId]);
  const inventoryProductMap = activeInventory?.products || null;

  // For purchases we show the actual stock as informational only (don't subtract cart or block adds)
  const productsWithStock = useMemo(() => {
    if (!allProducts?.length) return [];
    return allProducts.map(p => {
      const key = p.docId || p.id;
      const invStock = Number(inventoryProductMap?.[key]?.quantity) || 0;
      return { ...p, stock: invStock, originalStock: invStock };
    });
  }, [allProducts, inventoryProductMap]);

  const adjustUSD = useCallback((originalPriceUSD) => {
    const { dolarBCV, dolarParalelo } = appSettings || {};
    const price = Number(originalPriceUSD);
    const bcv = Number(dolarBCV);
    const paralelo = Number(dolarParalelo);
    if (!(price > 0) || !(bcv > 0) || !(paralelo > 0)) return price || 0;
    const bs = price * paralelo;
    return +(bs / bcv);
  }, [appSettings]);

  const stockByDocId = useMemo(() => {
    const map = new Map();
    for (const p of productsWithStock) {
      map.set(p.docId || p.id, p);
    }
    return map;
  }, [productsWithStock]);

  const searcher = useMemo(
    () => createSearcher(allProducts || [], { keys: ['name', 'id', 'docId', 'variantLabel', 'groupName'], nameKey: 'name', maxResults: 800, minScore: 22 }),
    [allProducts]
  );

  const filtered = useMemo(() => {
    if (!search.trim()) return productsWithStock;
    try {
      const results = searcher.search(search, { maxResults: 800, minScore: 22 });
      return results.map(r => stockByDocId.get(r.item.docId || r.item.id) || r.item);
    } catch (e) {
      const q = search.toLowerCase();
      return productsWithStock.filter(p => p.name?.toLowerCase().includes(q) || String(p.id).includes(q));
    }
  }, [search, productsWithStock, searcher, stockByDocId]);

  useEffect(() => { if (focusIndex >= filtered.length) setFocusIndex(filtered.length - 1); }, [filtered, focusIndex]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    const wrapperEl = listWrapperRef.current || listRef.current;
    if (!wrapperEl) return;
    const compute = () => {
      const nextH = wrapperEl.clientHeight;
      if (nextH > 0) {
        setViewportHeight(prev => (Math.abs(prev - nextH) < 4 ? prev : nextH));
      }
      const styles = window.getComputedStyle(document.documentElement);
      const cssVar = styles.getPropertyValue('--lps-row-height').trim();
      const parsed = parseInt(cssVar, 10);
      if (parsed > 20 && parsed < 300) setRowHeight(prev => (prev === parsed ? prev : parsed));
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

  useEffect(() => { if (!isOpen) return; const el = listRef.current; if (!el) return; let ticking = false; const onScroll = () => { if (!ticking) { requestAnimationFrame(() => { setScrollTop(el.scrollTop); ticking = false; }); ticking = true; } }; el.addEventListener('scroll', onScroll, { passive: true }); return () => el.removeEventListener('scroll', onScroll); }, [isOpen]);

  const total = filtered.length;
  const startIndex = Math.max(0, Math.floor(scrollTop / rowHeight) - 6);
  const endIndex = Math.min(total, Math.ceil((scrollTop + viewportHeight) / rowHeight) + 6);
  const visibleSlice = useMemo(() => { if (total === 0) return []; const slice = filtered.slice(startIndex, endIndex); return slice.map((product, i) => ({ product, index: startIndex + i })); }, [filtered, startIndex, endIndex, total]);
  const startOffset = startIndex * rowHeight;
  const endOffset = (total - endIndex) * rowHeight;

  const handleClear = () => {
    setRawSearch('');
    setSearch('');
    if (listRef.current) listRef.current.scrollTop = 0;
    setScrollTop(0);
  };

  const showModalNotice = useCallback((message, type = 'error', ms = 2600) => { setModalNotice({ message, type }); if (showModalNotice._t) clearTimeout(showModalNotice._t); showModalNotice._t = setTimeout(() => setModalNotice(null), ms); }, []);

  const confirmingRef = useRef(false);

  const confirmAddQuantity = async () => {
    if (confirmingRef.current || !qtyDialog) return;
    confirmingRef.current = true;
    setIsSavingProduct(true);
    try {
      const { product, quantity } = qtyDialog;
      if (!Number.isInteger(quantity) || quantity < 1) {
        showModalNotice('La cantidad a comprar debe ser al menos 1.', 'error', 1800);
        return;
      }
      const key = product.docId || product.id;
      const productChanges = {
        docId: key,
        name: normalizeProductName(editName),
        cost: Number(editCost),
        price: Number(editPrice),
        brandId: editBrandId || null,
        imageFiles: photoFile ? [photoFile] : []
      };
      if (!productChanges.name || !Number.isFinite(productChanges.cost) || productChanges.cost < 0 ||
          !Number.isFinite(productChanges.price) || productChanges.price < 0) {
        showModalNotice('Revisa el nombre, costo y precio del producto.', 'error', 2400);
        return;
      }

      const savedProduct = onSaveProduct ? await onSaveProduct(productChanges) : productChanges;
      if (!savedProduct) {
        showModalNotice('No se pudo guardar el producto. Revisa la notificación de Compras.', 'error', 4000);
        return;
      }
      // Solo enviar overrides de inventarios cuya cantidad base REALMENTE modificó el usuario
      // (evita pisar ventas hechas en Cashier mientras se armaba la compra)
      const initialMap = initialInventoryQuantitiesRef.current || {};
      const inventoryQtyOverrides = inventoryQuantities
        .map(item => ({
          inventoryId: item.inventoryId,
          quantity: Math.max(0, Math.trunc(Number(item.quantity) || 0))
        }))
        .filter(item => {
          const initialQty = initialMap[item.inventoryId];
          return initialQty !== undefined && item.quantity !== Number(initialQty);
        });
      onAddProduct({
        ...product,
        ...savedProduct,
        docId: key,
        totalStock: product.originalStock,
        inventoryQtyOverrides,
        purchaseInventoryId: activeInventoryId
      }, quantity);
      showModalNotice(`Se añadieron ${quantity} unidad${quantity === 1 ? '' : 'es'} de "${productChanges.name}" al carrito de compras.`, 'success', 2200);
      setQtyDialog(null);
      setRawSearch('');
      setSearch('');
      setFocusIndex(-1);
      requestAnimationFrame(() => inputRef.current?.focus());
    } catch (error) {
      console.error('Error preparando producto para la compra:', error);
      showModalNotice(error?.message || 'No se pudo añadir el producto a la compra.', 'error', 4000);
    } finally {
      confirmingRef.current = false;
      setIsSavingProduct(false);
    }
  };

  const openQtyDialog = useCallback((p) => {
    const key = p.docId || p.id;
    const initialMap = {};
    const productInventories = inventories.map(inventory => {
      const qty = Number(inventory.products?.[key]?.quantity) || 0;
      initialMap[inventory.id] = qty;
      return {
        inventoryId: inventory.id,
        quantity: qty
      };
    });
    initialInventoryQuantitiesRef.current = initialMap;
    setQtyDialog({ product: p, quantity: 1 });
    setQtyInputValue('1');
    setEditName(p.name || '');
    setEditCost(String(p.cost ?? p.price ?? 0));
    setEditPrice(String(p.price ?? 0));
    const cost = Number(p.cost ?? 0);
    const price = Number(p.price ?? 0);
    setEditMargin(cost > 0 ? +(((price / cost) - 1) * 100).toFixed(2) : 100);
    setEditBrandId(p.brandId || '');
    setInventoryQuantities(productInventories);
    setPhotoFile(null);
    setPhotoPreview('');
  }, [inventories]);
  const closeQtyDialog = useCallback(() => {
    setQtyDialog(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);
  const changeQuantity = useCallback((delta) => {
    setQtyDialog(d => {
      if (!d) return d; let base = d.quantity; let q = base + delta; if (q < 1) q = 1; // don't clamp to max for purchases
      setQtyInputValue(String(q)); return { ...d, quantity: q };
    });
  }, []);
  const setQuantityFromInput = useCallback((raw) => { const cleaned = raw.replace(/[^\d]/g, ''); setQtyInputValue(cleaned); setQtyDialog(d => { if (!d) return d; if (cleaned === '') return { ...d, quantity: 1 }; const q = parseInt(cleaned, 10); return { ...d, quantity: Number.isNaN(q) || q < 1 ? 1 : q }; }); }, []);
  const qtyDialogProductKey = qtyDialog ? (qtyDialog.product?.docId || qtyDialog.product?.id || '__open__') : null;
  useEffect(() => {
    if (qtyDialogProductKey) {
      const t = setTimeout(() => { qtyInputRef.current?.focus(); }, 40);
      return () => clearTimeout(t);
    }
  }, [qtyDialogProductKey]);

  const attemptSelect = useCallback((p) => { openQtyDialog(p); }, [openQtyDialog]);
  const handlePhotoChange = (event) => {
    const file = event.target.files?.[0] || null;
    if (!file) return;
    const otherInput = event.target === galleryPhotoRef.current ? cameraPhotoRef.current : galleryPhotoRef.current;
    if (otherInput) otherInput.value = '';
    if (photoPreview) URL.revokeObjectURL(photoPreview);
    setPhotoFile(file);
    setPhotoPreview(file ? URL.createObjectURL(file) : '');
    event.target.value = '';
  };
  const handleCostChange = (value) => {
    setEditCost(value);
    const cost = Number(value);
    if (cost > 0) setEditMargin(+(((Number(editPrice || 0) / cost) - 1) * 100).toFixed(2));
  };
  const handlePriceChange = (value) => {
    setEditPrice(value);
    const cost = Number(editCost || 0);
    if (cost > 0) setEditMargin(+(((Number(value || 0) / cost) - 1) * 100).toFixed(2));
  };
  const handleMarginChange = (value) => {
    const margin = Number(value || 0);
    setEditMargin(margin);
    const cost = Number(editCost || 0);
    if (Number.isFinite(cost) && cost > 0) setEditPrice(String(+(cost * (1 + margin / 100)).toFixed(2)));
  };
  const adjustedProductPrice = useMemo(() => {
    const price = Number(editPrice);
    const bcv = Number(appSettings?.dolarBCV);
    const paralelo = Number(appSettings?.dolarParalelo);
    if (!(price > 0) || !(bcv > 0) || !(paralelo > 0)) return null;
    const adjustedUSD = Number(((price * paralelo) / bcv).toFixed(2));
    const adjustedBs = Math.ceil((adjustedUSD * bcv) / 10) * 10;
    return {
      usd: adjustedUSD.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      bs: adjustedBs.toLocaleString('es-VE')
    };
  }, [editPrice, appSettings]);
  const createBrand = async () => {
    const name = newBrandName.trim();
    if (!name || !onCreateBrand) return;
    setIsCreatingBrand(true);
    try {
      const brand = await onCreateBrand(name);
      if (!brand?.id) {
        showModalNotice('No se pudo crear la marca.', 'error', 3000);
        return;
      }
      setBrandOptions(current => current.some(item => item.id === brand.id) ? current : [...current, brand]);
      setEditBrandId(brand.id);
      setNewBrandName('');
    } finally {
      setIsCreatingBrand(false);
    }
  };
  const handleBackdrop = (e) => { if (e.target === backdropRef.current) onClose(); };

  if (!isOpen) return null;

  return (
    <div ref={backdropRef} className="lps-backdrop" role="dialog" aria-modal="true" aria-label="Buscar y añadir producto (Compras)" onMouseDown={handleBackdrop}>
      <div className="lps-modal lps-modal-buys">
        {modalNotice && (
          <div
            className={`app-toast ${modalNotice.type}`}
            data-icon={modalNotice.type === 'success' ? '✓' : modalNotice.type === 'error' ? '✕' : 'ℹ'}
            role="status"
            aria-live="polite"
          >{modalNotice.message}</div>
        )}
        {qtyDialog && (
          <div className="lps-qty-overlay" role="dialog" aria-modal="true" aria-label="Seleccionar cantidad">
            <div className="lps-qty-panel lps-qty-panel-expanded buys-qty-panel">
              <header className="buys-editor-header">
                <div className="buys-editor-heading">
                  <span className="buys-editor-eyebrow">Registrar compra</span>
                  <h3 className="lps-qty-title">{editName || qtyDialog.product.name}</h3>
                  <span className="buys-editor-product-id">ID: {qtyDialog.product.id || qtyDialog.product.docId}</span>
                </div>
                <button type="button" className="buys-editor-close" onClick={closeQtyDialog} aria-label="Cerrar edición">×</button>
              </header>

              <section className="buys-editor-section buys-purchase-section">
                <div className="buys-section-heading">
                  <div>
                    <h4>Cantidad a comprar</h4>
                    <p>Se sumará a las existencias del inventario seleccionado.</p>
                  </div>
                  <span className="buys-inventory-chip">{activeInventory?.name || 'Inventario'}</span>
                </div>
                <div className="buys-purchase-overview">
                  <div className="buys-quantity-control">
                    <QtyButton variant="minus" onClick={() => changeQuantity(-1)} ariaLabel="Restar" disabled={qtyDialog.quantity <= 1} />
                    <input ref={qtyInputRef} className="lps-qty-input" type="text" inputMode="numeric" placeholder="1" min="1" value={qtyInputValue} onChange={(e) => setQuantityFromInput(e.target.value)} aria-label="Cantidad a comprar" />
                    <QtyButton variant="plus" onClick={() => changeQuantity(1)} ariaLabel="Sumar" />
                  </div>
                  {(() => {
                    const quantity = Number(qtyDialog.quantity || 0);
                    const cost = Number(editCost || 0);
                    const paralelo = Number(appSettings?.dolarParalelo) || 1;
                    const bcv = Number(appSettings?.dolarBCV) || 1;
                    const subtotalUSD = Math.round(cost * quantity * 100) / 100;
                    const subtotalBs = Math.ceil(Math.ceil(subtotalUSD * paralelo) / 10) * 10;
                    const stock = Number(inventoryQuantities.find(item => item.inventoryId === activeInventoryId)?.quantity) || 0;
                    return (
                      <div className="buys-purchase-summary">
                        <div className="buys-summary-item">
                          <span>Costo estimado</span>
                          <strong>{subtotalBs.toLocaleString('es-VE')} Bs.</strong>
                          <small>≈ ${(subtotalBs / bcv).toFixed(2)}</small>
                        </div>
                        <div className="buys-summary-item buys-stock-summary">
                          <span>Existencia tras la compra</span>
                          <strong>{stock + quantity} <small>unidades</small></strong>
                          <small>{stock} actuales + {quantity} por comprar</small>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </section>

              <section className="buys-editor-section">
                <div className="buys-section-heading">
                  <div>
                    <h4>Detalles del producto</h4>
                    <p>Actualiza su información antes de añadirlo a la compra.</p>
                  </div>
                </div>
                <div className="buys-product-fields">
                  <label className="buys-field buys-name-field">
                    <span>Nombre</span>
                    <input value={editName} onChange={event => setEditName(event.target.value)} />
                  </label>
                  <label className="buys-field">
                    <span>Marca</span>
                    <select value={editBrandId} onChange={event => setEditBrandId(event.target.value)}>
                      <option value="">Sin marca</option>
                      {brandOptions.map(brand => <option key={brand.id} value={brand.id}>{brand.name}</option>)}
                    </select>
                  </label>
                </div>
                {onCreateBrand && (
                  <div className="buys-create-brand">
                    <input
                      aria-label="Nueva marca"
                      placeholder="Nombre de la nueva marca"
                      value={newBrandName}
                      onChange={event => setNewBrandName(event.target.value)}
                    />
                    <button type="button" onClick={createBrand} disabled={isCreatingBrand || !newBrandName.trim()}>
                      {isCreatingBrand ? 'Creando…' : 'Crear marca'}
                    </button>
                  </div>
                )}
                <div className="buys-photo-field">
                  <div className="buys-photo-preview">
                    {(photoPreview || qtyDialog.product.thumbnailWebp || qtyDialog.product.thumbnail || qtyDialog.product.image) ? (
                      <img src={photoPreview || qtyDialog.product.thumbnailWebp || qtyDialog.product.thumbnail || qtyDialog.product.image} alt={editName || 'Producto'} />
                    ) : (
                      <span aria-hidden="true">Sin foto</span>
                    )}
                  </div>
                  <div className="buys-photo-copy">
                    <strong>Foto del producto</strong>
                    <span>Elige una imagen para actualizar la foto actual.</span>
                    <div className="buys-photo-actions">
                      <button type="button" className="buys-photo-button" onClick={() => galleryPhotoRef.current?.click()}>
                        Elegir de galería
                      </button>
                      <button type="button" className="buys-photo-camera-button" onClick={() => cameraPhotoRef.current?.click()}>
                        Tomar foto
                      </button>
                      <input ref={galleryPhotoRef} type="file" accept="image/*" onChange={handlePhotoChange} />
                      <input ref={cameraPhotoRef} type="file" accept="image/*" capture="environment" onChange={handlePhotoChange} />
                    </div>
                    {photoFile && <small className="buys-photo-filename">{photoFile.name}</small>}
                  </div>
                </div>
                <div className="buys-pricing-grid">
                  <label className="buys-field">
                    <span>Costo de compra ($)</span>
                    <input type="number" min="0" step="0.01" value={editCost} onChange={event => handleCostChange(event.target.value)} />
                  </label>
                  <label className="buys-field">
                    <span>Precio de venta ($)</span>
                    <input type="number" min="0" step="0.01" value={editPrice} onChange={event => handlePriceChange(event.target.value)} />
                    {adjustedProductPrice && (
                      <span className="buys-adjusted-price">
                        <strong>${adjustedProductPrice.usd}</strong>
                        <span>/</span>
                        <strong>{adjustedProductPrice.bs} Bs.</strong>
                      </span>
                    )}
                  </label>
                  <label className="buys-field">
                    <span>Ganancia (%)</span>
                    <input type="number" step="0.01" value={editMargin} onChange={event => handleMarginChange(event.target.value)} />
                  </label>
                </div>
              </section>

              <section className="buys-editor-section">
                <div className="buys-section-heading">
                  <div>
                    <h4>Existencias por inventario</h4>
                    <p>Ajusta los valores base; la cantidad de compra se sumará al inventario seleccionado.</p>
                  </div>
                </div>
                <div className="buys-inventory-grid">
                  {inventoryQuantities.map(item => {
                    const inventory = inventories.find(inv => inv.id === item.inventoryId);
                    const isTarget = item.inventoryId === activeInventoryId;
                    const resultingQuantity = Math.max(0, Math.trunc(Number(item.quantity) || 0)) + (isTarget ? qtyDialog.quantity : 0);
                    return (
                      <label key={item.inventoryId} className={`buys-inventory-field${isTarget ? ' is-target' : ''}`}>
                        <span>{inventory?.name || 'Inventario'}{isTarget ? ' · Destino de compra' : ''}</span>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={item.quantity}
                          onChange={event => setInventoryQuantities(current => current.map(quantity =>
                            quantity.inventoryId === item.inventoryId
                              ? { ...quantity, quantity: event.target.value }
                              : quantity
                          ))}
                        />
                        {isTarget && <small>Quedará en {resultingQuantity} unidades</small>}
                      </label>
                    );
                  })}
                </div>
              </section>

              <footer className="buys-editor-actions">
                <button type="button" className="buys-cancel-button" onClick={closeQtyDialog}>Cancelar</button>
                <button type="button" className="buys-submit-button" onClick={confirmAddQuantity} disabled={qtyDialog.quantity < 1 || confirmingRef.current || isSavingProduct}>
                  {isSavingProduct ? 'Guardando…' : `Añadir ${qtyDialog.quantity} a la compra`}
                </button>
              </footer>
            </div>
          </div>
        )}

        <header className="lps-header">
          <h2 className="lps-title">Añadir Producto (Compras)</h2>
          <button type="button" className="lps-close" aria-label="Cerrar" onClick={onClose}>×</button>
        </header>

        <div className="lps-filters">
          <div className="lps-field">
            <label htmlFor="inv" className="lps-label">Inventario</label>
            <select id="inv" className="lps-select" value={activeInventoryId || ''} onChange={(e) => { onInventoryChange(e.target.value); setFocusIndex(-1); }}>
              {inventories.map(inv => (<option key={inv.id} value={inv.id}>{inv.name}</option>))}
            </select>
          </div>
          <div className="lps-field grow">
            <label htmlFor="search" className="lps-label">Buscar</label>
            <div className="input-container">
              <input id="search" ref={inputRef} className="lps-input" type="search" placeholder="Nombre o ID..." value={rawSearch} onChange={(e) => { setRawSearch(e.target.value); setFocusIndex(-1); }} autoComplete="off" />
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

        <div ref={listWrapperRef} className="lps-list-wrapper">
          {!activeInventoryId && <p className="lps-hint">Selecciona un inventario.</p>}
          {activeInventoryId && filtered.length === 0 && <p className="lps-hint">No se encontraron productos.</p>}

          <div ref={listRef} className="lps-list lps-virt-scroll" role="listbox" aria-label="Resultados de productos">
            {startOffset > 0 && (<div style={{ height: startOffset }} aria-hidden="true" />)}
            {visibleSlice.map(({ product, index }) => {
              // for purchases show cost if present else price
              const baseVal = Number(product.cost ?? product.price ?? 0);
              const adjusted = adjustUSD(baseVal);
              const bcvRate = Number(appSettings?.dolarBCV) || 1;
              const adjustedBsValue = adjusted * bcvRate;
              const adjustedBsRaw = Math.max(0, Math.round(adjustedBsValue));
              const adjustedBsRounded10 = Math.ceil(adjustedBsRaw / 10) * 10;
              const adjustedBsLabel = `${adjustedBsRounded10.toLocaleString('es-VE')} Bs.`;
              const focused = index === focusIndex;
              return (
                <ProductRow key={product.id} index={index} focused={focused} product={product} adjusted={adjusted} adjustedBsLabel={adjustedBsLabel} onSelect={() => attemptSelect(product)} />
              );
            })}
            {endOffset > 0 && (<div style={{ height: endOffset }} aria-hidden="true" />)}
          </div>
        </div>

        <footer className="lps-footer"><button className="lps-btn" type="button" onClick={onClose}>Cerrar</button></footer>
      </div>
    </div>
  );
}

const ProductRow = React.memo(function ProductRow({ product, adjusted, focused, adjustedBsLabel, onSelect, index }) {
  const handleKey = (e) => { if ((e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onSelect(); } };
  const origPrice = product.price !== undefined ? Number(product.price) : null;
  const baseVal = product.cost !== undefined ? Number(product.cost) : origPrice;
  return (
    <div data-row-index={index} className={'lps-row' + (focused ? ' focused' : '')} role="option" aria-selected={focused} tabIndex={focused ? 0 : -1} onClick={onSelect} onKeyDown={handleKey}>
      <div className="lps-thumb">{
        (product.thumbnailWebp || product.thumbnail || product.image) ? (
          <img src={product.thumbnailWebp || product.thumbnail || product.image} alt={product.name} loading="lazy" onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
        ) : (
          <span className="lps-thumb-ph" aria-hidden="true">?</span>
        )
      }</div>
      <div className="lps-main">
        <div className="lps-line1">
          <span className="lps-name">{product.name}</span>
          {/* Show raw stored cost/price for Buys (do not display adjusted USD here) */}
          <span className="lps-price">${(baseVal || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
        </div>
        <div className="lps-line2">
          <span className="lps-id">ID: {product.id}</span>
          <span className="lps-stock">Stock: {product.stock}</span>
          <span className="lps-price-bs" aria-hidden="true" style={{ marginLeft: '0.6rem', color: 'var(--c-text-dim)', fontSize: '0.86rem' }}>{adjustedBsLabel}</span>
          {origPrice !== null && Math.abs(origPrice - (product.cost ?? origPrice)) > 0.001 && (
            <span style={{ marginLeft: '0.6rem', color: 'var(--c-text-dim)', fontSize: '0.82rem' }}>Precio de venta: ${origPrice.toFixed(2)}</span>
          )}
        </div>
      </div>
    </div>
  );
});

export default ProductSearchModalBuys;
