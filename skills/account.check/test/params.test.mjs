import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SITE_URL,
  ParamError,
  buildAccountResult,
  classifyAccountState,
  normalizeParams,
  parseHttpUrl,
} from '../src/params.mjs';
import { execute } from '../src/skill.mjs';

function expectParamError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ParamError, `expected ParamError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('normalizeParams: accountRef is required and must match the profile pattern', () => {
  expectParamError(() => normalizeParams({}), 'invalid_params');
  expectParamError(() => normalizeParams({ accountRef: '' }), 'invalid_params');
  expectParamError(() => normalizeParams({ accountRef: 42 }), 'invalid_params');
  expectParamError(() => normalizeParams({ accountRef: 'a/b' }), 'invalid_params');
  expectParamError(() => normalizeParams({ accountRef: 'a b' }), 'invalid_params');
  expectParamError(() => normalizeParams({ accountRef: '..' }), 'invalid_params');
  expectParamError(() => normalizeParams({ accountRef: 'x'.repeat(129) }), 'invalid_params');

  assert.equal(normalizeParams({ accountRef: 'facebook-main' }).accountRef, 'facebook-main');
  assert.equal(normalizeParams({ accountRef: ' fb-alt ' }).accountRef, 'fb-alt');
});

test('normalizeParams: siteUrl defaults to the documented probe page', () => {
  const normalized = normalizeParams({ accountRef: 'fb-main' });
  assert.equal(normalized.siteUrl, new URL(DEFAULT_SITE_URL).href);
  assert.equal(normalized.timeoutMs, 30000);
  assert.equal(normalized.profileDir, null);
});

test('normalizeParams: siteUrl only allows http(s) without credentials', () => {
  assert.equal(
    normalizeParams({ accountRef: 'a', siteUrl: 'https://example.com/path' }).siteUrl,
    'https://example.com/path',
  );

  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'ftp://example.com/',
    'https://user:pass@example.com/',
    'not a url',
  ]) {
    expectParamError(
      () => normalizeParams({ accountRef: 'a', siteUrl: bad }),
      'url_not_allowed',
    );
  }
});

test('normalizeParams: clamps timeoutMs to 5000-60000', () => {
  assert.equal(normalizeParams({ accountRef: 'a', timeoutMs: 1 }).timeoutMs, 5000);
  assert.equal(normalizeParams({ accountRef: 'a', timeoutMs: 999999 }).timeoutMs, 60000);
  assert.equal(normalizeParams({ accountRef: 'a', timeoutMs: '20000' }).timeoutMs, 20000);
  expectParamError(() => normalizeParams({ accountRef: 'a', timeoutMs: 'soon' }), 'invalid_params');
});

test('parseHttpUrl: rejects javascript: and non-absolute values', () => {
  expectParamError(() => parseHttpUrl('javascript:alert(1)'), 'url_not_allowed');
  expectParamError(() => parseHttpUrl('example.com'), 'url_not_allowed');
  expectParamError(() => parseHttpUrl(''), 'invalid_params');
});

test('classifyAccountState: login walls and challenges are loggedIn=false', () => {
  assert.deepEqual(
    classifyAccountState({ loginWall: true, logoutLink: true }, true),
    { loggedIn: false, accountLabel: null, signal: 'login_wall' },
  );
  assert.deepEqual(
    classifyAccountState({ challenge: true, logoutLink: true }, true),
    { loggedIn: false, accountLabel: null, signal: 'challenge' },
  );
});

test('classifyAccountState: header signals win over weak cookie signal', () => {
  assert.deepEqual(
    classifyAccountState({ logoutLink: true, accountLabel: 'Alice', hasHeader: true }, true),
    { loggedIn: true, accountLabel: 'Alice', signal: 'logout_link' },
  );
  assert.deepEqual(
    classifyAccountState({ accountLabel: 'Bob', hasHeader: true }, false),
    { loggedIn: true, accountLabel: 'Bob', signal: 'account_link' },
  );
  assert.deepEqual(
    classifyAccountState({ hasHeader: true }, true),
    { loggedIn: true, accountLabel: null, signal: 'cookie_only' },
  );
});

test('classifyAccountState: no header signal and no cookies is anonymous', () => {
  assert.deepEqual(
    classifyAccountState({ hasHeader: false }, true),
    { loggedIn: false, accountLabel: null, signal: 'anonymous' },
  );
  assert.deepEqual(
    classifyAccountState({ hasHeader: true }, false),
    { loggedIn: false, accountLabel: null, signal: 'anonymous' },
  );
});

test('buildAccountResult: fixed, small output shape', () => {
  const result = buildAccountResult({
    accountRef: 'fb-main',
    siteUrl: 'https://www.facebook.com/',
    loggedIn: true,
    accountLabel: 'Alice',
    signal: 'logout_link',
    checkedAt: '2026-12-12T00:00:00.000Z',
  });
  assert.deepEqual(Object.keys(result), [
    'accountRef',
    'siteUrl',
    'loggedIn',
    'accountLabel',
    'checkedAt',
    'signal',
  ]);
  assert.equal(result.loggedIn, true);
  assert.equal(result.accountLabel, 'Alice');
  assert.equal(result.checkedAt, '2026-12-12T00:00:00.000Z');

  const empty = buildAccountResult({ accountRef: 'x', siteUrl: 'https://e.com/' });
  assert.equal(empty.loggedIn, false);
  assert.equal(empty.accountLabel, null);
  assert.equal(empty.signal, 'anonymous');
  assert.equal(typeof empty.checkedAt, 'string');
});

test('execute: invalid params fail before any browser work', async () => {
  let launches = 0;
  let profileCreates = 0;
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }

  const sdk = {
    SkillError,
    AbortError: class extends Error {},
    launchChrome: async () => {
      launches += 1;
      throw new Error('must not launch');
    },
    ensureProfileDir: () => {
      profileCreates += 1;
      throw new Error('must not create a profile');
    },
    assertPublicHttpUrl: async () => {
      throw new Error('must not validate a missing URL');
    },
    sleep: async () => {},
    abortable: (promise) => promise,
  };

  await assert.rejects(
    execute({ params: {}, ctx: { sdk, signal: undefined, log() {}, progress() {} } }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
  assert.equal(launches, 0);
  assert.equal(profileCreates, 0);
});
