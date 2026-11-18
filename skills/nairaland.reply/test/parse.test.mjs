import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildResult,
  isReplyFormPath,
  normalizeParams,
  parseThreadUrl,
  threadPathMatches,
} from '../src/parse.mjs';

const THREAD = 'https://www.nairaland.com/8784892/2022-toyota-rav4-2.0l-cvt';

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ParamError);
    assert.equal(error.code, code);
    return true;
  });
}

test('parseThreadUrl accepts thread pages and normalizes the URL', () => {
  const parsed = parseThreadUrl(THREAD);
  assert.equal(parsed.id, '8784892');
  assert.equal(parsed.slug, '2022-toyota-rav4-2.0l-cvt');
  assert.equal(parsed.threadUrl, THREAD);
  assert.equal(parsed.baseUrl, THREAD);
});

test('parseThreadUrl rejects board list pages and non-Nairaland hosts', () => {
  for (const url of [
    'https://www.nairaland.com/autos',
    'https://www.nairaland.com/autos/2',
    'https://evil.com/123/slug',
    'https://www.nairaland.com.evil.com/123/slug',
    'ftp://www.nairaland.com/123/slug',
    '',
  ]) {
    expectCode(() => parseThreadUrl(url), 'url_not_allowed');
  }
});

test('dryRun defaults to true', () => {
  const normalized = normalizeParams({ threadUrl: THREAD, body: 'hello' });
  assert.equal(normalized.dryRun, true);
});

test('dryRun=false is preserved; non-boolean is rejected', () => {
  assert.equal(
    normalizeParams({ threadUrl: THREAD, body: 'hello', dryRun: false }).dryRun,
    false,
  );
  expectCode(
    () => normalizeParams({ threadUrl: THREAD, body: 'hello', dryRun: 'false' }),
    'invalid_param',
  );
});

test('body validation: required, non-blank, 1-5000 chars', () => {
  expectCode(() => normalizeParams({ threadUrl: THREAD }), 'invalid_param');
  expectCode(() => normalizeParams({ threadUrl: THREAD, body: 42 }), 'invalid_param');
  expectCode(() => normalizeParams({ threadUrl: THREAD, body: '' }), 'invalid_param');
  expectCode(() => normalizeParams({ threadUrl: THREAD, body: '   \n\t ' }), 'invalid_param');
  expectCode(
    () => normalizeParams({ threadUrl: THREAD, body: 'x'.repeat(5001) }),
    'invalid_param',
  );

  assert.equal(
    normalizeParams({ threadUrl: THREAD, body: 'x' }).body,
    'x',
  );
  assert.equal(
    normalizeParams({ threadUrl: THREAD, body: 'x'.repeat(5000) }).body.length,
    5000,
  );
});

test('vin is optional and must be a non-empty string when provided', () => {
  assert.equal(normalizeParams({ threadUrl: THREAD, body: 'hi' }).vin, null);
  assert.equal(
    normalizeParams({ threadUrl: THREAD, body: 'hi', vin: ' LVGAA1AB2CD345678 ' }).vin,
    'LVGAA1AB2CD345678',
  );
  expectCode(
    () => normalizeParams({ threadUrl: THREAD, body: 'hi', vin: 123 }),
    'invalid_param',
  );
});

test('timeoutMs defaults to 180000 and clamps to 30000..600000', () => {
  assert.equal(normalizeParams({ threadUrl: THREAD, body: 'hi' }).timeoutMs, 180000);
  assert.equal(
    normalizeParams({ threadUrl: THREAD, body: 'hi', timeoutMs: 1000 }).timeoutMs,
    30000,
  );
  assert.equal(
    normalizeParams({ threadUrl: THREAD, body: 'hi', timeoutMs: 9999999 }).timeoutMs,
    600000,
  );
});

test('accountRef defaults to nairaland-main', () => {
  assert.equal(
    normalizeParams({ threadUrl: THREAD, body: 'hi' }).accountRef,
    'nairaland-main',
  );
  assert.equal(
    normalizeParams({ threadUrl: THREAD, body: 'hi', accountRef: ' nairaland-alt ' }).accountRef,
    'nairaland-alt',
  );
});

test('buildResult preview shape omits replyUrl', () => {
  assert.deepEqual(buildResult({ threadUrl: THREAD, dryRun: true }), {
    site: 'nairaland.com',
    threadUrl: THREAD,
    dryRun: true,
  });
});

test('buildResult includes replyUrl only after a confirmed submit', () => {
  const url = `${THREAD}/2#141207457`;
  assert.deepEqual(buildResult({ threadUrl: THREAD, dryRun: false, replyUrl: url }), {
    site: 'nairaland.com',
    threadUrl: THREAD,
    dryRun: false,
    replyUrl: url,
  });
});

test('threadPathMatches accepts the same thread with page/hash and rejects others', () => {
  const thread = { id: '8784892', slug: '2022-toyota-rav4-2.0l-cvt' };
  assert.equal(threadPathMatches(THREAD, thread), true);
  assert.equal(threadPathMatches(`${THREAD}/3#141207457`, thread), true);
  assert.equal(threadPathMatches('https://www.nairaland.com/999/other-slug', thread), false);
  assert.equal(threadPathMatches('https://evil.com/8784892/2022-toyota-rav4-2.0l-cvt', thread), false);
  assert.equal(threadPathMatches('not a url', thread), false);
});

test('isReplyFormPath flags post/login paths and accepts thread pages', () => {
  assert.equal(isReplyFormPath('https://www.nairaland.com/do_newpost'), true);
  assert.equal(isReplyFormPath('https://www.nairaland.com/login'), true);
  assert.equal(isReplyFormPath(`${THREAD}/2#141207457`), false);
  assert.equal(isReplyFormPath('https://www.nairaland.com/123/login-issues'), false);
  assert.equal(isReplyFormPath('nonsense'), true);
  assert.equal(isReplyFormPath(THREAD), false);
});
