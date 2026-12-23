import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAPTION_MAX,
  InputError,
  buildPublishResult,
  captionLength,
  captionLimit,
  classifyOutcome,
  cleanPostUrl,
  isLoginPath,
  isPostUrl,
  matchesLoginText,
  matchesSuccessText,
  normalizeParams,
  normalizePlatform,
  opsArtifactsDir,
  shouldDeletePublishedVideo,
  normalizeVisibility,
  platformIds,
  platformMeta,
  resolveEffectiveAccountRef,
  shouldPublish,
} from '../src/params.mjs';
import { PLATFORMS } from '../src/platforms/index.mjs';

const VIDEO = '/tmp/export/reel.mp4';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('normalizePlatform: accepts exactly the three supported platforms', () => {
  assert.deepEqual(platformIds(), ['facebook_reels', 'tiktok', 'instagram_reels', 'youtube']);
  assert.equal(normalizePlatform('facebook_reels'), 'facebook_reels');
  assert.equal(normalizePlatform(' tiktok '), 'tiktok');
  assert.equal(normalizePlatform('instagram_reels'), 'instagram_reels');
  assert.equal(normalizePlatform('youtube'), 'youtube');
  expectInputError(() => normalizePlatform('twitter'), 'invalid_params');
  expectInputError(() => normalizePlatform(''), 'invalid_params');
  expectInputError(() => normalizePlatform(undefined), 'invalid_params');
});

test('platform configs: caption limits, upload hosts and per-platform hooks', () => {
  assert.equal(CAPTION_MAX, 2200);
  const LIMITS = { youtube: 5000 };
  for (const platform of platformIds()) {
    const limit = LIMITS[platform] ?? 2200;
    const meta = platformMeta(platform);
    assert.equal(meta.captionMax, limit, `${platform} caption limit`);
    assert.equal(captionLimit(platform), limit);
    assert.ok(meta.uploadUrl.startsWith('https://'), `${platform} upload url`);
    const config = PLATFORMS[platform];
    assert.ok(Array.isArray(config.selectors.fileInput) && config.selectors.fileInput.length > 0);
    assert.ok(Array.isArray(config.selectors.caption) && config.selectors.caption.length > 0);
    assert.ok(Array.isArray(config.selectors.publish) && config.selectors.publish.length > 0);
    assert.equal(typeof config.prepare, 'function');
    assert.equal(typeof config.confirmPublish, 'function');
    assert.ok(config.timings.confirmMs >= 30000, `${platform} confirm window`);
  }
  assert.ok(PLATFORMS.facebook_reels.uploadUrl.includes('facebook.com/reels/create'));
  assert.ok(PLATFORMS.tiktok.uploadUrl.includes('tiktok.com'));
  assert.ok(PLATFORMS.instagram_reels.uploadUrl.includes('instagram.com'));
  assert.ok(PLATFORMS.youtube.uploadUrl.includes('studio.youtube.com'));
  assert.equal(typeof PLATFORMS.youtube.captionFor, 'function');
  assert.equal(typeof PLATFORMS.youtube.afterCaption, 'function');
  // YouTube 标题取第一行并截到 100 字符；完整文案进描述。
  assert.equal(PLATFORMS.youtube.captionFor('2021 Tank 300\nUSD 12,800 FOB'), '2021 Tank 300');
  assert.equal(PLATFORMS.youtube.captionFor('x'.repeat(200)).length, 100);
});

test('normalizeParams: safe defaults (dryRun=true, per-platform accountRef, empty caption)', () => {
  const normalized = normalizeParams({ platform: 'facebook_reels', videoPath: VIDEO });
  assert.equal(normalized.platform, 'facebook_reels');
  assert.equal(normalized.videoPath, VIDEO);
  assert.equal(normalized.caption, '');
  assert.equal(normalized.coverPath, null);
  assert.equal(normalized.accountRef, 'facebook-main');
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.sourceUrl, null);
  assert.equal(normalized.timeoutMs, 300000);
  assert.equal(normalized.profileDir, null);
  assert.equal(normalized.artifactDir, null);

  assert.equal(
    normalizeParams({ platform: 'tiktok', videoPath: VIDEO }).accountRef,
    'facebook-main',
  );
  assert.equal(
    normalizeParams({ platform: 'instagram_reels', videoPath: VIDEO }).accountRef,
    'facebook-main',
  );
  const youtube = normalizeParams({ platform: 'youtube', videoPath: VIDEO });
  assert.equal(youtube.accountRef, 'facebook-main');
  assert.equal(youtube.visibility, 'public');
});

