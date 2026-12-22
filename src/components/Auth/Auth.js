import React, { useState, useEffect } from 'react';
import {
    getAuth,
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword,
} from 'firebase/auth';
import { app } from '../../firebase.js';
import './Auth.css';

const BRAND_ICON_SRC = `${process.env.PUBLIC_URL || ''}/brand-icon.png`;

function Auth({ onAuthSuccess, initialFeedback }) {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [isRegistering, setIsRegistering] = useState(false);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const [touched, setTouched] = useState({
        email: false,
        password: false,
    });
    const [passwordError, setPasswordError] = useState(false);
    const [registrationSuccess, setRegistrationSuccess] = useState(false);

    const auth = getAuth(app);

    useEffect(() => {
        document.body.classList.add('app-theme-active');
        document.documentElement.classList.add('app-theme-active');
        return () => {
            document.body.classList.remove('app-theme-active');
            document.documentElement.classList.remove('app-theme-active');
        };
    }, []);

    useEffect(() => {
        if (initialFeedback === 'REGISTRATION_SUCCESS') {
            setRegistrationSuccess(true);
            setIsRegistering(false);
            setError('');
            setEmail('');
            setPassword('');
            setTouched({ email: false, password: false });
        } else if (initialFeedback) {
            setError(initialFeedback);
            setPasswordError(true);
        }
    }, [initialFeedback]);

    const handleAuthAction = async (action) => {
        setLoading(true);
        setError('');
        setPasswordError(false);
        setRegistrationSuccess(false);

        try {
            await action();
            if (typeof onAuthSuccess === 'function') onAuthSuccess();
        } catch (err) {
            console.error(err);
            const errorMessage = err.code || err.message || '';
            if (errorMessage.includes('auth/weak-password')) {
                setError('La contraseña debe tener al menos 6 caracteres.');
            } else if (errorMessage.includes('auth/wrong-password')) {
                setError('La contraseña es incorrecta.');
                setPasswordError(true);
            } else if (errorMessage.includes('auth/user-not-found')) {
                setError('No se encontró un usuario con ese correo.');
            } else if (errorMessage.includes('auth/email-already-in-use')) {
                setError('Este correo electrónico ya está en uso.');
            } else if (errorMessage.includes('auth/invalid-credential')) {
                setError('Credenciales inválidas. Verifica tu correo y contraseña.');
                setPasswordError(true);
            } else if (errorMessage.includes('auth/too-many-requests')) {
                setError('Demasiados intentos. Espera un momento antes de volver a intentar.');
            } else if (errorMessage.includes('auth/network-request-failed')) {
                setError('Sin conexión a internet. Verifica tu red e intenta nuevamente.');
            } else {
                setError('Ocurrió un error al iniciar sesión. Inténtalo de nuevo.');
            }
        } finally {
            setLoading(false);
        }
    };

    const handleBlur = (e) => {
        const { name } = e.target;
        setTouched((prev) => ({ ...prev, [name]: true }));
    };

    const handleSubmit = (e) => {
        e.preventDefault();
        const action = isRegistering
            ? () => createUserWithEmailAndPassword(auth, email.trim(), password)
            : () => signInWithEmailAndPassword(auth, email.trim(), password);
        handleAuthAction(action);
    };

    return (
        <div className="auth-screen">
            <article className="auth-card">
                {registrationSuccess ? (
                    <div className="auth-success-box" role="status" aria-live="polite">
                        <div className="auth-logo-wrap">
                            <img src={BRAND_ICON_SRC} alt="Iris Bellezas" className="auth-logo-img" />
                        </div>
                        <div className="auth-success-badge" aria-hidden="true">
                            <svg
                                xmlns="http://www.w3.org/2000/svg"
                                width="28"
                                height="28"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            >
                                <polyline points="20 6 9 17 4 12"></polyline>
                            </svg>
                        </div>
                        <h2>Registro enviado</h2>
                        <p>
                            Tu cuenta se creó correctamente. Un administrador la revisará y activará en breve para que puedas entrar.
                        </p>
                        <button
                            type="button"
                            className="auth-submit-btn"
                            onClick={() => {
                                setRegistrationSuccess(false);
                                setIsRegistering(false);
                            }}
                        >
                            Volver a Iniciar Sesión
                        </button>
                    </div>
                ) : (
                    <>
                        <div className="auth-brand">
                            <div className="auth-logo-wrap">
                                <img src={BRAND_ICON_SRC} alt="Iris Bellezas" className="auth-logo-img" />
                            </div>
                            <div className="auth-brand-titles">
                                <h1>Iris Bellezas</h1>
                                <p>
                                    {isRegistering
                                        ? 'Crea tu cuenta para solicitar acceso al sistema'
                                        : 'Inicia sesión para acceder a Caja e Inventario'}
                                </p>
                            </div>
                        </div>

                        <form className="auth-form" onSubmit={handleSubmit}>
                            <label className="auth-field">
                                <span className="auth-field-label">Correo electrónico</span>
                                <input
                                    type="email"
                                    name="email"
                                    placeholder="tu@correo.com"
                                    autoComplete="email"
                                    value={email}
                                    onChange={(e) => {
                                        setEmail(e.target.value);
                                        setPasswordError(false);
                                        if (error) setError('');
                                    }}
                                    onBlur={handleBlur}
                                    required
                                    className={`auth-input${error && !passwordError ? ' is-error' : ''}`}
                                />
                            </label>

                            <label className="auth-field">
                                <span className="auth-field-label">Contraseña</span>
                                <div className="auth-input-wrap">
                                    <input
                                        type={showPassword ? 'text' : 'password'}
                                        name="password"
                                        placeholder="••••••••"
                                        autoComplete={isRegistering ? 'new-password' : 'current-password'}
                                        value={password}
                                        onChange={(e) => {
                                            setPassword(e.target.value);
                                            setPasswordError(false);
                                            if (error && e.target.value.length >= 6) setError('');
                                        }}
                                        onBlur={handleBlur}
                                        required
                                        className={`auth-input has-toggle${passwordError ? ' is-error' : ''}`}
                                    />
                                    <button
                                        type="button"
                                        className="auth-eye-btn"
                                        onClick={() => setShowPassword((v) => !v)}
                                        aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                                        title={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                                    >
                                        {showPassword ? (
                                            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path>
                                                <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path>
                                                <line x1="1" y1="1" x2="23" y2="23"></line>
                                            </svg>
                                        ) : (
                                            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                                                <circle cx="12" cy="12" r="3"></circle>
                                            </svg>
                                        )}
                                    </button>
                                </div>
                                {touched.password && password.length > 0 && password.length < 6 && (
                                    <span className="auth-field-hint-err">
                                        La contraseña debe tener al menos 6 caracteres.
                                    </span>
                                )}
                            </label>

                            {error && (
                                <div className="auth-alert" role="alert">
                                    {error}
                                </div>
                            )}

                            <button type="submit" className="auth-submit-btn" disabled={loading} aria-busy={loading}>
                                {loading
                                    ? (isRegistering ? 'Creando cuenta…' : 'Iniciando sesión…')
                                    : (isRegistering ? 'Crear cuenta' : 'Iniciar Sesión')}
                            </button>
                        </form>

                        <footer className="auth-footer">
                            <span>{isRegistering ? '¿Ya tienes cuenta?' : '¿No tienes cuenta?'}</span>
                            <button
                                type="button"
                                className="auth-switch-btn"
                                onClick={() => {
                                    setIsRegistering((v) => !v);
                                    setError('');
                                    setPasswordError(false);
                                }}
                            >
                                {isRegistering ? 'Inicia sesión' : 'Crear una cuenta'}
                            </button>
                        </footer>
                    </>
                )}
            </article>
        </div>
    );
}

export default Auth;
