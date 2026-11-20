import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  buildRenderPlan,
  buildRenderResult,
  buildTimeline,
  buildZoompanExpr,
  drawtextFilter,
  escapeFilterValue,
  isDecodableImageFile,
  isPathInside,
  motionFor,
  nextEven,
  normalizeImageList,
  normalizeParams,
  quoteFilterValue,
  resolveAspect,
  wrapText,
} from '../src/params.mjs';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('resolveAspect: maps the three presets and defaults to 9:16', () => {
  assert.deepEqual(resolveAspect('9:16'), { aspect: '9:16', width: 1080, height: 1920 });
  assert.deepEqual(resolveAspect('1:1'), { aspect: '1:1', width: 1080, height: 1080 });
  assert.deepEqual(resolveAspect('16:9'), { aspect: '16:9', width: 1920, height: 1080 });
  assert.deepEqual(resolveAspect(undefined), { aspect: '9:16', width: 1080, height: 1920 });
  expectInputError(() => resolveAspect('4:5'), 'invalid_params');
  expectInputError(() => resolveAspect('1080x1920'), 'invalid_params');
});

test('nextEven: libx264 requires even dimensions', () => {
  assert.equal(nextEven(1080), 1080);
  assert.equal(nextEven(1081), 1082);
  assert.equal(nextEven(0), 2);
  assert.equal(nextEven('1919'), 1920);
});

test('normalizeImageList: keeps order and accepts https URLs plus absolute paths', () => {
  const list = normalizeImageList([
    '/tmp/car-01.jpg',
    'https://cdn.example.com/car-02.png?x=1',
    '/tmp/car-03.webp',
  ]);
  assert.deepEqual(list, [
    { kind: 'path', value: '/tmp/car-01.jpg', index: 0 },
    { kind: 'url', value: 'https://cdn.example.com/car-02.png?x=1', index: 1 },
    { kind: 'path', value: '/tmp/car-03.webp', index: 2 },
  ]);
});

test('normalizeImageList: rejects relative paths, non-https URLs and bad extensions', () => {
  expectInputError(() => normalizeImageList([]), 'invalid_params');
  expectInputError(() => normalizeImageList('not-an-array'), 'invalid_params');
  expectInputError(() => normalizeImageList(['relative/car.jpg']), 'invalid_params');
  expectInputError(() => normalizeImageList(['http://cdn.example.com/a.jpg']), 'url_not_allowed');
  expectInputError(() => normalizeImageList(['ftp://cdn.example.com/a.jpg']), 'url_not_allowed');
  expectInputError(() => normalizeImageList(['//cdn.example.com/a.jpg']), 'url_not_allowed');
  expectInputError(
    () => normalizeImageList(['https://u:p@cdn.example.com/a.jpg']),
    'url_not_allowed',
  );
  expectInputError(() => normalizeImageList(['/tmp/car.pdf']), 'invalid_params');
  expectInputError(() => normalizeImageList(['/tmp/\u0000car.jpg']), 'invalid_params');
});

test('normalizeImageList: caps the list at 20 items', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => `/tmp/${i}.jpg`);
  assert.equal(normalizeImageList(twenty).length, 20);
  expectInputError(
    () => normalizeImageList([...twenty, '/tmp/20.jpg']),
    'invalid_params',
  );
});

test('buildTimeline: two images crossfade into a shorter total', () => {
  const timeline = buildTimeline({ imageCount: 2, durationPerImageSec: 2.5 });
  assert.equal(timeline.crossfadeSec, 0.5);
  assert.equal(timeline.totalSec, 4.5);
  assert.equal(timeline.totalMs, 4500);
  assert.deepEqual(
    timeline.segments.map((s) => ({ kind: s.kind, index: s.index, duration: s.duration, offset: s.offset })),
    [
      { kind: 'image', index: 0, duration: 2.5, offset: 0 },
      { kind: 'image', index: 1, duration: 2.5, offset: 2 },
    ],
  );
});

test('buildTimeline: intro/outro cards add two seconds each and crossfade again', () => {
  const timeline = buildTimeline({
    imageCount: 2,
    durationPerImageSec: 2.5,
    hasIntro: true,
    hasOutro: true,
  });
  assert.equal(timeline.segments.length, 4);
  assert.equal(timeline.segments[0].kind, 'intro');
  assert.equal(timeline.segments[3].kind, 'outro');
  assert.equal(timeline.totalSec, 7.5);
});

test('buildTimeline: crossfade is clamped to half of the shortest segment', () => {
  const timeline = buildTimeline({ imageCount: 2, durationPerImageSec: 1, crossfadeSec: 5 });
  assert.equal(timeline.crossfadeSec, 0.5);
  assert.equal(timeline.totalSec, 1.5);
});

