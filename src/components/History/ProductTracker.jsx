import React, { useEffect, useMemo, useRef, useState } from 'react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '../../firebase';
import { useData } from '../../context/DataProvider.jsx';
import { calculateAmounts, formatBs, formatUSD } from '../../utils/currency.js';
import { ALL_PAYMENT_LABELS } from '../../utils/payments.js';
import { ensureHistoryCoverage, getHistoryCacheSnapshot } from '../../utils/historyCache.js';
import { buildSalesChartBuckets, extractProductEvents, toMillisSafe } from '../../utils/productTracker.js';
import { createSearcher } from '../../utils/smartSearch.js';
import './ProductTracker.css';

const PERIOD_DOC_BUDGET = {
  '30': 2000,
  '90': 3600,
  'all': 2400,
};

function formatDateTime(ms) {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString('es-VE', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return '—';
  }
}

function formatShortDate(ms) {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleDateString('es-VE', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  } catch {
    return '—';
  }
}

function ProductTracker({ resolveUserDisplay }) {
  const { products, productsMap, inventories, brands, settings, usersMap } = useData();

  const [queryText, setQueryText] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [selectedDocId, setSelectedDocId] = useState(null);
  const [period, setPeriod] = useState('90'); // '30' | '90' | 'all'
  const [eventFilter, setEventFilter] = useState('all'); // 'all' | 'sale' | 'buy' | 'transfer' | 'edit'
  const [loading, setLoading] = useState(false);
  const [loadingMoreOld, setLoadingMoreOld] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [error, setError] = useState('');
  const [snapshots, setSnapshots] = useState(() => ({
    sells: getHistoryCacheSnapshot('sells'),
    buys: getHistoryCacheSnapshot('buys'),
    transfers: getHistoryCacheSnapshot('transfers'),
  }));
  const [inventoryEdits, setInventoryEdits] = useState([]);

  const refreshSnapshots = () => {
    setSnapshots({
      sells: getHistoryCacheSnapshot('sells'),
      buys: getHistoryCacheSnapshot('buys'),
      transfers: getHistoryCacheSnapshot('transfers'),
    });
  };

  const searchBoxRef = useRef(null);

  // Close dropdown on click outside or Escape
  useEffect(() => {
    if (!dropdownOpen) return;
    const handleOutside = (e) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target)) {
        setDropdownOpen(false);
      }
    };
    const handleKey = (e) => {
      if (e.key === 'Escape') {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [dropdownOpen]);

  const brandsMap = useMemo(() => {
    const m = {};
    for (const b of brands || []) m[b.id] = b.name;
    return m;
  }, [brands]);

  const selectedProduct = selectedDocId ? productsMap?.[selectedDocId] : null;

  const trackerSearcher = useMemo(
    () =>
      createSearcher(products || [], {
        keys: ['name', 'id', 'docId', 'variantLabel', 'groupName'],
        nameKey: 'name',
        maxResults: 30,
        minScore: 22,
      }),
    [products]
  );

  const searchMatches = useMemo(() => {
    const q = String(queryText || '').trim();
    const list = products || [];
    if (!q) return list.slice(0, 25);
    return trackerSearcher.search(q, { maxResults: 30, minScore: 22 }).map((r) => r.item);
  }, [products, queryText, trackerSearcher]);

  const getProductTotalStock = (docId) =>
    (inventories || []).reduce((acc, inv) => acc + (Number(inv?.products?.[docId]?.quantity) || 0), 0);

  // Load cached paginated coverage for the selected product + period
  useEffect(() => {
    if (!selectedDocId) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setProgressText('');

    const targetStartMs =
      period === 'all'
        ? null
        : Date.now() - (Number(period) || 90) * 24 * 60 * 60 * 1000;
    const budget = PERIOD_DOC_BUDGET[period] || 2400;

    const fetchEdits = async () => {
      const colRef = collection(db, 'history', 'main', 'inventoryEdits');
      const snap = await getDocs(query(colRef, where('productId', '==', String(selectedDocId))));
      return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    };

    Promise.allSettled([
      ensureHistoryCoverage({
        db,
        colName: 'sells',
        timeField: 'soldAt',
        targetStartMs,
        maxAdditionalDocs: budget,
        onProgress: ({ count, oldestLoadedMs }) => {
          if (cancelled) return;
          setProgressText(
            `Analizando ventas... ${count.toLocaleString('es-VE')} cargadas${oldestLoadedMs ? ` (hasta ${formatShortDate(oldestLoadedMs)})` : ''}`
          );
        },
      }),
      ensureHistoryCoverage({
        db,
        colName: 'buys',
        timeField: 'boughtAt',
        targetStartMs,
        maxAdditionalDocs: Math.min(1200, budget),
      }),
      ensureHistoryCoverage({
        db,
        colName: 'transfers',
        timeField: 'transferredAt',
        targetStartMs,
        maxAdditionalDocs: Math.min(1200, budget),
      }),
      fetchEdits(),
    ])
      .then(([sellsRes, buysRes, transfersRes, editsRes]) => {
        if (cancelled) return;
        const fails = [sellsRes, buysRes, transfersRes, editsRes].filter((r) => r.status === 'rejected');
        if (fails.length === 4) {
          setError('No se pudo consultar el historial de este producto. Verifica tu conexión.');
        }
        if (editsRes.status === 'fulfilled') {
          setInventoryEdits(editsRes.value);
        }
        refreshSnapshots();
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
          setProgressText('');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selectedDocId, period]);

  const handleLoadOlderHistory = async () => {
    if (loadingMoreOld || loading) return;
    setLoadingMoreOld(true);
    setProgressText('Cargando historial más antiguo...');
    try {
      await Promise.allSettled([
        ensureHistoryCoverage({
          db,
          colName: 'sells',
          timeField: 'soldAt',
          forceLoadMore: true,
          maxAdditionalDocs: 1600,
          onProgress: ({ count, oldestLoadedMs }) => {
            setProgressText(
              `Cargando ventas antiguas... ${count.toLocaleString('es-VE')} en caché${oldestLoadedMs ? ` (desde ${formatShortDate(oldestLoadedMs)})` : ''}`
            );
          },
        }),
        ensureHistoryCoverage({
          db,
          colName: 'buys',
          timeField: 'boughtAt',
          forceLoadMore: true,
          maxAdditionalDocs: 600,
        }),
        ensureHistoryCoverage({
          db,
          colName: 'transfers',
          timeField: 'transferredAt',
          forceLoadMore: true,
          maxAdditionalDocs: 600,
        }),
      ]);
      refreshSnapshots();
    } finally {
      setLoadingMoreOld(false);
      setProgressText('');
    }
  };

  const sellsSnap = snapshots.sells;
  const buysSnap = snapshots.buys;
  const transfersSnap = snapshots.transfers;

  const periodCutoffMs = useMemo(() => {
    if (period === 'all') return 0;
    return Date.now() - (Number(period) || 90) * 24 * 60 * 60 * 1000;
  }, [period]);

  const timeline = useMemo(() => {
    if (!selectedDocId || !selectedProduct) return [];
    const allEvents = extractProductEvents({
      productDocId: selectedDocId,
      productNumericId: selectedProduct.id,
      sells: sellsSnap.docs,
      buys: buysSnap.docs,
      transfers: transfersSnap.docs,
      inventoryEdits,
      brandsMap,
    });
    if (!periodCutoffMs) return allEvents;
    return allEvents.filter((ev) => !ev.timestampMs || ev.timestampMs >= periodCutoffMs);
  }, [
    selectedDocId,
    selectedProduct,
    sellsSnap,
    buysSnap,
    transfersSnap,
    inventoryEdits,
    brandsMap,
    periodCutoffMs,
  ]);

  const filteredTimeline = useMemo(() => {
    if (eventFilter === 'all') return timeline;
    return timeline.filter((ev) => ev.kind === eventFilter);
  }, [timeline, eventFilter]);

  const stats = useMemo(() => {
    let unitsSold = 0;
    let revenueBs = 0;
    let unitsBought = 0;
    let editsCount = 0;
    for (const ev of timeline) {
      if (ev.kind === 'sale' && !ev.refunded) {
        unitsSold += Number(ev.unitsSold) || 0;
        revenueBs += Number(ev.revenueBs) || 0;
      } else if (ev.kind === 'buy' && !ev.refunded) {
        unitsBought += Number(ev.unitsBought) || 0;
      } else if (ev.kind === 'edit') {
        editsCount += 1;
      }
    }
    return { unitsSold, revenueBs, unitsBought, editsCount };
  }, [timeline]);

  const chartBuckets = useMemo(
    () =>
      buildSalesChartBuckets({
        events: timeline,
        period,
        oldestCoveredMs: sellsSnap.oldestLoadedMs,
        exhausted: sellsSnap.exhausted,
      }),
    [timeline, period, sellsSnap.oldestLoadedMs, sellsSnap.exhausted]
  );

  const hasUncoveredWeeks = useMemo(
    () => chartBuckets.some((b) => b.uncovered),
    [chartBuckets]
  );

  const peakBucket = useMemo(() => {
    const p = chartBuckets.find((b) => b.isPeak && b.units > 0);
    return p || null;
  }, [chartBuckets]);

  const stockPerInventory = useMemo(() => {
    if (!selectedDocId) return [];
    return (inventories || []).map((inv) => ({
      id: inv.id,
      name: inv.name || inv.id,
      qty: Number(inv?.products?.[selectedDocId]?.quantity) || 0,
    }));
  }, [inventories, selectedDocId]);

  const totalStock = stockPerInventory.reduce((acc, s) => acc + s.qty, 0);

  const priceAmounts = useMemo(() => {
    if (!selectedProduct) return null;
    return calculateAmounts(selectedProduct.price, settings?.dolarBCV, settings?.dolarParalelo);
  }, [selectedProduct, settings?.dolarBCV, settings?.dolarParalelo]);

  const createdAtMs = selectedProduct ? toMillisSafe(selectedProduct.createdAt) : 0;

  const getUserName = (uid) => {
    if (!uid) return 'Sistema';
    if (typeof resolveUserDisplay === 'function') return resolveUserDisplay(uid);
    const u = usersMap?.[uid];
    return u?.username || u?.name || u?.email || uid;
  };

  const handleSelectProduct = (prod) => {
    const docId = prod.docId || String(prod.id);
    setSelectedDocId(docId);
    setQueryText(`${prod.name || 'Producto'} (#${prod.id ?? docId})`);
    setDropdownOpen(false);
    setEventFilter('all');
  };

  const maxBucketUnits = chartBuckets.reduce((m, b) => Math.max(m, b.units), 0);

  return (
    <div className="pt-wrapper">
      <div className="pt-toolbar">
        <div className="pt-search-box" ref={searchBoxRef}>
          <label className="pt-label" htmlFor="pt-product-search">Buscar producto a rastrear</label>
          <div className="pt-search-input-wrap">
            <input
              id="pt-product-search"
              type="search"
              placeholder="Escribe nombre o ID del producto..."
              value={queryText}
              onFocus={() => setDropdownOpen(true)}
              onChange={(e) => {
                setQueryText(e.target.value);
                setDropdownOpen(true);
              }}
              autoComplete="off"
            />
            {queryText && (
              <button
                type="button"
                className="pt-clear-btn"
                aria-label="Limpiar búsqueda"
                onClick={() => {
                  setQueryText('');
                  setSelectedDocId(null);
                  setDropdownOpen(false);
                }}
              >
                ×
              </button>
            )}
          </div>

          {dropdownOpen && (
            <div className="pt-dropdown" role="listbox" aria-label="Productos encontrados">
              {searchMatches.length === 0 ? (
                <div className="pt-dropdown-empty">No se encontraron productos.</div>
              ) : (
                searchMatches.map((p) => {
                  const docId = p.docId || String(p.id);
                  const total = getProductTotalStock(docId);
                  return (
                    <button
                      key={docId}
                      type="button"
                      className={`pt-dropdown-item${docId === selectedDocId ? ' selected' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleSelectProduct(p);
                      }}
                    >
                      <div className="pt-dd-thumb">
                        {(p.thumbnailWebp || p.thumbnail || p.image) ? (
                          <img src={p.thumbnailWebp || p.thumbnail || p.image} alt="" loading="lazy" />
                        ) : (
                          <span>?</span>
                        )}
                      </div>
                      <div className="pt-dd-info">
                        <strong>{p.name || 'Sin nombre'}</strong>
                        <span>ID: {p.id ?? docId} · Stock total: {total}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        <div className="pt-period-group" role="group" aria-label="Periodo de análisis">
          <span className="pt-label">Periodo</span>
          <div className="pt-period-pills">
            {[
              { id: '30', label: '30 días' },
              { id: '90', label: '90 días' },
              { id: 'all', label: 'Todo' },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`pt-pill${period === opt.id ? ' active' : ''}`}
                onClick={() => setPeriod(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {!selectedProduct && (
        <div className="pt-empty-hero">
          <h3>Rastreador de Producto</h3>
          <p>
            Selecciona un producto arriba para ver su historial completo: ventas, compras,
            transferencias, cambios de precio/stock y gráfica de picos de popularidad.
          </p>
        </div>
      )}

      {selectedProduct && (
        <>
          <div className="pt-product-banner">
            <div className="pt-banner-thumb">
              {(selectedProduct.thumbnailWebp || selectedProduct.thumbnail || selectedProduct.image) ? (
                <img
                  src={selectedProduct.thumbnailWebp || selectedProduct.thumbnail || selectedProduct.image}
                  alt={selectedProduct.name || ''}
                />
              ) : (
                <span>?</span>
              )}
            </div>
            <div className="pt-banner-meta">
              <h2>{selectedProduct.name}</h2>
              <div className="pt-banner-sub">
                <span>ID #{selectedProduct.id ?? selectedDocId}</span>
                {selectedProduct.brandId && brandsMap[selectedProduct.brandId] && (
                  <span>· {brandsMap[selectedProduct.brandId]}</span>
                )}
                {createdAtMs > 0 && <span>· Registrado el {formatShortDate(createdAtMs)}</span>}
                {selectedProduct.needsRestock && (
                  <span className="pt-badge-restock">Por traer</span>
                )}
              </div>
            </div>
          </div>

          <div className="pt-coverage-bar">
            <span>
              {progressText || (
                sellsSnap.count > 0
                  ? `Historial en caché: ${sellsSnap.count.toLocaleString('es-VE')} ventas ${sellsSnap.exhausted ? '(historial completo)' : `desde ${formatShortDate(sellsSnap.oldestLoadedMs)}`}. Cambiar de producto no consume lecturas extra.`
                  : 'Sin ventas en caché aún.'
              )}
            </span>
            {!sellsSnap.exhausted && (
              <button
                type="button"
                className="pt-load-older-btn"
                disabled={loading || loadingMoreOld}
                onClick={handleLoadOlderHistory}
              >
                {loadingMoreOld ? 'Cargando...' : 'Cargar más antiguo'}
              </button>
            )}
          </div>

          <div className="pt-kpi-grid">
            <div className="pt-kpi-card">
              <span className="pt-kpi-label">Stock actual</span>
              <strong className="pt-kpi-value">{totalStock} uds</strong>
              <span className="pt-kpi-sub">
                {stockPerInventory.map((s) => `${s.name}: ${s.qty}`).join(' · ') || 'Sin inventarios'}
              </span>
            </div>

            <div className="pt-kpi-card">
              <span className="pt-kpi-label">Precio vigente</span>
              <strong className="pt-kpi-value">
                {priceAmounts ? formatBs(priceAmounts.bs) : '—'}
              </strong>
              <span className="pt-kpi-sub">
                {priceAmounts ? `${formatUSD(priceAmounts.usdAdjusted)} BCV` : '—'}
                {selectedProduct.cost != null ? ` · Costo: $${Number(selectedProduct.cost).toFixed(2)}` : ''}
              </span>
            </div>

            <div className="pt-kpi-card">
              <span className="pt-kpi-label">Vendidos ({period === 'all' ? 'cargado' : `${period}d`})</span>
              <strong className="pt-kpi-value">{stats.unitsSold} uds</strong>
              <span className="pt-kpi-sub">{formatBs(stats.revenueBs)} en ventas</span>
            </div>

            <div className="pt-kpi-card">
              <span className="pt-kpi-label">Compras / Ajustes</span>
              <strong className="pt-kpi-value">+{stats.unitsBought} uds</strong>
              <span className="pt-kpi-sub">
                {stats.editsCount} cambio{stats.editsCount === 1 ? '' : 's'} de inventario
              </span>
            </div>
          </div>

          {/* Pure SVG Sales Popularity Chart */}
          <div className="pt-chart-card">
            <div className="pt-chart-header">
              <div>
                <h3>Tendencia de ventas</h3>
                <p className="pt-chart-sub">
                  {period === 'all' ? 'Unidades vendidas por mes' : `Unidades vendidas por semana (últimos ${period} días)`}
                  {hasUncoveredWeeks && ' · Las semanas punteadas aún no están cargadas'}
                </p>
              </div>
              {peakBucket ? (
                <span className="pt-peak-badge">
                  Pico: {peakBucket.units} uds ({peakBucket.label})
                </span>
              ) : (
                <span className="pt-chart-sub">Sin ventas en el rango cargado</span>
              )}
            </div>

            {chartBuckets.length > 0 && maxBucketUnits > 0 ? (
              <div className="pt-chart-svg-wrap">
                <svg
                  className="pt-chart-svg"
                  viewBox={`0 0 ${Math.max(360, chartBuckets.length * 54)} 155`}
                  role="img"
                  aria-label="Gráfica de unidades vendidas por periodo"
                >
                  {chartBuckets.map((b, idx) => {
                    const colWidth = Math.max(360, chartBuckets.length * 54) / chartBuckets.length;
                    const barW = Math.min(34, colWidth * 0.6);
                    const barH = b.uncovered
                      ? 14
                      : (maxBucketUnits > 0 ? Math.max(b.units > 0 ? 6 : 2, (b.units / maxBucketUnits) * 96) : 2);
                    const x = idx * colWidth + (colWidth - barW) / 2;
                    const y = 118 - barH;
                    return (
                      <g key={b.key}>
                        <rect
                          x={x}
                          y={y}
                          width={barW}
                          height={barH}
                          rx={5}
                          className={
                            b.uncovered
                              ? 'pt-bar uncovered'
                              : b.isPeak
                                ? 'pt-bar peak'
                                : b.units > 0
                                  ? 'pt-bar'
                                  : 'pt-bar zero'
                          }
                        />
                        {b.uncovered ? (
                          <text
                            x={x + barW / 2}
                            y={y - 5}
                            textAnchor="middle"
                            className="pt-bar-uncovered-label"
                          >
                            ?
                          </text>
                        ) : (
                          b.units > 0 && (
                            <text
                              x={x + barW / 2}
                              y={y - 6}
                              textAnchor="middle"
                              className={`pt-bar-val${b.isPeak ? ' peak' : ''}`}
                            >
                              {b.units}
                            </text>
                          )
                        )}
                        <text
                          x={x + barW / 2}
                          y={138}
                          textAnchor="middle"
                          className="pt-bar-label"
                        >
                          {b.label}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            ) : (
              <div className="pt-chart-empty">
                {loading
                  ? (progressText || 'Consultando ventas...')
                  : 'No se registran ventas activas de este producto en el rango cargado.'}
              </div>
            )}
          </div>

          {/* Timeline section */}
          <div className="pt-timeline-section">
            <div className="pt-timeline-header">
              <h3>Línea de tiempo ({filteredTimeline.length})</h3>
              <div className="pt-filter-pills" role="group" aria-label="Filtrar eventos">
                {[
                  { id: 'all', label: 'Todo' },
                  { id: 'sale', label: 'Ventas' },
                  { id: 'buy', label: 'Compras' },
                  { id: 'transfer', label: 'Transferencias' },
                  { id: 'edit', label: 'Cambios / Stock' },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`pt-pill${eventFilter === f.id ? ' active' : ''}`}
                    onClick={() => setEventFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {loading && <div className="pt-loading">{progressText || 'Consultando movimientos del producto...'}</div>}
            {error && <div className="pt-error" role="alert">{error}</div>}

            {!loading && !error && filteredTimeline.length === 0 && (
              <div className="pt-empty-list">
                No hay movimientos registrados con este filtro en el periodo elegido.
              </div>
            )}

            {!loading && filteredTimeline.length > 0 && (
              <ul className="pt-timeline-list">
                {filteredTimeline.map((ev) => (
                  <li key={ev.id} className={`pt-event-card kind-${ev.kind}${ev.refunded ? ' refunded' : ''}`}>
                    <div className="pt-event-top">
                      <div className="pt-event-title-row">
                        <span className={`pt-kind-dot kind-${ev.kind}`} aria-hidden="true" />
                        <strong>{ev.title}</strong>
                        {ev.refunded && <span className="pt-refund-tag">Anulada</span>}
                        {ev.kind === 'sale' && (
                          <span className="pt-qty-tag neg">{ev.qtyDelta} uds</span>
                        )}
                        {ev.kind === 'buy' && (
                          <span className="pt-qty-tag pos">+{ev.qtyDelta} uds</span>
                        )}
                        {ev.kind === 'transfer' && (
                          <span className="pt-qty-tag neutral">{ev.qtyDelta} uds</span>
                        )}
                      </div>
                      <span className="pt-event-date">{formatDateTime(ev.timestampMs)}</span>
                    </div>

                    <div className="pt-event-meta">
                      <span>Por: <strong>{getUserName(ev.userId)}</strong></span>
                      {ev.inventoryName && <span>· {ev.inventoryName}</span>}
                      {ev.kind === 'sale' && (
                        <>
                          <span>· {formatBs(ev.revenueBs)}</span>
                          {ev.paymentMethod && (
                            <span>· {ALL_PAYMENT_LABELS[ev.paymentMethod] || ev.paymentMethod}</span>
                          )}
                          {ev.customerName && <span>· Cliente: {ev.customerName}</span>}
                        </>
                      )}
                      {ev.kind === 'buy' && (
                        <span>· Costo unit.: ${Number(ev.unitCostUsd || 0).toFixed(2)}</span>
                      )}
                    </div>

                    {ev.reason && (
                      <div className="pt-event-reason">Motivo: {ev.reason}</div>
                    )}

                    {Array.isArray(ev.diffs) && ev.diffs.length > 0 && (
                      <div className="pt-diffs-list">
                        {ev.diffs.map((d, i) => (
                          <span key={i} className="pt-diff-chip">{d}</span>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export default ProductTracker;
