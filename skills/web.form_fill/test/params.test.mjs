import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_FIELDS,
  ParamError,
  buildFormFillResult,
  normalizeFields,
  normalizeParams,
  normalizeSubmit,
} from '../src/params.mjs';
import { execute } from '../src/skill.mjs';

function base(overrides = {}) {
  return {
    url: 'https://example.com/form',
    fields: [{ selector: '#title', value: 'Hello' }],
    ...overrides,
  };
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
  assert.equal(normalized.url, 'https://example.com/form');
  assert.deepEqual(normalized.fields, [{ selector: '#title', value: 'Hello', type: 'text' }]);
  assert.equal(normalized.submit, false);
  assert.equal(normalized.accountRef, null);
  assert.equal(normalized.timeoutMs, 60000);
  assert.equal(normalized.profileDir, null);
});

test('normalizeParams: submit=true is hard-refused', () => {
  assert.throws(
    () => normalizeParams(base({ submit: true })),
    (error) => error instanceof ParamError
      && error.code === 'invalid_params'
      && /submit=true is refused/.test(error.message),
  );
  assert.throws(
    () => normalizeParams({ submit: true }), // malformed fields must not mask the refusal
    (error) => error instanceof ParamError
      && error.code === 'invalid_params'
      && /submit=true is refused/.test(error.message),
  );
  expectParamError(() => normalizeSubmit(true), 'invalid_params');
  expectParamError(
    () => normalizeParams(base({ submit: 'true' })),
    'invalid_params',
  );
  assert.equal(normalizeSubmit(false), false);
  assert.equal(normalizeSubmit(undefined), false);
});

test('normalizeParams: url is required and only http(s) without credentials', () => {
  expectParamError(() => normalizeParams({ fields: [{ selector: '#a', value: 'x' }] }), 'invalid_params');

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

test('normalizeFields: fields must be a non-empty array within the limit', () => {
  expectParamError(() => normalizeFields(undefined), 'invalid_params');
  expectParamError(() => normalizeFields([]), 'invalid_params');
  expectParamError(() => normalizeFields('fields'), 'invalid_params');
  expectParamError(
    () => normalizeFields(Array.from({ length: MAX_FIELDS + 1 }, () => ({ selector: '#a', value: 'x' }))),
    'invalid_params',
  );
});

test('normalizeFields: each entry needs a selector and a valid type/value', () => {
  expectParamError(() => normalizeFields([null]), 'invalid_params');
  expectParamError(() => normalizeFields([{ value: 'x' }]), 'invalid_params');
  expectParamError(() => normalizeFields([{ selector: '  ', value: 'x' }]), 'invalid_params');
  expectParamError(() => normalizeFields([{ selector: '#a' }]), 'invalid_params');
  expectParamError(() => normalizeFields([{ selector: '#a', value: 'x', type: 'textarea' }]), 'invalid_params');
  expectParamError(() => normalizeFields([{ selector: '#a', value: {}, type: 'text' }]), 'invalid_params');
  expectParamError(() => normalizeFields([{ selector: '#a', value: {}, type: 'checkbox' }]), 'invalid_params');
});

test('normalizeFields: checkbox values are normalized to booleans', () => {
  assert.equal(normalizeFields([{ selector: '#c', value: true, type: 'checkbox' }])[0].value, true);
  assert.equal(normalizeFields([{ selector: '#c', value: 'yes', type: 'checkbox' }])[0].value, true);
  assert.equal(normalizeFields([{ selector: '#c', value: 'off', type: 'checkbox' }])[0].value, false);
  assert.equal(normalizeFields([{ selector: '#c', value: 0, type: 'checkbox' }])[0].value, false);
});

test('normalizeParams: timeoutMs is clamped and accountRef is validated', () => {
  assert.equal(normalizeParams(base({ timeoutMs: 1 })).timeoutMs, 5000);
  assert.equal(normalizeParams(base({ timeoutMs: 999999 })).timeoutMs, 120000);
  assert.equal(normalizeParams(base({ accountRef: 'jiji-main' })).accountRef, 'jiji-main');
  expectParamError(() => normalizeParams(base({ accountRef: 'a/b' })), 'invalid_params');
  expectParamError(() => normalizeParams(base({ timeoutMs: 'soon' })), 'invalid_params');
});

test('buildFormFillResult: fixed output shape and counts', () => {
  const result = buildFormFillResult({
    url: 'https://example.com/form',
    filled: 2,
    missing: ['#b', 42],
  });
  assert.deepEqual(Object.keys(result), ['url', 'filled', 'missing']);
  assert.equal(result.url, 'https://example.com/form');
  assert.equal(result.filled, 2);
  assert.deepEqual(result.missing, ['#b']);

  assert.deepEqual(buildFormFillResult(), { url: null, filled: 0, missing: [] });
});

test('execute: submit=true is refused before any browser work', async () => {
  let launches = 0;
  let urlChecks = 0;
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }
  class AbortError extends Error {}

  const sdk = {
    SkillError,
    AbortError,
    assertPublicHttpUrl: async () => {
      urlChecks += 1;
      return new URL('https://example.com/form');
    },
    launchChrome: async () => {
      launches += 1;
      throw new Error('must not launch');
    },
    ensureProfileDir: () => {
      throw new Error('must not create a profile');
    },
    sleep: async () => {},
    abortable: (promise) => promise,
  };

  await assert.rejects(
    execute({
      params: base({ submit: true }),
      ctx: { sdk, signal: undefined, log() {}, progress() {} },
    }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
  assert.equal(launches, 0);
  assert.equal(urlChecks, 0);
});