test('resolveEffectiveAccountRef: the runner-injected profile wins', () => {
  // 运营终端三个平台共用 facebook-main；注入的 profileDir 必须生效。
  for (const accountRef of ['facebook_reels', 'tiktok', 'instagram_reels', 'youtube']) {
    assert.equal(
      resolveEffectiveAccountRef({
        accountRef,
        profileDir: '/home/u/.ops/profiles/facebook-main',
        explicitAccountRef: false,
      }),
      'facebook-main',
      accountRef,
    );
  }
  // 显式 accountRef 优先于注入目录。
  assert.equal(
    resolveEffectiveAccountRef({
      accountRef: 'tiktok-main',
      profileDir: '/home/u/.ops/profiles/facebook-main',
      explicitAccountRef: true,
    }),
    'tiktok-main',
  );
  // 自定义 profile 名同样保留注入值。
  assert.equal(
    resolveEffectiveAccountRef({
      accountRef: 'facebook-main',
      profileDir: '/home/u/.ops/profiles/brand-tiktok',
      explicitAccountRef: false,
    }),
    'brand-tiktok',
  );
  assert.equal(
    resolveEffectiveAccountRef({ accountRef: 'tiktok-main', profileDir: null }),
    'tiktok-main',
  );
});

test('normalizeAccountRef: shared facebook-main is allowed for every platform', () => {
  for (const platform of ['facebook_reels', 'tiktok', 'instagram_reels', 'youtube']) {
    assert.equal(
      normalizeParams({ platform, videoPath: VIDEO, accountRef: 'facebook-main' }).accountRef,
      'facebook-main',
      platform,
    );
  }
  // 自定义 profile 名仍然允许（例如单独登录的品牌号）。
  assert.equal(
    normalizeParams({ platform: 'tiktok', videoPath: VIDEO, accountRef: 'brand-tiktok' }).accountRef,
    'brand-tiktok',
  );
});

test('normalizeParams: videoPath must be absolute and a supported video extension', () => {
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: 'relative/reel.mp4' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: '/tmp/reel.avi' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: '/tmp/\u0000reel.mp4' }),
    'invalid_params',
  );
  expectInputError(() => normalizeParams({ platform: 'tiktok' }), 'invalid_params');
  assert.equal(
    normalizeParams({ platform: 'instagram_reels', videoPath: '/tmp/reel.MOV' }).videoPath,
    '/tmp/reel.MOV',
  );
});

test('normalizeCaption: per-platform code points, emoji counted once', () => {
  for (const platform of platformIds()) {
    const limit = platform === 'youtube' ? 5000 : 2200;
    const atLimit = 'a'.repeat(limit);
    assert.equal(normalizeParams({ platform, videoPath: VIDEO, caption: atLimit }).caption.length, limit);
    expectInputError(
      () => normalizeParams({ platform, videoPath: VIDEO, caption: 'a'.repeat(limit + 1) }),
      'invalid_params',
    );

    const emoji = '🚗'.repeat(limit);
    assert.equal(captionLength(emoji), limit);
    assert.equal(
      normalizeParams({ platform, videoPath: VIDEO, caption: emoji }).caption,
      emoji,
    );
    expectInputError(
      () => normalizeParams({ platform, videoPath: VIDEO, caption: '🚗'.repeat(limit + 1) }),
      'invalid_params',
    );
  }
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: VIDEO, caption: 123 }),
    'invalid_params',
  );
});

