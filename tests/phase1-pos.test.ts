import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  calculateExpectedCash,
  calculateOrderTotalsDetailed,
  canTransitionOperationalStatus,
  computeNextOrderSequence,
  createDraftOrderNumber,
  extractSequenceFromOrderNumber,
  isDeliveryWithinCoverage,
  isOrderActiveInPOS,
  isPendingOrderNumber,
  mapOperationalToLegacyStatus,
  normalizeDeliveryDetails,
  resolveFinancialStatus,
  resolveOperationalStatus,
  shouldReleaseTableForOrder,
} from '../src/utils/orderStateMachine';
import {
  buildDeterministicInventoryMovementId,
  buildDeterministicPaymentId,
  computeOrderInventoryDeductionPlan,
  evaluateTableAssignment,
  evaluateTransactionalPayment,
  isLikelyNetworkOrAmbiguousError,
  ZeroCostRecipeFormula,
} from '../src/utils/concurrencyGuards';
import type {
  CashRegister,
  FinancialOrderStatus,
  InventoryItem,
  OrderCounter,
  PaymentRecord,
  PaymentStatus,
  Recipe,
  RestaurantOrder,
  RestaurantTable,
} from '../src/types';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

const toLegacyPaymentStatus = (fin: FinancialOrderStatus): PaymentStatus =>
  fin === 'partially_refunded' ? 'refunded' : fin === 'voided' ? 'unpaid' : fin;

async function runTest(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    results.push({ name, passed: false, error: err?.message || String(err) });
    console.error(`  [FAIL] ${name}: ${err?.message || err}`);
  }
}

/**
 * Transactional in-memory POS store mirroring Phase 1 Firestore runTransaction flows:
 * - Atomic /counters/orders allocation initialized from historical max sequence
 * - Table occupancy locking & release only when paid + delivered (or cancelled)
 * - Atomic delta inventory deduction (recipes for admin, recipe_formulas for colaborador)
 * - Transactional payment with deterministic idempotency & pending_verification simulation
 */
