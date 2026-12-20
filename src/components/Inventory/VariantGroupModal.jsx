import React, { useEffect, useMemo, useState } from 'react';
import {
  buildVariantFullName,
  detectCommonPrefixAndLabels,
  pickNextDistinctColor,
  saveProductGroupBatch,
  ungroupProductsBatch,
} from '../../utils/productVariants';
import './VariantGroupModal.css';

function VariantGroupModal({
  isOpen,
  onClose,
  selectedProducts = [],
  existingGroup = null,
  allGroups = [],
  productsMap = null,
  db,
  user,
  isOnline = true,
  onSaved,
  onError,
}) {
  const isEditMode = Boolean(existingGroup && existingGroup.groupId);

  const [targetGroupId, setTargetGroupId] = useState('');
  const [groupName, setGroupName] = useState('');
  const [displayMode, setDisplayMode] = useState('grouped'); // 'grouped' | 'separate'
  const [syncPrice, setSyncPrice] = useState(true);
  const [applyNameFormula, setApplyNameFormula] = useState(true);
  const [bulkCostInput, setBulkCostInput] = useState('');
  const [bulkPriceInput, setBulkPriceInput] = useState('');
  const [bulkFeedback, setBulkFeedback] = useState('');
  const [rows, setRows] = useState([]);
  const [removedMembers, setRemovedMembers] = useState([]);
  const [saving, setSaving] = useState(false);
  const [dissolving, setDissolving] = useState(false);
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setLocalError('');
    setBulkFeedback('');
    setSaving(false);
    setDissolving(false);
    setRemovedMembers([]);

    if (existingGroup && existingGroup.groupId) {
      setTargetGroupId(existingGroup.groupId);
      setGroupName(existingGroup.groupName || '');
      setDisplayMode(existingGroup.groupDisplayMode === 'separate' ? 'separate' : 'grouped');
      setSyncPrice(existingGroup.groupSyncPrice !== false);
      setApplyNameFormula(true);
      const members = (existingGroup.members || []).map((m) => ({
        docId: m.docId || String(m.id),
        id: m.id,
        name: m.name || '',
        groupName: m.groupName || existingGroup.groupName || '',
        price: m.price !== undefined && m.price !== null ? String(m.price) : '0',
        cost: m.cost !== undefined && m.cost !== null ? String(m.cost) : '0',
        priceException: Boolean(m.priceException),
        variantLabel: String(m.variantLabel || m.name || '').trim(),
        variantColorHex: String(m.variantColorHex || '').trim(),
      }));
      setRows(members);
      const firstRegular = members.find((m) => !m.priceException) || members[0];
      setBulkPriceInput(firstRegular ? firstRegular.price : '');
      setBulkCostInput(firstRegular ? firstRegular.cost : '');
    } else {
      const detected = detectCommonPrefixAndLabels(selectedProducts);
      setTargetGroupId('');
      setGroupName(detected.suggestedGroupName || selectedProducts[0]?.name || '');
      setDisplayMode('grouped');
      setSyncPrice(true);
      setApplyNameFormula(true);
      const mapped = detected.suggestedVariants.map((v) => ({
        ...v,
        price: String(v.price ?? 0),
        cost: String(v.cost ?? 0),
        priceException: Boolean(v.priceException),
      }));
      setRows(mapped);
      const first = mapped[0];
      setBulkPriceInput(first ? first.price : '');
      setBulkCostInput(first ? first.cost : '');
    }
  }, [isOpen, existingGroup, selectedProducts]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape' && !saving && !dissolving) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, saving, dissolving, onClose]);

  const selectedMergeGroup = useMemo(() => {
    if (isEditMode || !targetGroupId) return null;
    return (allGroups || []).find((g) => g.groupId === targetGroupId) || null;
  }, [isEditMode, targetGroupId, allGroups]);

  const exceptionsCount = useMemo(
    () => rows.filter((r) => r.priceException).length,
    [rows]
  );
  const regularCount = rows.length - exceptionsCount;

  const handleMergeGroupChange = (gid) => {
    setTargetGroupId(gid);
    if (!gid) return;
    const found = (allGroups || []).find((g) => g.groupId === gid);
    if (!found) return;
    setGroupName(found.groupName || '');
    setDisplayMode(found.groupDisplayMode === 'separate' ? 'separate' : 'grouped');
    setSyncPrice(found.groupSyncPrice !== false);

    const prefixLower = String(found.groupName || '').trim().toLowerCase();
    const usedColors = (found.members || []).map((m) => m.variantColorHex).filter(Boolean);
    setRows((prev) =>
      prev.map((r) => {
        let nextColor = r.variantColorHex;
        if (!nextColor || usedColors.some((u) => u.toLowerCase() === nextColor.toLowerCase())) {
          nextColor = pickNextDistinctColor(usedColors);
        }
        usedColors.push(nextColor);
        const lowerName = String(r.name || '').trim().toLowerCase();
        if (prefixLower && lowerName.startsWith(prefixLower) && lowerName.length > prefixLower.length) {
          const rest = String(r.name || '')
            .trim()
            .slice(prefixLower.length)
            .replace(/^[\s\-–—/:·,]+/g, '')
            .trim();
          if (rest) return { ...r, variantLabel: rest, variantColorHex: nextColor };
        }
        return { ...r, variantColorHex: nextColor };
      })
    );
  };

  if (!isOpen) return null;

  const updateRow = (docId, patch) => {
    setRows((prev) => prev.map((r) => (r.docId === docId ? { ...r, ...patch } : r)));
  };

  const removeRow = (docId) => {
    const target = rows.find((r) => r.docId === docId);
    setRows((prev) => prev.filter((r) => r.docId !== docId));
    if (isEditMode && target) {
      setRemovedMembers((prev) =>
        prev.some((m) => m.docId === docId) ? prev : [...prev, target]
      );
    }
  };

  const handleApplyBulkField = (field) => {
    const raw = field === 'cost' ? bulkCostInput : bulkPriceInput;
    const parsed = Number(String(raw).replace(',', '.').trim());
    if (String(raw).trim() === '' || !Number.isFinite(parsed) || parsed < 0) {
      setLocalError(field === 'cost' ? 'Ingresa un costo válido para aplicar.' : 'Ingresa un precio válido para aplicar.');
      return;
    }
    setLocalError('');
    let applied = 0;
    let skipped = 0;
    const formatted = String(parsed);
    setRows((prev) =>
      prev.map((r) => {
        if (r.priceException) {
          skipped += 1;
          return r;
        }
        applied += 1;
        return { ...r, [field]: formatted };
      })
    );
    const label = field === 'cost' ? 'Costo' : 'Precio';
    setBulkFeedback(
      `${label} $${parsed.toFixed(2)} aplicado a ${applied} variante${applied === 1 ? '' : 's'}${
        skipped > 0 ? ` (${skipped} excepción${skipped === 1 ? '' : 'es'} intacta${skipped === 1 ? '' : 's'})` : ''
      }. Pulsa Guardar para confirmar.`
    );
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (saving || dissolving) return;
    if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      setLocalError('Sin conexión: necesitas internet para guardar grupos de variantes.');
      return;
    }
    const cleanName = groupName.trim();
    if (!cleanName) {
      setLocalError('Escribe un nombre (prefijo) para el grupo.');
      return;
    }
    if (rows.length === 0 && !isEditMode) {
      setLocalError('Debe quedar al menos 1 variante en el grupo.');
      return;
    }

    // Validate individual prices/costs
    const normalizedRows = [];
    for (const r of rows) {
      const p = Number(String(r.price).replace(',', '.'));
      const c = Number(String(r.cost).replace(',', '.'));
      if (!Number.isFinite(p) || p < 0 || !Number.isFinite(c) || c < 0) {
        setLocalError(`Precio o costo inválido en "${r.variantLabel || r.name}".`);
        return;
      }
      normalizedRows.push({
        ...r,
        price: p,
        cost: c,
      });
    }

    setSaving(true);
    setLocalError('');
    try {
      let finalMembers = normalizedRows;
      if (selectedMergeGroup) {
        const newIds = new Set(normalizedRows.map((r) => r.docId));
        const existingKeep = (selectedMergeGroup.members || [])
          .filter((m) => !newIds.has(m.docId || String(m.id)))
          .map((m) => ({
            docId: m.docId || String(m.id),
            id: m.id,
            name: m.name || '',
            price: Number(m.price) || 0,
            cost: Number(m.cost) || 0,
            priceException: Boolean(m.priceException),
            variantLabel: String(m.variantLabel || m.name || '').trim(),
            variantColorHex: String(m.variantColorHex || '').trim(),
          }));
        finalMembers = [...existingKeep, ...normalizedRows];
      }

      if (finalMembers.length === 0 && removedMembers.length > 0) {
        await ungroupProductsBatch({
          db,
          docIds: removedMembers.map((m) => m.docId),
          productsMap,
        });
        if (onSaved) onSaved({ dissolved: true, count: removedMembers.length, groupName: cleanName });
        onClose();
        return;
      }

      const res = await saveProductGroupBatch({
        db,
        user,
        groupId: isEditMode ? existingGroup.groupId : (targetGroupId || null),
        groupName: cleanName,
        groupDisplayMode: displayMode,
        groupSyncPrice: syncPrice,
        applyNameFormula,
        members: finalMembers,
        removedMembers,
      });

      if (onSaved) {
        onSaved({
          groupId: res.groupId,
          count: res.count,
          groupName: cleanName,
          isEdit: isEditMode,
        });
      }
      onClose();
    } catch (err) {
      console.error('VariantGroupModal save error:', err);
      const msg = err?.message || 'No se pudo guardar el grupo de variantes.';
      setLocalError(msg);
      if (onError) onError(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleDissolve = async () => {
    if (!isEditMode || saving || dissolving) return;
    const allIds = Array.from(
      new Set([
        ...(existingGroup?.members || []).map((m) => m.docId || String(m.id)),
        ...removedMembers.map((m) => m.docId),
      ])
    );
    if (!window.confirm(`¿Separar las ${allIds.length} variantes de "${existingGroup.groupName}"?\n\nCada producto conservará su nombre completo (ej. "${existingGroup.groupName} ...") pero dejará de estar ligado al grupo.`)) {
      return;
    }
    setDissolving(true);
    setLocalError('');
    try {
      await ungroupProductsBatch({ db, docIds: allIds, productsMap });
      if (onSaved) onSaved({ dissolved: true, count: allIds.length, groupName: existingGroup.groupName });
      onClose();
    } catch (err) {
      console.error('Dissolve group error:', err);
      setLocalError(err?.message || 'No se pudo desagrupar.');
    } finally {
      setDissolving(false);
    }
  };

  return (
    <div
      className="vgm-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vgm-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving && !dissolving) onClose();
      }}
    >
      <form className="vgm-modal" onSubmit={handleSubmit}>
        <header className="vgm-header">
          <div>
            <h3 id="vgm-title" className="vgm-title">
              {isEditMode ? `Grupo: ${existingGroup.groupName}` : `Agrupar ${rows.length} variantes`}
            </h3>
            <p className="vgm-subtitle">
              Fórmula de nombre: <strong>Prefijo del grupo + Etiqueta individual</strong>. Si separas una variante, conservará su nombre completo.
            </p>
          </div>
          <button
            type="button"
            className="vgm-close"
            onClick={onClose}
            disabled={saving || dissolving}
            aria-label="Cerrar"
          >
            ×
          </button>
        </header>

        <div className="vgm-body">
          {!isEditMode && allGroups.length > 0 && (
            <label className="vgm-field">
              <span>Destino del grupo</span>
              <select
                value={targetGroupId}
                onChange={(e) => handleMergeGroupChange(e.target.value)}
                disabled={saving}
              >
                <option value="">+ Crear grupo nuevo</option>
                {allGroups.map((g) => (
                  <option key={g.groupId} value={g.groupId}>
                    Añadir a grupo existente: {g.groupName} ({g.memberCount} variantes)
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="vgm-top-grid">
            <label className="vgm-field">
              <span>Pre-etiqueta / Nombre del grupo *</span>
              <input
                type="text"
                placeholder="Ej. Esmalte Tiffany"
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                disabled={saving}
                required
              />
              <label className="vgm-mini-check">
                <input
                  type="checkbox"
                  checked={applyNameFormula}
                  onChange={(e) => setApplyNameFormula(e.target.checked)}
                  disabled={saving}
                />
                <span>Construir nombre completo automático (Grupo + Etiqueta)</span>
              </label>
            </label>

            <div className="vgm-field">
              <span>Mostrar en catálogo público</span>
              <div className="vgm-mode-pills">
                <button
                  type="button"
                  className={`vgm-mode-btn${displayMode === 'grouped' ? ' active' : ''}`}
                  onClick={() => setDisplayMode('grouped')}
                  disabled={saving}
                >
                  Carrusel
                </button>
                <button
                  type="button"
                  className={`vgm-mode-btn${displayMode === 'separate' ? ' active' : ''}`}
                  onClick={() => setDisplayMode('separate')}
                  disabled={saving}
                >
                  Separado
                </button>
              </div>
              <small className="vgm-hint">
                {displayMode === 'grouped'
                  ? '1 sola tarjeta con carrusel de tonos/modelos disponibles para elegir.'
                  : 'Tarjetas individuales en el catálogo, pero gestionables juntas aquí.'}
              </small>
            </div>
          </div>

          {/* Independent bulk cost / bulk price bar that respects per-variant exceptions */}
          <div className="vgm-pricing-box">
            <div className="vgm-pricing-head">
              <strong>Ajuste masivo de Costo o Precio (independientes)</strong>
              <span className="vgm-hint">
                Afecta a <strong>{regularCount}</strong> variante{regularCount === 1 ? '' : 's'}
                {exceptionsCount > 0 ? ` · Respeta ${exceptionsCount} excepción${exceptionsCount === 1 ? '' : 'es'}` : ''}
              </span>
            </div>

            <div className="vgm-bulk-grid">
              <div className="vgm-bulk-tool">
                <label className="vgm-field">
                  <span>Solo Costo ($)</span>
                  <div className="vgm-bulk-inline">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="Ej. 1.50"
                      value={bulkCostInput}
                      onChange={(e) => setBulkCostInput(e.target.value)}
                      disabled={saving}
                    />
                    <button
                      type="button"
                      className="vgm-apply-btn"
                      onClick={() => handleApplyBulkField('cost')}
                      disabled={saving || regularCount === 0}
                    >
                      Aplicar costo
                    </button>
                  </div>
                </label>
              </div>

              <div className="vgm-bulk-tool">
                <label className="vgm-field">
                  <span>Solo Precio ($)</span>
                  <div className="vgm-bulk-inline">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="Ej. 3.50"
                      value={bulkPriceInput}
                      onChange={(e) => setBulkPriceInput(e.target.value)}
                      disabled={saving}
                    />
                    <button
                      type="button"
                      className="vgm-apply-btn"
                      onClick={() => handleApplyBulkField('price')}
                      disabled={saving || regularCount === 0}
                    >
                      Aplicar precio
                    </button>
                  </div>
                </label>
              </div>
            </div>

            {bulkFeedback && <div className="vgm-bulk-feedback">{bulkFeedback}</div>}

            <label className="vgm-check-row">
              <input
                type="checkbox"
                checked={syncPrice}
                onChange={(e) => setSyncPrice(e.target.checked)}
                disabled={saving}
              />
              <span>Al editar una variante individual en Inventario, ofrecer opcionalmente copiar costo o precio al resto</span>
            </label>
          </div>

          <div className="vgm-list-section">
            <div className="vgm-list-head">
              <strong>Variantes ({rows.length})</strong>
              <span className="vgm-hint">Puedes editar etiqueta, color, costo, precio o marcar Excepción individualmente</span>
            </div>

            <div className="vgm-rows-scroll">
              {rows.map((r) => {
                const previewFullName = applyNameFormula
                  ? buildVariantFullName(groupName, r.variantLabel)
                  : r.name;
                return (
                  <div key={r.docId} className={`vgm-variant-card${r.priceException ? ' is-exception' : ''}`}>
                    <div className="vgm-vc-top">
                      <div className="vgm-vc-name-col">
                        <div className="vgm-vc-preview" title={previewFullName}>
                          <strong>{previewFullName || r.name}</strong>
                          <span className="vgm-vc-id">ID #{r.id ?? r.docId}</span>
                        </div>
                        {applyNameFormula && previewFullName && previewFullName !== r.name && (
                          <small className="vgm-vc-orig">Antes: {r.name}</small>
                        )}
                      </div>

                      <div className="vgm-vc-top-actions">
                        <button
                          type="button"
                          className={`vgm-exc-btn${r.priceException ? ' active' : ''}`}
                          onClick={() => updateRow(r.docId, { priceException: !r.priceException })}
                          disabled={saving}
                          title={
                            r.priceException
                              ? 'Excepción activa: los cambios masivos de precio/costo NO tocarán esta variante'
                              : 'Marcar como excepción para proteger su precio/costo propio'
                          }
                        >
                          {r.priceException ? '🔒 Excepción' : '🔗 Del grupo'}
                        </button>
                        <button
                          type="button"
                          className="vgm-row-remove"
                          title="Quitar de este grupo (conservará su nombre completo)"
                          aria-label={`Quitar ${r.name} del grupo`}
                          onClick={() => removeRow(r.docId)}
                          disabled={saving}
                        >
                          ×
                        </button>
                      </div>
                    </div>

                    <div className="vgm-vc-fields">
                      <label className="vgm-inline-field grow">
                        <span>Etiqueta individual</span>
                        <input
                          type="text"
                          className="vgm-var-label-input"
                          value={r.variantLabel}
                          placeholder="Ej. Rojo M44"
                          onChange={(e) => updateRow(r.docId, { variantLabel: e.target.value })}
                          disabled={saving}
                        />
                      </label>

                      <label className="vgm-inline-field num">
                        <span>Costo ($)</span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          className="vgm-var-num-input"
                          value={r.cost}
                          onChange={(e) => updateRow(r.docId, { cost: e.target.value })}
                          disabled={saving}
                        />
                      </label>

                      <label className="vgm-inline-field num">
                        <span>Precio ($)</span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          className="vgm-var-num-input"
                          value={r.price}
                          onChange={(e) => updateRow(r.docId, { price: e.target.value })}
                          disabled={saving}
                        />
                      </label>

                      <div className="vgm-inline-field color">
                        <span>Color</span>
                        <div className="vgm-color-wrap">
                          <input
                            type="color"
                            className="vgm-color-input"
                            value={r.variantColorHex || '#ec4899'}
                            onChange={(e) => updateRow(r.docId, { variantColorHex: e.target.value })}
                            disabled={saving}
                            title="Color de muestra (opcional)"
                          />
                          {r.variantColorHex ? (
                            <button
                              type="button"
                              className="vgm-color-clear"
                              title="Quitar color"
                              onClick={() => updateRow(r.docId, { variantColorHex: '' })}
                              disabled={saving}
                            >
                              ×
                            </button>
                          ) : (
                            <span className="vgm-color-none">—</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {localError && <div className="vgm-error" role="alert">{localError}</div>}
        </div>

        <footer className="vgm-footer">
          {isEditMode && (
            <button
              type="button"
              className="vgm-btn danger"
              onClick={handleDissolve}
              disabled={saving || dissolving}
            >
              {dissolving ? 'Separando...' : 'Separar todo el grupo'}
            </button>
          )}
          <div className="vgm-footer-right">
            <button type="button" className="vgm-btn secondary" onClick={onClose} disabled={saving || dissolving}>
              Cancelar
            </button>
            <button type="submit" className="vgm-btn primary" disabled={saving || dissolving}>
              {saving ? 'Guardando...' : isEditMode ? 'Guardar grupo' : `Crear grupo (${rows.length})`}
            </button>
          </div>
        </footer>
      </form>
    </div>
  );
}

export default VariantGroupModal;