test('normalizeParams: coverPath, accountRef, dryRun, sourceUrl and timeout validation', () => {
  const ok = normalizeParams({
    platform: 'instagram_reels',
    videoPath: VIDEO,
    coverPath: '/tmp/cover.jpg',
    accountRef: 'instagram-main',
    dryRun: false,
    sourceUrl: 'https://www.china-usedcar.com/en/vehicle/LVG123',
    timeoutMs: 1,
    artifactDir: '/tmp/art',
  });
  assert.equal(ok.coverPath, '/tmp/cover.jpg');
  assert.equal(ok.accountRef, 'instagram-main');
  assert.equal(ok.dryRun, false);
  assert.equal(ok.sourceUrl, 'https://www.china-usedcar.com/en/vehicle/LVG123');
  assert.equal(ok.timeoutMs, 60000);
  assert.equal(ok.artifactDir, '/tmp/art');

  assert.equal(
    normalizeParams({ platform: 'tiktok', videoPath: VIDEO, timeoutMs: 9999999 }).timeoutMs,
    900000,
  );
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: VIDEO, dryRun: 'false' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: VIDEO, coverPath: '/tmp/cover.gif' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: VIDEO, accountRef: '../escape' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: VIDEO, sourceUrl: 'http://x.test/a' }),
    'url_not_allowed',
  );
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: VIDEO, sourceUrl: 'https://u:p@x.test/a' }),
    'url_not_allowed',
  );
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: VIDEO, artifactDir: 'relative/art' }),
    'invalid_params',
  );
});

test('shouldPublish: dryRun defaults to preview and only explicit false publishes', () => {
  assert.equal(shouldPublish(undefined), false);
  assert.equal(shouldPublish(true), false);
  assert.equal(shouldPublish(false), true);
  assert.equal(normalizeParams({ platform: 'tiktok', videoPath: VIDEO }).dryRun, true);
  assert.equal(
    normalizeParams({ platform: 'tiktok', videoPath: VIDEO, dryRun: false }).dryRun,
    false,
  );
});

test('classifyOutcome: never falls back to post_failed after a click', () => {
  assert.equal(classifyOutcome({ dryRun: true, clicked: false }), 'dry_run');
  assert.equal(classifyOutcome({ dryRun: false, clicked: false }), 'not_clicked');
  assert.equal(
    classifyOutcome({ dryRun: false, clicked: true, postUrl: 'https://www.facebook.com/reel/1' }),
    'published',
  );
  assert.equal(
    classifyOutcome({ dryRun: false, clicked: true, successSignal: 'toast' }),
    'published',
  );
  assert.equal(classifyOutcome({ dryRun: false, clicked: true }), 'post_unknown');
});

test('buildPublishResult: dry run carries a preview and no postUrl', () => {
  const result = buildPublishResult({
    platform: 'tiktok',
    dryRun: true,
    status: 'dry_run',
    videoPath: VIDEO,
    captionLength: 12,
    previewPath: '/tmp/art/preview-tiktok.png',
  });
  assert.deepEqual(result, {
    platform: 'tiktok',
    dryRun: true,
    status: 'dry_run',
    videoPath: VIDEO,
    captionLength: 12,
    previewPath: '/tmp/art/preview-tiktok.png',
  });
  assert.equal('postUrl' in result, false);
});

test('buildPublishResult: published carries postUrl and verification method', () => {
  const result = buildPublishResult({
    platform: 'facebook_reels',
    dryRun: false,
    status: 'published',
    videoPath: VIDEO,
    captionLength: 8,
    postUrl: 'https://www.facebook.com/reel/123',
    verifiedBy: 'url',
    coverPath: '/tmp/cover.jpg',
  });
  assert.deepEqual(Object.keys(result), [
    'platform', 'dryRun', 'status', 'videoPath', 'captionLength',
    'postUrl', 'verifiedBy', 'coverPath',
  ]);
  assert.equal(result.dryRun, false);
  assert.equal(result.postUrl, 'https://www.facebook.com/reel/123');
  assert.equal(result.verifiedBy, 'url');
  expectInputError(
    () => buildPublishResult({ platform: 'tiktok', status: 'nope', videoPath: VIDEO }),
    'invalid_params',
  );
  expectInputError(
    () => buildPublishResult({ platform: 'twitter', status: 'dry_run', videoPath: VIDEO }),
    'invalid_params',
  );
});

