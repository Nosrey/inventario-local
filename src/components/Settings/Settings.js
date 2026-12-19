import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '../../firebase';
import { useData } from '../../context/DataProvider.jsx';
import { calculateAmounts, formatBs, formatUSD, safeNumber } from '../../utils/currency';
import ExcelImporter from './ExcelImporter.js';
import './Settings.css';

const ACCESS_ROLE_LABELS = {
  1: 'Cajero',
  2: 'Operador / Inventario',
  3: 'Encargado',
  4: 'Administrador',
};

function formatDateTime(d) {
  if (!d) return '';
  try {
    const dt = d instanceof Date ? d : (d.toDate ? d.toDate() : new Date(d));
    if (isNaN(dt.getTime())) return '';
    return dt.toLocaleString('es-VE', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return '';
  }
}

function parseRateInput(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().replace(',', '.');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
}

function Settings({ user }) {
  const { isOnline } = useData();

  useEffect(() => {
    document.body.classList.add('app-theme-active');
    document.documentElement.classList.add('app-theme-active');
    return () => {
      document.body.classList.remove('app-theme-active');
      document.documentElement.classList.remove('app-theme-active');
    };
  }, []);

  // --- Estados del formulario ---
  const [username, setUsername] = useState('');
  const [appSettings, setAppSettings] = useState({
    dolarBCV: '',
    dolarParalelo: '',
    dolarMercadoNegro: '',
  });

  const [cashierSettings, setCashierSettings] = useState({
    useSmartProductSearch: false,
    photoPrompt: true,
    noAutoCloseAfterAdd: false,
  });

  // --- Fechas de última edición ---
  const [lastEdited, setLastEdited] = useState({
    username: null,
    dolarBCV: null,
    dolarParalelo: null,
    dolarMercadoNegro: null,
  });

  const [savedUsername, setSavedUsername] = useState('');
  const [savedAppSettings, setSavedAppSettings] = useState({
    dolarBCV: '',
    dolarParalelo: '',
    dolarMercadoNegro: '',
  });

  // --- Estados UI ---
  const [loading, setLoading] = useState(true);
  const [isSavingUser, setIsSavingUser] = useState(false);
  const [isSavingRates, setIsSavingRates] = useState(false);
  const [savingPrefKey, setSavingPrefKey] = useState(null);
  const [error, setError] = useState(null);
  const [notification, setNotification] = useState({ message: '', type: '' });
  const noticeTimerRef = useRef(null);

  const [accessLevel, setAccessLevel] = useState(1);

  const showNotification = useCallback((message, type = 'info', duration = 3500) => {
    setNotification({ message, type });
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      setNotification({ message: '', type: '' });
    }, duration);
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
  }, []);

  // Cargar datos iniciales
  useEffect(() => {
    let active = true;
    const fetchData = async () => {
      if (!user?.uid) return;
      setLoading(true);
      setError(null);
      try {
        const [userDocSnap, settingsDocSnap] = await Promise.all([
          getDoc(doc(db, 'users', user.uid)),
          getDoc(doc(db, 'settings', 'main')),
        ]);

        if (!active) return;

        if (userDocSnap.exists()) {
          const data = userDocSnap.data();
          const loadedUsername = String(data.username || '');
          setUsername(loadedUsername);
          setSavedUsername(loadedUsername);
          setLastEdited((prev) => ({
            ...prev,
            username: data.usernameLastEdited?.toDate ? data.usernameLastEdited.toDate() : null,
          }));
          const parsedLvl = Number(data.accessLevel);
          setAccessLevel(Number.isFinite(parsedLvl) && parsedLvl > 0 ? parsedLvl : 1);

          const prefs = data.prefs || {};
          setCashierSettings({
            useSmartProductSearch: prefs.useSmartProductSearch === true,
            photoPrompt: prefs.photoPrompt !== undefined ? prefs.photoPrompt === true : true,
            noAutoCloseAfterAdd: prefs.noAutoCloseAfterAdd === true,
          });
        }

        if (settingsDocSnap.exists()) {
          const data = settingsDocSnap.data();
          const newAppSettings = {
            dolarBCV: data.dolarBCV !== undefined && data.dolarBCV !== null && data.dolarBCV !== '' ? String(data.dolarBCV) : '',
            dolarParalelo: data.dolarParalelo !== undefined && data.dolarParalelo !== null && data.dolarParalelo !== '' ? String(data.dolarParalelo) : '',
            dolarMercadoNegro: data.dolarMercadoNegro !== undefined && data.dolarMercadoNegro !== null && data.dolarMercadoNegro !== '' ? String(data.dolarMercadoNegro) : '',
          };
          setAppSettings(newAppSettings);
          setSavedAppSettings(newAppSettings);
          setLastEdited((prev) => ({
            ...prev,
            dolarBCV: data.dolarBCVLastEdited?.toDate ? data.dolarBCVLastEdited.toDate() : null,
            dolarParalelo: data.dolarParaleloLastEdited?.toDate ? data.dolarParaleloLastEdited.toDate() : null,
            dolarMercadoNegro: data.dolarMercadoNegroLastEdited?.toDate ? data.dolarMercadoNegroLastEdited.toDate() : null,
          }));
        }
      } catch (err) {
        console.error('Error al cargar la configuración:', err);
        if (active) setError('No se pudo cargar la configuración. Verifica tu conexión e intenta nuevamente.');
      } finally {
        if (active) setLoading(false);
      }
    };
    fetchData();
    return () => { active = false; };
  }, [user?.uid]);

  // --- Detección de cambios sin guardar ---
  const hasUserChanges = username.trim() !== savedUsername.trim();

  const ratesChangeInfo = useMemo(() => {
    const keys = ['dolarBCV', 'dolarParalelo', 'dolarMercadoNegro'];
    const changed = {};
    for (const k of keys) {
      const curr = parseRateInput(appSettings[k]);
      const orig = parseRateInput(savedAppSettings[k]);
      if (curr !== orig && !(Number.isNaN(curr) && Number.isNaN(orig))) {
        changed[k] = true;
      }
    }
    return {
      changed,
      hasChanges: Object.keys(changed).length > 0,
    };
  }, [appSettings, savedAppSettings]);

  // --- Vista previa en vivo de precios con las tasas escritas ---
  const ratePreview = useMemo(() => {
    const bcv = safeNumber(parseRateInput(appSettings.dolarBCV));
    const par = safeNumber(parseRateInput(appSettings.dolarParalelo));
    if (bcv <= 0 || par <= 0) return null;
    const samples = [1, 5, 10].map((usd) => {
      const calc = calculateAmounts(usd, bcv, par);
      return { usd, bs: calc.bs, usdAdjusted: calc.usdAdjusted };
    });
    return {
      bcv,
      par,
      parBelowBcv: par < bcv,
      samples,
    };
  }, [appSettings.dolarBCV, appSettings.dolarParalelo]);

  // --- Guardar nombre de usuario ---
  const handleUserSave = async (e) => {
    e.preventDefault();
    const trimmed = username.trim();
    if (!trimmed) {
      showNotification('El nombre de usuario no puede estar vacío.', 'error');
      return;
    }
    if (!hasUserChanges) {
      showNotification('No hay cambios pendientes en tu nombre de usuario.', 'info');
      return;
    }
    if (!isOnline) {
      showNotification('Sin conexión: necesitas internet para guardar cambios de perfil.', 'error', 4500);
      return;
    }
    setIsSavingUser(true);
    try {
      await setDoc(
        doc(db, 'users', user.uid),
        {
          username: trimmed,
          usernameLastEdited: serverTimestamp(),
        },
        { merge: true }
      );
      setUsername(trimmed);
      setSavedUsername(trimmed);
      setLastEdited((prev) => ({ ...prev, username: new Date() }));
      showNotification('Nombre de usuario actualizado correctamente.', 'success');
    } catch (err) {
      console.error('Error guardando nombre de usuario:', err);
      showNotification('No se pudo guardar el nombre de usuario.', 'error');
    } finally {
      setIsSavingUser(false);
    }
  };

  // --- Guardar tasas de cambio (como números validados) ---
  const handleRatesSave = async (e) => {
    e.preventDefault();
    if (!ratesChangeInfo.hasChanges) {
      showNotification('No hay cambios pendientes en las tasas de cambio.', 'info');
      return;
    }
    if (!isOnline) {
      showNotification('Sin conexión: necesitas internet para actualizar las tasas.', 'error', 4500);
      return;
    }

    const bcvVal = parseRateInput(appSettings.dolarBCV);
    const parVal = parseRateInput(appSettings.dolarParalelo);
    const mnVal = parseRateInput(appSettings.dolarMercadoNegro);

    if (bcvVal === null || Number.isNaN(bcvVal) || bcvVal <= 0) {
      showNotification('Ingresa un valor válido mayor a 0 para el Dólar BCV.', 'error', 4500);
      return;
    }
    if (parVal === null || Number.isNaN(parVal) || parVal <= 0) {
      showNotification('Ingresa un valor válido mayor a 0 para el Dólar Paralelo.', 'error', 4500);
      return;
    }
    if (mnVal !== null && (Number.isNaN(mnVal) || mnVal < 0)) {
      showNotification('El Dólar Mercado Negro debe ser un número positivo o quedar vacío.', 'error', 4500);
      return;
    }

    const dataToSave = {};
    const parsedMap = {
      dolarBCV: bcvVal,
      dolarParalelo: parVal,
      dolarMercadoNegro: mnVal === null ? '' : mnVal,
    };

    for (const key of Object.keys(ratesChangeInfo.changed)) {
      dataToSave[key] = parsedMap[key];
      dataToSave[`${key}LastEdited`] = serverTimestamp();
    }

    setIsSavingRates(true);
    try {
      await setDoc(doc(db, 'settings', 'main'), dataToSave, { merge: true });

      const normalizedStrings = {
        dolarBCV: String(bcvVal),
        dolarParalelo: String(parVal),
        dolarMercadoNegro: mnVal === null ? '' : String(mnVal),
      };
      setAppSettings(normalizedStrings);
      setSavedAppSettings(normalizedStrings);

      const now = new Date();
      const updatedDates = {};
      for (const key of Object.keys(ratesChangeInfo.changed)) {
        updatedDates[key] = now;
      }
      setLastEdited((prev) => ({ ...prev, ...updatedDates }));
      showNotification('Tasas de cambio actualizadas en toda la tienda.', 'success', 4000);
    } catch (err) {
      console.error('Error guardando tasas:', err);
      showNotification('Error al guardar las tasas de cambio.', 'error', 4500);
    } finally {
      setIsSavingRates(false);
    }
  };

  // --- Guardar preferencia de caja inmediatamente al cambiar el switch ---
  const handleToggleCashierPref = async (prefKey, nextVal) => {
    if (!user?.uid) return;
    const prevVal = cashierSettings[prefKey];
    setCashierSettings((prev) => ({ ...prev, [prefKey]: nextVal }));

    try {
      localStorage.setItem(`prefs:${prefKey}`, nextVal ? '1' : '0');
    } catch {
      /* ignore storage errors */
    }

    if (!isOnline) {
      showNotification('Preferencia guardada localmente. Se sincronizará al volver la conexión.', 'info', 3500);
      return;
    }

    setSavingPrefKey(prefKey);
    try {
      await setDoc(
        doc(db, 'users', user.uid),
        { prefs: { [prefKey]: nextVal } },
        { merge: true }
      );
      showNotification('Preferencia de caja guardada.', 'success', 2200);
    } catch (err) {
      console.error('Error guardando preferencia:', err);
      setCashierSettings((prev) => ({ ...prev, [prefKey]: prevVal }));
      try {
        localStorage.setItem(`prefs:${prefKey}`, prevVal ? '1' : '0');
      } catch {
        /* ignore */
      }
      showNotification('No se pudo guardar la preferencia.', 'error', 3500);
    } finally {
      setSavingPrefKey(null);
    }
  };

  const handleRateInputChange = (field) => (e) => {
    const clean = e.target.value.replace(/[^0-9.,]/g, '');
    setAppSettings((prev) => ({ ...prev, [field]: clean }));
  };

  const handleImportComplete = (count, invName) => {
    showNotification(`${count} producto(s) importados con éxito al inventario "${invName || 'Local'}".`, 'success', 5000);
  };

  const roleLabel = ACCESS_ROLE_LABELS[accessLevel] || `Nivel ${accessLevel}`;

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

      <section className="settings-container">
        <article className="settings-shell">
          <header className="settings-header">
            <div className="settings-title-group">
              <h2>Configuración</h2>
              <p>Tasas del día, preferencias de caja y datos de tu cuenta.</p>
            </div>
            <span className="settings-role-badge">{roleLabel}</span>
          </header>

          {loading && (
            <div className="settings-loading" aria-busy="true">
              Cargando configuración…
            </div>
          )}

          {error && !loading && (
            <div className="settings-error-box" role="alert">
              {error}
            </div>
          )}

          {!loading && !error && (
            <div className="settings-sections">
              {/* 1. Tasas de cambio (solo accessLevel >= 3) */}
              {accessLevel >= 3 && (
                <form className="settings-card" onSubmit={handleRatesSave}>
                  <div className="settings-card-head">
                    <div>
                      <h3>Tasas de Cambio</h3>
                      <p>Se aplican en tiempo real en Ventas, Inventario, Compras y Deudas.</p>
                    </div>
                    {ratesChangeInfo.hasChanges && (
                      <span className="settings-dirty-pill">Sin guardar</span>
                    )}
                  </div>

                  <div className="settings-rates-grid">
                    <label className="settings-field">
                      <span className="settings-field-label">Dólar BCV *</span>
                      <div className="settings-input-affix">
                        <input
                          type="text"
                          inputMode="decimal"
                          id="dolarBCV"
                          name="dolarBCV"
                          placeholder="Ej. 947.40"
                          value={appSettings.dolarBCV}
                          onChange={handleRateInputChange('dolarBCV')}
                          autoComplete="off"
                        />
                        <span className="settings-suffix">Bs.</span>
                      </div>
                      {lastEdited.dolarBCV && (
                        <small className="settings-meta-time">
                          Actualizado: {formatDateTime(lastEdited.dolarBCV)}
                        </small>
                      )}
                    </label>

                    <label className="settings-field">
                      <span className="settings-field-label">Dólar Paralelo *</span>
                      <div className="settings-input-affix">
                        <input
                          type="text"
                          inputMode="decimal"
                          id="dolarParalelo"
                          name="dolarParalelo"
                          placeholder="Ej. 1075"
                          value={appSettings.dolarParalelo}
                          onChange={handleRateInputChange('dolarParalelo')}
                          autoComplete="off"
                        />
                        <span className="settings-suffix">Bs.</span>
                      </div>
                      {lastEdited.dolarParalelo && (
                        <small className="settings-meta-time">
                          Actualizado: {formatDateTime(lastEdited.dolarParalelo)}
                        </small>
                      )}
                    </label>

                    <label className="settings-field">
                      <span className="settings-field-label">Mercado Negro (opc.)</span>
                      <div className="settings-input-affix">
                        <input
                          type="text"
                          inputMode="decimal"
                          id="dolarMercadoNegro"
                          name="dolarMercadoNegro"
                          placeholder="Opcional"
                          value={appSettings.dolarMercadoNegro}
                          onChange={handleRateInputChange('dolarMercadoNegro')}
                          autoComplete="off"
                        />
                        <span className="settings-suffix">Bs.</span>
                      </div>
                      {lastEdited.dolarMercadoNegro && (
                        <small className="settings-meta-time">
                          Actualizado: {formatDateTime(lastEdited.dolarMercadoNegro)}
                        </small>
                      )}
                    </label>
                  </div>

                  {ratePreview && (
                    <div className={`settings-rate-preview${ratePreview.parBelowBcv ? ' is-warn' : ''}`}>
                      <div className="settings-preview-title">
                        {ratePreview.parBelowBcv
                          ? '⚠ Atención: el Dólar Paralelo está por debajo del BCV. Verifica antes de guardar.'
                          : 'Vista previa de precios en tienda con estas tasas:'}
                      </div>
                      <div className="settings-preview-chips">
                        {ratePreview.samples.map((s) => (
                          <div key={s.usd} className="settings-preview-chip">
                            <span>Producto de ${s.usd}</span>
                            <strong>{formatBs(s.bs)}</strong>
                            <small>{formatUSD(s.usdAdjusted)} BCV</small>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="settings-card-footer">
                    <button
                      type="submit"
                      className="settings-primary-btn"
                      disabled={isSavingRates || !ratesChangeInfo.hasChanges}
                      aria-busy={isSavingRates}
                    >
                      {isSavingRates ? 'Guardando tasas…' : 'Guardar tasas'}
                    </button>
                  </div>
                </form>
              )}

              {/* 2. Preferencias de Caja (disponible para todos los usuarios) */}
              <div className="settings-card">
                <div className="settings-card-head">
                  <div>
                    <h3>Opciones de Caja</h3>
                    <p>Tus preferencias personales al atender clientes (se guardan automáticamente).</p>
                  </div>
                </div>

                <div className="settings-prefs-list">
                  <label className={`settings-pref-row${cashierSettings.useSmartProductSearch ? ' is-enabled' : ''}`}>
                    <input
                      type="checkbox"
                      checked={cashierSettings.useSmartProductSearch}
                      disabled={savingPrefKey === 'useSmartProductSearch'}
                      onChange={(e) => handleToggleCashierPref('useSmartProductSearch', e.target.checked)}
                    />
                    <div className="settings-pref-copy">
                      <strong>Búsqueda inteligente de productos</strong>
                      <span>Encuentra productos aunque escribas palabras incompletas o en otro orden.</span>
                    </div>
                  </label>

                  <label className={`settings-pref-row${cashierSettings.photoPrompt ? ' is-enabled' : ''}`}>
                    <input
                      type="checkbox"
                      checked={cashierSettings.photoPrompt}
                      disabled={savingPrefKey === 'photoPrompt'}
                      onChange={(e) => handleToggleCashierPref('photoPrompt', e.target.checked)}
                    />
                    <div className="settings-pref-copy">
                      <strong>Preguntar por fotos en caja</strong>
                      <span>Sugiere tomar o subir foto cuando vendas un producto que aún no tiene imagen.</span>
                    </div>
                  </label>

                  <label className={`settings-pref-row${cashierSettings.noAutoCloseAfterAdd ? ' is-enabled' : ''}`}>
                    <input
                      type="checkbox"
                      checked={cashierSettings.noAutoCloseAfterAdd}
                      disabled={savingPrefKey === 'noAutoCloseAfterAdd'}
                      onChange={(e) => handleToggleCashierPref('noAutoCloseAfterAdd', e.target.checked)}
                    />
                    <div className="settings-pref-copy">
                      <strong>Mantener buscador abierto tras añadir</strong>
                      <span>No cierra el modal de búsqueda después de agregar un producto al carrito.</span>
                    </div>
                  </label>
                </div>
              </div>

              {/* 3. Perfil de cuenta */}
              <form className="settings-card" onSubmit={handleUserSave}>
                <div className="settings-card-head">
                  <div>
                    <h3>Tu Cuenta</h3>
                    <p>El nombre se usa para registrar quién atendió ventas, deudas y abonos.</p>
                  </div>
                  {hasUserChanges && (
                    <span className="settings-dirty-pill">Sin guardar</span>
                  )}
                </div>

                <div className="settings-account-grid">
                  <label className="settings-field">
                    <span>Nombre de usuario</span>
                    <input
                      type="text"
                      id="username"
                      name="username"
                      placeholder="Tu nombre"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      autoComplete="name"
                    />
                    {lastEdited.username && (
                      <small className="settings-meta-time">
                        Actualizado: {formatDateTime(lastEdited.username)}
                      </small>
                    )}
                  </label>

                  <label className="settings-field">
                    <span>Correo electrónico</span>
                    <input
                      type="email"
                      id="email"
                      name="email"
                      value={user?.email || ''}
                      disabled
                      readOnly
                    />
                  </label>
                </div>

                <div className="settings-card-footer">
                  <button
                    type="submit"
                    className="settings-primary-btn"
                    disabled={isSavingUser || !hasUserChanges}
                    aria-busy={isSavingUser}
                  >
                    {isSavingUser ? 'Guardando…' : 'Guardar nombre'}
                  </button>
                </div>
              </form>

              {/* 4. Importador CSV (solo accessLevel >= 4) */}
              {accessLevel >= 4 && (
                <ExcelImporter onImportComplete={handleImportComplete} />
              )}
            </div>
          )}
        </article>
      </section>
    </>
  );
}

export default Settings;
