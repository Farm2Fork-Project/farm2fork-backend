// F01: sign up, verify, onboard, sign in.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { call, expect, reset, createIdentity, idToken, signIn, newClientAddress, EMAIL, FARM } from '../lib.mjs';

before(reset);

const shop = { businessName: 'New Mart', businessType: 'retailer', cnic: '35202-7000001-1' };
const onboard = (role, idTokenValue, profile) => {
  newClientAddress();
  return call('POST', `/auth/firebase/onboard/${role}`, { body: { idToken: idTokenValue, ...profile } });
};

test('a new identity is asked to onboard, then signs in with its role', async () => {
  const token = await createIdentity('new.buyer@qa.farm2fork.test');
  const first = await call('POST', '/auth/firebase', { body: { idToken: token } });
  assert.equal(first.status, 409);
  assert.equal(first.data.code, 'ONBOARDING_REQUIRED');

  const created = await onboard('buyer', token, shop);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.user.role, 'buyer');

  const jwt = await signIn('new.buyer@qa.farm2fork.test');
  assert.equal((await expect(200, 'GET', '/auth/me', { token: jwt })).role, 'buyer');
});

test('an unverified email cannot onboard or sign in', async () => {
  const token = await createIdentity('unverified@qa.farm2fork.test', { verified: false });
  const refused = await onboard('buyer', token, { ...shop, cnic: '35202-7000002-1' });
  assert.equal(refused.status, 401);
  assert.equal(refused.data.code, 'EMAIL_VERIFICATION_REQUIRED');
});

test('one identity keeps one role, and a CNIC cannot be reused', async () => {
  const again = await onboard('transporter', await idToken('new.buyer@qa.farm2fork.test'), {
    vehicleType: 'van', vehicleNumber: 'X-1', licenseNumber: 'X-1', cnic: '35202-7000003-1',
  });
  assert.equal(again.status, 409);
  const duplicate = await onboard('buyer', await createIdentity('second@qa.farm2fork.test'), shop);
  assert.equal(duplicate.status, 409);
});

test('a farmer cannot onboard without a farm pin inside Pakistan', async () => {
  const token = await createIdentity('new.farmer@qa.farm2fork.test');
  const farm = { farmName: 'Pinless', cnic: '35202-7000004-1' };
  const location = { address: 'Chak 1', city: 'Sheikhupura', province: 'Punjab' };
  assert.equal((await onboard('farmer', token, farm)).status, 400);
  assert.equal((await onboard('farmer', token, { ...farm, farmLocation: location })).status, 400);
  assert.equal((await onboard('farmer', token, { ...farm, farmLocation: { ...location, lat: 51.5, lng: -0.1 } })).status, 400);
  assert.equal((await onboard('farmer', token, { ...farm, farmLocation: { ...location, ...FARM } })).status, 201);
});

test('privileged roles come only from the allowlist', async () => {
  const outsider = await createIdentity('outsider@qa.farm2fork.test');
  const refused = await onboard('financial-partner', outsider, {
    institutionName: 'Fake', institutionType: 'microfinance', licenseNumber: 'L', cnic: '35202-7000005-1',
  });
  assert.equal(refused.status, 403);
  await createIdentity(EMAIL.admin);
  const admin = await signIn(EMAIL.admin);
  assert.equal((await expect(200, 'GET', '/auth/me', { token: admin })).role, 'admin');
});

test('a bad or missing ID token is rejected', async () => {
  newClientAddress();
  await expect(401, 'POST', '/auth/firebase', { body: { idToken: 'not-a-token' } });
  await expect(400, 'POST', '/auth/firebase', { body: {} });
});
