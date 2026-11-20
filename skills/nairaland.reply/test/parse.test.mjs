import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildResult,
  isReplyFormPath,
  matchRateLimitNotice,
  normalizeParams,
  parseThreadUrl,
  selectNoticeText,
  threadPathMatches,
} from '../src/parse.mjs';
import { id, version } from '../src/skill.mjs';

const THREAD = 'https://www.nairaland.com/8784892/2022-toyota-rav4-2.0l-cvt';

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ParamError);
    assert.equal(error.code, code);
    return true;
  });
}

test('identity: id and version match the package', () => {
  assert.equal(id, 'nairaland.reply');
  assert.equal(version, '0.1.0');
});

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

test('sourceUrl is recorded and must be http(s)', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.equal(normalizeParams({ threadUrl: THREAD, body: 'hi', sourceUrl: source }).sourceUrl, source);
  assert.equal(normalizeParams({ threadUrl: THREAD, body: 'hi' }).sourceUrl, null);
  for (const bad of ['javascript:alert(1)', 'not a url', 123]) {
    expectCode(
      () => normalizeParams({ threadUrl: THREAD, body: 'hi', sourceUrl: bad }),
      'invalid_param',
    );
  }
});

test('buildResult echoes sourceUrl without changing replyUrl semantics', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.deepEqual(buildResult({ threadUrl: THREAD, dryRun: true, sourceUrl: source }), {
    site: 'nairaland.com',
    threadUrl: THREAD,
    dryRun: true,
    sourceUrl: source,
  });
  const replied = buildResult({
    threadUrl: THREAD,
    dryRun: false,
    replyUrl: `${THREAD}/2#141207457`,
    sourceUrl: source,
  });
  assert.equal(replied.replyUrl, `${THREAD}/2#141207457`);
  assert.equal(replied.sourceUrl, source);
  assert.equal('sourceUrl' in buildResult({ threadUrl: THREAD, dryRun: true }), false);
});

test('matchRateLimitNotice detects Nairaland throttling pages (en + zh)', () => {
  assert.ok(matchRateLimitNotice('Please wait a moment before submitting this post.'));
  assert.ok(matchRateLimitNotice('Our server is currently under heavy load.'));
  assert.ok(matchRateLimitNotice('You cannot make another post so soon.'));
  assert.ok(matchRateLimitNotice('请稍等片刻再提交此帖'));
  assert.ok(matchRateLimitNotice('服务器目前负载过高'));
  assert.equal(matchRateLimitNotice('Reply to this topic'), null);
  assert.equal(matchRateLimitNotice(''), null);
  assert.equal(matchRateLimitNotice(null), null);
});

test('matchRateLimitNotice returns the matched line', () => {
  const text = 'Nairaland Forum\nPlease wait a moment before submitting this post.\nBack to top';
  assert.equal(matchRateLimitNotice(text), 'Please wait a moment before submitting this post.');
});

test('selectNoticeText: thread UGC body ignored, real error notice used', () => {
  const ugc = selectNoticeText({
    alertText: '',
    bodyText: 'Reply: please wait a moment before submitting this post.',
    hasFormFields: true,
  });
  assert.equal(ugc, '');
  assert.equal(matchRateLimitNotice(ugc), null);

  const alerted = selectNoticeText({
    alertText: 'Please wait a moment before submitting this post.',
    bodyText: '',
    hasFormFields: true,
  });
  assert.ok(matchRateLimitNotice(alerted));

  // 没有帖子/回复框的全页提示页才允许用 body。
  assert.ok(matchRateLimitNotice(selectNoticeText({
    alertText: '',
    bodyText: 'Our server is currently under heavy load.',
    hasFormFields: false,
  })));
});

test('isReplyFormPath flags post/login paths and accepts thread pages', () => {
  assert.equal(isReplyFormPath('https://www.nairaland.com/do_newpost'), true);
  assert.equal(isReplyFormPath('https://www.nairaland.com/login'), true);
  assert.equal(isReplyFormPath(`${THREAD}/2#141207457`), false);
  assert.equal(isReplyFormPath('https://www.nairaland.com/123/login-issues'), false);
  assert.equal(isReplyFormPath('nonsense'), true);
  assert.equal(isReplyFormPath(THREAD), false);
});