test('buildTimeline: rejects out-of-range inputs', () => {
  expectInputError(() => buildTimeline({ imageCount: 0 }), 'invalid_params');
  expectInputError(() => buildTimeline({ imageCount: 21 }), 'invalid_params');
  expectInputError(() => buildTimeline({ imageCount: 1, durationPerImageSec: 0.5 }), 'invalid_params');
  expectInputError(() => buildTimeline({ imageCount: 1, durationPerImageSec: 6 }), 'invalid_params');
});

test('buildZoompanExpr: each motion produces a distinct expression', () => {
  assert.equal(motionFor(0), 'in');
  assert.equal(motionFor(4), 'in');
  assert.match(buildZoompanExpr('in', 60).z, /^1\+/);
  assert.match(buildZoompanExpr('out', 60).z, /^-?1\.12-/);
  assert.match(buildZoompanExpr('left', 60).x, /\(iw-iw\/zoom\)/);
  assert.match(buildZoompanExpr('right', 60).x, /1-on\/60/);
});

test('wrapText: wraps Latin on words and CJK per character', () => {
  assert.equal(wrapText('2021 Tank 300 2.0T 4WD', 12), '2021 Tank\n300 2.0T 4WD');
  assert.equal(wrapText('长城坦克300四驱', 4), '长城坦克\n300四\n驱');
  assert.equal(wrapText('', 10), '');
});

test('wrapText: caps at three lines and adds an ellipsis', () => {
  const wrapped = wrapText('one two three four five six seven eight', 5, 3);
  assert.equal(wrapped.split('\n').length, 3);
  assert.ok(wrapped.endsWith('…'));
});

test('escapeFilterValue: escapes characters that break the filtergraph', () => {
  assert.equal(
    escapeFilterValue("/tmp/a:b,c[d]'e\\f"),
    "/tmp/a\\:b\\,c\\[d\\]\\'e\\\\f",
  );
  assert.equal(quoteFilterValue('a:b'), "'a\\:b'");
});

test('drawtextFilter: text goes through textfile, never inline, and % is literal', () => {
  const filter = drawtextFilter({
    textFile: 'intro_title.txt',
    fontSize: 72,
    box: true,
  });
  assert.ok(filter.startsWith('drawtext='));
  assert.ok(filter.includes("textfile='intro_title.txt'"));
  assert.ok(filter.includes("fontfile='font.ttf'"));
  assert.ok(filter.includes('expansion=none'));
  assert.ok(filter.includes('box=1'));
  assert.equal(filter.includes('2021 Tank'), false);
});

test('isPathInside: prefix-safe containment check', () => {
  assert.equal(isPathInside('/tmp/art/sub', '/tmp/art'), true);
  assert.equal(isPathInside('/tmp/art', '/tmp/art'), true);
  assert.equal(isPathInside('/tmp/art/sub/deep', '/tmp/art'), true);
  assert.equal(isPathInside('/tmp/art', '/tmp/art/sub'), false);
  assert.equal(isPathInside('/tmp/artifact', '/tmp/art'), false);
  assert.equal(isPathInside('/tmp/other', '/tmp/art'), false);
});

test('isDecodableImageFile: only formats ffmpeg can decode are accepted', () => {
  for (const name of ['a.jpg', 'b.JPEG', 'c.png', 'd.webp', 'e.bmp', 'f.gif', 'g.tif', 'h.tiff']) {
    assert.equal(isDecodableImageFile(name), true, name);
  }
  for (const name of ['a.svg', 'b.avif', 'c.ico', 'd.bin', 'e']) {
    assert.equal(isDecodableImageFile(name), false, name);
  }
});

test('buildRenderPlan: builds argv arrays and textfiles without inlining user text', () => {
  const timeline = buildTimeline({ imageCount: 2, durationPerImageSec: 3.25 });
  const plan = buildRenderPlan({
    ffmpeg: '/opt/ffmpeg',
    width: 1080,
    height: 1920,
    fps: 30,
    segments: timeline.segments,
    imagePaths: ['/tmp/a.jpg', '/tmp/b.jpg'],
    title: 'SECRET TITLE',
    price: 'USD 9,999',
    crossfadeSec: timeline.crossfadeSec,
    totalSec: timeline.totalSec,
    outputPath: '/tmp/out/video.mp4',
  });

  assert.equal(plan.args[0], '/opt/ffmpeg');
  assert.equal(plan.args.includes('/tmp/a.jpg'), true);
  assert.equal(plan.args.includes('/tmp/b.jpg'), true);
  assert.equal(plan.args.includes('/tmp/out/video.mp4'), true);
  assert.equal(plan.args.some((arg) => arg.includes('SECRET TITLE')), false);
  assert.equal(plan.args.some((arg) => arg.includes('USD 9,999')), false);

  const filter = plan.args[plan.args.indexOf('-filter_complex') + 1];
  assert.ok(filter.includes('zoompan='));
  assert.ok(filter.includes('xfade=transition=fade:duration=0.500:offset=2.750'));
  assert.ok(filter.includes('fade=t=in:st=0:d=0.35'));

  assert.ok(plan.textFiles.some((file) => file.text.includes('SECRET TITLE')));
  assert.ok(plan.textFiles.some((file) => file.text === 'USD 9,999'));
  assert.equal(plan.textFiles.every((file) => !file.name.includes('/')), true);
  assert.equal(plan.args.includes('-an'), true);
  assert.deepEqual(plan.args.slice(-7), [
    '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-movflags', '+faststart', '/tmp/out/video.mp4',
  ]);
});

