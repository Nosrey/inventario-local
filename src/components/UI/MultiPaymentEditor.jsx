import React, { useMemo } from 'react';
import {
  createPaymentLine,
  getMethodCurrency,
  summarizePaymentLines,
} from '../../utils/payments.js';
import {
  formatBs,
  formatSplitUsdBs,
  formatUSD,
  safeNumber,
  splitBsIntoUsdAndBs,
  to2,
} from '../../utils/currency.js';
import './MultiPaymentEditor.css';

const DIRECT_METHODS = [
  { id: 'divisa', label: 'Divisa ($)', currency: 'USD', hasRef: false },
  { id: 'pago_movil', label: 'Pago móvil', currency: 'BS', hasRef: true },
  { id: 'punto', label: 'Punto', currency: 'BS', hasRef: false },
  { id: 'efectivo', label: 'Efectivo Bs', currency: 'BS', hasRef: false },
];

function MultiPaymentEditor({
  lines = [],
  onChange,
  totalBs = 0,
  bcvRate = 0,
  allowPartial = false,
  title = 'Pago en partes (escribe en los métodos usados)',
}) {
  const lineByMethod = useMemo(() => {
    const map = {};
    for (const l of Array.isArray(lines) ? lines : []) {
      if (l?.method && !map[l.method]) map[l.method] = l;
    }
    return map;
  }, [lines]);

  const summary = useMemo(
    () => summarizePaymentLines(lines, totalBs, bcvRate),
    [lines, totalBs, bcvRate]
  );

  const upsertMethod = (methodId, patch) => {
    const existing = lineByMethod[methodId];
    let next;
    if (existing) {
      next = (lines || []).map((l) => (l.id === existing.id ? { ...l, ...patch } : l));
    } else {
      const created = createPaymentLine(methodId, patch.amount ?? '', patch.ref ?? '');
      next = [...(lines || []), created];
    }
    // Keep only non-empty lines so state stays tidy
    next = next.filter((l) => String(l.amount || '').trim() !== '' || String(l.ref || '').trim() !== '');
    onChange(next);
  };

  const fillRemainingInMethod = (methodId) => {
    const otherLines = (lines || []).filter((l) => l.method !== methodId);
    const otherSummary = summarizePaymentLines(otherLines, totalBs, bcvRate);
    const neededBs = Math.max(0, Math.round(totalBs - otherSummary.paidBs));
    if (neededBs <= 0) {
      upsertMethod(methodId, { amount: '' });
      return;
    }
    const currency = getMethodCurrency(methodId);
    const fillVal = currency === 'USD'
      ? (bcvRate > 0 ? String(to2(neededBs / bcvRate)) : '')
      : String(neededBs);
    upsertMethod(methodId, { amount: fillVal });
  };

  const clearAll = () => onChange([]);

  const changeSplit = splitBsIntoUsdAndBs(summary.changeBs, bcvRate);
  const remainingSplit = splitBsIntoUsdAndBs(summary.remainingBs, bcvRate);
  const hasAnyAmount = summary.paidBs > 0;

  return (
    <div className="mpe-wrap">
      <div className="mpe-header">
        <span className="mpe-title">{title}</span>
        {hasAnyAmount && (
          <button type="button" className="mpe-clear-btn" onClick={clearAll}>
            Limpiar
          </button>
        )}
      </div>

      <div className="mpe-grid">
        {DIRECT_METHODS.map((m) => {
          const current = lineByMethod[m.id] || { amount: '', ref: '' };
          const rawNum = safeNumber(current.amount);
          const isFilled = rawNum > 0;
          const equivLabel = isFilled && bcvRate > 0
            ? (m.currency === 'USD'
                ? `= ${formatBs(Math.round(rawNum * bcvRate))}`
                : `≈ ${formatUSD(rawNum / bcvRate)}`)
            : null;

          return (
            <div key={m.id} className={`mpe-method-row${isFilled ? ' is-filled' : ''}`}>
              <div className="mpe-method-head">
                <span className="mpe-method-name">{m.label}</span>
                <div className="mpe-method-right-meta">
                  {equivLabel && <span className="mpe-equiv">{equivLabel}</span>}
                  {totalBs > 0 && (
                    <button
                      type="button"
                      className="mpe-fill-btn"
                      onClick={() => fillRemainingInMethod(m.id)}
                      title={`Completar el resto con ${m.label}`}
                    >
                      Resto
                    </button>
                  )}
                </div>
              </div>

              <div className={`mpe-method-inputs${m.hasRef ? ' has-ref' : ''}`}>
                <div className="mpe-amount-box">
                  {m.currency === 'USD' && <span className="mpe-unit">$</span>}
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="0"
                    aria-label={`Monto en ${m.label}`}
                    value={current.amount ?? ''}
                    onChange={(e) => {
                      const clean = e.target.value.replace(/[^0-9.,]/g, '');
                      upsertMethod(m.id, { amount: clean });
                    }}
                  />
                  {m.currency === 'BS' && <span className="mpe-unit">Bs.</span>}
                </div>

                {m.hasRef && (
                  <input
                    type="text"
                    className="mpe-ref-input"
                    placeholder="Ref. (opc.)"
                    aria-label={`Referencia de ${m.label}`}
                    value={current.ref ?? ''}
                    onChange={(e) => upsertMethod(m.id, { ref: e.target.value })}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {totalBs > 0 && (
        <div className={`mpe-status ${summary.isExact ? 'is-exact' : summary.changeBs > 0 ? 'is-change' : (allowPartial ? 'is-partial' : 'is-remaining')}`}>
          <div className="mpe-status-row">
            <span>Total ingresado:</span>
            <strong>{formatBs(summary.paidBs)} ({formatUSD(summary.paidUsdBcv)})</strong>
          </div>

          {summary.isExact && (
            <div className="mpe-status-sub">Monto cubierto exacto ✓</div>
          )}

          {summary.remainingBs > 1 && (
            <div className="mpe-status-sub">
              {allowPartial ? 'Quedará pendiente en deuda:' : 'Falta por cubrir:'}{' '}
              <strong>{formatBs(summary.remainingBs)}</strong>{' '}
              ({formatSplitUsdBs(remainingSplit.usdInt, remainingSplit.bsRest)})
            </div>
          )}

          {summary.changeBs > 1 && (
            <div className="mpe-status-sub">
              Vuelto a entregar:{' '}
              <strong>{formatSplitUsdBs(changeSplit.usdInt, changeSplit.bsRest)}</strong>{' '}
              (Todo en Bs: {formatBs(summary.changeBs)})
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default MultiPaymentEditor;
