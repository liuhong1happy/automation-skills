import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  accountRefOf,
  buildResult,
  isChallengeText,
  isConfirmLinkInvalidText,
  isEmailFormText,
  isEmailSentText,
  isRegisterSuccessText,
  isUsernameTakenText,
  normalizeParams,
  pickSecret,
  validateConfirmUrl,
} from '../src/lib.mjs';

const CONFIRM = 'https://www.nairaland.com/register?email=example%40hotmail.com&validcode=abc123XYZ';

test('normalizeParams actions and validation', () => {
  const a = normalizeParams({ email: 'Example@hotmail.com' });
  assert.equal(a.action, 'submit_email');
  assert.equal(a.accountRef, 'nairaland-example');
  assert.equal(a.dryRun, true);
  assert.equal(a.headless, false);
  assert.equal(a.timeoutMs, 300000);

  const b = normalizeParams({ email: 'Example@hotmail.com', confirmUrl: CONFIRM, username: 'holly_ng' });
  assert.equal(b.action, 'complete');
  assert.equal(b.username, 'holly_ng');

  const c = normalizeParams({ action: 'complete', email: 'a@b.com', confirmUrl: CONFIRM, username: 'user1', password: 'samplepass' });
  assert.equal(c.action, 'complete');

  assert.throws(() => normalizeParams({}), ParamError);
  assert.throws(() => normalizeParams({ email: 'bad' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', action: 'what' }), ParamError);
  assert.throws(() => normalizeParams({ action: 'complete', email: 'a@b.com', confirmUrl: CONFIRM }), ParamError);
  assert.throws(() => normalizeParams({ action: 'complete', email: 'a@b.com', username: 'ab' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', accountRef: '../x' }), ParamError);
  assert.equal(normalizeParams({ email: 'a@b.com', timeoutMs: 1 }).timeoutMs, 30000);
  assert.equal(normalizeParams({ email: 'a@b.com', timeoutMs: 99999999 }).timeoutMs, 900000);
});

test('validateConfirmUrl only allows https nairaland register links', () => {
  assert.equal(validateConfirmUrl(CONFIRM), CONFIRM);
  assert.equal(validateConfirmUrl('https://nairaland.com/register?email=a%40b.com&validcode=x'), 'https://nairaland.com/register?email=a%40b.com&validcode=x');
  assert.throws(() => validateConfirmUrl('http://www.nairaland.com/register?email=a&validcode=x'), ParamError);
  assert.throws(() => validateConfirmUrl('https://evil.com/register?email=a&validcode=x'), ParamError);
  assert.throws(() => validateConfirmUrl('https://www.nairaland.com/12345/foo?email=a&validcode=x'), ParamError);
  assert.throws(() => validateConfirmUrl('https://www.nairaland.com/register?email=a'), ParamError);
});

test('accountRefOf derives nairaland-<localpart>', () => {
  assert.equal(accountRefOf('Sonia.Example+tag@hotmail.com'), 'nairaland-sonia-example-tag');
  assert.equal(accountRefOf('@hotmail.com'), 'nairaland-main');
});

test('pickSecret matches username/email entries', () => {
  const secrets = {
    'nairaland-sonia': { username: 'Sonia.Example@hotmail.com', password: 'p1' },
    'nairaland-main': { username: 'holly4liu', password: 'p2' },
    'nairaland-user3': { username: 'user3', email: 'third@hotmail.com', password: 'p3' },
  };
  assert.equal(pickSecret(secrets, { email: 'sonia.example@hotmail.com', username: 'sonia' }), 'p1');
  assert.equal(pickSecret(secrets, { email: 'none@hotmail.com', username: 'user3' }), 'p3');
  assert.equal(pickSecret(secrets, { email: 'none@hotmail.com' }), null);
  assert.equal(pickSecret(null, { email: 'a@b.com' }), null);
});

test('page state helpers', () => {
  assert.equal(isChallengeText('正在进行安全验证 本网站使用安全服务防护恶意自动程序', ''), true);
  assert.equal(isChallengeText('', 'Just a moment...'), true);
  assert.equal(isChallengeText('Submit Your Email To Join Nairaland', 'Nairaland Forum'), false);
  assert.equal(isEmailFormText('Submit Your Email To Join Nairaland Before you can join Nairaland, we need to verify your email address'), true);
  assert.equal(isEmailSentText('Please Check Your E-Mail We have just sent you an e-mail.'), true);
  assert.equal(isConfirmLinkInvalidText('Email confirmation unsuccessful. Check your mailbox or try again'), true);
  assert.equal(isUsernameTakenText('Sorry, this username is not available'), true);
  assert.equal(isUsernameTakenText('Username already exists'), true);
  assert.equal(isRegisterSuccessText('Welcome, hollyng: Logout | Profile', 'hollyng'), true);
  assert.equal(isRegisterSuccessText('Welcome, Guest: Register • Login', 'hollyng'), false);
});

test('buildResult shape', () => {
  const r = buildResult({
    accountRef: 'nairaland-example',
    email: 'Example@hotmail.com',
    username: 'hollyng',
    action: 'complete',
    status: 'registered',
    emailSent: true,
    loggedIn: true,
    dryRun: false,
  });
  assert.equal(r.status, 'registered');
  assert.equal(r.loggedIn, true);
  assert.equal(r.nextStep, null);
  assert.ok(!Number.isNaN(Date.parse(r.checkedAt)));
});
