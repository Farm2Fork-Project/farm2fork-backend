// Shared helpers for the local QA suites. They only ever talk to this machine.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mongoose = require('mongoose');
const Redis = require('ioredis');

export const API = process.env.QA_API_URL ?? 'http://127.0.0.1:3102/api';
export const WEB_ORIGIN = 'http://localhost:3101';
const EMULATOR = 'http://127.0.0.1:9199';
const AI_PROXY = 'http://127.0.0.1:8101';
const PROJECT = 'demo-farm2fork';
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'mongodb://127.0.0.1:27117/farm2fork_qa?replicaSet=rs0&directConnection=true';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6479';
assert.match(DATABASE_URL, /127\.0\.0\.1:27117\/farm2fork_qa/, 'QA only ever wipes its own database');

/** Test password for emulator accounts. It exists nowhere outside this stack. */
export const PASSWORD = 'qa-local-password-1';

// A farm near Sheikhupura, a buyer in Lahore, a driver beside the farm.
export const FARM = { lat: 31.6, lng: 74.05 };
export const DROPOFF = { lat: 31.5204, lng: 74.3587 };
export const NEAR_FARM = { lat: 31.62, lng: 74.08 };
export const ADDRESS = { street: '21 Market Road', city: 'Lahore', province: 'Punjab', ...DROPOFF };

export const EMAIL = Object.fromEntries(
  ['farmer', 'farmer2', 'buyer', 'buyer2', 'driver', 'driver2', 'admin', 'partner'].map((k) => [
    k,
    `${k}@qa.farm2fork.test`,
  ]),
);

