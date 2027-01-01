import test from 'node:test';
import assert from 'node:assert/strict';
import {
  InputError,
  normalizeParams,
  classifyAuthPage,
  hasPlatformSessionCookie,
  isFacebookLoginUrl,
} from '../src/params.mjs';

test('normalizeParams defaults platform-specific accountRef', () => {
  const ig = normalizeParams({ platform: 'instagram' });
  assert.equal(ig.accountRef, 'instagram-main');
  const tk = normalizeParams({ platform: 'tiktok', action: 'check' });
  assert.equal(tk.accountRef, 'tiktok-main');
  assert.equal(tk.headless, false);
  assert.equal(tk.verifySeconds, 180);
});

test('normalizeParams rejects unknown platform/action and bad ranges', () => {
  assert.throws(() => normalizeParams({ platform: 'youtube' }), InputError);
  assert.throws(() => normalizeParams({ platform: 'instagram', action: 'logout' }), InputError);
  assert.throws(() => normalizeParams({ platform: 'instagram', verifySeconds: 999 }), InputError);
  assert.throws(() => normalizeParams({ platform: 'instagram', accountRef: '../x' }), InputError);
});

test('classifyAuthPage detects challenge and no linked account', () => {
  assert.equal(classifyAuthPage({ url: 'https://www.facebook.com/two_step_verification/authentication/', text: '' }), 'challenge');
  assert.equal(classifyAuthPage({ url: 'https://www.facebook.com/oidc/', text: '请验证您是真人', hasCaptchaDom: true }), 'challenge');
  assert.equal(classifyAuthPage({ url: 'https://www.instagram.com/accounts/password/reset/', text: '未找到账户 你需要输入自己的 Instagram 登录信息' }), 'no_linked_account');
  assert.equal(classifyAuthPage({ url: 'https://www.facebook.com/oidc/', text: 'Instagram would like to access your Facebook profile Continue as Daniel' }), null);
});

test('hasPlatformSessionCookie and isFacebookLoginUrl', () => {
  assert.equal(hasPlatformSessionCookie('instagram', [{ name: 'sessionid', value: 'x' }]), true);
  assert.equal(hasPlatformSessionCookie('tiktok', [{ name: 'sessionid_ss', value: 'x' }]), true);
  assert.equal(hasPlatformSessionCookie('tiktok', [{ name: 'sessionid', value: '' }]), false);
  assert.equal(isFacebookLoginUrl('https://www.facebook.com/login.php?x=1'), true);
  assert.equal(isFacebookLoginUrl('https://www.tiktok.com/login'), false);
});
