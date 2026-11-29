import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  updateDoc,
  getDoc,
  getDocs,
  runTransaction,
  writeBatch,
  query,
  where,
  orderBy,
  limit,
  increment,
  deleteDoc,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType, sanitizeForFirestore } from '../config/firebase';
import { useAuth } from './AuthContext';
import {
  RestaurantTable,
  ProductCategory,
  ProductItem,
  RestaurantOrder,
  OrderLineItem,
  ServiceType,
  PaymentMethod,
  CashRegister,
  CashMovement,
  InventoryItem,
  PurchaseRecord,
  OperatingExpense,
  KitchenTicket,
  CasadoProtein,
  AuditLog,
  InventoryMovement,
  OrderStatus,
  OperationalOrderStatus,
  FinancialOrderStatus,
  PaymentStatus,
  OrderCounter,
  PaymentSubmissionStatus,
  PaymentVerificationResult,
  Recipe,
  PaymentRecord,
  DeliveryDetails,
  RestaurantConfig,
  Supplier,
  DenominationCount,
  CreditPaymentEntry,
} from '../types';
import {
  INITIAL_TABLES,
  INITIAL_CATEGORIES,
  INITIAL_PRODUCTS,
  INITIAL_INVENTORY_ITEMS,
  INITIAL_RECIPES,
} from '../config/initialData';
import { getCostaRicaDateString, generateOrderNumber } from '../utils/formatters';
import {
  calculateWeightedAverageCost,
  convertToInventoryUnit,
  normalizeUnitString,
} from '../utils/unitConverter';
import {
  calculateExpectedCash,
  calculateIngredientConsumption,
  calculateOrderTotalsDetailed,
  canTransitionOperationalStatus,
  computeNextOrderSequence,
  createDraftOrderNumber,
  DEFAULT_RESTAURANT_CONFIG,
  extractSequenceFromOrderNumber,
  isDeliveryWithinCoverage,
  isOrderActiveInPOS,
  isPendingOrderNumber,
  normalizeDeliveryDetails,
  resolveFinancialStatus,
  resolveOperationalStatus,
  shouldReleaseTableForOrder,
  toLegacyOrderStatus,
} from '../utils/orderStateMachine';
import {
  createKitchenTicketFromOrder,
  printKitchenTicket,
} from '../utils/thermalPrinter';
import {
  saveOfflineOrder,
  getOfflineOrders,
  removeOfflineOrder,
  saveOfflineMutation,
  getOfflineMutations,
  removeOfflineMutation,
  updateOfflineMutationStatus,
  getOfflinePendingCount,
  OfflineMutation,
} from '../utils/offlineStorage';
import {
  buildSanitizedBackup,
  restoreBackupInChunks,
  validateBackupPayload,
  BackupValidationResult,
} from '../utils/backupManager';
import { POLLOS_KAREN_CATEGORIES, POLLOS_KAREN_PRODUCTS } from '../config/pollosKarenCatalog';
import {
  buildCashRegisterClosePatch,
  buildDeterministicInventoryMovementId,
  buildDeterministicPaymentId,
  buildPurchaseInvoiceLockId,
  computeOrderInventoryDeductionPlan,
  evaluateTableAssignment,
  evaluateTransactionalPayment,
  isLikelyNetworkOrAmbiguousError,
} from '../utils/concurrencyGuards';

const toLegacyPaymentStatus = (fin: FinancialOrderStatus): PaymentStatus =>
  fin === 'partially_refunded' ? 'refunded' : fin === 'voided' ? 'unpaid' : fin;

export interface RecipeFormulaDoc {
  id: string;
  productId: string;
  protein?: CasadoProtein;
  yieldPortions: number;
  autoDeductEnabled: boolean;
  ingredients: Array<{
    itemId: string;
    itemName: string;
    quantity: number;
    unit: string;
    inventoryUnit: string;
  }>;
  updatedAt: string;
}

export interface PaymentEntryInput {
  method: 'efectivo' | 'sinpe' | 'tarjeta';
  amount: number;
  receivedCash?: number;
  sinpeReference?: string;
  cardAuthCode?: string;
}

export interface ReportRangeData {
  orders: RestaurantOrder[];
  payments: PaymentRecord[];
  purchases: PurchaseRecord[];
  expenses: OperatingExpense[];
  source: 'firestore' | 'live_cache';
  fetchedAt: string;
}

export interface OfflineQueueDetails {
  orders: RestaurantOrder[];
  mutations: OfflineMutation[];
}

const CLOSED_PLACEHOLDER_REGISTER = (dateStr: string): CashRegister => ({
  id: '',
  date: dateStr,
  status: 'closed',
  openedAt: '',
  openedBy: '',
  initialCash: 0,
  cashSales: 0,
  sinpeSales: 0,
  cardSales: 0,
  cashDeposits: 0,
  cashWithdrawals: 0,
  cashRefunds: 0,
  cashPurchases: 0,
  cashExpenses: 0,
  expectedCash: 0,
});

interface POSContextType {
  // Config
  restaurantConfig: RestaurantConfig;
  updateRestaurantConfig: (patch: Partial<RestaurantConfig>) => Promise<void>;

  // Catalog & Tables
  tables: RestaurantTable[];
  categories: ProductCategory[];
  products: ProductItem[];
  selectedTable: RestaurantTable | null;
  selectTable: (table: RestaurantTable | null) => void;
  updateTableStatus: (
    tableId: string,
    status: RestaurantTable['status'],
    currentOrderId?: string | null
  ) => Promise<void>;
  addTable: (name: string, number: number, type: 'table' | 'bar', seats: number) => Promise<void>;
  toggleTableActive: (tableId: string) => Promise<void>;
  importPollosKarenOfficialMenu: (options?: {
    updateExistingPrices?: boolean;
  }) => Promise<{ categoriesAdded: number; productsAdded: number; productsUpdated: number }>;

  // Active Orders & Separated States
  orders: RestaurantOrder[];
  currentOrder: RestaurantOrder | null;
  setCurrentOrder: (order: RestaurantOrder | null) => void;
  openOrderInPOS: (order: RestaurantOrder) => void;
  createNewOrder: (serviceType: ServiceType, table?: RestaurantTable) => RestaurantOrder;
  addItemToCurrentOrder: (product: ProductItem, protein?: CasadoProtein, notes?: string) => void;
  updateOrderItemQuantity: (lineItemId: string, delta: number) => void;
  removeOrderItem: (lineItemId: string) => void;
  setOrderObservations: (observations: string) => void;
  setOrderDeliveryDetails: (details: DeliveryDetails | undefined) => void;
  setOrderDiscount: (discount: number, reason?: string) => void;
  saveActiveOrder: () => Promise<{ success: boolean; order?: RestaurantOrder; error?: string }>;
  markOrderDelivered: (orderId: string) => Promise<{ success: boolean; error?: string }>;
  updateOrderStatus: (orderId: string, status: OrderStatus) => Promise<void>;
  cancelOrder: (
    orderId: string,
    reason: string,
    inventoryDisposition?: 'restored' | 'waste' | 'none'
  ) => Promise<void>;
  transferTableOrder: (
    orderId: string,
    targetTableId: string
  ) => Promise<{ success: boolean; error?: string }>;
  mergeTableOrders: (
    sourceOrderId: string,
    targetOrderId: string
  ) => Promise<{ success: boolean; error?: string }>;
  splitOrderItems: (
    orderId: string,
    splitSelections: Array<{ lineItemId: string; quantity: number }>
  ) => Promise<{ success: boolean; newOrder?: RestaurantOrder; error?: string }>;

  // Kitchen Tickets (Thermal Printing)
  kitchenTickets: KitchenTicket[];
  printOrderTicket: (order: RestaurantOrder) => { ticket: KitchenTicket; printRequested: boolean };
  activeTicketToPrint: KitchenTicket | null;
  setActiveTicketToPrint: (ticket: KitchenTicket | null) => void;

  // Payments & Cash Register (Explicit Open/Close)
  payments: PaymentRecord[];
  cashRegister: CashRegister;
  activeCashRegister: CashRegister | null;
  hasOpenCashRegister: boolean;
  cashRegistersHistory: CashRegister[];
  staleOpenRegisters: CashRegister[];
  cashMovements: CashMovement[];
  recordOrderPayment: (
    orderId: string,
    entries: PaymentEntryInput[],
    options?: { attemptKey?: string }
  ) => Promise<{
    success: boolean;
    status: PaymentSubmissionStatus;
    attemptKey?: string;
    expectedPaymentIds?: string[];
    change?: number;
    payments?: PaymentRecord[];
    order?: RestaurantOrder;
    isFullyPaid?: boolean;
    error?: string;
  }>;
  verifyPaymentAttempt: (
    orderId: string,
    expectedPaymentIds: string[]
  ) => Promise<PaymentVerificationResult>;
  completeOrderPayment: (
    orderId: string,
    method: PaymentMethod,
    receivedCash?: number,
    meta?: { sinpeReference?: string; cardAuthCode?: string }
  ) => Promise<{ success: boolean; change?: number; error?: string }>;
  refundPayment: (paymentId: string, reason: string) => Promise<{ success: boolean; error?: string }>;
  recordPhysicalCount: (
    actualCash: number,
    notes?: string,
    denominations?: DenominationCount[]
  ) => Promise<void>;
  closeCashRegister: (
    actualCash: number,
    notes?: string,
    denominations?: DenominationCount[],
    targetRegisterId?: string
  ) => Promise<{ success: boolean; register?: CashRegister; error?: string }>;
  openNewDayRegister: (
    initialFloat: number,
    denominations?: DenominationCount[]
  ) => Promise<void>;
  reopenCashRegister: (registerId: string, reason: string) => Promise<void>;
  recordCashDrawerMovement: (
    type: 'deposit' | 'withdrawal',
    amount: number,
    reason: string
  ) => Promise<void>;

  // Recipes & Formulation
  recipes: Recipe[];
  saveRecipe: (recipe: Recipe) => Promise<void>;
  toggleRecipeAutoDeduct: (recipeId: string) => Promise<void>;
  registerWaste: (itemId: string, quantity: number, reason: string, notes?: string) => Promise<void>;
  saveProduct: (product: ProductItem) => Promise<void>;

  // Inventory, Suppliers & Purchases (CxP)
  inventory: InventoryItem[];
  inventoryMovements: InventoryMovement[];
  suppliers: Supplier[];
  saveSupplier: (supplier: Omit<Supplier, 'id' | 'createdAt'> & { id?: string }) => Promise<void>;
  purchases: PurchaseRecord[];
  addPurchase: (
    purchase: Omit<PurchaseRecord, 'id' | 'createdAt' | 'registeredBy'>
  ) => Promise<void>;
  recordCreditPurchasePayment: (
    purchaseId: string,
    amount: number,
    method: 'efectivo' | 'transferencia' | 'tarjeta',
    paidFromCashRegister: boolean,
    notes?: string
  ) => Promise<void>;
  updateInventoryStock: (itemId: string, newStock: number, reason: string) => Promise<void>;
  saveInventoryItem: (
    item: Omit<InventoryItem, 'id' | 'updatedAt'> & { id?: string }
  ) => Promise<InventoryItem>;

  // Expenses
  expenses: OperatingExpense[];
  addExpense: (expense: Omit<OperatingExpense, 'id' | 'createdAt' | 'status'>) => Promise<void>;
  updateExpense: (
    expenseId: string,
    updates: Partial<Omit<OperatingExpense, 'id' | 'createdAt'>>
  ) => Promise<void>;
  deleteExpense: (expenseId: string) => Promise<void>;
  markExpensePaid: (expenseId: string, method: PaymentMethod, fromCash: boolean) => Promise<void>;

  // Historical Financial Reports (Unbounded by live 250-doc listener)
  fetchReportRangeData: (startDate: string, endDate: string) => Promise<ReportRangeData>;

  // Audit Logs
  auditLogs: AuditLog[];
  addAuditLog: (
    action: string,
    collectionName: string,
    documentId: string,
    reason: string,
    details?: string
  ) => Promise<void>;

  // Backup and Restore
  exportDataBackup: () => string;
  previewDataBackup: (backupJson: string) => BackupValidationResult;
  restoreDataBackup: (
    backupJson: string
  ) => Promise<{ success: boolean; message: string; count: number }>;

  // Offline Status & Multi-Device Sync
  isOnline: boolean;
  pendingOfflineCount: number;
  syncOfflineQueue: () => Promise<void>;
  getOfflineQueueDetails: () => Promise<OfflineQueueDetails>;
  discardOfflineOrder: (orderId: string) => Promise<void>;
  discardOfflineMutation: (mutationId: string) => Promise<void>;
}

const POSContext = createContext<POSContextType | undefined>(undefined);

