import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildResult,
  defaultNameForEmail,
  normalizeParams,
  normalizeVerifyUrl,
  pickSecret,
} from '../src/lib.mjs';

const VURL = 'https://xompnitfkbzemypknwbs.supabase.co/auth/v1/verify?token=abc123&type=signup&redirect_to=https://www.drccars.com/login';

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams({ email: 'Example@hotmail.com' });
  assert.equal(p.action, 'register');
  assert.equal(p.role, 'buyer');
  assert.equal(p.name, 'Example');
  assert.equal(p.phone, '0812345678');
  assert.equal(p.dryRun, true);
  assert.equal(p.timeoutMs, 120000);

  const v = normalizeParams({ email: 'a@b.com', action: 'verify_email', verifyUrl: VURL });
  assert.equal(v.verifyUrl, VURL);

  assert.throws(() => normalizeParams({}), ParamError);
  assert.throws(() => normalizeParams({ email: 'bad' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', action: 'what' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', action: 'verify_email' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', role: 'admin' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', phone: '12' }), ParamError);
});

test('normalizeVerifyUrl only allows DRCCARS Supabase verify links', () => {
  assert.equal(normalizeVerifyUrl(VURL), VURL);
  assert.equal(normalizeVerifyUrl('https://evil.com/auth/v1/verify?token=abc&type=signup'), null);
  assert.equal(normalizeVerifyUrl('https://xompnitfkbzemypknwbs.supabase.co/auth/v1/verify?type=signup'), null);
  assert.equal(normalizeVerifyUrl('http://xompnitfkbzemypknwbs.supabase.co/auth/v1/verify?token=abc'), null);
});

test('pickSecret and misc', () => {
  const secrets = { a: { username: 'x@hotmail.com', password: 'p1' }, b: { email: 'y@hotmail.com', password: 'p2' } };
  assert.equal(pickSecret(secrets, { email: 'x@hotmail.com' }), 'p1');
  assert.equal(pickSecret(secrets, { email: 'Y@hotmail.com' }), 'p2');
  assert.equal(pickSecret(null, { email: 'a@b.com' }), null);
  assert.equal(defaultNameForEmail('SoniaSchlief798702@hotmail.com'), 'SoniaSchlief');
  const r = buildResult({ email: 'a@b.com', action: 'register', status: 'email_verification_sent' });
  assert.equal(r.site, 'drccars');
  assert.equal(r.status, 'email_verification_sent');
});

test('normalizeParams supports login_browser and accountRef', () => {
  const p = normalizeParams({ email: 'a@b.com', action: 'login_browser', accountRef: 'drccars-sonia_test-1' });
  assert.equal(p.action, 'login_browser');
  assert.equal(p.accountRef, 'drccars-sonia_test-1');
  assert.equal(p.headless, false);
  assert.throws(() => normalizeParams({ email: 'a@b.com', action: 'login_browser', accountRef: 'bad/name' }), ParamError);
});
