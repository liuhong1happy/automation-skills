import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SCREENSHOT_FILE,
  ParamError,
  buildScreenshotResult,
  normalizeParams,
} from '../src/params.mjs';
import { execute } from '../src/skill.mjs';

const ARTIFACT = '/tmp/ops-artifacts/run-1';

function base(overrides = {}) {
  return { url: 'https://example.com/', artifactDir: ARTIFACT, ...overrides };
}

function expectParamError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ParamError, `expected ParamError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('normalizeParams: applies documented defaults', () => {
  const normalized = normalizeParams(base());
  assert.equal(normalized.url, 'https://example.com/');
  assert.equal(normalized.accountRef, null);
  assert.equal(normalized.fullPage, true);
  assert.equal(normalized.waitMs, 1500);
  assert.equal(normalized.timeoutMs, 60000);
  assert.equal(normalized.artifactDir, ARTIFACT);
  assert.equal(normalized.profileDir, null);
  assert.equal(SCREENSHOT_FILE, 'screenshot.png');
});

test('normalizeParams: url is required and only http(s) without credentials', () => {
  expectParamError(() => normalizeParams({ artifactDir: ARTIFACT }), 'invalid_params');
  expectParamError(() => normalizeParams(base({ url: '' })), 'invalid_params');

  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'ftp://example.com/',
    'https://user:pass@example.com/',
    'not a url',
  ]) {
    expectParamError(() => normalizeParams(base({ url: bad })), 'url_not_allowed');
  }
});

test('normalizeParams: artifactDir is required and absolute', () => {
  expectParamError(() => normalizeParams({ url: 'https://example.com/' }), 'invalid_params');
  expectParamError(() => normalizeParams(base({ artifactDir: 'relative/out' })), 'invalid_params');
});

test('normalizeParams: fullPage must be a real boolean', () => {
  assert.equal(normalizeParams(base({ fullPage: false })).fullPage, false);
  expectParamError(() => normalizeParams(base({ fullPage: 'false' })), 'invalid_params');
  expectParamError(() => normalizeParams(base({ fullPage: 0 })), 'invalid_params');
});

test('normalizeParams: waitMs and timeoutMs are clamped', () => {
  assert.equal(normalizeParams(base({ waitMs: -10 })).waitMs, 0);
  assert.equal(normalizeParams(base({ waitMs: 999999 })).waitMs, 15000);
  assert.equal(normalizeParams(base({ waitMs: '2500' })).waitMs, 2500);
  assert.equal(normalizeParams(base({ timeoutMs: 1 })).timeoutMs, 5000);
  assert.equal(normalizeParams(base({ timeoutMs: 999999 })).timeoutMs, 120000);
  expectParamError(() => normalizeParams(base({ waitMs: 'soon' })), 'invalid_params');
});

test('normalizeParams: accountRef must match the profile pattern', () => {
  assert.equal(normalizeParams(base({ accountRef: 'facebook-main' })).accountRef, 'facebook-main');
  assert.equal(normalizeParams(base({ accountRef: '' })).accountRef, null);
  expectParamError(() => normalizeParams(base({ accountRef: '   ' })), 'invalid_params');
  expectParamError(() => normalizeParams(base({ accountRef: 'a/b' })), 'invalid_params');
  expectParamError(() => normalizeParams(base({ accountRef: 42 })), 'invalid_params');
});

test('buildScreenshotResult: fixed output shape with integers', () => {
  const result = buildScreenshotResult({
    path: '/tmp/ops-artifacts/run-1/screenshot.png',
    width: 1440.4,
    height: '3200',
    title: 'Example',
  });
  assert.deepEqual(Object.keys(result), ['path', 'width', 'height', 'title']);
  assert.equal(result.path, '/tmp/ops-artifacts/run-1/screenshot.png');
  assert.equal(result.width, 1440);
  assert.equal(result.height, 3200);
  assert.equal(result.title, 'Example');

  const empty = buildScreenshotResult();
  assert.deepEqual(empty, { path: '', width: 0, height: 0, title: '' });
});

test('execute: javascript: URLs are refused before any browser work', async () => {
  let launches = 0;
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
      throw new Error('must not create a profile');
    },
    assertPublicHttpUrl: async () => {
      throw new Error('must not be called');
    },
    sleep: async () => {},
    abortable: (promise) => promise,
  };

  await assert.rejects(
    execute({
      params: base({ url: 'javascript:alert(1)' }),
      ctx: { sdk, signal: undefined, log() {}, progress() {} },
    }),
    (error) => error instanceof SkillError && error.code === 'url_not_allowed',
  );
  assert.equal(launches, 0);
});
