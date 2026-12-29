// F06: who may call what. Covers every route the API declares.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  call, expect, seed, newClientAddress, placePaidOrder, goOnline, cart, idToken, createIdentity, EMAIL, WEB_ORIGIN,
} from '../lib.mjs';

const routes = JSON.parse(readFileSync(new URL('./routes.json', import.meta.url)));
const ROLE_OF = { farmer: 'farmer', buyer: 'buyer', driver: 'transporter', partner: 'financial_partner', admin: 'admin' };
const concrete = (path) => path.replace(':gateway', 'safepay').replace(/:\w+/g, '0123456789abcdef01234567');
let world;

before(async () => {
  world = await seed();
});

test('the reviewed access table matches the routes the API declares', () => {
  const current = execFileSync('node', [fileURLToPath(new URL('../list-routes.cjs', import.meta.url))], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(current), routes, 'A route or its access changed: review it, then update routes.json');
});

test('every protected route answers 401 without credentials', async () => {
  const wrong = [];
  for (const { method, path, access } of routes.filter((r) => r.access !== 'public')) {
    newClientAddress();
    const { status } = await call(method, concrete(path));
    if (status !== 401) wrong.push(`${method} ${path} -> ${status} (${access})`);
  }
  assert.deepEqual(wrong, []);
});

test('every role-limited route answers 403 to every other role', async () => {
  const wrong = [];
  for (const { method, path, access } of routes.filter((r) => Array.isArray(r.access))) {
    for (const [who, role] of Object.entries(ROLE_OF)) {
      if (access.includes(role)) continue;
      newClientAddress();
      const { status } = await call(method, concrete(path), { token: world.tokens[who] });
      if (status !== 403) wrong.push(`${method} ${path} as ${role} -> ${status}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('a forged or malformed token is refused', async () => {
  const [head, body] = world.tokens.buyer.split('.');
  for (const token of ['nonsense', `${head}.${body}.AAAA`]) {
    await expect(401, 'GET', '/orders', { token });
  }
});

test('one user cannot reach or change another user’s records', async () => {
  const { tokens, product } = world;
  await goOnline(tokens.driver);
  const { order, payment } = await placePaidOrder(tokens, product);
  const shipment = await expect(201, 'POST', '/shipments/claims', { token: tokens.driver, body: { orderId: order.id } });

  const attempts = [
    ['buyer2', 'GET', `/orders/${order.id}`],
    ['buyer2', 'GET', `/orders/${order.id}/qr`],
    ['buyer2', 'PATCH', `/orders/${order.id}/cancel`],
    ['buyer2', 'GET', `/payments/${payment.id}`],
    ['buyer2', 'GET', `/delivery/shipments/${shipment.id}/code`],
    ['buyer2', 'GET', `/shipments/${shipment.id}`],
    ['driver2', 'GET', `/shipments/${shipment.id}`],
    ['driver2', 'PATCH', `/shipments/${shipment.id}/status`, { status: 'picked_up', note: 'not mine' }],
    ['driver2', 'POST', `/delivery/shipments/${shipment.id}/complete`, { code: '000000', note: 'not mine' }],
    ['farmer2', 'GET', `/orders/${order.id}`],
    ['farmer2', 'PATCH', `/products/${product.id}`, { price: 1 }],
    ['farmer2', 'DELETE', `/products/${product.id}`],
  ];
  const leaked = [];
  for (const [who, method, path, body] of attempts) {
    const { status } = await call(method, path, { token: tokens[who], body });
    if (![403, 404].includes(status)) leaked.push(`${who} ${method} ${path} -> ${status}`);
  }
  assert.deepEqual(leaked, []);
  const untouched = await expect(200, 'GET', `/products/${product.id}`);
  assert.equal(untouched.price, product.price);
});

test('a suspended account loses access at once', async () => {
  const { tokens } = world;
  const me = await expect(200, 'GET', '/auth/me', { token: tokens.buyer2 });
  await expect(200, 'PATCH', `/admin/users/${me.id}/status`, {
    token: tokens.admin,
    body: { isActive: false, reason: 'QA suspension check' },
  });
  const after = await call('POST', '/orders/quote', { token: tokens.buyer2, body: cart(world.product) });
  assert.ok([401, 403].includes(after.status), `suspended buyer got ${after.status}`);
  newClientAddress();
  await expect(401, 'POST', '/auth/firebase', { body: { idToken: await idToken(EMAIL.buyer2) } });
});

test('browser requests need the right origin and CSRF header', async () => {
  newClientAddress();
  const session = await call('POST', '/auth/web/session', {
    body: { idToken: await idToken(EMAIL.buyer) },
    headers: { origin: WEB_ORIGIN, 'x-farm2fork-csrf': '1' },
  });
  assert.equal(session.status, 200, JSON.stringify(session.data));
  const setCookie = session.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/i);
  assert.equal(session.data.accessToken, undefined, 'the web must never receive a bearer token');
  const cookie = setCookie.split(';')[0];
  await expect(200, 'GET', '/auth/me', { headers: { cookie } });

  const post = (headers) => call('POST', '/notifications/read-all', { headers: { cookie, ...headers } });
  assert.equal((await post({ origin: 'http://evil.example', 'x-farm2fork-csrf': '1' })).status, 403);
  assert.equal((await post({ origin: WEB_ORIGIN })).status, 403);
  assert.ok((await post({ origin: WEB_ORIGIN, 'x-farm2fork-csrf': '1' })).status < 300);
});
