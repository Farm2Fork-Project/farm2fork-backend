// F04: dispatch, pickup, transit, delivery with the buyer's code, earnings.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { call, expect, seed, goOnline, placePaidOrder, waitFor, NEAR_FARM, ADDRESS } from '../lib.mjs';

let world, order, shipment;
before(async () => {
  world = await seed();
  await goOnline(world.tokens.driver);
  await goOnline(world.tokens.driver2);
  ({ order } = await placePaidOrder(world.tokens, world.product));
});

test('nearby drivers are offered the order without the buyer’s street', async () => {
  const offer = await waitFor('the offer', async () =>
    (await expect(200, 'GET', '/shipments/available', { token: world.tokens.driver })).find((o) => o.orderId === order.id),
  );
  assert.equal(offer.deliveryFee, order.deliveryFee);
  assert.doesNotMatch(JSON.stringify(offer), new RegExp(ADDRESS.street));
});

test('two drivers accepting at once: exactly one wins', async () => {
  const claims = await Promise.all(
    ['driver', 'driver2'].map(async (who) => ({
      who,
      ...(await call('POST', '/shipments/claims', { token: world.tokens[who], body: { orderId: order.id } })),
    })),
  );
  assert.deepEqual(claims.map((c) => c.status).sort(), [201, 409]);
  const winner = claims.find((c) => c.status === 201);
  shipment = winner.data;
  world.tokens.assigned = world.tokens[winner.who];
});

test('steps cannot be skipped', async () => {
  const { status } = await call('PATCH', `/shipments/${shipment.id}/status`, {
    token: world.tokens.assigned, body: { status: 'in_transit', note: 'skip pickup' },
  });
  assert.ok(status >= 400 && status < 500, `got ${status}`);
});

test('delivery needs the buyer’s code and records one earning', async () => {
  const token = world.tokens.assigned;
  for (const status of ['picked_up', 'in_transit']) {
    await expect(204, 'PUT', '/shipments/transporter/location', { token, body: NEAR_FARM });
    await expect(200, 'PATCH', `/shipments/${shipment.id}/status`, { token, body: { status, note: `QA ${status}` } });
  }
  const proof = `/delivery/shipments/${shipment.id}`;
  const { code } = await expect(200, 'GET', `${proof}/code`, { token: world.tokens.buyer });
  const wrong = code === '000000' ? '111111' : '000000';
  const bad = await call('POST', `${proof}/complete`, { token, body: { code: wrong, note: 'wrong' } });
  assert.ok(bad.status >= 400 && bad.status < 500, `wrong code got ${bad.status}`);

  const done = await call('POST', `${proof}/complete`, { token, body: { code, note: 'handed over' } });
  assert.ok(done.status < 300, JSON.stringify(done.data));
  await call('POST', `${proof}/complete`, { token, body: { code, note: 'retry after a dropped reply' } });
  const earnings = await expect(200, 'GET', '/delivery/earnings', { token });
  const list = earnings.items;
  assert.equal(list.length, 1, JSON.stringify(earnings));
});

test('the buyer is told about each step', async () => {
  await waitFor('delivery notifications', async () => {
    const inbox = await expect(200, 'GET', '/notifications?limit=20', { token: world.tokens.buyer });
    const types = new Set(inbox.data.map((n) => n.type));
    return ['order_placed', 'payment_confirmed', 'shipment_assigned', 'delivery_update'].every((t) => types.has(t));
  });
});

test('five wrong codes lock the delivery, even against the right code', async () => {
  const { tokens, product } = world;
  await goOnline(tokens.driver);
  const second = await placePaidOrder(tokens, product);
  const claimed = await expect(201, 'POST', '/shipments/claims', { token: tokens.driver, body: { orderId: second.order.id } });
  for (const status of ['picked_up', 'in_transit']) {
    await expect(204, 'PUT', '/shipments/transporter/location', { token: tokens.driver, body: NEAR_FARM });
    await expect(200, 'PATCH', `/shipments/${claimed.id}/status`, { token: tokens.driver, body: { status, note: 'QA' } });
  }
  const proof = `/delivery/shipments/${claimed.id}`;
  const { code } = await expect(200, 'GET', `${proof}/code`, { token: tokens.buyer });
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) await call('POST', `${proof}/complete`, { token: tokens.driver, body: { code: wrong, note: 'guess' } });
  const locked = await call('POST', `${proof}/complete`, { token: tokens.driver, body: { code, note: 'after lock' } });
  assert.ok(locked.status >= 400, `code accepted after five wrong tries (${locked.status})`);
});
