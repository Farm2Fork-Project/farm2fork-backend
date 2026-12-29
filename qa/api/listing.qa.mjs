// F02 (listing with AI help), F08 (AI down or wrong) and F07 (AI too slow).
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { call, expect, seed, listing, photo, setAiMode, newClientAddress, JPEG } from '../lib.mjs';

let farmer;
before(async () => {
  farmer = (await seed()).tokens.farmer;
});
afterEach(() => setAiMode('pass'));

const price = (body = {}) => {
  newClientAddress();
  return call('POST', '/ai/price', {
    token: farmer,
    body: { productName: 'Chaunsa Mangoes', category: 'fruits', unit: 'kg', qualityGrade: 'A', ...body },
  });
};
const quality = (form = photo()) => {
  newClientAddress();
  return call('POST', '/ai/quality', { token: farmer, form });
};

test('the real local model reviews a photo that is not produce', async () => {
  const { status, data } = await quality();
  assert.equal(status, 201, JSON.stringify(data));
  assert.equal(data.modelStatus, 'trained');
  assert.equal(data.needsReview, true);
  assert.equal(data.suggestedListingGrade, null);
});

test('a price suggestion carries its official source and date', async () => {
  const { status, data } = await price();
  assert.equal(status, 201, JSON.stringify(data));
  assert.equal(data.method, 'official_wholesale');
  assert.ok(data.source && data.sourceUrl && /^\d{4}-\d{2}-\d{2}/.test(data.observedOn));
  assert.ok(data.predictedMinPrice > 0 && data.predictedMaxPrice >= data.predictedMinPrice);
});

test('the published listing gets a trace link and a pending ledger record', async () => {
  const product = await listing(farmer, { name: 'QA Sindhri' });
  assert.match(product.qrCode, /^http:\/\/localhost:3101\/trace\//);
  const trace = await expect(200, 'GET', `/trace/products/${product.id}`);
  assert.equal(trace.events[0].type, 'listed');
});

test('bad photo uploads are client errors, not server errors', async () => {
  const cases = {
    empty: photo('mango', Buffer.alloc(0)),
    truncated: photo('mango', JPEG.subarray(0, 20)),
    'not an image': photo('mango', Buffer.from('<svg/>'), 'image/jpeg'),
    'wrong type': photo('mango', JPEG, 'text/plain'),
    'unsupported crop': photo('cotton'),
    'injection as crop': photo("mango'; drop table"),
    oversized: photo('mango', Buffer.concat([JPEG, Buffer.alloc(9 * 1024 * 1024)])),
  };
  const wrong = [];
  for (const [name, form] of Object.entries(cases)) {
    const { status } = await quality(form);
    if (status < 400 || status >= 500) wrong.push(`${name} -> ${status}`);
  }
  assert.deepEqual(wrong, []);
});

for (const mode of ['down', 'error500', 'garbage', 'badschema', 'slow']) {
  test(`AI ${mode}: a clear error within the timeout, listing still publishes, then recovery`, async () => {
    await setAiMode(mode);
    for (const ask of [price, () => quality()]) {
      const started = Date.now();
      const { status, data } = await ask();
      assert.ok(status >= 500 && status < 600, `${mode} -> ${status} ${JSON.stringify(data)}`);
      assert.ok(Date.now() - started < 10_000, `${mode} took too long`);
      assert.doesNotMatch(JSON.stringify(data), /127\.0\.0\.1|at .*\.js:\d+/, 'internal details leaked');
    }
    await listing(farmer, { name: `Manual grade ${mode}`, qualityGrade: 'B' });
    await setAiMode('pass');
    assert.equal((await price()).status, 201);
  });
}
