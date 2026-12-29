import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  SITE_IDS,
  buildResult,
  defaultNameForEmail,
  extractVerifyToken,
  normalizeParams,
  pickSecret,
  resolveSite,
} from '../src/lib.mjs';

const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6IjZiOSJ9.signature_part';

test('site config for four AUTO24 sites', () => {
  assert.deepEqual([...SITE_IDS], ['auto24ci', 'auto24ma', 'auto24sn', 'auto24za']);
  assert.equal(resolveSite('auto24ci').apiBase, 'https://api.auto24.ci/api');
  assert.equal(resolveSite('auto24ma').defaultCode, '+212');
  assert.equal(resolveSite('auto24za').apiBase, 'https://api.auto24.co.za/api');
  assert.throws(() => resolveSite('auto24rw'), ParamError);
  assert.throws(() => resolveSite(''), ParamError);
});

test('normalizeParams validation and defaults', () => {
  const p = normalizeParams({ site: 'auto24ci', email: 'User@hotmail.com', phone: '748453511' });
  assert.equal(p.action, 'register');
  assert.equal(p.phoneCode, '+225');
  assert.equal(p.name, 'User');
  assert.equal(p.dryRun, true);
  assert.equal(p.timeoutMs, 120000);

  const v = normalizeParams({ site: 'auto24ma', email: 'a@b.com', action: 'verify_email', verifyUrl: `https://auto24.ma/undefined/user/${JWT}` });
  assert.equal(v.token, JWT);
  assert.equal(normalizeParams({ site: 'auto24sn', email: 'a@b.com', action: 'verify_email', token: JWT }).token, JWT);

  assert.throws(() => normalizeParams({ site: 'auto24ci' }), ParamError);
  assert.throws(() => normalizeParams({ site: 'auto24ci', email: 'bad' }), ParamError);
  assert.throws(() => normalizeParams({ site: 'auto24ci', email: 'a@b.com' }), ParamError); // phone required for register
  assert.throws(() => normalizeParams({ site: 'auto24ci', email: 'a@b.com', phone: '12' }), ParamError);
  assert.throws(() => normalizeParams({ site: 'auto24ci', email: 'a@b.com', action: 'verify_email' }), ParamError);
  assert.throws(() => normalizeParams({ site: 'auto24ci', email: 'a@b.com', action: 'verify_email', token: 'not-a-jwt' }), ParamError);
  assert.throws(() => normalizeParams({ site: 'auto24ci', email: 'a@b.com', phone: '748453511', password: 'short' }), ParamError);
  assert.throws(() => normalizeParams({ site: 'auto24ci', email: 'a@b.com', phone: '748453511', phoneCode: '225' }), ParamError);
  assert.equal(normalizeParams({ site: 'auto24ci', email: 'a@b.com', phone: '748453511', timeoutMs: 1 }).timeoutMs, 15000);
});

test('extractVerifyToken handles link forms and raw JWT', () => {
  assert.equal(extractVerifyToken(`https://auto24.ci/undefined/user/${JWT}`), JWT);
  assert.equal(extractVerifyToken(`https://auto24.ci/en/user/${JWT}`), JWT);
  assert.equal(extractVerifyToken(`https://auto24.ci/user/${JWT}?x=1`), JWT);
  assert.equal(extractVerifyToken(JWT), JWT);
  assert.equal(extractVerifyToken(`https://auto24.ci/en/user/notatoken`), null);
  assert.equal(extractVerifyToken(''), null);
});

test('defaultNameForEmail and pickSecret', () => {
  assert.equal(defaultNameForEmail('SoniaSchlief798702@hotmail.com'), 'SoniaSchlief');
  assert.equal(defaultNameForEmail('first.last123@outlook.com'), 'First Last');
  const secrets = { a: { username: 'x@hotmail.com', password: 'p1' }, b: { email: 'y@hotmail.com', password: 'p2' } };
  assert.equal(pickSecret(secrets, { email: 'x@hotmail.com' }), 'p1');
  assert.equal(pickSecret(secrets, { email: 'Y@hotmail.com' }), 'p2');
  assert.equal(pickSecret(secrets, { email: 'z@hotmail.com' }), null);
});

test('buildResult shape', () => {
  const r = buildResult({ site: 'auto24ci', email: 'a@b.com', action: 'register', status: 'email_verification_sent' });
  assert.equal(r.status, 'email_verification_sent');
  assert.equal(r.emailVerified, false);
  assert.equal(r.dryRun, false);
  assert.ok(!Number.isNaN(Date.parse(r.checkedAt)));
});
