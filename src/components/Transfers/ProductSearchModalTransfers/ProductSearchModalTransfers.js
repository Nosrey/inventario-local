import React, { useState, useEffect, useMemo, useCallback, useRef, useLayoutEffect } from 'react';
import '../../Cashier/ProductSearchModal/ProductSearchModal.css';
import './ProductSearchModalTransfers.css';
import { createSearcher } from '../../../utils/smartSearch';
import QtyButton from '../../UI/QtyButton';

function ProductSearchModalTransfers({
  isOpen,
  onClose,
  onAddProduct,
  allProducts,
  inventories,
  activeInventoryId,
  destInventoryId,
  onInventoryChange,
  appSettings,
  cart = []
}) {
  // Reuse almost all logic from the cashier modal but prefer cost field when present
  const [rawSearch, setRawSearch] = useState('');
  const [search, setSearch] = useState('');
  const [focusIndex, setFocusIndex] = useState(-1);
  const [modalNotice, setModalNotice] = useState(null);
  const [qtyDialog, setQtyDialog] = useState(null);
  const [qtyInputValue, setQtyInputValue] = useState('');
  const [wasAdjusted, setWasAdjusted] = useState(false);
  const [editPrice, setEditPrice] = useState('');
  const [editCost, setEditCost] = useState('');
  const [editMargin, setEditMargin] = useState(100);
  const [originQtyOverride, setOriginQtyOverride] = useState('');
  const [destQtyOverride, setDestQtyOverride] = useState('');

  const listRef = useRef(null);
  const listWrapperRef = useRef(null);
  const backdropRef = useRef(null);
  const inputRef = useRef(null);
  const qtyInputRef = useRef(null);
  const confirmingRef = useRef(false);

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
    setQtyInputValue('');
    setWasAdjusted(false);
    setEditPrice('');
    setEditCost('');
    setEditMargin(100);
    setOriginQtyOverride('');
    setDestQtyOverride('');
    setModalNotice(null);
    confirmingRef.current = false;
  }, [isOpen]);
  useEffect(() => { if (isOpen) { const t = setTimeout(() => inputRef.current?.focus(), 40); return () => clearTimeout(t); } }, [isOpen]);
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e) => {
      if (e.key !== 'Escape') return;
      if (qtyDialog) {
        setQtyDialog(null);
        setQtyInputValue('');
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
  const destInventory = useMemo(() => inventories.find(i => i.id === destInventoryId), [inventories, destInventoryId]);
  const destInventoryProductMap = destInventory?.products || null;

  const cartQtyMap = useMemo(() => {
    const m = Object.create(null);
    for (const item of cart) if (item?.docId) m[item.docId] = (m[item.docId] || 0) + (item.quantity || 0);
    return m;
  }, [cart]);

  // For transfers we also show stock info but behavior is identical for selecting quantity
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
    const precioBsExact = price * paralelo;
    const bsRaw = Math.ceil(precioBsExact);
    const bsRounded10 = Math.ceil(bsRaw / 10) * 10;
    return +(precioBsExact / bcv);
  }, [appSettings]);

  const adjustedPriceDisplay = useMemo(() => {
    const price = Number(editPrice || qtyDialog?.product?.price || 0);
    if (price <= 0) return null;
    const { dolarBCV, dolarParalelo } = appSettings || {};
    const bcv = Number(dolarBCV);
    const paralelo = Number(dolarParalelo);
    if (!(bcv > 0) || !(paralelo > 0)) return null;
    
    const precioBsExact = price * paralelo;
    const bsRaw = Math.ceil(precioBsExact);
    const bsRounded10 = Math.ceil(bsRaw / 10) * 10;
    const adjustedUSD = +(precioBsExact / bcv).toFixed(2);
    
    return {
      adjustedUSD: adjustedUSD.toFixed(2),
      bsRounded: bsRounded10.toLocaleString('es-VE'),
      fullLabel: `${adjustedUSD.toFixed(2).toLocaleString('es-VE')} $ / ${bsRounded10.toLocaleString('es-VE')} Bs.`
    };
  }, [editPrice, qtyDialog?.product?.price, appSettings]);

  const handleClear = () => {
    setRawSearch('');
    setSearch('');
    if (listRef.current) listRef.current.scrollTop = 0;
    setScrollTop(0);
  };

  const stockByDocId = useMemo(() => {
    const map = new Map();
    for (const p of productsWithStock) {
      map.set(p.docId || p.id, p);
    }
    return map;
  }, [productsWithStock]);

  const searcher = useMemo(
    () => createSearcher(allProducts || [], { keys: ['name', 'id', 'docId'], nameKey: 'name', maxResults: 800, minScore: 8 }),
    [allProducts]
  );

  const filtered = useMemo(() => {
    if (!activeInventoryId) return [];
    if (!search.trim()) return productsWithStock;
    try {
      const results = searcher.search(search, { maxResults: 800, minScore: 6 });
      return results.map(r => stockByDocId.get(r.item.docId || r.item.id) || r.item);
    } catch (e) {
      const q = search.toLowerCase();
      return productsWithStock.filter(p => p.name?.toLowerCase().includes(q) || String(p.id).includes(q));
    }
  }, [search, productsWithStock, activeInventoryId, searcher, stockByDocId]);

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

  const showModalNotice = useCallback((message, type = 'error', ms = 2600) => { setModalNotice({ message, type }); if (showModalNotice._t) clearTimeout(showModalNotice._t); showModalNotice._t = setTimeout(() => setModalNotice(null), ms); }, []);

  const confirmAddQuantity = useCallback(() => {
    if (confirmingRef.current) return; if (!qtyDialog) return; confirmingRef.current = true;
    const { product, quantity, max } = qtyDialog; const chosen = quantity; if (chosen <= 0) { showModalNotice('Cantidad inválida.', 'error', 1800); confirmingRef.current = false; return; }
    if (Number.isFinite(max) && chosen > max) { showModalNotice('La cantidad excede el stock disponible en el inventario de origen.', 'error', 2000); confirmingRef.current = false; return; }
    
    // Check if prices or quantities were actually edited by the user
    const priceEdited = editPrice !== '' && Number(editPrice) !== Number(product.price || 0);
    const costEdited = editCost !== '' && Number(editCost) !== Number(product.cost || 0);
    const originQtyEdited = originQtyOverride !== '' && Number(originQtyOverride) !== Number(qtyDialog.originalStock ?? product.stock ?? 0);
    const destQtyEdited = destQtyOverride !== '' && Number(destQtyOverride) !== Number(qtyDialog.destStock ?? 0);

    const productUpdates = {};
    if (priceEdited) productUpdates.price = Number(editPrice);
    if (costEdited) productUpdates.cost = Number(editCost);
    // SOLO enviar overrides de stock si el usuario realmente modificó el valor base
    // (evita pisar ventas hechas en Cashier mientras se preparaba la transferencia)
    if (originQtyEdited) productUpdates.originStock = Math.max(0, Math.trunc(Number(originQtyOverride) || 0));
    if (destQtyEdited) productUpdates.destStock = Math.max(0, Math.trunc(Number(destQtyOverride) || 0));
    
    // For transfers we will accept the chosen amount but remote validation happens at confirm time
    const key = product.docId || product.id;
    onAddProduct({ ...product, docId: key, totalStock: product.originalStock, ...productUpdates }, chosen);
    if (chosen === 1) {
      showModalNotice(`Se añadió 1 unidad de "${product.name}".`, 'success', 2200);
    } else {
      showModalNotice(`Se añadieron ${chosen} unidades de "${product.name}".`, 'success', 2200);
    }
    setQtyDialog(null); setQtyInputValue(''); setRawSearch(''); setSearch(''); setFocusIndex(-1);
    requestAnimationFrame(() => { inputRef.current?.focus(); confirmingRef.current = false; });
  }, [qtyDialog, onAddProduct, showModalNotice, editPrice, editCost, originQtyOverride, destQtyOverride]);

  const openQtyDialog = useCallback((p, destStock = 0) => { 
    const originalStock = Number(p.stock || 0);
    setQtyDialog({ product: p, quantity: 1, originalStock: originalStock, destStock: Number(destStock || 0) }); 
    setQtyInputValue('1'); 
    setWasAdjusted(false);
    setEditPrice(p.price || '');
    setEditCost(p.cost || '');
    setOriginQtyOverride(String(originalStock));
    setDestQtyOverride(String(destStock || ''));
    try {
      const priceN = Number(p.price || 0);
      const costN = Number(p.cost || 0);
      if (costN > 0) setEditMargin(+(((priceN / costN) - 1) * 100).toFixed(2));
      else setEditMargin(100);
    } catch (e) { setEditMargin(100); }
  }, [showModalNotice]);
  const closeQtyDialog = useCallback(() => { 
    setQtyDialog(null); 
    setQtyInputValue(''); 
    setEditPrice('');
    setEditCost('');
    setEditMargin(100);
    setOriginQtyOverride('');
    setDestQtyOverride('');
    requestAnimationFrame(() => inputRef.current?.focus()); 
  }, []);

  // Get the current origin stock (from override input)
  const getCurrentOriginStock = useCallback(() => {
    return Number(originQtyOverride || qtyDialog?.originalStock || 0);
  }, [originQtyOverride, qtyDialog?.originalStock]);

  const changeQuantity = useCallback((delta) => {
    setQtyDialog(d => {
      if (!d) return d; 
      let base = Number(d.quantity || 0); 
      let q = base + delta; 
      if (q < 1) q = 1;
      setQtyInputValue(String(q)); 
      
      // Check if quantity exceeds current origin stock
      const currentOriginStock = getCurrentOriginStock();
      const exceedsStock = Number.isFinite(currentOriginStock) && q > currentOriginStock;
      setWasAdjusted(exceedsStock);
      
      return { ...d, quantity: q };
    });
  }, [getCurrentOriginStock]);
  const setQuantityFromInput = useCallback((raw) => { 
    const cleaned = raw.replace(/[^\d]/g, ''); 
    setQtyInputValue(cleaned); 
    setQtyDialog(d => { 
      if (!d) return d; 
      if (cleaned === '') { setWasAdjusted(false); return { ...d, quantity: 1 }; } 
      let q = parseInt(cleaned, 10); 
      if (isNaN(q)) q = 1; 
      if (q < 1) q = 1; 
      
      // Check if quantity exceeds current origin stock
      const currentOriginStock = getCurrentOriginStock();
      const exceedsStock = Number.isFinite(currentOriginStock) && q > currentOriginStock;
      setWasAdjusted(exceedsStock);
      
      return { ...d, quantity: q }; 
    }); 
  }, [getCurrentOriginStock]);

  const handleEditCostChange = (value) => {
    setEditCost(value);
    try {
      const costN = Number(value || 0);
      const priceN = Number(editPrice || 0);
      if (costN > 0) setEditMargin(+(((priceN / costN) - 1) * 100).toFixed(2));
    } catch (e) {}
  };

  const handleEditPriceChange = (value) => {
    setEditPrice(value);
    try {
      const costN = Number(editCost || 0);
      const priceN = Number(value || 0);
      if (costN > 0) setEditMargin(+(((priceN / costN) - 1) * 100).toFixed(2));
    } catch (e) {}
  };

  const handleEditMarginChange = (value) => {
    const pct = Number(value || 0);
    setEditMargin(pct);
    const costN = Number(editCost || 0);
    if (!Number.isFinite(costN) || costN <= 0) return;
    const newPrice = +(costN * (1 + pct / 100)).toFixed(2);
    setEditPrice(String(newPrice));
  };

  const handleOriginQtyChange = (value) => {
    setOriginQtyOverride(value);
    // Re-validate current quantity against new origin stock
    setQtyDialog(d => {
      if (!d) return d;
      const currentQty = Number(d.quantity || 0);
      const newOriginStock = Number(value || 0);
      const exceedsStock = newOriginStock > 0 && currentQty > newOriginStock;
      setWasAdjusted(exceedsStock);
      return { ...d, quantity: currentQty };
    });
  };

  const attemptSelect = useCallback((p, destStock) => {
    if (!p) return;
    openQtyDialog(p, destStock);
  }, [openQtyDialog]);
  const handleBackdrop = (e) => { if (e.target === backdropRef.current) onClose(); };

  if (!isOpen) return null;

  return (
    <div ref={backdropRef} className="lps-backdrop" role="dialog" aria-modal="true" aria-label="Buscar y añadir producto (Transferencias)" onMouseDown={handleBackdrop}>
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
          <div className="lps-qty-overlay transfers-qty-overlay" role="dialog" aria-modal="true" aria-label="Seleccionar cantidad">
            <div className={`lps-qty-panel lps-qty-panel-expanded transfers-qty-panel ${wasAdjusted ? 'lps-qty-panel-error' : ''}`}>
              <header className="transfers-editor-header">
                <div className="transfers-editor-heading">
                  <span className="transfers-editor-eyebrow">Preparar transferencia</span>
                  <h3 className="lps-qty-title">{qtyDialog.product.name}</h3>
                  <span className="transfers-editor-id">ID: {qtyDialog.product.id || qtyDialog.product.docId}</span>
                </div>
                <div className="transfers-stock-chip">
                  <span>Stock en origen</span>
                  <strong>{getCurrentOriginStock()}</strong>
                </div>
              </header>
              
              <section className="transfers-editor-section transfers-quantity-section">
                <div className="transfers-section-heading">
                  <div>
                    <h4>Cantidad a transferir</h4>
                    <p>Indica cuántas unidades mover entre inventarios.</p>
                  </div>
                  <span className="transfers-inventory-chip">{activeInventory?.name || 'Origen'} <span>→</span> {destInventory?.name || 'Destino'}</span>
                </div>
                <div className="transfers-quantity-control">
                  <QtyButton variant="minus" onClick={() => changeQuantity(-1)} ariaLabel="Restar" disabled={qtyDialog.quantity <= 1} />
                  <input ref={qtyInputRef} className={`lps-qty-input ${wasAdjusted ? 'lps-qty-input-adjusted' : ''}`} type="text" inputMode="numeric" placeholder="1" min="1" value={qtyInputValue} onChange={(e) => setQuantityFromInput(e.target.value)} />
                  <QtyButton variant="plus" onClick={() => changeQuantity(1)} ariaLabel="Sumar" disabled={false} />
                </div>
              </section>

              {/* Estimated totals for transfers: cuánto sumas y cuánto costará */}
              <div className="lps-qty-estimate transfers-qty-estimate">
                {wasAdjusted && (
                  <div className="transfers-stock-warning">
                    ⚠️ La cantidad ({qtyDialog.quantity}) excede el stock disponible ({getCurrentOriginStock()})
                  </div>
                )}
                {(() => {
                  const qty = Number(qtyDialog.quantity || 0);
                  const destBefore = Number(qtyDialog.destStock || 0);
                  const destAfter = destBefore + qty;
                  const originCurrent = getCurrentOriginStock();
                  const originAfter = Math.max(0, originCurrent - qty);
                  return (
                    <div className="transfers-summary-grid">
                      <div className="transfers-summary-card">
                        <span>Se transferirán</span>
                        <strong>{qty} <small>unidad{qty === 1 ? '' : 'es'}</small></strong>
                      </div>
                      <div className="transfers-summary-card">
                        <span>Total en destino</span>
                        <strong>{destAfter} <small>unidad{destAfter === 1 ? '' : 'es'}</small></strong>
                        <small>{destBefore} actuales + {qty} por transferir</small>
                      </div>
                      <div className="transfers-summary-card">
                        <span>Quedará en origen</span>
                        <strong>{originAfter} <small>unidad{originAfter === 1 ? '' : 'es'}</small></strong>
                        <small>{activeInventory?.name || 'Inventario de origen'}</small>
                      </div>
                    </div>
                  );
                })()}
              </div>

              {/* Sección de precios */}
              <section className="lps-qty-prices-section transfers-editor-section">
                <div className="transfers-section-heading">
                  <div>
                    <h4>Ajustar precios</h4>
                    <p>Actualiza costo y precio durante la transferencia.</p>
                  </div>
                </div>
                <div className="lps-qty-prices-grid">
                  <div className="lps-qty-price-field">
                    <label>Costo ($)</label>
                    <input 
                      type="number" 
                      step="0.01" 
                      value={editCost} 
                      onChange={(e) => handleEditCostChange(e.target.value)} 
                      className="lps-qty-price-input"
                    />
                  </div>
                  <div className="lps-qty-price-field">
                    <label>Precio ($)</label>
                    <input 
                      type="number" 
                      step="0.01" 
                      value={editPrice} 
                      onChange={(e) => handleEditPriceChange(e.target.value)} 
                      className="lps-qty-price-input"
                    />
                  </div>
                  <div className="lps-qty-price-field lps-qty-margin-field">
                    <label>Ganancia (%)</label>
                    <div className="lps-qty-margin-wrapper">
                      <input 
                        type="number" 
                        step="0.01" 
                        value={editMargin} 
                        onChange={(e) => handleEditMarginChange(e.target.value)} 
                        className="lps-qty-price-input lps-qty-margin-input"
                      />
                      <span className="lps-qty-margin-suffix">%</span>
                    </div>
                  </div>
                </div>
                {adjustedPriceDisplay && (
                  <div className="lps-qty-adjusted-price">
                    <span className="lps-qty-adjusted-label">Precio al cliente:</span>
                    <span className="lps-qty-adjusted-value">{adjustedPriceDisplay.fullLabel}</span>
                  </div>
                )}
              </section>

              {/* Sección de cantidades por inventario */}
              <section className="lps-qty-inventories-section transfers-editor-section">
                <div className="transfers-section-heading">
                  <div>
                    <h4>Ajustar existencias</h4>
                    <p>Configura las cantidades base de ambos inventarios.</p>
                  </div>
                </div>
                <div className="lps-qty-inventories-grid">
                  <div className="lps-qty-inventory-field">
                    <label>{activeInventory?.name || 'Origen'}</label>
                    <input 
                      type="number" 
                      value={originQtyOverride} 
                      onChange={(e) => handleOriginQtyChange(e.target.value)} 
                      className="lps-qty-inventory-input"
                      placeholder={String(qtyDialog.max)}
                    />
                  </div>
                  <div className="lps-qty-inventory-field">
                    <label>{destInventory?.name || 'Destino'}</label>
                    <input 
                      type="number" 
                      value={destQtyOverride} 
                      onChange={(e) => setDestQtyOverride(e.target.value)} 
                      className="lps-qty-inventory-input"
                      placeholder={String(qtyDialog.destStock)}
                    />
                  </div>
                </div>
              </section>

              <footer className="transfers-editor-actions">
                <button type="button" className="transfers-cancel-button" onClick={closeQtyDialog}>Cancelar</button>
                <button type="button" className="transfers-submit-button" onClick={confirmAddQuantity} disabled={qtyDialog.quantity < 1 || confirmingRef.current || wasAdjusted}>Añadir {qtyDialog.quantity}</button>
              </footer>
            </div>
          </div>
        )}

        <header className="lps-header">
          <h2 className="lps-title">Añadir Producto (Transferencias)</h2>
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
              // for transfers show cost if present else price
              const baseVal = Number(product.cost ?? product.price ?? 0);
              const adjusted = adjustUSD(baseVal);
              const bcvRate = Number(appSettings?.dolarBCV) || 1;
              const adjustedBsValue = adjusted * bcvRate;
              const adjustedBsRaw = Math.max(0, Math.round(adjustedBsValue));
              const adjustedBsRounded10 = Math.ceil(adjustedBsRaw / 10) * 10;
              const adjustedBsLabel = `${adjustedBsRounded10.toLocaleString('es-VE')} Bs.`;
              const focused = index === focusIndex;
              const destStock = Number(destInventoryProductMap?.[product.docId || product.id]?.quantity) || 0;
              return (
                <ProductRow key={product.id} index={index} focused={focused} product={product} adjusted={adjusted} adjustedBsLabel={adjustedBsLabel} destStock={destStock} onSelect={() => attemptSelect(product, destStock)} />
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

const ProductRow = React.memo(function ProductRow({ product, adjusted, focused, adjustedBsLabel, onSelect, index, destStock }) {
  const handleKey = (e) => { if ((e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onSelect(); } };
  const origPrice = product.price !== undefined ? Number(product.price) : null;
  const baseVal = product.cost !== undefined ? Number(product.cost) : origPrice;
  const hasStock = Number(product.stock || 0) > 0;
  return (
    <div data-row-index={index} className={'lps-row' + (focused ? ' focused' : '') + (hasStock ? '' : ' no-stock')} role="option" aria-selected={focused} tabIndex={focused ? 0 : -1} onClick={onSelect} onKeyDown={handleKey}>
      <div className="lps-thumb" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {(product.thumbnailWebp || product.thumbnail || product.image) ? (
          <img
            src={product.thumbnailWebp || product.thumbnail || product.image}
            alt={product.name}
            loading="lazy"
            style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 6 }}
            onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }}
          />
        ) : (
          <span className="lps-thumb-ph" aria-hidden="true" style={{ width: 56, height: 56, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: 6 }}>?</span>
        )}
      </div>
      <div className="lps-main">
        <div className="lps-line1">
          <span className="lps-name">{product.name}</span>
          <div style={{ textAlign: 'right' }}>
            <span className="lps-id" style={{ fontSize: '0.85rem', color: 'var(--c-text-dim)' }}>ID: {product.id}</span>
          </div>
        </div>
        <div className="lps-line2">
          <span style={{ color: hasStock ? 'var(--c-text-dim)' : 'var(--c-danger)', fontSize: '0.9rem' }}>Stock (origen): <strong style={{ color: 'var(--c-text)' }}>{product.stock}</strong></span>
          <span style={{ color: 'var(--c-text-dim)', fontSize: '0.9rem' }}>Stock (destino): <strong style={{ color: 'var(--c-text)' }}>{Number(destStock || 0)}</strong></span>
        </div>
      </div>
    </div>
  );
});

export default ProductSearchModalTransfers;
