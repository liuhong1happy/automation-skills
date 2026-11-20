import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BODY_MAX,
  InputError,
  IMAGE_MAX,
  buildPostResult,
  matchRateLimitNotice,
  normalizeParams,
  parseGroupUrl,
  selectNoticeText,
} from '../src/params.mjs';
import { id, version } from '../src/skill.mjs';

const GROUP = 'https://www.facebook.com/groups/123456';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('identity: id and version match the package', () => {
  assert.equal(id, 'facebook.group_post');
  assert.equal(version, '0.1.0');
});

test('parseGroupUrl: accepts the facebook.com host whitelist', () => {
  assert.deepEqual(parseGroupUrl('https://www.facebook.com/groups/123456/'), {
    kind: 'group',
    groupId: '123456',
    groupUrl: 'https://www.facebook.com/groups/123456',
  });
  assert.deepEqual(parseGroupUrl('https://facebook.com/groups/vanity-group?ref=x'), {
    kind: 'group',
    groupId: 'vanity-group',
    groupUrl: 'https://www.facebook.com/groups/vanity-group',
  });
  assert.deepEqual(parseGroupUrl('https://m.facebook.com/groups/vanity-group'), {
    kind: 'group',
    groupId: 'vanity-group',
    groupUrl: 'https://www.facebook.com/groups/vanity-group',
  });
  assert.deepEqual(parseGroupUrl('https://www.facebook.com/share/g/1AbCdEf'), {
    kind: 'share',
    groupId: '1AbCdEf',
    groupUrl: 'https://www.facebook.com/share/g/1AbCdEf',
  });
});

test('parseGroupUrl: rejects hosts outside the whitelist', () => {
  expectInputError(() => parseGroupUrl('https://evil.com/groups/1'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com.evil.com/groups/1'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://m.facebook.com@evil.com/groups/1'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('http://www.facebook.com/groups/1'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com:8443/groups/1'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://u:p@www.facebook.com/groups/1'), 'url_not_allowed');
});

test('parseGroupUrl: rejects non-group paths and missing input', () => {
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/1/members'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/feed'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl(undefined), 'invalid_params');
  expectInputError(() => parseGroupUrl(''), 'invalid_params');
});

test('normalizeParams: dryRun defaults to true and other defaults are applied', () => {
  const normalized = normalizeParams({ groupUrl: GROUP, body: 'hello world' });
  assert.equal(normalized.groupUrl, GROUP);
  assert.equal(normalized.dryRun, true);
  assert.deepEqual(normalized.imageUrls, []);
  assert.equal(normalized.vin, null);
  assert.equal(normalized.accountRef, 'facebook-main');
  assert.equal(normalized.timeoutMs, 180000);
  assert.equal(normalized.profileDir, null);
  assert.equal(normalized.artifactDir, null);
});

test('normalizeParams: only explicit dryRun=false disables preview mode', () => {
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'x', dryRun: false }).dryRun, false);
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'x', dryRun: true }).dryRun, true);
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', dryRun: 'false' }),
    'invalid_params',
  );
});

test('normalizeParams: body length is 1-20000 and non-blank', () => {
  assert.equal(BODY_MAX, 20000);
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'a'.repeat(BODY_MAX) }).body.length, BODY_MAX);
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'a'.repeat(BODY_MAX + 1) }),
    'invalid_params',
  );
  expectInputError(() => normalizeParams({ groupUrl: GROUP, body: '' }), 'invalid_params');
  expectInputError(() => normalizeParams({ groupUrl: GROUP, body: '   ' }), 'invalid_params');
  expectInputError(() => normalizeParams({ groupUrl: GROUP, body: null }), 'invalid_params');
});

test('normalizeParams: imageUrls require https, no credentials, at most 10', () => {
  assert.equal(IMAGE_MAX, 10);
  const ok = normalizeParams({
    groupUrl: GROUP,
    body: 'x',
    imageUrls: ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.png'],
  });
  assert.equal(ok.imageUrls.length, 2);
  assert.equal(ok.imageUrls[0], 'https://cdn.example.com/a.jpg');

  const eleven = Array.from({ length: 11 }, (_, index) => `https://cdn.example.com/${index}.jpg`);
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', imageUrls: eleven }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', imageUrls: 'not-an-array' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', imageUrls: ['http://cdn.example.com/a.jpg'] }),
    'url_not_allowed',
  );
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', imageUrls: ['https://u:p@cdn.example.com/a.jpg'] }),
    'url_not_allowed',
  );
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', imageUrls: ['not a url'] }),
    'url_not_allowed',
  );
});

test('normalizeParams: vin is optional, trimmed, uppercased and bounded', () => {
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'x', vin: ' lvg123 ' }).vin, 'LVG123');
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'x', vin: undefined }).vin, null);
  expectInputError(() => normalizeParams({ groupUrl: GROUP, body: 'x', vin: '' }), 'invalid_params');
  expectInputError(() => normalizeParams({ groupUrl: GROUP, body: 'x', vin: 123 }), 'invalid_params');
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', vin: 'A'.repeat(65) }),
    'invalid_params',
  );
});

