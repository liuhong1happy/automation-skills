import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  accountRefOf,
  buildResult,
  classifySignupResponse,
  emailOf,
  normalizeParams,
  normalizeUsername,
  pickSecret,
} from '../src/lib.mjs';

test('normalizeUsername / emailOf / accountRefOf', () => {
  assert.equal(normalizeUsername(' TruvikAuto '), 'truvikauto');
  assert.equal(emailOf('truvikauto'), 'truvikauto@proton.me');
  assert.equal(accountRefOf('china-usedcar'), 'proton-china-usedcar');
  assert.throws(() => normalizeUsername('ab'), ParamError);
  assert.throws(() => normalizeUsername('bad name'), ParamError);
});

test('normalizeParams defaults', () => {
  const p = normalizeParams({ username: 'truvikauto' });
  assert.equal(p.accountRef, 'proton-truvikauto');
  assert.equal(p.dryRun, true);
  assert.equal(p.headless, false);
  assert.equal(normalizeParams({ username: 'x'.repeat(30), dryRun: false }).dryRun, false);
});

test('pickSecret matches username or generic proton key', () => {
  const secrets = {
    'proton-truvikauto': { username: 'truvikauto', password: 'p1' },
    proton: { username: 'sinoautocars', password: 'p2' },
  };
  assert.equal(pickSecret(secrets, 'truvikauto'), 'p1');
  assert.equal(pickSecret(secrets, 'sinoautocars'), 'p2');
  assert.equal(pickSecret(secrets, 'other'), null);
});

test('classifySignupResponse', () => {
  assert.deepEqual(classifySignupResponse(200, '{}'), { ok: true });
  const blocked = classifySignupResponse(422, { Code: 2028, Error: 'abusive traffic' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'rate_limited');
  const taken = classifySignupResponse(422, { Code: 1200, Error: 'Username not available' });
  assert.equal(taken.code, 'username_taken');
  assert.equal(classifySignupResponse(500, '').code, 'registration_failed');
});

test('buildResult shape', () => {
  const r = buildResult({ username: 'truvikauto', status: 'created', loggedIn: true });
  assert.equal(r.accountRef, 'proton-truvikauto');
  assert.equal(r.email, 'truvikauto@proton.me');
  assert.equal(r.loggedIn, true);
});
