// Host-side steps for the Flutter journeys, run by the AI proxy's /__run.
import { execFileSync } from 'node:child_process';
import { expect, seed, placePaidOrder, database, signIn, goOnline, listing, waitFor, EMAIL } from './lib.mjs';

const hooks = {
  // The app must already be installed, so the permission sticks.
  async gps([device, position]) {
    execFileSync('xcrun', ['simctl', 'privacy', device, 'grant', 'location', 'com.farm2fork.app']);
    execFileSync('xcrun', ['simctl', 'location', device, 'set', position]);
  },
  async seed() {
    await seed();
  },
  async 'paid-order'() {
    const buyer = await signIn(EMAIL.buyer);
    const { data } = await expect(200, 'GET', '/products?search=Chaunsa');
    await placePaidOrder({ buyer }, data[0]);
  },
  // Records with long text, so the layout sweep has something to overflow.
  async 'layout-data'() {
    const [buyer, farmer, driver] = await Promise.all([signIn(EMAIL.buyer), signIn(EMAIL.farmer), signIn(EMAIL.driver)]);
    const { data: found } = await expect(200, 'GET', '/products?search=Chaunsa');
    const long = await listing(farmer, { name: 'Organic Sindhri and Chaunsa Mango Family Box', category: 'fruits', price: 123456, quantity: 9999 });
    await goOnline(driver);
    const { order } = await placePaidOrder({ buyer }, found[0]);
    const offer = await waitFor('the offer', async () =>
      (await expect(200, 'GET', '/shipments/available', { token: driver })).find((o) => o.orderId === order.id));
    const shipment = await expect(201, 'POST', '/shipments/claims', { token: driver, body: { orderId: offer.orderId } });
    await placePaidOrder({ buyer }, found[0]);
    const post = await expect(201, 'POST', '/community/posts', { token: farmer, body: {
      title: 'Mango harvest update for buyers across Punjab and Sindh',
      content: 'آم کی نئی فصل تیار ہے۔ The new mango harvest is ready, with careful grading and same-week delivery across Punjab.',
    } });
    return { product: found[0].id, longProduct: long.id, order: order.id, shipment: shipment.id, post: post.id };
  },
  async code() {
    const buyer = await signIn(EMAIL.buyer);
    const shipment = await database((db) => db.collection('shipments').findOne({}));
    const { code } = await expect(200, 'GET', `/delivery/shipments/${shipment._id}/code`, { token: buyer });
    return code;
  },
  async counts() {
    return database(async (db) => ({
      orders: await db.collection('orders').countDocuments(),
      listings: await db.collection('products').countDocuments(),
      earnings: (await expect(200, 'GET', '/delivery/earnings', { token: await signIn(EMAIL.driver) })).items.length,
    }));
  },
};

const hook = hooks[process.argv[2]];
if (!hook) process.exit(2);
const result = await hook(process.argv.slice(3));
process.stdout.write(`\n__RESULT__${JSON.stringify(result ?? null)}`);
process.exit(0);