test('normalizeParams: clamps timeoutMs and validates path params', () => {
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'x', timeoutMs: 1 }).timeoutMs, 30000);
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'x', timeoutMs: 9999999 }).timeoutMs, 600000);
  assert.equal(
    normalizeParams({ groupUrl: GROUP, body: 'x', accountRef: 'fb-alt' }).accountRef,
    'fb-alt',
  );
  assert.equal(
    normalizeParams({ groupUrl: GROUP, body: 'x', artifactDir: '/tmp/art' }).artifactDir,
    '/tmp/art',
  );
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', artifactDir: 'relative/art' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', profileDir: 'relative/profile' }),
    'invalid_params',
  );
});

test('buildPostResult: dryRun result has no postUrl key', () => {
  const result = buildPostResult({ groupUrl: GROUP, dryRun: true });
  assert.deepEqual(result, { site: 'facebook.com', groupUrl: GROUP, dryRun: true });
  assert.equal('postUrl' in result, false);
});

test('buildPostResult: real result includes postUrl only when confirmed', () => {
  const confirmed = buildPostResult({
    groupUrl: GROUP,
    dryRun: false,
    postUrl: 'https://www.facebook.com/groups/123456/posts/999',
  });
  assert.deepEqual(Object.keys(confirmed), ['site', 'groupUrl', 'dryRun', 'postUrl']);
  assert.equal(confirmed.dryRun, false);
  assert.equal(confirmed.postUrl, 'https://www.facebook.com/groups/123456/posts/999');

  const unconfirmed = buildPostResult({ groupUrl: GROUP, dryRun: false });
  assert.equal('postUrl' in unconfirmed, false);
  assert.equal(unconfirmed.dryRun, false);
});

test('normalizeParams: sourceUrl is recorded and must be http(s)', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'x', sourceUrl: source }).sourceUrl, source);
  assert.equal(normalizeParams({ groupUrl: GROUP, body: 'x' }).sourceUrl, null);
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', sourceUrl: 'javascript:alert(1)' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', sourceUrl: 'not a url' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ groupUrl: GROUP, body: 'x', sourceUrl: 42 }),
    'invalid_params',
  );
});

test('buildPostResult: sourceUrl is echoed but never treated as postUrl', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.deepEqual(buildPostResult({ groupUrl: GROUP, dryRun: true, sourceUrl: source }), {
    site: 'facebook.com',
    groupUrl: GROUP,
    dryRun: true,
    sourceUrl: source,
  });
  const published = buildPostResult({
    groupUrl: GROUP,
    dryRun: false,
    postUrl: 'https://www.facebook.com/groups/123456/posts/999',
    sourceUrl: source,
  });
  assert.equal(published.postUrl, 'https://www.facebook.com/groups/123456/posts/999');
  assert.equal(published.sourceUrl, source);
  assert.equal('sourceUrl' in buildPostResult({ groupUrl: GROUP, dryRun: true }), false);
});

test('matchRateLimitNotice: detects group restrictions and ignores normal copy', () => {
  assert.ok(matchRateLimitNotice("You're temporarily restricted from posting in this group."));
  assert.ok(matchRateLimitNotice('You are posting too fast. Please slow down.'));
  assert.ok(matchRateLimitNotice('We limit how often you can post in this group.'));
  assert.ok(matchRateLimitNotice("You can't post in this group right now."));
  assert.ok(matchRateLimitNotice('This group is temporarily unavailable.'));
  assert.ok(matchRateLimitNotice('你暂时被限制发帖'));
  assert.equal(matchRateLimitNotice('Please try again later'), null);
  assert.equal(matchRateLimitNotice('Write something...'), null);
  assert.equal(matchRateLimitNotice('Post'), null);
  assert.equal(matchRateLimitNotice(''), null);
  assert.equal(matchRateLimitNotice(undefined), null);
});

test('selectNoticeText: normal UGC body is ignored, real error alert is used', () => {
  const ugc = selectNoticeText({
    alertText: '',
    bodyText: 'Seller: "This group is temporarily unavailable, please try again later."',
    hasFormFields: true,
  });
  assert.equal(ugc, '');
  assert.equal(matchRateLimitNotice(ugc), null);

  const alerted = selectNoticeText({
    alertText: "You're temporarily restricted from posting in this group.",
    bodyText: '',
    hasFormFields: true,
  });
  assert.equal(alerted, "You're temporarily restricted from posting in this group.");
  assert.ok(matchRateLimitNotice(alerted));

  // 整页没有 feed/编辑器时，才允许把 body 当提示页。
  assert.ok(matchRateLimitNotice(selectNoticeText({
    alertText: '',
    bodyText: "You're temporarily restricted from posting in this group.",
    hasFormFields: false,
  })));
});
