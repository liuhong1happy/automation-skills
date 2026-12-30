import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildResult,
  normalizeParams,
  normalizeVerifyUrl,
  pickSecret,
} from '../src/lib.mjs';

const V = 'https://www.autopartsforum.com/index.php?app=core&module=system&controller=register&do=validate&vid=abc&mid=1&security_key=xyz';

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams({ email: 'Example@hotmail.com' });
  assert.equal(p.action, 'register');
  assert.equal(p.username, 'Example');
  assert.equal(p.accountRef, 'autopartsforum-main');
  assert.equal(p.dryRun, true);
  assert.equal(p.headless, false);
  assert.equal(p.timeoutMs, 180000);

  const v = normalizeParams({ email: 'user@b.com', action: 'verify_email', verifyUrl: V });
  assert.equal(v.verifyUrl, V);

  assert.throws(() => normalizeParams({}), ParamError);
  assert.throws(() => normalizeParams({ email: 'bad' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'user@b.com', action: 'what' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'user@b.com', action: 'verify_email' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'user@b.com', action: 'verify_email', verifyUrl: 'https://evil.com/validate' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'user@b.com', accountRef: '../x' }), ParamError);
  assert.equal(normalizeParams({ email: 'user@b.com', timeoutMs: 1 }).timeoutMs, 15000);
});

test('normalizeVerifyUrl only allows autopartsforum validate/confirm links', () => {
  assert.equal(normalizeVerifyUrl(V), V);
  assert.equal(normalizeVerifyUrl('https://autopartsforum.com/register?do=validate&vid=1'), 'https://autopartsforum.com/register?do=validate&vid=1');
  assert.equal(normalizeVerifyUrl('https://evil.com/register?do=validate'), null);
  assert.equal(normalizeVerifyUrl('https://www.autopartsforum.com/login'), null);
  assert.equal(normalizeVerifyUrl('http://www.autopartsforum.com/register?do=validate'), null);
});

test('pickSecret prefers autopartsforum entry', () => {
  const secrets = {
    'outlook-x': { username: 'x@hotmail.com', password: 'weakpassword1' },
    'autopartsforum-x': { username: 'x@hotmail.com', password: 'StrongPass1!' },
  };
  assert.equal(pickSecret(secrets, { email: 'X@hotmail.com' }), 'StrongPass1!');
  assert.equal(pickSecret({ a: { username: 'u1', password: 'p' } }, { email: 'a@b.com', username: 'u1' }), 'p');
  assert.equal(pickSecret(null, { email: 'a@b.com' }), null);
});

test('buildResult shape', () => {
  const r = buildResult({ email: 'a@b.com', username: 'u', action: 'register', status: 'email_verification_sent' });
  assert.equal(r.site, 'autopartsforum');
  assert.equal(r.status, 'email_verification_sent');
  assert.equal(r.emailVerified, false);
});
