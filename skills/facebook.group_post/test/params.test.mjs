import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BODY_MAX,
  InputError,
  IMAGE_MAX,
  buildPostResult,
  normalizeParams,
  parseGroupUrl,
} from '../src/params.mjs';

const GROUP = 'https://www.facebook.com/groups/123456';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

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
