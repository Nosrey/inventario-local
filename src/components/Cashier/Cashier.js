import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import {
    doc,
    getDoc,
    setDoc,
    collection,
    getDocs,
    query,
    where,
    orderBy,
    Timestamp,
} from 'firebase/firestore';
import QtyButton from '../UI/QtyButton';
import { db } from '../../firebase.js';
import { useData } from '../../context/DataProvider.jsx';
import ProductSearchModal from './ProductSearchModal/ProductSearchModal.js';
import ImageViewerModal from '../ImageViewerModal/ImageViewerModal';
import AddProductButton from '../AddProductButton/AddProductButton.js';
import MultiPaymentEditor from '../UI/MultiPaymentEditor.jsx';
import {
    calculateAmounts,
    calculateCartTotals,
    calculatePaymentChange,
    formatBs,
    formatSplitUsdBs,
    formatUSD,
    to2,
} from '../../utils/currency.js';
import {
    ALL_PAYMENT_LABELS,
    getMethodCurrency,
    summarizePaymentLines,
} from '../../utils/payments.js';
import {
    createDebtSaleInFirestore,
    to4,
} from '../../utils/debts.js';
import {
    commitSaleToFirestore,
    enqueueSale,
    generateSaleId,
    getPendingReservedMap,
    isRetryableSyncError,
} from '../../utils/salesQueue.js';
import {
    getDefaultPosInventory,
    isPosInventory,
    isWarehouseInventory,
} from '../../utils/inventoryActions.js';
import { normalizeProductName } from '../../utils/productVariants.js';
import './Cashier.css';

const PAYMENT_METHODS = [
    { id: 'punto', label: 'Punto' },
    { id: 'pago_movil', label: 'Pago móvil' },
    { id: 'divisa', label: 'Divisa ($)' },
    { id: 'efectivo', label: 'Efectivo Bs' },
    { id: 'mixto', label: 'Varios (2+)' },
    { id: 'debt', label: 'Deuda / Fiar' },
];

const QUICK_DISCOUNTS = [0, 5, 10, 15];

const createEmptyCustomer = () => ({ name: '', phone: '', address: '' });
const createEmptyDebtInfo = () => ({ customerName: '', customerPhone: '', receivedBy: '', dueNote: '' });

const createEmptyTab = (id) => ({
    id: String(id),
    name: String(id),
    cart: [],
    customer: createEmptyCustomer(),
    notes: '',
    paymentMethod: '',
    paymentRef: '',
    paymentLines: [],
    debtInfo: createEmptyDebtInfo(),
    discountPercent: 0,
    tenderUsd: '',
    tenderBs: '',
});

const createInitialTabs = () => Array.from({ length: 9 }, (_, i) => createEmptyTab(i + 1));

const normalizeTab = (rawTab, fallbackId) => {
    const id = String(fallbackId);
    if (!rawTab || typeof rawTab !== 'object') return createEmptyTab(id);
    const cust = rawTab.customer || {};
    // Preserve any legacy customer.notes into tab.notes if tab.notes is empty
    const notes = typeof rawTab.notes === 'string'
        ? rawTab.notes
        : (typeof cust.notes === 'string' ? cust.notes : '');

    // Deduplicate and drop invalid/zero items
    const dedup = new Map();
    for (const item of Array.isArray(rawTab.cart) ? rawTab.cart : []) {
        const key = item?.docId || item?.id;
        const qty = Number(item?.quantity) || 0;
        if (!key || qty <= 0) continue;
        if (dedup.has(key)) {
            const prev = dedup.get(key);
            dedup.set(key, { ...prev, quantity: prev.quantity + qty });
        } else {
            dedup.set(key, { ...item, docId: key, name: normalizeProductName(item.name), quantity: qty });
        }
    }

    const rawDebt = rawTab.debtInfo || {};
    const safeLines = Array.isArray(rawTab.paymentLines)
        ? rawTab.paymentLines.map((l, idx) => ({
            id: l?.id || `restored_${id}_${idx}`,
            method: l?.method || 'pago_movil',
            amount: l?.amount !== undefined && l?.amount !== null ? String(l.amount) : '',
            ref: typeof l?.ref === 'string' ? l.ref : '',
        }))
        : [];

    return {
        id,
        name: id,
        cart: Array.from(dedup.values()),
        customer: {
            name: typeof cust.name === 'string' ? cust.name : '',
            phone: typeof cust.phone === 'string' ? cust.phone : '',
            address: typeof cust.address === 'string' ? cust.address : '',
        },
        notes,
        paymentMethod: typeof rawTab.paymentMethod === 'string' ? rawTab.paymentMethod : '',
        paymentRef: typeof rawTab.paymentRef === 'string' ? rawTab.paymentRef : '',
        paymentLines: safeLines,
        debtInfo: {
            customerName: typeof rawDebt.customerName === 'string' ? rawDebt.customerName : '',
            customerPhone: typeof rawDebt.customerPhone === 'string' ? rawDebt.customerPhone : '',
            receivedBy: typeof rawDebt.receivedBy === 'string' ? rawDebt.receivedBy : '',
            dueNote: typeof rawDebt.dueNote === 'string' ? rawDebt.dueNote : '',
        },
        discountPercent: Math.min(50, Math.max(0, Number(rawTab.discountPercent) || 0)),
        tenderUsd: rawTab.tenderUsd !== undefined && rawTab.tenderUsd !== null ? String(rawTab.tenderUsd) : '',
        tenderBs: rawTab.tenderBs !== undefined && rawTab.tenderBs !== null ? String(rawTab.tenderBs) : '',
    };
};

