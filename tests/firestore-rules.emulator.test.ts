/**
 * Live Firestore Security Rules Test Suite (Firebase Emulator Suite)
 *
 * Run locally or in CI with Java JDK 11+ installed:
 *   npm run test:rules:emulator
 *
 * Uses the local Firestore Emulator REST API with unsigned emulator tokens
 * (zero production database touches, zero external test dependencies).
 */
import assert from 'node:assert/strict';

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'pk-manager-test';
const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const BASE_URL = `http://${EMULATOR_HOST}/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

function createEmulatorJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      aud: PROJECT_ID,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...payload,
    })
  ).toString('base64url');
  return `${header}.${body}.`;
}

const ADMIN_TOKEN = createEmulatorJwt({
  user_id: 'uid-admin-1',
  sub: 'uid-admin-1',
  email: 'kevinrm2698@gmail.com',
  email_verified: true,
});

const COLAB_TOKEN = createEmulatorJwt({
  user_id: 'uid-colab-1',
  sub: 'uid-colab-1',
  email: 'colaborador@polloskaren.internal',
  email_verified: true,
});

const COCINA_TOKEN = createEmulatorJwt({
  user_id: 'uid-cocina-legacy',
  sub: 'uid-cocina-legacy',
  email: 'cocina@polloskaren.internal',
  email_verified: true,
});

async function fsRequest(
  method: 'GET' | 'PATCH' | 'DELETE',
  docPath: string,
  options?: { token?: string | null; fields?: Record<string, unknown>; updateMask?: string[] }
) {
  const maskQuery = options?.updateMask?.length
    ? `?${options.updateMask.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&')}`
    : '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options?.token === 'owner') {
    headers.Authorization = 'Bearer owner';
  } else if (options?.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  const res = await fetch(`${BASE_URL}/${docPath}${maskQuery}`, {
    method,
    headers,
    body: options?.fields ? JSON.stringify({ fields: options.fields }) : undefined,
  });
  return { status: res.status, text: await res.text() };
}

