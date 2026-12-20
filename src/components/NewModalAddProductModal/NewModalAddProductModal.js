import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import './NewModalAddProductModal.css';
import ImageViewerModal from '../ImageViewerModal/ImageViewerModal';
import { buildVariantFullName, pickNextDistinctColor } from '../../utils/productVariants';

function NewModalAddProductModal({
  isOpen,
  onClose,
  onAddProduct,
  onDeleteProduct,
  inventories = [],
  brands = [],
  loading = false,
  onCreateInventory,
  onCreateBrand,
  productToEdit = null,
  appSettings = {},
  productGroups = []
}) {
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [cost, setCost] = useState('');
  const [minQuantity, setMinQuantity] = useState('');
  const [marginPercent, setMarginPercent] = useState(100);
  const [brandId, setBrandId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [variantLabel, setVariantLabel] = useState('');
  const [variantColorHex, setVariantColorHex] = useState('');
  const [priceException, setPriceException] = useState(false);
  const [syncPriceOnlyToGroup, setSyncPriceOnlyToGroup] = useState(false);
  const [syncCostOnlyToGroup, setSyncCostOnlyToGroup] = useState(false);
  const [variantPrompt, setVariantPrompt] = useState(null); // { groupObj, label, colorHex }
  const [inventoryQuantities, setInventoryQuantities] = useState([]);
  const [imagePreviews, setImagePreviews] = useState([]);
  const [uploadProgress, setUploadProgress] = useState({}); // { fileIndex: { variant: percent } }
  const [isUploading, setIsUploading] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [viewerSrc, setViewerSrc] = useState('');
  const fileRef = useRef(null);
  const cameraFileRef = useRef(null);
  const modalRef = useRef(null);
  const [notification, setNotification] = useState({ message: '', type: '' });

  const showNotification = (message, type = 'error', duration = 4000) => {
    setNotification({ message, type });
    try { window.clearTimeout(showNotification._t); } catch (e) { }
    showNotification._t = window.setTimeout(() => setNotification({ message: '', type: '' }), duration);
  };

  const clearFileInputAndPreviews = () => {
    try {
      if (fileRef.current) {
        fileRef.current.value = '';
      }
      if (cameraFileRef.current) {
        cameraFileRef.current.value = '';
      }
    } catch (e) { }
    setImagePreviews(prev => {
      prev.forEach(p => p.url && URL.revokeObjectURL(p.url));
      return [];
    });
  };

  const initializedRef = useRef(false);
  const lastProductIdRef = useRef(null); // Track which product we last initialized
  const createModeInitializedRef = useRef(false); // Track if create mode was initialized
  const userModifiedQuantitiesRef = useRef(false); // Track if user manually modified quantities

  // Initialize when opening / switching to edit
  useEffect(() => {
    if (!isOpen) {
      initializedRef.current = false;
      lastProductIdRef.current = null;
      createModeInitializedRef.current = false;
      return;
    }

    const currentProductId = productToEdit?.docId || null;
    const shouldInitialize = productToEdit && (
      !initializedRef.current ||
      lastProductIdRef.current !== currentProductId
    );

    if (shouldInitialize) {
      lastProductIdRef.current = currentProductId;
      initializedRef.current = true;
      userModifiedQuantitiesRef.current = false;
    }

    if (shouldInitialize) {
      // Inicializa solo una vez para edición, con datos de productToEdit
      setName(productToEdit.name || '');
      setPrice(productToEdit.price || '');
      setCost(productToEdit.cost || '');

      // calcular porcentaje a partir de price y cost si es posible
      try {
        const p = Number(productToEdit.price || 0);
        const c = Number(productToEdit.cost || 0);
        if (c > 0) setMarginPercent(+(((p / c) - 1) * 100).toFixed(2));
        else setMarginPercent(100);
      } catch (e) { setMarginPercent(100); }

      setMinQuantity(productToEdit.minQuantity ?? 0);
      setBrandId(productToEdit.brandId || '');
      setGroupId(productToEdit.groupId || '');
      setVariantLabel(productToEdit.variantLabel || '');
      setVariantColorHex(productToEdit.variantColorHex || '');
      setPriceException(Boolean(productToEdit.priceException));
      setSyncPriceOnlyToGroup(false);
      setSyncCostOnlyToGroup(false);
      setVariantPrompt(null);
      const savedQuantities = new Map((productToEdit.inventories || []).map(i => [i.inventoryId, i.quantity]));
      setInventoryQuantities(inventories.map(inv => ({
        inventoryId: inv.id,
        quantity: Number(savedQuantities.get(inv.id)) || 0
      })));
      // Manejo de previews (no mostrar nombres técnicos como "existing-thumb")
      const previews = [];
      try {
        const fullImage = productToEdit.image || null;
        if (productToEdit.thumbnails && Array.isArray(productToEdit.thumbnails) && productToEdit.thumbnails.length) {
          for (const t of productToEdit.thumbnails) previews.push({ name: 'Imagen guardada', url: t, viewerUrl: fullImage || t, size: 0, existing: true });
        } else if (productToEdit.thumbnailWebp || productToEdit.thumbnail) {
          const thumbUrl = productToEdit.thumbnailWebp || productToEdit.thumbnail;
          previews.push({ name: 'Imagen guardada', url: thumbUrl, viewerUrl: fullImage || thumbUrl, size: 0, existing: true });
        } else if (productToEdit.image) {
          previews.push({ name: 'Imagen guardada', url: productToEdit.image, viewerUrl: productToEdit.image, size: 0, existing: true });
        }
      } catch (e) { /* ignore */ }
      setImagePreviews(previews);
      if (fileRef.current) fileRef.current.value = '';
      if (cameraFileRef.current) cameraFileRef.current.value = '';
      initializedRef.current = true; // Marca como inicializado
    } else if (!productToEdit && !createModeInitializedRef.current) {
      // Solo inicializar modo creación una vez, no cuando inventarios cambian online
      setName('');
      setPrice('');
      setCost('');
      setMinQuantity(0);
      setBrandId('');
      setGroupId('');
      setVariantLabel('');
      setVariantColorHex('');
      setPriceException(false);
      setSyncPriceOnlyToGroup(false);
      setSyncCostOnlyToGroup(false);
      setVariantPrompt(null);
      setInventoryQuantities(inventories.map(inv => ({ inventoryId: inv.id, quantity: 0 })));
      setImagePreviews([]);
      if (fileRef.current) fileRef.current.value = '';
      if (cameraFileRef.current) cameraFileRef.current.value = '';
      userModifiedQuantitiesRef.current = false;
      createModeInitializedRef.current = true;
    }
  }, [isOpen, productToEdit]);

  // Keep inventory quantities fresh when inventories change online (only in edit mode, only if user hasn't manually modified)
  useEffect(() => {
    if (!isOpen || !productToEdit || userModifiedQuantitiesRef.current) return;
    
    // Update quantities from fresh inventory data
    const freshQuantities = inventories.map(inv => ({
      inventoryId: inv.id,
      quantity: Number(inv.products?.[productToEdit.docId]?.quantity) || 0
    }));
    
    // Only update if the quantities actually changed
    const currentMap = new Map(inventoryQuantities.map(i => [i.inventoryId, i.quantity]));
    const freshMap = new Map(freshQuantities.map(i => [i.inventoryId, i.quantity]));
    
    let hasChanges = false;
    for (const [invId, qty] of freshMap) {
      if (currentMap.get(invId) !== qty) {
        hasChanges = true;
        break;
      }
    }
    
    if (hasChanges) {
      setInventoryQuantities(freshQuantities);
    }
  }, [inventories, isOpen, productToEdit, inventoryQuantities]);

  // basic cleanup for blob object URLs only
  useEffect(() => () => {
    imagePreviews.forEach(p => {
      if (!p.existing && p.url && String(p.url).startsWith('blob:')) {
        URL.revokeObjectURL(p.url);
      }
    });
  }, [imagePreviews]);

  useEffect(() => {
    if (!isOpen) return;
    // focus first input
    const t = setTimeout(() => {
      modalRef.current?.querySelector('input,select,button')?.focus();
    }, 10);
    return () => clearTimeout(t);
  }, [isOpen]);

  const adjustUSD = useCallback((originalPriceUSD) => {
    const { dolarBCV, dolarParalelo } = appSettings || {};
    const price = Number(originalPriceUSD);
    const bcv = Number(dolarBCV);
    const paralelo = Number(dolarParalelo);
    if (!(price > 0) || !(bcv > 0) || !(paralelo > 0)) return 0;
    const bs = price * paralelo;
    return +(bs / bcv);
  }, [appSettings]);

  const adjustedPrices = useMemo(() => {
    if (!price) return null;
    const adjustedUSD = adjustUSD(Number(price)).toFixed(2);
    const adjustedUSDLabel = `${adjustedUSD.toLocaleString('es-VE')} $`;
    const bcvRate = Number(appSettings?.dolarBCV) || 1;
    const adjustedBsValue = adjustedUSD * bcvRate;
    const adjustedBsRaw = Math.max(0, adjustedBsValue || 0);
    const adjustedBsRounded10 = Math.ceil(adjustedBsRaw / 10) * 10;
    const adjustedBsLabel = `${adjustedBsRounded10.toLocaleString('es-VE')} Bs.`;
    return { adjustedUSDLabel, adjustedBsLabel };
  }, [price, adjustUSD, appSettings?.dolarBCV]);

  const handleFiles = (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const otherInput = e.target === fileRef.current ? cameraFileRef.current : fileRef.current;
    if (otherInput) otherInput.value = '';
    const previews = files.map(f => {
      const url = URL.createObjectURL(f);
      return { name: f.name, url, viewerUrl: url, size: f.size };
    });
    // revoke previous
    setImagePreviews(prev => {
      prev.forEach(p => p.url && URL.revokeObjectURL(p.url));
      return previews;
    });
  };

  const handleQtyChange = (inventoryId, value) => {
    userModifiedQuantitiesRef.current = true;
    setInventoryQuantities(prev => prev.map(i => i.inventoryId === inventoryId ? { ...i, quantity: Number(value) } : i));
  };

  // Helpers para sincronizar costo / precio / porcentaje
  const recalcPercentFromPriceCost = (p, c) => {
    const priceN = Number(p || 0);
    const constN = Number(c || 0);
    if (constN > 0) return +(((priceN / constN) - 1) * 100).toFixed(2);
    return 100;
  };

  const handleCostChange = (value) => {
    setCost(value);
    try {
      const pct = recalcPercentFromPriceCost(price, value);
      setMarginPercent(pct);
    } catch (e) { }
  }

  const handlePriceChange = (value) => {
    setPrice(value);
    try {
      const pct = recalcPercentFromPriceCost(value, cost);
      setMarginPercent(pct);
    } catch (e) { }
  }

  const handleMarginChange = (value) => {
    const pct = Number(value || 0);
    setMarginPercent(pct);

    const costN = Number(cost || 0);
    if  (!Number.isFinite(costN) || costN <= 0) {
      return;
    }
    const newPrice = +(costN * (1 + pct / 100)).toFixed(2);
    setPrice(String(newPrice));
  }

  const handleClose = () => {
    initializedRef.current = false;
    onClose && onClose();
  };

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  // Create-inventory modal state (uses a small overlay modal to avoid losing product edits)
  const [isNewInventoryOpen, setIsNewInventoryOpen] = useState(false);
  const [newInventoryName, setNewInventoryName] = useState('');
  const [isCreatingInventory, setIsCreatingInventory] = useState(false);
  // Create-brand modal state (small overlay similar to inventory)
  const [isNewBrandOpen, setIsNewBrandOpen] = useState(false);
  const [newBrandName, setNewBrandName] = useState('');
  const [isCreatingBrand, setIsCreatingBrand] = useState(false);

  const createBrand = async (name) => {
    const normalize = (s) => String(s || '').trim().replace(/\s+/g, ' ');
    const wanted = normalize(name);
    if (!wanted) { showNotification('El nombre no puede estar vacío', 'error'); return; }
    if (!onCreateBrand) { showNotification('Función de creación no disponible', 'error'); return; }
    try {
      setIsCreatingBrand(true);
      const created = await onCreateBrand(wanted);
      if (!created) { showNotification('No se creó la marca.', 'error'); setIsCreatingBrand(false); return; }
      let createdId = null;
      if (typeof created === 'string') createdId = created;
      else if (typeof created === 'object') createdId = created.id || null;
      // fallback: match by name
      if (!createdId) {
        const found = brands.find(b => (String(b.name || '').trim()) === wanted);
        if (found) createdId = found.id;
      }
      if (!createdId) { showNotification('Marca creada, pero no se pudo resolver su id. Revisa la consola.', 'error'); console.error('createBrand: no id', { created, brands }); setIsCreatingBrand(false); return; }
      setBrandId(createdId);
      setNewBrandName('');
      setIsNewBrandOpen(false);
    } catch (err) {
      console.error('createBrand error', err);
      showNotification('No se pudo crear la marca', 'error');
    } finally {
      setIsCreatingBrand(false);
    }
  };

  // Use an explicit handler to create inventory (avoids nested form submission issues)
  const createInventory = async (name) => {
    const normalize = (s) => String(s || '').trim().replace(/\s+/g, ' ');
    const wanted = normalize(name);
    if (!wanted) { showNotification('El nombre no puede estar vacío', 'error'); return; }
    if (!onCreateInventory) { showNotification('Función de creación no disponible', 'error'); return; }
    try {
      setIsCreatingInventory(true);
      const created = await onCreateInventory(wanted);

      // created expected shape: { id, name, ... }
      let createdId = null;

      if (!created) { showNotification('No se creó el inventario.', 'error'); return; }

      if (typeof created === 'string') {
        // If the helper returned a string, try to resolve it as an id existing in inventories
        // but do NOT treat the string as the id if it equals the provided name (avoid using name as id)
        const normalizedCreated = normalize(created);
        if (normalizedCreated !== wanted) {
          // assume it's an id
          createdId = created;
        } else {
          // returned same name: attempt to find real doc by name in inventories
          const found = inventories.find(inv => normalize(inv.name) === wanted);
          if (found) createdId = found.id;
        }
      } else if (typeof created === 'object') {
        if (created.id) createdId = created.id;
        else if (created.name) {
          const found = inventories.find(inv => normalize(inv.name) === normalize(created.name));
          if (found) createdId = found.id;
        }
      }

      // As a last resort, try to find by the wanted name in current inventories
      if (!createdId) {
        const found2 = inventories.find(inv => normalize(inv.name) === wanted);
        if (found2) createdId = found2.id;
      }

      if (!createdId) {
        // If still no id, show error and log returned value for debugging
        console.error('createInventory: could not resolve created id', { created, inventories });
        showNotification('Inventario creado, pero no se pudo resolver su id. Revisa la consola.', 'error');
        setIsCreatingInventory(false);
        return;
      }

      if (!inventoryQuantities.some(iq => iq.inventoryId === createdId)) {
        setInventoryQuantities(prev => [...prev, { inventoryId: createdId, quantity: 0 }]);
      }
      setNewInventoryName('');
      setIsNewInventoryOpen(false);
    } catch (err) {
      console.error('createInventory error', err);
      showNotification('No se pudo crear el inventario', 'error');
    } finally {
      setIsCreatingInventory(false);
    }
  };

  const handleSubmit = async (e) => {
    e?.preventDefault?.();
    // collect selected files (if any)
    let files = [];
    try {
      files = [
        ...Array.from(fileRef.current?.files || []),
        ...Array.from(cameraFileRef.current?.files || [])
      ];
    } catch (e) { files = []; }

    // progress callback to update local UI
    const progressCb = (p) => {
      // p: { fileIndex, variant, percent }
      setUploadProgress(prev => {
        const next = { ...prev };
        const idx = p.fileIndex || 0;
        next[idx] = { ...(next[idx] || {}), [p.variant]: Math.round(p.percent || 0) };
        return next;
      });
    };

    try {
      const selectedGroupObj = groupId ? productGroups.find((g) => g.groupId === groupId) : null;
      if (groupId && !String(variantLabel || '').trim()) {
        showNotification('Escribe la etiqueta individual (tono o modelo) para esta variante.', 'error', 4500);
        return;
      }
      setIsUploading(true);
      const priceChanged = productToEdit && Number(price) !== Number(productToEdit.price);
      const costChanged = productToEdit && Number(cost) !== Number(productToEdit.cost);

      // If detaching from a group, guarantee the full product name is preserved (never just "M44")
      let finalName = String(name || '').trim();
      if (!groupId && productToEdit?.groupId) {
        finalName = buildVariantFullName(productToEdit.groupName, productToEdit.variantLabel || finalName);
      }

      await onAddProduct({
        docId: productToEdit?.docId || null,
        name: finalName, price, cost, minQuantity,
        brandId,
        groupId: groupId || null,
        groupName: selectedGroupObj?.groupName || productToEdit?.groupName || null,
        groupDisplayMode: selectedGroupObj?.groupDisplayMode || productToEdit?.groupDisplayMode || null,
        groupSyncPrice: selectedGroupObj ? selectedGroupObj.groupSyncPrice !== false : true,
        priceException: Boolean(groupId && priceException),
        variantLabel: groupId ? variantLabel.trim() : '',
        variantColorHex: groupId ? variantColorHex : '',
        syncPriceOnlyToGroup: Boolean(groupId && !priceException && priceChanged && syncPriceOnlyToGroup),
        syncCostOnlyToGroup: Boolean(groupId && !priceException && costChanged && syncCostOnlyToGroup),
        inventories: inventoryQuantities.map(i => ({ inventoryId: i.inventoryId, quantity: Number(i.quantity) })),
        imageFiles: files
      }, progressCb);

      // show success toast local to the modal (visible above modal)
      try { showNotification('Producto guardado con éxito.', 'success', 5000); } catch (e) { }
    } catch (err) {
      console.error('onAddProduct failed in modal:', err);
      try { showNotification(err?.message || 'No se pudo guardar el producto.', 'error', 6000); } catch (e) { }
      // rethrow so parent (Inventory) can run its retry manager if applicable
      throw err;
    } finally {
      setIsUploading(false);
    }
  };

  if (!isOpen) return null;

  // render notification toast inside modal (keeps UI consistent with app toasts)
  const notifEl = notification.message ? (
    <div
      className={`app-toast app-toast-fixed ${notification.type}`}
      data-icon={notification.type === 'success' ? '✓' : notification.type === 'error' ? '✕' : 'ℹ'}
      role="status"
      aria-live="polite"
    >
      {notification.message}
    </div>
  ) : null;

  return (
    <div className="nmapm-backdrop" role="presentation" onClick={(e) => e.target === e.currentTarget && handleClose()}>
      {notifEl}
      <div className="nmapm-modal" role="dialog" aria-modal="true" ref={modalRef} onMouseDown={(e) => e.stopPropagation()}>
        <header className="nmapm-header">
          <h3 className="nmapm-title">{productToEdit ? 'Editar Producto' : 'Añadir Producto'}</h3>
          <button aria-label="Cerrar" className="nmapm-close" onClick={handleClose}>×</button>
        </header>

        <form className="nmapm-body" onSubmit={handleSubmit}>
          <div className="nmapm-row">
            <label className="nmapm-field">
              <span className="nmapm-label">Nombre</span>
              <input value={name} onChange={e => setName(e.target.value)} required />
            </label>

            <label className="nmapm-field">
              <span className="nmapm-label">Marca</span>
              <div className="nmapm-inline">
                <select value={brandId} onChange={e => setBrandId(e.target.value)}>
                  <option value="">Ninguna</option>
                  {brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                <button type="button" className="nmapm-btn" onClick={() => setIsNewBrandOpen(true)}>Crear</button>
              </div>
            </label>
          </div>

          <div className="nmapm-row">
            <div className="nmapm-field">
              <span className="nmapm-label">Imagen</span>
              <div className="nmapm-upload">
                <input ref={fileRef} type="file" multiple accept="image/*" onChange={handleFiles} />
                <input ref={cameraFileRef} type="file" accept="image/*" capture="environment" onChange={handleFiles} />
                <div className="nmapm-photo-card">
                  <div className="nmapm-photo-preview">
                    {imagePreviews.length > 0 ? (
                      <button
                        type="button"
                        className="nmapm-photo-preview-btn"
                        aria-label={name ? `Ver foto de ${name} en grande` : 'Ver vista previa en grande'}
                        onClick={() => { setViewerSrc(imagePreviews[0].viewerUrl || imagePreviews[0].url); setViewerOpen(true); }}
                      >
                        <img
                          src={imagePreviews[0].url}
                          alt={name ? `Foto de ${name}` : 'Vista previa del producto'}
                        />
                      </button>
                    ) : (
                      <span aria-hidden="true">Sin foto</span>
                    )}
                  </div>
                  <div className="nmapm-photo-content">
                    <strong>{imagePreviews.length ? 'Foto del producto' : 'Añade una foto'}</strong>
                    <span>
                      {imagePreviews.length
                        ? (imagePreviews[0].existing ? 'Toca la miniatura para verla en grande.' : imagePreviews[0].name)
                        : 'Elige una imagen guardada o toma una nueva con la cámara.'}
                    </span>
                    <div className="nmapm-photo-actions">
                      <button type="button" className="nmapm-upload-btn" onClick={() => fileRef.current?.click()}>
                        Elegir de galería
                      </button>
                      <button type="button" className="nmapm-camera-btn" onClick={() => cameraFileRef.current?.click()}>
                        Tomar foto
                      </button>
                    </div>
                    <div className="nmapm-upload-hint">PNG/JPG · Máx. 5 MB</div>
                  </div>
                </div>
                {imagePreviews.length > 1 && (
                  <div className="nmapm-previews">
                    {imagePreviews.slice(1).map((p, index) => (
                      <div key={index + 1} className="nmapm-thumb">
                        <img
                          src={p.url}
                          alt={p.name}
                          tabIndex={0}
                          onClick={(e) => { e.preventDefault(); e.stopPropagation(); setViewerSrc(p.viewerUrl || p.url); setViewerOpen(true); }}
                          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setViewerSrc(p.viewerUrl || p.url); setViewerOpen(true); } }}
                          style={{ cursor: 'zoom-in' }}
                        />
                        <div className="nmapm-progress">
                          {isUploading ? (
                            <div>
                              <div style={{ fontSize: '0.75rem' }}>{p.name}</div>
                              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                                <div style={{ width: 140, height: 8, background: '#eee', borderRadius: 6 }}>
                                  <div style={{ width: `${uploadProgress[index + 1]?.full || 0}%`, height: '100%', background: '#2b8aef', borderRadius: 6 }} />
                                </div>
                                <div style={{ fontSize: '0.75rem', minWidth: 36 }}>{uploadProgress[index + 1]?.full ?? 0}%</div>
                              </div>
                            </div>
                          ) : (
                            <div style={{ fontSize: '0.75rem', textAlign: 'center' }}>{p.name}</div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {/* Image viewer for previews */}
                <ImageViewerModal isOpen={viewerOpen} onClose={() => setViewerOpen(false)} src={viewerSrc} alt={name || 'Imagen'} />
                {/* Create Brand Modal (small overlay) */}
                {isNewBrandOpen && (
                  <div className="nmapm-create-modal" role="dialog" aria-modal="true" onClick={(e) => e.target === e.currentTarget && setIsNewBrandOpen(false)}>
                    <div className="nmapm-create-card" onMouseDown={(e) => e.stopPropagation()}>
                      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                        <h4 style={{ margin: 0 }}>Crear Nueva Marca</h4>
                        <button type="button" className="nmapm-close" aria-label="Cerrar" onClick={(e) => { e.stopPropagation(); e.preventDefault(); setIsNewBrandOpen(false); }}>×</button>
                      </header>
                      <div>
                        <label style={{ display: 'block', marginBottom: 8 }}>
                          Nombre de la Marca
                          <input
                            value={newBrandName}
                            onChange={e => setNewBrandName(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); createBrand(newBrandName); } }}
                            placeholder="Ej: Marca Nueva"
                            style={{ display: 'block', width: '100%', marginTop: 6, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--nmapm-input-border)', background: 'var(--nmapm-input-bg)', color: 'var(--nmapm-text)' }}
                          />
                        </label>
                        <div className="nmapm-create-actions" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
                          <button type="button" className="nmapm-btn" onClick={(e) => { e.stopPropagation(); e.preventDefault(); setIsNewBrandOpen(false); }} disabled={isCreatingBrand}>Cancelar</button>
                          <button type="button" className="nmapm-btn primary" onClick={(e) => { e.stopPropagation(); e.preventDefault(); createBrand(newBrandName); }} disabled={isCreatingBrand}>{isCreatingBrand ? 'Creando...' : 'Crear'}</button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            <label className="nmapm-field">
              <span className="nmapm-label">Costo</span>
              <input type="number" step="0.01" value={cost} onChange={e => handleCostChange(e.target.value)} />

              <span className="nmapm-label">Precio</span>
              <input className='price-input' type="number" step="0.01" value={price} onChange={e => handlePriceChange(e.target.value)} />

                <br />
              <span className="nmapm-label">Porcentaje de ganancia (%)</span>
              <div className="nmapm-percent-wrapper" title="Porcentaje de ganancia">
               <input
                 className="price-input nmapm-input-percent"
                 type="number"
                 step="0.01"
                 value={marginPercent}
                 onChange={e => handleMarginChange(e.target.value)}
                 aria-label="Porcentaje de ganancia"
               />
               <span className="nmapm-percent-suffix"> %</span>
             </div>

              {/* aca ponemos el calculo del precio ajustado */}
              {(adjustedPrices && price > 0) && (
                <div className="nmapm-adjusted-price">
                  <i>Precio ajustado: <strong>{adjustedPrices.adjustedUSDLabel} / {adjustedPrices.adjustedBsLabel}</strong></i>
                </div>
              )}
            </label>
          </div>

          {productGroups.length > 0 && (() => {
            const activeGroupObj = groupId ? productGroups.find((g) => g.groupId === groupId) : null;
            const formulaPreview = activeGroupObj
              ? buildVariantFullName(activeGroupObj.groupName, variantLabel || name)
              : '';
            const priceChanged = Boolean(productToEdit && Number(price) !== Number(productToEdit.price));
            const costChanged = Boolean(productToEdit && Number(cost) !== Number(productToEdit.cost));
            const siblingsCount = activeGroupObj
              ? Math.max(0, (activeGroupObj.members || []).filter((m) => (m.docId || String(m.id)) !== productToEdit?.docId && !m.priceException).length)
              : 0;
            const siblingExceptionsCount = activeGroupObj
              ? (activeGroupObj.members || []).filter((m) => (m.docId || String(m.id)) !== productToEdit?.docId && m.priceException).length
              : 0;

            return (
              <div className="nmapm-section nmapm-variant-section">
                <div className="nmapm-section-header">
                  <div>
                    <span className="nmapm-label">Grupo de variantes (opcional)</span>
                    <small className="nmapm-help">
                      Asocia este producto a una familia. Al separarlo conservará su nombre completo.
                    </small>
                  </div>
                </div>

                <div className="nmapm-variant-grid">
                  <label className="nmapm-field">
                    <span className="nmapm-label">Grupo (pre-etiqueta)</span>
                    <select
                      value={groupId}
                      onChange={(e) => {
                        const nextGid = e.target.value;
                        setSyncPriceOnlyToGroup(false);
                        setSyncCostOnlyToGroup(false);
                        if (!nextGid) {
                          if (productToEdit?.groupId) {
                            setName(buildVariantFullName(productToEdit.groupName, variantLabel || name));
                          }
                          setGroupId('');
                          return;
                        }
                        const targetGrp = productGroups.find((g) => g.groupId === nextGid);
                        if (!targetGrp) {
                          setGroupId(nextGid);
                          return;
                        }
                        // Strip group prefix to prefill a clean individual model/tone label
                        const grpLower = String(targetGrp.groupName || '').trim().toLowerCase();
                        const rawName = String(name || '').trim();
                        let suggestedLabel = String(variantLabel || '').trim();
                        if (!suggestedLabel && rawName) {
                          if (grpLower && rawName.toLowerCase().startsWith(grpLower) && rawName.length > grpLower.length) {
                            suggestedLabel = rawName.slice(grpLower.length).replace(/^[\s\-–—/:·,]+/g, '').trim();
                          } else {
                            suggestedLabel = rawName;
                          }
                        }
                        const usedColors = (targetGrp.members || [])
                          .map((m) => m.variantColorHex)
                          .filter(Boolean);
                        const suggestedColor = variantColorHex || pickNextDistinctColor(usedColors);
                        setVariantPrompt({
                          groupObj: targetGrp,
                          label: suggestedLabel,
                          colorHex: suggestedColor,
                        });
                      }}
                    >
                      <option value="">Sin grupo (producto independiente)</option>
                      {productGroups.map((g) => (
                        <option key={g.groupId} value={g.groupId}>
                          {g.groupName} ({g.memberCount} variantes)
                        </option>
                      ))}
                    </select>
                  </label>

                  {groupId && (
                    <label className="nmapm-field">
                      <span className="nmapm-label">Etiqueta individual (tono / modelo)</span>
                      <input
                        type="text"
                        placeholder="Ej. Rojo M44"
                        value={variantLabel}
                        onChange={(e) => {
                          const nextLbl = e.target.value;
                          setVariantLabel(nextLbl);
                          if (activeGroupObj && nextLbl.trim()) {
                            setName(buildVariantFullName(activeGroupObj.groupName, nextLbl));
                          }
                        }}
                      />
                    </label>
                  )}
                </div>

                {groupId && (
                  <>
                    <div className="nmapm-variant-extras">
                      <div className="nmapm-color-box">
                        <span className="nmapm-label">Color de muestra (opcional)</span>
                        <div className="nmapm-color-controls">
                          <input
                            type="color"
                            className="nmapm-color-input"
                            value={variantColorHex || '#ec4899'}
                            onChange={(e) => setVariantColorHex(e.target.value)}
                            aria-label="Color de muestra"
                          />
                          {variantColorHex ? (
                            <>
                              <span className="nmapm-color-code">{variantColorHex}</span>
                              <button
                                type="button"
                                className="nmapm-color-clear-btn"
                                onClick={() => setVariantColorHex('')}
                              >
                                Quitar color
                              </button>
                            </>
                          ) : (
                            <span className="nmapm-color-none">Sin color asignado</span>
                          )}
                        </div>
                      </div>

                      <label className="nmapm-exc-toggle">
                        <input
                          type="checkbox"
                          checked={priceException}
                          onChange={(e) => {
                            setPriceException(e.target.checked);
                            if (e.target.checked) {
                              setSyncPriceOnlyToGroup(false);
                              setSyncCostOnlyToGroup(false);
                            }
                          }}
                        />
                        <span>
                          <strong>Excepción de precio</strong>
                          <small>Mantiene su costo y precio propios al actualizar el grupo</small>
                        </span>
                      </label>
                    </div>

                    {formulaPreview && (
                      <div className="nmapm-formula-preview">
                        <span>Nombre completo:</span>{' '}
                        <strong>{formulaPreview}</strong>
                      </div>
                    )}

                    {!priceException && activeGroupObj?.groupSyncPrice !== false && (priceChanged || costChanged) && (
                      siblingsCount > 0 ? (
                        <div className="nmapm-sync-choices">
                          <div className="nmapm-sync-title">
                            ¿Aplicar también a las otras {siblingsCount} variante{siblingsCount === 1 ? '' : 's'} de &ldquo;{activeGroupObj.groupName}&rdquo;?
                            {siblingExceptionsCount > 0 && (
                              <span> ({siblingExceptionsCount} con excepción no se tocarán)</span>
                            )}
                          </div>
                          {costChanged && (
                            <label className="nmapm-sync-check">
                              <input
                                type="checkbox"
                                checked={syncCostOnlyToGroup}
                                onChange={(e) => setSyncCostOnlyToGroup(e.target.checked)}
                              />
                              <span>Actualizar solo <strong>Costo (${Number(cost || 0).toFixed(2)})</strong> en el resto del grupo</span>
                            </label>
                          )}
                          {priceChanged && (
                            <label className="nmapm-sync-check">
                              <input
                                type="checkbox"
                                checked={syncPriceOnlyToGroup}
                                onChange={(e) => setSyncPriceOnlyToGroup(e.target.checked)}
                              />
                              <span>Actualizar solo <strong>Precio (${Number(price || 0).toFixed(2)})</strong> en el resto del grupo</span>
                            </label>
                          )}
                        </div>
                      ) : siblingExceptionsCount > 0 ? (
                        <div className="nmapm-formula-preview">
                          <span>Las demás variantes de este grupo ({siblingExceptionsCount}) están marcadas como excepción de precio y no se modificarán.</span>
                        </div>
                      ) : null
                    )}
                  </>
                )}
              </div>
            );
          })()}

          <div className="nmapm-section">
            <div className="nmapm-section-header">
              <div>
                <span className="nmapm-label">Existencias por inventario</span>
                <small className="nmapm-help">Asigna las unidades disponibles en cada ubicación.</small>
              </div>
              <button type="button" className="nmapm-btn-ghost nmapm-create-inventory" onClick={() => setIsNewInventoryOpen(true)}>+ Crear inventario</button>
            </div>

            <div className="nmapm-inventories">
              {inventoryQuantities.map(iq => {
                const inv = inventories.find(x => x.id === iq.inventoryId) || {};
                return (
                  <div key={iq.inventoryId} className="nmapm-inv-row">
                    <span className="nmapm-inv-name">{inv.name || iq.inventoryId}</span>
                    <label className="nmapm-inv-controls">
                      <span>Unidades</span>
                      <input type="number" min="0" step="1" value={iq.quantity} aria-label={`Cantidad en ${inv.name || iq.inventoryId}`} onChange={e => handleQtyChange(iq.inventoryId, e.target.value)} />
                    </label>
                  </div>
                );
              })}
              {inventoryQuantities.length === 0 && (
                <p className="nmapm-empty-inventories">No hay inventarios creados todavía.</p>
              )}
            </div>
          </div>

          <footer className="nmapm-footer">
            <div className="nmapm-actions">
              <button type="button" className="nmapm-btn" onClick={handleClose} disabled={loading}>Cancelar</button>
              {productToEdit && (
                <button type="button" className="nmapm-btn danger small" onClick={() => setShowDeleteConfirm(true)} disabled={loading}>Eliminar</button>
              )}
              <button type="submit" className="nmapm-btn primary big" disabled={loading || isUploading}>{loading || isUploading ? 'Guardando...' : (productToEdit ? 'Guardar' : 'Crear')}</button>
            </div>
          </footer>

          {showDeleteConfirm && (
            <div className="nmapm-confirm" role="dialog" aria-modal="true">
              <div className="nmapm-confirm-card">
                <div className="nmapm-confirm-text">¿Seguro que deseas eliminar este producto?</div>
                <div className="nmapm-confirm-actions">
                  <button type="button" className="nmapm-btn" onClick={() => setShowDeleteConfirm(false)} disabled={loading}>No</button>
                  <button type="button" className="nmapm-btn danger" onClick={async () => {
                    try {
                      setShowDeleteConfirm(false);
                      await onDeleteProduct && onDeleteProduct(productToEdit?.docId);
                    } catch (err) {
                      console.error(err);
                    }
                  }} disabled={loading}>Sí, eliminar</button>
                </div>
              </div>
            </div>
          )}

          {/* Modal obligatorio al elegir un grupo: pide etiqueta del modelo/tono + color */}
          {variantPrompt && (
            <div
              className="nmapm-create-modal"
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.target === e.currentTarget && setVariantPrompt(null)}
            >
              <div className="nmapm-create-card" onMouseDown={(e) => e.stopPropagation()}>
                <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                  <h4 style={{ margin: 0 }}>Añadir a &ldquo;{variantPrompt.groupObj.groupName}&rdquo;</h4>
                  <button type="button" className="nmapm-close" aria-label="Cerrar" onClick={() => setVariantPrompt(null)}>×</button>
                </header>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <label style={{ display: 'block', margin: 0 }}>
                    <span className="nmapm-label">Tono / Modelo individual *</span>
                    <input
                      autoFocus
                      type="text"
                      placeholder="Ej. Rojo M44, T 003, Verde..."
                      value={variantPrompt.label}
                      onChange={(e) => setVariantPrompt((prev) => prev ? { ...prev, label: e.target.value } : null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          const clean = String(variantPrompt.label || '').trim();
                          if (!clean) return;
                          setGroupId(variantPrompt.groupObj.groupId);
                          setVariantLabel(clean);
                          setVariantColorHex(variantPrompt.colorHex || '');
                          setName(buildVariantFullName(variantPrompt.groupObj.groupName, clean));
                          setVariantPrompt(null);
                        }
                      }}
                      style={{ display: 'block', width: '100%', marginTop: 6, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--nmapm-input-border)', background: 'var(--nmapm-input-bg)', color: 'var(--nmapm-text)' }}
                    />
                  </label>

                  <div className="nmapm-color-box">
                    <span className="nmapm-label">Color de muestra (asignado automáticamente, editable)</span>
                    <div className="nmapm-color-controls">
                      <input
                        type="color"
                        className="nmapm-color-input"
                        value={variantPrompt.colorHex || '#ec4899'}
                        onChange={(e) => setVariantPrompt((prev) => prev ? { ...prev, colorHex: e.target.value } : null)}
                      />
                      {variantPrompt.colorHex ? (
                        <>
                          <span className="nmapm-color-code">{variantPrompt.colorHex}</span>
                          <button
                            type="button"
                            className="nmapm-color-clear-btn"
                            onClick={() => setVariantPrompt((prev) => prev ? { ...prev, colorHex: '' } : null)}
                          >
                            Quitar color
                          </button>
                        </>
                      ) : (
                        <span className="nmapm-color-none">Sin color</span>
                      )}
                    </div>
                  </div>

                  {String(variantPrompt.label || '').trim() && (
                    <div className="nmapm-formula-preview">
                      <span>Nombre final:</span>{' '}
                      <strong>{buildVariantFullName(variantPrompt.groupObj.groupName, variantPrompt.label)}</strong>
                    </div>
                  )}

                  <div className="nmapm-create-actions" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
                    <button type="button" className="nmapm-btn" onClick={() => setVariantPrompt(null)}>Cancelar</button>
                    <button
                      type="button"
                      className="nmapm-btn primary"
                      disabled={!String(variantPrompt.label || '').trim()}
                      onClick={() => {
                        const clean = String(variantPrompt.label || '').trim();
                        if (!clean) return;
                        setGroupId(variantPrompt.groupObj.groupId);
                        setVariantLabel(clean);
                        setVariantColorHex(variantPrompt.colorHex || '');
                        setName(buildVariantFullName(variantPrompt.groupObj.groupName, clean));
                        setVariantPrompt(null);
                      }}
                    >
                      Confirmar variante
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Create Inventory Modal (small overlay) */}
          {isNewInventoryOpen && (
            <div className="nmapm-create-modal" role="dialog" aria-modal="true" onClick={(e) => e.target === e.currentTarget && setIsNewInventoryOpen(false)}>
              <div className="nmapm-create-card" onMouseDown={(e) => e.stopPropagation()}>
                <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                  <h4 style={{ margin: 0 }}>Crear Nuevo Inventario</h4>
                  <button type="button" className="nmapm-close" aria-label="Cerrar" onClick={(e) => { e.stopPropagation(); e.preventDefault(); setIsNewInventoryOpen(false); }}>×</button>
                </header>
                <div>
                  <label style={{ display: 'block', marginBottom: 8 }}>
                    Nombre del Inventario
                    <input
                      value={newInventoryName}
                      onChange={e => setNewInventoryName(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); createInventory(newInventoryName); } }}
                      placeholder="Ej: Bodega Principal"
                      style={{ display: 'block', width: '100%', marginTop: 6, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--nmapm-input-border)', background: 'var(--nmapm-input-bg)', color: 'var(--nmapm-text)' }}
                    />
                  </label>
                  <div className="nmapm-create-actions" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
                    <button type="button" className="nmapm-btn" onClick={(e) => { e.stopPropagation(); e.preventDefault(); setIsNewInventoryOpen(false); }} disabled={isCreatingInventory}>Cancelar</button>
                    <button type="button" className="nmapm-btn primary" onClick={(e) => { e.stopPropagation(); e.preventDefault(); createInventory(newInventoryName); }} disabled={isCreatingInventory}>{isCreatingInventory ? 'Creando...' : 'Crear'}</button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}

export default NewModalAddProductModal;
