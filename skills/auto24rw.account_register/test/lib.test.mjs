import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildResult,
  defaultNameForEmail,
  extractVerifyUrlToken,
  isStrongPassword,
  normalizeParams,
  normalizeVerifyUrl,
  pickSecret,
} from '../src/lib.mjs';

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams({ email: 'Example@hotmail.com', phone: '788123456' });
  assert.equal(p.action, 'register');
  assert.equal(p.phoneCode, '250');
  assert.equal(p.name, 'Example');
  assert.equal(p.dryRun, true);
  assert.equal(p.timeoutMs, 120000);

  const v = normalizeParams({ email: 'a@b.com', action: 'verify_email', verifyUrl: 'https://auto24.rw/email-verify/abcDEF123_-xyz' });
  assert.equal(v.verifyUrl, 'https://auto24.rw/email-verify/abcDEF123_-xyz');

  assert.throws(() => normalizeParams({}), ParamError);
  assert.throws(() => normalizeParams({ email: 'bad' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', phone: '12' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', action: 'verify_email' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', action: 'verify_email', verifyUrl: 'https://evil.com/email-verify/abc' }), ParamError);
  assert.equal(normalizeParams({ email: 'a@b.com', phone: '788123456', phoneCode: '+250' }).phoneCode, '250');
});

test('isStrongPassword matches AUTO24.rw rule', () => {
  assert.equal(isStrongPassword('Wodexinmima96971!'), true);
  assert.equal(isStrongPassword('wodexinmima96971'), false);
  assert.equal(isStrongPassword('Wodexinmima96971'), false);
  assert.equal(isStrongPassword('Sh0rt!'), false);
});

test('verify URL/token helpers', () => {
  assert.equal(extractVerifyUrlToken('https://auto24.rw/email-verify/rcBJpNHacQUyZSIkibF0AhA6ymtjURuwy'), 'rcBJpNHacQUyZSIkibF0AhA6ymtjURuwy');
  assert.equal(extractVerifyUrlToken('https://auto24.rw/login'), null);
  assert.equal(extractVerifyUrlToken('https://evil.com/email-verify/abc'), null);
  assert.equal(normalizeVerifyUrl('https://auto24.rw/email-verify/abcDEF123'), 'https://auto24.rw/email-verify/abcDEF123');
  assert.equal(normalizeVerifyUrl('http://auto24.rw/email-verify/abc'), null);
});

test('pickSecret prefers auto24rw entry', () => {
  const secrets = {
    'outlook-x': { username: 'x@hotmail.com', password: 'weakpassword1' },
    'auto24rw-x': { username: 'x@hotmail.com', password: 'StrongPass1!' },
  };
  assert.equal(pickSecret(secrets, { email: 'X@hotmail.com' }), 'StrongPass1!');
  assert.equal(pickSecret({ a: { username: 'y@hotmail.com', password: 'p' } }, { email: 'y@hotmail.com' }), 'p');
  assert.equal(pickSecret(null, { email: 'a@b.com' }), null);
});

test('buildResult and names', () => {
  assert.equal(defaultNameForEmail('SoniaSchlief798702@hotmail.com'), 'SoniaSchlief');
  const r = buildResult({ email: 'a@b.com', action: 'register', status: 'email_verification_sent' });
  assert.equal(r.site, 'auto24rw');
  assert.equal(r.status, 'email_verification_sent');
  assert.equal(r.dryRun, false);
});
