// facebook.account_login 纯函数测试：
//   node --test skills/facebook.account_login/test/params.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractProfileName,
  isAuthPath,
  isTwoStepPath,
  matchChallenge,
  matchLoginError,
  matchRisk,
  normalizeParams,
  parseProfileUrl,
} from '../src/params.mjs';

test('normalizeParams validates action/email/accountRef and applies defaults', () => {
  const p = normalizeParams({ artifactDir: '/tmp/fb-art' });
  assert.equal(p.action, 'check');
  assert.equal(p.accountRef, 'facebook-main');
  assert.equal(p.headless, false);
  assert.equal(p.force, false);
  assert.equal(p.verifySeconds, 180);
  assert.equal(p.timeoutMs, 300000);

  const login = normalizeParams({
    action: 'login',
    email: 'user@example.com',
    password: 'secret',
    force: true,
    headless: true,
    verifySeconds: 0,
    timeoutMs: 9999999,
    artifactDir: '/tmp/fb-art',
    accountRef: 'facebook-alt',
  });
  assert.equal(login.action, 'login');
  assert.equal(login.email, 'user@example.com');
  assert.equal(login.password, 'secret');
  assert.equal(login.force, true);
  assert.equal(login.headless, true);
  assert.equal(login.verifySeconds, 0);
  assert.equal(login.timeoutMs, 900000);
  assert.equal(login.accountRef, 'facebook-alt');

  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', action: 'bad' }), /action must be/);
  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', email: 'bad' }), /not a valid address/);
  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', accountRef: '../x' }), /accountRef/);
  assert.throws(() => normalizeParams({}), /artifactDir is required/);
  assert.throws(() => normalizeParams({ artifactDir: 'relative' }), /artifactDir must be an absolute path/);
});

test('auth path helpers recognize login and two-step pages', () => {
  assert.equal(isAuthPath('https://www.facebook.com/login'), true);
  assert.equal(isAuthPath('https://www.facebook.com/login.php?next=x'), true);
  assert.equal(isAuthPath('https://www.facebook.com/two_step_verification/authentication'), true);
  assert.equal(isAuthPath('https://www.facebook.com/checkpoint/123'), true);
  assert.equal(isAuthPath('https://www.facebook.com/me'), false);
  assert.equal(isAuthPath('https://www.facebook.com/profile.php?id=61598391982539'), false);

  assert.equal(isTwoStepPath('https://www.facebook.com/two_step_verification/authentication'), true);
  assert.equal(isTwoStepPath('https://www.facebook.com/checkpoint/123'), true);
  assert.equal(isTwoStepPath('https://www.facebook.com/login'), false);
});

test('challenge/login-error/risk text detection', () => {
  assert.ok(matchChallenge('请进行人机身份验证'));
  assert.ok(matchChallenge('Verify you are human'));
  assert.ok(matchChallenge('Security check'));
  assert.equal(matchChallenge('正常的登录页面'), null);

  assert.ok(matchLoginError('你输入的密码不正确'));
  assert.ok(matchLoginError("The password that you've entered is incorrect."));
  assert.ok(matchLoginError('The email address or mobile number that you entered isn\'t connected to an account.'));
  assert.equal(matchLoginError('欢迎回来'), null);

  assert.ok(matchRisk('Your account has been locked'));
  assert.ok(matchRisk('操作过于频繁'));
  assert.equal(matchRisk('正常页面'), null);
});

test('profile URL and name extraction', () => {
  assert.deepEqual(
    parseProfileUrl('https://www.facebook.com/profile.php?id=61598391982539&sk=about'),
    { profileUrl: 'https://www.facebook.com/profile.php?id=61598391982539&sk=about', profileId: '61598391982539' },
  );
  assert.deepEqual(
    parseProfileUrl('https://www.facebook.com/61596119338023/'),
    { profileUrl: 'https://www.facebook.com/61596119338023/', profileId: '61596119338023' },
  );
  assert.deepEqual(parseProfileUrl('https://evil.example/profile.php?id=1'), { profileUrl: null, profileId: null });

  assert.equal(extractProfileName({ h1: 'Daniel Young', ogTitle: 'Other', title: 'Facebook' }), 'Daniel Young');
  assert.equal(extractProfileName({ h1: '', ogTitle: 'Daniel Young', title: 'Facebook' }), 'Daniel Young');
  assert.equal(extractProfileName({ h1: '', ogTitle: '', title: 'Sally Jack | Facebook' }), 'Sally Jack');
  assert.equal(extractProfileName({ h1: '', ogTitle: '', title: 'Facebook' }), null);
});