let clientIp = 10;
/** A request that never throws: assertions read status and data. */
export async function call(method, path, { token, body, form, headers = {}, timeoutMs = 20_000 } = {}) {
  const sent = { 'x-forwarded-for': `10.0.${process.pid % 250}.${clientIp}`, ...headers };
  if (token) sent.authorization = `Bearer ${token}`;
  if (body !== undefined) sent['content-type'] = 'application/json';
  const response = await fetch(`${API}${path}`, {
    method,
    headers: sent,
    body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  return { status: response.status, data, headers: response.headers };
}

export function newClientAddress() {
  clientIp = (clientIp % 250) + 1;
}

/** Like call(), but fails the test unless the status is the expected one. */
export async function expect(status, method, path, options) {
  const result = await call(method, path, options);
  assert.equal(result.status, status, `${method} ${path} -> ${result.status} ${JSON.stringify(result.data)}`);
  return result.data;
}

/** Polls an explicit condition; used for work that runs after a response. */
export async function waitFor(what, probe, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function emulator(path, body, headers = {}) {
  const response = await fetch(`${EMULATOR}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok(response.ok, `Auth emulator: ${JSON.stringify(data)}`);
  return data;
}

const identity = (action) => `/identitytoolkit.googleapis.com/v1/accounts:${action}?key=fake-api-key`;

export async function createIdentity(email, { verified = true } = {}) {
  const account = await emulator(identity('signUp'), { email, password: PASSWORD });
  if (verified) {
    await emulator(
      `/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:update`,
      { localId: account.localId, emailVerified: true },
      { authorization: 'Bearer owner' },
    );
  }
  return idToken(email);
}

export async function idToken(email) {
  const result = await emulator(identity('signInWithPassword'), {
    email,
    password: PASSWORD,
    returnSecureToken: true,
  });
  return result.idToken;
}

export async function signIn(email) {
  newClientAddress();
  return (await expect(200, 'POST', '/auth/firebase', { body: { idToken: await idToken(email) } })).accessToken;
}

export async function setAiMode(mode) {
  await fetch(`${AI_PROXY}/__mode`, { method: 'POST', body: JSON.stringify({ mode }) });
}

/** Empties data but keeps collections and their unique indexes. */
export async function reset() {
  const db = await mongoose.createConnection(DATABASE_URL).asPromise();
  for (const { name } of await db.db.listCollections().toArray()) {
    if (!name.startsWith('system.')) await db.db.collection(name).deleteMany({});
  }
  await db.close();
  const redis = new Redis(REDIS_URL);
  await redis.flushdb();
  redis.disconnect();
  await fetch(`${EMULATOR}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
  await setAiMode('pass');
}

export async function database(work) {
  const db = await mongoose.createConnection(DATABASE_URL).asPromise();
  try {
    return await work(db.db);
  } finally {
    await db.close();
  }
}

const farm = (n) => ({
  farmName: `QA Farm ${n}`,
  cnic: `35202-000000${n}-1`,
  farmLocation: { address: `Chak ${n}, Canal Road`, city: 'Sheikhupura', province: 'Punjab', ...FARM },
  cropTypes: ['mango'],
});
const shop = (n) => ({ businessName: `QA Mart ${n}`, businessType: 'retailer', cnic: `35202-000001${n}-1` });
const vehicle = (n) => ({
  vehicleType: 'van',
  vehicleNumber: `LEA-QA${n}`,
  licenseNumber: `LIC-QA${n}`,
  cnic: `35202-000002${n}-1`,
});

/**
 * Deterministic starting state, created through the real onboarding routes:
 * two farmers, two buyers, two drivers, an admin, a financial partner and
 * two listings. Returns their tokens and the listings.
 */
export async function seed() {
  await reset();
  const tokens = {};
  const onboard = async (key, role, profile) => {
    newClientAddress();
    const token = await createIdentity(EMAIL[key]);
    tokens[key] = (
      await expect(201, 'POST', `/auth/firebase/onboard/${role}`, { body: { idToken: token, ...profile } })
    ).accessToken;
  };
  await onboard('farmer', 'farmer', farm(1));
  await onboard('farmer2', 'farmer', farm(2));
  await onboard('buyer', 'buyer', shop(1));
  await onboard('buyer2', 'buyer', shop(2));
  await onboard('driver', 'transporter', vehicle(1));
  await onboard('driver2', 'transporter', vehicle(2));
  await onboard('partner', 'financial-partner', {
    institutionName: 'QA Microfinance',
    institutionType: 'microfinance',
    licenseNumber: 'LIC-QA-P',
    cnic: '35202-0000031-1',
  });
  await createIdentity(EMAIL.admin);
  tokens.admin = await signIn(EMAIL.admin);

  const product = await listing(tokens.farmer, { name: 'Chaunsa Mangoes' });
  const other = await listing(tokens.farmer2, { name: 'Basmati Rice', category: 'grains', price: 250 });
  return { tokens, product, other };
}

export function listing(token, overrides = {}) {
  return expect(201, 'POST', '/products', {
    token,
    body: { name: 'QA Produce', category: 'fruits', price: 300, quantity: 50, unit: 'kg', qualityGrade: 'A', ...overrides },
  });
}

export const cart = (product, quantity = 5) => ({
  items: [{ productId: product.id, quantity }],
  shippingAddress: ADDRESS,
});

export async function placePaidOrder(tokens, product, quantity = 5) {
  const order = await expect(201, 'POST', '/orders', { token: tokens.buyer, body: cart(product, quantity) });
  const initiated = await expect(201, 'POST', '/payments', {
    token: tokens.buyer,
    body: { orderId: order.id, gateway: 'jazzcash' },
  });
  const payment = initiated.payment ?? initiated;
  await expect(201, 'POST', `/payments/${payment.id}/simulate`, { token: tokens.buyer, body: { status: 'success' } });
  return { order, payment };
}

export async function goOnline(token, location = NEAR_FARM) {
  await expect(200, 'PUT', '/shipments/transporter/availability', { token, body: { online: true, location } });
}

/** A tiny valid JPEG; no produce, so the model must refer it for review. */
export const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=',
  'base64',
);
export function photo(crop = 'mango', bytes = JPEG, type = 'image/jpeg') {
  const form = new FormData();
  form.append('crop', crop);
  form.append('image', new Blob([bytes], { type }), 'photo.jpg');
  return form;
}
