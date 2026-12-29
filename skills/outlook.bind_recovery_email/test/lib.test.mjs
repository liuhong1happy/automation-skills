import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  accountRefOf,
  buildResult,
  extractCode,
  hasUsePasswordOption,
  isBackupBound,
  isCodePage,
  isCodeRejected,
  isInterruptPage,
  isLoginError,
  isPasskeyPrompt,
  isProofsPage,
  isProofsPageText,
  isStaySignedIn,
  maskEmail,
  normalizeParams,
  pickSecret,
} from '../src/lib.mjs';

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams({ email: 'ExampleUser798702@hotmail.com' });
  assert.equal(p.email, 'ExampleUser798702@hotmail.com');
  assert.equal(p.backupEmail, 'liuhong1.happy@gmail.com');
  assert.equal(p.accountRef, 'outlook-exampleuser798702');
  assert.equal(p.dryRun, true);
  assert.equal(p.headless, false);
  assert.equal(p.timeoutMs, 600000);
  assert.equal(p.newPassword, '');
  assert.equal(p.code, '');

  assert.throws(() => normalizeParams({}), ParamError);
  assert.throws(() => normalizeParams({ email: 'not-an-email' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', backupEmail: 'A@B.com' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', newPassword: 'short' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', newPassword: 'x'.repeat(17) }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', code: 'abc12' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', accountRef: '../x' }), ParamError);
  assert.throws(() => normalizeParams({ email: 'a@b.com', gmailProfile: 'bad/name' }), ParamError);

  assert.equal(normalizeParams({ email: 'a@b.com', timeoutMs: 1 }).timeoutMs, 30000);
  assert.equal(normalizeParams({ email: 'a@b.com', timeoutMs: 99999999 }).timeoutMs, 1800000);
  assert.equal(normalizeParams({ email: 'a@b.com', dryRun: false }).dryRun, false);
  assert.equal(normalizeParams({ email: 'a@b.com', newPassword: 'SamplePass123456' }).newPassword, 'SamplePass123456');
});

test('accountRefOf derives outlook-<localpart>', () => {
  assert.equal(accountRefOf('ExampleUser798702@hotmail.com'), 'outlook-exampleuser798702');
  assert.equal(accountRefOf('Example.Dhanda+tag@outlook.com'), 'outlook-example-dhanda-tag');
  assert.equal(accountRefOf('@hotmail.com'), 'outlook-main');
});

test('pickSecret matches by key or username', () => {
  const secrets = {
    'outlook-exampleuser798702': { username: 'ExampleUser798702@hotmail.com', password: 'p1' },
    other: { username: 'OtherPerson58287@hotmail.com', password: 'p2' },
    wrong: { username: 'someone@hotmail.com', password: 'px' },
  };
  assert.equal(pickSecret(secrets, 'exampleuser798702@hotmail.com', 'outlook-exampleuser798702'), 'p1');
  assert.equal(pickSecret(secrets, 'OtherPerson58287@hotmail.com', ''), 'p2');
  assert.equal(pickSecret(secrets, 'nobody@hotmail.com', ''), null);
  assert.equal(pickSecret(null, 'a@b.com', ''), null);
});

test('maskEmail matches Microsoft security code mail mask', () => {
  assert.equal(maskEmail('ExampleUser798702@hotmail.com'), 'Ex**2@hotmail.com');
  assert.equal(maskEmail('OtherPerson58287@hotmail.com'), 'Ot**7@hotmail.com');
  assert.equal(maskEmail('ab@live.com'), 'a**@live.com');
});

test('extractCode prefers contextual security code', () => {
  const zh = '请对个人 Microsoft 帐户 Ex**2@hotmail.com 使用以下安全代码。 安全代码: 583588 仅在官方网站或应用上输入此代码。';
  assert.equal(extractCode(zh), '583588');
  const en = 'Use the following security code for your Microsoft account: 482913';
  assert.equal(extractCode(en), '482913');
  assert.equal(extractCode('Your reference is 123456'), '123456');
  assert.equal(extractCode('no digits here'), null);
});

test('page state helpers', () => {
  assert.equal(isPasskeyPrompt('正在设置密钥... 你的设备正在打开安全窗口。'), true);
  assert.equal(isPasskeyPrompt('', 'https://login.microsoft.com/consumers/fido/create?mkt=zh-CN'), true);
  assert.equal(isStaySignedIn('是否保持登录状态?'), true);
  assert.equal(isStaySignedIn('Stay signed in?'), true);
  assert.equal(hasUsePasswordOption('已收到代码? 使用密码'), true);
  assert.equal(hasUsePasswordOption('Enter your password'), false);
  assert.equal(isLoginError('你的帐户或密码不正确。'), true);
  assert.equal(isLoginError('That password is incorrect'), true);
  assert.equal(isInterruptPage('帮助保护你的帐户 添加电子邮件地址', 'https://account.live.com/interrupt/credentialaction?x=1'), true);
  assert.equal(isProofsPage('', 'https://account.live.com/proofs/Manage?uaid=x'), true);
  assert.equal(isProofsPageText('证明你的身份的方法 管理 Microsoft 帐户的登录和验证方法'), true);
  assert.equal(isProofsPageText('Ways to prove who you are'), true);
  assert.equal(isCodePage('输入你的代码 输入我们发送到 li**y@gmail.com 的代码'), true);
  assert.equal(isCodeRejected('此代码无效，请重试'), true);
  assert.equal(isCodeRejected('Incorrect code'), true);
  assert.equal(isBackupBound('通过电子邮件发送代码 liuhong1.happy@gmail.com 最近添加', 'liuhong1.happy@gmail.com'), true);
  assert.equal(isBackupBound('通过电子邮件发送代码 other@gmail.com', 'liuhong1.happy@gmail.com'), false);
});

test('buildResult shape', () => {
  const r = buildResult({
    accountRef: 'outlook-exampleuser798702',
    email: 'ExampleUser798702@hotmail.com',
    backupEmail: 'liuhong1.happy@gmail.com',
    status: 'bound',
    alreadyBound: true,
    passwordChanged: true,
    codeSource: 'gmail',
    dryRun: false,
  });
  assert.equal(r.status, 'bound');
  assert.equal(r.alreadyBound, true);
  assert.equal(r.passwordChanged, true);
  assert.equal(r.codeSource, 'gmail');
  assert.equal(r.dryRun, false);
  assert.equal(r.nextStep, null);
  assert.ok(!Number.isNaN(Date.parse(r.checkedAt)));
  assert.equal(buildResult({ status: 'x', codeSource: 'nope' }).codeSource, null);
});