export const POSProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { currentUser, appUser, role, isAdmin } = useAuth();

  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [pendingOfflineCount, setPendingOfflineCount] = useState<number>(0);

  // Operational Config
  const [restaurantConfig, setRestaurantConfig] = useState<RestaurantConfig>(
    DEFAULT_RESTAURANT_CONFIG
  );

  // Catalog & Tables
  const [tables, setTables] = useState<RestaurantTable[]>(INITIAL_TABLES);
  const [categories, setCategories] = useState<ProductCategory[]>(INITIAL_CATEGORIES);
  const [products, setProducts] = useState<ProductItem[]>(INITIAL_PRODUCTS);
  const [selectedTable, setSelectedTable] = useState<RestaurantTable | null>(null);

  // Orders
  const [orders, setOrders] = useState<RestaurantOrder[]>([]);
  const [currentOrder, setCurrentOrder] = useState<RestaurantOrder | null>(null);

  // Tickets & Payments
  const [kitchenTickets, setKitchenTickets] = useState<KitchenTicket[]>([]);
  const [activeTicketToPrint, setActiveTicketToPrint] = useState<KitchenTicket | null>(null);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);

  // Cash Registers (NO automatic ₡50,000 open shift!)
  const todayCR = getCostaRicaDateString();
  const [cashRegistersHistory, setCashRegistersHistory] = useState<CashRegister[]>([]);
  const [cashMovements, setCashMovements] = useState<CashMovement[]>([]);

  // Derived active & stale cash registers
  const openRegisters = cashRegistersHistory.filter(r => r.status === 'open');
  const activeCashRegister =
    openRegisters.find(r => r.date === todayCR) || openRegisters[0] || null;
  const staleOpenRegisters = openRegisters.filter(r => r.date < todayCR);
  const hasOpenCashRegister = Boolean(activeCashRegister && activeCashRegister.status === 'open');
  const cashRegister: CashRegister =
    activeCashRegister ||
    cashRegistersHistory.find(r => r.date === todayCR) ||
    CLOSED_PLACEHOLDER_REGISTER(todayCR);

  // Recipes & Formulas
  const [recipes, setRecipes] = useState<Recipe[]>(INITIAL_RECIPES);
  const [recipeFormulas, setRecipeFormulas] = useState<RecipeFormulaDoc[]>([]);

  // Admin Collections
  const [inventory, setInventory] = useState<InventoryItem[]>(INITIAL_INVENTORY_ITEMS);
  const [inventoryMovements, setInventoryMovements] = useState<InventoryMovement[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [purchases, setPurchases] = useState<PurchaseRecord[]>([]);
  const [expenses, setExpenses] = useState<OperatingExpense[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);

  const isStaff = role === 'admin' || role === 'colaborador';

  // Phase 1 internal refs: per-table unsaved drafts, race-safe table selection, in-flight payment locks, counter seed
  const tableDraftsRef = useRef<Record<string, RestaurantOrder>>({});
  const selectedTableIdRef = useRef<string | null>(null);
  const inFlightPaymentsRef = useRef<Set<string>>(new Set());
  const historicalMaxSeqRef = useRef<number>(0);

  // Keep selectedTable synced with live Firestore table updates
  useEffect(() => {
    if (!selectedTable) return;
    const live = tables.find(t => t.id === selectedTable.id);
    if (
      live &&
      (live.status !== selectedTable.status ||
        live.currentOrderId !== selectedTable.currentOrderId ||
        live.active !== selectedTable.active ||
        live.name !== selectedTable.name)
    ) {
      setSelectedTable(live);
    }
  }, [tables, selectedTable]);

  // Keep historical max order sequence tracked across loaded orders for counter bootstrap
  useEffect(() => {
    for (const o of orders) {
      const seq = extractSequenceFromOrderNumber(o.orderNumber);
      if (seq > historicalMaxSeqRef.current) {
        historicalMaxSeqRef.current = seq;
      }
    }
  }, [orders]);

  // Keep persisted currentOrder synced if updated externally (e.g. paid/delivered on another device)
  useEffect(() => {
    if (!currentOrder) return;
    const live = orders.find(o => o.id === currentOrder.id);
    if (!live) return;
    const statusChanged =
      live.paymentStatus !== currentOrder.paymentStatus ||
      live.financialStatus !== currentOrder.financialStatus ||
      live.operationalStatus !== currentOrder.operationalStatus ||
      live.status !== currentOrder.status ||
      live.paidAmount !== currentOrder.paidAmount ||
      live.orderNumber !== currentOrder.orderNumber ||
      live.tableId !== currentOrder.tableId;
    if (statusChanged && live.updatedAt >= currentOrder.updatedAt) {
      setCurrentOrder(live);
    }
  }, [orders, currentOrder]);

  const getActorName = useCallback(
    () => appUser?.displayName || currentUser?.email || 'Operador',
    [appUser, currentUser]
  );

  // ------------------------------------------------------------------------
  // AUDIT LOG HELPER
  // ------------------------------------------------------------------------
  const addAuditLog = useCallback(
    async (
      action: string,
      collectionName: string,
      documentId: string,
      reason: string,
      details?: string
    ) => {
      if (!currentUser || !isStaff) return;
      const logId = `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const entry: AuditLog = {
        id: logId,
        action,
        collection: collectionName,
        documentId,
        reason,
        performedBy: getActorName(),
        performedByUid: currentUser.uid,
        performedByEmail: currentUser.email || '',
        timestamp: new Date().toISOString(),
        details,
      };
      try {
        await setDoc(doc(db, 'audit_logs', logId), sanitizeForFirestore(entry));
      } catch (err) {
        console.warn('No se pudo registrar auditoría:', err);
      }
    },
    [currentUser, isStaff, getActorName]
  );

  // ------------------------------------------------------------------------
  // ROLE-SCOPED & BOUNDED FIRESTORE SUBSCRIPTIONS
  // ------------------------------------------------------------------------
  useEffect(() => {
    if (!currentUser || !auth.currentUser || !isStaff) return;

    let cancelled = false;
    const unsubs: Array<() => void> = [];
    const handleSnapshotError = (path: string, err: unknown) => {
      // Ignore expected transient denials fired right as a user signs out or listener detaches
      if (cancelled || !auth.currentUser) return;
      const errInfo = {
        error: err instanceof Error ? err.message : String(err),
        operationType: OperationType.LIST,
        path,
        authInfo: {
          userId: auth.currentUser?.uid,
          email: auth.currentUser?.email,
          emailVerified: auth.currentUser?.emailVerified,
        },
      };
      console.warn(`[Firestore listener:${path}]`, JSON.stringify(errInfo));
    };

    // 1. Restaurant Config (Admin & Colaborador)
    unsubs.push(
      onSnapshot(
        doc(db, 'restaurant_config', 'main'),
        snap => {
          if (snap.exists()) {
            setRestaurantConfig({
              ...DEFAULT_RESTAURANT_CONFIG,
              ...(snap.data() as Partial<RestaurantConfig>),
            });
          }
        },
        err => handleSnapshotError('restaurant_config/main', err)
      )
    );

    // 2. Staff & Admin Operational Listeners (all bounded; zero reads to historical kitchen_orders)
    unsubs.push(
      onSnapshot(
        collection(db, 'categories'),
        snap => {
          if (!snap.empty) {
            const list = snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<ProductCategory, 'id'>) }));
            list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
            setCategories(list);
          }
        },
        err => handleSnapshotError('categories', err)
      )
    );

    unsubs.push(
      onSnapshot(
        collection(db, 'products'),
        snap => {
          if (!snap.empty) {
            const list = snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<ProductItem, 'id'>) }));
            setProducts(list);
          }
        },
        err => handleSnapshotError('products', err)
      )
    );

    unsubs.push(
      onSnapshot(
        collection(db, 'tables'),
        snap => {
          if (!snap.empty) {
            const list = snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<RestaurantTable, 'id'>) }));
            list.sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
            setTables(list);
          }
        },
        err => handleSnapshotError('tables', err)
      )
    );

    unsubs.push(
      onSnapshot(
        query(collection(db, 'orders'), orderBy('createdAt', 'desc'), limit(250)),
        snap => {
          const list = snap.docs.map(d => {
            const raw = d.data() as RestaurantOrder;
            return {
              ...raw,
              id: d.id,
              operationalStatus: resolveOperationalStatus(raw),
              financialStatus: resolveFinancialStatus(raw),
            };
          });
          setOrders(list);
        },
        err => handleSnapshotError('orders', err)
      )
    );

    unsubs.push(
      onSnapshot(
        query(collection(db, 'payments'), orderBy('createdAt', 'desc'), limit(250)),
        snap => {
          setPayments(snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<PaymentRecord, 'id'>) })));
        },
        err => handleSnapshotError('payments', err)
      )
    );

    unsubs.push(
      onSnapshot(
        query(collection(db, 'kitchen_tickets'), orderBy('printedAt', 'desc'), limit(100)),
        snap => {
          setKitchenTickets(
            snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<KitchenTicket, 'id'>) }))
          );
        },
        err => handleSnapshotError('kitchen_tickets', err)
      )
    );

    unsubs.push(
      onSnapshot(
        query(collection(db, 'cash_registers'), orderBy('openedAt', 'desc'), limit(30)),
        snap => {
          const list = snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<CashRegister, 'id'>) }));
          setCashRegistersHistory(list);
        },
        err => handleSnapshotError('cash_registers', err)
      )
    );

    unsubs.push(
      onSnapshot(
        query(collection(db, 'cash_movements'), orderBy('createdAt', 'desc'), limit(200)),
        snap => {
          setCashMovements(
            snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<CashMovement, 'id'>) }))
          );
        },
        err => handleSnapshotError('cash_movements', err)
      )
    );

    unsubs.push(
      onSnapshot(
        collection(db, 'recipe_formulas'),
        snap => {
          setRecipeFormulas(
            snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<RecipeFormulaDoc, 'id'>) }))
          );
        },
        err => handleSnapshotError('recipe_formulas', err)
      )
    );

    // 4. Strictly Admin-Only Collections (Costs, Inventory, Purchases, Suppliers, Expenses, Audit)
    if (isAdmin) {
      unsubs.push(
        onSnapshot(
          collection(db, 'inventory_items'),
          snap => {
            if (!snap.empty) {
              setInventory(
                snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<InventoryItem, 'id'>) }))
              );
            }
          },
          err => handleSnapshotError('inventory_items', err)
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'inventory_movements'), orderBy('createdAt', 'desc'), limit(200)),
          snap => {
            setInventoryMovements(
              snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<InventoryMovement, 'id'>) }))
            );
          },
          err => handleSnapshotError('inventory_movements', err)
        )
      );

      unsubs.push(
        onSnapshot(
          collection(db, 'recipes'),
          snap => {
            if (!snap.empty) {
              setRecipes(snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<Recipe, 'id'>) })));
            }
          },
          err => handleSnapshotError('recipes', err)
        )
      );

      unsubs.push(
        onSnapshot(
          collection(db, 'suppliers'),
          snap => {
            const list = snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<Supplier, 'id'>) }));
            list.sort((a, b) => a.name.localeCompare(b.name));
            setSuppliers(list);
          },
          err => handleSnapshotError('suppliers', err)
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'purchases'), orderBy('createdAt', 'desc'), limit(200)),
          snap => {
            setPurchases(
              snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<PurchaseRecord, 'id'>) }))
            );
          },
          err => handleSnapshotError('purchases', err)
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'operating_expenses'), orderBy('dueDate', 'asc'), limit(200)),
          snap => {
            setExpenses(
              snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<OperatingExpense, 'id'>) }))
            );
          },
          err => handleSnapshotError('operating_expenses', err)
        )
      );

      unsubs.push(
        onSnapshot(
          query(collection(db, 'audit_logs'), orderBy('timestamp', 'desc'), limit(200)),
          snap => {
            setAuditLogs(snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<AuditLog, 'id'>) })));
          },
          err => handleSnapshotError('audit_logs', err)
        )
      );
    }

    return () => {
      cancelled = true;
      unsubs.forEach(u => u());
    };
  }, [currentUser, role, isAdmin, isStaff]);

  // ------------------------------------------------------------------------
  // SAFE INITIAL SEEDING FOR EMPTY FRESH WORKSPACE (Admin only, NEVER overwrites real data)
  // ------------------------------------------------------------------------
  const seededRef = useRef(false);
  useEffect(() => {
    if (!currentUser || !auth.currentUser || !isAdmin || seededRef.current) return;
    seededRef.current = true;

    (async () => {
      try {
        const [catSnap, prodSnap, tblSnap] = await Promise.all([
          getDocs(query(collection(db, 'categories'), limit(1))),
          getDocs(query(collection(db, 'products'), limit(1))),
          getDocs(query(collection(db, 'tables'), limit(1))),
        ]);

        const batch = writeBatch(db);
        let hasWrites = false;

        if (catSnap.empty) {
          INITIAL_CATEGORIES.forEach(c => {
            batch.set(doc(db, 'categories', c.id), sanitizeForFirestore(c));
          });
          hasWrites = true;
        }
        if (prodSnap.empty) {
          INITIAL_PRODUCTS.forEach(p => {
            batch.set(doc(db, 'products', p.id), sanitizeForFirestore(p));
          });
          hasWrites = true;
        }
        if (tblSnap.empty) {
          INITIAL_TABLES.forEach(t => {
            batch.set(doc(db, 'tables', t.id), sanitizeForFirestore(t));
          });
          hasWrites = true;
        }

        if (hasWrites) {
          await batch.commit();
        }
      } catch (err) {
        console.warn('Seed inicial omitido o sin cambios:', err);
      }
    })();
  }, [currentUser, isAdmin]);

  // ------------------------------------------------------------------------
  // SYNC ADMIN READ-ONLY SNAPSHOT FOR AI ENDPOINTS (ZERO CACHED TOKENS)
  // ------------------------------------------------------------------------
  useEffect(() => {
    if (!currentUser || !isAdmin || !isOnline) return;
    const timer = setTimeout(async () => {
      try {
        const token = await currentUser.getIdToken();
        await fetch('/api/ai/sync-snapshot', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            inventory_items: inventory,
            inventory_movements: inventoryMovements,
            orders,
            purchases,
            operating_expenses: expenses,
          }),
        });
      } catch {
        // Non-blocking
      }
    }, 2500);
    return () => clearTimeout(timer);
  }, [currentUser, isAdmin, isOnline, inventory, inventoryMovements, orders, purchases, expenses]);

  // ------------------------------------------------------------------------
  // OFFLINE QUEUE SYNCHRONIZATION
  // ------------------------------------------------------------------------
  const syncOfflineQueue = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (!currentUser || !isStaff) return;

    const [queuedOrders, queuedMutations] = await Promise.all([
      getOfflineOrders(),
      getOfflineMutations(),
    ]);

    for (const qOrder of queuedOrders) {
      try {
        const { _offlineSyncPending, _offlineUserId, _offlineDeviceId, _offlineSavedAt, ...clean } =
          qOrder as any;
        const cleanOrder = clean as RestaurantOrder;
        const historicalNums = orders.map(o => o.orderNumber);
        const nowIso = new Date().toISOString();

        await runTransaction(db, async tx => {
          const orderRef = doc(db, 'orders', cleanOrder.id);
          const counterRef = doc(db, 'counters', 'orders');
          const tableRef =
            cleanOrder.serviceType === 'mesa' && cleanOrder.tableId
              ? doc(db, 'tables', cleanOrder.tableId)
              : null;

          const [orderSnap, counterSnap, tableSnap] = await Promise.all([
            tx.get(orderRef),
            isPendingOrderNumber(cleanOrder.orderNumber) ? tx.get(counterRef) : Promise.resolve(null),
            tableRef ? tx.get(tableRef) : Promise.resolve(null),
          ]);

          let otherOrderSnap = null;
          if (tableSnap?.exists()) {
            const tbl = tableSnap.data() as RestaurantTable;
            if (tbl.currentOrderId && tbl.currentOrderId !== cleanOrder.id) {
              otherOrderSnap = await tx.get(doc(db, 'orders', tbl.currentOrderId));
            }
          }

          if (tableRef) {
            const tblCheck = evaluateTableAssignment({
              liveTable: tableSnap?.exists() ? (tableSnap.data() as RestaurantTable) : null,
              incomingOrderId: cleanOrder.id,
              existingTableOrder: otherOrderSnap?.exists()
                ? (otherOrderSnap.data() as RestaurantOrder)
                : null,
            });
            if (!tblCheck.ok) {
              throw new Error(tblCheck.error);
            }
          }

          let finalOrderNumber = cleanOrder.orderNumber;
          if (isPendingOrderNumber(finalOrderNumber) && counterSnap !== null) {
            const liveCounterSeq = counterSnap.exists()
              ? Number((counterSnap.data() as OrderCounter).lastSequence || 0)
              : 0;
            const { nextSequence, historicalMax } = computeNextOrderSequence(
              Math.max(liveCounterSeq, historicalMaxSeqRef.current),
              historicalNums
            );
            finalOrderNumber = generateOrderNumber(cleanOrder.serviceType, nextSequence);
            if (counterSnap.exists()) {
              tx.update(counterRef, { lastSequence: nextSequence, updatedAt: nowIso });
            } else {
              tx.set(counterRef, {
                id: 'orders',
                lastSequence: nextSequence,
                updatedAt: nowIso,
                initializedFromHistoricalMax: Math.max(historicalMax, historicalMaxSeqRef.current),
              });
            }
          }

          let itemsToSave = cleanOrder.items;
          let inventoryDeducted = Boolean(cleanOrder.inventoryDeducted);
          let inventoryDeductedAt = cleanOrder.inventoryDeductedAt;

          if (restaurantConfig.inventoryDeductionTrigger === 'kitchen_auth') {
            const plan = computeOrderInventoryDeductionPlan({
              items: cleanOrder.items,
              isAdmin,
              recipes,
              recipeFormulas,
              inventory,
            });
            if (plan.deltas.length > 0) {
              for (const d of plan.deltas) {
                tx.update(doc(db, 'inventory_items', d.itemId), {
                  currentStock: increment(-d.deltaQty),
                  updatedAt: nowIso,
                });
                const movId = buildDeterministicInventoryMovementId(
                  cleanOrder.id,
                  d.itemId,
                  `sync_${String(d.deltaQty).replace('.', '_')}`
                );
                tx.set(
                  doc(db, 'inventory_movements', movId),
                  sanitizeForFirestore({
                    id: movId,
                    itemId: d.itemId,
                    itemName: d.itemName,
                    type: 'consumption',
                    quantity: d.deltaQty,
                    previousStock: d.previousStock,
                    newStock: d.newStock,
                    reason: `Consumo automático orden ${finalOrderNumber} (sincronizada)`,
                    referenceId: cleanOrder.id,
                    performedBy: getActorName(),
                    createdAt: nowIso,
                  })
                );
              }
              itemsToSave = plan.updatedItems;
              inventoryDeducted = true;
              inventoryDeductedAt = inventoryDeductedAt || nowIso;
            }
          }

          const syncedOrder: RestaurantOrder = {
            ...cleanOrder,
            orderNumber: finalOrderNumber,
            items: itemsToSave,
            inventoryDeducted,
            inventoryDeductedAt,
            updatedAt: nowIso,
          };

          if (orderSnap.exists()) {
            tx.set(orderRef, sanitizeForFirestore(syncedOrder), { merge: true });
          } else {
            tx.set(orderRef, sanitizeForFirestore(syncedOrder));
          }

          if (tableRef && tableSnap?.exists()) {
            const release = shouldReleaseTableForOrder(syncedOrder);
            const tbl = tableSnap.data() as RestaurantTable;
            if (!release || !tbl.currentOrderId || tbl.currentOrderId === syncedOrder.id) {
              tx.update(tableRef, {
                status: release ? 'libre' : 'activa',
                currentOrderId: release ? null : syncedOrder.id,
                updatedAt: nowIso,
              });
            }
          }
        });

        await removeOfflineOrder(cleanOrder.id);
      } catch (err) {
        console.warn('Error sincronizando orden offline:', err);
      }
    }

    for (const mut of queuedMutations) {
      try {
        if (mut.status === 'conflict') continue;
        await updateOfflineMutationStatus(mut.id, 'syncing');
        if (mut.type === 'set') {
          await setDoc(doc(db, mut.collection, mut.docId), sanitizeForFirestore(mut.payload), {
            merge: true,
          });
          await removeOfflineMutation(mut.id);
        } else if (mut.type === 'update') {
          await updateDoc(doc(db, mut.collection, mut.docId), sanitizeForFirestore(mut.payload));
          await removeOfflineMutation(mut.id);
        } else if (mut.type === 'payment_transaction') {
          const payload = mut.payload as {
            orderId: string;
            registerId?: string;
            payments: PaymentRecord[];
            finalPaymentMethod?: PaymentMethod;
          };
          const targetRegisterId =
            payload.registerId || payload.payments?.[0]?.registerId || activeCashRegister?.id;
          if (!payload.orderId || !targetRegisterId || !Array.isArray(payload.payments) || payload.payments.length === 0) {
            await updateOfflineMutationStatus(mut.id, 'conflict', 'Datos de pago offline incompletos para conciliación.');
            continue;
          }

          await runTransaction(db, async tx => {
            const orderRef = doc(db, 'orders', payload.orderId);
            const regRef = doc(db, 'cash_registers', targetRegisterId);
            const payRefs = payload.payments.map(p => doc(db, 'payments', p.id));

            const [orderSnap, regSnap, ...paySnaps] = await Promise.all([
              tx.get(orderRef),
              tx.get(regRef),
              ...payRefs.map(ref => tx.get(ref)),
            ]);

            if (!orderSnap.exists()) {
              throw new Error('CONFLICT: La orden ya no existe en Firestore.');
            }
            const liveOrder = orderSnap.data() as RestaurantOrder;
            const regData = regSnap.exists() ? (regSnap.data() as CashRegister) : undefined;
            const existingIds = new Set<string>();
            paySnaps.forEach((snap, idx) => {
              if (snap.exists()) existingIds.add(payload.payments[idx].id);
            });

            const evalRes = evaluateTransactionalPayment({
              liveOrder,
              registerStatus: regData?.status,
              existingPaymentIds: existingIds,
              incomingPayments: payload.payments,
            });

            if (!evalRes.ok) {
              throw new Error(`CONFLICT: ${evalRes.error}`);
            }
            if (evalRes.idempotentReplay || !regData) {
              return;
            }

            const nowIso = new Date().toISOString();
            for (const pay of evalRes.paymentsToWrite) {
              tx.set(doc(db, 'payments', pay.id), sanitizeForFirestore(pay));
              const movId = `cm_sale_${pay.id}`;
              tx.set(
                doc(db, 'cash_movements', movId),
                sanitizeForFirestore({
                  id: movId,
                  registerId: targetRegisterId,
                  type: 'sale',
                  amount: pay.amount,
                  paymentMethod: pay.method,
                  referenceId: payload.orderId,
                  description: `Cobro offline sincronizado ${liveOrder.orderNumber} (${pay.method.toUpperCase()})`,
                  performedBy: pay.performedBy || getActorName(),
                  createdAt: pay.createdAt || nowIso,
                })
              );
            }

            const nextReg: CashRegister = {
              ...regData,
              cashSales: (regData.cashSales || 0) + evalRes.addCash,
              sinpeSales: (regData.sinpeSales || 0) + evalRes.addSinpe,
              cardSales: (regData.cardSales || 0) + evalRes.addCard,
            };
            tx.update(regRef, {
              cashSales: nextReg.cashSales,
              sinpeSales: nextReg.sinpeSales,
              cardSales: nextReg.cardSales,
              expectedCash: calculateExpectedCash(nextReg),
            });

            const currentOp = resolveOperationalStatus(liveOrder);
            tx.set(
              orderRef,
              sanitizeForFirestore({
                ...liveOrder,
                paidAmount: evalRes.nextPaidTotal,
                financialStatus: evalRes.nextFinStatus,
                paymentStatus: evalRes.nextFinStatus,
                paymentMethod: payload.finalPaymentMethod || liveOrder.paymentMethod || payload.payments[0].method,
                paidAt: evalRes.isNowFullyPaid ? nowIso : liveOrder.paidAt,
                status: toLegacyOrderStatus(currentOp, evalRes.nextFinStatus),
                updatedAt: nowIso,
              }),
              { merge: true }
            );
          });

          await removeOfflineMutation(mut.id);
        } else {
          await updateOfflineMutationStatus(mut.id, 'conflict', `Tipo de mutación no reconocido: ${mut.type}`);
        }
      } catch (err: any) {
        const msg = err?.message || 'Error de sincronización';
        const nextStatus = msg.startsWith('CONFLICT:') ? 'conflict' : 'failed';
        await updateOfflineMutationStatus(mut.id, nextStatus, msg);
      }
    }

    const remaining = await getOfflinePendingCount();
    setPendingOfflineCount(remaining);
  }, [currentUser, isStaff, activeCashRegister?.id, getActorName]);

  const getOfflineQueueDetails = useCallback(async (): Promise<OfflineQueueDetails> => {
    const [queuedOrders, queuedMutations] = await Promise.all([
      getOfflineOrders(),
      getOfflineMutations(),
    ]);
    return { orders: queuedOrders, mutations: queuedMutations };
  }, []);

  const discardOfflineOrder = useCallback(async (orderId: string) => {
    await removeOfflineOrder(orderId);
    const remaining = await getOfflinePendingCount();
    setPendingOfflineCount(remaining);
  }, []);

  const discardOfflineMutation = useCallback(async (mutationId: string) => {
    await removeOfflineMutation(mutationId);
    const remaining = await getOfflinePendingCount();
    setPendingOfflineCount(remaining);
  }, []);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      syncOfflineQueue();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    getOfflinePendingCount().then(setPendingOfflineCount).catch(() => {});

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [syncOfflineQueue]);

  // ------------------------------------------------------------------------
  // RESTAURANT CONFIG & CATALOG IMPORT
  // ------------------------------------------------------------------------
  const updateRestaurantConfig = async (patch: Partial<RestaurantConfig>) => {
    if (!isAdmin) throw new Error('Solo el administrador puede modificar la configuración.');
    const next: RestaurantConfig = {
      ...restaurantConfig,
      ...patch,
      updatedAt: new Date().toISOString(),
      updatedBy: getActorName(),
    };
    await setDoc(doc(db, 'restaurant_config', 'main'), sanitizeForFirestore(next), { merge: true });
    setRestaurantConfig(next);
    await addAuditLog('update_config', 'restaurant_config', 'main', 'Actualización de configuración operativa');
  };

  const importPollosKarenOfficialMenu = async (options?: { updateExistingPrices?: boolean }) => {
    if (!isAdmin) throw new Error('Solo el administrador puede importar el catálogo oficial.');
    const batch = writeBatch(db);
    let categoriesAdded = 0;
    let productsAdded = 0;
    let productsUpdated = 0;

    const existingCatIds = new Set(categories.map(c => c.id));
    const existingProdById = new Map(products.map(p => [p.id, p]));
    const existingProdByName = new Map(products.map(p => [p.name.trim().toLowerCase(), p]));

    for (const cat of POLLOS_KAREN_CATEGORIES) {
      if (!existingCatIds.has(cat.id)) {
        batch.set(doc(db, 'categories', cat.id), sanitizeForFirestore(cat));
        categoriesAdded += 1;
      }
    }

    const nowIso = new Date().toISOString();
    for (const prod of POLLOS_KAREN_PRODUCTS) {
      const match =
        existingProdById.get(prod.id) || existingProdByName.get(prod.name.trim().toLowerCase());
      if (!match) {
        batch.set(
          doc(db, 'products', prod.id),
          sanitizeForFirestore({ ...prod, updatedAt: nowIso })
        );
        productsAdded += 1;
      } else if (options?.updateExistingPrices && match.price !== prod.price) {
        batch.update(
          doc(db, 'products', match.id),
          sanitizeForFirestore({
            price: prod.price,
            description: prod.description || match.description,
            breakfastOnly: prod.breakfastOnly,
            dayOfWeek: prod.dayOfWeek,
            updatedAt: nowIso,
          })
        );
        productsUpdated += 1;
      }
    }

    if (categoriesAdded > 0 || productsAdded > 0 || productsUpdated > 0) {
      await batch.commit();
      await addAuditLog(
        'save_product',
        'products',
        POLLOS_KAREN_PRODUCTS[0].id,
        'Importación revisada de catálogo oficial Pollos Karen',
        `Categorías nuevas: ${categoriesAdded}, Productos nuevos: ${productsAdded}, Precios actualizados: ${productsUpdated}`
      );
    }

    return { categoriesAdded, productsAdded, productsUpdated };
  };

  // ------------------------------------------------------------------------
  // TABLES & INDEPENDENT PER-TABLE ORDER MANAGEMENT
  // ------------------------------------------------------------------------
  const stashCurrentUnsavedTableDraft = (prevOrder: RestaurantOrder | null) => {
    if (!prevOrder || prevOrder.serviceType !== 'mesa' || !prevOrder.tableId) return;
    const isPersisted = orders.some(o => o.id === prevOrder.id);
    if (!isPersisted && prevOrder.items.length > 0) {
      tableDraftsRef.current[prevOrder.tableId] = prevOrder;
    } else if (!isPersisted && prevOrder.items.length === 0) {
      delete tableDraftsRef.current[prevOrder.tableId];
    }
  };

  const openOrderInPOS = (order: RestaurantOrder) => {
    stashCurrentUnsavedTableDraft(currentOrder);
    if (order.serviceType === 'mesa' && order.tableId) {
      const matchedTable = tables.find(t => t.id === order.tableId) || null;
      selectedTableIdRef.current = matchedTable?.id || order.tableId;
      setSelectedTable(matchedTable);
      if (matchedTable) {
        delete tableDraftsRef.current[matchedTable.id];
      }
    } else {
      selectedTableIdRef.current = null;
      setSelectedTable(null);
    }
    setCurrentOrder(order);
  };

  const selectTable = (table: RestaurantTable | null) => {
    stashCurrentUnsavedTableDraft(currentOrder);

    if (!table) {
      selectedTableIdRef.current = null;
      setSelectedTable(null);
      return;
    }

    const liveTable = tables.find(t => t.id === table.id) || table;
    selectedTableIdRef.current = liveTable.id;
    setSelectedTable(liveTable);

    // 1. Prefer the exact order linked on the table document if still active
    const linkedOrder = liveTable.currentOrderId
      ? orders.find(o => o.id === liveTable.currentOrderId && isOrderActiveInPOS(o))
      : undefined;

    // 2. Fallback: find any active mesa order for this table in live orders
    const fallbackActiveOrder =
      linkedOrder ||
      orders.find(
        o => o.serviceType === 'mesa' && o.tableId === liveTable.id && isOrderActiveInPOS(o)
      );

    if (fallbackActiveOrder) {
      delete tableDraftsRef.current[liveTable.id];
      setCurrentOrder(fallbackActiveOrder);
      return;
    }

    // 3. If table has a linked order ID not present in the recent 250-order window, hydrate from Firestore
    if (liveTable.currentOrderId && isOnline) {
      const targetTableId = liveTable.id;
      const targetOrderId = liveTable.currentOrderId;
      getDoc(doc(db, 'orders', targetOrderId))
        .then(snap => {
          if (selectedTableIdRef.current !== targetTableId) return;
          if (snap.exists()) {
            const fetched = { id: snap.id, ...snap.data() } as RestaurantOrder;
            if (isOrderActiveInPOS(fetched)) {
              delete tableDraftsRef.current[targetTableId];
              setCurrentOrder(fetched);
              return;
            }
          }
        })
        .catch(() => {});
    }

    // 4. Restore unsaved draft for this specific table if one exists, otherwise create a fresh draft
    const savedDraft = tableDraftsRef.current[liveTable.id];
    if (savedDraft) {
      setCurrentOrder(savedDraft);
      return;
    }

    createNewOrder('mesa', liveTable);
  };

  const updateTableStatus = async (
    tableId: string,
    status: RestaurantTable['status'],
    currentOrderId?: string | null
  ) => {
    const payload: Record<string, any> = {
      status,
      updatedAt: new Date().toISOString(),
    };
    if (currentOrderId !== undefined) {
      payload.currentOrderId = currentOrderId || null;
    }
    await updateDoc(doc(db, 'tables', tableId), sanitizeForFirestore(payload));
  };

  const addTable = async (
    name: string,
    number: number,
    type: 'table' | 'bar',
    seats: number
  ) => {
    if (!isAdmin) throw new Error('Solo el administrador puede agregar mesas.');
    const id = `${type === 'bar' ? 'barra' : 'mesa'}-${number}-${Date.now().toString(36).slice(-3)}`;
    const newTable: RestaurantTable = {
      id,
      name: name.trim(),
      number,
      type,
      seats,
      active: true,
      status: 'libre',
      updatedAt: new Date().toISOString(),
    };
    await setDoc(doc(db, 'tables', id), sanitizeForFirestore(newTable));
    await addAuditLog('create', 'tables', id, `Creación de mesa/barra: ${name}`);
  };

  const toggleTableActive = async (tableId: string) => {
    if (!isAdmin) throw new Error('Solo el administrador puede habilitar o deshabilitar mesas.');
    const tbl = tables.find(t => t.id === tableId);
    if (!tbl) return;
    await updateDoc(doc(db, 'tables', tableId), {
      active: !tbl.active,
      updatedAt: new Date().toISOString(),
    });
    await addAuditLog('toggle_active', 'tables', tableId, `Mesa ${tbl.name} -> ${!tbl.active ? 'Activa' : 'Inactiva'}`);
  };

  // ------------------------------------------------------------------------
  // ORDER CREATION & LOCAL DRAFT EDITING
  // ------------------------------------------------------------------------
  const recalculateDraft = useCallback(
    (order: RestaurantOrder): RestaurantOrder => {
      const totals = calculateOrderTotalsDetailed(order.items, order.serviceType, {
        tableServicePercent: restaurantConfig.tableServicePercent,
        expressDeliveryFee:
          order.serviceType === 'expres'
            ? order.deliveryDetails?.deliveryFee ?? restaurantConfig.expressDeliveryFee
            : 0,
        discount: order.discount || 0,
      });
      return {
        ...order,
        subtotal: totals.subtotal,
        serviceCharge: totals.serviceCharge,
        deliveryFee: totals.deliveryFee,
        discount: totals.discount,
        total: totals.total,
        updatedAt: new Date().toISOString(),
      };
    },
    [restaurantConfig]
  );

  const createNewOrder = (serviceType: ServiceType, table?: RestaurantTable): RestaurantOrder => {
    const nowIso = new Date().toISOString();
    const resolvedTable =
      serviceType === 'mesa'
        ? table
          ? tables.find(t => t.id === table.id) || table
          : undefined
        : undefined;

    if (resolvedTable) {
      delete tableDraftsRef.current[resolvedTable.id];
      selectedTableIdRef.current = resolvedTable.id;
      setSelectedTable(resolvedTable);
    }

    const newOrd: RestaurantOrder = recalculateDraft({
      id: `ord_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      orderNumber: createDraftOrderNumber(serviceType),
      serviceType,
      tableId: resolvedTable?.id,
      tableName: resolvedTable?.name,
      items: [],
      status: 'pending',
      operationalStatus: 'pending_auth',
      financialStatus: 'unpaid',
      paymentStatus: 'unpaid',
      paidAmount: 0,
      subtotal: 0,
      serviceCharge: 0,
      deliveryFee: serviceType === 'expres' ? restaurantConfig.expressDeliveryFee : 0,
      discount: 0,
      total: 0,
      operationalDate: getCostaRicaDateString(),
      source: 'pos',
      createdBy: getActorName(),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    setCurrentOrder(newOrd);
    return newOrd;
  };

  const addItemToCurrentOrder = (
    product: ProductItem,
    protein?: CasadoProtein,
    notes?: string
  ) => {
    setCurrentOrder(prev => {
      let baseOrder = prev;
      if (!baseOrder) {
        const nowIso = new Date().toISOString();
        const defaultTable =
          selectedTable ||
          tables.find(t => t.active && t.status === 'libre') ||
          tables.find(t => t.active);
        const fallbackService: ServiceType = defaultTable ? 'mesa' : 'ventana';
        if (defaultTable && !selectedTable) {
          selectedTableIdRef.current = defaultTable.id;
          setSelectedTable(defaultTable);
        }
        baseOrder = recalculateDraft({
          id: `ord_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          orderNumber: createDraftOrderNumber(fallbackService),
          serviceType: fallbackService,
          tableId: fallbackService === 'mesa' ? defaultTable?.id : undefined,
          tableName: fallbackService === 'mesa' ? defaultTable?.name : undefined,
          items: [],
          status: 'pending',
          operationalStatus: 'pending_auth',
          financialStatus: 'unpaid',
          paymentStatus: 'unpaid',
          paidAmount: 0,
          subtotal: 0,
          serviceCharge: 0,
          deliveryFee: 0,
          discount: 0,
          total: 0,
          operationalDate: getCostaRicaDateString(),
          source: 'pos',
          createdBy: getActorName(),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }

      if (
        resolveFinancialStatus(baseOrder) === 'paid' ||
        baseOrder.status === 'cancelled' ||
        baseOrder.operationalStatus === 'cancelled'
      ) {
        return baseOrder;
      }

      const cleanNotes = notes?.trim() || undefined;
      const existingIdx = baseOrder.items.findIndex(
        it =>
          it.productId === product.id &&
          it.selectedProtein === protein &&
          (it.notes || '') === (cleanNotes || '')
      );

      let nextItems: OrderLineItem[];
      if (existingIdx >= 0) {
        nextItems = baseOrder.items.map((it, idx) =>
          idx === existingIdx
            ? {
                ...it,
                quantity: it.quantity + 1,
                subtotal: (it.quantity + 1) * it.price,
              }
            : it
        );
      } else {
        const line: OrderLineItem = {
          id: `line_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          productId: product.id,
          name: product.name,
          price: product.price,
          quantity: 1,
          isCasado: Boolean(product.isCasado || protein),
          selectedProtein: protein,
          notes: cleanNotes,
          subtotal: product.price,
          deductedQuantity: 0,
        };
        nextItems = [...baseOrder.items, line];
      }

      return recalculateDraft({ ...baseOrder, items: nextItems });
    });
  };

  const updateOrderItemQuantity = (lineItemId: string, delta: number) => {
    setCurrentOrder(prev => {
      if (!prev) return prev;
      if (
        resolveFinancialStatus(prev) === 'paid' ||
        prev.status === 'cancelled' ||
        prev.operationalStatus === 'cancelled'
      ) {
        return prev;
      }
      const nextItems = prev.items
        .map(it => {
          if (it.id !== lineItemId) return it;
          const nextQty = it.quantity + delta;
          if (nextQty <= 0) return null;
          return { ...it, quantity: nextQty, subtotal: nextQty * it.price };
        })
        .filter(Boolean) as OrderLineItem[];
      return recalculateDraft({ ...prev, items: nextItems });
    });
  };

  const removeOrderItem = (lineItemId: string) => {
    setCurrentOrder(prev => {
      if (!prev) return prev;
      if (
        resolveFinancialStatus(prev) === 'paid' ||
        prev.status === 'cancelled' ||
        prev.operationalStatus === 'cancelled'
      ) {
        return prev;
      }
      const nextItems = prev.items.filter(it => it.id !== lineItemId);
      return recalculateDraft({ ...prev, items: nextItems });
    });
  };

  const setOrderObservations = (observations: string) => {
    setCurrentOrder(prev => (prev ? { ...prev, observations } : prev));
  };

  const setOrderDeliveryDetails = (details: DeliveryDetails | undefined) => {
    setCurrentOrder(prev => {
      if (!prev) return prev;
      const normalized = details
        ? normalizeDeliveryDetails(details, restaurantConfig.expressDeliveryFee)
        : undefined;
      return recalculateDraft({ ...prev, deliveryDetails: normalized });
    });
  };

  const setOrderDiscount = (discount: number, reason?: string) => {
    setCurrentOrder(prev => {
      if (!prev) return prev;
      if (resolveFinancialStatus(prev) === 'paid') return prev;
      const safeDiscount = Math.max(0, Number(discount) || 0);
      return recalculateDraft({
        ...prev,
        discount: safeDiscount,
        discountReason: reason?.trim() || prev.discountReason,
      });
    });
  };

  // ------------------------------------------------------------------------
  // HISTORICAL SEQUENCE SEED HELPER (FOR ATOMIC /counters/orders BOOTSTRAP)
  // ------------------------------------------------------------------------
  const collectHistoricalOrderNumbers = async (): Promise<string[]> => {
    const nums = orders.map(o => o.orderNumber);
    if (historicalMaxSeqRef.current === 0 && isOnline) {
      try {
        const snap = await getDocs(
          query(collection(db, 'orders'), orderBy('createdAt', 'desc'), limit(250))
        );
        snap.docs.forEach(d => {
          const ordNum = (d.data() as RestaurantOrder).orderNumber;
          if (ordNum) {
            nums.push(ordNum);
            const seq = extractSequenceFromOrderNumber(ordNum);
            if (seq > historicalMaxSeqRef.current) {
              historicalMaxSeqRef.current = seq;
            }
          }
        });
      } catch {
        // Fallback safely to in-memory orders
      }
    }
    return nums;
  };

  // ------------------------------------------------------------------------
  // SAVE ORDER (ATOMIC TRANSACTION: COUNTER + TABLE LOCK + DELTA INVENTORY)
  // ------------------------------------------------------------------------
  const saveActiveOrder = async (): Promise<{
    success: boolean;
    order?: RestaurantOrder;
    error?: string;
  }> => {
    if (!currentOrder) return { success: false, error: 'No hay una orden activa.' };
    if (currentOrder.items.length === 0) {
      return { success: false, error: 'Debe agregar al menos un producto a la orden.' };
    }
    if (currentOrder.status === 'cancelled' || currentOrder.operationalStatus === 'cancelled') {
      return { success: false, error: 'No se puede modificar una orden anulada.' };
    }
    if (resolveFinancialStatus(currentOrder) === 'paid') {
      return {
        success: false,
        error: 'Esta orden ya fue pagada. Puede marcarla entregada o reimprimir su comanda.',
      };
    }

    if (currentOrder.serviceType === 'mesa' && !currentOrder.tableId) {
      return { success: false, error: 'Seleccione una mesa válida antes de guardar la comanda.' };
    }

    let normalizedDelivery = currentOrder.deliveryDetails;
    if (currentOrder.serviceType === 'expres') {
      if (!restaurantConfig.expressEnabled) {
        return {
          success: false,
          error: 'El servicio Exprés se encuentra deshabilitado en la configuración actual.',
        };
      }
      if (
        restaurantConfig.expressMinOrder > 0 &&
        currentOrder.subtotal < restaurantConfig.expressMinOrder
      ) {
        return {
          success: false,
          error: `El monto mínimo para pedidos Exprés es de ₡${restaurantConfig.expressMinOrder}.`,
        };
      }
      if (currentOrder.deliveryDetails) {
        if (!isDeliveryWithinCoverage(currentOrder.deliveryDetails)) {
          return {
            success: false,
            error: `El pedido exprés requiere confirmación de cobertura dentro del radio de ${restaurantConfig.expressMaxRadiusKm} km en La Uruca.`,
          };
        }
        normalizedDelivery = normalizeDeliveryDetails(
          currentOrder.deliveryDetails,
          restaurantConfig.expressDeliveryFee
        );
      }
    }

    const nowIso = new Date().toISOString();
    const existingLocal = orders.find(o => o.id === currentOrder.id);
    const currentOpStatus = resolveOperationalStatus(currentOrder);
    const nextOpStatus: OperationalOrderStatus =
      currentOpStatus === 'pending_auth' || currentOpStatus === 'draft'
        ? 'authorized'
        : currentOpStatus;

    const baseOrder: RestaurantOrder = recalculateDraft({
      ...currentOrder,
      deliveryDetails: normalizedDelivery,
      operationalStatus: nextOpStatus,
      financialStatus: resolveFinancialStatus(currentOrder),
      status: toLegacyOrderStatus(nextOpStatus, resolveFinancialStatus(currentOrder)),
      authorizedAt:
        nextOpStatus === 'authorized' && !currentOrder.authorizedAt
          ? nowIso
          : currentOrder.authorizedAt,
      updatedAt: nowIso,
      changeHistory: [
        ...(currentOrder.changeHistory || []),
        {
          timestamp: nowIso,
          user: getActorName(),
          action: existingLocal ? 'Comanda actualizada' : 'Comanda guardada en POS',
        },
      ],
    });

    if (!isOnline) {
      const offlineOrder: RestaurantOrder = {
        ...baseOrder,
        orderNumber: isPendingOrderNumber(baseOrder.orderNumber)
          ? `${baseOrder.serviceType === 'mesa' ? 'M' : baseOrder.serviceType === 'ventana' ? 'V' : 'E'}-OFF-${Date.now().toString(36).slice(-4).toUpperCase()}`
          : baseOrder.orderNumber,
      };
      await saveOfflineOrder(offlineOrder, currentUser?.uid);
      setPendingOfflineCount(await getOfflinePendingCount());
      setOrders(prev => [offlineOrder, ...prev.filter(o => o.id !== offlineOrder.id)]);
      if (offlineOrder.tableId) {
        delete tableDraftsRef.current[offlineOrder.tableId];
      }
      setCurrentOrder(offlineOrder);
      return { success: true, order: offlineOrder };
    }

    const historicalOrderNumbers = await collectHistoricalOrderNumbers();

    try {
      let committedOrder: RestaurantOrder = baseOrder;

      await runTransaction(db, async tx => {
        const orderRef = doc(db, 'orders', baseOrder.id);
        const counterRef = doc(db, 'counters', 'orders');
        const tableRef =
          baseOrder.serviceType === 'mesa' && baseOrder.tableId
            ? doc(db, 'tables', baseOrder.tableId)
            : null;

        const [orderSnap, counterSnap, tableSnap] = await Promise.all([
          tx.get(orderRef),
          tx.get(counterRef),
          tableRef ? tx.get(tableRef) : Promise.resolve(null),
        ]);

        let otherOrderSnap = null;
        if (tableSnap?.exists()) {
          const liveTable = tableSnap.data() as RestaurantTable;
          if (liveTable.currentOrderId && liveTable.currentOrderId !== baseOrder.id) {
            otherOrderSnap = await tx.get(doc(db, 'orders', liveTable.currentOrderId));
          }
        }

        // Prevent two devices from opening incompatible accounts on the same table
        if (tableRef) {
          const liveTable = tableSnap?.exists()
            ? ({ id: tableSnap.id, ...tableSnap.data() } as RestaurantTable)
            : null;
          const existingTableOrder = otherOrderSnap?.exists()
            ? ({ id: otherOrderSnap.id, ...otherOrderSnap.data() } as RestaurantOrder)
            : null;
          const tableGuard = evaluateTableAssignment({
            liveTable,
            incomingOrderId: baseOrder.id,
            existingTableOrder,
          });
          if (!tableGuard.ok) {
            throw new Error(tableGuard.error || 'Conflicto de mesa en otro dispositivo.');
          }
        }

        const liveOrder = orderSnap.exists()
          ? ({ id: orderSnap.id, ...orderSnap.data() } as RestaurantOrder)
          : null;

        if (liveOrder) {
          if (liveOrder.status === 'cancelled' || liveOrder.operationalStatus === 'cancelled') {
            throw new Error('Esta comanda fue anulada en otro dispositivo.');
          }
          if (resolveFinancialStatus(liveOrder) === 'paid') {
            throw new Error('Esta comanda ya fue pagada en otro dispositivo.');
          }
        }

        // Allocate strictly monotonic persistent order number if new or draft placeholder
        let resolvedOrderNumber = liveOrder?.orderNumber || baseOrder.orderNumber;
        if (!orderSnap.exists() || isPendingOrderNumber(resolvedOrderNumber)) {
          const liveCounterSeq = counterSnap.exists()
            ? Number((counterSnap.data() as OrderCounter).lastSequence || 0)
            : 0;
          const { nextSequence, historicalMax } = computeNextOrderSequence(
            Math.max(liveCounterSeq, historicalMaxSeqRef.current),
            historicalOrderNumbers
          );
          resolvedOrderNumber = generateOrderNumber(baseOrder.serviceType, nextSequence);
          historicalMaxSeqRef.current = Math.max(historicalMaxSeqRef.current, nextSequence);

          if (counterSnap.exists()) {
            tx.update(counterRef, {
              lastSequence: nextSequence,
              updatedAt: nowIso,
            });
          } else {
            tx.set(counterRef, {
              id: 'orders',
              lastSequence: nextSequence,
              updatedAt: nowIso,
              initializedFromHistoricalMax: Math.max(historicalMax, historicalMaxSeqRef.current - 1),
            });
          }
        }

        // Preserve any already-deducted quantities recorded on liveOrder to prevent duplicate inventory deductions
        const mergedItems: OrderLineItem[] = baseOrder.items.map(item => {
          const liveLine = liveOrder?.items?.find(li => li.id === item.id);
          const alreadyDeducted = Math.max(
            Number(item.deductedQuantity || 0),
            Number(liveLine?.deductedQuantity || 0)
          );
          return {
            ...item,
            deductedQuantity: alreadyDeducted,
          };
        });

        let finalItems = mergedItems;
        let inventoryDeducted = Boolean(liveOrder?.inventoryDeducted || baseOrder.inventoryDeducted);
        let inventoryDeductedAt = liveOrder?.inventoryDeductedAt || baseOrder.inventoryDeductedAt;

        // Atomic delta inventory deduction on POS save (independent of KDS; zero duplicate deduction)
        if (restaurantConfig.inventoryDeductionTrigger === 'kitchen_auth') {
          const plan = computeOrderInventoryDeductionPlan({
            items: mergedItems,
            isAdmin,
            recipes,
            recipeFormulas,
            inventory,
          });
          if (plan.deltas.length > 0) {
            const qtySignature = plan.updatedItems
              .map((i: OrderLineItem) => `${i.deductedQuantity || 0}`)
              .join('_')
              .slice(0, 24);
            for (const d of plan.deltas) {
              tx.update(doc(db, 'inventory_items', d.itemId), {
                currentStock: increment(-d.deltaQty),
                updatedAt: nowIso,
              });
              const movId = buildDeterministicInventoryMovementId(
                baseOrder.id,
                d.itemId,
                `save_${qtySignature}`
              );
              tx.set(
                doc(db, 'inventory_movements', movId),
                sanitizeForFirestore({
                  id: movId,
                  itemId: d.itemId,
                  itemName: d.itemName,
                  type: 'consumption',
                  quantity: d.deltaQty,
                  previousStock: d.previousStock,
                  newStock: d.newStock,
                  reason: `Consumo automático orden ${resolvedOrderNumber}`,
                  referenceId: baseOrder.id,
                  performedBy: getActorName(),
                  createdAt: nowIso,
                })
              );
            }
            finalItems = plan.updatedItems;
            inventoryDeducted = true;
            inventoryDeductedAt = inventoryDeductedAt || nowIso;
          }
        }

        const livePaid = Number(liveOrder?.paidAmount ?? baseOrder.paidAmount ?? 0);
        const liveFin = resolveFinancialStatus({
          ...baseOrder,
          paidAmount: livePaid,
          financialStatus: liveOrder?.financialStatus ?? baseOrder.financialStatus,
          paymentStatus: liveOrder?.paymentStatus ?? baseOrder.paymentStatus,
        });

        committedOrder = {
          ...baseOrder,
          orderNumber: resolvedOrderNumber,
          items: finalItems,
          paidAmount: livePaid,
          financialStatus: liveFin,
          paymentStatus: toLegacyPaymentStatus(liveFin),
          status: toLegacyOrderStatus(nextOpStatus, liveFin),
          inventoryDeducted,
          inventoryDeductedAt,
          updatedAt: nowIso,
        };

        if (orderSnap.exists()) {
          tx.update(
            orderRef,
            sanitizeForFirestore({
              orderNumber: committedOrder.orderNumber,
              tableId: committedOrder.tableId,
              tableName: committedOrder.tableName,
              items: committedOrder.items,
              observations: committedOrder.observations,
              subtotal: committedOrder.subtotal,
              serviceCharge: committedOrder.serviceCharge,
              deliveryFee: committedOrder.deliveryFee,
              discount: committedOrder.discount,
              total: committedOrder.total,
              status: committedOrder.status,
              operationalStatus: committedOrder.operationalStatus,
              financialStatus: committedOrder.financialStatus,
              paymentStatus: committedOrder.paymentStatus,
              authorizedAt: committedOrder.authorizedAt,
              deliveryDetails: committedOrder.deliveryDetails,
              inventoryDeducted: committedOrder.inventoryDeducted,
              inventoryDeductedAt: committedOrder.inventoryDeductedAt,
              changeHistory: committedOrder.changeHistory,
              updatedAt: nowIso,
            })
          );
        } else {
          tx.set(orderRef, sanitizeForFirestore(committedOrder));
        }

        if (tableRef && tableSnap?.exists()) {
          const liveTable = tableSnap.data() as RestaurantTable;
          const release = shouldReleaseTableForOrder(committedOrder);
          const nextTableStatus = release
            ? 'libre'
            : liveTable.status === 'pendiente_pago' && liveFin !== 'paid'
              ? 'pendiente_pago'
              : 'activa';
          tx.update(tableRef, {
            status: nextTableStatus,
            currentOrderId: release ? null : committedOrder.id,
            updatedAt: nowIso,
          });
        }
      });

      if (committedOrder.tableId) {
        delete tableDraftsRef.current[committedOrder.tableId];
      }
      setCurrentOrder(committedOrder);
      return { success: true, order: committedOrder };
    } catch (error: any) {
      handleFirestoreError(error, OperationType.WRITE, `orders/${baseOrder.id}`);
      return {
        success: false,
        error: error?.message || 'Error guardando la orden en Firestore.',
      };
    }
  };

  const markOrderDelivered = async (
    orderId: string
  ): Promise<{ success: boolean; error?: string }> => {
    const nowIso = new Date().toISOString();

    try {
      let updatedLocalPatch: Partial<RestaurantOrder> | null = null;

      await runTransaction(db, async tx => {
        const orderRef = doc(db, 'orders', orderId);
        const orderSnap = await tx.get(orderRef);
        if (!orderSnap.exists()) {
          throw new Error('La comanda no existe en Firestore.');
        }

        const liveOrder = { id: orderSnap.id, ...orderSnap.data() } as RestaurantOrder;
        const currentOp = resolveOperationalStatus(liveOrder);
        const transition = canTransitionOperationalStatus(currentOp, 'delivered', role || '');
        if (!transition.allowed) {
          throw new Error(transition.reason || 'Transición operativa no permitida.');
        }

        const tableRef =
          liveOrder.serviceType === 'mesa' && liveOrder.tableId
            ? doc(db, 'tables', liveOrder.tableId)
            : null;
        const tableSnap = tableRef ? await tx.get(tableRef) : null;

        const finStatus = resolveFinancialStatus(liveOrder);
        const nextLegacyStatus = toLegacyOrderStatus('delivered', finStatus);
        const nextHistory = [
          ...(liveOrder.changeHistory || []),
          {
            timestamp: nowIso,
            user: getActorName(),
            action: 'Orden marcada como entregada',
          },
        ];

        // Strictly update only allowlisted operational fields (works for both unpaid & paid orders in firestore.rules)
        tx.update(
          orderRef,
          sanitizeForFirestore({
            operationalStatus: 'delivered',
            status: nextLegacyStatus,
            deliveredAt: nowIso,
            updatedAt: nowIso,
            changeHistory: nextHistory,
          })
        );

        // Release table ONLY if order is ALSO fully paid AND table still points to this exact order
        if (tableRef && tableSnap?.exists() && finStatus === 'paid') {
          const liveTable = tableSnap.data() as RestaurantTable;
          if (!liveTable.currentOrderId || liveTable.currentOrderId === orderId) {
            tx.update(tableRef, {
              status: 'libre',
              currentOrderId: null,
              updatedAt: nowIso,
            });
          }
        }

        updatedLocalPatch = {
          operationalStatus: 'delivered',
          status: nextLegacyStatus,
          deliveredAt: nowIso,
          updatedAt: nowIso,
          changeHistory: nextHistory,
        };
      });

      if (updatedLocalPatch) {
        setCurrentOrder(prev =>
          prev && prev.id === orderId ? { ...prev, ...updatedLocalPatch } : prev
        );
      }

      return { success: true };
    } catch (error: any) {
      handleFirestoreError(error, OperationType.UPDATE, `orders/${orderId}`);
      return {
        success: false,
        error: error?.message || 'No se pudo marcar la comanda como entregada.',
      };
    }
  };

  const updateOrderStatus = async (orderId: string, status: OrderStatus) => {
    if (status === 'completed' || status === 'served') {
      await markOrderDelivered(orderId);
      return;
    }
    const target = orders.find(o => o.id === orderId);
    const currentOp = target ? resolveOperationalStatus(target) : 'pending_auth';
    const mappedOp: OperationalOrderStatus =
      status === 'in_kitchen'
        ? 'authorized'
        : status === 'cancelled'
          ? 'cancelled'
          : 'pending_auth';

    const transition = canTransitionOperationalStatus(currentOp, mappedOp, role || '');
    if (!transition.allowed) {
      throw new Error(transition.reason || 'Transición de estado no permitida.');
    }

    const nowIso = new Date().toISOString();
    await updateDoc(doc(db, 'orders', orderId), {
      status,
      operationalStatus: mappedOp,
      updatedAt: nowIso,
    });
  };

  // ------------------------------------------------------------------------
  // TABLE OPERATIONS: TRANSFER, MERGE, SPLIT BILL
  // ------------------------------------------------------------------------
  const transferTableOrder = async (
    orderId: string,
    targetTableId: string
  ): Promise<{ success: boolean; error?: string }> => {
    const order = orders.find(o => o.id === orderId);
    const targetTable = tables.find(t => t.id === targetTableId);
    if (!order || !targetTable) return { success: false, error: 'Orden o mesa destino no válida.' };
    if (targetTable.status !== 'libre') {
      return { success: false, error: `La mesa ${targetTable.name} ya está ocupada.` };
    }

    const nowIso = new Date().toISOString();
    const batch = writeBatch(db);
    if (order.tableId) {
      batch.update(doc(db, 'tables', order.tableId), {
        status: 'libre',
        currentOrderId: null,
        updatedAt: nowIso,
      });
    }
    batch.update(doc(db, 'tables', targetTable.id), {
      status: 'activa',
      currentOrderId: order.id,
      updatedAt: nowIso,
    });
    batch.update(doc(db, 'orders', order.id), {
      tableId: targetTable.id,
      tableName: targetTable.name,
      updatedAt: nowIso,
    });
    await batch.commit();
    return { success: true };
  };

  const mergeTableOrders = async (
    sourceOrderId: string,
    targetOrderId: string
  ): Promise<{ success: boolean; error?: string }> => {
    if (sourceOrderId === targetOrderId) {
      return { success: false, error: 'Seleccione dos órdenes distintas.' };
    }
    const source = orders.find(o => o.id === sourceOrderId);
    const target = orders.find(o => o.id === targetOrderId);
    if (!source || !target) return { success: false, error: 'Órdenes no encontradas.' };
    if (resolveFinancialStatus(source) === 'paid' || resolveFinancialStatus(target) === 'paid') {
      return { success: false, error: 'No se pueden fusionar órdenes ya pagadas.' };
    }

    const nowIso = new Date().toISOString();
    const mergedItems = [...target.items, ...source.items];
    const recalculated = recalculateDraft({
      ...target,
      items: mergedItems,
      observations: [target.observations, source.observations].filter(Boolean).join(' | ') || undefined,
      updatedAt: nowIso,
    });

    const batch = writeBatch(db);
    batch.set(doc(db, 'orders', target.id), sanitizeForFirestore(recalculated), { merge: true });
    batch.update(doc(db, 'orders', source.id), {
      status: 'cancelled',
      operationalStatus: 'cancelled',
      cancelReason: `Fusionada con orden ${target.orderNumber}`,
      cancelledAt: nowIso,
      cancelledBy: getActorName(),
      updatedAt: nowIso,
    });
    if (source.tableId) {
      batch.update(doc(db, 'tables', source.tableId), {
        status: 'libre',
        currentOrderId: null,
        updatedAt: nowIso,
      });
    }
    await batch.commit();
    return { success: true };
  };

  const splitOrderItems = async (
    orderId: string,
    splitSelections: Array<{ lineItemId: string; quantity: number }>
  ): Promise<{ success: boolean; newOrder?: RestaurantOrder; error?: string }> => {
    const source = orders.find(o => o.id === orderId);
    if (!source) return { success: false, error: 'Orden original no encontrada.' };
    if (resolveFinancialStatus(source) === 'paid') {
      return { success: false, error: 'No se puede dividir una orden ya pagada.' };
    }

    const splitItems: OrderLineItem[] = [];
    const remainingItems: OrderLineItem[] = [];

    for (const item of source.items) {
      const sel = splitSelections.find(s => s.lineItemId === item.id);
      const splitQty = sel ? Math.min(Math.max(0, Math.floor(sel.quantity)), item.quantity) : 0;
      const remQty = item.quantity - splitQty;
      const origDeducted = Number(item.deductedQuantity || 0);
      const splitDeducted = Math.min(origDeducted, splitQty);
      const remDeducted = Math.max(0, origDeducted - splitDeducted);

      if (splitQty > 0) {
        splitItems.push({
          ...item,
          id: `line_sp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          quantity: splitQty,
          subtotal: splitQty * item.price,
          deductedQuantity: splitDeducted,
        });
      }
      if (remQty > 0) {
        remainingItems.push({
          ...item,
          quantity: remQty,
          subtotal: remQty * item.price,
          deductedQuantity: remDeducted,
        });
      }
    }

    if (splitItems.length === 0 || remainingItems.length === 0) {
      return {
        success: false,
        error: 'Seleccione una parte de los platillos (deben quedar ítems en ambas cuentas).',
      };
    }

    const nowIso = new Date().toISOString();
    const { publicTrackingCode: _legacyTracking, ...sourceWithoutLegacy } = source;
    const updatedSource = recalculateDraft({ ...source, items: remainingItems, updatedAt: nowIso });
    const newSplitOrder = recalculateDraft({
      ...sourceWithoutLegacy,
      id: `ord_sp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      orderNumber: `${source.orderNumber}-B`,
      items: splitItems,
      paidAmount: 0,
      financialStatus: 'unpaid',
      paymentStatus: 'unpaid',
      splitFromOrderId: source.id,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const batch = writeBatch(db);
    batch.set(doc(db, 'orders', updatedSource.id), sanitizeForFirestore(updatedSource), {
      merge: true,
    });
    batch.set(doc(db, 'orders', newSplitOrder.id), sanitizeForFirestore(newSplitOrder));
    await batch.commit();
    return { success: true, newOrder: newSplitOrder };
  };

  // ------------------------------------------------------------------------
  // ORDER CANCELLATION (ADMIN ONLY, EXPLICIT INVENTORY DISPOSITION)
  // ------------------------------------------------------------------------
  const cancelOrder = async (
    orderId: string,
    reason: string,
    inventoryDisposition: 'restored' | 'waste' | 'none' = 'none'
  ) => {
    if (!isAdmin) throw new Error('Solo el administrador puede anular órdenes.');
    const order = orders.find(o => o.id === orderId);
    if (!order) throw new Error('Orden no encontrada.');
    if (order.status === 'cancelled') return;

    const nowIso = new Date().toISOString();
    const wasPaid = resolveFinancialStatus(order) === 'paid' || (order.paidAmount || 0) > 0;

    // 1. Update order & free table
    const batch = writeBatch(db);
    batch.update(
      doc(db, 'orders', orderId),
      sanitizeForFirestore({
        status: 'cancelled',
        operationalStatus: 'cancelled',
        financialStatus: wasPaid ? 'refunded' : 'unpaid',
        paymentStatus: wasPaid ? 'refunded' : 'unpaid',
        cancelReason: reason,
        inventoryDisposition,
        cancelledAt: nowIso,
        cancelledBy: getActorName(),
        updatedAt: nowIso,
      })
    );
    if (order.tableId) {
      batch.update(doc(db, 'tables', order.tableId), {
        status: 'libre',
        currentOrderId: null,
        updatedAt: nowIso,
      });
    }

    // 2. Refund confirmed payments linked to this order if any
    const orderPayments = payments.filter(p => p.orderId === orderId && p.status === 'confirmed');
    let cashToRefund = 0;
    for (const p of orderPayments) {
      batch.update(
        doc(db, 'payments', p.id),
        sanitizeForFirestore({
          status: 'refunded',
          refundedAt: nowIso,
          refundedBy: getActorName(),
          refundReason: reason,
        })
      );
      if (p.method === 'efectivo') cashToRefund += p.amount;
    }

    if (cashToRefund === 0 && wasPaid && order.paymentMethod === 'efectivo') {
      cashToRefund = order.total;
    }

    if (cashToRefund > 0 && activeCashRegister) {
      const nextRefunds = (activeCashRegister.cashRefunds || 0) + cashToRefund;
      const nextExpected = calculateExpectedCash({
        ...activeCashRegister,
        cashRefunds: nextRefunds,
      });
      batch.update(doc(db, 'cash_registers', activeCashRegister.id), {
        cashRefunds: nextRefunds,
        expectedCash: nextExpected,
      });
      const movId = `cm_ref_${orderId}_${Date.now().toString(36)}`;
      batch.set(
        doc(db, 'cash_movements', movId),
        sanitizeForFirestore({
          id: movId,
          registerId: activeCashRegister.id,
          type: 'refund',
          amount: cashToRefund,
          paymentMethod: 'efectivo',
          referenceId: orderId,
          description: `Devolución por anulación ${order.orderNumber}: ${reason}`,
          performedBy: getActorName(),
          createdAt: nowIso,
        })
      );
    }

    // 3. Explicit Inventory Disposition (NEVER blindly return cooked food to stock!)
    if (order.inventoryDeducted && inventoryDisposition !== 'none') {
      for (const item of order.items) {
        const deductedUnits = Number(item.deductedQuantity || item.quantity || 0);
        if (deductedUnits <= 0) continue;
        const rec = recipes.find(
          r => r.productId === item.productId && (!r.protein || r.protein === item.selectedProtein)
        );
        if (!rec || !rec.autoDeductEnabled) continue;

        for (const ing of rec.ingredients) {
          const invItem = inventory.find(i => i.id === ing.itemId);
          if (!invItem) continue;
          const calc = calculateIngredientConsumption(
            deductedUnits,
            rec.yieldPortions || 1,
            ing.quantity,
            ing.unit,
            invItem.unit
          );
          if (!calc.compatible || calc.deductedQty <= 0) continue;

          const movId = `inv_can_${orderId}_${invItem.id}_${Date.now().toString(36)}`;
          if (inventoryDisposition === 'restored') {
            batch.update(doc(db, 'inventory_items', invItem.id), {
              currentStock: increment(calc.deductedQty),
              updatedAt: nowIso,
            });
            batch.set(
              doc(db, 'inventory_movements', movId),
              sanitizeForFirestore({
                id: movId,
                itemId: invItem.id,
                itemName: invItem.name,
                type: 'return',
                quantity: calc.deductedQty,
                previousStock: invItem.currentStock,
                newStock: Math.round((invItem.currentStock + calc.deductedQty) * 1000) / 1000,
                reason: `Restitución por anulación sin preparar (${order.orderNumber})`,
                referenceId: orderId,
                performedBy: getActorName(),
                createdAt: nowIso,
              })
            );
          } else if (inventoryDisposition === 'waste') {
            batch.set(
              doc(db, 'inventory_movements', movId),
              sanitizeForFirestore({
                id: movId,
                itemId: invItem.id,
                itemName: invItem.name,
                type: 'waste',
                quantity: calc.deductedQty,
                previousStock: invItem.currentStock,
                newStock: invItem.currentStock,
                reason: `Merma por anulación de orden preparada (${order.orderNumber}): ${reason}`,
                referenceId: orderId,
                performedBy: getActorName(),
                createdAt: nowIso,
              })
            );
          }
        }
      }
    }

    await batch.commit();
    await addAuditLog(
      'cancel_order',
      'orders',
      orderId,
      reason,
      `Orden ${order.orderNumber} anulada. Inventario: ${inventoryDisposition}. Reembolso efectivo: ₡${cashToRefund}.`
    );
  };

  // ------------------------------------------------------------------------
  // PERSISTENT PAYMENTS (IDEMPOTENT, TRANSACTIONAL & CONNECTION-SAFE)
  // ------------------------------------------------------------------------
  const verifyPaymentAttempt = async (
    orderId: string,
    expectedPaymentIds: string[]
  ): Promise<PaymentVerificationResult> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        outcome: 'unreachable',
        message: 'Sin conexión a internet. Reconecte para verificar el estado del cobro en Firestore.',
      };
    }

    try {
      const [orderSnap, ...paySnaps] = await Promise.all([
        getDoc(doc(db, 'orders', orderId)),
        ...expectedPaymentIds.map(id => getDoc(doc(db, 'payments', id))),
      ]);

      const foundPayments: PaymentRecord[] = [];
      for (const snap of paySnaps) {
        if (snap.exists()) {
          foundPayments.push({ id: snap.id, ...snap.data() } as PaymentRecord);
        }
      }

      const liveOrder = orderSnap.exists()
        ? ({ id: orderSnap.id, ...orderSnap.data() } as RestaurantOrder)
        : undefined;

      if (expectedPaymentIds.length > 0 && foundPayments.length === expectedPaymentIds.length) {
        if (liveOrder && currentOrder?.id === liveOrder.id) {
          setCurrentOrder(liveOrder);
        }
        return {
          outcome: 'confirmed',
          payments: foundPayments,
          order: liveOrder,
          message: 'El servidor confirmó que el cobro ya fue registrado correctamente.',
        };
      }

      if (liveOrder && resolveFinancialStatus(liveOrder) === 'paid') {
        if (currentOrder?.id === liveOrder.id) {
          setCurrentOrder(liveOrder);
        }
        return {
          outcome: 'already_paid',
          order: liveOrder,
          payments: foundPayments,
          message: 'Esta orden ya figura como pagada en el servidor. No se requiere volver a cobrar.',
        };
      }

      return {
        outcome: 'not_found',
        order: liveOrder,
        message:
          'Confirmado en servidor: el cobro NO se registró. Puede reintentar de forma segura con la misma clave idempotente.',
      };
    } catch (err: any) {
      return {
        outcome: 'unreachable',
        message:
          err?.message || 'No se pudo consultar Firestore. Mantenga el estado pendiente hasta recuperar conexión.',
      };
    }
  };

  const recordOrderPayment = async (
    orderId: string,
    entries: PaymentEntryInput[],
    options?: { attemptKey?: string }
  ): Promise<{
    success: boolean;
    status: PaymentSubmissionStatus;
    attemptKey?: string;
    expectedPaymentIds?: string[];
    change?: number;
    payments?: PaymentRecord[];
    order?: RestaurantOrder;
    isFullyPaid?: boolean;
    error?: string;
  }> => {
    if (!hasOpenCashRegister || !activeCashRegister) {
      return {
        success: false,
        status: 'rejected',
        error: 'La caja está cerrada. Debe abrir un turno de caja antes de registrar cobros.',
      };
    }

    if (inFlightPaymentsRef.current.has(orderId)) {
      return {
        success: false,
        status: 'rejected',
        error: 'Ya hay un cobro en proceso para esta orden. Espere confirmación del servidor.',
      };
    }

    const order =
      orders.find(o => o.id === orderId) || (currentOrder?.id === orderId ? currentOrder : null);
    if (!order) {
      return { success: false, status: 'rejected', error: 'Orden no encontrada.' };
    }
    if (!order.items || order.items.length === 0) {
      return { success: false, status: 'rejected', error: 'La orden no tiene productos.' };
    }
    if (order.status === 'cancelled' || order.operationalStatus === 'cancelled') {
      return { success: false, status: 'rejected', error: 'No se puede cobrar una orden anulada.' };
    }

    const currentFin = resolveFinancialStatus(order);
    if (currentFin === 'paid') {
      return {
        success: false,
        status: 'rejected',
        error: 'Esta orden ya fue cobrada en su totalidad.',
      };
    }

    if (order.serviceType === 'mesa' && !order.tableId) {
      return {
        success: false,
        status: 'rejected',
        error: 'La orden de mesa no tiene una mesa válida asignada.',
      };
    }

    let normalizedDelivery = order.deliveryDetails;
    if (order.serviceType === 'expres' && order.deliveryDetails) {
      if (!isDeliveryWithinCoverage(order.deliveryDetails)) {
        return {
          success: false,
          status: 'rejected',
          error: `El pedido exprés requiere confirmación de cobertura dentro del radio de ${restaurantConfig.expressMaxRadiusKm} km.`,
        };
      }
      normalizedDelivery = normalizeDeliveryDetails(
        order.deliveryDetails,
        restaurantConfig.expressDeliveryFee
      );
    }

    if (!entries || entries.length === 0) {
      return {
        success: false,
        status: 'rejected',
        error: 'Debe especificar al menos un método de pago.',
      };
    }

    const alreadyPaid = Number(order.paidAmount || 0);
    const remainingDue = Math.max(0, Math.round(order.total - alreadyPaid));

    let totalApplied = 0;
    let totalChange = 0;

    for (const entry of entries) {
      const amt = Math.round(Number(entry.amount) || 0);
      if (amt <= 0) {
        return {
          success: false,
          status: 'rejected',
          error: 'Todos los montos de pago deben ser mayores a ₡0.',
        };
      }
      if (entry.method === 'sinpe' && entry.sinpeReference?.trim()) {
        const cleanRef = entry.sinpeReference.trim().toLowerCase();
        const duplicate = payments.find(
          p =>
            p.status === 'confirmed' &&
            p.sinpeReference?.trim().toLowerCase() === cleanRef &&
            p.orderId !== orderId
        );
        if (duplicate) {
          return {
            success: false,
            status: 'rejected',
            error: `El comprobante SINPE "${entry.sinpeReference.trim()}" ya fue registrado en la orden ${duplicate.orderNumber}.`,
          };
        }
      }
      if (entry.method === 'efectivo' && entry.receivedCash !== undefined) {
        if (entry.receivedCash < amt) {
          return {
            success: false,
            status: 'rejected',
            error: 'El efectivo recibido es menor al monto a aplicar en efectivo.',
          };
        }
        totalChange += Math.round(entry.receivedCash - amt);
      }
      totalApplied += amt;
    }

    if (totalApplied > remainingDue) {
      return {
        success: false,
        status: 'rejected',
        error: `El monto total aplicado (₡${totalApplied}) supera el saldo pendiente (₡${remainingDue}).`,
      };
    }

    const nowIso = new Date().toISOString();
    const usedMethods = new Set<string>(entries.map(e => e.method));
    const priorPayments = payments.filter(p => p.orderId === orderId && p.status === 'confirmed');
    priorPayments.forEach(p => usedMethods.add(p.method));
    const finalPaymentMethod: PaymentMethod =
      usedMethods.size > 1 ? 'mixto' : (entries[0].method as PaymentMethod);

    const attemptKey =
      options?.attemptKey?.trim() ||
      `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    const createdPayments: PaymentRecord[] = entries.map((e, idx) => {
      const idempKey = buildDeterministicPaymentId(orderId, attemptKey, idx, e.method);
      return {
        id: idempKey,
        orderId,
        orderNumber: order.orderNumber,
        registerId: activeCashRegister.id,
        amount: Math.round(e.amount),
        method: e.method,
        status: 'confirmed',
        receivedCash: e.receivedCash,
        changeGiven:
          e.method === 'efectivo' && e.receivedCash !== undefined
            ? Math.max(0, Math.round(e.receivedCash - e.amount))
            : undefined,
        sinpeReference: e.sinpeReference?.trim() || undefined,
        cardAuthCode: e.cardAuthCode?.trim() || undefined,
        idempotencyKey: idempKey,
        performedBy: getActorName(),
        performedByUid: currentUser?.uid,
        createdAt: nowIso,
      };
    });

    const expectedPaymentIds = createdPayments.map(p => p.id);

    // NEVER claim a payment is confirmed when offline — require server verification first
    if (!isOnline || (typeof navigator !== 'undefined' && !navigator.onLine)) {
      return {
        success: false,
        status: 'pending_verification',
        attemptKey,
        expectedPaymentIds,
        error:
          'Sin conexión a internet. El cobro NO fue confirmado por Firestore. Restablezca la conexión y verifique el estado antes de reintentar.',
      };
    }

    inFlightPaymentsRef.current.add(orderId);
    const historicalOrderNumbers = await collectHistoricalOrderNumbers();

    try {
      let txFullyPaid = false;
      let committedOrder: RestaurantOrder = order;
      let committedPayments: PaymentRecord[] = createdPayments;

      await runTransaction(db, async tx => {
        const orderRef = doc(db, 'orders', orderId);
        const regRef = doc(db, 'cash_registers', activeCashRegister.id);
        const counterRef = doc(db, 'counters', 'orders');
        const tableRef =
          order.serviceType === 'mesa' && order.tableId ? doc(db, 'tables', order.tableId) : null;
        const payRefs = createdPayments.map(p => doc(db, 'payments', p.id));

        const [orderSnap, regSnap, counterSnap, tableSnap, ...paySnaps] = await Promise.all([
          tx.get(orderRef),
          tx.get(regRef),
          tx.get(counterRef),
          tableRef ? tx.get(tableRef) : Promise.resolve(null),
          ...payRefs.map(ref => tx.get(ref)),
        ]);

        let otherOrderSnap = null;
        if (tableSnap?.exists()) {
          const liveTable = tableSnap.data() as RestaurantTable;
          if (liveTable.currentOrderId && liveTable.currentOrderId !== orderId) {
            otherOrderSnap = await tx.get(doc(db, 'orders', liveTable.currentOrderId));
          }
        }

        // If paying directly without prior save, verify table lock atomically
        if (!orderSnap.exists() && tableRef) {
          const tableGuard = evaluateTableAssignment({
            liveTable: tableSnap?.exists()
              ? ({ id: tableSnap.id, ...tableSnap.data() } as RestaurantTable)
              : null,
            incomingOrderId: orderId,
            existingTableOrder: otherOrderSnap?.exists()
              ? ({ id: otherOrderSnap.id, ...otherOrderSnap.data() } as RestaurantOrder)
              : null,
          });
          if (!tableGuard.ok) {
            throw new Error(tableGuard.error || 'Conflicto de mesa en otro dispositivo.');
          }
        }

        const baseLiveOrder: RestaurantOrder = orderSnap.exists()
          ? ({ id: orderSnap.id, ...orderSnap.data() } as RestaurantOrder)
          : { ...order, deliveryDetails: normalizedDelivery };

        const regData = regSnap.exists() ? (regSnap.data() as CashRegister) : undefined;
        const existingPayIds = new Set<string>();
        paySnaps.forEach((snap, idx) => {
          if (snap.exists()) existingPayIds.add(createdPayments[idx].id);
        });

        const evaluation = evaluateTransactionalPayment({
          liveOrder: baseLiveOrder,
          registerStatus: regData?.status,
          existingPaymentIds: existingPayIds,
          incomingPayments: createdPayments,
        });

        if (!evaluation.ok) {
          throw new Error(evaluation.error || 'No se pudo validar el cobro de forma atómica.');
        }

        txFullyPaid = evaluation.isNowFullyPaid;

        if (evaluation.idempotentReplay || !regData) {
          committedOrder = baseLiveOrder;
          committedPayments = paySnaps
            .filter(s => s.exists())
            .map(s => ({ id: s.id, ...s.data() }) as PaymentRecord);
          return;
        }

        // Allocate atomic persistent order number if paying an unsaved/draft order directly
        let resolvedOrderNumber = baseLiveOrder.orderNumber;
        if (!orderSnap.exists() || isPendingOrderNumber(resolvedOrderNumber)) {
          const liveCounterSeq = counterSnap.exists()
            ? Number((counterSnap.data() as OrderCounter).lastSequence || 0)
            : 0;
          const { nextSequence, historicalMax } = computeNextOrderSequence(
            Math.max(liveCounterSeq, historicalMaxSeqRef.current),
            historicalOrderNumbers
          );
          resolvedOrderNumber = generateOrderNumber(baseLiveOrder.serviceType, nextSequence);
          historicalMaxSeqRef.current = Math.max(historicalMaxSeqRef.current, nextSequence);

          if (counterSnap.exists()) {
            tx.update(counterRef, { lastSequence: nextSequence, updatedAt: nowIso });
          } else {
            tx.set(counterRef, {
              id: 'orders',
              lastSequence: nextSequence,
              updatedAt: nowIso,
              initializedFromHistoricalMax: Math.max(historicalMax, historicalMaxSeqRef.current - 1),
            });
          }
        }

        const finalPaymentsToWrite = evaluation.paymentsToWrite.map(p => ({
          ...p,
          orderNumber: resolvedOrderNumber,
        }));
        committedPayments = finalPaymentsToWrite;

        for (const pay of finalPaymentsToWrite) {
          tx.set(doc(db, 'payments', pay.id), sanitizeForFirestore(pay));

          const movId = `cm_sale_${pay.id}`;
          tx.set(
            doc(db, 'cash_movements', movId),
            sanitizeForFirestore({
              id: movId,
              registerId: activeCashRegister.id,
              type: 'sale',
              amount: pay.amount,
              paymentMethod: pay.method,
              referenceId: orderId,
              description: `Cobro ${resolvedOrderNumber} (${pay.method.toUpperCase()})${pay.sinpeReference ? ` Ref:${pay.sinpeReference}` : ''}`,
              performedBy: getActorName(),
              createdAt: nowIso,
            })
          );
        }

        const nextReg: CashRegister = {
          ...regData,
          cashSales: (regData.cashSales || 0) + evaluation.addCash,
          sinpeSales: (regData.sinpeSales || 0) + evaluation.addSinpe,
          cardSales: (regData.cardSales || 0) + evaluation.addCard,
        };
        const nextExpected = calculateExpectedCash(nextReg);

        tx.update(regRef, {
          cashSales: nextReg.cashSales,
          sinpeSales: nextReg.sinpeSales,
          cardSales: nextReg.cardSales,
          expectedCash: nextExpected,
        });

        // Atomic delta inventory deduction: guarantees direct checkout NEVER skips inventory
        // and save+pay NEVER double-deducts (and works for Colaborador within firestore.rules!)
        let nextItems = baseLiveOrder.items;
        let nextInventoryDeducted = Boolean(baseLiveOrder.inventoryDeducted);
        let nextInventoryDeductedAt = baseLiveOrder.inventoryDeductedAt;

        const shouldDeductInventoryNow =
          evaluation.isNowFullyPaid ||
          !orderSnap.exists() ||
          restaurantConfig.inventoryDeductionTrigger === 'kitchen_auth';

        if (shouldDeductInventoryNow) {
          const plan = computeOrderInventoryDeductionPlan({
            items: baseLiveOrder.items,
            isAdmin,
            recipes,
            recipeFormulas,
            inventory,
          });
          if (plan.deltas.length > 0) {
            const qtySignature = plan.updatedItems
              .map((i: OrderLineItem) => `${i.deductedQuantity || 0}`)
              .join('_')
              .slice(0, 24);
            for (const d of plan.deltas) {
              tx.update(doc(db, 'inventory_items', d.itemId), {
                currentStock: increment(-d.deltaQty),
                updatedAt: nowIso,
              });
              const invMovId = buildDeterministicInventoryMovementId(
                orderId,
                d.itemId,
                `pay_${qtySignature}`
              );
              tx.set(
                doc(db, 'inventory_movements', invMovId),
                sanitizeForFirestore({
                  id: invMovId,
                  itemId: d.itemId,
                  itemName: d.itemName,
                  type: 'consumption',
                  quantity: d.deltaQty,
                  previousStock: d.previousStock,
                  newStock: d.newStock,
                  reason: `Consumo automático orden ${resolvedOrderNumber}`,
                  referenceId: orderId,
                  performedBy: getActorName(),
                  createdAt: nowIso,
                })
              );
            }
            nextItems = plan.updatedItems;
            nextInventoryDeducted = true;
            nextInventoryDeductedAt = nextInventoryDeductedAt || nowIso;
          }
        }

        // CRITICAL: Paying an order NEVER marks operationalStatus as 'delivered'!
        // If paid directly from draft/pending_auth, mark 'authorized' (saved in POS) while remaining undelivered.
        const currentOp = resolveOperationalStatus(baseLiveOrder);
        const nextOp: OperationalOrderStatus =
          currentOp === 'draft' || currentOp === 'pending_auth' ? 'authorized' : currentOp;
        const nextLegacyStatus = toLegacyOrderStatus(nextOp, evaluation.nextFinStatus);

        committedOrder = {
          ...baseLiveOrder,
          orderNumber: resolvedOrderNumber,
          items: nextItems,
          operationalStatus: nextOp,
          authorizedAt:
            nextOp === 'authorized' && !baseLiveOrder.authorizedAt
              ? nowIso
              : baseLiveOrder.authorizedAt,
          paidAmount: evaluation.nextPaidTotal,
          financialStatus: evaluation.nextFinStatus,
          paymentStatus: toLegacyPaymentStatus(evaluation.nextFinStatus),
          paymentMethod: finalPaymentMethod,
          paidAt: evaluation.isNowFullyPaid ? nowIso : baseLiveOrder.paidAt,
          status: nextLegacyStatus,
          inventoryDeducted: nextInventoryDeducted,
          inventoryDeductedAt: nextInventoryDeductedAt,
          updatedAt: nowIso,
        };

        if (orderSnap.exists()) {
          tx.update(
            orderRef,
            sanitizeForFirestore({
              orderNumber: committedOrder.orderNumber,
              items: committedOrder.items,
              operationalStatus: committedOrder.operationalStatus,
              authorizedAt: committedOrder.authorizedAt,
              paidAmount: committedOrder.paidAmount,
              financialStatus: committedOrder.financialStatus,
              paymentStatus: committedOrder.paymentStatus,
              paymentMethod: committedOrder.paymentMethod,
              paidAt: committedOrder.paidAt,
              status: committedOrder.status,
              inventoryDeducted: committedOrder.inventoryDeducted,
              inventoryDeductedAt: committedOrder.inventoryDeductedAt,
              updatedAt: nowIso,
            })
          );
        } else {
          tx.set(orderRef, sanitizeForFirestore(committedOrder));
        }

        // Update or release table atomically (release ONLY when BOTH fully paid AND delivered)
        if (tableRef && tableSnap?.exists()) {
          const liveTable = tableSnap.data() as RestaurantTable;
          const release = shouldReleaseTableForOrder(committedOrder);
          if (!release || !liveTable.currentOrderId || liveTable.currentOrderId === orderId) {
            tx.update(tableRef, {
              status: release ? 'libre' : 'activa',
              currentOrderId: release ? null : orderId,
              updatedAt: nowIso,
            });
          }
        }
      });

      if (committedOrder.tableId) {
        delete tableDraftsRef.current[committedOrder.tableId];
      }
      if (currentOrder?.id === committedOrder.id) {
        setCurrentOrder(committedOrder);
      }

      return {
        success: true,
        status: 'confirmed',
        attemptKey,
        expectedPaymentIds,
        change: totalChange,
        payments: committedPayments,
        order: committedOrder,
        isFullyPaid: txFullyPaid,
      };
    } catch (error: any) {
      if (isLikelyNetworkOrAmbiguousError(error)) {
        return {
          success: false,
          status: 'pending_verification',
          attemptKey,
          expectedPaymentIds,
          error:
            'Se perdió la conexión o la respuesta del servidor fue interrumpida durante el cobro. Estado pendiente de verificación: compruebe el resultado antes de intentar cobrar nuevamente.',
        };
      }
      return {
        success: false,
        status: 'rejected',
        attemptKey,
        expectedPaymentIds,
        error: error?.message || 'Error procesando el cobro.',
      };
    } finally {
      inFlightPaymentsRef.current.delete(orderId);
    }
  };

  const completeOrderPayment = async (
    orderId: string,
    method: PaymentMethod,
    receivedCash?: number,
    meta?: { sinpeReference?: string; cardAuthCode?: string }
  ): Promise<{ success: boolean; change?: number; error?: string }> => {
    const order = orders.find(o => o.id === orderId) || (currentOrder?.id === orderId ? currentOrder : null);
    if (!order) return { success: false, error: 'Orden no encontrada.' };
    const remaining = Math.max(0, Math.round(order.total - (order.paidAmount || 0)));
    const resolvedMethod = method === 'mixto' ? 'efectivo' : method;
    return recordOrderPayment(orderId, [
      {
        method: resolvedMethod,
        amount: remaining,
        receivedCash,
        sinpeReference: meta?.sinpeReference,
        cardAuthCode: meta?.cardAuthCode,
      },
    ]);
  };

  const refundPayment = async (
    paymentId: string,
    reason: string
  ): Promise<{ success: boolean; error?: string }> => {
    if (!isAdmin) return { success: false, error: 'Solo un administrador puede emitir reembolsos.' };
    const pay = payments.find(p => p.id === paymentId);
    if (!pay) return { success: false, error: 'Pago no encontrado.' };
    if (pay.status !== 'confirmed') return { success: false, error: 'Este pago ya fue revertido.' };
    if (pay.method === 'efectivo' && !activeCashRegister) {
      return {
        success: false,
        error: 'Debe haber una caja abierta para registrar un reembolso en efectivo.',
      };
    }

    const nowIso = new Date().toISOString();
    const batch = writeBatch(db);
    batch.update(
      doc(db, 'payments', paymentId),
      sanitizeForFirestore({
        status: 'refunded',
        refundedAt: nowIso,
        refundedBy: getActorName(),
        refundReason: reason,
      })
    );

    const order = orders.find(o => o.id === pay.orderId);
    if (order) {
      const nextPaid = Math.max(0, (order.paidAmount || order.total) - pay.amount);
      const nextFin: FinancialOrderStatus =
        nextPaid <= 0 ? 'refunded' : nextPaid < order.total ? 'partially_paid' : 'paid';
      batch.update(doc(db, 'orders', order.id), {
        paidAmount: nextPaid,
        financialStatus: nextFin,
        paymentStatus: nextFin,
        updatedAt: nowIso,
      });
    }

    if (pay.method === 'efectivo' && activeCashRegister) {
      const nextRefunds = (activeCashRegister.cashRefunds || 0) + pay.amount;
      batch.update(doc(db, 'cash_registers', activeCashRegister.id), {
        cashRefunds: nextRefunds,
        expectedCash: calculateExpectedCash({ ...activeCashRegister, cashRefunds: nextRefunds }),
      });
      const movId = `cm_ref_${paymentId}`;
      batch.set(
        doc(db, 'cash_movements', movId),
        sanitizeForFirestore({
          id: movId,
          registerId: activeCashRegister.id,
          type: 'refund',
          amount: pay.amount,
          paymentMethod: 'efectivo',
          referenceId: pay.orderId,
          description: `Reembolso efectivo ${pay.orderNumber}: ${reason}`,
          performedBy: getActorName(),
          createdAt: nowIso,
        })
      );
    }

    await batch.commit();
    await addAuditLog('refund_payment', 'payments', paymentId, reason, `Monto: ₡${pay.amount}`);
    return { success: true };
  };

  // ------------------------------------------------------------------------
  // EXPLICIT CASH REGISTER OPERATIONS (OPEN / CLOSE / REOPEN / DEPOSIT / WITHDRAWAL)
  // ------------------------------------------------------------------------
  const openNewDayRegister = async (
    initialFloat: number,
    denominations?: DenominationCount[]
  ) => {
    const cleanFloat = Math.round(Number(initialFloat) || 0);
    if (cleanFloat < 0) throw new Error('El fondo inicial no puede ser negativo.');

    const today = getCostaRicaDateString();
    const alreadyOpenToday = cashRegistersHistory.find(
      r => r.date === today && r.status === 'open'
    );
    if (alreadyOpenToday) {
      throw new Error('Ya existe un turno de caja abierto para hoy.');
    }

    const nowIso = new Date().toISOString();
    const regId = `reg_${today}_${Date.now().toString(36).slice(-4)}`;
    const newReg: CashRegister = {
      id: regId,
      date: today,
      status: 'open',
      openedAt: nowIso,
      openedBy: getActorName(),
      initialCash: cleanFloat,
      openingDenominations: denominations,
      cashSales: 0,
      sinpeSales: 0,
      cardSales: 0,
      cashDeposits: 0,
      cashWithdrawals: 0,
      cashRefunds: 0,
      cashPurchases: 0,
      cashExpenses: 0,
      expectedCash: cleanFloat,
    };

    const batch = writeBatch(db);
    batch.set(doc(db, 'cash_registers', regId), sanitizeForFirestore(newReg));
    const movId = `cm_open_${regId}`;
    batch.set(
      doc(db, 'cash_movements', movId),
      sanitizeForFirestore({
        id: movId,
        registerId: regId,
        type: 'initial_float',
        amount: cleanFloat,
        paymentMethod: 'efectivo',
        referenceId: regId,
        description: `Apertura de caja — Fondo inicial (${today})`,
        performedBy: getActorName(),
        createdAt: nowIso,
      })
    );
    await batch.commit();

    await addAuditLog(
      'open_register',
      'cash_registers',
      regId,
      `Apertura explícita de turno con fondo ₡${cleanFloat}`
    );
  };

  const closeCashRegister = async (
    actualCash: number,
    notes?: string,
    denominations?: DenominationCount[],
    targetRegisterId?: string
  ): Promise<{ success: boolean; register?: CashRegister; error?: string }> => {
    const target = targetRegisterId
      ? cashRegistersHistory.find(r => r.id === targetRegisterId)
      : activeCashRegister;

    if (!target || target.status !== 'open') {
      return { success: false, error: 'No hay un turno de caja abierto para cerrar.' };
    }

    const counted = Math.round(Number(actualCash) || 0);
    if (counted < 0) {
      return { success: false, error: 'El efectivo contado no puede ser negativo.' };
    }

    const expected = calculateExpectedCash(target);
    const difference = Math.round(counted - expected);
    const nowIso = new Date().toISOString();
    const closePatch = buildCashRegisterClosePatch({
      expectedCash: expected,
      actualCash: counted,
      closedAt: nowIso,
      closedBy: getActorName(),
      notes: notes?.trim() || target.notes,
      closingDenominations: denominations,
    });

    const closedReg: CashRegister = {
      ...target,
      ...closePatch,
      status: 'closed',
    };

    await updateDoc(doc(db, 'cash_registers', target.id), sanitizeForFirestore(closePatch));
    await addAuditLog(
      'close_register',
      'cash_registers',
      target.id,
      notes?.trim() || 'Cierre formal de turno de caja',
      `Esperado: ₡${expected} | Contado: ₡${counted} | Diferencia: ₡${difference}`
    );

    return { success: true, register: closedReg };
  };

  const recordPhysicalCount = async (
    actualCash: number,
    notes?: string,
    denominations?: DenominationCount[]
  ) => {
    const res = await closeCashRegister(actualCash, notes, denominations);
    if (!res.success) throw new Error(res.error);
  };

  const reopenCashRegister = async (registerId: string, reason: string) => {
    if (!isAdmin) throw new Error('Solo el administrador puede reabrir una caja cerrada.');
    if (!reason.trim()) throw new Error('Debe indicar el motivo de reapertura.');
    const target = cashRegistersHistory.find(r => r.id === registerId);
    if (!target) throw new Error('Caja no encontrada.');

    const nowIso = new Date().toISOString();
    await updateDoc(
      doc(db, 'cash_registers', registerId),
      sanitizeForFirestore({
        status: 'open',
        reopenedAt: nowIso,
        reopenedBy: getActorName(),
        reopenReason: reason.trim(),
      })
    );
    await addAuditLog('reopen_register', 'cash_registers', registerId, reason.trim());
  };

  const recordCashDrawerMovement = async (
    type: 'deposit' | 'withdrawal',
    amount: number,
    reason: string
  ) => {
    if (!isAdmin) throw new Error('Solo el administrador puede registrar ingresos o retiros de caja.');
    if (!activeCashRegister || activeCashRegister.status !== 'open') {
      throw new Error('Debe tener una caja abierta para registrar movimientos.');
    }
    const cleanAmt = Math.round(Number(amount) || 0);
    if (cleanAmt <= 0) throw new Error('El monto debe ser mayor a ₡0.');
    if (!reason.trim()) throw new Error('Debe indicar el motivo del movimiento.');

    const nowIso = new Date().toISOString();
    const nextReg: CashRegister = {
      ...activeCashRegister,
      cashDeposits:
        (activeCashRegister.cashDeposits || 0) + (type === 'deposit' ? cleanAmt : 0),
      cashWithdrawals:
        (activeCashRegister.cashWithdrawals || 0) + (type === 'withdrawal' ? cleanAmt : 0),
    };
    const nextExpected = calculateExpectedCash(nextReg);

    const batch = writeBatch(db);
    batch.update(doc(db, 'cash_registers', activeCashRegister.id), {
      cashDeposits: nextReg.cashDeposits,
      cashWithdrawals: nextReg.cashWithdrawals,
      expectedCash: nextExpected,
    });
    const movId = `cm_${type}_${Date.now().toString(36)}`;
    batch.set(
      doc(db, 'cash_movements', movId),
      sanitizeForFirestore({
        id: movId,
        registerId: activeCashRegister.id,
        type,
        amount: cleanAmt,
        paymentMethod: 'efectivo',
        referenceId: activeCashRegister.id,
        description: `${type === 'deposit' ? 'Ingreso manual' : 'Retiro de efectivo'}: ${reason.trim()}`,
        performedBy: getActorName(),
        createdAt: nowIso,
      })
    );
    await batch.commit();
    await addAuditLog(
      'cash_movement',
      'cash_registers',
      activeCashRegister.id,
      `${type === 'deposit' ? 'Ingreso' : 'Retiro'} ₡${cleanAmt}: ${reason.trim()}`
    );
  };

  // ------------------------------------------------------------------------
  // KITCHEN TICKET PRINTING
  // ------------------------------------------------------------------------
  const printOrderTicket = (order: RestaurantOrder) => {
    const previousPrints = kitchenTickets.filter(t => t.orderId === order.id).length;
    const isCopy = previousPrints > 0;
    const ticket: KitchenTicket = {
      ...createKitchenTicketFromOrder(order, isCopy, previousPrints),
      printedBy: getActorName(),
      documentType: 'kitchen_comanda',
      paperWidth: restaurantConfig.printerWidth,
    };
    setActiveTicketToPrint(ticket);
    const printRequested = printKitchenTicket(ticket, restaurantConfig.printerWidth);

    setDoc(doc(db, 'kitchen_tickets', ticket.id), sanitizeForFirestore(ticket)).catch(err =>
      console.warn('Error guardando registro de ticket:', err)
    );
    return { ticket, printRequested };
  };

  // ------------------------------------------------------------------------
  // RECIPES, PRODUCTS, WASTE & INVENTORY (ADMIN ONLY)
  // ------------------------------------------------------------------------
  const saveRecipe = async (recipe: Recipe) => {
    if (!isAdmin) throw new Error('Solo el administrador puede guardar recetas.');
    const nowIso = new Date().toISOString();
    const yieldPortions = Math.max(1, Number(recipe.yieldPortions) || 1);

    let totalBatchCost = 0;
    const formulaIngredients: RecipeFormulaDoc['ingredients'] = [];

    for (const ing of recipe.ingredients) {
      const invItem = inventory.find(i => i.id === ing.itemId);
      if (invItem) {
        const conv = convertToInventoryUnit(ing.quantity, ing.unit, 0, invItem.unit);
        if (conv.compatible) {
          totalBatchCost += conv.convertedQuantity * (invItem.averageCost || invItem.lastPurchaseCost || 0);
        }
        formulaIngredients.push({
          itemId: invItem.id,
          itemName: invItem.name,
          quantity: ing.quantity,
          unit: ing.unit,
          inventoryUnit: invItem.unit,
        });
      }
    }

    const calculatedCost = Math.round(totalBatchCost / yieldPortions);
    const finalRecipe: Recipe = {
      ...recipe,
      yieldPortions,
      calculatedCost,
      updatedAt: nowIso,
    };

    const formulaDoc: RecipeFormulaDoc = {
      id: recipe.id,
      productId: recipe.productId,
      protein: recipe.protein,
      yieldPortions,
      autoDeductEnabled: recipe.autoDeductEnabled,
      ingredients: formulaIngredients,
      updatedAt: nowIso,
    };

    const batch = writeBatch(db);
    batch.set(doc(db, 'recipes', recipe.id), sanitizeForFirestore(finalRecipe));
    batch.set(doc(db, 'recipe_formulas', recipe.id), sanitizeForFirestore(formulaDoc));
    await batch.commit();

    await addAuditLog(
      'save_recipe',
      'recipes',
      recipe.id,
      `Receta guardada: ${recipe.productName} (Rendimiento: ${yieldPortions}, Costo/porción: ₡${calculatedCost})`
    );
  };

  const toggleRecipeAutoDeduct = async (recipeId: string) => {
    if (!isAdmin) throw new Error('Solo el administrador puede cambiar descuento automático.');
    const rec = recipes.find(r => r.id === recipeId);
    if (!rec) return;
    const nextVal = !rec.autoDeductEnabled;
    const nowIso = new Date().toISOString();

    const batch = writeBatch(db);
    batch.update(doc(db, 'recipes', recipeId), {
      autoDeductEnabled: nextVal,
      updatedAt: nowIso,
    });
    batch.set(
      doc(db, 'recipe_formulas', recipeId),
      { autoDeductEnabled: nextVal, updatedAt: nowIso },
      { merge: true }
    );
    await batch.commit();
    await addAuditLog(
      'toggle_recipe_autodeduct',
      'recipes',
      recipeId,
      `Descuento automático ${nextVal ? 'activado' : 'desactivado'}`
    );
  };

  const saveProduct = async (product: ProductItem) => {
    if (!isAdmin) throw new Error('Solo el administrador puede editar productos.');
    const nowIso = new Date().toISOString();
    const finalProd = { ...product, updatedAt: nowIso };
    await setDoc(doc(db, 'products', product.id), sanitizeForFirestore(finalProd), { merge: true });
    await addAuditLog(
      'save_product',
      'products',
      product.id,
      `Producto guardado: ${product.name} (₡${product.price})`
    );
  };

  const registerWaste = async (
    itemId: string,
    quantity: number,
    reason: string,
    notes?: string
  ) => {
    if (!isAdmin) throw new Error('Solo el administrador puede registrar mermas.');
    const item = inventory.find(i => i.id === itemId);
    if (!item) throw new Error('Insumo no encontrado.');
    const qty = Number(quantity);
    if (!Number.isFinite(qty) || qty <= 0) throw new Error('Cantidad de merma inválida.');

    const nowIso = new Date().toISOString();
    const newStock = Math.max(0, Math.round((item.currentStock - qty) * 1000) / 1000);
    const movId = `inv_waste_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const batch = writeBatch(db);
    batch.update(doc(db, 'inventory_items', itemId), {
      currentStock: newStock,
      updatedAt: nowIso,
    });
    batch.set(
      doc(db, 'inventory_movements', movId),
      sanitizeForFirestore({
        id: movId,
        itemId,
        itemName: item.name,
        type: 'waste',
        quantity: qty,
        previousStock: item.currentStock,
        newStock,
        reason: notes ? `${reason} — ${notes}` : reason,
        performedBy: getActorName(),
        createdAt: nowIso,
      })
    );
    await batch.commit();
    await addAuditLog('waste_record', 'inventory_items', itemId, `Merma ${qty} ${item.unit}: ${reason}`);
  };

  const updateInventoryStock = async (itemId: string, newStock: number, reason: string) => {
    if (!isAdmin) throw new Error('Solo el administrador puede ajustar el inventario.');
    const item = inventory.find(i => i.id === itemId);
    if (!item) throw new Error('Insumo no encontrado.');
    if (newStock < 0) throw new Error('El stock no puede ser negativo.');

    const nowIso = new Date().toISOString();
    const movId = `inv_adj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const batch = writeBatch(db);
    batch.update(doc(db, 'inventory_items', itemId), {
      currentStock: newStock,
      updatedAt: nowIso,
    });
    batch.set(
      doc(db, 'inventory_movements', movId),
      sanitizeForFirestore({
        id: movId,
        itemId,
        itemName: item.name,
        type: 'adjustment',
        quantity: Math.round((newStock - item.currentStock) * 1000) / 1000,
        previousStock: item.currentStock,
        newStock,
        reason,
        performedBy: getActorName(),
        createdAt: nowIso,
      })
    );
    await batch.commit();
    await addAuditLog(
      'inventory_adjustment',
      'inventory_items',
      itemId,
      reason,
      `Stock: ${item.currentStock} -> ${newStock} ${item.unit}`
    );
  };

  const saveInventoryItem = async (
    itemInput: Omit<InventoryItem, 'id' | 'updatedAt'> & { id?: string }
  ): Promise<InventoryItem> => {
    if (!isAdmin) throw new Error('Solo el administrador puede crear o editar insumos.');
    const cleanName = itemInput.name.trim();
    if (!cleanName) throw new Error('El nombre del insumo es obligatorio.');
    const cleanStock = Math.max(0, Math.round((Number(itemInput.currentStock) || 0) * 1000) / 1000);
    const cleanMinStock =
      itemInput.minStock !== undefined && itemInput.minStock !== null
        ? Math.max(0, Math.round((Number(itemInput.minStock) || 0) * 1000) / 1000)
        : 0;
    const cleanAvgCost = Math.max(0, Math.round((Number(itemInput.averageCost) || 0) * 100) / 100);
    const nowIso = new Date().toISOString();

    const isNew = !itemInput.id;
    const id = itemInput.id || `inv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const existing = inventory.find(i => i.id === id);

    const nextItem: InventoryItem = {
      ...(existing || {}),
      ...itemInput,
      id,
      name: cleanName,
      currentStock: isNew ? cleanStock : existing ? existing.currentStock : cleanStock,
      minStock: cleanMinStock,
      averageCost: cleanAvgCost,
      lastPurchaseCost: itemInput.lastPurchaseCost ?? existing?.lastPurchaseCost ?? cleanAvgCost,
      updatedAt: nowIso,
    };

    const batch = writeBatch(db);
    batch.set(doc(db, 'inventory_items', id), sanitizeForFirestore(nextItem), { merge: true });
    if (isNew && cleanStock > 0) {
      const movId = `inv_init_${id}`;
      batch.set(
        doc(db, 'inventory_movements', movId),
        sanitizeForFirestore({
          id: movId,
          itemId: id,
          itemName: cleanName,
          type: 'adjustment',
          quantity: cleanStock,
          previousStock: 0,
          newStock: cleanStock,
          reason: 'Alta inicial de insumo en inventario',
          performedBy: getActorName(),
          createdAt: nowIso,
        })
      );
    }
    await batch.commit();
    await addAuditLog(
      'inventory_adjustment',
      'inventory_items',
      id,
      isNew ? `Alta de insumo: ${cleanName}` : `Edición de insumo: ${cleanName}`,
      `Unidad: ${nextItem.unit}, Stock mínimo: ${cleanMinStock}, Costo promedio: ₡${cleanAvgCost}`
    );
    return nextItem;
  };

  // ------------------------------------------------------------------------
  // SUPPLIERS & PURCHASES WITH CREDIT (CxP) & STRICT OPEN-REGISTER CHECK
  // ------------------------------------------------------------------------
  const saveSupplier = async (
    supplierInput: Omit<Supplier, 'id' | 'createdAt'> & { id?: string }
  ) => {
    if (!isAdmin) throw new Error('Solo el administrador puede gestionar proveedores.');
    const nowIso = new Date().toISOString();
    const id = supplierInput.id || `sup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const existing = suppliers.find(s => s.id === id);
    const finalSup: Supplier = {
      ...supplierInput,
      id,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    await setDoc(doc(db, 'suppliers', id), sanitizeForFirestore(finalSup), { merge: true });
    await addAuditLog('create', 'suppliers', id, `Proveedor guardado: ${finalSup.name}`);
  };

  const addPurchase = async (
    purchase: Omit<PurchaseRecord, 'id' | 'createdAt' | 'registeredBy'>
  ) => {
    if (!isAdmin) throw new Error('Solo el administrador puede registrar compras.');

    if (purchase.paidFromCashRegister && (!activeCashRegister || activeCashRegister.status !== 'open')) {
      throw new Error(
        'No se puede descontar una compra de la caja porque no hay un turno de caja abierto.'
      );
    }

    const nowIso = new Date().toISOString();
    const purchaseId = `pur_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const isCredit = purchase.paymentMethod === 'credito';
    const initialPaid = isCredit ? Number(purchase.paidAmount || 0) : purchase.total;
    const creditStatus: PurchaseRecord['creditStatus'] = isCredit
      ? initialPaid >= purchase.total
        ? 'paid'
        : initialPaid > 0
          ? 'partial'
          : 'pending'
      : 'paid';

    // Atomic duplicate invoice lock when vendor + purchaseNumber are present
    const lockId = buildPurchaseInvoiceLockId(purchase.vendor, purchase.purchaseNumber);

    const finalPurchase: PurchaseRecord = {
      ...purchase,
      id: purchaseId,
      creditStatus,
      paidAmount: initialPaid,
      registeredBy: getActorName(),
      createdAt: nowIso,
    };

    // Execute lock check, purchase write, stock updates, and cash deduction atomically in a transaction
    const matchedLines = purchase.items.map(line => {
      const normalizedUnit = normalizeUnitString(line.unit);
      const invItem = line.itemId
        ? inventory.find(i => i.id === line.itemId)
        : inventory.find(
            i =>
              i.name.trim().toLowerCase() ===
              (line.normalizedName || line.name).trim().toLowerCase()
          );
      return { line, normalizedUnit, invItem };
    });

    await runTransaction(db, async tx => {
      const lockRef = lockId ? doc(db, 'purchase_invoice_locks', lockId) : null;
      const regRef =
        purchase.paidFromCashRegister && activeCashRegister && !isCredit
          ? doc(db, 'cash_registers', activeCashRegister.id)
          : null;

      // All reads MUST precede writes in Firestore transactions
      const lockSnap = lockRef ? await tx.get(lockRef) : null;
      if (lockSnap && lockSnap.exists()) {
        throw new Error(
          `Factura duplicada detectada: ${purchase.vendor} #${purchase.purchaseNumber} ya fue registrada.`
        );
      }

      const regSnap = regRef ? await tx.get(regRef) : null;
      if (regRef && (!regSnap || !regSnap.exists() || regSnap.data()?.status !== 'open')) {
        throw new Error('La caja fue cerrada en otro dispositivo antes de registrar la compra.');
      }

      const liveInvSnaps = new Map<string, InventoryItem>();
      const uniqueInvIds = Array.from(
        new Set(matchedLines.filter(m => m.invItem).map(m => m.invItem!.id))
      );
      for (const invId of uniqueInvIds) {
        const snap = await tx.get(doc(db, 'inventory_items', invId));
        if (snap.exists()) {
          liveInvSnaps.set(invId, { id: snap.id, ...(snap.data() as Omit<InventoryItem, 'id'>) });
        }
      }

      if (lockRef) {
        tx.set(lockRef, {
          vendor: purchase.vendor,
          purchaseNumber: purchase.purchaseNumber,
          purchaseId,
          total: purchase.total,
          registeredAt: nowIso,
          registeredBy: getActorName(),
        });
      }
      tx.set(doc(db, 'purchases', purchaseId), sanitizeForFirestore(finalPurchase));

      for (const { line, normalizedUnit, invItem } of matchedLines) {
        const liveInv = invItem ? liveInvSnaps.get(invItem.id) || invItem : undefined;
        if (liveInv) {
          const conv = convertToInventoryUnit(
            line.quantity,
            normalizedUnit,
            line.unitCost || 0,
            liveInv.unit
          );
          const addedQty = conv.compatible ? conv.convertedQuantity : line.quantity;
          const unitCostInInvUnit = addedQty > 0 ? line.totalCost / addedQty : line.unitCost;
          const nextAvgCost = calculateWeightedAverageCost(
            liveInv.currentStock,
            liveInv.averageCost || liveInv.lastPurchaseCost || 0,
            addedQty,
            unitCostInInvUnit
          );
          const nextStock = Math.round((liveInv.currentStock + addedQty) * 1000) / 1000;

          tx.update(doc(db, 'inventory_items', liveInv.id), {
            currentStock: nextStock,
            averageCost: Math.round(nextAvgCost * 100) / 100,
            lastPurchaseCost: Math.round(unitCostInInvUnit * 100) / 100,
            updatedAt: nowIso,
          });
          // Update local map in case same item appears twice in one invoice
          liveInvSnaps.set(liveInv.id, {
            ...liveInv,
            currentStock: nextStock,
            averageCost: Math.round(nextAvgCost * 100) / 100,
          });

          const movId = `inv_pur_${purchaseId}_${liveInv.id}_${Math.random().toString(36).slice(2, 5)}`;
          tx.set(
            doc(db, 'inventory_movements', movId),
            sanitizeForFirestore({
              id: movId,
              itemId: liveInv.id,
              itemName: liveInv.name,
              type: 'purchase',
              quantity: addedQty,
              previousStock: liveInv.currentStock,
              newStock: nextStock,
              reason: `Compra ${purchase.vendor || ''} ${purchase.purchaseNumber || ''}`.trim(),
              referenceId: purchaseId,
              performedBy: getActorName(),
              createdAt: nowIso,
            })
          );
        } else {
          const newInvId = `inv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          tx.set(
            doc(db, 'inventory_items', newInvId),
            sanitizeForFirestore({
              id: newInvId,
              name: line.normalizedName || line.name,
              category: 'ingredientes',
              unit: normalizedUnit,
              currentStock: line.quantity,
              minStock: 2,
              averageCost: line.unitCost,
              lastPurchaseCost: line.unitCost,
              updatedAt: nowIso,
            })
          );
        }
      }

      if (regRef && regSnap) {
        const regData = regSnap.data() as CashRegister;
        const nextCashPurchases = (regData.cashPurchases || 0) + purchase.total;
        const nextExpected = calculateExpectedCash({
          ...regData,
          cashPurchases: nextCashPurchases,
        });
        tx.update(regRef, {
          cashPurchases: nextCashPurchases,
          expectedCash: nextExpected,
        });
        const movId = `cm_pur_${purchaseId}`;
        tx.set(
          doc(db, 'cash_movements', movId),
          sanitizeForFirestore({
            id: movId,
            registerId: regRef.id,
            type: 'purchase',
            amount: purchase.total,
            paymentMethod: 'efectivo',
            referenceId: purchaseId,
            description: `Compra a ${purchase.vendor || 'Proveedor'} ${purchase.purchaseNumber || ''}`.trim(),
            performedBy: getActorName(),
            createdAt: nowIso,
          })
        );
      }
    });
    await addAuditLog(
      'add_purchase',
      'purchases',
      purchaseId,
      `Compra registrada: ${purchase.vendor || 'Proveedor'} — ₡${purchase.total}`
    );
  };

  const recordCreditPurchasePayment = async (
    purchaseId: string,
    amount: number,
    method: 'efectivo' | 'transferencia' | 'tarjeta',
    paidFromCashRegister: boolean,
    notes?: string
  ) => {
    if (!isAdmin) throw new Error('Solo el administrador puede registrar abonos a proveedores.');
    const pur = purchases.find(p => p.id === purchaseId);
    if (!pur) throw new Error('Compra a crédito no encontrada.');

    const cleanAmt = Math.round(Number(amount) || 0);
    const currentPaid = Number(pur.paidAmount || 0);
    const pendingBalance = Math.max(0, pur.total - currentPaid);
    if (cleanAmt <= 0 || cleanAmt > pendingBalance) {
      throw new Error(`El monto del abono debe estar entre ₡1 y ₡${pendingBalance}.`);
    }
    if (paidFromCashRegister && (!activeCashRegister || activeCashRegister.status !== 'open')) {
      throw new Error('Debe haber un turno de caja abierto para pagar este abono desde caja.');
    }

    const nowIso = new Date().toISOString();
    const nextPaid = currentPaid + cleanAmt;
    const nextStatus: PurchaseRecord['creditStatus'] = nextPaid >= pur.total ? 'paid' : 'partial';
    const paymentEntry: CreditPaymentEntry = {
      id: `cpay_${Date.now().toString(36)}`,
      amount: cleanAmt,
      paymentMethod: method,
      paidFromCashRegister,
      paidAt: nowIso,
      paidBy: getActorName(),
      notes: notes?.trim() || undefined,
    };

    const batch = writeBatch(db);
    batch.update(
      doc(db, 'purchases', purchaseId),
      sanitizeForFirestore({
        paidAmount: nextPaid,
        creditStatus: nextStatus,
        creditPayments: [...(pur.creditPayments || []), paymentEntry],
      })
    );

    if (paidFromCashRegister && activeCashRegister) {
      const nextCashPurchases = (activeCashRegister.cashPurchases || 0) + cleanAmt;
      batch.update(doc(db, 'cash_registers', activeCashRegister.id), {
        cashPurchases: nextCashPurchases,
        expectedCash: calculateExpectedCash({
          ...activeCashRegister,
          cashPurchases: nextCashPurchases,
        }),
      });
      const movId = `cm_cpay_${paymentEntry.id}`;
      batch.set(
        doc(db, 'cash_movements', movId),
        sanitizeForFirestore({
          id: movId,
          registerId: activeCashRegister.id,
          type: 'purchase',
          amount: cleanAmt,
          paymentMethod: 'efectivo',
          referenceId: purchaseId,
          description: `Abono CxP ${pur.vendor || ''} ${pur.purchaseNumber || ''}`.trim(),
          performedBy: getActorName(),
          createdAt: nowIso,
        })
      );
    }

    await batch.commit();
    await addAuditLog(
      'credit_payment',
      'purchases',
      purchaseId,
      `Abono CxP ₡${cleanAmt} a ${pur.vendor || 'Proveedor'} (Estado: ${nextStatus})`
    );
  };

  // ------------------------------------------------------------------------
  // OPERATING EXPENSES
  // ------------------------------------------------------------------------
  const addExpense = async (expense: Omit<OperatingExpense, 'id' | 'createdAt' | 'status'>) => {
    if (!isAdmin) throw new Error('Solo el administrador puede registrar gastos.');
    const nowIso = new Date().toISOString();
    const id = `exp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const newExp: OperatingExpense = {
      ...expense,
      id,
      status: 'pending',
      createdAt: nowIso,
    };
    await setDoc(doc(db, 'operating_expenses', id), sanitizeForFirestore(newExp));
    await addAuditLog('add_expense', 'operating_expenses', id, `Gasto registrado: ${expense.name}`);
  };

  const updateExpense = async (
    expenseId: string,
    updates: Partial<Omit<OperatingExpense, 'id' | 'createdAt'>>
  ) => {
    if (!isAdmin) throw new Error('Solo el administrador puede editar gastos operativos.');
    const existing = expenses.find(e => e.id === expenseId);
    if (!existing) throw new Error('Gasto operativo no encontrado.');
    if (existing.status === 'paid') {
      throw new Error('No se puede editar un gasto ya pagado para preservar la integridad contable.');
    }
    const cleanPatch = sanitizeForFirestore({
      ...updates,
      name: updates.name !== undefined ? updates.name.trim() : existing.name,
      amount: updates.amount !== undefined ? Math.max(0, Number(updates.amount) || 0) : existing.amount,
    });
    await updateDoc(doc(db, 'operating_expenses', expenseId), cleanPatch);
    await addAuditLog(
      'add_expense',
      'operating_expenses',
      expenseId,
      `Edición de gasto: ${cleanPatch.name || existing.name}`,
      `Monto: ₡${cleanPatch.amount ?? existing.amount}`
    );
  };

  const deleteExpense = async (expenseId: string) => {
    if (!isAdmin) throw new Error('Solo el administrador puede eliminar gastos operativos.');
    const existing = expenses.find(e => e.id === expenseId);
    if (!existing) throw new Error('Gasto operativo no encontrado.');
    if (existing.status === 'paid') {
      throw new Error('No se puede eliminar un gasto ya pagado.');
    }
    await addAuditLog(
      'add_expense',
      'operating_expenses',
      expenseId,
      `Eliminación de gasto pendiente: ${existing.name}`,
      `Monto eliminado: ₡${existing.amount}`
    );
    await deleteDoc(doc(db, 'operating_expenses', expenseId));
  };

  const markExpensePaid = async (expenseId: string, method: PaymentMethod, fromCash: boolean) => {
    if (!isAdmin) throw new Error('Solo el administrador puede marcar gastos como pagados.');
    const exp = expenses.find(e => e.id === expenseId);
    if (!exp) throw new Error('Gasto no encontrado.');
    if (fromCash && (!activeCashRegister || activeCashRegister.status !== 'open')) {
      throw new Error('No se puede pagar desde caja porque no hay un turno de caja abierto.');
    }

    const nowIso = new Date().toISOString();
    const batch = writeBatch(db);
    batch.update(
      doc(db, 'operating_expenses', expenseId),
      sanitizeForFirestore({
        status: 'paid',
        paymentMethod: method,
        paidFromCashRegister: fromCash,
        lastPaidAt: nowIso,
      })
    );

    if (fromCash && activeCashRegister) {
      const nextCashExpenses = (activeCashRegister.cashExpenses || 0) + exp.amount;
      batch.update(doc(db, 'cash_registers', activeCashRegister.id), {
        cashExpenses: nextCashExpenses,
        expectedCash: calculateExpectedCash({
          ...activeCashRegister,
          cashExpenses: nextCashExpenses,
        }),
      });
      const movId = `cm_exp_${expenseId}_${Date.now().toString(36)}`;
      batch.set(
        doc(db, 'cash_movements', movId),
        sanitizeForFirestore({
          id: movId,
          registerId: activeCashRegister.id,
          type: 'expense',
          amount: exp.amount,
          paymentMethod: 'efectivo',
          referenceId: expenseId,
          description: `Gasto operativo: ${exp.name}`,
          performedBy: getActorName(),
          createdAt: nowIso,
        })
      );
    }

    await batch.commit();
    await addAuditLog(
      'pay_expense',
      'operating_expenses',
      expenseId,
      `Pago de gasto: ${exp.name} (₡${exp.amount}, ${method.toUpperCase()})`
    );
  };

  // ------------------------------------------------------------------------
  // HISTORICAL FINANCIAL REPORTS (UNBOUNDED BY LIVE 250-DOC LISTENER)
  // ------------------------------------------------------------------------
  const fetchReportRangeData = useCallback(
    async (startDate: string, endDate: string): Promise<ReportRangeData> => {
      const nowIso = new Date().toISOString();
      if (!currentUser || !auth.currentUser || !isAdmin || !isOnline) {
        return {
          orders,
          payments,
          purchases,
          expenses,
          source: 'live_cache',
          fetchedAt: nowIso,
        };
      }

      try {
        // Costa Rica is UTC-6 year-round; pad UTC window by +/-1 day to capture all local CR timestamps safely
        const startBound = new Date(`${startDate}T00:00:00-06:00`);
        const endBound = new Date(`${endDate}T23:59:59.999-06:00`);
        const startUtcIso = Number.isNaN(startBound.getTime())
          ? `${startDate}T00:00:00.000Z`
          : startBound.toISOString();
        const endUtcIso = Number.isNaN(endBound.getTime())
          ? `${endDate}T23:59:59.999Z`
          : endBound.toISOString();

        const [ordersByOpDateSnap, ordersByCreatedSnap, paymentsSnap, purchasesSnap, expensesSnap] =
          await Promise.all([
            getDocs(
              query(
                collection(db, 'orders'),
                where('operationalDate', '>=', startDate),
                where('operationalDate', '<=', endDate),
                orderBy('operationalDate', 'desc'),
                limit(5000)
              )
            ),
            getDocs(
              query(
                collection(db, 'orders'),
                where('createdAt', '>=', startUtcIso),
                where('createdAt', '<=', endUtcIso),
                orderBy('createdAt', 'desc'),
                limit(5000)
              )
            ),
            getDocs(
              query(
                collection(db, 'payments'),
                where('createdAt', '>=', startUtcIso),
                where('createdAt', '<=', endUtcIso),
                orderBy('createdAt', 'desc'),
                limit(5000)
              )
            ),
            getDocs(
              query(
                collection(db, 'purchases'),
                where('date', '>=', startDate),
                where('date', '<=', endDate),
                orderBy('date', 'desc'),
                limit(2000)
              )
            ),
            getDocs(query(collection(db, 'operating_expenses'), limit(1000))),
          ]);

        const mergedOrdersMap = new Map<string, RestaurantOrder>();
        const ingestOrder = (d: { id: string; data: () => any }) => {
          const raw = d.data() as RestaurantOrder;
          mergedOrdersMap.set(d.id, {
            ...raw,
            id: d.id,
            operationalStatus: resolveOperationalStatus(raw),
            financialStatus: resolveFinancialStatus(raw),
          });
        };
        ordersByOpDateSnap.docs.forEach(ingestOrder);
        ordersByCreatedSnap.docs.forEach(ingestOrder);

        return {
          orders: Array.from(mergedOrdersMap.values()),
          payments: paymentsSnap.docs.map(d => ({
            id: d.id,
            ...(d.data() as Omit<PaymentRecord, 'id'>),
          })),
          purchases: purchasesSnap.docs.map(d => ({
            id: d.id,
            ...(d.data() as Omit<PurchaseRecord, 'id'>),
          })),
          expenses: expensesSnap.docs.map(d => ({
            id: d.id,
            ...(d.data() as Omit<OperatingExpense, 'id'>),
          })),
          source: 'firestore',
          fetchedAt: new Date().toISOString(),
        };
      } catch (err) {
        console.warn('[fetchReportRangeData] Fallback a caché en vivo:', err);
        return {
          orders,
          payments,
          purchases,
          expenses,
          source: 'live_cache',
          fetchedAt: nowIso,
        };
      }
    },
    [currentUser, isAdmin, isOnline, orders, payments, purchases, expenses]
  );

  // ------------------------------------------------------------------------
  // SANITIZED BACKUP & CHUNKED VALIDATED RESTORE
  // ------------------------------------------------------------------------
  const exportDataBackup = (): string => {
    const payload = buildSanitizedBackup({
      categories,
      products,
      tables,
      inventory_items: inventory,
      recipes,
      recipe_formulas: recipeFormulas,
      suppliers,
      purchases,
      operating_expenses: expenses,
      orders,
      payments,
      cash_registers: cashRegistersHistory,
      cash_movements: cashMovements,
      restaurant_config: [restaurantConfig],
    });
    return JSON.stringify(payload, null, 2);
  };

  const previewDataBackup = (backupJson: string): BackupValidationResult => {
    try {
      const parsed = JSON.parse(backupJson);
      return validateBackupPayload(parsed);
    } catch {
      return {
        valid: false,
        errors: ['El contenido JSON no es válido o está corrupto.'],
        warnings: [],
        totalDocuments: 0,
        collectionCounts: {},
      };
    }
  };

  const restoreDataBackup = async (
    backupJson: string
  ): Promise<{ success: boolean; message: string; count: number }> => {
    if (!isAdmin) {
      return { success: false, message: 'Solo un administrador puede restaurar respaldos.', count: 0 };
    }
    try {
      const parsed = JSON.parse(backupJson);
      const { batchesCommitted, documentsRestored } = await restoreBackupInChunks(db, parsed, 400);
      await addAuditLog(
        'data_restore',
        'restaurant_config',
        'main',
        `Restauración validada por lotes (${documentsRestored} documentos en ${batchesCommitted} lotes)`
      );
      return {
        success: true,
        message: `Restauración completada: ${documentsRestored} documentos procesados en ${batchesCommitted} lotes seguros.`,
        count: documentsRestored,
      };
    } catch (error: any) {
      return {
        success: false,
        message: error?.message || 'Error restaurando el respaldo.',
        count: 0,
      };
    }
  };

  return (
    <POSContext.Provider
      value={{
        restaurantConfig,
        updateRestaurantConfig,
        tables,
        categories,
        products,
        selectedTable,
        selectTable,
        updateTableStatus,
        addTable,
        toggleTableActive,
        importPollosKarenOfficialMenu,
        orders,
        currentOrder,
        setCurrentOrder,
        openOrderInPOS,
        createNewOrder,
        addItemToCurrentOrder,
        updateOrderItemQuantity,
        removeOrderItem,
        setOrderObservations,
        setOrderDeliveryDetails,
        setOrderDiscount,
        saveActiveOrder,
        markOrderDelivered,
        updateOrderStatus,
        cancelOrder,
        transferTableOrder,
        mergeTableOrders,
        splitOrderItems,
        kitchenTickets,
        printOrderTicket,
        activeTicketToPrint,
        setActiveTicketToPrint,
        payments,
        cashRegister,
        activeCashRegister,
        hasOpenCashRegister,
        cashRegistersHistory,
        staleOpenRegisters,
        cashMovements,
        recordOrderPayment,
        verifyPaymentAttempt,
        completeOrderPayment,
        refundPayment,
        recordPhysicalCount,
        closeCashRegister,
        openNewDayRegister,
        reopenCashRegister,
        recordCashDrawerMovement,
        recipes,
        saveRecipe,
        toggleRecipeAutoDeduct,
        registerWaste,
        saveProduct,
        inventory,
        inventoryMovements,
        suppliers,
        saveSupplier,
        purchases,
        addPurchase,
        recordCreditPurchasePayment,
        updateInventoryStock,
        saveInventoryItem,
        expenses,
        addExpense,
        updateExpense,
        deleteExpense,
        markExpensePaid,
        fetchReportRangeData,
        auditLogs,
        addAuditLog,
        exportDataBackup,
        previewDataBackup,
        restoreDataBackup,
        isOnline,
        pendingOfflineCount,
        syncOfflineQueue,
        getOfflineQueueDetails,
        discardOfflineOrder,
        discardOfflineMutation,
      }}
    >
      {children}
    </POSContext.Provider>
  );
};

export function usePOS() {
  const context = useContext(POSContext);
  if (!context) {
    throw new Error('usePOS debe ser utilizado dentro de un POSProvider');
  }
  return context;
}
