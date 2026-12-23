import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { collection, query, orderBy, limit, onSnapshot, startAfter, getDocs, doc, runTransaction, increment, serverTimestamp, getDoc, where, Timestamp } from 'firebase/firestore';
import { db } from '../../firebase';
import { useData } from '../../context/DataProvider.jsx';
import { ALL_PAYMENT_LABELS, formatPaymentsSummary } from '../../utils/payments.js';
import { STOCK_ADJUST_SENTINEL } from '../../utils/inventoryActions.js';
import { formatEditDiffs, getEditTypeLabel } from '../../utils/productTracker.js';
import { matchesSmartQuery } from '../../utils/smartSearch.js';
import { normalizeProductName } from '../../utils/productVariants.js';
import ProductTracker from './ProductTracker.jsx';
import './History.css';

const PAGE_SIZE_LIVE = 120;
const PAGE_SIZE_OLDER = 120;
const PAGE_SIZE_RANGE = 250;

function toLocalISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatBs(v) {
  return `${(Number(v) || 0).toLocaleString('es-VE')} Bs.`;
}

function formatUSD(v) {
  return (Number.isFinite(v) ? v : 0).toLocaleString('en-US', {
    style: 'currency', currency: 'USD',
    minimumFractionDigits: 2, maximumFractionDigits: 2
  });
}

// Reemplaza la función formatDate y añade una segunda para el detalle:

function formatDateList(ts) {
  if (!ts) return '—';
  try {
    const d = ts.toDate ? ts.toDate() : (typeof ts === 'string' ? new Date(ts) : ts);
    if (isNaN(d.getTime())) return '—';
    const day = String(d.getDate()).padStart(2,'0');
    const month = String(d.getMonth() + 1).padStart(2,'0');
    const year = d.getFullYear();
    return `${day}/${month}/${year}`;
  } catch {
    return '—';
  }
}

function formatDateDetail(ts) {
  if (!ts) return '—';
  try {
    const d = ts.toDate ? ts.toDate() : (typeof ts === 'string' ? new Date(ts) : ts);
    if (isNaN(d.getTime())) return '—';
    // Con AM/PM (hour12 true)
    return d.toLocaleString('es-VE', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: true
    });
  } catch {
    return '—';
  }
}

// Nuevo: formato compacto para el modal: "dd/mm/aa a las hh:mm"
function formatDateModal(ts) {
  if (!ts) return '—';
  try {
    const d = ts.toDate ? ts.toDate() : (typeof ts === 'string' ? new Date(ts) : ts);
    if (isNaN(d.getTime())) return '—';
    const day = String(d.getDate()).padStart(2,'0');
    const month = String(d.getMonth() + 1).padStart(2,'0');
    const year = String(d.getFullYear()).slice(-2);
    const hours = String(d.getHours()).padStart(2,'0');
    const minutes = String(d.getMinutes()).padStart(2,'0');
    return `${day}/${month}/${year} a las ${hours}:${minutes}`;
  } catch {
    return '—';
  }
}

