import React, { useState, useEffect } from 'react';
import { NavLink, useHistory, useLocation } from 'react-router-dom';
import './Navbar.css';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../../firebase.js';
import { useData } from '../../context/DataProvider.jsx';
import { formatBs, formatUSD } from '../../utils/currency.js';
import { ALL_PAYMENT_LABELS } from '../../utils/payments.js';
import { normalizeProductName } from '../../utils/productVariants.js';
import { useAppUpdate } from '../../hooks/useAppUpdate.js';

function Navbar({ title, rightContent, onLogout, user }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [queueModalOpen, setQueueModalOpen] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const [accessLevel, setAccessLevel] = useState(null);
  const history = useHistory();
  const location = useLocation();
  const {
    isOnline,
    pendingSales,
    isSyncingQueue,
    lastSyncNotice,
    dismissSyncNotice,
    syncPendingSales,
    retryPendingSale,
    discardPendingSale,
    openDebtsCount,
  } = useData();
  const {
    hasUpdate,
    isUpdateVisible,
    isApplying: isApplyingUpdate,
    applyUpdate,
    snoozeUpdate,
  } = useAppUpdate({ isOnline });

  useEffect(() => {
    let mounted = true;
    async function fetchAccess() {
      if (!user?.uid) {
        if (mounted) setAccessLevel(1);
        return;
      }
      try {
        const ud = await getDoc(doc(db, 'users', user.uid));
        if (mounted && ud.exists()) {
          const data = ud.data();
          setAccessLevel(typeof data.accessLevel === 'number' ? data.accessLevel : 1);
        } else if (mounted) {
          setAccessLevel(1);
        }
      } catch (e) {
        if (mounted) setAccessLevel(1);
      }
    }
    fetchAccess();
    return () => { mounted = false; };
  }, [user?.uid]);

  // Redirect if user with low accessLevel tries to visit disallowed route
  useEffect(() => {
    if (accessLevel === null) return;

    const allowed = ['/cashier', '/debts', '/settings', '/'];
    if (accessLevel <= 1) {
      const path = location.pathname;
      if (!allowed.includes(path)) {
        history.replace('/cashier');
      }
    }
  }, [accessLevel, location.pathname, history]);

  const toggleMenu = () => setMenuOpen((v) => !v);
  const closeMenu = () => setMenuOpen(false);

  const pendingCount = pendingSales.length;
  const failedCount = pendingSales.filter((s) => s?.status === 'failed').length;
  const statusVariant = !isOnline
    ? 'offline'
    : failedCount > 0
      ? 'error'
      : pendingCount > 0
        ? 'pending'
        : 'online';

  const statusText = !isOnline
    ? (pendingCount > 0 ? `Sin conexión · ${pendingCount}` : 'Sin conexión')
    : isSyncingQueue
      ? `Subiendo (${pendingCount})…`
      : failedCount > 0
        ? `${failedCount} con error`
        : pendingCount > 0
          ? `${pendingCount} pend.`
          : 'En línea';

  const handleManualSync = async () => {
    setSyncMessage('');
    const res = await syncPendingSales({ includeFailed: true, silent: true });
    if (res.syncedCount > 0 && res.remainingCount === 0) {
      setSyncMessage(`Se sincronizaron ${res.syncedCount} venta(s) correctamente.`);
    } else if (res.syncedCount > 0) {
      setSyncMessage(`Sincronizadas ${res.syncedCount}. Quedan ${res.remainingCount} pendiente(s).`);
    } else if (res.lastError) {
      setSyncMessage(res.lastError);
    }
  };

  const handleRetrySingle = async (saleId) => {
    setSyncMessage('');
    const res = await retryPendingSale(saleId);
    if (res.syncedCount > 0) {
      setSyncMessage('Venta sincronizada correctamente en la base de datos.');
    } else if (res.lastError) {
      setSyncMessage(res.lastError);
    }
  };

  const navItems = [
    { to: '/cashier', label: 'Ventas', show: true },
    { to: '/debts', label: 'Deudas', badge: openDebtsCount, show: true },
    { to: '/buys', label: 'Compras', show: accessLevel >= 3 },
    { to: '/inventory', label: 'Inventario', show: accessLevel > 1 },
    { to: '/transfers', label: 'Transferencias', show: accessLevel > 1 },
    { to: '/history', label: 'Historial', show: accessLevel >= 3 },
    { to: '/settings', label: 'Config', show: true },
  ].filter((item) => item.show);

  return (
    <>
      <nav className="app-navbar container-fluid" aria-label="Navegación principal">
        <div className="app-navbar-inner">
          <div className="navbar-brand-group">
            <strong className="navbar-title">{title}</strong>
            <button
              type="button"
              className={`net-status-pill is-${statusVariant}`}
              onClick={() => { setSyncMessage(''); setQueueModalOpen(true); }}
              title="Estado de conexión y ventas pendientes por sincronizar"
            >
              <span className="net-status-dot" aria-hidden="true" />
              <span>{statusText}</span>
            </button>
            {hasUpdate && !isUpdateVisible && (
              <button
                type="button"
                className="app-update-chip"
                onClick={applyUpdate}
                disabled={isApplyingUpdate}
                title="Hay una nueva versión lista. Toca para actualizar."
              >
                <svg className="app-update-chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <polyline points="21 3 21 9 15 9" />
                </svg>
                <span>Actualizar</span>
              </button>
            )}
          </div>

          <ul className="desktop-nav">
            {navItems.map((item) => (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  className="app-nav-link"
                  activeClassName="is-active"
                >
                  <span>{item.label}</span>
                  {item.badge > 0 && (
                    <span className="nav-badge" aria-label={`${item.badge} deudas abiertas`}>
                      {item.badge > 99 ? '99+' : item.badge}
                    </span>
                  )}
                </NavLink>
              </li>
            ))}
            <li>
              <button type="button" className="app-nav-logout" onClick={onLogout}>
                Salir
              </button>
            </li>
          </ul>

          <button
            type="button"
            className={`hamburger${menuOpen ? ' is-open' : ''}`}
            onClick={toggleMenu}
            aria-label="Abrir menú"
            aria-expanded={menuOpen}
          >
            <span className="line" />
            <span className="line" />
            <span className="line" />
          </button>
        </div>

        {menuOpen && (
          <div className="mobile-nav">
            <ul>
              {navItems.map((item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    className="app-nav-link"
                    activeClassName="is-active"
                    onClick={closeMenu}
                  >
                    <span>{item.label}</span>
                    {item.badge > 0 && (
                      <span className="nav-badge">{item.badge > 99 ? '99+' : item.badge}</span>
                    )}
                  </NavLink>
                </li>
              ))}
              <li>
                <button type="button" className="app-nav-logout" onClick={() => { closeMenu(); onLogout(); }}>
                  Cerrar sesión
                </button>
              </li>
            </ul>
          </div>
        )}
      </nav>

      {isUpdateVisible && (
        <div className="app-update-banner" role="alert" aria-live="polite">
          <div className="app-update-banner-inner">
            <div className="app-update-banner-main">
              <div className="app-update-banner-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <polyline points="21 3 21 9 15 9" />
                </svg>
              </div>
              <div className="app-update-banner-text">
                <div className="app-update-banner-title-row">
                  <strong>Nueva versión disponible</strong>
                </div>
                <p>Actualiza para aplicar las mejoras recientes. Tus pestañas y ventas pendientes se conservan.</p>
              </div>
            </div>
            <div className="app-update-banner-actions">
              <button
                type="button"
                className="app-update-btn-later"
                onClick={snoozeUpdate}
                disabled={isApplyingUpdate}
              >
                Más tarde
              </button>
              <button
                type="button"
                className="app-update-btn-primary"
                onClick={applyUpdate}
                disabled={isApplyingUpdate}
              >
                <svg className={`app-update-btn-svg${isApplyingUpdate ? ' is-spinning' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <polyline points="21 3 21 9 15 9" />
                </svg>
                <span>{isApplyingUpdate ? 'Actualizando…' : 'Actualizar ahora'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {lastSyncNotice && (
        <div
          className={`app-toast app-toast-fixed ${lastSyncNotice.type || 'info'}`}
          data-icon={lastSyncNotice.type === 'success' ? '✓' : lastSyncNotice.type === 'error' ? '!' : 'ℹ'}
          role="status"
          aria-live="polite"
          onClick={() => {
            if (lastSyncNotice.type === 'error') {
              setSyncMessage('');
              setQueueModalOpen(true);
            }
            dismissSyncNotice();
          }}
          style={{ cursor: 'pointer' }}
        >
          {lastSyncNotice.message}
        </div>
      )}

      {queueModalOpen && (
        <div className="queue-modal-backdrop" role="dialog" aria-modal="true" aria-label="Ventas pendientes de sincronización" onMouseDown={(e) => { if (e.target === e.currentTarget) setQueueModalOpen(false); }}>
          <div className="queue-modal-card">
            <header className="queue-modal-header">
              <div>
                <h3>Sincronización y Ventas Pendientes</h3>
                <p>
                  Estado actual:{' '}
                  <strong className={`queue-state-text is-${statusVariant}`}>
                    {isOnline ? 'Con conexión' : 'Sin conexión a internet'}
                  </strong>
                </p>
              </div>
              <button type="button" className="queue-modal-close" onClick={() => setQueueModalOpen(false)} aria-label="Cerrar">×</button>
            </header>

            <div className="queue-modal-body">
              {syncMessage && <div className="queue-sync-feedback">{syncMessage}</div>}

              {pendingSales.length === 0 ? (
                <div className="queue-empty">
                  Todas las ventas están sincronizadas en la base de datos.
                </div>
              ) : (
                <div className="queue-list">
                  {pendingSales.map((sale) => (
                    <div key={sale.saleId} className="queue-item">
                      <div className="queue-item-top">
                        <div>
                          <strong>{sale.inventoryName || sale.inventoryId}</strong>
                          <span className="queue-item-time">
                            {new Date(sale.createdAt || sale.queuedAt || Date.now()).toLocaleString('es-VE', {
                              day: '2-digit',
                              month: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                        </div>
                        <span className={`queue-badge is-${sale.status || 'pending'}`}>
                          {sale.status === 'syncing' ? 'Subiendo…' : sale.status === 'failed' ? 'Error' : 'Pendiente'}
                        </span>
                      </div>

                      <div className="queue-item-meta">
                        <span>{formatBs(sale.totals?.bs)} ({formatUSD(sale.totals?.usdAdjusted)})</span>
                        <span>· {ALL_PAYMENT_LABELS[sale.paymentMethod] || sale.paymentMethod || 'Sin método'}</span>
                        {sale.paymentRef && <span>· Ref: {sale.paymentRef}</span>}
                      </div>

                      <div className="queue-item-items">
                        {(sale.items || []).map((it) => `${it.quantity}× ${normalizeProductName(it.name)}`).join(', ')}
                      </div>

                      {sale.lastError && (
                        <div className="queue-item-error">
                          Último intento ({sale.attempts || 1}): {sale.lastError}
                        </div>
                      )}

                      <div className="queue-item-actions">
                        <button
                          type="button"
                          className="queue-retry-btn"
                          disabled={!isOnline || isSyncingQueue}
                          onClick={() => handleRetrySingle(sale.saleId)}
                        >
                          Reintentar
                        </button>
                        <button
                          type="button"
                          className="queue-discard-btn"
                          disabled={isSyncingQueue}
                          onClick={() => {
                            if (window.confirm('¿Descartar esta venta pendiente? Solo hazlo si ya confirmaste que no debe descontarse del inventario.')) {
                              discardPendingSale(sale.saleId);
                            }
                          }}
                        >
                          Descartar
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <footer className="queue-modal-footer">
              <button type="button" className="queue-btn secondary" onClick={() => setQueueModalOpen(false)}>
                Cerrar
              </button>
              {pendingSales.length > 0 && (
                <button
                  type="button"
                  className="queue-btn primary"
                  disabled={!isOnline || isSyncingQueue}
                  onClick={handleManualSync}
                >
                  {isSyncingQueue ? 'Sincronizando…' : 'Sincronizar ahora'}
                </button>
              )}
            </footer>
          </div>
        </div>
      )}
    </>
  );
}

export default Navbar;
