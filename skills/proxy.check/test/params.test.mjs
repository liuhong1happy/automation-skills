import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PROBE_URL,
  ParamError,
  buildProxyResult,
  normalizeParams,
  parseProbeBody,
} from '../src/params.mjs';
import { execute } from '../src/skill.mjs';

function expectParamError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ParamError, `expected ParamError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('normalizeParams: defaults and case-insensitive expectedCountry', () => {
  const defaults = normalizeParams({});
  assert.equal(defaults.expectedCountry, null);
  assert.equal(defaults.probeUrl, new URL(DEFAULT_PROBE_URL).href);
  assert.equal(defaults.timeoutMs, 20000);
  assert.equal(defaults.profileDir, null);

  assert.equal(normalizeParams({ expectedCountry: 'ng' }).expectedCountry, 'NG');
  assert.equal(normalizeParams({ expectedCountry: ' US ' }).expectedCountry, 'US');
});

test('normalizeParams: expectedCountry must be ISO-2', () => {
  for (const bad of ['nigeria', 'N1', 'NGA', 'U', 42, true]) {
    expectParamError(() => normalizeParams({ expectedCountry: bad }), 'invalid_params');
  }
});

test('normalizeParams: probeUrl only allows http(s) without credentials', () => {
  assert.equal(
    normalizeParams({ probeUrl: 'https://example.com/ip' }).probeUrl,
    'https://example.com/ip',
  );

  for (const bad of [
    'javascript:alert(1)',
    'data:application/json,{}',
    'file:///etc/passwd',
    'ftp://example.com/',
    'https://user:pass@example.com/',
    'not a url',
  ]) {
    expectParamError(() => normalizeParams({ probeUrl: bad }), 'url_not_allowed');
  }
  expectParamError(() => normalizeParams({ probeUrl: '' }), 'invalid_params');
});

test('normalizeParams: timeoutMs is clamped', () => {
  assert.equal(normalizeParams({ timeoutMs: 1 }).timeoutMs, 5000);
  assert.equal(normalizeParams({ timeoutMs: 999999 }).timeoutMs, 60000);
  expectParamError(() => normalizeParams({ timeoutMs: 'soon' }), 'invalid_params');
});

test('parseProbeBody: parses ipinfo.io JSON', () => {
  const parsed = parseProbeBody(JSON.stringify({
    ip: '203.0.113.7',
    country: 'NG',
    city: 'Lagos',
  }));
  assert.deepEqual(parsed, { ip: '203.0.113.7', country: 'NG' });
});

test('parseProbeBody: tolerates surrounding text and normalizes country case', () => {
  const parsed = parseProbeBody('Your IP info:\n{"ip":" 198.51.100.9 ","country":"us"}\nThanks');
  assert.deepEqual(parsed, { ip: '198.51.100.9', country: 'US' });
});

test('parseProbeBody: empty or non-JSON bodies fail loudly', () => {
  expectParamError(() => parseProbeBody(''), 'probe_parse_failed');
  expectParamError(() => parseProbeBody('   '), 'probe_parse_failed');
  expectParamError(() => parseProbeBody('<html>blocked</html>'), 'probe_parse_failed');
  expectParamError(() => parseProbeBody('{"city":"Lagos"}'), 'probe_parse_failed');
});

test('parseProbeBody: malformed country is null but ip still returned', () => {
  assert.deepEqual(
    parseProbeBody('{"ip":"192.0.2.1","country":"Nigeria"}'),
    { ip: '192.0.2.1', country: null },
  );
});

test('buildProxyResult: matches is null without expectedCountry, otherwise strict', () => {
  assert.deepEqual(buildProxyResult({ ip: '1.2.3.4', country: 'ng' }), {
    ip: '1.2.3.4',
    country: 'NG',
    matches: null,
  });
  assert.equal(buildProxyResult({ ip: '1.2.3.4', country: 'NG', expectedCountry: 'ng' }).matches, true);
  assert.equal(buildProxyResult({ ip: '1.2.3.4', country: 'US', expectedCountry: 'NG' }).matches, false);
  assert.equal(buildProxyResult({ ip: '1.2.3.4', country: null, expectedCountry: 'NG' }).matches, false);
});

test('buildProxyResult: fixed output shape', () => {
  const result = buildProxyResult({ ip: '1.2.3.4', country: 'NG', expectedCountry: 'NG' });
  assert.deepEqual(Object.keys(result), ['ip', 'country', 'matches']);
  assert.deepEqual(result, { ip: '1.2.3.4', country: 'NG', matches: true });
});

test('execute: javascript: probe URLs are refused before any browser work', async () => {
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
      params: { probeUrl: 'javascript:alert(1)' },
      ctx: { sdk, signal: undefined, log() {}, progress() {} },
    }),
    (error) => error instanceof SkillError && error.code === 'url_not_allowed',
  );
  assert.equal(launches, 0);
});