function History() {
  const { inventories, productsMap, brands, usersMap: globalUsersMap } = useData();
  const brandsMap = useMemo(() => {
    const m = {};
    for (const b of brands || []) m[b.id] = b.name;
    return m;
  }, [brands]);
  useEffect(() => {
    document.body.classList.add('app-theme-active');
    document.documentElement.classList.add('app-theme-active');
    return () => {
      document.body.classList.remove('app-theme-active');
      document.documentElement.classList.remove('app-theme-active');
    };
  }, []);
  const [localUsersMap, setLocalUsersMap] = useState({}); // cache for on-demand fetched users
  const fetchingUidsRef = useRef(new Set());
  const [liveSales, setLiveSales] = useState([]);
  const [olderSales, setOlderSales] = useState([]);
  const [mode, setMode] = useState('sells'); // 'sells' or 'buys'
  const [cursor, setCursor] = useState(null);           // último doc snapshot cargado
  const [loadingLive, setLoadingLive] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [noMoreOlder, setNoMoreOlder] = useState(false);
  const [error, setError] = useState('');

  // Filtros
  const [filterInventory, setFilterInventory] = useState('all');
  const [filterMethod, setFilterMethod] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const [expanded, setExpanded] = useState(() => new Set());
  const [processingRefunds, setProcessingRefunds] = useState(() => new Set());
  const hasLoadedOlderRef = useRef(false);

  // Nuevo: modal / candidato de reembolso
  const [refundCandidate, setRefundCandidate] = useState(null);
  const [showRefundModal, setShowRefundModal] = useState(false);
  const [showSummaryModal, setShowSummaryModal] = useState(false);

  const hasDateFilter = Boolean(dateFrom || dateTo);

  const applyDatePreset = (preset) => {
    const today = new Date();
    if (preset === 'today') {
      const iso = toLocalISODate(today);
      setDateFrom(iso);
      setDateTo(iso);
    } else if (preset === 'yesterday') {
      const d = new Date(today);
      d.setDate(d.getDate() - 1);
      const iso = toLocalISODate(d);
      setDateFrom(iso);
      setDateTo(iso);
    } else if (preset === '7d') {
      const d = new Date(today);
      d.setDate(d.getDate() - 6);
      setDateFrom(toLocalISODate(d));
      setDateTo(toLocalISODate(today));
    } else if (preset === '30d') {
      const d = new Date(today);
      d.setDate(d.getDate() - 29);
      setDateFrom(toLocalISODate(d));
      setDateTo(toLocalISODate(today));
    }
  };

  // Carga en vivo (sin filtro de fecha) o consulta directa por rango de fechas en Firestore
  useEffect(() => {
    if (mode === 'tracker') {
      setLoadingLive(false);
      return;
    }
    let cancelled = false;
    setLoadingLive(true);
    setError('');
    setOlderSales([]);
    setCursor(null);
    setNoMoreOlder(false);
    hasLoadedOlderRef.current = false;

    const colName =
      mode === 'sells'
        ? 'sells'
        : mode === 'buys'
          ? 'buys'
          : mode === 'transfers'
            ? 'transfers'
            : 'inventoryEdits';
    const ref = collection(db, 'history', 'main', colName);
    const timeField =
      mode === 'sells'
        ? 'soldAt'
        : mode === 'buys'
          ? 'boughtAt'
          : mode === 'transfers'
            ? 'transferredAt'
            : 'createdAt';

    const mapDoc = (docSnap) => {
      const data = docSnap.data();
      const ts = data.soldAt || data.boughtAt || data.transferredAt || data.createdAt || null;
      return {
        id: docSnap.id,
        soldAt: ts,
        type: data.type || colName,
        _colName: colName,
        ...data
      };
    };

    if (hasDateFilter) {
      // Consulta directa a Firestore para el rango elegido (ej. hace 2 semanas o meses atrás)
      const fetchRange = async () => {
        try {
          const clauses = [];
          if (dateFrom) {
            const start = new Date(dateFrom + 'T00:00:00');
            if (!isNaN(start.getTime())) clauses.push(where(timeField, '>=', Timestamp.fromDate(start)));
          }
          if (dateTo) {
            const end = new Date(dateTo + 'T23:59:59.999');
            if (!isNaN(end.getTime())) clauses.push(where(timeField, '<=', Timestamp.fromDate(end)));
          }
          clauses.push(orderBy(timeField, 'desc'));
          clauses.push(limit(PAGE_SIZE_RANGE));

          const snap = await getDocs(query(ref, ...clauses));
          if (cancelled) return;
          const next = snap.docs.map(mapDoc);
          setLiveSales(next);
          setCursor(snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null);
          setNoMoreOlder(snap.size < PAGE_SIZE_RANGE);
        } catch (err) {
          if (cancelled) return;
          console.error('Error querying history by date range:', err);
          setError('No se pudo consultar el historial para ese rango de fechas.');
          setLiveSales([]);
        } finally {
          if (!cancelled) setLoadingLive(false);
        }
      };
      fetchRange();
      return () => { cancelled = true; };
    }

    const qLive = query(ref, orderBy(timeField, 'desc'), limit(PAGE_SIZE_LIVE));
    const unsub = onSnapshot(qLive, (snap) => {
      if (cancelled) return;
      const next = snap.docs.map(mapDoc);
      setLiveSales(next);
      if (!hasLoadedOlderRef.current) {
        setCursor(snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null);
        if (snap.size < PAGE_SIZE_LIVE) setNoMoreOlder(true);
      }
      setLoadingLive(false);
    }, (err) => {
      if (cancelled) return;
      console.error('Error live history:', err);
      setError('No se pudo cargar el historial reciente.');
      setLoadingLive(false);
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [mode, hasDateFilter, dateFrom, dateTo]);

  const handleLoadMore = useCallback(async () => {
    if (loadingMore || noMoreOlder || loadingLive || !cursor) return;
    try {
      setLoadingMore(true);
      const colName =
        mode === 'sells'
          ? 'sells'
          : mode === 'buys'
            ? 'buys'
            : mode === 'transfers'
              ? 'transfers'
              : 'inventoryEdits';
      const ref = collection(db, 'history', 'main', colName);
      const timeField =
        mode === 'sells'
          ? 'soldAt'
          : mode === 'buys'
            ? 'boughtAt'
            : mode === 'transfers'
              ? 'transferredAt'
              : 'createdAt';

      const clauses = [];
      if (dateFrom) {
        const start = new Date(dateFrom + 'T00:00:00');
        if (!isNaN(start.getTime())) clauses.push(where(timeField, '>=', Timestamp.fromDate(start)));
      }
      if (dateTo) {
        const end = new Date(dateTo + 'T23:59:59.999');
        if (!isNaN(end.getTime())) clauses.push(where(timeField, '<=', Timestamp.fromDate(end)));
      }
      clauses.push(orderBy(timeField, 'desc'));
      clauses.push(startAfter(cursor));
      const pageSize = hasDateFilter ? PAGE_SIZE_RANGE : PAGE_SIZE_OLDER;
      clauses.push(limit(pageSize));

      const snap = await getDocs(query(ref, ...clauses));
      if (snap.empty) {
        setNoMoreOlder(true);
        return;
      }

      const batch = [];
      snap.forEach(docSnap => {
        const data = docSnap.data();
        const ts = data.soldAt || data.boughtAt || data.transferredAt || data.createdAt || null;
        batch.push({ id: docSnap.id, soldAt: ts, type: data.type || colName, _colName: colName, ...data });
      });

      hasLoadedOlderRef.current = true;
      setOlderSales(prev => [...prev, ...batch]);
      setCursor(snap.docs[snap.docs.length - 1]);

      if (snap.size < pageSize) {
        setNoMoreOlder(true);
      }
    } catch (err) {
      console.error('Error loading older sales:', err);
      setError('No se pudieron cargar registros antiguos.');
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, noMoreOlder, loadingLive, cursor, mode, dateFrom, dateTo, hasDateFilter]);

  // Merge evitando duplicados
  const allSales = useMemo(() => {
    const map = new Map();
    [...liveSales, ...olderSales].forEach(s => map.set(s.id, s));
    return Array.from(map.values()).sort((a, b) => {
      const ta = a.soldAt?.seconds || 0;
      const tb = b.soldAt?.seconds || 0;
      return tb - ta;
    });
  }, [liveSales, olderSales]);

  const dateFromMs = dateFrom ? new Date(dateFrom + 'T00:00:00').getTime() : null;
  const dateToMs = dateTo ? new Date(dateTo + 'T23:59:59').getTime() : null;

  const filteredSales = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    return allSales.filter(s => {
      // NOTE: ya no excluimos ventas reembolsadas para que sigan visibles (se mostrarán en rojo)
      if (s.soldAt?.seconds) {
        const ms = s.soldAt.seconds * 1000;
        if (dateFromMs && ms < dateFromMs) return false;
        if (dateToMs && ms > dateToMs) return false;
      }
      if (filterInventory !== 'all') {
        if (mode === 'inventoryEdits' || s._colName === 'inventoryEdits') {
          const stockMatch = Array.isArray(s.changes?.stock) && s.changes.stock.some((st) => st.inventoryId === filterInventory);
          const payloadMatch = Array.isArray(s.payload?.inventories) && s.payload.inventories.some((iq) => iq.inventoryId === filterInventory);
          if (!stockMatch && !payloadMatch) return false;
        } else if (s._colName === 'transfers' || s.type === 'transfers' || s.transferredAt) {
          if (s.fromInventoryId !== filterInventory && s.toInventoryId !== filterInventory) return false;
        } else {
          if (s.inventoryId !== filterInventory) return false;
        }
      }
      if (mode === 'sells' && filterMethod !== 'all') {
        const directMatch = s.paymentMethod === filterMethod;
        const sliceMatch = Array.isArray(s.payments) && s.payments.some((p) => p?.method === filterMethod);
        if (!directMatch && !sliceMatch) return false;
      }
      if (term) {
        const prodName = s.productName || (s.productId ? productsMap?.[s.productId]?.name : '') || '';
        const editDiffsText = mode === 'inventoryEdits' ? formatEditDiffs(s, brandsMap).join(' ') : '';
        const haystack = [
          s.id,
          s.productId,
          prodName,
          s.reason,
          s.inventoryName,
          s.fromInventoryName,
          s.toInventoryName,
          s.targetInventoryName,
          s.paymentMethod,
          s.paymentRef,
          s.notes,
          s.customer?.name,
          s.customer?.id,
          editDiffsText,
          ...(Array.isArray(s.payments) ? s.payments.map(p => `${p.method || ''} ${p.ref || ''}`) : []),
          ...(Array.isArray(s.items) ? s.items.map(i => i.name) : [])
        ].filter(Boolean).join(' ');
        if (!matchesSmartQuery(haystack, term)) return false;
      }
      return true;
    });
  }, [allSales, filterInventory, filterMethod, searchTerm, dateFromMs, dateToMs, mode, productsMap, brandsMap]);

  const localUsersMapRef = useRef(localUsersMap);
  localUsersMapRef.current = localUsersMap;

  // Fetch missing user display names on demand for buys, transfers & inventoryEdits
  useEffect(() => {
    if (mode !== 'buys' && mode !== 'transfers' && mode !== 'inventoryEdits') return;
    const uids = Array.from(new Set(filteredSales.map(s => s.userId).filter(Boolean)));
    const curLocal = localUsersMapRef.current;
    // determine which uids we don't have yet (neither globalUsersMap nor localUsersMap)
    const missing = uids.filter(uid => !(globalUsersMap && globalUsersMap[uid]) && !(curLocal && Object.prototype.hasOwnProperty.call(curLocal, uid)) && !fetchingUidsRef.current.has(uid));
    if (missing.length === 0) return;

    let cancelled = false;
    const doFetch = async () => {
      try {
        missing.forEach(uid => fetchingUidsRef.current.add(uid));
        const promises = missing.map(uid => getDoc(doc(db, 'users', uid)).then(snap => ({ uid, snap })).catch(err => ({ uid, err })));
        const results = await Promise.all(promises);
        if (cancelled) return;
  // on-demand fetch completed (results stored in localUsersMap)
        setLocalUsersMap(prev => {
          const next = { ...prev };
          results.forEach(r => {
            const uid = r.uid;
            if (r.err) {
              // mark as null to avoid retry storms
              next[uid] = null;
            } else if (r.snap && r.snap.exists()) {
              next[uid] = { uid, ...r.snap.data() };
            } else {
              next[uid] = null;
            }
          });
          return next;
        });
      } catch (err) {
        // ignore; individual failures handled per-item
      } finally {
        missing.forEach(uid => fetchingUidsRef.current.delete(uid));
      }
    };

    doFetch();
    return () => { cancelled = true; };
  }, [mode, filteredSales, globalUsersMap]);

  // Resolve a friendly display name for a sale's userId using the global users cache
  const resolveUserDisplay = (sale) => {
    if (!sale) return '—';
    if (sale._userDisplay) return sale._userDisplay;
    const uid = sale.userId;
    if (!uid) return '—';
    // prefer localUsersMap (on-demand fetched) then globalUsersMap
    const u = (localUsersMap && Object.prototype.hasOwnProperty.call(localUsersMap, uid) ? localUsersMap[uid] : (globalUsersMap && globalUsersMap[uid]));
    if (!u) return '—';
    if (u.username && String(u.username).trim().length > 0) return String(u.username).trim();
    if (u.name && String(u.name).trim().length > 0) return String(u.name).trim();
    if (u.displayName && String(u.displayName).trim().length > 0) return String(u.displayName).trim();
    if (u.email && String(u.email).includes('@')) return String(u.email).split('@')[0];
    return '—';
  };

  const summary = useMemo(() => {
    // Excluir ventas reembolsadas de todos los totales (ventas, líneas, ítems y montos)
    const active = filteredSales.filter(s => !s.refunded);
    let totalBs = 0;
    let totalUsdAdj = 0;
    let lines = 0;
    let units = 0;

    active.forEach(s => {
      totalBs += Number(s.totals?.bs) || 0;
      if (mode === 'sells') {
        totalUsdAdj += Number(s.totals?.usdAdjusted) || 0;
      } else {
        // buys: always compute USD totals from the raw unitCostUSD * quantity (display-only)
        const byItems = (s.items || []).reduce((acc, it) => acc + ((Number(it.unitCostUSD) || 0) * (Number(it.quantity) || 0)), 0);
        totalUsdAdj += byItems;
      }
      lines += Number(s.summary?.productLines) || Number(s.items?.length) || 0;
      units += Number(s.summary?.itemCount) || 0;
    });

    return {
      totalBs,
      totalUsdAdj,
      sales: active.length, // ahora cuenta solo ventas no reembolsadas
      lines,
      units
    };
  }, [filteredSales, mode]);

  const toggleExpand = (id) => {
    setExpanded(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  // Abrir modal en vez de alert
  const openRefundModal = useCallback((sale) => {
    if (!sale || sale.refunded) return;
    setRefundCandidate(sale);
    setShowRefundModal(true);
  }, []);

  // Evitar scroll de fondo cuando modal abierto
  useEffect(() => {
    document.body.style.overflow = showRefundModal ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [showRefundModal]);

  // Ejecuta el reembolso de forma atómica e idempotente (evita dobles devoluciones de stock)
  const performRefund = useCallback(async () => {
    const sale = refundCandidate;
    if (!sale || sale.refunded) return;
    if (processingRefunds.has(sale.id)) return;
    setProcessingRefunds(prev => new Set(prev).add(sale.id));
    setShowRefundModal(false);

    try {
      const type = sale.type || (sale.transferredAt ? 'transfers' : (sale.boughtAt ? 'buys' : (sale.soldAt ? 'sells' : null)));

      // Consolidate quantities by productDocId so each product updates once atomically
      const qtyByProduct = Object.create(null);
      for (const it of sale.items || []) {
        if (!it?.productDocId) {
          console.warn('performRefund: item sin productDocId, se omite', it);
          continue;
        }
        const q = Number(it.quantity) || 0;
        if (q <= 0) continue;
        qtyByProduct[it.productDocId] = (qtyByProduct[it.productDocId] || 0) + q;
      }

      if (type === 'sells' || (type === null && (mode === 'sells' || sale.soldAt))) {
        if (!sale.inventoryId) {
          throw new Error('Venta sin inventoryId, no se pueden devolver existencias.');
        }
        const sellRef = doc(db, 'history', 'main', 'sells', sale.id);
        const inventoryRef = doc(db, 'inventories', sale.inventoryId);

        await runTransaction(db, async (tx) => {
          const snap = await tx.get(sellRef);
          if (!snap.exists() || snap.data()?.refunded === true) return;

          const updates = { updatedAt: serverTimestamp() };
          for (const [pid, qty] of Object.entries(qtyByProduct)) {
            updates[`products.${pid}.quantity`] = increment(qty);
            if (productsMap?.[pid]?.outOfStockSince) {
              tx.update(doc(db, 'products', pid), { outOfStockSince: null });
            }
          }
          tx.update(sellRef, { refunded: true, refundedAt: serverTimestamp() });
          tx.update(inventoryRef, updates);
        });
      } else if (type === 'buys' || (type === null && (mode === 'buys' || sale.boughtAt))) {
        if (!sale.inventoryId) {
          throw new Error('Compra sin inventoryId, no se pueden quitar existencias.');
        }
        const buyRef = doc(db, 'history', 'main', 'buys', sale.id);
        const inventoryRef = doc(db, 'inventories', sale.inventoryId);

        await runTransaction(db, async (tx) => {
          const snap = await tx.get(buyRef);
          if (!snap.exists() || snap.data()?.refunded === true) return;

          const updates = { updatedAt: serverTimestamp() };
          for (const [pid, qty] of Object.entries(qtyByProduct)) {
            updates[`products.${pid}.quantity`] = increment(-qty);
          }
          tx.update(buyRef, { refunded: true, refundedAt: serverTimestamp() });
          tx.update(inventoryRef, updates);
        });
      } else if (type === 'transfers' || sale.transferredAt) {
        if (!sale.fromInventoryId || !sale.toInventoryId) {
          throw new Error('Transferencia sin inventoryId en from/to, no se puede revertir.');
        }
        const transferRef = doc(db, 'history', 'main', 'transfers', sale.id);
        const isFromReal = sale.fromInventoryId !== STOCK_ADJUST_SENTINEL;
        const isToReal = sale.toInventoryId !== STOCK_ADJUST_SENTINEL;
        const fromInvRef = isFromReal ? doc(db, 'inventories', sale.fromInventoryId) : null;
        const toInvRef = isToReal ? doc(db, 'inventories', sale.toInventoryId) : null;

        await runTransaction(db, async (tx) => {
          const snap = await tx.get(transferRef);
          if (!snap.exists() || snap.data()?.refunded === true) return;

          const fromSnap = fromInvRef ? await tx.get(fromInvRef) : null;
          const toSnap = toInvRef ? await tx.get(toInvRef) : null;
          const fromProducts = fromSnap?.exists() ? (fromSnap.data()?.products || {}) : {};
          const toProducts = toSnap?.exists() ? (toSnap.data()?.products || {}) : {};

          const deductedByProduct = {};
          for (const it of sale.items || []) {
            const pid = it.productDocId || it.productId;
            if (!pid) continue;
            const dQty = it.deductedFromOrigin !== undefined && it.deductedFromOrigin !== null
              ? Math.max(0, Number(it.deductedFromOrigin) || 0)
              : Math.max(0, Number(it.quantity) || 0);
            deductedByProduct[pid] = (deductedByProduct[pid] || 0) + dQty;
          }

          const fromUpdates = { updatedAt: serverTimestamp() };
          const toUpdates = { updatedAt: serverTimestamp() };
          for (const [pid, qty] of Object.entries(qtyByProduct)) {
            if (isFromReal) {
              const curFrom = Math.max(0, Math.trunc(Number(fromProducts?.[pid]?.quantity) || 0));
              const restoreFrom = deductedByProduct[pid] !== undefined ? deductedByProduct[pid] : qty;
              fromUpdates[`products.${pid}.quantity`] = curFrom + restoreFrom;
            }
            if (isToReal) {
              const curTo = Math.max(0, Math.trunc(Number(toProducts?.[pid]?.quantity) || 0));
              toUpdates[`products.${pid}.quantity`] = Math.max(0, curTo - qty);
            }
          }
          tx.update(transferRef, { refunded: true, refundedAt: serverTimestamp() });
          if (fromInvRef) tx.update(fromInvRef, fromUpdates);
          if (toInvRef) tx.update(toInvRef, toUpdates);
        });
      } else {
        throw new Error('Tipo de historial no soportado para revertir.');
      }

      setError('');
      setLiveSales(prev => prev.map(s => s.id === sale.id ? { ...s, refunded: true } : s));
      setOlderSales(prev => prev.map(s => s.id === sale.id ? { ...s, refunded: true } : s));
      setRefundCandidate(null);
    } catch (err) {
      console.error('Error refunding sale:', err);
      setError('No se pudo deshacer la venta/compra. Verifica tu conexión e intenta de nuevo.');
    } finally {
      setProcessingRefunds(prev => {
        const next = new Set(prev);
        next.delete(sale.id);
        return next;
      });
    }
  }, [refundCandidate, mode, processingRefunds, productsMap]);

  // We now rely on `usersMap` provided by DataProvider (globalUsersMap) which keeps all users in cache

  return (
    <section className="history-wrapper">
      <header className="history-header">
        <div>
          <h1>Historial</h1>
          <p className="muted">
            {mode === 'tracker'
              ? 'Rastrea la historia completa de un producto: ventas, compras, cambios de precio y stock.'
              : 'Registros recientes en tiempo real. Carga más para ver registros antiguos.'}
          </p>
        </div>
  <div className="history-summary">
          <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center' }}>
            <label style={{ fontSize: '0.9rem' }}>Modo:</label>
            <select value={mode} onChange={e => { setMode(e.target.value); setOlderSales([]); setCursor(null); setNoMoreOlder(false); setError(''); }}>
              <option value="sells">Ventas</option>
              <option value="buys">Compras</option>
              <option value="transfers">Transferencias</option>
              <option value="inventoryEdits">Cambios de inventario</option>
              <option value="tracker">Rastrear producto</option>
            </select>
          </div>
          {mode !== 'tracker' && mode !== 'inventoryEdits' && (
            <>
              <div><strong>{summary.sales}</strong><span>{mode === 'sells' ? 'Ventas' : (mode === 'buys' ? 'Compras' : 'Transferencias')}</span></div>
              <div><strong>{summary.lines}</strong><span>Líneas</span></div>
              <div><strong>{summary.units}</strong><span>Ítems</span></div>
              <div><strong>{formatBs(summary.totalBs)}</strong><span>Total Bs</span></div>
              <div><strong>{formatUSD(summary.totalUsdAdj)}</strong><span>Total USD</span></div>
              {/* Button visible only on mobile when summary is collapsed */}
              <div className="summary-more-btn-wrap">
                <button className="outline" onClick={() => setShowSummaryModal(true)}>Mostrar info completa</button>
              </div>
            </>
          )}
          {mode === 'inventoryEdits' && (
            <div><strong>{filteredSales.length}</strong><span>Cambios</span></div>
          )}
        </div>
      </header>

      {mode === 'tracker' ? (
        <ProductTracker resolveUserDisplay={(uid) => resolveUserDisplay({ userId: uid })} />
      ) : (
        <>

      {showSummaryModal && (
        <div className="modal-overlay" role="dialog" aria-modal="true">
          <div className="modal">
            <h3>Estadísticas completas</h3>
            <div className="modal-body">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.6rem' }}>
                <div><strong>{summary.sales}</strong><div className="muted">{mode === 'sells' ? 'Ventas' : (mode === 'buys' ? 'Compras' : 'Transferencias')}</div></div>
                <div><strong>{summary.lines}</strong><div className="muted">Líneas</div></div>
                <div><strong>{summary.units}</strong><div className="muted">Ítems</div></div>
                <div><strong>{formatBs(summary.totalBs)}</strong><div className="muted">Total Bs</div></div>
                <div style={{ gridColumn: '1 / -1' }}><strong>{formatUSD(summary.totalUsdAdj)}</strong><div className="muted">Total USD</div></div>
              </div>
            </div>
            <div className="modal-actions">
              <button className="outline" onClick={() => setShowSummaryModal(false)}>Cerrar</button>
            </div>
          </div>
        </div>
      )}

      <aside className="history-filters">
        <div className="filter-group">
          <label>Inventario</label>
          <select value={filterInventory} onChange={e => setFilterInventory(e.target.value)}>
            <option value="all">Todos</option>
            {inventories.map(inv => (
              <option key={inv.id} value={inv.id}>{inv.name || inv.id}</option>
            ))}
          </select>
        </div>
        {mode === 'sells' && (
          <div className="filter-group">
            <label>Método</label>
            <select value={filterMethod} onChange={e => setFilterMethod(e.target.value)}>
              <option value="all">Todos</option>
              <option value="punto">Punto</option>
              <option value="pago_movil">Pago móvil</option>
              <option value="divisa">Divisa</option>
              <option value="efectivo">Efectivo</option>
              <option value="mixto">Mixto</option>
              <option value="debt">Deuda</option>
              <option value="debt_payment">Abono deuda</option>
            </select>
          </div>
        )}
        <div className="filter-group">
          <label>Desde</label>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
        </div>
        <div className="filter-group">
          <label>Hasta</label>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} />
        </div>
        <div className="filter-group history-date-presets">
          <label>Atajos</label>
          <div className="history-preset-row">
            <button type="button" className="outline secondary" onClick={() => applyDatePreset('today')}>Hoy</button>
            <button type="button" className="outline secondary" onClick={() => applyDatePreset('yesterday')}>Ayer</button>
            <button type="button" className="outline secondary" onClick={() => applyDatePreset('7d')}>7d</button>
            <button type="button" className="outline secondary" onClick={() => applyDatePreset('30d')}>30d</button>
          </div>
        </div>
        <div className="filter-group grow">
          <label>Búsqueda</label>
            <input
              type="search"
              placeholder="Cliente, producto, id..."
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
            />
        </div>
        <div className="filter-group actions">
          <button
            className="outline secondary"
            onClick={() => {
              setFilterInventory('all');
              setFilterMethod('all');
              setSearchTerm('');
              setDateFrom('');
              setDateTo('');
            }}
          >
            Limpiar
          </button>
        </div>
      </aside>

      {error && <p style={{ color: 'var(--pico-color-red-500)' }}>{error}</p>}
      {loadingLive && <article aria-busy="true">Cargando registros recientes…</article>}

      {mode === 'inventoryEdits' ? (
        <div className="history-edits-wrap">
          {filteredSales.length === 0 && !loadingLive ? (
            <div className="history-empty">Sin cambios de inventario con los filtros actuales.</div>
          ) : (
            <ul className="history-edits-list">
              {filteredSales.map((ed) => {
                const diffs = formatEditDiffs(ed, brandsMap);
                const prodInfo = ed.productId ? productsMap?.[ed.productId] : null;
                const prodLabel = normalizeProductName(ed.productName || prodInfo?.name || ed.snapshot?.name || (ed.productId ? `PRODUCTO #${ed.productId}` : 'PRODUCTO'));
                const typeLabel = getEditTypeLabel(ed.type);
                const typeClass =
                  ed.type === 'quick_stock_adjust'
                    ? 'adj'
                    : ed.type === 'product_create'
                      ? 'create'
                      : ed.type === 'product_delete'
                        ? 'delete'
                        : 'edit';
                return (
                  <li key={ed.id} className="history-edit-card">
                    <div className="he-top">
                      <div className="he-title-wrap">
                        <span className={`he-type-badge type-${typeClass}`}>{typeLabel}</span>
                        <strong className="he-prod-name">{prodLabel}</strong>
                        {prodInfo?.id != null && <span className="he-prod-id">#{prodInfo.id}</span>}
                      </div>
                      <span className="he-date">{formatDateDetail(ed.soldAt)}</span>
                    </div>
                    <div className="he-meta">
                      <span>Por: <strong>{resolveUserDisplay(ed)}</strong></span>
                      {ed.reason && <span>· Motivo: <em>{ed.reason}</em></span>}
                    </div>
                    {diffs.length > 0 && (
                      <div className="he-diffs">
                        {diffs.map((d, i) => (
                          <span key={i} className="he-diff-chip">{d}</span>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
      <div className="history-table-wrapper">
  <div className={`history-table-head mode-${mode}`}>
          <div className="h-col date">Fecha</div>
          <div className="h-col customer">{mode === 'sells' ? 'Cliente' : 'Usuario'}</div>
          <div className="h-col inv">Inventario</div>
          {mode === 'sells' ? (
            <div className="h-col method">Método</div>
          ) : (mode === 'buys' ? (
            <div className="h-col method" style={{ visibility: 'hidden' }}></div>
          ) : null)}
          <div className="h-col lines">Líneas</div>
          <div className="h-col items">Ítems</div>
          {mode !== 'transfers' && <div className="h-col totalbs">Total Bs</div>}
          {mode !== 'transfers' && <div className="h-col totalusd">Total USD</div>}
          <div className="h-col expand"></div>
        </div>
        <div className="history-rows">
          {/* mode-specific row class for grid alignment */}
          {filteredSales.length === 0 && !loadingLive && (
            <div className="history-empty">Sin resultados con los filtros actuales.</div>
          )}
          {filteredSales.map(sale => {
            const isOpen = expanded.has(sale.id);
            const isRefunded = !!sale.refunded;
            return (
              <div
                key={sale.id}
                className={`history-row mode-${mode} ${isOpen ? 'open' : ''} ${isRefunded ? 'refunded' : ''}`}
                title={`ID interno: ${sale.id}`}
              >
                <div className="h-col date">{formatDateList(sale.soldAt)}</div>
                <div className="h-col customer">{mode === 'sells' ? (sale.customer?.name || '—') : resolveUserDisplay(sale)}</div>
                <div className="h-col inv" title={sale.isStockAdjustment ? `Ajuste de stock en ${sale.targetInventoryName || ''} (${sale.beforeQty ?? '?'} → ${sale.afterQty ?? '?'})${sale.reason ? ' · ' + sale.reason : ''}` : (sale.inventoryName || (sale.fromInventoryName && sale.toInventoryName ? `${sale.fromInventoryName} → ${sale.toInventoryName}` : ''))}>{
                  sale.isStockAdjustment ? (
                    <div className="h-adj-inv-cell">
                      <span className="h-adj-badge">Ajuste stock</span>
                      <span>
                        {sale.targetInventoryName || (sale.fromInventoryId === STOCK_ADJUST_SENTINEL ? sale.toInventoryName : sale.fromInventoryName)}
                        {sale.beforeQty != null && sale.afterQty != null ? ` (${sale.beforeQty} → ${sale.afterQty})` : ''}
                      </span>
                      {sale.reason && <small className="h-adj-reason">{sale.reason}</small>}
                    </div>
                  ) : (sale.type === 'transfers' || sale.transferredAt ? (
                    <div className="h-adj-inv-cell">
                      {sale.isQuickRestock && <span className="h-adj-badge">Reposición</span>}
                      <span>{(sale.fromInventoryName || sale.fromInventoryId) + ' → ' + (sale.toInventoryName || sale.toInventoryId)}</span>
                      {sale.reason && !sale.isStockAdjustment && <small className="h-adj-reason">{sale.reason}</small>}
                    </div>
                  ) : (
                    sale.inventoryName || sale.inventoryId
                  ))
                }</div>
                {mode === 'sells' ? (
                  <div className="h-col method">
                    <span className={`pm-badge pm-${sale.paymentMethod || 'na'}`}>
                      {ALL_PAYMENT_LABELS[sale.paymentMethod] || (sale.paymentMethod || '').replace('_', ' ') || '—'}
                    </span>
                    {(() => {
                      const pmSlices = Array.isArray(sale.payments)
                        ? sale.payments.filter((p) => p?.method === 'pago_movil' && Number(p.amountBs) > 0)
                        : [];
                      if (sale.paymentMethod === 'pago_movil') {
                        const refVal = String(sale.paymentRef || pmSlices[0]?.ref || '').trim();
                        return refVal ? (
                          <small className="h-pm-sub is-pm-highlight">Ref. #{refVal}</small>
                        ) : null;
                      }
                      if (pmSlices.length > 0) {
                        const pmText = pmSlices
                          .map((p) => `PM${p.ref ? ` #${p.ref}` : ''}: ${formatBs(p.amountBs)}`)
                          .join(' · ');
                        return (
                          <small className="h-pm-sub is-pm-highlight" title={formatPaymentsSummary(sale.payments)}>
                            {pmText}
                          </small>
                        );
                      }
                      if ((sale.paymentMethod === 'mixto' || sale.paymentMethod === 'debt_payment') && Array.isArray(sale.payments) && sale.payments.length > 0) {
                        return (
                          <small className="h-pm-sub" title={formatPaymentsSummary(sale.payments)}>
                            {formatPaymentsSummary(sale.payments)}
                          </small>
                        );
                      }
                      return null;
                    })()}
                  </div>
                ) : (mode === 'buys' ? (
                  <div className="h-col method" style={{ visibility: 'hidden' }}></div>
                ) : null)}
                <div className="h-col lines">{sale.summary?.productLines ?? sale.items?.length ?? 0}</div>
                <div className="h-col items">{sale.summary?.itemCount ?? 0}</div>
                {mode !== 'transfers' && (
                  <div className="h-col totalbs">
                    {formatBs(sale.totals?.bs)}
                    {(sale.paymentMethod === 'debt' || sale.recordType === 'debt_sale') && sale.debtOriginalTotals?.bs > 0 && (
                      <small style={{ display: 'block', opacity: 0.7, fontSize: '0.68rem' }}>
                        (Deuda: {formatBs(sale.debtOriginalTotals.bs)})
                      </small>
                    )}
                  </div>
                )}
                {mode !== 'transfers' && <div className="h-col totalusd">{mode === 'sells' ? formatUSD(sale.totals?.usdAdjusted) : formatUSD((sale.items || []).reduce((acc,it) => acc + ((Number(it.unitCostUSD)||0) * (Number(it.quantity)||0)), 0))}</div>}
                <div className="h-col expand">
                  <button
                    className="outline secondary small-btn"
                    aria-label="Ver detalles"
                    onClick={() => toggleExpand(sale.id)}
                  >
                    {isOpen ? '−' : '+'}
                  </button>
                </div>
                {isOpen && (
                  <div className="sale-details">
                    <div className="sale-meta">
                      <div><strong>Fecha:</strong> {formatDateDetail(sale.soldAt)}</div>
                      {mode === 'sells' ? (
                        <>
                          <div><strong>Cliente:</strong> {sale.customer?.name || '—'}</div>
                          <div><strong>Cédula:</strong> {sale.customer?.id || '—'}</div>
                          <div><strong>Teléfono:</strong> {sale.customer?.phone || '—'}</div>
                          <div><strong>Dirección:</strong> {sale.customer?.address || '—'}</div>
                          {sale.receivedBy && (
                            <div><strong>Recibió:</strong> {sale.receivedBy}</div>
                          )}
                          {Array.isArray(sale.payments) && sale.payments.length > 0 && (
                            <div className="notes"><strong>Pagos:</strong> {formatPaymentsSummary(sale.payments)}</div>
                          )}
                          {sale.paymentRef && (
                            <div><strong>Ref.:</strong> {sale.paymentRef}</div>
                          )}
                          {Number(sale.discountPercent) > 0 && (
                            <div><strong>Descuento:</strong> -{sale.discountPercent}% ({formatBs(sale.discountBs)})</div>
                          )}
                          {sale.notes && (
                            <div className="notes"><strong>Notas:</strong> {sale.notes}</div>
                          )}
                        </>
                      ) : (
                        <>
                          <div><strong>Usuario:</strong> {resolveUserDisplay(sale)}</div>
                        </>
                      )}
                      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '.5rem' }}>
                        {/* Deudas y abonos de deuda solo se gestionan/deshacen desde la pestaña Deudas */}
                        {mode === 'sells' && (
                          sale.paymentMethod === 'debt' ||
                          sale.recordType === 'debt_sale' ||
                          sale.paymentMethod === 'debt_payment' ||
                          sale.recordType === 'debt_payment'
                        ) ? (
                          isRefunded ? (
                            <div className="refunded-label">
                              {sale.paymentMethod === 'debt_payment' ? 'Abono deshecho' : 'Deuda anulada'}
                            </div>
                          ) : (
                            <Link
                              to="/debts"
                              className="outline secondary small-btn"
                              style={{ textDecoration: 'none', whiteSpace: 'nowrap' }}
                              title="Las deudas y abonos deben gestionarse o deshacerse desde Deudas para mantener el orden"
                            >
                              Deshacer desde Deudas →
                            </Link>
                          )
                        ) : (sale.type === 'transfers' || sale.transferredAt ? (
                          !isRefunded ? (
                            <button
                              className="outline danger small-btn"
                              disabled={processingRefunds.has(sale.id)}
                              onClick={() => openRefundModal(sale)}
                            >
                              {processingRefunds.has(sale.id)
                                ? 'Procesando...'
                                : (sale.isStockAdjustment ? 'Deshacer ajuste' : 'Deshacer transferencia')}
                            </button>
                          ) : (
                            <div className="refunded-label">
                              {sale.isStockAdjustment ? 'Ajuste revertido' : 'Transferencia revertida'}
                            </div>
                          )
                        ) : (!isRefunded ? (
                          <button
                            className="outline danger small-btn"
                            disabled={processingRefunds.has(sale.id)}
                            onClick={() => openRefundModal(sale)}
                          >
                            {processingRefunds.has(sale.id) ? 'Procesando...' : (mode === 'sells' ? 'Deshacer venta' : 'Devolver compra')}
                          </button>
                        ) : (
                          <div className="refunded-label">{mode === 'sells' ? 'Venta reembolsada' : 'Compra devuelta'}</div>
                        )))}
                      </div>
                    </div>
                    {sale.type === 'transfers' || sale.transferredAt ? (
                      <div className="transfer-detail">
                        {sale.isStockAdjustment ? (
                          <>
                            <div>
                              <strong>Ajuste rápido de stock</strong> · Inventario:{' '}
                              {sale.targetInventoryName || (sale.fromInventoryId === STOCK_ADJUST_SENTINEL ? sale.toInventoryName : sale.fromInventoryName)}
                            </div>
                            {sale.reason && (
                              <div className="h-adj-detail-reason">
                                <strong>Motivo:</strong> {sale.reason}
                              </div>
                            )}
                          </>
                        ) : (
                          <>
                            <div><strong>Desde:</strong> {sale.fromInventoryName || sale.fromInventoryId || '—'}</div>
                            <div><strong>Hacia:</strong> {sale.toInventoryName || sale.toInventoryId || '—'}</div>
                          </>
                        )}
                        <table className="items-table mode-transfers">
                          <thead>
                            <tr>
                              <th>Producto</th>
                              <th>Cant.</th>
                              {sale.isStockAdjustment ? (
                                <>
                                  <th>Stock antes → después</th>
                                  <th>Diferencia</th>
                                </>
                              ) : (
                                <>
                                  <th>Origen antes → después</th>
                                  <th>Destino antes → después</th>
                                </>
                              )}
                            </tr>
                          </thead>
                          <tbody>
                            {(sale.items || []).map((it, idx) => (
                              <tr key={it.productDocId ? `${it.productDocId}-${idx}` : `${it.name || 'item'}-${idx}`}>
                                <td>
                                {normalizeProductName(it.name)}
                                {mode === 'sells' && it.stockBefore !== undefined && it.stockAfter !== undefined && (
                                  <small style={{ display: 'block', opacity: 0.72, fontSize: '0.72rem' }}>
                                    Stock: {it.stockBefore} → {it.stockAfter}
                                  </small>
                                )}
                              </td>
                                <td>{it.quantity}</td>
                                {sale.isStockAdjustment ? (
                                  <>
                                    <td>{(sale.beforeQty ?? '—') + ' → ' + (sale.afterQty ?? '—')}</td>
                                    <td>{sale.delta > 0 ? `+${sale.delta}` : `${sale.delta ?? '—'}`}</td>
                                  </>
                                ) : (
                                  <>
                                    <td>{(it.originBefore ?? '—') + ' → ' + (it.originAfter ?? '—')}</td>
                                    <td>{(it.destBefore ?? '—') + ' → ' + (it.destAfter ?? '—')}</td>
                                  </>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (sale.paymentMethod === 'debt_payment' || sale.recordType === 'debt_payment') ? (
                      <div className="transfer-detail">
                        <div><strong>Tipo:</strong> Abono a deuda (sin movimiento de productos)</div>
                        {Array.isArray(sale.payments) && sale.payments.length > 0 && (
                          <div><strong>Desglose:</strong> {formatPaymentsSummary(sale.payments)}</div>
                        )}
                      </div>
                    ) : (
                      <table className={`items-table mode-${mode}`}>
                        <thead>
                          <tr>
                            <th>Producto</th>
                            <th>Cant.</th>
                            <th>USD Unit</th>
                            <th>Bs Unit</th>
                            <th>Subtotal Bs</th>
                            <th>Subtotal USD</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(sale.items || []).map((it, idx) => (
                            <tr key={it.productDocId ? `${it.productDocId}-${idx}` : `${it.name || 'item'}-${idx}`}>
                              <td>
                                {normalizeProductName(it.name)}
                                {mode === 'sells' && it.stockBefore !== undefined && it.stockAfter !== undefined && (
                                  <small style={{ display: 'block', opacity: 0.72, fontSize: '0.72rem' }}>
                                    Stock: {it.stockBefore} → {it.stockAfter}
                                  </small>
                                )}
                              </td>
                              <td>{it.quantity}</td>
                              {mode === 'sells' ? (
                                <>
                                  <td>{formatUSD(it.unitPriceUSD)}</td>
                                  <td>{formatBs(it.unitPriceBs)}</td>
                                  <td>{formatBs(it.subtotalBs)}</td>
                                  <td>{formatUSD(it.subtotalUsdAdjusted)}</td>
                                </>
                              ) : (
                                // buys: show raw unitCost and subtotal directly from buy doc
                                <>
                                  <td>{formatUSD(it.unitCostUSD ?? it.unitCostUSD)}</td>
                                  <td>{formatBs(it.unitCostBs ?? it.unitCostBs)}</td>
                                  <td>{formatBs(it.subtotalBs ?? it.subtotalBs)}</td>
                                  {/* Show USD subtotal for buys as unitCostUSD * quantity (rounded to 2 decimals)
                                      so it matches the displayed USD unit value instead of the adjusted USD computed
                                      via exchange rate conversions. */}
                                  <td>{formatUSD(Math.round(((Number(it.unitCostUSD) || 0) * (Number(it.quantity) || 0)) * 100) / 100)}</td>
                                </>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    <div className="rates-used">
                      <small>Tasas usadas: BCV {sale.ratesUsed?.bcv} | Paralelo {sale.ratesUsed?.paralelo}</small>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      )}

      <div className="history-footer-actions">
        {!noMoreOlder && cursor && (
          <button
            className="outline"
            disabled={loadingMore || loadingLive}
            onClick={handleLoadMore}
          >
            {loadingMore
              ? 'Cargando...'
              : (filteredSales.length === 0
                  ? 'Buscar en registros más antiguos'
                  : (hasDateFilter ? 'Cargar más en este rango' : 'Cargar más antiguas'))}
          </button>
        )}
        {noMoreOlder && allSales.length > 0 && (
          <span className="no-more">No hay más registros{hasDateFilter ? ' en este rango de fechas' : ''}</span>
        )}
      </div>
        </>
      )}

      {/* Modal de confirmación de reembolso */}
      {showRefundModal && refundCandidate && (
        <div className="modal-overlay" role="presentation" onMouseDown={() => setShowRefundModal(false)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="refund-modal-title"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <h3 id="refund-modal-title">
              {refundCandidate.isStockAdjustment
                ? 'Confirmar deshacer ajuste de stock'
                : (refundCandidate.type === 'transfers' || refundCandidate.transferredAt
                    ? 'Confirmar deshacer transferencia'
                    : (mode === 'sells' ? 'Confirmar deshacer venta' : 'Confirmar devolver compra'))}
            </h3>
            <p className="modal-body">
              {refundCandidate.isStockAdjustment ? (
                <>¿Deseas revertir el ajuste rápido de stock realizado el <strong>{formatDateModal(refundCandidate.transferredAt)}</strong> en <strong>{refundCandidate.targetInventoryName || 'este inventario'}</strong> ({refundCandidate.beforeQty ?? '?'} → {refundCandidate.afterQty ?? '?'})?</>
              ) : (refundCandidate.type === 'transfers' || refundCandidate.transferredAt ? (
                <>¿Deseas revertir la transferencia realizada el <strong>{formatDateModal(refundCandidate.transferredAt)}</strong> y mover las existencias de vuelta al inventario origen?</>
              ) : (mode === 'sells' ? (
                <>¿Deseas marcar la venta realizada el <strong>{formatDateModal(refundCandidate.soldAt)}</strong>{refundCandidate.totals?.bs ? ` por ${formatBs(refundCandidate.totals.bs)}` : ''} como reembolsada y devolver las existencias al inventario?</>
              ) : (
                <>¿Deseas marcar la compra realizada el <strong>{formatDateModal(refundCandidate.boughtAt)}</strong>{refundCandidate.totals?.bs ? ` por ${formatBs(refundCandidate.totals.bs)}` : ''} como devuelta y quitar las existencias del inventario?</>
              )))}
              <br/>Esta acción no se podrá deshacer.
            </p>
            <div className="modal-actions">
              <button className="outline" onClick={() => { setShowRefundModal(false); setRefundCandidate(null); }}>
                Cancelar
              </button>
              <button
                className="outline danger"
                onClick={performRefund}
                disabled={processingRefunds.has(refundCandidate.id)}
              >
                {processingRefunds.has(refundCandidate.id)
                  ? 'Procesando...'
                  : (refundCandidate.isStockAdjustment
                      ? 'Deshacer ajuste'
                      : (refundCandidate.type === 'transfers' || refundCandidate.transferredAt
                          ? 'Deshacer transferencia'
                          : (mode === 'sells' ? 'Deshacer venta' : 'Devolver compra')))}
              </button>
            </div>
          </div>
        </div>
      )}

    </section>
  );
}

export default History;