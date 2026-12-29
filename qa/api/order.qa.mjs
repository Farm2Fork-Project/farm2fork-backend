// F03 (quote, order, pay) and F07 (repeated requests).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { call, expect, seed, cart, database, placePaidOrder } from '../lib.mjs';

let world;
before(async () => {
  world = await seed();
});
const stock = async () => (await expect(200, 'GET', `/products/${world.product.id}`)).quantity;
const outbox = () => database((db) => db.collection('blockchain_transactions').countDocuments({ type: 'payment' }));

test('the order total equals the quote and nothing is reserved before payment', async () => {
  const { tokens, product } = world;
  const quote = await expect(200, 'POST', '/orders/quote', { token: tokens.buyer, body: cart(product) });
  assert.equal(quote.grandTotal, quote.totalAmount + quote.platformFeeAmount + quote.deliveryFee);
  const before = await stock();
  const order = await expect(201, 'POST', '/orders', { token: tokens.buyer, body: cart(product) });
  assert.equal(order.grandTotal, quote.grandTotal);
  assert.equal(await stock(), before);
});

test('payment settles once, even when the success is sent again', async () => {
  const { tokens, product } = world;
  const before = await stock();
  const { order, payment } = await placePaidOrder(tokens, product);
  assert.equal(await stock(), before - 5);
  await call('POST', `/payments/${payment.id}/simulate`, { token: tokens.buyer, body: { status: 'success' } });
  assert.equal(await stock(), before - 5, 'stock dropped twice');
  assert.equal((await expect(200, 'GET', `/orders/${order.id}`, { token: tokens.buyer })).status, 'paid');
  const retry = await call('POST', '/payments', { token: tokens.buyer, body: { orderId: order.id, gateway: 'jazzcash' } });
  assert.ok(retry.status >= 400, `a paid order accepted another payment (${retry.status})`);
});

test('simultaneous success callbacks write one ledger record per item', async () => {
  const { tokens, product } = world;
  const order = await expect(201, 'POST', '/orders', { token: tokens.buyer, body: cart(product, 2) });
  const initiated = await expect(201, 'POST', '/payments', { token: tokens.buyer, body: { orderId: order.id, gateway: 'stripe' } });
  const id = (initiated.payment ?? initiated).id;
  const before = { stock: await stock(), records: await outbox() };
  await Promise.all(
    Array.from({ length: 5 }, () => call('POST', `/payments/${id}/simulate`, { token: tokens.buyer, body: { status: 'success' } })),
  );
  assert.equal(await stock(), before.stock - 2);
  assert.equal(await outbox(), before.records + 1);
});

test('a failed payment leaves stock alone and can be retried', async () => {
  const { tokens, product } = world;
  const order = await expect(201, 'POST', '/orders', { token: tokens.buyer, body: cart(product, 1) });
  const pay = async () => {
    const result = await expect(201, 'POST', '/payments', { token: tokens.buyer, body: { orderId: order.id, gateway: 'jazzcash' } });
    return (result.payment ?? result).id;
  };
  const before = await stock();
  await expect(201, 'POST', `/payments/${await pay()}/simulate`, { token: tokens.buyer, body: { status: 'failed' } });
  assert.equal(await stock(), before);
  await expect(201, 'POST', `/payments/${await pay()}/simulate`, { token: tokens.buyer, body: { status: 'success' } });
  assert.equal(await stock(), before - 1);
});

test('invalid carts are refused', async () => {
  const { tokens, product } = world;
  for (const items of [[], [{ productId: product.id, quantity: 0 }], [{ productId: product.id, quantity: 100000 }]]) {
    const { status } = await call('POST', '/orders', { token: tokens.buyer, body: { ...cart(product), items } });
    assert.ok(status >= 400 && status < 500, `${JSON.stringify(items)} -> ${status}`);
  }
});

test('retrying with the same Idempotency-Key never makes a second order', async () => {
  const { tokens, product } = world;
  const count = () => database((db) => db.collection('orders').countDocuments());
  const send = (body, key = 'qa-retry-key-000001') =>
    call('POST', '/orders', { token: tokens.buyer, body, headers: { 'idempotency-key': key } });
  const before = await count();

  // Five at once exercises the unique index, not only the lookup.
  const results = await Promise.all(Array.from({ length: 5 }, () => send(cart(product, 1))));
  assert.deepEqual(results.map((r) => r.status), [201, 201, 201, 201, 201], JSON.stringify(results[0].data));
  assert.equal(new Set(results.map((r) => r.data.id)).size, 1);
  assert.equal(await count(), before + 1);
  assert.equal((await send(cart(product, 2))).status, 409);

  // Once cancelled, the key is free for a new order.
  await expect(200, 'PATCH', `/orders/${results[0].data.id}/cancel`, { token: tokens.buyer });
  const next = await send(cart(product, 1));
  assert.equal(next.status, 201);
  assert.notEqual(next.data.id, results[0].data.id);
});