function createPhase1Store(options?: {
  historicalOrderNumbers?: string[];
  initialCounter?: OrderCounter | null;
  tables?: RestaurantTable[];
  inventory?: InventoryItem[];
  recipes?: Recipe[];
  recipeFormulas?: ZeroCostRecipeFormula[];
}) {
  let lock = Promise.resolve();
  let counter: OrderCounter | null = options?.initialCounter ?? null;
  const historicalNumbers = [...(options?.historicalOrderNumbers || [])];
  const tables = new Map<string, RestaurantTable>((options?.tables || []).map(t => [t.id, { ...t }]));
  const orders = new Map<string, RestaurantOrder>();
  const payments = new Map<string, PaymentRecord>();
  const inventory = new Map<string, InventoryItem>(
    (options?.inventory || []).map(i => [i.id, { ...i }])
  );
  const inventoryMovements = new Map<string, { id: string; itemId: string; quantity: number; orderId: string }>();
  const recipes = options?.recipes || [];
  const recipeFormulas = options?.recipeFormulas || [];
  const registers = new Map<string, CashRegister>([
    [
      'reg-1',
      {
        id: 'reg-1',
        date: '2026-11-26',
        status: 'open',
        openedAt: '2026-11-26T07:00:00.000Z',
        openedBy: 'Cajero',
        initialCash: 50000,
        cashSales: 0,
        sinpeSales: 0,
        cardSales: 0,
        cashDeposits: 0,
        cashWithdrawals: 0,
        cashRefunds: 0,
        cashPurchases: 0,
        cashExpenses: 0,
        expectedCash: 50000,
      },
    ],
  ]);

  const runSerializedTx = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    const prev = lock;
    let release!: () => void;
    lock = new Promise<void>(resolve => {
      release = resolve;
    });
    await prev;
    try {
      await new Promise(r => setTimeout(r, 1));
      return await fn();
    } finally {
      release();
    }
  };

  const allocateOrderNumberTx = (serviceType: RestaurantOrder['serviceType']): string => {
    const allKnownNumbers = [
      ...historicalNumbers,
      ...Array.from(orders.values()).map(o => o.orderNumber),
    ];
    const { nextSequence } = computeNextOrderSequence(counter?.lastSequence ?? null, allKnownNumbers);
    counter = {
      id: 'orders',
      lastSequence: nextSequence,
      updatedAt: new Date().toISOString(),
    };
    const prefix = serviceType === 'mesa' ? 'M' : serviceType === 'ventana' ? 'V' : 'E';
    return `${prefix}-${nextSequence}`;
  };

  const applyDeltaInventoryTx = (
    orderId: string,
    items: RestaurantOrder['items'],
    role: 'admin' | 'colaborador',
    phaseTag: string
  ) => {
    const plan = computeOrderInventoryDeductionPlan({
      items,
      isAdmin: role === 'admin',
      recipes,
      recipeFormulas,
      inventory: Array.from(inventory.values()),
    });
    const sig = plan.updatedItems.map(i => `${i.deductedQuantity || 0}`).join('_');
    for (const delta of plan.deltas) {
      const inv = inventory.get(delta.itemId);
      if (inv) {
        inv.currentStock = Math.round((inv.currentStock - delta.deltaQty) * 10000) / 10000;
      }
      const movId = buildDeterministicInventoryMovementId(orderId, delta.itemId, `${phaseTag}_${sig}`);
      if (!inventoryMovements.has(movId)) {
        inventoryMovements.set(movId, {
          id: movId,
          itemId: delta.itemId,
          quantity: delta.deltaQty,
          orderId,
        });
      }
    }
    return plan.updatedItems;
  };

  const saveOrderTx = (draft: RestaurantOrder, role: 'admin' | 'colaborador' = 'colaborador') =>
    runSerializedTx(() => {
      if (draft.serviceType === 'expres') {
        if (!draft.deliveryDetails?.customerName?.trim() || !draft.deliveryDetails?.address?.trim()) {
          return { success: false, error: 'Faltan datos de entrega para Exprés.' };
        }
        if (!isDeliveryWithinCoverage(draft.deliveryDetails)) {
          return { success: false, error: 'Dirección fuera de cobertura.' };
        }
      }

      const existing = orders.get(draft.id);
      if (draft.serviceType === 'mesa' && draft.tableId) {
        const liveTable = tables.get(draft.tableId) || null;
        const linked = liveTable?.currentOrderId ? orders.get(liveTable.currentOrderId) || null : null;
        const check = evaluateTableAssignment({
          liveTable,
          existingTableOrder: linked,
          incomingOrderId: draft.id,
        });
        if (!check.ok) {
          return { success: false, error: check.error };
        }
      }

      const orderNumber =
        existing?.orderNumber && !isPendingOrderNumber(existing.orderNumber)
          ? existing.orderNumber
          : isPendingOrderNumber(draft.orderNumber)
          ? allocateOrderNumberTx(draft.serviceType)
          : draft.orderNumber;

      const updatedItems = applyDeltaInventoryTx(draft.id, draft.items, role, 'save');
      const saved: RestaurantOrder = {
        ...draft,
        orderNumber,
        items: updatedItems,
        inventoryDeducted: true,
        operationalStatus: existing ? resolveOperationalStatus(existing) : 'authorized',
        financialStatus: existing ? resolveFinancialStatus(existing) : 'unpaid',
        paymentStatus: existing ? existing.paymentStatus : 'unpaid',
        deliveryDetails:
          draft.serviceType === 'expres' && draft.deliveryDetails
            ? normalizeDeliveryDetails(draft.deliveryDetails, draft.deliveryFee || 500)
            : draft.deliveryDetails,
      };
      orders.set(saved.id, saved);

      if (saved.serviceType === 'mesa' && saved.tableId) {
        const liveTable = tables.get(saved.tableId);
        if (liveTable) {
          liveTable.status = 'activa';
          liveTable.currentOrderId = saved.id;
        }
      }

      return { success: true, order: saved };
    });

  const payOrderTx = (
    draftOrOrder: RestaurantOrder,
    entries: Array<{ method: 'efectivo' | 'sinpe' | 'tarjeta'; amount: number; receivedCash?: number }>,
    options?: { attemptKey?: string; role?: 'admin' | 'colaborador'; simulateDropAfterCommit?: boolean }
  ) =>
    runSerializedTx(() => {
      const attemptKey = options?.attemptKey || `att_${Date.now()}`;
      const role = options?.role || 'colaborador';
      const liveReg = registers.get('reg-1')!;
      const existingOrder = orders.get(draftOrOrder.id);
      let workingOrder: RestaurantOrder;

      // Direct checkout of unsaved order: allocate number, validate table, deduct inventory atomically
      if (!existingOrder) {
        if (draftOrOrder.serviceType === 'mesa' && draftOrOrder.tableId) {
          const liveTable = tables.get(draftOrOrder.tableId) || null;
          const linked = liveTable?.currentOrderId ? orders.get(liveTable.currentOrderId) || null : null;
          const check = evaluateTableAssignment({
            liveTable,
            existingTableOrder: linked,
            incomingOrderId: draftOrOrder.id,
          });
          if (!check.ok) {
            return { status: 'rejected' as const, error: check.error };
          }
        }
        const allocatedNumber = isPendingOrderNumber(draftOrOrder.orderNumber)
          ? allocateOrderNumberTx(draftOrOrder.serviceType)
          : draftOrOrder.orderNumber;
        const updatedItems = applyDeltaInventoryTx(draftOrOrder.id, draftOrOrder.items, role, 'pay');
        workingOrder = {
          ...draftOrOrder,
          orderNumber: allocatedNumber,
          items: updatedItems,
          inventoryDeducted: true,
          operationalStatus: 'authorized',
          financialStatus: 'unpaid',
          paymentStatus: 'unpaid',
          paidAmount: 0,
        };
      } else {
        const updatedItems = applyDeltaInventoryTx(existingOrder.id, existingOrder.items, role, 'pay');
        workingOrder = { ...existingOrder, items: updatedItems, inventoryDeducted: true };
      }

      const incomingPayments: PaymentRecord[] = entries.map((e, idx) => {
        const payId = buildDeterministicPaymentId(workingOrder.id, attemptKey, idx, e.method);
        return {
          id: payId,
          orderId: workingOrder.id,
          orderNumber: workingOrder.orderNumber,
          registerId: liveReg.id,
          amount: e.amount,
          receivedCash: e.receivedCash,
          method: e.method,
          status: 'confirmed',
          idempotencyKey: payId,
          performedBy: role,
          createdAt: new Date().toISOString(),
        };
      });

      const evalRes = evaluateTransactionalPayment({
        liveOrder: workingOrder,
        registerStatus: liveReg.status,
        existingPaymentIds: new Set(payments.keys()),
        incomingPayments,
      });

      if (!evalRes.ok) {
        return { status: 'rejected' as const, error: evalRes.error };
      }

      if (!evalRes.idempotentReplay) {
        for (const pay of evalRes.paymentsToWrite) {
          payments.set(pay.id, pay);
        }
        liveReg.cashSales += evalRes.addCash;
        liveReg.sinpeSales += evalRes.addSinpe;
        liveReg.cardSales += evalRes.addCard;
        liveReg.expectedCash = calculateExpectedCash(liveReg);

        const opStatus = resolveOperationalStatus(workingOrder);
        workingOrder = {
          ...workingOrder,
          paidAmount: evalRes.nextPaidTotal,
          financialStatus: evalRes.nextFinStatus,
          paymentStatus: toLegacyPaymentStatus(evalRes.nextFinStatus),
          status: mapOperationalToLegacyStatus(opStatus, evalRes.nextFinStatus),
        };
        orders.set(workingOrder.id, workingOrder);

        if (workingOrder.serviceType === 'mesa' && workingOrder.tableId) {
          const liveTable = tables.get(workingOrder.tableId);
          if (liveTable) {
            if (shouldReleaseTableForOrder(workingOrder)) {
              liveTable.status = 'libre';
              liveTable.currentOrderId = undefined;
            } else {
              liveTable.status = 'activa';
              liveTable.currentOrderId = workingOrder.id;
            }
          }
        }
      }

      if (options?.simulateDropAfterCommit) {
        return {
          status: 'pending_verification' as const,
          attemptKey,
          expectedPaymentIds: incomingPayments.map(p => p.id),
        };
      }

      const cashEntry = entries.find(e => e.method === 'efectivo');
      const change = cashEntry
        ? Math.max(0, (cashEntry.receivedCash ?? cashEntry.amount) - cashEntry.amount)
        : 0;

      return {
        status: 'confirmed' as const,
        order: workingOrder,
        change,
        idempotentReplay: evalRes.idempotentReplay,
        expectedPaymentIds: incomingPayments.map(p => p.id),
      };
    });

  const markDeliveredTx = (orderId: string, role: 'admin' | 'colaborador' = 'colaborador') =>
    runSerializedTx(() => {
      const liveOrder = orders.get(orderId);
      if (!liveOrder) return { success: false, error: 'Orden no encontrada' };
      const currentOp = resolveOperationalStatus(liveOrder);
      const trans = canTransitionOperationalStatus(currentOp, 'delivered', role);
      if (!trans.allowed) return { success: false, error: trans.reason };

      const fin = resolveFinancialStatus(liveOrder);
      const updated: RestaurantOrder = {
        ...liveOrder,
        operationalStatus: 'delivered',
        status: mapOperationalToLegacyStatus('delivered', fin),
      };
      orders.set(orderId, updated);

      if (updated.serviceType === 'mesa' && updated.tableId) {
        const liveTable = tables.get(updated.tableId);
        if (liveTable && liveTable.currentOrderId === orderId && shouldReleaseTableForOrder(updated)) {
          liveTable.status = 'libre';
          liveTable.currentOrderId = undefined;
        }
      }
      return { success: true, order: updated };
    });

  return {
    getCounter: () => counter,
    tables,
    orders,
    payments,
    inventory,
    inventoryMovements,
    registers,
    saveOrderTx,
    payOrderTx,
    markDeliveredTx,
  };
}