async function clearEmulator() {
  const res = await fetch(
    `http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' }
  );
  assert.equal(res.status, 200, 'Debe limpiar el emulador local');
}

async function seedFixtureUsers() {
  await fsRequest('PATCH', 'users/uid-admin-1', {
    token: 'owner',
    fields: {
      uid: { stringValue: 'uid-admin-1' },
      email: { stringValue: 'kevinrm2698@gmail.com' },
      role: { stringValue: 'admin' },
      active: { booleanValue: true },
    },
  });
  await fsRequest('PATCH', 'users/uid-colab-1', {
    token: 'owner',
    fields: {
      uid: { stringValue: 'uid-colab-1' },
      email: { stringValue: 'colaborador@polloskaren.internal' },
      role: { stringValue: 'colaborador' },
      active: { booleanValue: true },
    },
  });
  await fsRequest('PATCH', 'users/uid-cocina-legacy', {
    token: 'owner',
    fields: {
      uid: { stringValue: 'uid-cocina-legacy' },
      email: { stringValue: 'cocina@polloskaren.internal' },
      role: { stringValue: 'cocina' },
      active: { booleanValue: true },
    },
  });
}

async function main() {
  console.log(`\n=== FIRESTORE RULES EMULATOR SUITE (${EMULATOR_HOST}) ===`);
  await clearEmulator();
  await seedFixtureUsers();

  // 1. Unauthenticated blocked
  const anonRead = await fsRequest('GET', 'counters/orders');
  assert.equal(anonRead.status, 403, 'Usuario anónimo debe ser rechazado');

  // 2. Retired cocina role blocked
  const cocinaRead = await fsRequest('GET', 'counters/orders', { token: COCINA_TOKEN });
  assert.equal(cocinaRead.status, 403, 'Rol retirado cocina no debe tener acceso');

  // 3. Colaborador can initialize /counters/orders at >=1 and increment by strictly +1
  const initCounter = await fsRequest('PATCH', 'counters/orders', {
    token: COLAB_TOKEN,
    fields: {
      id: { stringValue: 'orders' },
      lastSequence: { integerValue: '250' },
      updatedAt: { stringValue: '2026-11-26T12:00:00.000Z' },
    },
  });
  assert.equal(initCounter.status, 200, `Colaborador debe poder inicializar /counters/orders: ${initCounter.text}`);

  const incCounter = await fsRequest('PATCH', 'counters/orders', {
    token: COLAB_TOKEN,
    updateMask: ['lastSequence', 'updatedAt'],
    fields: {
      lastSequence: { integerValue: '251' },
      updatedAt: { stringValue: '2026-11-26T12:01:00.000Z' },
    },
  });
  assert.equal(incCounter.status, 200, `Colaborador debe poder incrementar +1: ${incCounter.text}`);

  // 4. Colaborador CANNOT reset, decrement, or jump counter by +5, nor delete it
  const resetCounter = await fsRequest('PATCH', 'counters/orders', {
    token: COLAB_TOKEN,
    updateMask: ['lastSequence', 'updatedAt'],
    fields: {
      lastSequence: { integerValue: '1' },
      updatedAt: { stringValue: '2026-11-26T12:02:00.000Z' },
    },
  });
  assert.equal(resetCounter.status, 403, 'Reinicio de contador debe estar bloqueado');

  const delCounter = await fsRequest('DELETE', 'counters/orders', { token: ADMIN_TOKEN });
  assert.equal(delCounter.status, 403, 'Borrado de contador debe estar bloqueado incluso para admin');

  // 5. Colaborador CANNOT read inventory_items (protects averageCost), Admin CAN
  await fsRequest('PATCH', 'inventory_items/inv-1', {
    token: 'owner',
    fields: {
      id: { stringValue: 'inv-1' },
      name: { stringValue: 'Pollo' },
      currentStock: { doubleValue: 15 },
      averageCost: { doubleValue: 2500 },
      updatedAt: { stringValue: '2026-11-26T12:00:00.000Z' },
    },
  });
  const colabReadInv = await fsRequest('GET', 'inventory_items/inv-1', { token: COLAB_TOKEN });
  assert.equal(colabReadInv.status, 403, 'Colaborador no debe leer costos de inventario');
  const adminReadInv = await fsRequest('GET', 'inventory_items/inv-1', { token: ADMIN_TOKEN });
  assert.equal(adminReadInv.status, 200, 'Admin debe leer inventory_items');

  // 6. Colaborador CAN decrement stock on sale, CANNOT increase stock
  const colabDec = await fsRequest('PATCH', 'inventory_items/inv-1', {
    token: COLAB_TOKEN,
    updateMask: ['currentStock', 'updatedAt'],
    fields: {
      currentStock: { doubleValue: 14.5 },
      updatedAt: { stringValue: '2026-11-26T12:03:00.000Z' },
    },
  });
  assert.equal(colabDec.status, 200, `Colaborador debe poder descontar stock en venta: ${colabDec.text}`);

  const colabInc = await fsRequest('PATCH', 'inventory_items/inv-1', {
    token: COLAB_TOKEN,
    updateMask: ['currentStock', 'updatedAt'],
    fields: {
      currentStock: { doubleValue: 99 },
      updatedAt: { stringValue: '2026-11-26T12:04:00.000Z' },
    },
  });
  assert.equal(colabInc.status, 403, 'Colaborador no debe poder incrementar stock');

  // 7. Retired kitchen_orders blocks all writes even for Admin
  const adminWriteKds = await fsRequest('PATCH', 'kitchen_orders/k1', {
    token: ADMIN_TOKEN,
    fields: { id: { stringValue: 'k1' } },
  });
  assert.equal(adminWriteKds.status, 403, 'kitchen_orders debe bloquear toda escritura');

  console.log('  [PASS] Todas las verificaciones de firestore.rules en emulador aprobaron.');
}

main().catch(err => {
  console.error('Error ejecutando firestore-rules.emulator.test.ts:', err);
  process.exit(1);
});
