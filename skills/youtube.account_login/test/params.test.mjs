// youtube.account_login 纯函数测试：
//   node --test skills/youtube.account_login/test/params.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyYoutubeSession,
  extractAccountName,
  extractChannelName,
  findChannelIdInLinks,
  isGoogleAuthUrl,
  isGoogleChallengeUrl,
  isYoutubeUrl,
  matchChallenge,
  matchLoginError,
  matchRisk,
  normalizeParams,
  parseChannelIdFromUrl,
} from '../src/params.mjs';

test('normalizeParams validates action/email/accountRef and applies defaults', () => {
  const p = normalizeParams({ artifactDir: '/tmp/yt-art' });
  assert.equal(p.action, 'check');
  assert.equal(p.accountRef, 'youtube-main');
  assert.equal(p.headless, false);
  assert.equal(p.force, false);
  assert.equal(p.leaveOpen, false);
  assert.deepEqual(p.commands, []);
  assert.equal(p.verifySeconds, 180);
  assert.equal(p.timeoutMs, 300000);

  const login = normalizeParams({
    action: 'LOGIN',
    email: 'user@gmail.com',
    password: 'secret',
    force: true,
    leaveOpen: true,
    headless: true,
    verifySeconds: 0,
    timeoutMs: 9999999,
    artifactDir: '/tmp/yt-art',
    accountRef: 'youtube-alt',
    commands: ['click 10 20', 'wait 300'],
  });
  assert.equal(login.action, 'login');
  assert.equal(login.email, 'user@gmail.com');
  assert.equal(login.password, 'secret');
  assert.equal(login.force, true);
  assert.equal(login.leaveOpen, true);
  assert.equal(login.headless, true);
  assert.equal(login.verifySeconds, 0);
  assert.equal(login.timeoutMs, 900000);
  assert.equal(login.accountRef, 'youtube-alt');
  assert.deepEqual(login.commands, ['click 10 20', 'wait 300']);

  const cdp = normalizeParams({ action: 'cdp_shot', artifactDir: '/tmp/yt-art', timeoutMs: 1000 });
  assert.equal(cdp.action, 'cdp_shot');
  assert.equal(cdp.timeoutMs, 30000);

  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', action: 'bad' }), /action must be/);
  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', email: 'bad' }), /not a valid address/);
  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', accountRef: '../x' }), /accountRef/);
  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', force: 'yes' }), /force must be a boolean/);
  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', verifySeconds: 'abc' }), /verifySeconds must be an integer/);
  assert.throws(() => normalizeParams({ artifactDir: '/tmp/x', commands: [''] }), /non-empty/);
  assert.throws(() => normalizeParams({}), /artifactDir is required/);
  assert.throws(() => normalizeParams({ artifactDir: 'relative' }), /artifactDir must be an absolute path/);
});

test('URL helpers recognize google auth, challenge and youtube hosts', () => {
  assert.equal(isYoutubeUrl('https://www.youtube.com/'), true);
  assert.equal(isYoutubeUrl('https://studio.youtube.com/channel/UC123/videos'), true);
  assert.equal(isYoutubeUrl('https://m.youtube.com/watch?v=abc'), true);
  assert.equal(isYoutubeUrl('https://accounts.google.com/ServiceLogin'), false);
  assert.equal(isYoutubeUrl('https://evil.example/?next=youtube.com'), false);
  assert.equal(isYoutubeUrl('not a url'), false);

  assert.equal(isGoogleAuthUrl('https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/'), true);
  assert.equal(isGoogleAuthUrl('https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn'), true);
  assert.equal(isGoogleAuthUrl('https://accounts.google.com/AccountChooser?yid=x'), true);
  assert.equal(isGoogleAuthUrl('https://www.youtube.com/'), false);
  assert.equal(isGoogleAuthUrl('https://accounts.google.com.evil.example/ServiceLogin'), false);

  assert.equal(isGoogleChallengeUrl('https://accounts.google.com/v3/signin/challenge/totp'), true);
  assert.equal(isGoogleChallengeUrl('https://accounts.google.com/v3/signin/challenge/pwd'), false);
  assert.equal(isGoogleChallengeUrl('https://accounts.google.com/signin/v2/challenge/pwd'), false);
  assert.equal(isGoogleChallengeUrl('https://accounts.google.com/v3/signin/challenge'), true);
  assert.equal(isGoogleChallengeUrl('https://accounts.google.com/signin/v2/challenge/pwd'), false);
  assert.equal(isGoogleChallengeUrl('https://accounts.google.com/AccountChooser?yid=x'), true);
  assert.equal(isGoogleChallengeUrl('https://accounts.google.com/v3/signin/rejected'), true);
  assert.equal(isGoogleChallengeUrl('https://accounts.google.com/ServiceLogin'), false);
  assert.equal(isGoogleChallengeUrl('https://www.youtube.com/'), false);
});