function makeTable(number: number): RestaurantTable {
  return {
    id: `t-${number}`,
    name: `Mesa ${number}`,
    number,
    type: 'table',
    status: 'libre',
    active: true,
  };
}

function makeDraftOrder(overrides: Partial<RestaurantOrder> = {}): RestaurantOrder {
  const serviceType = overrides.serviceType || 'mesa';
  const items = overrides.items || [
    {
      id: 'line-1',
      productId: 'prod-casado',
      name: 'Casado Pollos Karen',
      price: 3800,
      quantity: 1,
      isCasado: true,
      selectedProtein: 'Pollo',
      subtotal: 3800,
      deductedQuantity: 0,
    },
  ];
  const totals = calculateOrderTotalsDetailed(items, serviceType, {
    tableServicePercent: 10,
    expressDeliveryFee: serviceType === 'expres' ? overrides.deliveryFee ?? 500 : 0,
  });

  return {
    id: overrides.id || `ord-${Math.random().toString(36).slice(2, 8)}`,
    orderNumber: overrides.orderNumber || createDraftOrderNumber(serviceType),
    serviceType,
    tableId: overrides.tableId,
    tableName: overrides.tableName,
    items,
    status: 'pending',
    operationalStatus: 'authorized',
    financialStatus: 'unpaid',
    paymentStatus: 'unpaid',
    paidAmount: 0,
    subtotal: totals.subtotal,
    serviceCharge: totals.serviceCharge,
    deliveryFee: totals.deliveryFee,
    discount: 0,
    total: totals.total,
    operationalDate: '2026-11-26',
    createdBy: 'Colaborador 1',
    createdAt: '2026-11-26T12:00:00.000Z',
    updatedAt: '2026-11-26T12:00:00.000Z',
    ...overrides,
  };
}