test('buildRenderPlan: music adds an audio input, filter and mapping', () => {
  const timeline = buildTimeline({ imageCount: 2, durationPerImageSec: 2.5 });
  const plan = buildRenderPlan({
    ffmpeg: 'ffmpeg',
    width: 1080,
    height: 1920,
    segments: timeline.segments,
    imagePaths: ['/tmp/a.jpg', '/tmp/b.jpg'],
    musicPath: '/tmp/bed.mp3',
    crossfadeSec: timeline.crossfadeSec,
    totalSec: timeline.totalSec,
    outputPath: '/tmp/out/video.mp4',
  });
  const filter = plan.args[plan.args.indexOf('-filter_complex') + 1];
  assert.ok(filter.includes('[2:a]aresample=48000'));
  assert.ok(plan.args.includes('[a]'));
  assert.ok(plan.args.includes('aac'));
  assert.equal(plan.args.includes('-an'), false);
});

test('buildRenderResult: fixed output shape', () => {
  assert.deepEqual(
    buildRenderResult({
      path: '/tmp/out/video.mp4',
      durationMs: 5999.6,
      width: 1080,
      height: 1920,
      imagesUsed: 2,
      ffmpeg: '/opt/ffmpeg',
    }),
    {
      path: '/tmp/out/video.mp4',
      durationMs: 6000,
      width: 1080,
      height: 1920,
      imagesUsed: 2,
      ffmpeg: '/opt/ffmpeg',
    },
  );
});

test('normalizeParams: defaults and card flags', () => {
  const normalized = normalizeParams({ images: ['/tmp/a.jpg'] });
  assert.equal(normalized.aspect, '9:16');
  assert.equal(normalized.width, 1080);
  assert.equal(normalized.height, 1920);
  assert.equal(normalized.durationPerImageSec, 2.5);
  assert.equal(normalized.timeoutMs, 300000);
  assert.equal(normalized.outDir, null);
  assert.equal(normalized.hasIntro, false);
  assert.equal(normalized.hasOutro, false);
  assert.equal(normalized.music, null);

  const withTitle = normalizeParams({ images: ['/tmp/a.jpg'], title: ' 2021 Tank 300 ' });
  assert.equal(withTitle.title, '2021 Tank 300');
  assert.equal(withTitle.hasIntro, true);
  assert.equal(withTitle.hasOutro, false);

  const withBrand = normalizeParams({ images: ['/tmp/a.jpg'], brand: 'China Used Car' });
  assert.equal(withBrand.hasIntro, true);
  assert.equal(withBrand.hasOutro, true);
});

test('normalizeParams: clamps timeout and confines outDir to artifactDir', () => {
  assert.equal(normalizeParams({ images: ['/tmp/a.jpg'], timeoutMs: 1 }).timeoutMs, 10000);
  assert.equal(normalizeParams({ images: ['/tmp/a.jpg'], timeoutMs: 9999999 }).timeoutMs, 900000);
  assert.equal(
    normalizeParams({ images: ['/tmp/a.jpg'], artifactDir: '/tmp/art' }).outDir,
    '/tmp/art',
  );
  assert.equal(
    normalizeParams({ images: ['/tmp/a.jpg'], artifactDir: '/tmp/art', outDir: '/tmp/art/sub' }).outDir,
    '/tmp/art/sub',
  );
  expectInputError(
    () => normalizeParams({ images: ['/tmp/a.jpg'], outDir: '/tmp/out' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ images: ['/tmp/a.jpg'], artifactDir: '/tmp/art', outDir: '/tmp/other' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ images: ['/tmp/a.jpg'], artifactDir: '/tmp/art', outDir: '/tmp/artifact' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ images: ['/tmp/a.jpg'], outDir: 'relative/out' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ images: ['/tmp/a.jpg'], artifactDir: 'relative/art' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ images: ['/tmp/a.jpg'], music: 'bed.mp3' }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ images: ['/tmp/a.jpg'], music: '/tmp/bed.pdf' }),
    'invalid_params',
  );
  assert.equal(
    normalizeParams({ images: ['/tmp/a.jpg'], music: '/tmp/bed.mp3' }).music,
    '/tmp/bed.mp3',
  );
});
