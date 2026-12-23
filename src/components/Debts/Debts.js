import React, { useEffect, useMemo, useState, useCallback, useRef } from 'react';
import { collection, onSnapshot, orderBy, query } from 'firebase/firestore';
import { db } from '../../firebase.js';
import { useData } from '../../context/DataProvider.jsx';
import MultiPaymentEditor from '../UI/MultiPaymentEditor.jsx';
import {
  formatBs,
  formatSplitUsdBs,
  formatUSD,
  safeNumber,
  to2,
} from '../../utils/currency.js';
import {
  formatPaymentsSummary,
  summarizePaymentLines,
} from '../../utils/payments.js';
import {
  addDebtPaymentInFirestore,
  cancelFullDebtInFirestore,
  createManualDebtInFirestore,
  evaluateDebtAtCurrentRates,
  to4,
  undoDebtPaymentInFirestore,
} from '../../utils/debts.js';
import { normalizeProductName } from '../../utils/productVariants.js';
import './Debts.css';

const STATUS_FILTERS = [
  { id: 'open', label: 'Pendientes' },
  { id: 'paid', label: 'Saldadas' },
  { id: 'cancelled', label: 'Anuladas' },
  { id: 'all', label: 'Todas' },
];

function formatDateShort(ts) {
  if (!ts) return '—';
  try {
    const d = ts.toDate ? ts.toDate() : new Date(ts);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('es-VE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch {
    return '—';
  }
}

function formatDateTime(ts) {
  if (!ts) return '—';
  try {
    const d = ts.toDate ? ts.toDate() : new Date(ts);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('es-VE', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return '—';
  }
}

function DebtPaymentsList({ debt, canUndo, onUndoPayment, busyPaymentId }) {
  const [payments, setPayments] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const q = query(
      collection(db, 'debtors', debt.id, 'payments'),
      orderBy('paidAt', 'desc')
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setPayments(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
        setLoading(false);
      },
      () => {
        setLoading(false);
      }
    );
    return () => unsub();
  }, [debt.id]);

  if (loading) return <p className="debt-sub-muted">Cargando abonos…</p>;
  if (payments.length === 0) {
    return <p className="debt-sub-muted">Aún no se han registrado abonos para esta deuda.</p>;
  }

  return (
    <div className="debt-payments-list">
      {payments.map((p) => {
        const isRefunded = !!p.refunded;
        return (
          <div key={p.id} className={`debt-payment-row${isRefunded ? ' is-refunded' : ''}`}>
            <div className="debt-payment-info">
              <div className="debt-payment-top">
                <strong>{formatBs(p.amountBs)}</strong>
                <span className="debt-payment-usd">
                  ({formatUSD(p.amountUsdBcv)})
                </span>
                {isRefunded && <span className="debt-pill is-cancelled">Deshecho</span>}
              </div>
              <div className="debt-payment-meta">
                <span>{formatDateTime(p.paidAt || p.paidAtISO)}</span>
                {p.receivedBy && <span>· Cobró: {p.receivedBy}</span>}
                {p.ratesUsed?.bcv > 0 && (
                  <span>· Tasa ese día: {p.ratesUsed.bcv} Bs.</span>
                )}
              </div>
              <div className="debt-payment-methods">
                {formatPaymentsSummary(p.payments) || (p.paymentRef ? `Ref: ${p.paymentRef}` : 'Pago registrado')}
              </div>
              {p.notes && <div className="debt-payment-notes">Nota: {p.notes}</div>}
            </div>

            {!isRefunded && debt.status !== 'cancelled' && canUndo && (
              <button
                type="button"
                className="debt-undo-pay-btn"
                disabled={busyPaymentId === p.id}
                onClick={() => onUndoPayment(debt, p)}
              >
                {busyPaymentId === p.id ? 'Deshaciendo…' : 'Deshacer pago'}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Debts({ user }) {
  const { debtors, settings, usersMap, isOnline, loading } = useData();

  useEffect(() => {
    document.body.classList.add('app-theme-active');
    document.documentElement.classList.add('app-theme-active');
    return () => {
      document.body.classList.remove('app-theme-active');
      document.documentElement.classList.remove('app-theme-active');
    };
  }, []);

  const [statusFilter, setStatusFilter] = useState('open');
  const [searchTerm, setSearchTerm] = useState('');
  const [expandedIds, setExpandedIds] = useState(() => new Set());
  const [notification, setNotification] = useState({ message: '', type: '' });
  const noticeTimerRef = useRef(null);

  const showNotification = useCallback((message, type = 'info', duration = 4500) => {
    setNotification({ message, type });
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotification({ message: '', type: '' }), duration);
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
  }, []);

  const currentUserDisplayName = useMemo(() => {
    const u = user?.uid ? usersMap?.[user.uid] : null;
    if (u?.username && String(u.username).trim()) return String(u.username).trim();
    if (u?.name && String(u.name).trim()) return String(u.name).trim();
    if (user?.displayName && String(user.displayName).trim()) return String(user.displayName).trim();
    if (user?.email && String(user.email).includes('@')) return String(user.email).split('@')[0];
    return '';
  }, [user, usersMap]);

  const userAccessLevel = useMemo(() => {
    const u = user?.uid ? usersMap?.[user.uid] : null;
    const parsed = Number(u?.accessLevel);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 3;
  }, [user?.uid, usersMap]);

  const canUndoOrCancel = userAccessLevel >= 3;

  // Payment modal state
  const [payModalDebt, setPayModalDebt] = useState(null);
  const [payLines, setPayLines] = useState([]);
  const [payReceivedBy, setPayReceivedBy] = useState('');
  const [payNotes, setPayNotes] = useState('');
  const [isSubmittingPay, setIsSubmittingPay] = useState(false);

  // Manual debt modal state (for paper notebook migration)
  const [showManualModal, setShowManualModal] = useState(false);
  const [manualCustomerName, setManualCustomerName] = useState('');
  const [manualPhone, setManualPhone] = useState('');
  const [manualReceivedBy, setManualReceivedBy] = useState('');
  const [manualDescription, setManualDescription] = useState('');
  const [manualDueNote, setManualDueNote] = useState('');
  const [manualAmount, setManualAmount] = useState('');
  const [manualCurrencyMode, setManualCurrencyMode] = useState('bcv_usd'); // 'bcv_usd' | 'bs'
  const [isCreatingManual, setIsCreatingManual] = useState(false);

  // Cancel / Undo confirmation state
  const [cancelTargetDebt, setCancelTargetDebt] = useState(null);
  const [isCancellingDebt, setIsCancellingDebt] = useState(false);
  const [undoTarget, setUndoTarget] = useState(null); // { debt, payment }
  const [busyPaymentId, setBusyPaymentId] = useState(null);

  const bcvRate = Number(settings?.dolarBCV) || 0;
  const parRate = Number(settings?.dolarParalelo) || 0;

  const enrichedDebts = useMemo(() => {
    return (debtors || []).map((d) => ({
      ...d,
      live: evaluateDebtAtCurrentRates(d, bcvRate, parRate),
    }));
  }, [debtors, bcvRate, parRate]);

  const kpis = useMemo(() => {
    let openCount = 0;
    let paidCount = 0;
    let totalRemainingBs = 0;
    let totalRemainingBaseUsd = 0;
    let totalRemainingUsdBcv = 0;

    for (const d of enrichedDebts) {
      if (d.status === 'open') {
        openCount += 1;
        totalRemainingBs += d.live.remainingBsToday;
        totalRemainingBaseUsd += d.live.remainingBaseUsd;
        totalRemainingUsdBcv += d.live.remainingUsdBcvToday;
      } else if (d.status === 'paid') {
        paidCount += 1;
      }
    }

    return {
      openCount,
      paidCount,
      totalRemainingBs,
      totalRemainingBaseUsd: to2(totalRemainingBaseUsd),
      totalRemainingUsdBcv: to2(totalRemainingUsdBcv),
    };
  }, [enrichedDebts]);

  const filteredDebts = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return enrichedDebts.filter((d) => {
      if (statusFilter !== 'all' && d.status !== statusFilter) return false;
      if (!q) return true;
      const haystack = [
        d.customerName,
        d.customerPhone,
        d.receivedBy,
        d.manualDescription,
        d.notes,
        d.dueNote,
        d.inventoryName,
        ...(Array.isArray(d.items) ? d.items.map((it) => it.name) : []),
      ].filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(q);
    });
  }, [enrichedDebts, statusFilter, searchTerm]);

  const filteredOpenSummary = useMemo(() => {
    const openOnes = filteredDebts.filter((d) => d.status === 'open');
    return {
      count: openOnes.length,
      bs: openOnes.reduce((s, d) => s + d.live.remainingBsToday, 0),
      usdBcv: to2(openOnes.reduce((s, d) => s + d.live.remainingUsdBcvToday, 0)),
      baseUsd: to2(openOnes.reduce((s, d) => s + d.live.remainingBaseUsd, 0)),
    };
  }, [filteredDebts]);

  const toggleExpand = (id) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  // --- Payment Modal ---
  const openPayModal = (debt) => {
    setPayModalDebt(debt);
    setPayLines([]);
    setPayReceivedBy(currentUserDisplayName);
    setPayNotes('');
  };

  const payModalLive = useMemo(
    () => (payModalDebt ? evaluateDebtAtCurrentRates(payModalDebt, bcvRate, parRate) : null),
    [payModalDebt, bcvRate, parRate]
  );

  const payModalSummary = useMemo(
    () => summarizePaymentLines(payLines, payModalLive?.remainingBsToday || 0, bcvRate),
    [payLines, payModalLive?.remainingBsToday, bcvRate]
  );

  const handleSubmitPayment = async (e) => {
    e.preventDefault();
    if (!payModalDebt || isSubmittingPay) return;
    if (!isOnline) {
      showNotification('Sin conexión: necesitas internet para registrar un abono.', 'error');
      return;
    }
    if (payModalSummary.normalized.length === 0 || payModalSummary.paidBs <= 0) {
      showNotification('Ingresa al menos un monto de pago mayor a 0.', 'error');
      return;
    }
    if (!payReceivedBy.trim()) {
      showNotification('Indica quién recibe el pago.', 'error');
      return;
    }

    setIsSubmittingPay(true);
    try {
      // If customer gave extra (change), record only up to remainingBsToday if desired or full paidBs?
      // Record the exact net applied amount so change isn't counted as income!
      const maxApplicableBs = payModalLive?.remainingBsToday || payModalSummary.paidBs;
      const effectivePaidBs = Math.min(payModalSummary.paidBs, maxApplicableBs);
      let effectivePayments = payModalSummary.normalized;

      // If there's change and a single line was used, store the net collected amount in history
      if (payModalSummary.paidBs > maxApplicableBs && effectivePayments.length === 1) {
        const only = effectivePayments[0];
        effectivePayments = [{
          ...only,
          amountBs: effectivePaidBs,
          amountUsd: bcvRate > 0 ? to2(effectivePaidBs / bcvRate) : only.amountUsd,
        }];
      }

      const res = await addDebtPaymentInFirestore(db, {
        debtId: payModalDebt.id,
        userId: user?.uid || null,
        receivedBy: payReceivedBy,
        payments: effectivePayments,
        paidBs: effectivePaidBs,
        notes: payNotes,
        ratesUsed: { bcv: bcvRate, paralelo: parRate },
      });

      setPayModalDebt(null);
      showNotification(
        res.settled
          ? `¡Deuda de ${payModalDebt.customerName} saldada por completo!`
          : `Abono de ${formatBs(effectivePaidBs)} registrado correctamente.`,
        'success',
        4500
      );
    } catch (err) {
      console.error('Error registrando pago de deuda:', err);
      showNotification(err?.message || 'No se pudo registrar el pago.', 'error', 5500);
    } finally {
      setIsSubmittingPay(false);
    }
  };

  // --- Manual Debt (Paper Notebook) ---
  const manualConverted = useMemo(() => {
    const raw = Math.max(0, safeNumber(manualAmount));
    if (raw <= 0) return { baseUsd: 0, bsToday: 0, usdBcvToday: 0 };
    if (manualCurrencyMode === 'base_usd') {
      const baseUsd = to4(raw);
      const bsToday = parRate > 0 ? Math.round(baseUsd * parRate) : 0;
      const usdBcvToday = bcvRate > 0 ? to2(bsToday / bcvRate) : to2(baseUsd);
      return { baseUsd, bsToday, usdBcvToday };
    }
    if (manualCurrencyMode === 'bcv_usd') {
      const bsToday = bcvRate > 0 ? Math.round(raw * bcvRate) : 0;
      const baseUsd = parRate > 0 ? to4(bsToday / parRate) : to4(raw);
      return { baseUsd, bsToday, usdBcvToday: to2(raw) };
    }
    // 'bs'
    const bsToday = Math.round(raw);
    const baseUsd = parRate > 0 ? to4(bsToday / parRate) : 0;
    const usdBcvToday = bcvRate > 0 ? to2(bsToday / bcvRate) : 0;
    return { baseUsd, bsToday, usdBcvToday };
  }, [manualAmount, manualCurrencyMode, bcvRate, parRate]);

  const handleOpenManualModal = () => {
    setManualCustomerName('');
    setManualPhone('');
    setManualReceivedBy(currentUserDisplayName);
    setManualDescription('');
    setManualDueNote('');
    setManualAmount('');
    setManualCurrencyMode('bcv_usd');
    setShowManualModal(true);
  };

  const handleCreateManualDebt = async (e) => {
    e.preventDefault();
    if (isCreatingManual) return;
    if (!isOnline) {
      showNotification('Sin conexión: necesitas internet para crear una deuda manual.', 'error');
      return;
    }
    if (!manualCustomerName.trim()) {
      showNotification('Escribe el nombre del cliente.', 'error');
      return;
    }
    if (!manualReceivedBy.trim()) {
      showNotification('Indica quién anota/recibe la deuda.', 'error');
      return;
    }
    if (manualConverted.baseUsd <= 0) {
      showNotification('Ingresa un monto mayor a 0.', 'error');
      return;
    }

    setIsCreatingManual(true);
    try {
      await createManualDebtInFirestore(db, {
        userId: user?.uid || null,
        customerName: manualCustomerName,
        customerPhone: manualPhone,
        receivedBy: manualReceivedBy,
        description: manualDescription,
        dueNote: manualDueNote,
        originalBaseUsd: manualConverted.baseUsd,
        ratesUsed: { bcv: bcvRate, paralelo: parRate },
      });
      setShowManualModal(false);
      setStatusFilter('open');
      showNotification(`Deuda manual de ${manualCustomerName.trim()} registrada.`, 'success');
    } catch (err) {
      console.error('Error creando deuda manual:', err);
      showNotification(err?.message || 'No se pudo registrar la deuda manual.', 'error');
    } finally {
      setIsCreatingManual(false);
    }
  };

  // --- Undo individual payment ---
  const confirmUndoPayment = async () => {
    if (!undoTarget) return;
    if (!isOnline) {
      showNotification('Sin conexión: necesitas internet para deshacer un pago.', 'error');
      return;
    }
    const { debt, payment } = undoTarget;
    setBusyPaymentId(payment.id);
    setUndoTarget(null);
    try {
      await undoDebtPaymentInFirestore(db, { debtId: debt.id, paymentId: payment.id });
      showNotification('Pago deshecho. El saldo de la deuda y el historial fueron actualizados.', 'success', 4500);
    } catch (err) {
      console.error('Error deshaciendo pago:', err);
      showNotification(err?.message || 'No se pudo deshacer el pago.', 'error', 5500);
    } finally {
      setBusyPaymentId(null);
    }
  };

  // --- Cancel full debt ---
  const confirmCancelFullDebt = async () => {
    if (!cancelTargetDebt || isCancellingDebt) return;
    if (!isOnline) {
      showNotification('Sin conexión: necesitas internet para anular una deuda.', 'error');
      return;
    }
    setIsCancellingDebt(true);
    try {
      await cancelFullDebtInFirestore(db, { debtId: cancelTargetDebt.id });
      showNotification(
        cancelTargetDebt.isManualDebt
          ? `Deuda de ${cancelTargetDebt.customerName} anulada junto con sus abonos.`
          : `Venta y deuda de ${cancelTargetDebt.customerName} canceladas. Los productos regresaron al inventario y los abonos fueron revertidos.`,
        'success',
        5500
      );
      setCancelTargetDebt(null);
    } catch (err) {
      console.error('Error anulando deuda:', err);
      showNotification(err?.message || 'No se pudo anular la deuda.', 'error', 5500);
    } finally {
      setIsCancellingDebt(false);
    }
  };

  // --- Copy WhatsApp reminder ---
  const copyWhatsAppReminder = async (debt) => {
    const live = debt.live;
    const itemsText = debt.isManualDebt
      ? (debt.manualDescription || 'Cuenta pendiente')
      : (debt.items || []).map((it) => `• ${it.quantity}× ${normalizeProductName(it.name)}`).join('\n');

    const text = [
      `Hola ${debt.customerName}, te comparto el detalle actualizado de tu cuenta:`,
      itemsText,
      `Saldo pendiente al día de hoy: *${formatBs(live.remainingBsToday)}* (${formatSplitUsdBs(live.remainingUsdInt, live.remainingBsRest)} / ${formatUSD(live.remainingUsdBcvToday)} BCV).`,
      '¡Gracias!',
    ].join('\n');

    try {
      await navigator.clipboard.writeText(text);
      showNotification('Resumen copiado para enviar por WhatsApp.', 'success', 3000);
    } catch {
      showNotification('No se pudo copiar automáticamente.', 'error', 3000);
    }
  };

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

      <section className="debts-container">
        <article className="debts-shell">
          <header className="debts-header">
            <div className="debts-title-group">
              <h2>Deudas</h2>
              <p>
                Saldos actualizados automáticamente según la tasa del día.
                {bcvRate > 0 && (
                  <span> · Tasa BCV hoy: <strong>{bcvRate.toLocaleString('es-VE')} Bs.</strong></span>
                )}
              </p>
            </div>

            <button
              type="button"
              className="debts-manual-btn"
              onClick={handleOpenManualModal}
            >
              + Deuda manual (cuaderno)
            </button>
          </header>

          <div className="debts-kpis">
            <div className="debt-kpi">
              <span>Deudas pendientes</span>
              <strong>{kpis.openCount}</strong>
            </div>
            <div className="debt-kpi is-highlight">
              <span>Por cobrar hoy (Bs.)</span>
              <strong>{formatBs(kpis.totalRemainingBs)}</strong>
              <small>{formatUSD(kpis.totalRemainingUsdBcv)}</small>
            </div>
            <div className="debt-kpi is-paid">
              <span>Deudas saldadas</span>
              <strong>{kpis.paidCount}</strong>
            </div>
          </div>

          <div className="debts-toolbar">
            <div className="debts-status-tabs" role="tablist" aria-label="Filtrar deudas por estado">
              {STATUS_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === f.id}
                  className={`debts-filter-pill${statusFilter === f.id ? ' is-active' : ''}`}
                  onClick={() => setStatusFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <input
              type="search"
              className="debts-search-input"
              placeholder="Buscar por cliente, quién recibió, producto…"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>

          {searchTerm.trim() && filteredOpenSummary.count > 1 && (
            <div className="debts-grouped-banner">
              <span>
                <strong>{filteredOpenSummary.count}</strong> deudas abiertas coinciden con "{searchTerm.trim()}":
              </span>
              <strong>
                {formatBs(filteredOpenSummary.bs)} ({formatUSD(filteredOpenSummary.usdBcv)})
              </strong>
            </div>
          )}

          {loading ? (
            <p className="debts-empty">Cargando deudas…</p>
          ) : filteredDebts.length === 0 ? (
            <div className="debts-empty">
              {statusFilter === 'open'
                ? 'No hay deudas pendientes en este momento.'
                : 'No se encontraron deudas con los filtros actuales.'}
            </div>
          ) : (
            <div className="debts-list">
              {filteredDebts.map((debt) => {
                const isOpen = expandedIds.has(debt.id);
                const { live } = debt;
                const statusLabel = debt.status === 'paid'
                  ? 'Saldada ✓'
                  : debt.status === 'cancelled'
                    ? 'Anulada'
                    : 'Pendiente';

                return (
                  <div key={debt.id} className={`debt-card status-${debt.status}`}>
                    <div className="debt-card-head" onClick={() => toggleExpand(debt.id)}>
                      <div className="debt-card-left">
                        <div className="debt-card-name-row">
                          <strong>{debt.customerName || 'Sin nombre'}</strong>
                          <span className={`debt-pill is-${debt.status}`}>{statusLabel}</span>
                          {debt.isManualDebt && <span className="debt-pill is-manual">Cuaderno</span>}
                        </div>
                        <div className="debt-card-meta">
                          <span>{formatDateShort(debt.createdAt || debt.createdAtISO)}</span>
                          {debt.receivedBy && <span>· Recibió: <strong>{debt.receivedBy}</strong></span>}
                          {debt.customerPhone && <span>· {debt.customerPhone}</span>}
                          {debt.dueNote && <span>· {debt.dueNote}</span>}
                        </div>
                        <div className="debt-progress-wrap" aria-label={`Pagado ${live.progressPct}%`}>
                          <div className="debt-progress-track">
                            <div className="debt-progress-fill" style={{ width: `${debt.status === 'paid' ? 100 : live.progressPct}%` }} />
                          </div>
                          <span>{debt.status === 'paid' ? '100% pagado' : `${live.progressPct}% pagado`}</span>
                        </div>
                      </div>

                      <div className="debt-card-right">
                        {debt.status === 'open' ? (
                          <>
                            <span className="debt-balance-label">Falta hoy</span>
                            <strong className="debt-balance-bs">{formatBs(live.remainingBsToday)}</strong>
                            <small className="debt-balance-usd">
                              {formatSplitUsdBs(live.remainingUsdInt, live.remainingBsRest)} ({formatUSD(live.remainingUsdBcvToday)})
                            </small>
                          </>
                        ) : debt.status === 'paid' ? (
                          <>
                            <span className="debt-balance-label">Total cubierto</span>
                            <strong className="debt-balance-bs is-paid-text">Listo ✓</strong>
                            <small className="debt-balance-usd">
                              Total: {formatUSD(debt.originalUsdBcvAtSale || live.originalUsdBcvToday)}
                            </small>
                          </>
                        ) : (
                          <>
                            <span className="debt-balance-label">Estado</span>
                            <strong className="debt-balance-bs is-cancelled-text">Anulada</strong>
                          </>
                        )}
                        <button
                          type="button"
                          className="debt-expand-btn"
                          onClick={(e) => { e.stopPropagation(); toggleExpand(debt.id); }}
                          aria-label={isOpen ? 'Ocultar detalle' : 'Ver detalle'}
                        >
                          {isOpen ? '−' : '+'}
                        </button>
                      </div>
                    </div>

                    {!isOpen && debt.status !== 'cancelled' && (
                      <div className="debt-card-quickbar">
                        {debt.status === 'open' && (
                          <button
                            type="button"
                            className="debt-quick-btn primary"
                            onClick={() => openPayModal(debt)}
                          >
                            + Abonar
                          </button>
                        )}
                        {canUndoOrCancel && (
                          <button
                            type="button"
                            className="debt-quick-btn danger"
                            onClick={() => setCancelTargetDebt(debt)}
                          >
                            {debt.isManualDebt ? 'Cancelar deuda' : 'Cancelar venta y devolver'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="debt-quick-btn ghost"
                          onClick={() => toggleExpand(debt.id)}
                        >
                          Ver detalle
                        </button>
                      </div>
                    )}

                    {isOpen && (
                      <div className="debt-card-body">
                        <div className="debt-summary-strip">
                          <div>
                            <span>Monto original</span>
                            <strong>{formatUSD(live.originalUsdBcvToday)}</strong>
                            <small>
                              Hoy: {formatBs(live.originalBsToday)} · Día venta: {formatBs(debt.originalBsAtSale)}
                            </small>
                          </div>
                          <div>
                            <span>Abonado hasta ahora</span>
                            <strong>{formatUSD(live.paidUsdBcvToday)} ({live.progressPct}%)</strong>
                            <small>
                              {debt.paymentsCount || 0} pago(s) · {formatBs(debt.paidBsHistoryTotal || 0)} recibidos
                            </small>
                          </div>
                          <div>
                            <span>Saldo restante hoy</span>
                            <strong>{formatBs(live.remainingBsToday)}</strong>
                            <small>
                              {formatSplitUsdBs(live.remainingUsdInt, live.remainingBsRest)} ({formatUSD(live.remainingUsdBcvToday)})
                            </small>
                          </div>
                        </div>

                        {debt.notes && (
                          <div className="debt-notes-box">
                            <strong>Notas:</strong> {debt.notes}
                          </div>
                        )}

                        <div className="debt-sub-section">
                          <h4>{debt.isManualDebt ? 'Concepto (cuaderno)' : 'Productos llevados'}</h4>
                          {debt.isManualDebt ? (
                            <p className="debt-manual-desc">{debt.manualDescription || 'Deuda registrada manualmente desde cuaderno.'}</p>
                          ) : (
                            <table className="debt-items-table">
                              <thead>
                                <tr>
                                  <th>Producto</th>
                                  <th>Cant.</th>
                                  <th>Precio ($)</th>
                                  <th>Subtotal Bs</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(debt.items || []).map((it, idx) => (
                                  <tr key={it.productDocId || idx}>
                                    <td>{normalizeProductName(it.name)}</td>
                                    <td>{it.quantity}</td>
                                    <td>{formatUSD(it.unitPriceUsdAdjusted ?? it.unitPriceUSD)}</td>
                                    <td>{formatBs(it.subtotalBs)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </div>

                        <div className="debt-sub-section">
                          <h4>Historial de pagos / abonos</h4>
                          <DebtPaymentsList
                            debt={debt}
                            canUndo={canUndoOrCancel}
                            onUndoPayment={(d, p) => setUndoTarget({ debt: d, payment: p })}
                            busyPaymentId={busyPaymentId}
                          />
                        </div>

                        <div className="debt-actions-bar">
                          {debt.status === 'open' && (
                            <>
                              <button
                                type="button"
                                className="debt-action-btn primary"
                                onClick={() => openPayModal(debt)}
                              >
                                + Agregar pago
                              </button>
                              <button
                                type="button"
                                className="debt-action-btn secondary"
                                onClick={() => copyWhatsAppReminder(debt)}
                              >
                                Copiar cobro
                              </button>
                            </>
                          )}
                          {debt.status !== 'cancelled' && canUndoOrCancel && (
                            <button
                              type="button"
                              className="debt-action-btn danger"
                              onClick={() => setCancelTargetDebt(debt)}
                            >
                              {debt.isManualDebt ? 'Cancelar deuda y sus abonos' : 'Cancelar venta y devolver productos'}
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </article>
      </section>

      {/* Modal: Registrar pago / abono */}
      {payModalDebt && payModalLive && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setPayModalDebt(null); }}>
          <form className="modal-card debt-modal-card" onSubmit={handleSubmitPayment}>
            <div className="debt-modal-head">
              <div>
                <h3>Registrar pago — {payModalDebt.customerName}</h3>
                <p>
                  Saldo actual hoy: <strong>{formatBs(payModalLive.remainingBsToday)}</strong>{' '}
                  ({formatSplitUsdBs(payModalLive.remainingUsdInt, payModalLive.remainingBsRest)} · {formatUSD(payModalLive.remainingUsdBcvToday)})
                </p>
              </div>
              <button type="button" className="today-close-x" onClick={() => setPayModalDebt(null)} aria-label="Cerrar">×</button>
            </div>

            <div className="debt-modal-form-body">
              <div className="debt-modal-two-col">
                <label>
                  <span>Cobrado por *</span>
                  <input
                    type="text"
                    required
                    value={payReceivedBy}
                    onChange={(e) => setPayReceivedBy(e.target.value)}
                    placeholder="Nombre de quien recibe"
                  />
                </label>
                <label>
                  <span>Nota (opcional)</span>
                  <input
                    type="text"
                    value={payNotes}
                    onChange={(e) => setPayNotes(e.target.value)}
                    placeholder="Ej. Abono semanal"
                  />
                </label>
              </div>

              <MultiPaymentEditor
                lines={payLines}
                onChange={setPayLines}
                totalBs={payModalLive.remainingBsToday}
                bcvRate={bcvRate}
                allowPartial={true}
                title="Métodos y montos del pago (1 o varios)"
              />
            </div>

            <div className="modal-actions" style={{ marginTop: '1rem' }}>
              <button type="button" className="outline secondary" onClick={() => setPayModalDebt(null)} disabled={isSubmittingPay}>
                Cancelar
              </button>
              <button
                type="submit"
                className="confirm-btn"
                disabled={isSubmittingPay || payModalSummary.paidBs <= 0}
              >
                {isSubmittingPay
                  ? 'Guardando…'
                  : payModalSummary.isCovered
                    ? 'Registrar pago y Saldar ✓'
                    : `Registrar abono (${formatBs(payModalSummary.paidBs)})`}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Agregar deuda manual (del cuaderno) */}
      {showManualModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowManualModal(false); }}>
          <form className="modal-card debt-modal-card" onSubmit={handleCreateManualDebt}>
            <div className="debt-modal-head">
              <div>
                <h3>Agregar deuda manual (cuaderno)</h3>
                <p>No descuenta inventario. Ideal para pasar deudas viejas del cuaderno de papel.</p>
              </div>
              <button type="button" className="today-close-x" onClick={() => setShowManualModal(false)} aria-label="Cerrar">×</button>
            </div>

            <div className="debt-modal-form-body">
              <div className="debt-modal-two-col">
                <label>
                  <span>Cliente / Deudor *</span>
                  <input
                    type="text"
                    required
                    placeholder="Nombre completo"
                    value={manualCustomerName}
                    onChange={(e) => setManualCustomerName(e.target.value)}
                  />
                </label>
                <label>
                  <span>Recibido / Anotado por *</span>
                  <input
                    type="text"
                    required
                    placeholder="Quién anotó la deuda"
                    value={manualReceivedBy}
                    onChange={(e) => setManualReceivedBy(e.target.value)}
                  />
                </label>
                <label>
                  <span>Teléfono (opcional)</span>
                  <input
                    type="tel"
                    inputMode="tel"
                    placeholder="0412-1234567"
                    value={manualPhone}
                    onChange={(e) => setManualPhone(e.target.value)}
                  />
                </label>
                <label>
                  <span>Acuerdo / Fecha (opcional)</span>
                  <input
                    type="text"
                    placeholder="Ej. Del cuaderno — paga quincena"
                    value={manualDueNote}
                    onChange={(e) => setManualDueNote(e.target.value)}
                  />
                </label>
              </div>

              <label>
                <span>Qué llevó / Concepto</span>
                <input
                  type="text"
                  placeholder="Ej. 2 labiales + crema (cuaderno)"
                  value={manualDescription}
                  onChange={(e) => setManualDescription(e.target.value)}
                />
              </label>

              <div className="manual-amount-block">
                <span className="manual-amount-label">¿En qué moneda vas a ingresar el monto que debe?</span>
                <div className="manual-mode-chips">
                  <button type="button" className={manualCurrencyMode === 'bcv_usd' ? 'is-active' : ''} onClick={() => setManualCurrencyMode('bcv_usd')}>
                    Dólares ($)
                  </button>
                  <button type="button" className={manualCurrencyMode === 'bs' ? 'is-active' : ''} onClick={() => setManualCurrencyMode('bs')}>
                    Bolívares (Bs.)
                  </button>
                </div>

                <input
                  type="text"
                  inputMode="decimal"
                  required
                  placeholder={manualCurrencyMode === 'bs' ? 'Ej. 4300' : 'Ej. 10.50'}
                  value={manualAmount}
                  onChange={(e) => setManualAmount(e.target.value.replace(/[^0-9.,]/g, ''))}
                />

                {manualConverted.baseUsd > 0 && (
                  <div className="manual-preview-box">
                    Monto hoy: <strong>{formatBs(manualConverted.bsToday)}</strong> ({formatUSD(manualConverted.usdBcvToday)}) — se actualizará automáticamente si cambia la tasa.
                  </div>
                )}
              </div>
            </div>

            <div className="modal-actions" style={{ marginTop: '1rem' }}>
              <button type="button" className="outline secondary" onClick={() => setShowManualModal(false)} disabled={isCreatingManual}>
                Cancelar
              </button>
              <button type="submit" className="confirm-btn" disabled={isCreatingManual || manualConverted.baseUsd <= 0}>
                {isCreatingManual ? 'Guardando…' : 'Guardar deuda'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Confirmar deshacer pago individual */}
      {undoTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setUndoTarget(null); }}>
          <div className="modal-card">
            <h3>¿Deshacer este abono?</h3>
            <p>
              Se revertirá el pago de <strong>{formatBs(undoTarget.payment.amountBs)}</strong> ({formatUSD(undoTarget.payment.amountUsdBcv)}) de{' '}
              <strong>{undoTarget.debt.customerName}</strong>. El saldo volverá a sumarse a la deuda y se marcará como reembolsado en el Historial.
            </p>
            <div className="modal-actions">
              <button type="button" className="outline secondary" onClick={() => setUndoTarget(null)}>Cancelar</button>
              <button type="button" className="confirm-btn danger-confirm-btn" onClick={confirmUndoPayment}>
                Sí, deshacer pago
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Confirmar cancelar venta y devolver productos / anular deuda completa */}
      {cancelTargetDebt && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setCancelTargetDebt(null); }}>
          <div className="modal-card">
            <h3>
              {cancelTargetDebt.isManualDebt
                ? `¿Cancelar deuda de ${cancelTargetDebt.customerName}?`
                : `¿Cancelar venta y devolver productos de ${cancelTargetDebt.customerName}?`}
            </h3>
            <p>
              {cancelTargetDebt.isManualDebt
                ? 'Esta deuda del cuaderno se cancelará por completo y todos sus abonos registrados se revertirán en el Historial (no afecta inventario).'
                : `Se cancelará la venta original, se revertirán todos los abonos/pagos registrados de esta deuda en el Historial y se devolverán los productos (${(cancelTargetDebt.items || []).reduce((s, it) => s + (Number(it.quantity) || 0), 0)} unidad(es)) al inventario ${cancelTargetDebt.inventoryName || ''}.`}
              <br />
              Esta acción no se puede deshacer.
            </p>
            <div className="modal-actions">
              <button type="button" className="outline secondary" onClick={() => setCancelTargetDebt(null)} disabled={isCancellingDebt}>
                Volver
              </button>
              <button type="button" className="confirm-btn danger-confirm-btn" onClick={confirmCancelFullDebt} disabled={isCancellingDebt}>
                {isCancellingDebt
                  ? 'Cancelando…'
                  : cancelTargetDebt.isManualDebt
                    ? 'Sí, cancelar deuda'
                    : 'Sí, cancelar venta y devolver'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export default Debts;