async function main() {
  console.log('\n=== POLLOS KAREN MANAGER — FASE 1 POS & INTEGRIDAD (REGRESIÓN Y ACEPTACIÓN) ===');

  // AC #1: Cambio entre 3 mesas con cuentas independientes + bloqueo multi-dispositivo + liberación controlada
  await runTest('AC-01: Cambio entre 3 mesas mantiene cuentas independientes sin mezclar productos ni cuentas', async () => {
    const store = createPhase1Store({
      tables: [makeTable(1), makeTable(2), makeTable(3)],
    });

    const m1 = await store.saveOrderTx(
      makeDraftOrder({
        id: 'ord-m1',
        tableId: 't-1',
        tableName: 'Mesa 1',
        items: [{ id: 'l1', productId: 'p1', name: 'Casado Pollo', price: 3800, quantity: 1, isCasado: true, subtotal: 3800, deductedQuantity: 0 }],
      })
    );
    const m2 = await store.saveOrderTx(
      makeDraftOrder({
        id: 'ord-m2',
        tableId: 't-2',
        tableName: 'Mesa 2',
        items: [{ id: 'l2', productId: 'p2', name: 'Arroz con Pollo', price: 3500, quantity: 2, isCasado: false, subtotal: 7000, deductedQuantity: 0 }],
      })
    );
    const m3 = await store.saveOrderTx(
      makeDraftOrder({
        id: 'ord-m3',
        tableId: 't-3',
        tableName: 'Mesa 3',
        items: [{ id: 'l3', productId: 'p3', name: 'Fresco Natural', price: 1000, quantity: 3, isCasado: false, subtotal: 3000, deductedQuantity: 0 }],
      })
    );

    assert.equal(m1.success && m2.success && m3.success, true);
    assert.equal(store.tables.get('t-1')!.currentOrderId, 'ord-m1');
    assert.equal(store.tables.get('t-2')!.currentOrderId, 'ord-m2');
    assert.equal(store.tables.get('t-3')!.currentOrderId, 'ord-m3');
    assert.equal(store.orders.get('ord-m1')!.total, 4180); // 3800 + 10%
    assert.equal(store.orders.get('ord-m2')!.total, 7700); // 7000 + 10%
    assert.equal(store.orders.get('ord-m3')!.total, 3300); // 3000 + 10%
    assert.notEqual(m1.order!.orderNumber, m2.order!.orderNumber);
    assert.notEqual(m2.order!.orderNumber, m3.order!.orderNumber);
  });

  // AC #2: Creación y cobro de orden de Ventana
  await runTest('AC-02: Creación y cobro de orden de Ventana (0% servicio, vuelto exacto)', async () => {
    const store = createPhase1Store();
    const draft = makeDraftOrder({
      id: 'ord-ven-1',
      serviceType: 'ventana',
      items: [{ id: 'lv1', productId: 'p1', name: 'Pollo Frito', price: 2500, quantity: 2, isCasado: false, subtotal: 5000, deductedQuantity: 0 }],
    });

    const saved = await store.saveOrderTx(draft);
    assert.equal(saved.success, true);
    assert.equal(saved.order!.serviceCharge, 0);
    assert.equal(saved.order!.total, 5000);
    assert.match(saved.order!.orderNumber, /^V-\d+$/);

    const paid = await store.payOrderTx(saved.order!, [
      { method: 'efectivo', amount: 5000, receivedCash: 10000 },
    ]);
    assert.equal(paid.status, 'confirmed');
    assert.equal(paid.change, 5000);
    assert.equal(store.orders.get('ord-ven-1')!.financialStatus, 'paid');
    assert.equal(
      isOrderActiveInPOS(store.orders.get('ord-ven-1')!),
      true,
      'Orden de Ventana pagada sin entregar debe seguir visible en Comandas'
    );
  });

  // AC #3: Creación, cobro y entrega de orden Exprés + unificación withinCoverageRadius / withinCoverage1Km
  await runTest('AC-03: Exprés unifica withinCoverageRadius y withinCoverage1Km, guarda sin bloqueo, cobra y entrega', async () => {
    assert.equal(isDeliveryWithinCoverage({ customerName: 'A', customerPhone: '1', address: 'X', deliveryFee: 500, withinCoverage1Km: true }), true);
    assert.equal(isDeliveryWithinCoverage({ customerName: 'A', customerPhone: '1', address: 'X', deliveryFee: 500, withinCoverage1Km: false }), false);
    assert.equal(
      isDeliveryWithinCoverage({
        customerName: 'A',
        customerPhone: '1',
        address: 'X',
        deliveryFee: 500,
        withinCoverageRadius: true,
        withinCoverage1Km: false,
      }),
      true
    );

    const store = createPhase1Store();
    const draftOutOfRange = makeDraftOrder({
      id: 'ord-exp-out',
      serviceType: 'expres',
      deliveryFee: 500,
      deliveryDetails: {
        customerName: 'Ana',
        customerPhone: '8888-0000',
        address: 'Heredia Centro',
        deliveryFee: 500,
        withinCoverageRadius: false,
      },
    });
    const blocked = await store.saveOrderTx(draftOutOfRange);
    assert.equal(blocked.success, false, 'Exprés fuera de cobertura debe ser rechazado');

    const draftOk = makeDraftOrder({
      id: 'ord-exp-ok',
      serviceType: 'expres',
      deliveryFee: 500,
      deliveryDetails: {
        customerName: 'Carlos',
        customerPhone: '8888-1111',
        address: '200m norte de la plaza, La Uruca',
        deliveryFee: 500,
        withinCoverage1Km: true, // Legacy field still accepted and normalized onto canonical withinCoverageRadius
      },
    });
    const saved = await store.saveOrderTx(draftOk);
    assert.equal(saved.success, true);
    assert.equal(saved.order!.deliveryDetails?.withinCoverageRadius, true);
    assert.equal(saved.order!.total, 4300); // 3800 + 500

    const paid = await store.payOrderTx(saved.order!, [{ method: 'sinpe', amount: 4300 }]);
    assert.equal(paid.status, 'confirmed');
    assert.equal(isOrderActiveInPOS(store.orders.get('ord-exp-ok')!), true);

    const delivered = await store.markDeliveredTx('ord-exp-ok');
    assert.equal(delivered.success, true);
    assert.equal(isOrderActiveInPOS(store.orders.get('ord-exp-ok')!), false);
    assert.equal(store.orders.get('ord-exp-ok')!.status, 'completed');
  });

  // AC #4: Cobro anticipado y entrega posterior (pago antes de entrega)
  await runTest('AC-04: Cobro anticipado mantiene la orden activa en POS y no libera la mesa hasta marcar entregada', async () => {
    const store = createPhase1Store({ tables: [makeTable(4)] });
    const draft = makeDraftOrder({ id: 'ord-ant', tableId: 't-4', tableName: 'Mesa 4' });
    const saved = await store.saveOrderTx(draft);
    assert.equal(saved.success, true);

    const paid = await store.payOrderTx(saved.order!, [{ method: 'tarjeta', amount: saved.order!.total }]);
    assert.equal(paid.status, 'confirmed');
    assert.equal(resolveFinancialStatus(store.orders.get('ord-ant')!), 'paid');
    assert.equal(resolveOperationalStatus(store.orders.get('ord-ant')!), 'authorized');
    assert.equal(isOrderActiveInPOS(store.orders.get('ord-ant')!), true);
    assert.equal(store.tables.get('t-4')!.status, 'activa', 'Mesa pagada pero no entregada no debe liberarse todavía');

    const delivered = await store.markDeliveredTx('ord-ant');
    assert.equal(delivered.success, true);
    assert.equal(store.orders.get('ord-ant')!.status, 'completed');
    assert.equal(isOrderActiveInPOS(store.orders.get('ord-ant')!), false);
    assert.equal(store.tables.get('t-4')!.status, 'libre', 'Mesa debe liberarse al completarse pago + entrega');
    assert.equal(store.tables.get('t-4')!.currentOrderId, undefined);
  });

  // AC #5: Cobro posterior a entrega (entrega primero, pago después)
  await runTest('AC-05: Entrega antes del cobro mantiene la orden visible y la mesa ocupada hasta cobrar', async () => {
    const store = createPhase1Store({ tables: [makeTable(5)] });
    const saved = await store.saveOrderTx(makeDraftOrder({ id: 'ord-post', tableId: 't-5', tableName: 'Mesa 5' }));
    assert.equal(saved.success, true);

    const delivered = await store.markDeliveredTx('ord-post');
    assert.equal(delivered.success, true);
    assert.equal(store.orders.get('ord-post')!.operationalStatus, 'delivered');
    assert.equal(store.orders.get('ord-post')!.status, 'served', 'Entregada sin pagar debe mapear a served, nunca completed');
    assert.equal(isOrderActiveInPOS(store.orders.get('ord-post')!), true);
    assert.equal(store.tables.get('t-5')!.status, 'activa', 'Mesa entregada pero impaga sigue ocupada');

    const paid = await store.payOrderTx(store.orders.get('ord-post')!, [
      { method: 'efectivo', amount: saved.order!.total, receivedCash: saved.order!.total },
    ]);
    assert.equal(paid.status, 'confirmed');
    assert.equal(store.orders.get('ord-post')!.status, 'completed');
    assert.equal(isOrderActiveInPOS(store.orders.get('ord-post')!), false);
    assert.equal(store.tables.get('t-5')!.status, 'libre');
  });

  // AC #6: Cobro directo sin guardar previamente (asigna consecutivo + descuenta inventario 1 sola vez)
  await runTest('AC-06: Cobro directo sin guardar previamente asigna consecutivo atómico y descuenta inventario sin omisión', async () => {
    const store = createPhase1Store({
      historicalOrderNumbers: ['V-40'],
      inventory: [
        { id: 'inv-pollo', name: 'Pollo', category: 'ingredientes', unit: 'kg', currentStock: 10, averageCost: 2400, updatedAt: '' },
      ],
      recipeFormulas: [
        {
          id: 'rf-1',
          productId: 'prod-casado',
          protein: 'Pollo',
          yieldPortions: 1,
          autoDeductEnabled: true,
          ingredients: [{ itemId: 'inv-pollo', itemName: 'Pollo', quantity: 250, unit: 'g', inventoryUnit: 'kg' }],
        },
      ],
    });

    const unsavedDraft = makeDraftOrder({
      id: 'ord-direct-1',
      serviceType: 'ventana',
      items: [
        {
          id: 'ld-1',
          productId: 'prod-casado',
          name: 'Casado Pollos Karen',
          price: 3800,
          quantity: 2,
          isCasado: true,
          selectedProtein: 'Pollo',
          subtotal: 7600,
          deductedQuantity: 0,
        },
      ],
    });
    assert.equal(isPendingOrderNumber(unsavedDraft.orderNumber), true);

    const paid = await store.payOrderTx(
      unsavedDraft,
      [{ method: 'efectivo', amount: 7600, receivedCash: 10000 }],
      { role: 'colaborador' }
    );
    assert.equal(paid.status, 'confirmed');
    assert.equal(paid.order!.orderNumber, 'V-41', 'Cobro directo debe asignar el siguiente consecutivo atómico');
    assert.equal(store.inventory.get('inv-pollo')!.currentStock, 9.5, '2 platos x 250g = 0.5 kg descontados en cobro directo');
    assert.equal(paid.order!.items[0].deductedQuantity, 2);
    assert.equal(store.inventoryMovements.size, 1);
  });

  // AC #7: Dos colaboradores creando órdenes simultáneamente (mesas separadas y misma mesa)
  await runTest('AC-07: Dos colaboradores simultáneos reciben números únicos y colisión en la misma mesa es bloqueada', async () => {
    const store = createPhase1Store({
      historicalOrderNumbers: ['M-100'],
      tables: [makeTable(1), makeTable(2)],
    });

    const [a, b] = await Promise.all([
      store.saveOrderTx(makeDraftOrder({ id: 'ord-dev-a', tableId: 't-1', tableName: 'Mesa 1' })),
      store.saveOrderTx(makeDraftOrder({ id: 'ord-dev-b', tableId: 't-2', tableName: 'Mesa 2' })),
    ]);
    assert.equal(a.success && b.success, true);
    assert.notEqual(a.order!.orderNumber, b.order!.orderNumber);
    assert.deepEqual([a.order!.orderNumber, b.order!.orderNumber].sort(), ['M-101', 'M-102']);

    const collision = await store.saveOrderTx(
      makeDraftOrder({ id: 'ord-dev-conflict', tableId: 't-1', tableName: 'Mesa 1' })
    );
    assert.equal(collision.success, false, 'Segundo dispositivo no debe poder crear cuenta incompatible sobre mesa ocupada');
    assert.match(String(collision.error), /cuenta activa/i);
  });

  // AC #8: Reintentos de cobro sin duplicación + caída de conexión -> pending_verification + mixto/parcial
  await runTest('AC-08: Reintentos de cobro, caída de red (pending_verification) y pago mixto/parcial sin duplicación', async () => {
    const store = createPhase1Store();
    const saved = await store.saveOrderTx(
      makeDraftOrder({
        id: 'ord-retry',
        serviceType: 'ventana',
        items: [{ id: 'lr1', productId: 'p1', name: 'Combo', price: 6000, quantity: 1, isCasado: false, subtotal: 6000, deductedQuantity: 0 }],
      })
    );

    const lowCash = await store.payOrderTx(saved.order!, [
      { method: 'efectivo', amount: 6000, receivedCash: 5000 },
    ]);
    assert.equal(lowCash.status, 'rejected');

    const fixedKey = 'attempt_drop_001';
    const dropped = await store.payOrderTx(
      saved.order!,
      [
        { method: 'efectivo', amount: 2500, receivedCash: 2500 },
        { method: 'sinpe', amount: 1500 },
      ],
      { attemptKey: fixedKey, simulateDropAfterCommit: true }
    );
    assert.equal(dropped.status, 'pending_verification');
    assert.equal(store.payments.size, 2);
    assert.equal(store.orders.get('ord-retry')!.paidAmount, 4000);
    assert.equal(store.orders.get('ord-retry')!.financialStatus, 'partially_paid');

    const replay = await store.payOrderTx(
      saved.order!,
      [
        { method: 'efectivo', amount: 2500, receivedCash: 2500 },
        { method: 'sinpe', amount: 1500 },
      ],
      { attemptKey: fixedKey }
    );
    assert.equal(replay.status, 'confirmed');
    assert.equal(replay.idempotentReplay, true);
    assert.equal(store.payments.size, 2);
    assert.equal(store.registers.get('reg-1')!.cashSales, 2500);
    assert.equal(store.registers.get('reg-1')!.sinpeSales, 1500);

    const finish = await store.payOrderTx(
      store.orders.get('ord-retry')!,
      [{ method: 'tarjeta', amount: 2000 }],
      { attemptKey: 'attempt_finish_002' }
    );
    assert.equal(finish.status, 'confirmed');
    assert.equal(store.orders.get('ord-retry')!.paidAmount, 6000);
    assert.equal(store.orders.get('ord-retry')!.financialStatus, 'paid');
    assert.equal(store.registers.get('reg-1')!.cardSales, 2000);

    assert.equal(isLikelyNetworkOrAmbiguousError({ code: 'unavailable' }), true);
    assert.equal(isLikelyNetworkOrAmbiguousError({ code: 'permission-denied' }), false);
  });

  // AC #9: Numeración por encima de 250, 1,000 y 10,000 registros
  await runTest('AC-09: Contador atómico /counters/orders escala correctamente más allá de 250, 1,000 y 10,000 órdenes', async () => {
    assert.equal(extractSequenceFromOrderNumber('M-250'), 250);
    assert.equal(extractSequenceFromOrderNumber('V-1042'), 1042);
    assert.equal(extractSequenceFromOrderNumber('E-10000'), 10000);
    assert.equal(extractSequenceFromOrderNumber('M-NUEVA'), 0);

    const store250 = createPhase1Store({ historicalOrderNumbers: ['M-249', 'V-250'] });
    const r251 = await store250.saveOrderTx(makeDraftOrder({ id: 'o-251', serviceType: 'ventana' }));
    assert.equal(r251.order!.orderNumber, 'V-251');
    assert.equal(store250.getCounter()!.lastSequence, 251);

    const store1k = createPhase1Store({
      initialCounter: { id: 'orders', lastSequence: 1000, updatedAt: '' },
    });
    const r1001 = await store1k.saveOrderTx(
      makeDraftOrder({
        id: 'o-1001',
        serviceType: 'expres',
        deliveryDetails: {
          customerName: 'X',
          customerPhone: '1',
          address: 'Uruca',
          deliveryFee: 500,
          withinCoverageRadius: true,
        },
      })
    );
    assert.equal(r1001.order!.orderNumber, 'E-1001');

    const store10k = createPhase1Store({
      initialCounter: { id: 'orders', lastSequence: 10000, updatedAt: '' },
    });
    const r10001 = await store10k.saveOrderTx(makeDraftOrder({ id: 'o-10001', serviceType: 'ventana' }));
    assert.equal(r10001.order!.orderNumber, 'V-10001');
  });

  // AC #10: Descuento correcto de inventario (Admin recipes & Colaborador formulas, delta exacto, sin duplicar)
  await runTest('AC-10: Descuento de inventario delta funciona para Admin y Colaborador sin duplicar entre guardar, editar y cobrar', async () => {
    const store = createPhase1Store({
      inventory: [
        { id: 'inv-arroz', name: 'Arroz', category: 'ingredientes', unit: 'kg', currentStock: 20, averageCost: 1200, updatedAt: '' },
      ],
      recipes: [
        {
          id: 'rec-1',
          productId: 'prod-casado',
          productName: 'Casado Pollos Karen',
          protein: 'Pollo',
          yieldPortions: 10,
          autoDeductEnabled: true,
          isComplete: true,
          calculatedCost: 240,
          updatedAt: '',
          ingredients: [{ itemId: 'inv-arroz', itemName: 'Arroz', quantity: 2000, unit: 'g' }],
        },
      ],
      recipeFormulas: [
        {
          id: 'rec-1',
          productId: 'prod-casado',
          protein: 'Pollo',
          yieldPortions: 10,
          autoDeductEnabled: true,
          ingredients: [{ itemId: 'inv-arroz', itemName: 'Arroz', quantity: 2000, unit: 'g', inventoryUnit: 'kg' }],
        },
      ],
    });

    const s1 = await store.saveOrderTx(
      makeDraftOrder({
        id: 'ord-inv-1',
        serviceType: 'ventana',
        items: [{ id: 'li1', productId: 'prod-casado', name: 'Casado', price: 3800, quantity: 2, isCasado: true, selectedProtein: 'Pollo', subtotal: 7600, deductedQuantity: 0 }],
      }),
      'colaborador'
    );
    assert.equal(store.inventory.get('inv-arroz')!.currentStock, 19.6);

    const edited = {
      ...s1.order!,
      items: [{ ...s1.order!.items[0], quantity: 3, subtotal: 11400 }],
      subtotal: 11400,
      total: 11400,
    };
    const s2 = await store.saveOrderTx(edited, 'admin');
    assert.equal(store.inventory.get('inv-arroz')!.currentStock, 19.4);
    assert.equal(s2.order!.items[0].deductedQuantity, 3);

    const paid = await store.payOrderTx(s2.order!, [{ method: 'sinpe', amount: 11400 }], { role: 'colaborador' });
    assert.equal(paid.status, 'confirmed');
    assert.equal(store.inventory.get('inv-arroz')!.currentStock, 19.4);
  });

  // AC #11: Validación estática de firestore.rules y firebase-blueprint.json para Fase 1 (Admin vs Colaborador)
  await runTest('AC-11: firestore.rules protege /counters/orders (+1 estricto), exige email_verified en admin primario y restringe privilegios por rol', () => {
    const rootDir = process.cwd();
    const rules = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf8');
    const blueprint = JSON.parse(fs.readFileSync(path.join(rootDir, 'firebase-blueprint.json'), 'utf8'));

    assert.equal(rules.includes('request.auth.token.email_verified == true'), true, 'isPrimaryAdmin debe verificar email_verified');
    assert.equal(rules.includes('match /counters/{counterId}'), true, 'Debe existir regla dedicada para /counters/{counterId}');
    assert.equal(rules.includes("counterId == 'orders'"), true, 'Solo contador orders puede crearse por staff');
    assert.equal(
      rules.includes('incoming().lastSequence == existing().lastSequence + 1'),
      true,
      'Contador debe exigir incremento estricto +1 sin reinicios ni decrementos'
    );
    assert.equal(rules.includes('allow delete: if false;'), true);
    assert.equal(rules.includes('isValidId(orderId)'), true, 'IDs de órdenes deben validarse');
    assert.equal(rules.includes('isValidId(tableId)'), true, 'IDs de mesas deben validarse');
    assert.equal(Boolean(blueprint.entities?.OrderCounter), true, 'Blueprint debe documentar OrderCounter');
    assert.equal(Boolean(blueprint.firestore?.['/counters/{counterId}']), true, 'Blueprint debe documentar /counters/{counterId}');
  });

  const failed = results.filter(r => !r.passed);
  console.log(`\nResultado Fase 1 POS: ${results.length - failed.length}/${results.length} pruebas aprobadas.`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Error fatal ejecutando phase1-pos.test.ts:', err);
  process.exit(1);
});