test('isPostUrl: platform-specific hosts and paths only', () => {
  assert.equal(isPostUrl('facebook_reels', 'https://www.facebook.com/reel/123/'), true);
  assert.equal(isPostUrl('facebook_reels', 'https://www.facebook.com/videos/123'), true);
  assert.equal(isPostUrl('facebook_reels', 'https://www.facebook.com/mypage/reels/123'), true);
  assert.equal(isPostUrl('facebook_reels', 'https://www.facebook.com/mypage/videos/123'), true);
  assert.equal(isPostUrl('facebook_reels', 'https://www.facebook.com/watch/?v=123'), true);
  assert.equal(isPostUrl('facebook_reels', 'https://web.facebook.com/reel/123'), true);
  assert.equal(isPostUrl('facebook_reels', 'https://www.facebook.com/reels/create/'), false);
  assert.equal(isPostUrl('facebook_reels', 'https://facebook.com.evil.com/reel/1'), false);
  assert.equal(isPostUrl('facebook_reels', 'http://www.facebook.com/reel/1'), false);
  assert.equal(isPostUrl('facebook_reels', 'https://u:p@www.facebook.com/reel/1'), false);

  assert.equal(isPostUrl('tiktok', 'https://www.tiktok.com/@seller/video/7300000000'), true);
  assert.equal(isPostUrl('tiktok', 'https://www.tiktok.com/tiktokstudio/upload'), false);
  // 工作室内容列表页不是发布成功证据。
  assert.equal(isPostUrl('tiktok', 'https://www.tiktok.com/tiktokstudio/content'), false);
  assert.equal(isPostUrl('tiktok', 'https://www.tiktok.com.evil.com/@a/video/1'), false);

  assert.equal(isPostUrl('instagram_reels', 'https://www.instagram.com/reel/AbC123/'), true);
  assert.equal(isPostUrl('instagram_reels', 'https://www.instagram.com/p/AbC123'), true);
  assert.equal(isPostUrl('instagram_reels', 'https://www.instagram.com/accounts/login/'), false);
  assert.equal(isPostUrl('instagram_reels', 'https://instagram.com.evil.com/reel/1'), false);

  assert.equal(isPostUrl('youtube', 'https://www.youtube.com/watch?v=abc123'), true);
  assert.equal(isPostUrl('youtube', 'https://www.youtube.com/watch'), false);
  assert.equal(isPostUrl('youtube', 'https://youtu.be/abc123'), true);
  assert.equal(isPostUrl('youtube', 'https://www.youtube.com/shorts/abc123'), true);
  assert.equal(isPostUrl('youtube', 'https://studio.youtube.com/video/abc123/edit'), false);
  assert.equal(isPostUrl('youtube', 'https://youtube.com.evil.com/watch?v=abc'), false);

  assert.equal(isPostUrl('tiktok', 'not a url'), false);
  assert.equal(isPostUrl('unknown', 'https://www.tiktok.com/@a/video/1'), false);
});

test('normalizeVisibility: YouTube only, defaults to public', () => {
  assert.equal(normalizeParams({ platform: 'youtube', videoPath: VIDEO }).visibility, 'public');
  assert.equal(
    normalizeParams({ platform: 'youtube', videoPath: VIDEO, visibility: 'UNLISTED' }).visibility,
    'unlisted',
  );
  expectInputError(
    () => normalizeParams({ platform: 'youtube', videoPath: VIDEO, visibility: 'friends' }),
    'invalid_params',
  );
  // 其它平台不支持可见性，传了就是参数错误，避免误以为改了隐私。
  expectInputError(
    () => normalizeParams({ platform: 'tiktok', videoPath: VIDEO, visibility: 'public' }),
    'invalid_params',
  );
});

