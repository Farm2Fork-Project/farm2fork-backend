// F05: the public journey of a product. With QA_FABRIC=1 the events must also
// be confirmed on the local ledger.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { expect, seed, placePaidOrder, waitFor, ADDRESS } from '../lib.mjs';

const onLedger = process.env.QA_FABRIC === '1';
let world, order;
before(async () => {
  world = await seed();
  ({ order } = await placePaidOrder(world.tokens, world.product));
});

test('a guest sees the journey with no buyer details', async () => {
  const trace = await expect(200, 'GET', `/trace/products/${world.product.id}`);
  const types = trace.events.map((e) => e.type);
  assert.ok(types.includes('listed') && types.includes('payment_confirmed'), types.join());
  const me = await expect(200, 'GET', '/auth/me', { token: world.tokens.buyer });
  for (const secret of [me.id, me.email, ADDRESS.street, order.id]) {
    assert.ok(!JSON.stringify(trace).includes(secret), `public trace leaks ${secret}`);
  }
});

test(onLedger ? 'events are confirmed on the local Fabric ledger' : 'without a ledger, events stay unconfirmed', async () => {
  const read = () => expect(200, 'GET', `/trace/products/${world.product.id}`);
  if (!onLedger) {
    const trace = await read();
    assert.equal(trace.summary.confirmedEvents, 0);
    assert.ok(trace.events.every((e) => e.ledger.status !== 'confirmed'));
    return;
  }
  const trace = await waitFor(
    'ledger confirmation',
    async () => {
      const current = await read();
      return current.summary.confirmedEvents === current.summary.totalEvents && current;
    },
    60_000,
  );
  assert.ok(trace.events.every((e) => e.ledger.status === 'confirmed'), JSON.stringify(trace.events[0].ledger));
  // Each event was read back from the peer and matches its transaction id.
  assert.equal(trace.summary.ledgerCheck, 'checked');
  assert.ok(trace.events.every((e) => e.ledger.onChain === 'verified'), JSON.stringify(trace.events[0].ledger));
});

test('an unknown product is a 404', async () => {
  await expect(404, 'GET', '/trace/products/0123456789abcdef01234567');
});
