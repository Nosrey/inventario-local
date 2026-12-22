import React, { useState, useEffect, useRef } from 'react';
import ReactDOM from 'react-dom';
import { HashRouter } from 'react-router-dom';
import App from './components/App/App.js';
import Auth from './components/Auth/Auth.js';
import './components/Auth/Auth.css';
import { getAuth, onAuthStateChanged, signOut } from 'firebase/auth';
import { doc, getDoc, setDoc, getDocFromServer } from 'firebase/firestore';
import { app, db } from './firebase.js';
import { DataProvider } from './context/DataProvider.jsx';

const auth = getAuth(app);
const ACTIVE_INV_KEY = 'activeInventoryId';
const SESSION_CACHE_KEY = 'iris:verifiedSession:v1';
const REVERIFY_INTERVAL_MS = 10 * 60 * 1000; // Re-verificar silenciosamente tras 10 min en segundo plano

const readCachedSession = () => {
  try {
    const raw = localStorage.getItem(SESSION_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.uid && parsed.activate === true) return parsed;
    return null;
  } catch {
    return null;
  }
};

const writeCachedSession = (data) => {
  try {
    if (!data) {
      localStorage.removeItem(SESSION_CACHE_KEY);
    } else {
      localStorage.setItem(SESSION_CACHE_KEY, JSON.stringify(data));
    }
  } catch {
    /* ignore storage errors */
  }
};

function Root() {
  const [user, setUser] = useState(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [authError, setAuthError] = useState('');
  const [activeInventoryId, setActiveInventoryId] = useState(() => {
    try {
      return localStorage.getItem(ACTIVE_INV_KEY) || null;
    } catch {
      return null;
    }
  });

  const lastServerVerifyRef = useRef(0);
  const currentUidRef = useRef(null);

  useEffect(() => {
    let mounted = true;

    const verifyUserWithServer = async (currentUser, { allowOptimisticBoot = false } = {}) => {
      const userDocRef = doc(db, 'users', currentUser.uid);
      let userDocSnapshot = null;

      try {
        userDocSnapshot = await getDocFromServer(userDocRef);
      } catch {
        try {
          userDocSnapshot = await getDoc(userDocRef);
        } catch {
          // Sin red al arrancar: si ya estaba optimista en caché local, permitir trabajar offline
          if (allowOptimisticBoot) return;
          userDocSnapshot = null;
        }
      }

      if (!mounted || currentUidRef.current !== currentUser.uid) return;
      lastServerVerifyRef.current = Date.now();

      if (userDocSnapshot?.exists()) {
        const data = userDocSnapshot.data();
        if (data.activate === true) {
          setUser(currentUser);
          if (data.activeInventory) {
            setActiveInventoryId(data.activeInventory);
            try { localStorage.setItem(ACTIVE_INV_KEY, data.activeInventory); } catch {}
          }
          writeCachedSession({
            uid: currentUser.uid,
            activate: true,
            accessLevel: Number(data.accessLevel) || 1,
            activeInventory: data.activeInventory || null,
            verifiedAt: Date.now(),
          });
        } else {
          // Cuenta desactivada o revocada: expulsar inmediatamente
          writeCachedSession(null);
          setAuthError('Tu cuenta aún no ha sido activada por un administrador.');
          await signOut(auth);
          if (!mounted) return;
          setUser(null);
          setActiveInventoryId(null);
        }
      } else if (userDocSnapshot) {
        // Primer registro: crear perfil inactivo nivel 1
        writeCachedSession(null);
        await setDoc(userDocRef, {
          activate: false,
          createdAt: new Date(),
          email: currentUser.email,
          uid: currentUser.uid,
          accessLevel: 1,
        });
        if (!mounted) return;
        setAuthError('REGISTRATION_SUCCESS');
        await signOut(auth);
        if (!mounted) return;
        setUser(null);
        setActiveInventoryId(null);
      }
      if (mounted) setLoadingAuth(false);
    };

    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      if (!mounted) return;

      if (currentUser) {
        currentUidRef.current = currentUser.uid;
        const cached = readCachedSession();
        const canBootOptimistically = cached && cached.uid === currentUser.uid && cached.activate === true;

        if (canBootOptimistically) {
          // Arranque instantáneo (sin pantalla molesta "Verificando sesión...")
          setUser(currentUser);
          if (cached.activeInventory) {
            setActiveInventoryId(cached.activeInventory);
          }
          setLoadingAuth(false);
          // Re-verificar silenciosamente contra el servidor en segundo plano
          verifyUserWithServer(currentUser, { allowOptimisticBoot: true });
        } else {
          setLoadingAuth(true);
          await verifyUserWithServer(currentUser, { allowOptimisticBoot: false });
        }
      } else {
        currentUidRef.current = null;
        writeCachedSession(null);
        setUser(null);
        setActiveInventoryId(null);
        setLoadingAuth(false);
      }
    });

    // Al volver de minimizar tras un rato, re-verificar en silencio SIN mostrar pantalla de carga
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const currentUser = auth.currentUser;
      if (!currentUser) return;
      if (Date.now() - lastServerVerifyRef.current > REVERIFY_INTERVAL_MS) {
        verifyUserWithServer(currentUser, { allowOptimisticBoot: true });
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      mounted = false;
      unsubscribe();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  const handleLogout = () => {
    writeCachedSession(null);
    signOut(auth);
  };

  if (loadingAuth) {
    return (
      <div className="boot-screen">
        <div className="boot-card" role="status" aria-live="polite" aria-busy="true">
          <div className="auth-logo-wrap boot-logo-wrap">
            <img
              src={`${process.env.PUBLIC_URL || ''}/brand-icon.png`}
              alt="Iris Bellezas"
              className="auth-logo-img"
            />
          </div>
          <div className="auth-brand-titles">
            <h1>Iris Bellezas</h1>
            <p>Inventario y Punto de Venta</p>
          </div>
          <div className="boot-progress-track" aria-hidden="true">
            <div className="boot-progress-bar" />
          </div>
          <p className="boot-status-text">Verificando sesión…</p>
        </div>
      </div>
    );
  }

  return (
    <HashRouter>
      {user ? (
        <DataProvider user={user}>
          <App
            user={user}
            onLogout={handleLogout}
            initialActiveInventoryId={activeInventoryId}
          />
        </DataProvider>
      ) : (
        <Auth onAuthSuccess={() => {}} initialFeedback={authError} />
      )}
    </HashRouter>
  );
}

ReactDOM.render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
  document.getElementById('root')
);