test('challenge/login-error/risk text detection', () => {
  assert.ok(matchChallenge('两步验证'));
  assert.ok(matchChallenge('2-Step Verification'));
  assert.ok(matchChallenge('验证您的身份'));
  assert.ok(matchChallenge('Enter the code'));
  assert.ok(matchChallenge('输入验证码'));
  assert.ok(matchChallenge('使用您的通行密钥 (passkey)'));
  assert.ok(matchChallenge('此浏览器或应用可能不安全'));
  assert.ok(matchChallenge('This browser or app may not be secure'));
  assert.ok(matchChallenge('reCAPTCHA'));
  assert.ok(matchChallenge('Turnstile check'));
  assert.ok(matchChallenge('选择一个账号'));
  assert.ok(matchChallenge('Choose an account'));
  assert.equal(matchChallenge('欢迎使用 YouTube'), null);
  assert.equal(matchChallenge(''), null);

  assert.ok(matchLoginError('找不到您的 Google 账号'));
  assert.ok(matchLoginError("Couldn't find your Google Account"));
  assert.ok(matchLoginError('您输入的密码不正确'));
  assert.ok(matchLoginError('Wrong password. Try again'));
  assert.ok(matchLoginError('Enter a valid email or phone number'));
  assert.ok(matchLoginError('您的账号已被停用'));
  assert.equal(matchLoginError('请登录您的账号'), null);

  assert.ok(matchRisk('您的账号已被停用'));
  assert.ok(matchRisk('Your account has been disabled'));
  assert.ok(matchRisk('Account suspended'));
  assert.equal(matchRisk('正常页面'), null);
});

test('classifyYoutubeSession decides logged_in/logged_out', () => {
  assert.equal(classifyYoutubeSession({ hasAvatar: true, hasSignInButton: false }), 'logged_in');
  assert.equal(classifyYoutubeSession({ hasAccountMenu: true }), 'logged_in');
  assert.equal(classifyYoutubeSession({ hasAvatar: true, onGoogleAuth: true }), 'logged_in');
  assert.equal(classifyYoutubeSession({ onGoogleAuth: true, hasSid: true, hasSapisid: true }), 'logged_out');
  assert.equal(classifyYoutubeSession({ hasSignInButton: true, hasSid: true, hasSapisid: true }), 'logged_out');
  assert.equal(classifyYoutubeSession({ hasSid: true, hasSapisid: true }), 'logged_in');
  assert.equal(classifyYoutubeSession({ hasSid: true }), 'logged_out');
  assert.equal(classifyYoutubeSession({}), 'logged_out');
});

test('channel id and name extraction', () => {
  assert.equal(
    parseChannelIdFromUrl('https://studio.youtube.com/channel/UC1234567890abcDEFghij/videos/upload'),
    'UC1234567890abcDEFghij',
  );
  assert.equal(parseChannelIdFromUrl('https://studio.youtube.com/'), null);
  assert.equal(parseChannelIdFromUrl('not a url'), null);

  assert.equal(
    findChannelIdInLinks(['/channel/UCabcdefghij123/featured', '/watch?v=x']),
    'UCabcdefghij123',
  );
  assert.equal(findChannelIdInLinks(['/watch?v=x']), null);
  assert.equal(findChannelIdInLinks(null), null);

  assert.equal(
    extractChannelName({ candidates: ['Your channel', 'My Auto Export'], ogTitle: 'My Auto Export - YouTube Studio', title: 'YouTube Studio' }),
    'My Auto Export',
  );
  assert.equal(
    extractChannelName({ candidates: ['频道'], ogTitle: '', title: 'Auto Channel - YouTube Studio' }),
    'Auto Channel',
  );
  assert.equal(extractChannelName({ candidates: ['YouTube Studio', '频道'], ogTitle: '', title: 'YouTube Studio' }), null);
  assert.equal(extractChannelName({}), null);
});

test('account name extraction from avatar label', () => {
  assert.equal(extractAccountName({ avatarLabel: 'Google 账号: Daniel Young (daniel@gmail.com)' }), 'Daniel Young');
  assert.equal(extractAccountName({ avatarLabel: 'Google Account: Daniel Young (d@gmail.com)' }), 'Daniel Young');
  assert.equal(extractAccountName({ avatarLabel: '账号', h1: 'Truvik Auto' }), 'Truvik Auto');
  assert.equal(extractAccountName({ avatarLabel: 'Google 账号', h1: '', title: 'YouTube' }), null);
  assert.equal(extractAccountName({}), null);
});