test('cleanPostUrl: strips query, hash and trailing slash', () => {
  assert.equal(
    cleanPostUrl('https://www.facebook.com/reel/123/?ref=share#x'),
    'https://www.facebook.com/reel/123',
  );
  assert.equal(
    cleanPostUrl('https://www.facebook.com/watch/?v=123&ref=share'),
    'https://www.facebook.com/watch?v=123',
  );
  assert.equal(cleanPostUrl('http://x.test/a'), null);
  assert.equal(cleanPostUrl('nonsense'), null);
});

test('login detection: path and body helpers', () => {
  assert.equal(isLoginPath('facebook_reels', '/login'), true);
  assert.equal(isLoginPath('facebook_reels', '/checkpoint/abc'), true);
  assert.equal(isLoginPath('facebook_reels', '/reels/create/'), false);
  assert.equal(isLoginPath('instagram_reels', '/accounts/login/'), true);
  assert.equal(isLoginPath('tiktok', '/login'), true);
  assert.equal(isLoginPath('tiktok', '/tiktokstudio/upload'), false);

  assert.equal(matchesLoginText('facebook_reels', 'log in to facebook'), true);
  assert.equal(matchesLoginText('facebook_reels', 'create a reel'), false);
  assert.equal(matchesSuccessText('tiktok', 'Your video is being uploaded'), true);
  assert.equal(matchesSuccessText('tiktok', 'something else'), false);
  assert.equal(matchesSuccessText('instagram_reels', 'Reel shared'), true);
});

test('buildPublishResult: visibility is carried when provided', () => {
  const result = buildPublishResult({
    platform: 'tiktok',
    status: 'published',
    videoPath: VIDEO,
    postUrl: 'https://www.tiktok.com/@liuhong1happy/video/123',
    visibility: 'public',
  });
  assert.equal(result.visibility, 'public');
  const without = buildPublishResult({ platform: 'tiktok', status: 'published', videoPath: VIDEO });
  assert.equal(without.visibility, undefined);
});


test('shouldDeletePublishedVideo only allows paths inside artifact directories', () => {
  const env = { OPS_HOME: '/tmp/ops-home' };
  const home = '/tmp/home';
  assert.equal(opsArtifactsDir({ env, home }), '/tmp/ops-home/artifacts');
  assert.equal(shouldDeletePublishedVideo('/data/artifacts/run1/video.mp4', { artifactDir: '/data/artifacts/run1', env, home }), true);
  assert.equal(shouldDeletePublishedVideo('/tmp/ops-home/artifacts/t1/video.mp4', { env, home }), true);
  assert.equal(shouldDeletePublishedVideo('/tmp/ops-home/artifacts-evil/video.mp4', { env, home }), false);
  assert.equal(shouldDeletePublishedVideo('/Users/me/Desktop/video.mp4', { artifactDir: '/data/artifacts/run1', env, home }), false);
  assert.equal(shouldDeletePublishedVideo('relative/video.mp4', { artifactDir: '/data/artifacts/run1', env, home }), false);
});

test('normalizeParams: deleteVideoAfterPublish defaults true and can be disabled', () => {
  const base = { platform: 'tiktok', videoPath: VIDEO };
  assert.equal(normalizeParams(base).deleteVideoAfterPublish, true);
  assert.equal(normalizeParams({ ...base, deleteVideoAfterPublish: false }).deleteVideoAfterPublish, false);
  assert.throws(() => normalizeParams({ ...base, deleteVideoAfterPublish: 'yes' }), /deleteVideoAfterPublish/);
});

test('buildPublishResult carries videoDeleted only when provided', () => {
  const a = buildPublishResult({ platform: 'tiktok', status: 'published', videoPath: VIDEO, videoDeleted: true });
  assert.equal(a.videoDeleted, true);
  const b = buildPublishResult({ platform: 'tiktok', status: 'dry_run', videoPath: VIDEO });
  assert.equal('videoDeleted' in b, false);
});