function Cashier({ user }) {
    const {
        loading,
        products,
        inventories,
        settings,
        usersMap,
        debtors,
        isOnline,
        pendingSales,
        patchInventoryStockLocal,
        reportConnectionIssue,
    } = useData();

    useEffect(() => {
        document.body.classList.add('app-theme-active');
        document.documentElement.classList.add('app-theme-active');
        return () => {
            document.body.classList.remove('app-theme-active');
            document.documentElement.classList.remove('app-theme-active');
        };
    }, []);

    const [activeInventoryId, setActiveInventoryId] = useState(null);
    const [tabs, setTabs] = useState(() => createInitialTabs());
    const [activeTabId, setActiveTabId] = useState('1');

    const activeTab = useMemo(
        () => tabs.find((t) => t.id === activeTabId) || createEmptyTab(activeTabId),
        [tabs, activeTabId]
    );
    const cart = activeTab.cart;
    const activeCustomer = activeTab.customer;
    const activePaymentMethod = activeTab.paymentMethod;
    const activePaymentRef = activeTab.paymentRef;
    const activePaymentLines = useMemo(
        () => activeTab.paymentLines || [],
        [activeTab.paymentLines]
    );
    const activeDebtInfo = activeTab.debtInfo || createEmptyDebtInfo();
    const activeNotes = activeTab.notes;
    const activeDiscountPercent = activeTab.discountPercent;
    const activeTenderUsd = activeTab.tenderUsd;
    const activeTenderBs = activeTab.tenderBs;

    const currentUserDisplayName = useMemo(() => {
        const u = user?.uid ? usersMap?.[user.uid] : null;
        if (u?.username && String(u.username).trim()) return String(u.username).trim();
        if (u?.name && String(u.name).trim()) return String(u.name).trim();
        if (user?.displayName && String(user.displayName).trim()) return String(user.displayName).trim();
        if (user?.email && String(user.email).includes('@')) return String(user.email).split('@')[0];
        return '';
    }, [user, usersMap]);

    const existingDebtorNames = useMemo(() => {
        const seen = new Map();
        for (const d of debtors || []) {
            const name = String(d?.customerName || '').trim();
            if (!name) continue;
            const key = name.toLowerCase();
            if (!seen.has(key)) seen.set(key, { name, phone: d.customerPhone || '' });
        }
        return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name, 'es'));
    }, [debtors]);

    const [error, setError] = useState(null);
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [showPreferences, setShowPreferences] = useState(false);
    const [showInventorySelectModal, setShowInventorySelectModal] = useState(false);
    const [showCustomerFields, setShowCustomerFields] = useState(false);
    const [showClearCartConfirm, setShowClearCartConfirm] = useState(false);

    // Daily summary ("Ventas de hoy") modal state
    const [showTodayModal, setShowTodayModal] = useState(false);
    const [todayLoading, setTodayLoading] = useState(false);
    const [todaySales, setTodaySales] = useState([]);
    const [todayError, setTodayError] = useState('');
    const [todayModalTab, setTodayModalTab] = useState('summary'); // 'summary' | 'pago_movil'
    const [todayPmSearch, setTodayPmSearch] = useState('');
    const [paidLessConfirm, setPaidLessConfirm] = useState(null);

    // Preferences
    const [prefUseSmartProductSearch, setPrefUseSmartProductSearch] = useState(false);
    const [prefDoNotAutoCloseAfterAdd, setPrefDoNotAutoCloseAfterAdd] = useState(false);
    const [prefPhotoPrompt, setPrefPhotoPrompt] = useState(true);

    // Notification
    const [notification, setNotification] = useState({ message: '', type: '' });
    const noticeTimerRef = useRef(null);
    const showNotification = useCallback((message, type = 'error', duration = 4500) => {
        setNotification({ message, type });
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = setTimeout(() => setNotification({ message: '', type: '' }), duration);
    }, []);

    useEffect(() => {
        return () => {
            if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
        };
    }, []);

    const [isProcessingSale, setIsProcessingSale] = useState(false);
    const processingRef = useRef(false);
    const [viewerOpen, setViewerOpen] = useState(false);
    const [viewerSrc, setViewerSrc] = useState(null);

    // Inline editing maps scoped by `${tabId}:${docId}` so edits never bleed across tabs
    const [priceEditMap, setPriceEditMap] = useState({});
    const [bsPriceEditMap, setBsPriceEditMap] = useState({});
    const [qtyEditMap, setQtyEditMap] = useState({});
    const [customDiscountInput, setCustomDiscountInput] = useState('');

    const appSettings = useMemo(() => ({
        dolarBCV: Number(settings.dolarBCV) || 0,
        dolarParalelo: Number(settings.dolarParalelo) || 0,
    }), [settings.dolarBCV, settings.dolarParalelo]);

    // Sync customDiscountInput when switching tabs
    useEffect(() => {
        setCustomDiscountInput(
            activeDiscountPercent > 0 && !QUICK_DISCOUNTS.includes(activeDiscountPercent)
                ? String(activeDiscountPercent)
                : ''
        );
    }, [activeTabId, activeDiscountPercent]);

    // Helpers to update a specific tab cleanly
    const updateTabById = useCallback((tabId, updater) => {
        userInteractedRef.current = true;
        setTabs((prev) =>
            prev.map((t) => (t.id === tabId ? (typeof updater === 'function' ? updater(t) : { ...t, ...updater }) : t))
        );
    }, []);

    const updateActiveTab = useCallback(
        (updater) => updateTabById(activeTabId, updater),
        [activeTabId, updateTabById]
    );

    const setCurrentTabCart = useCallback(
        (newCartOrUpdater) => {
            updateActiveTab((t) => ({
                ...t,
                cart: typeof newCartOrUpdater === 'function' ? newCartOrUpdater(t.cart) : newCartOrUpdater,
            }));
        },
        [updateActiveTab]
    );

    // Load user preferences
    useEffect(() => {
        let mounted = true;
        const load = async () => {
            try {
                if (user?.uid) {
                    const snap = await getDoc(doc(db, 'users', user.uid));
                    if (!mounted) return;
                    const data = snap.exists() ? snap.data() : {};
                    const prefs = data.prefs || {};
                    setPrefUseSmartProductSearch(prefs.useSmartProductSearch === true);
                    if (prefs.noAutoCloseAfterAdd === true) setPrefDoNotAutoCloseAfterAdd(true);
                    else if (prefs.autoCloseAfterAdd === true) setPrefDoNotAutoCloseAfterAdd(true);
                    if (prefs.photoPrompt !== undefined) setPrefPhotoPrompt(prefs.photoPrompt);
                } else {
                    setPrefUseSmartProductSearch(localStorage.getItem('prefs:useSmartProductSearch') === '1');
                    const raw2 = localStorage.getItem('prefs:noAutoCloseAfterAdd');
                    if (raw2 !== null) setPrefDoNotAutoCloseAfterAdd(raw2 === '1');
                    else if (localStorage.getItem('prefs:autoCloseAfterAdd') !== null) {
                        setPrefDoNotAutoCloseAfterAdd(localStorage.getItem('prefs:autoCloseAfterAdd') === '1');
                    }
                    const rawPhoto = localStorage.getItem('prefs:photoPrompt');
                    if (rawPhoto !== null) setPrefPhotoPrompt(rawPhoto === '1');
                }
            } catch (e) {
                console.debug('Could not load user preferences', e);
            }
        };
        load();
        return () => { mounted = false; };
    }, [user]);

    const updateSmartSearchPreference = async (value) => {
        setPrefUseSmartProductSearch(value);
        try {
            if (user?.uid) {
                await setDoc(doc(db, 'users', user.uid), { prefs: { useSmartProductSearch: value } }, { merge: true });
            } else {
                localStorage.setItem('prefs:useSmartProductSearch', value ? '1' : '0');
            }
        } catch (err) {
            console.debug('Could not persist smart search preference', err);
        }
    };

    // Pending sales stock reservations for active inventory
    const pendingReservedMap = useMemo(
        () => getPendingReservedMap(pendingSales, activeInventoryId),
        [pendingSales, activeInventoryId]
    );

    // Combined reservations for ProductSearchModal: other tabs + unsynced queue sales
    const reservedMap = useMemo(() => {
        const m = Object.create(null);
        for (const t of tabs) {
            if (t.id === activeTabId) continue;
            for (const it of t.cart || []) {
                const pid = it?.docId || it?.id;
                const qty = Number(it?.quantity) || 0;
                if (!pid || qty <= 0) continue;
                m[pid] = (m[pid] || 0) + qty;
            }
        }
        for (const [pid, qty] of Object.entries(pendingReservedMap)) {
            if (qty > 0) m[pid] = (m[pid] || 0) + qty;
        }
        return m;
    }, [tabs, activeTabId, pendingReservedMap]);

    // --- Cache load & persist with F5 race protection ---
    const userInteractedRef = useRef(false);
    const quickLoadedRef = useRef(false);
    const loadedFromCacheRef = useRef(false);
    const notifiedLoadedRef = useRef(false);

    const makeCacheKeys = useCallback(() => {
        const keys = [];
        if (user?.uid) keys.push(`cashier:state:${user.uid}`);
        keys.push('cashier:state:anon');
        return keys;
    }, [user?.uid]);

    const reconcileTabsWithStock = useCallback((tabsToRecon, invId, focusTabId) => {
        const inv = inventories.find((i) => i.id === invId) || inventories[0];
        if (!inv) return { tabs: tabsToRecon, adjustments: [] };

        const pendingMap = getPendingReservedMap(pendingSales, inv.id);
        const clone = tabsToRecon.map((t) => ({ ...t, cart: (t.cart || []).map((i) => ({ ...i })) }));
        const activeIdx = clone.findIndex((t) => t.id === focusTabId);
        const active = clone[activeIdx !== -1 ? activeIdx : 0];

        const allPids = new Set();
        for (const t of clone) {
            for (const it of t.cart || []) {
                if (it?.docId) allPids.add(it.docId);
            }
        }

        const adjustments = [];

        for (const pid of allPids) {
            const rawStock = Number(inv.products?.[pid]?.quantity) || 0;
            const totalStock = Math.max(0, rawStock - (Number(pendingMap[pid]) || 0));
            const activeItem = active.cart.find((i) => i.docId === pid);
            const desiredActive = Number(activeItem?.quantity) || 0;

            if (desiredActive >= totalStock) {
                const newActiveQty = Math.min(desiredActive, totalStock);
                if (activeItem && newActiveQty !== desiredActive) {
                    adjustments.push(`${activeItem.name || pid} (pestaña ${active.id}): ${desiredActive}→${newActiveQty}`);
                    activeItem.quantity = newActiveQty;
                }
                for (const t of clone) {
                    if (t.id === active.id) continue;
                    const it = t.cart.find((i) => i.docId === pid);
                    if (it && Number(it.quantity) > 0) {
                        adjustments.push(`${it.name || pid} (pestaña ${t.id}): ${it.quantity}→0`);
                        it.quantity = 0;
                    }
                }
            } else {
                let remaining = totalStock - desiredActive;
                for (const t of clone.filter((x) => x.id !== active.id).sort((a, b) => Number(a.id) - Number(b.id))) {
                    const it = t.cart.find((i) => i.docId === pid);
                    if (!it) continue;
                    const old = Number(it.quantity) || 0;
                    const allowed = Math.min(old, remaining);
                    if (old !== allowed) {
                        adjustments.push(`${it.name || pid} (pestaña ${t.id}): ${old}→${allowed}`);
                        it.quantity = allowed;
                    }
                    remaining = Math.max(0, remaining - allowed);
                }
            }
        }

        // Remove any 0-quantity items so they never linger or get sold
        for (const t of clone) {
            t.cart = t.cart.filter((i) => Number(i.quantity) > 0);
        }

        return { tabs: clone, adjustments };
    }, [inventories, pendingSales]);

    // Phase 1: quick load on mount before inventories finish loading
    useEffect(() => {
        if (quickLoadedRef.current) return;
        try {
            const keys = makeCacheKeys();
            let raw = null;
            for (const k of keys) {
                const r = localStorage.getItem(k);
                if (r) { raw = r; break; }
            }
            if (!raw) {
                quickLoadedRef.current = true;
                return;
            }
            const parsed = JSON.parse(raw);
            if (!parsed || !Array.isArray(parsed.tabs)) {
                quickLoadedRef.current = true;
                return;
            }

            const restored = Array.from({ length: 9 }, (_, i) => {
                const found = parsed.tabs.find((t) => String(t.id) === String(i + 1));
                return normalizeTab(found, i + 1);
            });
            const quickCount = restored.reduce(
                (sum, t) => sum + t.cart.reduce((s, it) => s + (Number(it.quantity) || 0), 0),
                0
            );

            setTabs(restored);
            if (parsed.activeTabId && typeof parsed.activeTabId === 'string') {
                setActiveTabId(parsed.activeTabId);
            }
            if (parsed.activeInventoryId && typeof parsed.activeInventoryId === 'string') {
                setActiveInventoryId(parsed.activeInventoryId);
            }
            if (!notifiedLoadedRef.current && quickCount > 0) {
                showNotification('Se restauraron las ventas abiertas de la sesión anterior.', 'info', 4000);
                notifiedLoadedRef.current = true;
            }
        } catch (err) {
            console.warn('Error al cargar caché rápido de cashier:', err);
        } finally {
            quickLoadedRef.current = true;
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Phase 2: reconcile with live stock once inventories load
    // Guard: if the user already interacted (added/removed/confirmed a sale) before inventories
    // arrived, NEVER overwrite live tabs with an older snapshot from localStorage.
    useEffect(() => {
        if (loadedFromCacheRef.current) return;
        if (!inventories.length) return;
        if (userInteractedRef.current) {
            loadedFromCacheRef.current = true;
            return;
        }
        try {
            const keys = makeCacheKeys();
            let raw = null;
            for (const k of keys) {
                const r = localStorage.getItem(k);
                if (r) { raw = r; break; }
            }
            if (!raw) {
                loadedFromCacheRef.current = true;
                return;
            }
            const parsed = JSON.parse(raw);
            if (!parsed || !Array.isArray(parsed.tabs)) {
                loadedFromCacheRef.current = true;
                return;
            }

            const restored = Array.from({ length: 9 }, (_, i) => {
                const found = parsed.tabs.find((t) => String(t.id) === String(i + 1));
                return normalizeTab(found, i + 1);
            });

            const defaultPos = getDefaultPosInventory(inventories);
            const invIdToUse = parsed.activeInventoryId && inventories.some((i) => i.id === parsed.activeInventoryId)
                ? parsed.activeInventoryId
                : (defaultPos?.id || inventories[0]?.id || null);

            if (invIdToUse) setActiveInventoryId(invIdToUse);
            const tabIdToUse = parsed.activeTabId && typeof parsed.activeTabId === 'string' ? parsed.activeTabId : activeTabId;
            if (parsed.activeTabId && typeof parsed.activeTabId === 'string') {
                setActiveTabId(parsed.activeTabId);
            }

            const { tabs: adjustedTabs, adjustments } = reconcileTabsWithStock(restored, invIdToUse, tabIdToUse);
            setTabs(adjustedTabs);
            if (adjustments.length > 0) {
                showNotification(`Stock ajustado al restaurar: ${adjustments.slice(0, 4).join(', ')}`, 'info', 5500);
            }
        } catch (err) {
            console.warn('Error al reconciliar caché de cashier:', err);
        } finally {
            loadedFromCacheRef.current = true;
        }
    }, [inventories, makeCacheKeys, reconcileTabsWithStock, activeTabId, showNotification]);

    // Persist tabs safely — NEVER overwrite localStorage before initial load finishes
    const persistCashierStateSync = useCallback((nextTabs, invId = activeInventoryId, tabId = activeTabId) => {
        try {
            const payload = {
                tabs: nextTabs,
                activeInventoryId: invId,
                activeTabId: tabId,
                savedAt: Date.now(),
            };
            const serialized = JSON.stringify(payload);
            if (user?.uid) {
                localStorage.setItem(`cashier:state:${user.uid}`, serialized);
            }
            localStorage.setItem('cashier:state:anon', serialized);
        } catch (err) {
            console.warn('No se pudo guardar caché de cashier:', err);
        }
    }, [activeInventoryId, activeTabId, user?.uid]);

    const persistReadyRef = useRef(false);
    const latestPersistPayloadRef = useRef({ tabs, activeInventoryId, activeTabId });
    latestPersistPayloadRef.current = { tabs, activeInventoryId, activeTabId };

    // Debounce background localStorage writes while typing (250ms) and flush cleanly
    // on tab close / pagehide / unmount so zero cart edits are ever lost.
    useEffect(() => {
        if (!persistReadyRef.current) {
            // Skip first render commit so empty initialTabs never clobbers stored cache
            persistReadyRef.current = true;
            return undefined;
        }
        if (!quickLoadedRef.current) return undefined;
        const timer = setTimeout(() => {
            persistCashierStateSync(tabs, activeInventoryId, activeTabId);
        }, 250);
        return () => clearTimeout(timer);
    }, [tabs, activeInventoryId, activeTabId, persistCashierStateSync]);

    useEffect(() => {
        const flushNow = () => {
            if (!quickLoadedRef.current) return;
            const cur = latestPersistPayloadRef.current;
            persistCashierStateSync(cur.tabs, cur.activeInventoryId, cur.activeTabId);
        };
        window.addEventListener('pagehide', flushNow);
        window.addEventListener('beforeunload', flushNow);
        return () => {
            window.removeEventListener('pagehide', flushNow);
            window.removeEventListener('beforeunload', flushNow);
            flushNow();
        };
    }, [persistCashierStateSync]);

    // Inventory selection fallback (prefers a Punto de venta inventory)
    useEffect(() => {
        if (!inventories.length) return;
        if (userInteractedRef.current) return;

        const lsKey = user?.uid ? `activeInventory:${user.uid}` : null;
        let candidate = null;

        if (lsKey) {
            const lsVal = localStorage.getItem(lsKey);
            if (lsVal && inventories.some((i) => i.id === lsVal)) {
                candidate = lsVal;
            }
        }
        if (!candidate && activeInventoryId && inventories.some((i) => i.id === activeInventoryId)) {
            candidate = activeInventoryId;
        }
        if (!candidate) {
            const defaultPos = getDefaultPosInventory(inventories);
            candidate = defaultPos?.id || inventories[0].id;
        }

        if (lsKey && !localStorage.getItem(lsKey) && !userInteractedRef.current) {
            setShowInventorySelectModal(true);
        }
        if (candidate !== activeInventoryId) {
            setActiveInventoryId(candidate);
        }
    }, [inventories, activeInventoryId, user]);

    const activeInventory = useMemo(
        () => inventories.find((inv) => inv.id === activeInventoryId) || null,
        [inventories, activeInventoryId]
    );
    const isActiveWarehouse = isWarehouseInventory(activeInventory);
    const primaryPosInventory = useMemo(() => {
        const candidate = getDefaultPosInventory(inventories);
        return candidate && isPosInventory(candidate) ? candidate : null;
    }, [inventories]);

    // Global keyboard shortcuts: F2 -> search modal, Alt+1..9 -> switch tab
    useEffect(() => {
        const onKeyDown = (e) => {
            if (e.key === 'F2') {
                e.preventDefault();
                setIsModalOpen(true);
                return;
            }
            if (e.altKey && !e.ctrlKey && !e.metaKey && /^[1-9]$/.test(e.key)) {
                e.preventDefault();
                setActiveTabId(e.key);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    const handleInventoryChange = async (newInventoryId) => {
        if (newInventoryId === activeInventoryId) return;
        userInteractedRef.current = true;

        const newInventory = inventories.find((inv) => inv.id === newInventoryId);
        // Si el usuario cambia a un Almacén por error o consulta, NO borramos los carritos
        // para que al volver al Punto de venta no pierda las ventas en curso.
        if (newInventory && !isWarehouseInventory(newInventory)) {
            const pendingMap = getPendingReservedMap(pendingSales, newInventoryId);
            setTabs((prevTabs) =>
                prevTabs.map((tab) => {
                    const adjustedCart = tab.cart
                        .map((item) => {
                            const pid = item.docId || item.id;
                            const stockInNew = Math.max(
                                0,
                                (Number(newInventory.products?.[pid]?.quantity) || 0) - (Number(pendingMap[pid]) || 0)
                            );
                            const adjustedQuantity = Math.min(Number(item.quantity) || 0, stockInNew);
                            return { ...item, quantity: adjustedQuantity };
                        })
                        .filter((item) => item.quantity > 0);
                    return { ...tab, cart: adjustedCart };
                })
            );
        }

        setActiveInventoryId(newInventoryId);
        const lsKey = user?.uid ? `activeInventory:${user.uid}` : null;
        if (lsKey && newInventory && !isWarehouseInventory(newInventory)) {
            localStorage.setItem(lsKey, newInventoryId);
        }

        if (user?.uid && newInventory && !isWarehouseInventory(newInventory)) {
            try {
                await setDoc(doc(db, 'users', user.uid), { activeInventory: newInventoryId }, { merge: true });
            } catch {
                showNotification('No se pudo guardar la selección de inventario.', 'error');
            }
        }
    };

    const getAvailableForProduct = useCallback((productDocId, qtyInThisTab = 0) => {
        const activeInv = inventories.find((inv) => inv.id === activeInventoryId);
        const totalStock = Number(activeInv?.products?.[productDocId]?.quantity) || 0;
        const reservedOthers = tabs.reduce((sum, t) => {
            if (t.id === activeTabId) return sum;
            const it = t.cart.find((i) => (i.docId || i.id) === productDocId);
            return sum + (it ? Number(it.quantity) || 0 : 0);
        }, 0);
        const pendingQty = Number(pendingReservedMap[productDocId]) || 0;
        return Math.max(0, totalStock - reservedOthers - pendingQty - qtyInThisTab);
    }, [inventories, activeInventoryId, tabs, activeTabId, pendingReservedMap]);

    const getReservedDetails = useCallback((productDocId) => {
        const details = [];
        let total = 0;
        for (const t of tabs) {
            if (t.id === activeTabId) continue;
            const it = (t.cart || []).find((i) => (i.docId || i.id) === productDocId);
            if (it && Number(it.quantity) > 0) {
                total += Number(it.quantity);
                details.push({ tabId: t.id, qty: Number(it.quantity) });
            }
        }
        const pendingQty = Number(pendingReservedMap[productDocId]) || 0;
        return { total, details, pendingQty };
    }, [tabs, activeTabId, pendingReservedMap]);

    const handleAddProductToCart = (product, quantity = 1) => {
        const key = product.docId || product.id;
        if (!key) return;
        if (isActiveWarehouse) {
            showNotification(
                `No se puede vender desde "${activeInventory?.name || 'Almacén'}". Cambia a un punto de venta o edita su tipo en Configuración.`,
                'error',
                5000
            );
            return;
        }
        const qtyToAdd = Math.max(1, Math.trunc(Number(quantity) || 1));

        let errorMsg = null;

        setCurrentTabCart((prev) => {
            const existing = prev.find((i) => (i.docId || i.id) === key);
            const qtyInCart = existing ? Number(existing.quantity) : 0;

            const activeInv = inventories.find((inv) => inv.id === activeInventoryId);
            const totalStock = Number(activeInv?.products?.[key]?.quantity) || Number(product.totalStock) || 0;

            const reservedInOtherTabs = tabs.reduce((sum, t) => {
                if (t.id === activeTabId) return sum;
                const it = t.cart.find((i) => (i.docId || i.id) === key);
                return sum + (it ? Number(it.quantity) || 0 : 0);
            }, 0);
            const pendingQty = Number(pendingReservedMap[key]) || 0;

            const availableForActive = Math.max(0, totalStock - reservedInOtherTabs - pendingQty - qtyInCart);

            if (totalStock <= 0 || availableForActive <= 0) {
                errorMsg = `"${product.name}" no tiene stock disponible (puede estar reservado en otra pestaña o venta pendiente).`;
                return prev;
            }
            if (qtyToAdd > availableForActive) {
                errorMsg = `Solo puedes añadir ${availableForActive} unidad(es) más de "${product.name}".`;
                return prev;
            }

            if (existing) {
                return prev.map((i) =>
                    (i.docId || i.id) === key
                        ? { ...i, docId: key, quantity: i.quantity + qtyToAdd, totalStock }
                        : i
                );
            }

            const basePrice = Number(product.price) || 0;
            return [
                ...prev,
                {
                    ...product,
                    docId: key,
                    quantity: qtyToAdd,
                    totalStock,
                    basePrice,
                    price: to2(basePrice),
                    customPrice: false,
                },
            ];
        });

        if (errorMsg) showNotification(errorMsg, 'error');
    };

    const handleRemoveProductFromCart = (productDocId) => {
        setCurrentTabCart((curr) => curr.filter((i) => i.docId !== productDocId));
    };

    const handleQuantityChange = (productDocId, newQuantity) => {
        const q = newQuantity === '' ? 0 : Math.trunc(Number(newQuantity));
        if (!Number.isFinite(q) || q < 0) return;

        if (q === 0) {
            handleRemoveProductFromCart(productDocId);
            return;
        }

        const activeInv = inventories.find((inv) => inv.id === activeInventoryId);
        const totalStock = Number(activeInv?.products?.[productDocId]?.quantity) || 0;
        const reservedInOtherTabs = tabs.reduce((sum, t) => {
            if (t.id === activeTabId) return sum;
            const it = (t.cart || []).find((i) => (i.docId || i.id) === productDocId);
            return sum + (it ? Number(it.quantity) || 0 : 0);
        }, 0);
        const pendingQty = Number(pendingReservedMap[productDocId]) || 0;
        const allowedMax = Math.max(0, totalStock - reservedInOtherTabs - pendingQty);
        const prodInfo = products.find((p) => p.docId === productDocId);

        if (q > allowedMax) {
            showNotification(`Stock máximo disponible para "${prodInfo?.name || ''}" es ${allowedMax}.`, 'error');
            if (allowedMax <= 0) {
                handleRemoveProductFromCart(productDocId);
            } else {
                setCurrentTabCart((curr) => curr.map((i) => (i.docId === productDocId ? { ...i, quantity: allowedMax } : i)));
            }
            return;
        }

        setCurrentTabCart((curr) => curr.map((i) => (i.docId === productDocId ? { ...i, quantity: q } : i)));
    };

    const incrementQuantity = (docId) => {
        const item = cart.find((i) => i.docId === docId);
        if (!item) return;
        handleQuantityChange(docId, item.quantity + 1);
    };

    const decrementQuantity = (docId) => {
        const item = cart.find((i) => i.docId === docId);
        if (!item) return;
        const next = item.quantity - 1;
        if (next <= 0) handleRemoveProductFromCart(docId);
        else handleQuantityChange(docId, next);
    };

    const commitQtyEdit = (docId) => {
        const mapKey = `${activeTabId}:${docId}`;
        const raw = qtyEditMap[mapKey];
        if (raw === undefined) return;
        const cleaned = String(raw).trim();
        if (cleaned !== '') {
            handleQuantityChange(docId, cleaned);
        }
        setQtyEditMap((prev) => {
            const next = { ...prev };
            delete next[mapKey];
            return next;
        });
    };

    const handleAdjustedUsdChange = (docId, raw) => {
        const cleaned = String(raw).replace(',', '.').trim();
        const num = cleaned === '' ? 0 : parseFloat(cleaned);
        if (cleaned !== '' && (!Number.isFinite(num) || num < 0)) return;

        const bcv = Number(appSettings.dolarBCV) || 1;
        const par = Number(appSettings.dolarParalelo) || 1;

        setCurrentTabCart((curr) =>
            curr.map((i) => {
                if (i.docId !== docId) return i;
                const newUsdAdjusted = cleaned === '' ? 0 : to2(num);
                const newPrice = bcv > 0 && par > 0 ? to2((newUsdAdjusted * bcv) / par) : newUsdAdjusted;
                return {
                    ...i,
                    price: newPrice,
                    customBs: null,
                    customPrice: true,
                };
            })
        );
    };

    const handleBsPriceChange = (docId, raw) => {
        const cleaned = String(raw).replace(/[^0-9.,]/g, '').replace(',', '.').trim();
        const num = cleaned === '' ? 0 : parseFloat(cleaned);
        if (cleaned !== '' && (!Number.isFinite(num) || num < 0)) return;

        const par = Number(appSettings.dolarParalelo) || 0;
        const nextBs = cleaned === '' ? 0 : Math.max(0, Math.round(num));

        setCurrentTabCart((curr) =>
            curr.map((i) => {
                if (i.docId !== docId) return i;
                const nextBasePrice = par > 0 ? to2(nextBs / par) : i.price;
                return {
                    ...i,
                    price: nextBasePrice,
                    customBs: nextBs,
                    customPrice: true,
                };
            })
        );
    };

    const commitPriceEdit = (docId) => {
        const mapKey = `${activeTabId}:${docId}`;
        const raw = priceEditMap[mapKey];
        if (raw === undefined) return;
        handleAdjustedUsdChange(docId, raw);
        setPriceEditMap((prev) => {
            const next = { ...prev };
            delete next[mapKey];
            return next;
        });
    };

    const commitBsPriceEdit = (docId) => {
        const mapKey = `${activeTabId}:${docId}`;
        const raw = bsPriceEditMap[mapKey];
        if (raw === undefined) return;
        handleBsPriceChange(docId, raw);
        setBsPriceEditMap((prev) => {
            const next = { ...prev };
            delete next[mapKey];
            return next;
        });
    };

    const resetUnitPrice = (docId) => {
        setCurrentTabCart((curr) =>
            curr.map((i) => {
                if (i.docId !== docId) return i;
                const base = i.basePrice ?? i.price ?? 0;
                return {
                    ...i,
                    price: to2(base),
                    customBs: null,
                    customPrice: false,
                };
            })
        );
    };

    // Totals & Change calculator (100% consistent)
    const totals = useMemo(
        () => calculateCartTotals(cart, appSettings.dolarBCV, appSettings.dolarParalelo, activeDiscountPercent),
        [cart, appSettings.dolarBCV, appSettings.dolarParalelo, activeDiscountPercent]
    );

    const changeInfo = useMemo(
        () =>
            calculatePaymentChange({
                totalBs: totals.bs,
                bcvRate: appSettings.dolarBCV,
                tenderUsd: activeTenderUsd,
                tenderBs: activeTenderBs,
            }),
        [totals.bs, appSettings.dolarBCV, activeTenderUsd, activeTenderBs]
    );

    const multiPaySummary = useMemo(
        () => summarizePaymentLines(activePaymentLines, totals.bs, appSettings.dolarBCV),
        [activePaymentLines, totals.bs, appSettings.dolarBCV]
    );

    const handleSelectPaymentMethod = (methodId) => {
        updateActiveTab((t) => {
            const patch = { paymentMethod: methodId };
            if (methodId === 'debt') {
                const curDebt = t.debtInfo || createEmptyDebtInfo();
                patch.debtInfo = {
                    ...curDebt,
                    customerName: curDebt.customerName || t.customer?.name || '',
                    customerPhone: curDebt.customerPhone || t.customer?.phone || '',
                    receivedBy: curDebt.receivedBy || currentUserDisplayName,
                };
            }
            return { ...t, ...patch };
        });
    };

    // Atomically clear the completed tab, reconcile remaining tabs against updated stock,
    // and synchronously persist the final state to localStorage so a sold tab can NEVER return.
    const finalizeSoldTab = useCallback((saleTabId, soldItems, invSnapshot, { deductLocalStock = false } = {}) => {
        userInteractedRef.current = true;
        try {
            const soldMap = soldItems.reduce((m, it) => {
                m[it.productDocId] = (m[it.productDocId] || 0) + Number(it.quantity || 0);
                return m;
            }, {});

            if (deductLocalStock && typeof patchInventoryStockLocal === 'function') {
                const patches = Object.entries(soldMap).map(([pid, qty]) => {
                    const currentQty = Number(invSnapshot.products?.[pid]?.quantity) || 0;
                    return {
                        inventoryId: invSnapshot.id,
                        productDocId: pid,
                        quantity: Math.max(0, currentQty - qty),
                    };
                });
                patchInventoryStockLocal(patches);
            }

            const pendingMap = getPendingReservedMap(pendingSales, invSnapshot.id);
            const stockAfterMap = {};
            for (const pid of Object.keys(soldMap)) {
                const currentQty = Number(invSnapshot.products?.[pid]?.quantity) || 0;
                const alreadyPending = Number(pendingMap[pid]) || 0;
                stockAfterMap[pid] = Math.max(0, currentQty - alreadyPending - soldMap[pid]);
            }

            const adjustedInfo = [];
            setTabs((prevTabs) => {
                const clone = prevTabs.map((t) =>
                    t.id === saleTabId
                        ? createEmptyTab(saleTabId)
                        : { ...t, cart: (t.cart || []).map((i) => ({ ...i })) }
                );
                const otherTabs = clone
                    .filter((t) => t.id !== saleTabId)
                    .sort((a, b) => Number(a.id) - Number(b.id));

                for (const pid of Object.keys(stockAfterMap)) {
                    let remaining = stockAfterMap[pid];
                    for (const tab of otherTabs) {
                        const item = tab.cart.find((i) => i.docId === pid);
                        if (!item) continue;
                        const oldQty = Number(item.quantity) || 0;
                        const allowed = Math.min(oldQty, remaining);
                        if (oldQty !== allowed) {
                            adjustedInfo.push(`${item.name || pid}: ${oldQty}→${allowed}`);
                            item.quantity = allowed;
                        }
                        remaining = Math.max(0, remaining - allowed);
                    }
                }
                for (const t of clone) {
                    t.cart = t.cart.filter((i) => Number(i.quantity) > 0);
                }
                persistCashierStateSync(clone, invSnapshot.id, saleTabId);
                return clone;
            });

            if (adjustedInfo.length > 0) {
                const short = adjustedInfo.slice(0, 4).join(', ');
                showNotification(
                    `Se ajustó stock en otras pestañas: ${short}${adjustedInfo.length > 4 ? '…' : ''}`,
                    'info',
                    5500
                );
            }
        } catch (reconErr) {
            console.warn('Reconciliación de pestañas fallida:', reconErr);
            updateTabById(saleTabId, () => createEmptyTab(saleTabId));
        }
    }, [patchInventoryStockLocal, pendingSales, persistCashierStateSync, showNotification, updateTabById]);

    // Confirm sale — offline-safe, idempotent, zero double-clicks, zero tab leakage
    const handleConfirmSale = async (options = {}) => {
        const { forceDiscountBsOverride = null, skipPaidLessCheck = false } = options || {};
        if (processingRef.current || isProcessingSale) return;

        const saleTabId = activeTabId;
        const tabSnapshot = tabs.find((t) => t.id === saleTabId);
        if (!tabSnapshot) return;

        const validCart = (tabSnapshot.cart || []).filter((it) => it?.docId && Number(it.quantity) > 0);
        if (validCart.length === 0) {
            showNotification('El carrito está vacío.', 'error');
            return;
        }
        if (!activeInventoryId) {
            showNotification('No hay un inventario seleccionado.', 'error');
            return;
        }
        if (!tabSnapshot.paymentMethod) {
            showNotification('Selecciona un método de pago.', 'error');
            return;
        }

        const activeInv = inventories.find((inv) => inv.id === activeInventoryId);
        if (!activeInv) {
            showNotification('El inventario seleccionado ya no existe.', 'error');
            return;
        }
        if (isWarehouseInventory(activeInv)) {
            showNotification(
                `No se pueden registrar ventas desde "${activeInv.name || 'Almacén'}" porque está configurado como Almacén. Selecciona un punto de venta o cambia su tipo en Configuración.`,
                'error',
                6000
            );
            return;
        }

        // Local stock validation (including pending queue)
        for (const item of validCart) {
            const rawStock = Number(activeInv.products?.[item.docId]?.quantity) || 0;
            const pendingQty = Number(pendingReservedMap[item.docId]) || 0;
            const avail = Math.max(0, rawStock - pendingQty);
            if (item.quantity > avail) {
                showNotification(`Stock insuficiente para "${item.name}". Disponible: ${avail}.`, 'error');
                return;
            }
        }

        const isDebtSale = tabSnapshot.paymentMethod === 'debt';
        const isMixtoSale = tabSnapshot.paymentMethod === 'mixto';
        const tabTotalsCheck = calculateCartTotals(
            validCart,
            appSettings.dolarBCV,
            appSettings.dolarParalelo,
            forceDiscountBsOverride !== null ? 0 : tabSnapshot.discountPercent,
            forceDiscountBsOverride
        );
        const tabMultiSummary = summarizePaymentLines(
            tabSnapshot.paymentLines || [],
            tabTotalsCheck.bs,
            appSettings.dolarBCV
        );

        if (isMixtoSale) {
            if (tabMultiSummary.normalized.length === 0) {
                showNotification('Ingresa los montos en el desglose de pagos (Varios métodos).', 'error');
                return;
            }
            if (!tabMultiSummary.isCovered) {
                if (!skipPaidLessCheck && tabMultiSummary.paidBs > 0 && tabMultiSummary.remainingBs > 0) {
                    const totalDiscountBs = Math.max(0, tabTotalsCheck.subtotalBs - tabMultiSummary.paidBs);
                    const pct = tabTotalsCheck.subtotalBs > 0
                        ? to2((totalDiscountBs / tabTotalsCheck.subtotalBs) * 100)
                        : 0;
                    setPaidLessConfirm({
                        source: 'mixto',
                        paidBs: tabMultiSummary.paidBs,
                        currentTotalBs: tabTotalsCheck.bs,
                        subtotalBs: tabTotalsCheck.subtotalBs,
                        diffBs: tabMultiSummary.remainingBs,
                        totalDiscountBs,
                        discountPercent: pct,
                    });
                    return;
                }
                showNotification(`Faltan ${formatBs(tabMultiSummary.remainingBs)} por cubrir. Si quedará pendiente, usa "Deuda / Fiar".`, 'error', 5500);
                return;
            }
        }

        // Si en venta simple el cajero anotó un pago menor en la calculadora, pedir confirmación para aplicar descuento real
        if (!isDebtSale && !isMixtoSale && !skipPaidLessCheck && forceDiscountBsOverride === null) {
            const preChange = calculatePaymentChange({
                totalBs: tabTotalsCheck.bs,
                bcvRate: appSettings.dolarBCV,
                tenderUsd: tabSnapshot.tenderUsd,
                tenderBs: tabSnapshot.tenderBs,
            });
            if (preChange.hasInput && preChange.status === 'remaining' && preChange.paidTotalBs > 0 && preChange.remainingBs > 0) {
                const totalDiscountBs = Math.max(0, tabTotalsCheck.subtotalBs - preChange.paidTotalBs);
                const pct = tabTotalsCheck.subtotalBs > 0
                    ? to2((totalDiscountBs / tabTotalsCheck.subtotalBs) * 100)
                    : 0;
                setPaidLessConfirm({
                    source: 'single',
                    paidBs: preChange.paidTotalBs,
                    currentTotalBs: tabTotalsCheck.bs,
                    subtotalBs: tabTotalsCheck.subtotalBs,
                    diffBs: preChange.remainingBs,
                    totalDiscountBs,
                    discountPercent: pct,
                });
                return;
            }
        }

        if (isDebtSale) {
            const dInfo = tabSnapshot.debtInfo || createEmptyDebtInfo();
            if (!String(dInfo.customerName || '').trim()) {
                showNotification('Escribe el nombre del cliente que queda debiendo.', 'error');
                return;
            }
            if (!String(dInfo.receivedBy || '').trim()) {
                showNotification('Indica quién recibió/autorizó la deuda.', 'error');
                return;
            }
            if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
                showNotification('Sin conexión: para registrar una deuda necesitas conexión a internet. Tu pestaña sigue intacta.', 'error', 6000);
                return;
            }
            if (tabMultiSummary.paidBs > tabTotalsCheck.bs + 1) {
                showNotification('El abono inicial supera el total de la venta. Si pagó completo, cóbralo como venta normal.', 'error', 5500);
                return;
            }
        }

        processingRef.current = true;
        setIsProcessingSale(true);

        try {
            const saleId = generateSaleId();
            const saleTotals = tabTotalsCheck;
            const saleChange = calculatePaymentChange({
                totalBs: saleTotals.bs,
                bcvRate: appSettings.dolarBCV,
                tenderUsd: tabSnapshot.tenderUsd,
                tenderBs: tabSnapshot.tenderBs,
            });

            const items = validCart.map((item) => {
                const unit = calculateAmounts(item.price, appSettings.dolarBCV, appSettings.dolarParalelo);
                const hasCustomBs =
                    item.customBs !== undefined &&
                    item.customBs !== null &&
                    String(item.customBs).trim() !== '';
                const unitPriceBsRounded = hasCustomBs
                    ? Math.max(0, Math.round(Number(item.customBs) || 0))
                    : Math.max(0, Math.round(unit.bs));
                const subtotalBs = Math.max(0, Math.round(unitPriceBsRounded * Number(item.quantity)));
                const subtotalUsdAdjusted = appSettings.dolarBCV > 0
                    ? to2(subtotalBs / appSettings.dolarBCV)
                    : to2(item.price * Number(item.quantity));
                const unitUsdAdjusted = appSettings.dolarBCV > 0
                    ? to2(unitPriceBsRounded / appSettings.dolarBCV)
                    : to2(unit.usdAdjusted);
                return {
                    productDocId: item.docId,
                    productId: item.id ?? null,
                    name: normalizeProductName(item.name),
                    quantity: Number(item.quantity),
                    unitPriceUSD: to2(item.price),
                    ratesUsed: { bcv: to2(appSettings.dolarBCV), paralelo: to2(appSettings.dolarParalelo) },
                    unitPriceBs: unitPriceBsRounded,
                    unitPriceUsdAdjusted: unitUsdAdjusted,
                    subtotalBs,
                    subtotalUsdAdjusted,
                };
            });

            // --- FLUJO DE DEUDA / FIAR ---
            if (isDebtSale) {
                const dInfo = tabSnapshot.debtInfo || createEmptyDebtInfo();
                const originalBaseUsd = appSettings.dolarParalelo > 0
                    ? to4(saleTotals.bs / appSettings.dolarParalelo)
                    : to4(saleTotals.baseUsd);

                await createDebtSaleInFirestore(db, {
                    saleId,
                    userId: user?.uid || null,
                    inventoryId: activeInventoryId,
                    inventoryName: activeInv.name || '',
                    customerName: dInfo.customerName,
                    customerPhone: dInfo.customerPhone || tabSnapshot.customer?.phone || '',
                    customerAddress: tabSnapshot.customer?.address || '',
                    receivedBy: dInfo.receivedBy,
                    notes: tabSnapshot.notes || '',
                    dueNote: dInfo.dueNote || '',
                    items,
                    originalBaseUsd,
                    originalTotals: saleTotals,
                    discountPercent: saleTotals.discountPercent,
                    discountBs: saleTotals.discountBs,
                    ratesUsed: { bcv: to2(appSettings.dolarBCV), paralelo: to2(appSettings.dolarParalelo) },
                    initialPayments: tabMultiSummary.normalized,
                    initialPaidBs: tabMultiSummary.paidBs,
                });

                finalizeSoldTab(saleTabId, items, activeInv, { deductLocalStock: true });
                showNotification(
                    tabMultiSummary.paidBs > 0
                        ? `Deuda registrada para ${dInfo.customerName.trim()} (con abono inicial de ${formatBs(tabMultiSummary.paidBs)}).`
                        : `Deuda registrada para ${dInfo.customerName.trim()}.`,
                    'success',
                    4500
                );
                return;
            }

            // --- FLUJO NORMAL O MULTI-PAGO ---
            let finalPaymentMethod = tabSnapshot.paymentMethod;
            let finalPayments = [];
            // Solo Pago móvil lleva número de referencia
            let finalPaymentRef = finalPaymentMethod === 'pago_movil' ? (tabSnapshot.paymentRef?.trim() || '') : '';

            if (isMixtoSale) {
                finalPayments = tabMultiSummary.normalized;
                finalPaymentMethod = tabMultiSummary.resolvedMethod || 'mixto';
                finalPaymentRef = tabMultiSummary.combinedRef || '';
            } else {
                const cur = getMethodCurrency(finalPaymentMethod);
                finalPayments = [{
                    method: finalPaymentMethod,
                    currency: cur,
                    amountUsd: cur === 'USD'
                        ? saleTotals.usdAdjusted
                        : (appSettings.dolarBCV > 0 ? to2(saleTotals.bs / appSettings.dolarBCV) : saleTotals.usdAdjusted),
                    amountBs: saleTotals.bs,
                    ref: finalPaymentRef,
                }];
            }

            const paymentDetails = saleChange.hasInput
                ? {
                    tenderUsd: saleChange.paidUsd,
                    tenderBs: saleChange.paidBs,
                    paidTotalBs: saleChange.paidTotalBs,
                    changeBs: saleChange.changeBs,
                    changeUsdInt: saleChange.changeUsdInt,
                    changeBsRest: saleChange.changeBsRest,
                    remainingBs: saleChange.remainingBs,
                }
                : null;

            const combinedNotes = [
                finalPaymentRef ? `Ref: ${finalPaymentRef}` : '',
                tabSnapshot.notes ? tabSnapshot.notes.trim() : '',
            ].filter(Boolean).join(' · ');

            const otherStockByProduct = {};
            for (const item of items) {
                const pid = item.productDocId;
                if (!pid) continue;
                otherStockByProduct[pid] = (inventories || []).reduce((acc, inv) => {
                    if (!inv || inv.id === activeInventoryId) return acc;
                    return acc + Math.max(0, Number(inv.products?.[pid]?.quantity) || 0);
                }, 0);
            }

            const saleRecord = {
                saleId,
                createdAt: Date.now(),
                soldAtISO: new Date().toISOString(),
                userId: user?.uid || null,
                inventoryId: activeInventoryId,
                inventoryName: activeInv.name || '',
                otherStockByProduct,
                customer: {
                    name: tabSnapshot.customer?.name?.trim() || '',
                    phone: tabSnapshot.customer?.phone?.trim() || '',
                    id: '',
                    address: tabSnapshot.customer?.address?.trim() || '',
                },
                notes: combinedNotes,
                paymentRef: finalPaymentRef,
                paymentMethod: finalPaymentMethod,
                payments: finalPayments,
                paymentDetails,
                discountPercent: saleTotals.discountPercent,
                discountBs: saleTotals.discountBs,
                items,
                totals: {
                    bs: saleTotals.bs,
                    subtotalBs: saleTotals.subtotalBs,
                    usdAdjusted: saleTotals.usdAdjusted,
                    baseUsd: saleTotals.baseUsd,
                    usdInt: saleTotals.usdInt,
                    bsDecimals: saleTotals.bsDecimals,
                },
                ratesUsed: { bcv: to2(appSettings.dolarBCV), paralelo: to2(appSettings.dolarParalelo) },
                summary: {
                    itemCount: items.reduce((n, i) => n + i.quantity, 0),
                    productLines: items.length,
                },
            };

            // If browser is offline, enqueue directly and free the tab immediately
            if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
                enqueueSale(user?.uid, {
                    ...saleRecord,
                    queuedOffline: true,
                    status: 'pending',
                    lastError: 'Guardada sin conexión.',
                });
                finalizeSoldTab(saleTabId, items, activeInv, { deductLocalStock: false });
                showNotification(
                    'Sin conexión: venta guardada en pendientes. Se subirá automáticamente al volver internet.',
                    'info',
                    6000
                );
                return;
            }

            try {
                await commitSaleToFirestore(db, saleRecord, { timeoutMs: 14000 });
                finalizeSoldTab(saleTabId, items, activeInv, { deductLocalStock: true });
                showNotification('Venta realizada con éxito.', 'success', 3500);
            } catch (err) {
                console.error('Error al procesar la venta:', err);
                if (isRetryableSyncError(err)) {
                    if (typeof reportConnectionIssue === 'function') {
                        reportConnectionIssue();
                    }
                    enqueueSale(user?.uid, {
                        ...saleRecord,
                        queuedOffline: true,
                        status: 'pending',
                        attempts: 1,
                        lastError: err?.message || 'Error de conexión al enviar venta.',
                        lastAttemptAt: Date.now(),
                    });
                    finalizeSoldTab(saleTabId, items, activeInv, { deductLocalStock: false });
                    showNotification(
                        'Conexión inestable: venta guardada en pendientes. Puedes seguir vendiendo, se sincronizará sola.',
                        'info',
                        6500
                    );
                } else {
                    showNotification(err?.message || 'No se pudo completar la venta.', 'error', 6000);
                }
            }
        } catch (err) {
            console.error('Error preparando venta:', err);
            setError(err?.message || 'No se pudo completar la venta.');
            showNotification(err?.message || 'No se pudo completar la venta.', 'error');
        } finally {
            processingRef.current = false;
            setIsProcessingSale(false);
        }
    };

    // Load today's sales summary (Firestore + local unsynced pending queue)
    const openTodaySummary = async () => {
        setShowTodayModal(true);
        setTodayLoading(true);
        setTodayError('');
        try {
            const startOfDay = new Date();
            startOfDay.setHours(0, 0, 0, 0);
            const startTs = Timestamp.fromDate(startOfDay);
            const sellsRef = collection(db, 'history', 'main', 'sells');
            const q = query(sellsRef, where('soldAt', '>=', startTs), orderBy('soldAt', 'desc'));
            const snap = await getDocs(q);
            const remote = snap.docs
                .map((d) => ({ id: d.id, ...d.data() }))
                .filter((s) => !s.refunded);
            setTodaySales(remote);
        } catch (err) {
            console.warn('Error cargando resumen de hoy:', err);
            setTodayError('No se pudo cargar el historial del servidor (mostrando ventas pendientes locales si hay).');
            setTodaySales([]);
        } finally {
            setTodayLoading(false);
        }
    };

    const todaySummary = useMemo(() => {
        const startOfDayMs = new Date().setHours(0, 0, 0, 0);
        const byId = new Map();
        for (const s of todaySales) {
            if (!s.refunded) byId.set(s.id, { ...s, _pending: false });
        }
        let pendingTodayCount = 0;
        for (const p of pendingSales) {
            const ts = Number(p.createdAt || p.queuedAt || 0);
            if (ts >= startOfDayMs && !byId.has(p.saleId)) {
                byId.set(p.saleId, { ...p, id: p.saleId, _pending: true });
                pendingTodayCount += 1;
            }
        }

        const list = Array.from(byId.values());
        const byMethod = {};
        const pagoMovilEntries = [];
        let totalBs = 0;
        let totalUsd = 0;
        let totalItems = 0;
        let debtSalesCount = 0;
        let debtPaymentsCount = 0;

        const formatTimeShort = (ts) => {
            try {
                const d = ts?.toDate ? ts.toDate() : new Date(ts);
                if (isNaN(d.getTime())) return '—';
                return d.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', hour12: true });
            } catch {
                return '—';
            }
        };

        const getTimeMs = (s) => {
            const raw = s.soldAt || s.soldAtISO || s.createdAt || s.queuedAt;
            if (!raw) return 0;
            if (raw.toMillis) return raw.toMillis();
            if (raw.toDate) return raw.toDate().getTime();
            const parsed = new Date(raw).getTime();
            return Number.isFinite(parsed) ? parsed : 0;
        };

        for (const s of list) {
            const bs = Number(s.totals?.bs) || 0;
            const usd = Number(s.totals?.usdAdjusted) || 0;
            const itemsCount = Number(s.summary?.itemCount) || 0;
            totalItems += itemsCount;

            if (s.paymentMethod === 'debt' || s.recordType === 'debt_sale') {
                debtSalesCount += 1;
                continue;
            }
            const isDebtPayment = s.paymentMethod === 'debt_payment' || s.recordType === 'debt_payment';
            if (isDebtPayment) {
                debtPaymentsCount += 1;
            }

            totalBs += bs;
            totalUsd += usd;

            const timeMs = getTimeMs(s);
            const timeLabel = formatTimeShort(s.soldAt || s.soldAtISO || s.createdAt || s.queuedAt);
            const customerName = s.customer?.name || '';
            const itemsSummary = isDebtPayment
                ? (s.notes || 'Abono a deuda')
                : (Array.isArray(s.items) && s.items.length > 0
                    ? s.items.slice(0, 2).map((it) => `${it.quantity}× ${it.name}`).join(', ') + (s.items.length > 2 ? ` (+${s.items.length - 2})` : '')
                    : '');

            // If detailed payments[] exist (multi-payment or debt payment), attribute each slice to its real method
            if (Array.isArray(s.payments) && s.payments.length > 0) {
                s.payments.forEach((p, idx) => {
                    const pm = p.method || 'otro';
                    const pBs = Number(p.amountBs) || 0;
                    const pUsd = Number(p.amountUsd) || 0;
                    if (!byMethod[pm]) byMethod[pm] = { count: 0, bs: 0, usd: 0 };
                    byMethod[pm].count += 1;
                    byMethod[pm].bs += pBs;
                    byMethod[pm].usd += pUsd;

                    if (pm === 'pago_movil' && pBs > 0) {
                        pagoMovilEntries.push({
                            key: `${s.id}_${idx}`,
                            saleId: s.id,
                            timeMs,
                            timeLabel,
                            ref: String(p.ref || s.paymentRef || '').trim(),
                            amountBs: pBs,
                            amountUsd: pUsd,
                            sourceLabel: isDebtPayment ? 'Abono deuda' : (s.payments.length > 1 ? 'Mixto' : 'Venta'),
                            customerName,
                            itemsSummary,
                            pending: !!s._pending,
                        });
                    }
                });
            } else {
                const m = s.paymentMethod || 'otro';
                if (!byMethod[m]) byMethod[m] = { count: 0, bs: 0, usd: 0 };
                byMethod[m].count += 1;
                byMethod[m].bs += bs;
                byMethod[m].usd += usd;

                if (m === 'pago_movil' && bs > 0) {
                    pagoMovilEntries.push({
                        key: s.id,
                        saleId: s.id,
                        timeMs,
                        timeLabel,
                        ref: String(s.paymentRef || '').trim(),
                        amountBs: bs,
                        amountUsd: usd,
                        sourceLabel: 'Venta',
                        customerName,
                        itemsSummary,
                        pending: !!s._pending,
                    });
                }
            }
        }

        pagoMovilEntries.sort((a, b) => b.timeMs - a.timeMs);
        const pagoMovilTotalBs = pagoMovilEntries.reduce((sum, e) => sum + e.amountBs, 0);

        return {
            salesCount: list.filter((s) => s.paymentMethod !== 'debt_payment' && s.recordType !== 'debt_payment').length,
            debtSalesCount,
            debtPaymentsCount,
            pendingTodayCount,
            totalBs,
            totalUsd: to2(totalUsd),
            totalItems,
            byMethod,
            pagoMovilEntries,
            pagoMovilTotalBs,
        };
    }, [todaySales, pendingSales]);

    const tabMetrics = useMemo(() => {
        const map = {};
        for (const t of tabs) {
            const itemCount = (t.cart || []).reduce((s, it) => s + (Number(it.quantity) || 0), 0);
            const hasMeta = Boolean(t.paymentRef?.trim() || t.notes?.trim() || t.customer?.name?.trim());
            const tabTotals = itemCount > 0
                ? calculateCartTotals(t.cart, appSettings.dolarBCV, appSettings.dolarParalelo, t.discountPercent)
                : null;
            map[t.id] = { itemCount, hasMeta, bs: tabTotals?.bs || 0 };
        }
        return map;
    }, [tabs, appSettings.dolarBCV, appSettings.dolarParalelo]);

    const openTabsCount = useMemo(
        () => Object.values(tabMetrics).filter((m) => m.itemCount > 0).length,
        [tabMetrics]
    );

    const hasAnyCustomerInfo = Boolean(
        activeCustomer.name?.trim() || activeCustomer.phone?.trim() || activeCustomer.address?.trim()
    );

    return (
        <>
            {notification.message && (
                <div
                    className={`app-toast app-toast-fixed ${notification.type}`}
                    data-icon={
                        notification.type === 'success'
                            ? '✓'
                            : notification.type === 'error'
                                ? '✕'
                                : 'ℹ'
                    }
                    role="status"
                    aria-live="polite"
                >
                    {notification.message}
                </div>
            )}

            <section className="cashier-container">
                <article>
                    <header>
                        <div className="cashier-header">
                            <div className="header-left">
                                <h2 style={{ margin: 0 }}>Ventas</h2>
                                {openTabsCount > 1 && (
                                    <span className="open-tabs-chip" title="Pestañas con productos cargados">
                                        {openTabsCount} activas
                                    </span>
                                )}
                            </div>

                            {/* 9 pestañas fijas con badges visuales para evitar olvidos */}
                            <div className="tabs-row" role="tablist" aria-label="Pestañas de ventas">
                                {tabs.map((t) => {
                                    const meta = tabMetrics[t.id] || { itemCount: 0, hasMeta: false, bs: 0 };
                                    const hasItems = meta.itemCount > 0;
                                    const tooltip = hasItems
                                        ? `Pestaña ${t.name}: ${meta.itemCount} ítem(s) · ${formatBs(meta.bs)}`
                                        : `Pestaña ${t.name} (vacía) — Atajo Alt+${t.name}`;
                                    return (
                                        <button
                                            key={t.id}
                                            type="button"
                                            role="tab"
                                            aria-selected={t.id === activeTabId}
                                            className={`tab-btn${t.id === activeTabId ? ' active' : ''}${hasItems ? ' has-items' : ''}${!hasItems && meta.hasMeta ? ' has-note' : ''}`}
                                            onClick={() => setActiveTabId(t.id)}
                                            title={tooltip}
                                        >
                                            <span>{t.name}</span>
                                            {hasItems && (
                                                <span className="tab-badge" aria-label={`${meta.itemCount} productos`}>
                                                    {meta.itemCount > 99 ? '99+' : meta.itemCount}
                                                </span>
                                            )}
                                        </button>
                                    );
                                })}
                            </div>

                            <div className="right-controls">
                                <div className="inventory-selector-wrapper">
                                    <label htmlFor="main-inventory-select">Inventario:</label>
                                        <select
                                            id="main-inventory-select"
                                            className={`app-inventory-selector${isActiveWarehouse ? ' is-warehouse-selected' : ''}`}
                                            value={activeInventoryId || ''}
                                            onChange={(e) => handleInventoryChange(e.target.value)}
                                            disabled={loading}
                                        >
                                            {inventories.length === 0 && <option>Cargando...</option>}
                                            {inventories.map((inv) => (
                                                <option key={inv.id} value={inv.id}>
                                                    {inv.name}{isWarehouseInventory(inv) ? ' (Almacén)' : ''}
                                                </option>
                                            ))}
                                        </select>
                                </div>

                                <button
                                    type="button"
                                    className="today-btn"
                                    title="Ver resumen de ventas de hoy"
                                    onClick={openTodaySummary}
                                >
                                    Hoy
                                </button>

                                <button
                                    type="button"
                                    className="settings-btn"
                                    title="Preferencias"
                                    onClick={() => setShowPreferences(true)}
                                >
                                    <span aria-hidden="true">⚙</span>
                                </button>
                            </div>
                        </div>
                    </header>

                    {loading && <p>Cargando productos...</p>}
                    {error && <p style={{ color: 'var(--pico-color-red-500)' }}>{error}</p>}

                    {!loading && !error && (
                        <>
                            {isActiveWarehouse && (
                                <div className="cashier-warehouse-banner" role="alert">
                                    <div className="cashier-warehouse-banner-copy">
                                        <strong>
                                            ⚠ Ventas bloqueadas · &ldquo;{activeInventory?.name || 'Almacén'}&rdquo; es un Almacén
                                        </strong>
                                        <span>
                                            Desde un almacén solo se puede consultar stock o hacer transferencias. Elige un punto de venta
                                            o cambia el tipo de inventario en <strong>Configuración</strong>.
                                        </span>
                                    </div>
                                    {primaryPosInventory && (
                                        <button
                                            type="button"
                                            className="cashier-warehouse-switch-btn"
                                            onClick={() => handleInventoryChange(primaryPosInventory.id)}
                                        >
                                            Cambiar a {primaryPosInventory.name}
                                        </button>
                                    )}
                                </div>
                            )}

                            <figure className="cart-area">
                                <div className="cart-top-bar">
                                    <span className="cart-tab-label">
                                        Pestaña {activeTabId}
                                        {cart.length > 0 && ` · ${cart.reduce((s, i) => s + i.quantity, 0)} ítem(s)`}
                                    </span>
                                    <div className="cart-top-actions">
                                        <button
                                            type="button"
                                            className="cart-quick-add-btn"
                                            onClick={() => setIsModalOpen(true)}
                                            title="Buscar y añadir producto (F2)"
                                        >
                                            + Añadir producto <kbd>F2</kbd>
                                        </button>
                                        {cart.length > 0 && (
                                            <button
                                                type="button"
                                                className="cart-clear-btn"
                                                onClick={() => setShowClearCartConfirm(true)}
                                            >
                                                Vaciar
                                            </button>
                                        )}
                                    </div>
                                </div>

                                <div className="cart-header-row">
                                    <div>Producto</div>
                                    <div>Precio</div>
                                    <div>Cant.</div>
                                    <div>Subtotal</div>
                                    <div></div>
                                </div>

                                <div className="cart-body">
                                    {cart.length === 0 && (
                                        <div className="cart-empty">
                                            Añade productos con el botón <strong>+</strong> o presiona <kbd>F2</kbd> para empezar una venta.
                                        </div>
                                    )}
                                    {cart.map((item) => {
                                        const unitCalc = calculateAmounts(item.price, appSettings.dolarBCV, appSettings.dolarParalelo);
                                        const hasCustomBs =
                                            item.customBs !== undefined &&
                                            item.customBs !== null &&
                                            String(item.customBs).trim() !== '';
                                        const unitPriceBsRounded = hasCustomBs
                                            ? Math.max(0, Math.round(Number(item.customBs) || 0))
                                            : Math.max(0, Math.round(unitCalc.bs));
                                        const unitUsdDisplay = hasCustomBs && appSettings.dolarBCV > 0
                                            ? to2(unitPriceBsRounded / appSettings.dolarBCV)
                                            : to2(unitCalc.usdAdjusted);
                                        const subtotalBsRounded = Math.max(0, Math.round(unitPriceBsRounded * (Number(item.quantity) || 0)));
                                        const subtotalUsdDisplay = appSettings.dolarBCV > 0
                                            ? to2(subtotalBsRounded / appSettings.dolarBCV)
                                            : to2(item.price * (Number(item.quantity) || 0));

                                        const priceKey = `${activeTabId}:${item.docId}`;
                                        const qtyKey = `${activeTabId}:${item.docId}`;
                                        const reserved = getReservedDetails(item.docId);
                                        const available = Math.max(0, getAvailableForProduct(item.docId, item.quantity));
                                        const detailStr = reserved.details.map((d) => `pestaña ${d.tabId}: ${d.qty}`).join(', ');

                                        return (
                                            <div className="cart-row" key={item.docId}>
                                                <div className="cart-cell product" data-label="Producto">
                                                    {(item.thumbnailWebp || item.thumbnail || item.image) && (
                                                        <button
                                                            type="button"
                                                            className="cart-thumb-btn"
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                setViewerSrc(item.thumbnailWebp || item.thumbnail || item.image);
                                                                setViewerOpen(true);
                                                            }}
                                                            aria-label={`Ver imagen de ${item.name}`}
                                                        >
                                                            <img className="cart-thumb" src={item.thumbnailWebp || item.thumbnail || item.image} alt={item.name} />
                                                        </button>
                                                    )}
                                                    <div className="cart-product-text">
                                                        <span className="cart-name">{normalizeProductName(item.name)}</span>
                                                        {item.customPrice && (
                                                            <small style={{ color: 'var(--c-accent)' }}>Precio personalizado</small>
                                                        )}
                                                    </div>
                                                </div>

                                                <div className="cart-cell price" data-label="Precio">
                                                    <div className="unit-price-row">
                                                        <label className="unit-price-editor">
                                                            <input
                                                                type="text"
                                                                inputMode="decimal"
                                                                pattern="[0-9.,]*"
                                                                value={
                                                                    priceEditMap[priceKey] ??
                                                                    String(unitUsdDisplay)
                                                                }
                                                                onChange={(e) =>
                                                                    setPriceEditMap((prev) => ({ ...prev, [priceKey]: e.target.value }))
                                                                }
                                                                onBlur={() => commitPriceEdit(item.docId)}
                                                                onKeyDown={(e) => {
                                                                    if (e.key === 'Enter') {
                                                                        e.currentTarget.blur();
                                                                    } else if (e.key === 'Escape') {
                                                                        setPriceEditMap((prev) => {
                                                                            const next = { ...prev };
                                                                            delete next[priceKey];
                                                                            return next;
                                                                        });
                                                                    }
                                                                }}
                                                                aria-label={`Precio unitario USD ajustado de ${item.name}`}
                                                            />
                                                            <span className="suffix">USD</span>
                                                            {item.customPrice && (
                                                                <button
                                                                    type="button"
                                                                    className="reset-price-btn"
                                                                    onClick={() => resetUnitPrice(item.docId)}
                                                                    title="Restaurar precio original"
                                                                >
                                                                    ↺
                                                                </button>
                                                            )}
                                                        </label>
                                                    </div>
                                                    <label className="unit-price-editor is-bs-editor">
                                                        <input
                                                            type="text"
                                                            inputMode="numeric"
                                                            pattern="[0-9]*"
                                                            value={
                                                                bsPriceEditMap[priceKey] ??
                                                                String(unitPriceBsRounded)
                                                            }
                                                            onChange={(e) => {
                                                                const digits = e.target.value.replace(/[^\d]/g, '');
                                                                setBsPriceEditMap((prev) => ({ ...prev, [priceKey]: digits }));
                                                            }}
                                                            onFocus={(e) => e.target.select()}
                                                            onBlur={() => commitBsPriceEdit(item.docId)}
                                                            onKeyDown={(e) => {
                                                                if (e.key === 'Enter') {
                                                                    e.currentTarget.blur();
                                                                } else if (e.key === 'Escape') {
                                                                    setBsPriceEditMap((prev) => {
                                                                        const next = { ...prev };
                                                                        delete next[priceKey];
                                                                        return next;
                                                                    });
                                                                }
                                                            }}
                                                            aria-label={`Precio unitario en bolívares de ${item.name}`}
                                                        />
                                                        <span className="suffix">Bs.</span>
                                                    </label>
                                                </div>

                                                <div className="cart-cell quantity" data-label="Cant.">
                                                    <div className="qty-control" role="group" aria-label={`Cantidad de ${item.name}`}>
                                                        <QtyButton
                                                            variant="minus"
                                                            onClick={() => decrementQuantity(item.docId)}
                                                            ariaLabel={`Restar 1 a ${item.name}`}
                                                            disabled={item.quantity <= 1}
                                                        />
                                                        <input
                                                            type="text"
                                                            inputMode="numeric"
                                                            className="qty-direct-input"
                                                            aria-label={`Cantidad directa de ${item.name}`}
                                                            value={qtyEditMap[qtyKey] ?? String(item.quantity)}
                                                            onChange={(e) => {
                                                                const digits = e.target.value.replace(/[^\d]/g, '');
                                                                setQtyEditMap((prev) => ({ ...prev, [qtyKey]: digits }));
                                                            }}
                                                            onFocus={(e) => e.target.select()}
                                                            onBlur={() => commitQtyEdit(item.docId)}
                                                            onKeyDown={(e) => {
                                                                if (e.key === 'Enter') e.currentTarget.blur();
                                                                else if (e.key === 'Escape') {
                                                                    setQtyEditMap((prev) => {
                                                                        const next = { ...prev };
                                                                        delete next[qtyKey];
                                                                        return next;
                                                                    });
                                                                    e.currentTarget.blur();
                                                                }
                                                            }}
                                                        />
                                                        <QtyButton
                                                            variant="plus"
                                                            onClick={() => incrementQuantity(item.docId)}
                                                            ariaLabel={`Sumar 1 a ${item.name}`}
                                                            disabled={available <= 0}
                                                        />
                                                    </div>
                                                    <small className="stock-hint">
                                                        <strong>Stock: {available}</strong>
                                                        {reserved.total > 0 && (
                                                            <>
                                                                <br />
                                                                <span className="stock-reserved">
                                                                    Otras pestañas: {reserved.total} ({detailStr})
                                                                </span>
                                                            </>
                                                        )}
                                                        {reserved.pendingQty > 0 && (
                                                            <>
                                                                <br />
                                                                <span className="stock-reserved stock-pending-tag">
                                                                    En cola offline: {reserved.pendingQty}
                                                                </span>
                                                            </>
                                                        )}
                                                    </small>
                                                </div>

                                                <div className="cart-cell subtotal" data-label="Subtotal">
                                                    <span>{formatBs(subtotalBsRounded)}</span>
                                                    <small>≈ {formatUSD(subtotalUsdDisplay)}</small>
                                                </div>

                                                <div className="cart-cell remove">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleRemoveProductFromCart(item.docId)}
                                                        className="remove-btn"
                                                        aria-label={`Eliminar ${item.name}`}
                                                    >
                                                        &times;
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>

                                {/* Nuevo bloque de Totales y Descuento flexible */}
                                {cart.length > 0 && (
                                    <div className="cart-footer totals-card">
                                        <div className="totals-hero">
                                            <div className="totals-main-col">
                                                <span className="totals-eyebrow">Total a cobrar</span>
                                                <div className="totals-bs-big">{formatBs(totals.bs)}</div>
                                                {totals.discountBs > 0 && (
                                                    <div className="totals-discount-note">
                                                        Antes {formatBs(totals.subtotalBs)} · Descuento -{totals.discountPercent}% (-{formatBs(totals.discountBs)})
                                                    </div>
                                                )}
                                            </div>

                                            <div className="totals-equivalents">
                                                <div className="totals-eq-box">
                                                    <span>USD (BCV)</span>
                                                    <strong>{formatUSD(totals.usdAdjusted)}</strong>
                                                </div>
                                                <div className="totals-eq-box highlight">
                                                    <span>Billetes + Bs</span>
                                                    <strong>{formatSplitUsdBs(totals.usdInt, totals.bsDecimals)}</strong>
                                                </div>
                                            </div>
                                        </div>

                                        {/* Descuento flexible opcional (útil al recibir divisa en ventas medianas/grandes) */}
                                        <div className="discount-bar">
                                            <span className="discount-label">Descuento opcional:</span>
                                            <div className="discount-chips">
                                                {QUICK_DISCOUNTS.map((pct) => (
                                                    <button
                                                        key={pct}
                                                        type="button"
                                                        className={`discount-chip${activeDiscountPercent === pct ? ' is-active' : ''}`}
                                                        onClick={() => {
                                                            setCustomDiscountInput('');
                                                            updateActiveTab({ discountPercent: pct });
                                                        }}
                                                    >
                                                        {pct === 0 ? 'Sin desc.' : `-${pct}%`}
                                                    </button>
                                                ))}
                                                <label className="discount-custom">
                                                    <input
                                                        type="text"
                                                        inputMode="decimal"
                                                        placeholder="Otro"
                                                        value={customDiscountInput}
                                                        onChange={(e) => {
                                                            const raw = e.target.value.replace(/[^0-9.,]/g, '');
                                                            setCustomDiscountInput(raw);
                                                            const val = parseFloat(raw.replace(',', '.'));
                                                            if (raw === '') {
                                                                updateActiveTab({ discountPercent: 0 });
                                                            } else if (Number.isFinite(val)) {
                                                                updateActiveTab({ discountPercent: Math.min(50, Math.max(0, val)) });
                                                            }
                                                        }}
                                                    />
                                                    <span>%</span>
                                                </label>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </figure>

                            {/* Panel de Pago, Referencia y Calculadora de Vuelto (sin cédula ni libreta masiva) */}
                            <section className="checkout-panel" aria-label="Pago y cambio">
                                <div className="checkout-grid">
                                    {/* Columna 1: Método de pago + Referencia/Notas */}
                                    <div className="checkout-card">
                                        <h3>Método de pago</h3>
                                        <div className="payment-method-chips" role="radiogroup" aria-label="Método de pago">
                                            {PAYMENT_METHODS.map((pm) => (
                                                <button
                                                    key={pm.id}
                                                    type="button"
                                                    role="radio"
                                                    aria-checked={activePaymentMethod === pm.id}
                                                    className={`pm-chip${activePaymentMethod === pm.id ? ' is-selected' : ''}${pm.id === 'debt' ? ' is-debt-chip' : ''}`}
                                                    onClick={() => handleSelectPaymentMethod(pm.id)}
                                                >
                                                    {pm.label}
                                                </button>
                                            ))}
                                        </div>

                                        {activePaymentMethod === 'mixto' && (
                                            <MultiPaymentEditor
                                                lines={activePaymentLines}
                                                onChange={(nextLines) => updateActiveTab({ paymentLines: nextLines })}
                                                totalBs={totals.bs}
                                                bcvRate={appSettings.dolarBCV}
                                                allowPartial={false}
                                                title="Pagar en partes (2 o más métodos)"
                                            />
                                        )}

                                        {activePaymentMethod === 'debt' && (
                                            <div className="debt-checkout-box">
                                                <div className="debt-checkout-heading">
                                                    <strong>Datos de la deuda</strong>
                                                    <small>
                                                        Se descontará el stock y el saldo ({formatUSD(totals.usdAdjusted)} · {formatBs(totals.bs)}) se actualizará automáticamente si cambia la tasa del día.
                                                    </small>
                                                </div>

                                                <div className="debt-checkout-grid">
                                                    <label>
                                                        <span>Cliente / Deudor *</span>
                                                        <input
                                                            type="text"
                                                            list="existing-debtors-datalist"
                                                            placeholder="Nombre del cliente"
                                                            value={activeDebtInfo.customerName ?? ''}
                                                            onChange={(e) => {
                                                                const val = e.target.value;
                                                                const match = existingDebtorNames.find((d) => d.name.toLowerCase() === val.trim().toLowerCase());
                                                                updateActiveTab((t) => ({
                                                                    ...t,
                                                                    debtInfo: {
                                                                        ...(t.debtInfo || createEmptyDebtInfo()),
                                                                        customerName: val,
                                                                        customerPhone: match?.phone && !t.debtInfo?.customerPhone ? match.phone : (t.debtInfo?.customerPhone || ''),
                                                                    },
                                                                }));
                                                            }}
                                                        />
                                                        <datalist id="existing-debtors-datalist">
                                                            {existingDebtorNames.map((d) => (
                                                                <option key={d.name} value={d.name} />
                                                            ))}
                                                        </datalist>
                                                    </label>

                                                    <label>
                                                        <span>Recibido / Autorizado por *</span>
                                                        <input
                                                            type="text"
                                                            placeholder="¿Quién anota la deuda?"
                                                            value={activeDebtInfo.receivedBy ?? ''}
                                                            onChange={(e) =>
                                                                updateActiveTab((t) => ({
                                                                    ...t,
                                                                    debtInfo: { ...(t.debtInfo || createEmptyDebtInfo()), receivedBy: e.target.value },
                                                                }))
                                                            }
                                                        />
                                                    </label>

                                                    <label>
                                                        <span>Teléfono (opcional)</span>
                                                        <input
                                                            type="tel"
                                                            inputMode="tel"
                                                            placeholder="0412-1234567"
                                                            value={activeDebtInfo.customerPhone ?? ''}
                                                            onChange={(e) =>
                                                                updateActiveTab((t) => ({
                                                                    ...t,
                                                                    debtInfo: { ...(t.debtInfo || createEmptyDebtInfo()), customerPhone: e.target.value },
                                                                }))
                                                            }
                                                        />
                                                    </label>

                                                    <label>
                                                        <span>Acuerdo / Fecha (opcional)</span>
                                                        <input
                                                            type="text"
                                                            placeholder="Ej. Paga el viernes"
                                                            value={activeDebtInfo.dueNote ?? ''}
                                                            onChange={(e) =>
                                                                updateActiveTab((t) => ({
                                                                    ...t,
                                                                    debtInfo: { ...(t.debtInfo || createEmptyDebtInfo()), dueNote: e.target.value },
                                                                }))
                                                            }
                                                        />
                                                    </label>
                                                </div>

                                                <MultiPaymentEditor
                                                    lines={activePaymentLines}
                                                    onChange={(nextLines) => updateActiveTab({ paymentLines: nextLines })}
                                                    totalBs={totals.bs}
                                                    bcvRate={appSettings.dolarBCV}
                                                    allowPartial={true}
                                                    title="Abono inicial hoy (opcional — deja en 0 si fía todo)"
                                                />
                                            </div>
                                        )}

                                        {activePaymentMethod === 'pago_movil' && (
                                            <div className="checkout-notes-grid">
                                                <label>
                                                    <span>Ref. / Código (Pago móvil)</span>
                                                    <input
                                                        type="text"
                                                        placeholder="Ej. 1234"
                                                        value={activePaymentRef ?? ''}
                                                        onChange={(e) => updateActiveTab({ paymentRef: e.target.value })}
                                                        autoComplete="off"
                                                    />
                                                </label>
                                                <label>
                                                    <span>Notas de la venta</span>
                                                    <input
                                                        type="text"
                                                        placeholder="Observación rápida (opcional)"
                                                        value={activeNotes ?? ''}
                                                        onChange={(e) => updateActiveTab({ notes: e.target.value })}
                                                        autoComplete="off"
                                                    />
                                                </label>
                                            </div>
                                        )}

                                        {activePaymentMethod !== 'pago_movil' && (
                                            <label>
                                                <span>Notas de la venta (opcional)</span>
                                                <input
                                                    type="text"
                                                    placeholder="Observación rápida"
                                                    value={activeNotes ?? ''}
                                                    onChange={(e) => updateActiveTab({ notes: e.target.value })}
                                                    autoComplete="off"
                                                />
                                            </label>
                                        )}

                                        {/* Datos de cliente opcionales (colapsados por defecto) */}
                                        <div className="optional-customer-wrap">
                                            <button
                                                type="button"
                                                className="optional-customer-toggle"
                                                onClick={() => setShowCustomerFields((v) => !v)}
                                                aria-expanded={showCustomerFields || hasAnyCustomerInfo}
                                            >
                                                <span>
                                                    {showCustomerFields || hasAnyCustomerInfo ? '−' : '+'} Datos del cliente (opcional)
                                                    {hasAnyCustomerInfo && !showCustomerFields ? ` · ${activeCustomer.name || activeCustomer.phone}` : ''}
                                                </span>
                                            </button>

                                            {(showCustomerFields || hasAnyCustomerInfo) && (
                                                <div className="optional-customer-fields">
                                                    <label>
                                                        <span>Nombre</span>
                                                        <input
                                                            type="text"
                                                            placeholder="Nombre del cliente"
                                                            value={activeCustomer.name ?? ''}
                                                            onChange={(e) =>
                                                                updateActiveTab((t) => ({
                                                                    ...t,
                                                                    customer: { ...t.customer, name: e.target.value },
                                                                }))
                                                            }
                                                        />
                                                    </label>
                                                    <label>
                                                        <span>Teléfono</span>
                                                        <input
                                                            type="tel"
                                                            inputMode="tel"
                                                            placeholder="0412-1234567"
                                                            value={activeCustomer.phone ?? ''}
                                                            onChange={(e) =>
                                                                updateActiveTab((t) => ({
                                                                    ...t,
                                                                    customer: { ...t.customer, phone: e.target.value },
                                                                }))
                                                            }
                                                        />
                                                    </label>
                                                    <label className="span-2">
                                                        <span>Dirección</span>
                                                        <input
                                                            type="text"
                                                            placeholder="Dirección o referencia"
                                                            value={activeCustomer.address ?? ''}
                                                            onChange={(e) =>
                                                                updateActiveTab((t) => ({
                                                                    ...t,
                                                                    customer: { ...t.customer, address: e.target.value },
                                                                }))
                                                            }
                                                        />
                                                    </label>
                                                </div>
                                            )}
                                        </div>
                                    </div>

                                    {/* Columna 2: Calculadora de Vuelto (solo en pago simple) + Confirmar Venta */}
                                    <div className="checkout-card change-card">
                                        {activePaymentMethod === 'mixto' || activePaymentMethod === 'debt' ? (
                                            <div className="change-multi-summary">
                                                <h3>{activePaymentMethod === 'debt' ? 'Resumen de la deuda' : 'Resumen del pago en partes'}</h3>
                                                <div className="change-summary-rows">
                                                    <div>
                                                        <span>Total de la venta</span>
                                                        <strong>{formatBs(totals.bs)}</strong>
                                                    </div>
                                                    <div>
                                                        <span>{activePaymentMethod === 'debt' ? 'Abono inicial hoy' : 'Total recibido'}</span>
                                                        <strong>{formatBs(multiPaySummary.paidBs)}</strong>
                                                    </div>
                                                    {activePaymentMethod === 'debt' ? (
                                                        <div>
                                                            <span>Queda debiendo</span>
                                                            <strong>{formatBs(Math.max(0, totals.bs - multiPaySummary.paidBs))}</strong>
                                                        </div>
                                                    ) : multiPaySummary.changeBs > 0 ? (
                                                        <div>
                                                            <span>Vuelto a entregar</span>
                                                            <strong>{formatBs(multiPaySummary.changeBs)}</strong>
                                                        </div>
                                                    ) : multiPaySummary.remainingBs > 0 ? (
                                                        <div>
                                                            <span>Falta por cubrir</span>
                                                            <strong>{formatBs(multiPaySummary.remainingBs)}</strong>
                                                        </div>
                                                    ) : null}
                                                </div>
                                                <small className="change-hint">
                                                    {activePaymentMethod === 'debt'
                                                        ? 'Los montos se controlan directamente en el desglose de abono a la izquierda.'
                                                        : 'Los montos y el vuelto se calculan directamente en el desglose de Varios (2+) a la izquierda.'}
                                                </small>
                                            </div>
                                        ) : (
                                            <>
                                                <div className="change-card-header">
                                                    <div>
                                                        <h3>Calculadora de pago / vuelto</h3>
                                                        {appSettings.dolarBCV > 0 && (
                                                            <small className="change-rate-tag">
                                                                Tasa BCV: {appSettings.dolarBCV.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Bs.
                                                            </small>
                                                        )}
                                                    </div>
                                                    {(activeTenderUsd || activeTenderBs) && (
                                                        <button
                                                            type="button"
                                                            className="change-clear-btn"
                                                            onClick={() => updateActiveTab({ tenderUsd: '', tenderBs: '' })}
                                                        >
                                                            Limpiar
                                                        </button>
                                                    )}
                                                </div>

                                                <div className="change-inputs">
                                                    <label>
                                                        <span>Cliente entrega ($)</span>
                                                        <div className="currency-input-wrap">
                                                            <span className="prefix">$</span>
                                                            <input
                                                                type="text"
                                                                inputMode="decimal"
                                                                placeholder="0"
                                                                value={activeTenderUsd ?? ''}
                                                                onChange={(e) => {
                                                                    const clean = e.target.value.replace(/[^0-9.,]/g, '');
                                                                    updateActiveTab({ tenderUsd: clean });
                                                                }}
                                                            />
                                                        </div>
                                                    </label>
                                                    <label>
                                                        <span>Cliente entrega (Bs.)</span>
                                                        <div className="currency-input-wrap">
                                                            <input
                                                                type="text"
                                                                inputMode="decimal"
                                                                placeholder="0"
                                                                value={activeTenderBs ?? ''}
                                                                onChange={(e) => {
                                                                    const clean = e.target.value.replace(/[^0-9.,]/g, '');
                                                                    updateActiveTab({ tenderBs: clean });
                                                                }}
                                                            />
                                                            <span className="suffix">Bs.</span>
                                                        </div>
                                                    </label>
                                                </div>

                                                {cart.length > 0 && changeInfo.hasInput && (
                                                    <div className={`change-result is-${changeInfo.status}`}>
                                                        {changeInfo.status === 'exact' && (
                                                            <div className="change-result-main">
                                                                <span>Pago exacto</span>
                                                                <strong>0 Bs. ✓</strong>
                                                            </div>
                                                        )}

                                                        {changeInfo.status === 'remaining' && (
                                                            <>
                                                                <div className="change-result-main">
                                                                    <span>Falta por cobrar</span>
                                                                    <strong>{formatBs(changeInfo.remainingBs)}</strong>
                                                                </div>
                                                                <div className="change-result-sub">
                                                                    En billetes + Bs:{' '}
                                                                    <strong>{formatSplitUsdBs(changeInfo.remainingUsdInt, changeInfo.remainingBsRest)}</strong>
                                                                    {' '}({formatUSD(changeInfo.remainingUsdExact)})
                                                                </div>
                                                                <div className="change-result-math">
                                                                    Total {formatBs(totals.bs)} − Entregado {formatBs(changeInfo.paidTotalBs)} = {formatBs(changeInfo.remainingBs)}
                                                                    {changeInfo.remainingUsdInt > 0 && ` ($${changeInfo.remainingUsdInt} = ${formatBs(changeInfo.remainingUsdIntBs)})`}
                                                                </div>
                                                            </>
                                                        )}

                                                        {changeInfo.status === 'change' && (
                                                            <>
                                                                <div className="change-result-main">
                                                                    <span>Vuelto a entregar</span>
                                                                    <strong>{formatSplitUsdBs(changeInfo.changeUsdInt, changeInfo.changeBsRest)}</strong>
                                                                </div>
                                                                <div className="change-result-sub">
                                                                    Todo en Bs: <strong>{formatBs(changeInfo.changeBs)}</strong>
                                                                    {' '}({formatUSD(changeInfo.changeUsdExact)})
                                                                </div>
                                                                <div className="change-result-math">
                                                                    Entregado {formatBs(changeInfo.paidTotalBs)} − Total {formatBs(totals.bs)} = {formatBs(changeInfo.changeBs)}
                                                                    {changeInfo.changeUsdInt > 0 && ` ($${changeInfo.changeUsdInt} = ${formatBs(changeInfo.changeUsdIntBs)} + ${formatBs(changeInfo.changeBsRest)})`}
                                                                </div>
                                                            </>
                                                        )}
                                                    </div>
                                                )}

                                                {cart.length > 0 && !changeInfo.hasInput && (
                                                    <div className="change-hint">
                                                        Escribe cuánto entrega el cliente en billetes <strong>$</strong> o en <strong>Bs.</strong> para ver el vuelto exacto sin centavos.
                                                    </div>
                                                )}
                                            </>
                                        )}

                                        <div className="confirm-action-area">
                                            <button
                                                type="button"
                                                className={`confirm-btn confirm-btn-full${activePaymentMethod === 'debt' ? ' is-debt-confirm' : ''}`}
                                                onClick={() => handleConfirmSale()}
                                                disabled={
                                                    isActiveWarehouse ||
                                                    cart.length === 0 ||
                                                    isProcessingSale ||
                                                    !activePaymentMethod ||
                                                    (activePaymentMethod === 'mixto' && multiPaySummary.paidBs <= 0)
                                                }
                                                aria-busy={isProcessingSale}
                                                title={
                                                    isActiveWarehouse
                                                        ? 'No se puede vender desde un almacén'
                                                        : !activePaymentMethod
                                                            ? 'Selecciona un método de pago para confirmar'
                                                            : ''
                                                }
                                            >
                                                {isActiveWarehouse
                                                    ? 'Almacén: ventas bloqueadas'
                                                    : isProcessingSale
                                                        ? 'Procesando…'
                                                    : cart.length === 0
                                                        ? 'Añade productos para vender'
                                                        : !activePaymentMethod
                                                            ? 'Selecciona método de pago'
                                                            : activePaymentMethod === 'debt'
                                                                ? (multiPaySummary.paidBs > 0
                                                                    ? `Registrar Deuda (Abona ${formatBs(multiPaySummary.paidBs)})`
                                                                    : `Registrar Deuda (${formatBs(totals.bs)})`)
                                                                : activePaymentMethod === 'mixto' && multiPaySummary.paidBs <= 0
                                                                    ? 'Ingresa los montos pagados'
                                                                    : activePaymentMethod === 'mixto' && !multiPaySummary.isCovered
                                                                        ? `Confirmar en ${formatBs(multiPaySummary.paidBs)} (faltan ${formatBs(multiPaySummary.remainingBs)})`
                                                                        : !isOnline
                                                                            ? `Guardar venta offline (${formatBs(totals.bs)})`
                                                                            : `Confirmar Venta (${formatBs(totals.bs)})`}
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            </section>
                        </>
                    )}
                </article>
            </section>

            {/* Confirmar vaciar pestaña */}
            {showClearCartConfirm && (
                <div className="modal-backdrop" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowClearCartConfirm(false); }}>
                    <div className="modal-card">
                        <h3>¿Vaciar pestaña {activeTabId}?</h3>
                        <p>Se quitarán los productos y datos cargados en esta pestaña. Las demás pestañas no se verán afectadas.</p>
                        <div className="modal-actions">
                            <button type="button" className="outline secondary" onClick={() => setShowClearCartConfirm(false)}>Cancelar</button>
                            <button
                                type="button"
                                className="confirm-btn danger-confirm-btn"
                                onClick={() => {
                                    updateTabById(activeTabId, () => createEmptyTab(activeTabId));
                                    setShowClearCartConfirm(false);
                                    showNotification(`Pestaña ${activeTabId} vaciada.`, 'info', 2500);
                                }}
                            >
                                Sí, vaciar
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Confirmar descuento automático cuando el cliente pagó menos del total */}
            {paidLessConfirm && (
                <div className="modal-backdrop" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setPaidLessConfirm(null); }}>
                    <div className="modal-card paid-less-modal-card">
                        <h3>El cliente pagó menos del total</h3>
                        <p>
                            El total actual era <strong>{formatBs(paidLessConfirm.currentTotalBs)}</strong> y registraste que entregó{' '}
                            <strong>{formatBs(paidLessConfirm.paidBs)}</strong> (diferencia de{' '}
                            <strong>-{formatBs(paidLessConfirm.diffBs)}</strong>).
                        </p>
                        <div className="paid-less-highlight">
                            ¿Aplicar un descuento real del <strong>{paidLessConfirm.discountPercent}%</strong> (-{formatBs(paidLessConfirm.totalDiscountBs)}) para registrar la venta exactamente en{' '}
                            <strong>{formatBs(paidLessConfirm.paidBs)}</strong>?
                        </div>
                        <div className="modal-actions paid-less-actions">
                            <button type="button" className="outline secondary" onClick={() => setPaidLessConfirm(null)}>
                                Cancelar
                            </button>
                            {paidLessConfirm.source === 'single' && (
                                <button
                                    type="button"
                                    className="outline secondary"
                                    onClick={() => {
                                        setPaidLessConfirm(null);
                                        handleConfirmSale({ skipPaidLessCheck: true });
                                    }}
                                >
                                    Cobrar {formatBs(paidLessConfirm.currentTotalBs)} sin ajustar
                                </button>
                            )}
                            <button
                                type="button"
                                className="confirm-btn"
                                onClick={() => {
                                    const discBs = paidLessConfirm.totalDiscountBs;
                                    setPaidLessConfirm(null);
                                    handleConfirmSale({ forceDiscountBsOverride: discBs, skipPaidLessCheck: true });
                                }}
                            >
                                Sí, aplicar -{paidLessConfirm.discountPercent}% y cobrar {formatBs(paidLessConfirm.paidBs)}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Resumen de ventas de hoy + Pago Móvil del Día */}
            {showTodayModal && (
                <div className="modal-backdrop" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowTodayModal(false); }}>
                    <div className="modal-card today-modal-card">
                        <div className="today-modal-header">
                            <div>
                                <h3>Resumen de Hoy</h3>
                                <p>
                                    {new Date().toLocaleDateString('es-VE', { weekday: 'long', day: '2-digit', month: 'long' })}
                                    {todaySummary.pendingTodayCount > 0 && ` · incluye ${todaySummary.pendingTodayCount} pendiente(s) local`}
                                </p>
                            </div>
                            <button type="button" className="today-close-x" onClick={() => setShowTodayModal(false)} aria-label="Cerrar">×</button>
                        </div>

                        <div className="today-tabs" role="tablist">
                            <button
                                type="button"
                                role="tab"
                                aria-selected={todayModalTab === 'summary'}
                                className={`today-tab-btn${todayModalTab === 'summary' ? ' is-active' : ''}`}
                                onClick={() => setTodayModalTab('summary')}
                            >
                                Resumen general
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={todayModalTab === 'pago_movil'}
                                className={`today-tab-btn${todayModalTab === 'pago_movil' ? ' is-active' : ''}`}
                                onClick={() => setTodayModalTab('pago_movil')}
                            >
                                Pago Móvil ({todaySummary.pagoMovilEntries.length})
                            </button>
                        </div>

                        {todayLoading ? (
                            <p style={{ margin: '1rem 0' }}>Cargando ventas de hoy…</p>
                        ) : todayModalTab === 'summary' ? (
                            <>
                                {todayError && <p className="today-warning">{todayError}</p>}
                                <div className="today-kpis">
                                    <div className="today-kpi">
                                        <span>Ventas</span>
                                        <strong>{todaySummary.salesCount}</strong>
                                    </div>
                                    <div className="today-kpi">
                                        <span>Ítems</span>
                                        <strong>{todaySummary.totalItems}</strong>
                                    </div>
                                    <div className="today-kpi">
                                        <span>Total Bs</span>
                                        <strong>{formatBs(todaySummary.totalBs)}</strong>
                                    </div>
                                    <div className="today-kpi">
                                        <span>Total USD (BCV)</span>
                                        <strong>{formatUSD(todaySummary.totalUsd)}</strong>
                                    </div>
                                </div>

                                <div className="today-breakdown">
                                    <h4>Por método de pago (dinero ingresado hoy)</h4>
                                    {(todaySummary.debtSalesCount > 0 || todaySummary.debtPaymentsCount > 0) && (
                                        <p className="today-debt-note">
                                            {todaySummary.debtSalesCount > 0 && `${todaySummary.debtSalesCount} venta(s) a deuda hoy (suman 0 Bs. hasta cobrarse)`}
                                            {todaySummary.debtSalesCount > 0 && todaySummary.debtPaymentsCount > 0 && ' · '}
                                            {todaySummary.debtPaymentsCount > 0 && `${todaySummary.debtPaymentsCount} abono(s) de deuda incluidos arriba`}
                                        </p>
                                    )}
                                    {Object.keys(todaySummary.byMethod).length === 0 ? (
                                        <p className="today-empty">Aún no hay cobros registrados hoy.</p>
                                    ) : (
                                        <div className="today-method-list">
                                            {Object.entries(todaySummary.byMethod).map(([method, data]) => {
                                                const label = ALL_PAYMENT_LABELS[method] || method;
                                                return (
                                                    <div key={method} className="today-method-row">
                                                        <div>
                                                            <strong>{label}</strong>
                                                            <small>{data.count} pago{data.count === 1 ? '' : 's'}</small>
                                                        </div>
                                                        <div className="today-method-amounts">
                                                            <strong>{formatBs(data.bs)}</strong>
                                                            <small>{formatUSD(data.usd)}</small>
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            </>
                        ) : (
                            <div className="today-pm-panel">
                                {todayError && <p className="today-warning">{todayError}</p>}
                                <div className="today-pm-summary-bar">
                                    <div>
                                        <span>Total Pago Móvil hoy ({todaySummary.pagoMovilEntries.length})</span>
                                        <strong>{formatBs(todaySummary.pagoMovilTotalBs)}</strong>
                                    </div>
                                    {todaySummary.pagoMovilEntries.length > 0 && (
                                        <button
                                            type="button"
                                            className="today-pm-copy-btn"
                                            onClick={async () => {
                                                const lines = todaySummary.pagoMovilEntries.map((e, i) =>
                                                    `${i + 1}. ${e.timeLabel} | Ref: ${e.ref || 'Sin ref'} | ${formatBs(e.amountBs)}${e.customerName ? ` | ${e.customerName}` : ''}`
                                                );
                                                lines.push(`TOTAL PAGO MÓVIL: ${formatBs(todaySummary.pagoMovilTotalBs)}`);
                                                try {
                                                    await navigator.clipboard.writeText(lines.join('\n'));
                                                    showNotification('Lista de Pago Móvil copiada.', 'success', 2500);
                                                } catch {
                                                    showNotification('No se pudo copiar la lista.', 'error', 2500);
                                                }
                                            }}
                                        >
                                            Copiar lista
                                        </button>
                                    )}
                                </div>

                                <input
                                    type="search"
                                    className="today-pm-search"
                                    placeholder="Buscar por código/ref, monto o cliente…"
                                    value={todayPmSearch}
                                    onChange={(e) => setTodayPmSearch(e.target.value)}
                                />

                                <div className="today-pm-list">
                                    {(() => {
                                        const q = todayPmSearch.trim().toLowerCase();
                                        const visible = todaySummary.pagoMovilEntries.filter((e) => {
                                            if (!q) return true;
                                            return [e.ref, String(e.amountBs), e.customerName, e.itemsSummary, e.sourceLabel]
                                                .filter(Boolean)
                                                .join(' ')
                                                .toLowerCase()
                                                .includes(q);
                                        });
                                        if (visible.length === 0) {
                                            return (
                                                <p className="today-empty">
                                                    {todaySummary.pagoMovilEntries.length === 0
                                                        ? 'Aún no se han registrado pagos móviles hoy.'
                                                        : 'Ningún pago móvil coincide con tu búsqueda.'}
                                                </p>
                                            );
                                        }
                                        return visible.map((e) => (
                                            <div key={e.key} className="today-pm-row">
                                                <div className="today-pm-left">
                                                    <div className="today-pm-top-line">
                                                        <span className={`today-pm-ref${e.ref ? '' : ' is-missing'}`}>
                                                            {e.ref ? `Ref. #${e.ref}` : 'Sin ref.'}
                                                        </span>
                                                        <span className="today-pm-time">{e.timeLabel}</span>
                                                        <span className="today-pm-tag">{e.sourceLabel}</span>
                                                        {e.pending && <span className="today-pm-tag is-pending">Local</span>}
                                                    </div>
                                                    {(e.customerName || e.itemsSummary) && (
                                                        <small className="today-pm-detail">
                                                            {[e.customerName, e.itemsSummary].filter(Boolean).join(' · ')}
                                                        </small>
                                                    )}
                                                </div>
                                                <strong className="today-pm-amount">{formatBs(e.amountBs)}</strong>
                                            </div>
                                        ));
                                    })()}
                                </div>
                            </div>
                        )}

                        <div className="modal-actions" style={{ marginTop: '1rem' }}>
                            <button type="button" className="outline secondary" onClick={() => setShowTodayModal(false)}>Cerrar</button>
                            <button type="button" className="confirm-btn" onClick={openTodaySummary} disabled={todayLoading}>Actualizar</button>
                        </div>
                    </div>
                </div>
            )}

            <AddProductButton onClick={() => setIsModalOpen(true)} />

            <ProductSearchModal
                isOpen={isModalOpen}
                onClose={() => setIsModalOpen(false)}
                onAddProduct={handleAddProductToCart}
                allProducts={products}
                user={user}
                inventories={inventories}
                activeInventoryId={activeInventoryId}
                onInventoryChange={handleInventoryChange}
                appSettings={appSettings}
                cart={cart}
                reservedMap={reservedMap}
                autoCloseAfterAdd={!prefDoNotAutoCloseAfterAdd}
                useSmartSearch={prefUseSmartProductSearch}
                onSmartSearchChange={updateSmartSearchPreference}
                photoPromptEnabled={prefPhotoPrompt}
            />

            {/* Preferences modal */}
            {showPreferences && (
                <div className="modal-backdrop cashier-preferences-backdrop" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowPreferences(false); }}>
                    <div className="modal-card cashier-preferences-card">
                        <div className="cashier-preferences-heading">
                            <span>Ventas</span>
                            <h3>Preferencias</h3>
                            <p>Personaliza el comportamiento de búsqueda y registro.</p>
                        </div>
                        <div className="cashier-preferences-options">
                            <label className={`cashier-preference-row ${prefUseSmartProductSearch ? 'is-enabled' : ''}`}>
                                <input
                                    type="checkbox"
                                    checked={!!prefUseSmartProductSearch}
                                    onChange={(e) => updateSmartSearchPreference(!!e.target.checked)}
                                />
                                <span>
                                    <strong>Búsqueda inteligente</strong>
                                    <small>Actualiza los resultados con coincidencias aproximadas.</small>
                                </span>
                            </label>
                            <label className={`cashier-preference-row ${prefPhotoPrompt ? 'is-enabled' : ''}`}>
                                <input
                                    type="checkbox"
                                    checked={!!prefPhotoPrompt}
                                    onChange={async (e) => {
                                        const v = !!e.target.checked;
                                        setPrefPhotoPrompt(v);
                                        try {
                                            if (user?.uid) {
                                                await setDoc(doc(db, 'users', user.uid), { prefs: { photoPrompt: v } }, { merge: true });
                                            } else {
                                                localStorage.setItem('prefs:photoPrompt', v ? '1' : '0');
                                            }
                                        } catch (err) {
                                            console.debug('Could not persist pref', err);
                                        }
                                    }}
                                />
                                <span>
                                    <strong>Preguntar por fotos en caja</strong>
                                    <small>Permite completar la foto del producto durante la venta.</small>
                                </span>
                            </label>
                            <label className={`cashier-preference-row ${prefDoNotAutoCloseAfterAdd ? 'is-enabled' : ''}`}>
                                <input
                                    type="checkbox"
                                    checked={!!prefDoNotAutoCloseAfterAdd}
                                    onChange={async (e) => {
                                        const v = !!e.target.checked;
                                        setPrefDoNotAutoCloseAfterAdd(v);
                                        try {
                                            if (user?.uid) {
                                                await setDoc(doc(db, 'users', user.uid), { prefs: { noAutoCloseAfterAdd: v } }, { merge: true });
                                            } else {
                                                localStorage.setItem('prefs:noAutoCloseAfterAdd', v ? '1' : '0');
                                            }
                                        } catch (err) {
                                            console.debug('Could not persist pref', err);
                                        }
                                    }}
                                />
                                <span>
                                    <strong>No cerrar al agregar</strong>
                                    <small>Mantiene abierto el buscador después de añadir un producto.</small>
                                </span>
                            </label>
                        </div>
                        <div className="cashier-preferences-actions">
                            <button type="button" className="cashier-preferences-close" onClick={() => setShowPreferences(false)}>Cerrar</button>
                        </div>
                    </div>
                </div>
            )}

            {/* Inventory selection modal */}
            {showInventorySelectModal && (
                <div className="modal-backdrop" role="dialog" aria-modal="true">
                    <div className="modal-card">
                        <h3>Seleccionar Inventario</h3>
                        <p style={{ marginBottom: '1rem', color: '#666' }}>¿Qué inventario deseas usar en el cashier?</p>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginBottom: '1rem' }}>
                            {inventories.map((inv) => {
                                const isWh = isWarehouseInventory(inv);
                                return (
                                    <button
                                        key={inv.id}
                                        type="button"
                                        className={activeInventoryId === inv.id ? 'primary' : 'outline secondary'}
                                        disabled={isWh}
                                        onClick={() => {
                                            if (isWh) return;
                                            setActiveInventoryId(inv.id);
                                            const lsKey = user?.uid ? `activeInventory:${user.uid}` : null;
                                            if (lsKey) localStorage.setItem(lsKey, inv.id);
                                            setShowInventorySelectModal(false);
                                            userInteractedRef.current = true;
                                        }}
                                        style={{ padding: '0.75rem', textAlign: 'left', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
                                    >
                                        <span>{inv.name}</span>
                                        <small style={{ opacity: 0.8 }}>{isWh ? 'Almacén (no vende)' : 'Punto de venta'}</small>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </div>
            )}

            <ImageViewerModal isOpen={viewerOpen} onClose={() => { setViewerOpen(false); setViewerSrc(null); }} src={viewerSrc} alt="Imagen" />
        </>
    );
}

export default Cashier;
