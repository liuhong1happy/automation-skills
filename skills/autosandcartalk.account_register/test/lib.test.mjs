import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildResult,
  normalizeParams,
  normalizeVerifyUrl,
  pickSecret,
} from '../src/lib.mjs';

const V = 'https://www.autosandcartalk.com/account/confirmation/12/abcdef123456';

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams({ email: 'Example@hotmail.com' });
  assert.equal(p.action, 'register');
  assert.equal(p.username, 'Example');
  assert.equal(p.accountRef, 'autosandcartalk-main');
  assert.equal(p.dryRun, true);
  assert.equal(p.headless, false);
  assert.equal(p.autoCaptcha, true);
  assert.equal(p.timeoutMs, 300000);
  assert.equal(normalizeParams({ email: 'user@b.com', autoCaptcha: false }).autoCaptcha, false);

  const v = normalizeParams({ email: 'user@b.com', action: 'verify_email', verifyUrl: V });
  assert.equal(v.verifyUrl, V);

  assert.throws(() => normalizeParams({}), ParamError);
  assert.throws(() => normalizeParams({ email: 'bad' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'user@b.com', action: 'what' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'user@b.com', action: 'verify_email' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'user@b.com', action: 'verify_email', verifyUrl: 'https://evil.com/account/confirmation' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'user@b.com', accountRef: '../x' }), ParamError);
  assert.equal(normalizeParams({ email: 'user@b.com', timeoutMs: 1 }).timeoutMs, 15000);
});

test('normalizeVerifyUrl only allows autosandcartalk confirmation links', () => {
  assert.equal(normalizeVerifyUrl(V), V);
  const hyphen = 'https://www.autosandcartalk.com/account-confirmation/reginadhanda58287.5711/email?c=5plvJvaXXUDxKIvG';
  assert.equal(normalizeVerifyUrl(hyphen), hyphen);
  assert.equal(normalizeVerifyUrl('https://autosandcartalk.com/register/confirm?x=1'), 'https://autosandcartalk.com/register/confirm?x=1');
  assert.equal(normalizeVerifyUrl('https://evil.com/account/confirmation/1/2'), null);
  assert.equal(normalizeVerifyUrl('https://www.autosandcartalk.com/login'), null);
  assert.equal(normalizeVerifyUrl('http://www.autosandcartalk.com/account/confirmation/1/2'), null);
});

test('pickSecret prefers autosandcartalk entry', () => {
  const secrets = {
    'outlook-x': { username: 'x@hotmail.com', password: 'weakpassword1' },
    'autosandcartalk-x': { username: 'x@hotmail.com', password: 'StrongPass1!' },
  };
  assert.equal(pickSecret(secrets, { email: 'X@hotmail.com' }), 'StrongPass1!');
  assert.equal(pickSecret({ a: { username: 'u1', password: 'p' } }, { email: 'a@b.com', username: 'u1' }), 'p');
  assert.equal(pickSecret(null, { email: 'a@b.com' }), null);
});

test('buildResult shape', () => {
  const r = buildResult({ email: 'a@b.com', username: 'u', action: 'register', status: 'email_verification_sent' });
  assert.equal(r.site, 'autosandcartalk');
  assert.equal(r.status, 'email_verification_sent');
  assert.equal(r.emailVerified, false);
});
