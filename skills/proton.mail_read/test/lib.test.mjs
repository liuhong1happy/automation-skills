import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildMailResult,
  extractCodesAndLinks,
  isLoginWall,
  isMailboxUrl,
  normalizeParams,
  parseMailSummary,
} from '../src/lib.mjs';

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams({});
  assert.equal(p.accountRef, 'proton-main');
  assert.equal(p.query, '');
  assert.equal(p.maxItems, 10);
  assert.equal(p.headless, false);
  assert.equal(p.timeoutMs, 120000);
  assert.throws(() => normalizeParams({ accountRef: '../x' }), ParamError);
  assert.equal(normalizeParams({ maxItems: 999 }).maxItems, 50);
  assert.equal(normalizeParams({ timeoutMs: 1 }).timeoutMs, 15000);
});

test('isLoginWall and isMailboxUrl', () => {
  assert.equal(isLoginWall('https://account.proton.me/login'), true);
  assert.equal(isLoginWall('https://account.proton.me/signup?plan=free'), true);
  assert.equal(isLoginWall('https://mail.proton.me/u/0/inbox'), false);
  assert.equal(isLoginWall('https://mail.proton.me/u/0/inbox', true), true);
  assert.equal(isMailboxUrl('https://mail.proton.me/u/0/inbox'), true);
  assert.equal(isMailboxUrl('https://mail.proton.me/u/0/all-mail#foo'), true);
  assert.equal(isMailboxUrl('https://account.proton.me/login'), false);
});

test('extractCodesAndLinks', () => {
  const text = 'Your verification code is 482913. Or click https://example.com/verify?token=abc. Thanks! 验证码：AB12CD';
  const { codes, links } = extractCodesAndLinks(text);
  assert.ok(codes.includes('482913'));
  assert.ok(codes.includes('AB12CD'));
  assert.deepEqual(links, ['https://example.com/verify?token=abc']);
});

test('parseMailSummary', () => {
  const s = parseMailSummary('Facebook\nsecurity@facebookmail.com\n10:24\nYour code is 123456');
  assert.equal(s.from, 'security@facebookmail.com');
  assert.equal(s.date, '10:24');
  assert.equal(s.subject, 'Facebook');
});

test('buildMailResult shape', () => {
  const r = buildMailResult({ accountRef: 'proton-a', query: 'fb', loggedIn: true, emails: [{ index: 1 }] });
  assert.equal(r.count, 1);
  assert.equal(r.accountRef, 'proton-a');
  assert.equal(r.query, 'fb');
  assert.equal(r.loggedIn, true);
});
