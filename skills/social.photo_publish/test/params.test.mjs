import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAPTION_MAX,
  InputError,
  buildPublishResult,
  captionLength,
  classifyOutcome,
  cleanPostUrl,
  isLoginPath,
  isPostUrl,
  matchesSuccessText,
  normalizeParams,
  normalizePlatform,
  shouldPublish,
} from '../src/params.mjs';

const IMG = '/tmp/export/vehicle-1.jpg';
const IMG2 = '/tmp/export/vehicle-2.png';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('normalizePlatform: only instagram_feed', () => {
  assert.equal(normalizePlatform('instagram_feed'), 'instagram_feed');
  expectInputError(() => normalizePlatform('instagram'), 'invalid_params');
  expectInputError(() => normalizePlatform(''), 'invalid_params');
});

test('normalizeParams: safe defaults (dryRun=true, instagram-main profile)', () => {
  const normalized = normalizeParams({ platform: 'instagram_feed', images: [IMG] });
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.accountRef, 'instagram-main');
  assert.equal(normalized.caption, '');
  assert.equal(normalized.sourceUrl, null);
  assert.equal(normalized.timeoutMs, 300000);
  assert.deepEqual(normalized.images, [IMG]);
  assert.equal(
    normalizeParams({ platform: 'instagram_feed', images: [IMG], dryRun: false }).dryRun,
    false,
  );
});

test('normalizeImages: 1–10 files, duplicate paths collapse, extensions enforced', () => {
  assert.equal(normalizeParams({ platform: 'instagram_feed', images: [IMG, IMG2] }).images.length, 2);
  assert.equal(normalizeParams({ platform: 'instagram_feed', images: [IMG, IMG] }).images.length, 1);
  assert.deepEqual(
    normalizeParams({ platform: 'instagram_feed', images: `${IMG},${IMG2}` }).images,
    [IMG, IMG2],
  );
  expectInputError(() => normalizeParams({ platform: 'instagram_feed', images: [] }), 'invalid_params');
  expectInputError(() => normalizeParams({ platform: 'instagram_feed' }), 'invalid_params');
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: Array.from({ length: 11 }, (_, i) => `/tmp/${i}.jpg`) }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: ['relative/a.jpg'] }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: ['/tmp/a.gif'] }),
    'invalid_params',
  );
  // 平台任务里的车辆图片是 https CDN 地址，必须接受。
  assert.deepEqual(
    normalizeParams({
      platform: 'instagram_feed',
      images: ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'],
    }).images,
    ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'],
  );
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: ['http://cdn.example.com/a.jpg'] }),
    'invalid_params',
  );
});

test('normalizeCaption: 2200 code points, emoji counted once', () => {
  const atLimit = 'a'.repeat(CAPTION_MAX);
  assert.equal(normalizeParams({ platform: 'instagram_feed', images: [IMG], caption: atLimit }).caption.length, CAPTION_MAX);
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: [IMG], caption: 'a'.repeat(CAPTION_MAX + 1) }),
    'invalid_params',
  );
  assert.equal(captionLength('🚗'.repeat(2200)), 2200);
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: [IMG], caption: 42 }),
    'invalid_params',
  );
});

test('accountRef, sourceUrl and timeout validation', () => {
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: [IMG], accountRef: '../escape' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: [IMG], sourceUrl: 'http://x.test/a' }),
    'url_not_allowed',
  );
  expectInputError(
    () => normalizeParams({ platform: 'instagram_feed', images: [IMG], sourceUrl: 'https://u:p@x.test/a' }),
    'url_not_allowed',
  );
  assert.equal(
    normalizeParams({ platform: 'instagram_feed', images: [IMG], timeoutMs: 1 }).timeoutMs,
    60000,
  );
});

test('shouldPublish: only explicit false publishes', () => {
  assert.equal(shouldPublish(undefined), false);
  assert.equal(shouldPublish(true), false);
  assert.equal(shouldPublish(false), true);
});

test('classifyOutcome: never falls back to post_failed after a click', () => {
  assert.equal(classifyOutcome({ dryRun: true, clicked: false }), 'dry_run');
  assert.equal(
    classifyOutcome({ clicked: true, postUrl: 'https://www.instagram.com/p/AbC/' }),
    'published',
  );
  assert.equal(classifyOutcome({ clicked: true }), 'post_unknown');
});

test('buildPublishResult: fixed shape for dry run and published', () => {
  const dry = buildPublishResult({
    platform: 'instagram_feed',
    dryRun: true,
    status: 'dry_run',
    imageCount: 3,
    captionLength: 12,
    previewPath: '/tmp/art/preview.png',
  });
  assert.deepEqual(Object.keys(dry), [
    'platform', 'dryRun', 'status', 'imageCount', 'captionLength', 'previewPath',
  ]);
  const published = buildPublishResult({
    platform: 'instagram_feed',
    dryRun: false,
    status: 'published',
    imageCount: 3,
    captionLength: 12,
    postUrl: 'https://www.instagram.com/p/AbC123',
    verifiedBy: 'profile',
  });
  assert.equal(published.postUrl, 'https://www.instagram.com/p/AbC123');
  expectInputError(
    () => buildPublishResult({ platform: 'instagram_feed', status: 'nope' }),
    'invalid_params',
  );
});

test('isPostUrl: Instagram post/reel pages only', () => {
  assert.equal(isPostUrl('https://www.instagram.com/p/AbC123/'), true);
  assert.equal(isPostUrl('https://www.instagram.com/reel/AbC123/'), true);
  assert.equal(isPostUrl('https://www.instagram.com/accounts/login/'), false);
  assert.equal(isPostUrl('https://instagram.com.evil.com/p/AbC123'), false);
  assert.equal(isPostUrl('http://www.instagram.com/p/AbC123'), false);
  assert.equal(cleanPostUrl('https://www.instagram.com/p/AbC123/?igsh=x'), 'https://www.instagram.com/p/AbC123');
});

test('login detection and success text', () => {
  assert.equal(isLoginPath('/accounts/login/'), true);
  assert.equal(isLoginPath('/p/AbC123/'), false);
  assert.equal(matchesSuccessText('Your post has been shared.'), true);
  assert.equal(matchesSuccessText('publish later'), false);
});
