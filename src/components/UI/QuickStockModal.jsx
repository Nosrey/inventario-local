import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useData } from '../../context/DataProvider.jsx';
import {
  getDefaultWarehouseInventory,
  isWarehouseInventory,
  quickAdjustProductStock,
  quickRestockFromInventory,
} from '../../utils/inventoryActions';
import './QuickStockModal.css';

const RESTOCK_REASON = 'Reposición rápida';
const QUICK_REASONS = [
  'Conteo físico',
  'Dañado / merma',
  RESTOCK_REASON,
];

function QuickStockModal({
  isOpen,
  onClose,
  product,
  inventories = [],
  initialInventoryId = null,
  db,
  user,
  isOnline = true,
  onSuccess,
  onError,
}) {
  const { patchInventoryStockLocal } = useData();
  const realInventories = useMemo(
    () => (inventories || []).filter((i) => i && i.id && i.id !== 'total'),
    [inventories]
  );

  const [selectedInvId, setSelectedInvId] = useState('');
  const [sourceInvId, setSourceInvId] = useState('');
  const [deductFromSource, setDeductFromSource] = useState(false);
  const [qtyInput, setQtyInput] = useState('0');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [localError, setLocalError] = useState('');
  const inputRef = useRef(null);

  const productDocId = product?.docId || (product?.id != null ? String(product.id) : null);

  const currentInvObj = useMemo(
    () => realInventories.find((i) => i.id === selectedInvId) || realInventories[0] || null,
    [realInventories, selectedInvId]
  );

  const otherInventories = useMemo(
    () => realInventories.filter((i) => i.id !== currentInvObj?.id),
    [realInventories, currentInvObj?.id]
  );

  const defaultSourceInv = useMemo(
    () => getDefaultWarehouseInventory(realInventories, currentInvObj?.id || null),
    [realInventories, currentInvObj?.id]
  );

  const sourceInvObj = useMemo(
    () => otherInventories.find((i) => i.id === sourceInvId) || defaultSourceInv || null,
    [otherInventories, sourceInvId, defaultSourceInv]
  );

  const currentQty = useMemo(() => {
    if (!currentInvObj || !productDocId) return 0;
    return Math.max(0, Math.trunc(Number(currentInvObj?.products?.[productDocId]?.quantity) || 0));
  }, [currentInvObj, productDocId]);

  const sourceQty = useMemo(() => {
    if (!sourceInvObj || !productDocId) return 0;
    return Math.max(0, Math.trunc(Number(sourceInvObj?.products?.[productDocId]?.quantity) || 0));
  }, [sourceInvObj, productDocId]);

  useEffect(() => {
    if (!isOpen || !productDocId) return;
    const picked =
      (initialInventoryId && initialInventoryId !== 'total' && realInventories.some((i) => i.id === initialInventoryId))
        ? initialInventoryId
        : (realInventories[0]?.id || '');
    setSelectedInvId(picked);
    const inv = realInventories.find((i) => i.id === picked);
    const qty = Math.max(0, Math.trunc(Number(inv?.products?.[productDocId]?.quantity) || 0));
    const defSrc = getDefaultWarehouseInventory(realInventories, picked);
    setSourceInvId(defSrc?.id || '');
    setDeductFromSource(false);
    setQtyInput(String(qty));
    setReason('');
    setLocalError('');
    setSaving(false);
    const t = setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 35);
    return () => clearTimeout(t);
  }, [isOpen, productDocId, initialInventoryId, realInventories]);

  // Sync qty input and default warehouse source when user switches target inventory
  const handleInventorySwitch = (nextInvId) => {
    setSelectedInvId(nextInvId);
    const inv = realInventories.find((i) => i.id === nextInvId);
    const qty = Math.max(0, Math.trunc(Number(inv?.products?.[productDocId]?.quantity) || 0));
    const defSrc = getDefaultWarehouseInventory(realInventories, nextInvId);
    setSourceInvId(defSrc?.id || '');
    setQtyInput(String(qty));
    setLocalError('');
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape' && !saving) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, saving, onClose]);

  if (!isOpen || !product || !productDocId) return null;

  const parsedNext = qtyInput.trim() === '' ? NaN : Math.max(0, Math.trunc(Number(qtyInput)));
  const isValidQty = Number.isFinite(parsedNext) && parsedNext >= 0;
  const delta = isValidQty ? parsedNext - currentQty : 0;

  const canDeductFromSource = Boolean(sourceInvObj && otherInventories.length > 0);
  const isRestockReason = reason === RESTOCK_REASON;
  const showRestockBox = isRestockReason && canDeductFromSource && delta >= 0;
  const willExecuteRestockTransfer = showRestockBox && deductFromSource && delta > 0;
  const previewDeducted = willExecuteRestockTransfer ? Math.min(sourceQty, delta) : 0;
  const previewSourceAfter = Math.max(0, sourceQty - previewDeducted);
  const sourceShortfall = willExecuteRestockTransfer && sourceQty < delta ? delta - sourceQty : 0;

  const stepQty = (deltaStep) => {
    const base = isValidQty ? parsedNext : currentQty;
    setQtyInput(String(Math.max(0, base + deltaStep)));
    setLocalError('');
  };

  const handleSelectReasonChip = (chipReason) => {
    setLocalError('');
    if (reason === chipReason) {
      setReason('');
      setDeductFromSource(false);
      return;
    }
    setReason(chipReason);
    if (chipReason === RESTOCK_REASON && canDeductFromSource) {
      setDeductFromSource(true);
    } else {
      setDeductFromSource(false);
    }
  };

  const handleSave = async (e) => {
    if (e) e.preventDefault();
    if (saving) return;
    if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      setLocalError('Sin conexión: necesitas internet para corregir el stock.');
      return;
    }
    if (!currentInvObj) {
      setLocalError('No hay inventario disponible.');
      return;
    }
    if (!isValidQty) {
      setLocalError('Ingresa una cantidad válida (0 o mayor).');
      return;
    }
    if (parsedNext === currentQty) {
      onClose();
      return;
    }

    setSaving(true);
    setLocalError('');
    try {
      let res;
      if (willExecuteRestockTransfer && sourceInvObj) {
        res = await quickRestockFromInventory({
          db,
          user,
          productDocId,
          productNumericId: product.id ?? null,
          productName: product.name || '',
          sourceInventoryId: sourceInvObj.id,
          sourceInventoryName: sourceInvObj.name || sourceInvObj.id,
          targetInventoryId: currentInvObj.id,
          targetInventoryName: currentInvObj.name || currentInvObj.id,
          quantityToAdd: delta,
          reason: reason || RESTOCK_REASON,
        });
      } else {
        const otherInventoriesStock = realInventories.reduce((acc, inv) => {
          if (inv.id === currentInvObj.id) return acc;
          return acc + Math.max(0, Math.trunc(Number(inv?.products?.[productDocId]?.quantity) || 0));
        }, 0);
        res = await quickAdjustProductStock({
          db,
          user,
          productDocId,
          productNumericId: product.id ?? null,
          productName: product.name || '',
          inventoryId: currentInvObj.id,
          inventoryName: currentInvObj.name || currentInvObj.id,
          nextQuantity: parsedNext,
          otherInventoriesStock,
          reason,
        });
      }
      if (res?.changed && typeof patchInventoryStockLocal === 'function') {
        const patches = [
          {
            inventoryId: currentInvObj.id,
            productDocId,
            quantity: res.after,
          },
        ];
        if (res.isQuickRestock && res.sourceInventoryId) {
          patches.push({
            inventoryId: res.sourceInventoryId,
            productDocId,
            quantity: res.sourceAfter,
          });
        }
        patchInventoryStockLocal(patches);
      }
      if (onSuccess) {
        onSuccess({
          ...res,
          productDocId,
          productName: product.name || '',
          inventoryId: currentInvObj.id,
          inventoryName: currentInvObj.name || currentInvObj.id,
        });
      }
      onClose();
    } catch (err) {
      console.error('QuickStockModal save error:', err);
      const msg = err?.message || 'No se pudo actualizar el stock.';
      setLocalError(msg);
      if (onError) onError(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="qsm-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qsm-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <form className="qsm-card" onSubmit={handleSave}>
        <div className="qsm-header">
          <div>
            <h3 id="qsm-title" className="qsm-title">Ajuste rápido de stock</h3>
            <p className="qsm-subtitle">
              {product.name || 'Producto'} {product.id != null ? `· ID ${product.id}` : ''}
            </p>
          </div>
          <button
            type="button"
            className="qsm-close"
            onClick={onClose}
            disabled={saving}
            aria-label="Cerrar"
          >
            ×
          </button>
        </div>

        <div className="qsm-body">
          {realInventories.length > 1 && (
            <label className="qsm-field">
              <span>Inventario</span>
              <select
                value={currentInvObj?.id || ''}
                onChange={(e) => handleInventorySwitch(e.target.value)}
                disabled={saving}
              >
                {realInventories.map((inv) => {
                  const invQty = Math.max(0, Math.trunc(Number(inv?.products?.[productDocId]?.quantity) || 0));
                  return (
                    <option key={inv.id} value={inv.id}>
                      {inv.name || inv.id} (Stock actual: {invQty})
                    </option>
                  );
                })}
              </select>
            </label>
          )}

          <div className="qsm-current-row">
            <span className="qsm-muted">
              Stock actual en <strong>{currentInvObj?.name || 'Inventario'}</strong>
            </span>
            <span className="qsm-current-badge">{currentQty}</span>
          </div>

          <div className="qsm-stepper">
            <button
              type="button"
              className="qsm-step-btn"
              onClick={() => stepQty(-1)}
              disabled={saving || (isValidQty && parsedNext <= 0)}
              aria-label="Restar 1"
            >
              −
            </button>
            <input
              ref={inputRef}
              type="number"
              min={0}
              step={1}
              inputMode="numeric"
              className="qsm-qty-input"
              value={qtyInput}
              onChange={(e) => {
                setQtyInput(e.target.value);
                setLocalError('');
              }}
              disabled={saving}
              aria-label="Nuevo stock"
            />
            <button
              type="button"
              className="qsm-step-btn"
              onClick={() => stepQty(1)}
              disabled={saving}
              aria-label="Sumar 1"
            >
              +
            </button>
          </div>

          <div className="qsm-quick-pills">
            {currentQty > 0 && (
              <button
                type="button"
                className="qsm-pill danger"
                onClick={() => setQtyInput('0')}
                disabled={saving}
              >
                Poner en 0
              </button>
            )}
            <button type="button" className="qsm-pill" onClick={() => stepQty(1)} disabled={saving}>+1</button>
            <button type="button" className="qsm-pill" onClick={() => stepQty(5)} disabled={saving}>+5</button>
            <button type="button" className="qsm-pill" onClick={() => stepQty(10)} disabled={saving}>+10</button>
            {isValidQty && delta !== 0 && (
              <span className={`qsm-delta ${delta > 0 ? 'pos' : 'neg'}`}>
                {delta > 0 ? `+${delta}` : delta} uds
              </span>
            )}
          </div>

          <label className="qsm-field">
            <span>Motivo (opcional, se guarda en historial)</span>
            <input
              type="text"
              placeholder="Ej. Conteo físico, merma..."
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={saving}
            />
          </label>

          <div className="qsm-reason-chips">
            {QUICK_REASONS.map((r) => {
              const isRestockChip = r === RESTOCK_REASON;
              return (
                <button
                  key={r}
                  type="button"
                  className={`qsm-reason-chip${reason === r ? ' active' : ''}${isRestockChip ? ' is-restock' : ''}`}
                  onClick={() => handleSelectReasonChip(r)}
                  disabled={saving}
                >
                  {isRestockChip && canDeductFromSource ? `⇄ ${r}` : r}
                </button>
              );
            })}
          </div>

          {showRestockBox && sourceInvObj && (
            <div className={`qsm-restock-box${deductFromSource ? ' is-active' : ''}${sourceShortfall > 0 ? ' is-warn' : ''}`}>
              <div className="qsm-restock-top">
                <label className="qsm-restock-toggle">
                  <input
                    type="checkbox"
                    checked={deductFromSource}
                    onChange={(e) => setDeductFromSource(e.target.checked)}
                    disabled={saving}
                  />
                  <span>
                    Descontar de <strong>{sourceInvObj.name || sourceInvObj.id}</strong>
                    {isWarehouseInventory(sourceInvObj) ? ' (Almacén)' : ''}
                  </span>
                </label>
                {otherInventories.length > 1 && deductFromSource && (
                  <select
                    className="qsm-restock-src-select"
                    value={sourceInvObj.id}
                    onChange={(e) => setSourceInvId(e.target.value)}
                    disabled={saving}
                    aria-label="Inventario origen de reposición"
                  >
                    {otherInventories.map((inv) => {
                      const q = Math.max(0, Math.trunc(Number(inv?.products?.[productDocId]?.quantity) || 0));
                      return (
                        <option key={inv.id} value={inv.id}>
                          {inv.name} ({q})
                        </option>
                      );
                    })}
                  </select>
                )}
              </div>

              {deductFromSource && (
                <div className="qsm-restock-preview">
                  {delta > 0 ? (
                    <>
                      <span className="qsm-flow-pill src">
                        {sourceInvObj.name}: {sourceQty} → <strong>{previewSourceAfter}</strong>
                      </span>
                      <span className="qsm-flow-arrow" aria-hidden="true">→</span>
                      <span className="qsm-flow-pill dst">
                        {currentInvObj?.name}: {currentQty} → <strong>{parsedNext}</strong>
                      </span>
                    </>
                  ) : (
                    <span className="qsm-restock-hint">
                      Sube la cantidad (+1, +5, +10) para transferir desde {sourceInvObj.name} (disponible: {sourceQty}).
                    </span>
                  )}
                </div>
              )}

              {deductFromSource && sourceShortfall > 0 && (
                <div className="qsm-restock-warn">
                  ⚠ {sourceInvObj.name} solo tiene {sourceQty} uds: quedará en 0 (se descontarán {previewDeducted} y se sumarán {delta} en {currentInvObj?.name}).
                </div>
              )}
            </div>
          )}

          {localError && <div className="qsm-error" role="alert">{localError}</div>}
        </div>

        <div className="qsm-footer">
          <button type="button" className="qsm-btn secondary" onClick={onClose} disabled={saving}>
            Cancelar
          </button>
          <button
            type="submit"
            className="qsm-btn primary"
            disabled={saving || !isValidQty || delta === 0}
          >
            {saving
              ? 'Guardando...'
              : delta === 0
                ? 'Sin cambios'
                : willExecuteRestockTransfer && sourceInvObj
                  ? `Reponer desde ${sourceInvObj.name} (+${delta})`
                  : `Guardar (${currentQty} → ${parsedNext})`}
          </button>
        </div>
      </form>
    </div>
  );
}

export default QuickStockModal;
