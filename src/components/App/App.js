import React, { Component, Suspense, lazy, useEffect } from 'react';
import { Switch, Route, Redirect } from 'react-router-dom';
import Navbar from '../Navbar/Navbar';
import Cashier from '../Cashier/Cashier';
import { applyHardAppUpdate, isChunkLoadError } from '../../utils/appUpdate';

const CHUNK_RELOAD_GUARD_KEY = 'app:chunkReloadAt';

class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, isChunkError: false };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, isChunkError: isChunkLoadError(error) };
  }

  componentDidCatch(error) {
    if (isChunkLoadError(error) && typeof navigator !== 'undefined' && navigator.onLine !== false) {
      try {
        const lastReload = Number(sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) || 0);
        if (Date.now() - lastReload > 15000) {
          sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, String(Date.now()));
          applyHardAppUpdate(Date.now());
        }
      } catch {
        applyHardAppUpdate(Date.now());
      }
    }
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div style={{ padding: '2.5rem 1rem', textAlign: 'center', maxWidth: 440, margin: '0 auto' }}>
        <article style={{ padding: '1.25rem', borderRadius: 14 }}>
          <h3 style={{ marginTop: 0 }}>
            {this.state.isChunkError ? 'Hay una nueva versión lista' : 'No se pudo cargar esta sección'}
          </h3>
          <p style={{ fontSize: '0.9rem', opacity: 0.85 }}>
            {this.state.isChunkError
              ? 'El sistema se actualizó recientemente. Toca el botón para cargar la versión nueva (tus ventas pendientes se conservan).'
              : 'Ocurrió un problema al abrir esta pantalla. Intenta recargar.'}
          </p>
          <button
            type="button"
            onClick={() => applyHardAppUpdate(Date.now())}
            style={{ width: '100%', marginTop: '0.5rem' }}
          >
            Actualizar ahora
          </button>
        </article>
      </div>
    );
  }
}

// Keep Cashier eager for instant POS startup; split secondary routes into smaller chunks
const loadInventory = () => import('../Inventory/Inventory');
const loadDebts = () => import('../Debts/Debts.js');
const loadBuys = () => import('../Buys/Buys');
const loadTransfers = () => import('../Transfers/Transfers');
const loadHistory = () => import('../History/History.js');
const loadSettings = () => import('../Settings/Settings');

const Inventory = lazy(loadInventory);
const Debts = lazy(loadDebts);
const Buys = lazy(loadBuys);
const Transfers = lazy(loadTransfers);
const History = lazy(loadHistory);
const Settings = lazy(loadSettings);

function RouteFallback() {
  return (
    <div style={{ padding: '2.5rem 1rem', textAlign: 'center', color: 'var(--c-text-dim, #64748b)' }}>
      <article aria-busy="true" style={{ maxWidth: 340, margin: '0 auto' }}>
        Cargando vista…
      </article>
    </div>
  );
}

function App({ user, onLogout, initialActiveInventoryId }) {
  // Warm up secondary route chunks during idle time while online so navigating
  // between sections keeps working smoothly even if internet drops later.
  useEffect(() => {
    if (typeof window === 'undefined' || navigator.onLine === false) return undefined;
    let cancelled = false;
    const warmChunks = () => {
      if (cancelled || navigator.onLine === false) return;
      [loadDebts, loadInventory, loadTransfers, loadSettings, loadBuys, loadHistory].forEach((loader) => {
        try { loader().catch(() => {}); } catch { /* ignore */ }
      });
    };
    const timer = setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(warmChunks, { timeout: 4000 });
      } else {
        warmChunks();
      }
    }, 2500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  return (
    <>
      <Navbar 
        title="Inventario de Productos" 
        rightContent={user?.email}
        user={user}
        onLogout={onLogout} 
      />
      <main
        style={{          
          width: '100%',
          margin: '0 auto',
          padding: '0rem 0.5rem',
          marginTop: '4rem'
        }}
      >
        <section className="card" style={{ padding: '0rem' }}>
          <RouteErrorBoundary>
            <Suspense fallback={<RouteFallback />}>
              <Switch>
                <Route exact path="/">
                  <Redirect to="/cashier" />
                </Route>
                <Route path="/inventory">
                  <Inventory user={user} />
                </Route>
                <Route path="/cashier">
                  <Cashier
                    user={user}
                  />
                </Route>
                <Route path="/debts">
                  <Debts user={user} />
                </Route>
                <Route path="/buys">
                  <Buys
                    user={user}
                    initialActiveInventoryId={initialActiveInventoryId}
                  />
                </Route>
                <Route path="/transfers">
                  <Transfers user={user} />
                </Route>
                <Route path="/history">
                  <History />
                </Route>
                <Route path="/settings">
                  <Settings user={user} />
                </Route>
              </Switch>
            </Suspense>
          </RouteErrorBoundary>
        </section>
      </main>
    </>
  );
}

export default App;