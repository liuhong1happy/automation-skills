import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  buildFfmpegArgs,
  buildFilter,
  buildImagesResult,
  buildScaleFilter,
  buildWatermarkFilter,
  isPathInside,
  normalizeBackground,
  normalizeImageList,
  normalizeParams,
  nextEven,
  outputName,
  qualityToJpegQ,
  resolveBudget,
  resolveCanvas,
} from '../src/params.mjs';

function expectInputError(fn, code = 'invalid_params') {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

const base = {
  images: ['https://cdn.example.com/car-01.jpg'],
  artifactDir: '/tmp/vehicle-images-art',
};

const ROOT = '/tmp/vehicle-images-art';

test('normalizeImageList：保持顺序，接受 https 与 root 内的本地路径', () => {
  const list = normalizeImageList([
    `${ROOT}/car-01.jpg`,
    'https://cdn.example.com/car-02.png?x=1',
    `${ROOT}/car-03.webp`,
  ], { root: ROOT });
  assert.deepEqual(list, [
    { kind: 'path', value: `${ROOT}/car-01.jpg`, index: 0 },
    { kind: 'url', value: 'https://cdn.example.com/car-02.png?x=1', index: 1 },
    { kind: 'path', value: `${ROOT}/car-03.webp`, index: 2 },
  ]);
});

test('normalizeImageList：拒绝相对路径、非 https、凭据、越界路径与不可解码格式', () => {
  expectInputError(() => normalizeImageList([]));
  expectInputError(() => normalizeImageList('not-an-array'));
  expectInputError(() => normalizeImageList(['relative/car.jpg'], { root: ROOT }));
  expectInputError(() => normalizeImageList(['http://cdn.example.com/a.jpg'], { root: ROOT }), 'url_not_allowed');
  expectInputError(() => normalizeImageList(['ftp://cdn.example.com/a.jpg'], { root: ROOT }), 'url_not_allowed');
  expectInputError(() => normalizeImageList(['//cdn.example.com/a.jpg'], { root: ROOT }), 'url_not_allowed');
  expectInputError(
    () => normalizeImageList(['https://u:p@cdn.example.com/a.jpg'], { root: ROOT }),
    'url_not_allowed',
  );
  expectInputError(() => normalizeImageList([`${ROOT}/car.pdf`], { root: ROOT }));
  expectInputError(() => normalizeImageList([`${ROOT}/\u0000car.jpg`], { root: ROOT }));
  // 任意绝对路径不再接受。
  expectInputError(() => normalizeImageList(['/etc/passwd'], { root: ROOT }));
  expectInputError(() => normalizeImageList([`${ROOT}/../evil.jpg`], { root: ROOT }));
  // 没有 root 就没有本地路径的允许范围。
  expectInputError(() => normalizeImageList([`${ROOT}/car.jpg`]));
});

test('normalizeImageList：allowedHosts 只放行白名单主机', () => {
  const list = normalizeImageList(['https://cdn.example.com/a.jpg'], {
    root: ROOT,
    allowedHosts: ['cdn.example.com'],
  });
  assert.equal(list[0].kind, 'url');
  expectInputError(
    () => normalizeImageList(['https://evil.example.net/a.jpg'], {
      root: ROOT,
      allowedHosts: ['cdn.example.com'],
    }),
    'url_not_allowed',
  );
  // 显式空数组 = 拒绝所有远端主机，不会回退成「使用输入主机」。
  expectInputError(
    () => normalizeImageList(['https://cdn.example.com/a.jpg'], {
      root: ROOT,
      allowedHosts: [],
    }),
    'url_not_allowed',
  );
});

test('normalizeImageList：最多 40 项', () => {
  const forty = Array.from({ length: 40 }, (_, i) => `${ROOT}/${i}.jpg`);
  assert.equal(normalizeImageList(forty, { root: ROOT }).length, 40);
  expectInputError(() => normalizeImageList([...forty, `${ROOT}/40.jpg`], { root: ROOT }));
});

test('nextEven：宽高必须是偶数', () => {
  assert.equal(nextEven(1600), 1600);
  assert.equal(nextEven(1601), 1602);
  assert.equal(nextEven(0), 2);
  assert.equal(nextEven('1919'), 1920);
});

test('resolveCanvas：source 不 pad，其它比例在边界内取最大矩形', () => {
  assert.equal(resolveCanvas({ aspect: 'source' }), null);
  assert.deepEqual(resolveCanvas({ aspect: '4:3', maxWidth: 1600, maxHeight: 1600 }), {
    width: 1600,
    height: 1200,
  });
  assert.deepEqual(resolveCanvas({ aspect: '3:4', maxWidth: 1600, maxHeight: 1600 }), {
    width: 1200,
    height: 1600,
  });
  assert.deepEqual(resolveCanvas({ aspect: '16:9', maxWidth: 1600, maxHeight: 1600 }), {
    width: 1600,
    height: 900,
  });
  assert.deepEqual(resolveCanvas({ aspect: '9:16', maxWidth: 1600, maxHeight: 1600 }), {
    width: 900,
    height: 1600,
  });
  assert.deepEqual(resolveCanvas({ aspect: '1:1', maxWidth: 1000, maxHeight: 800 }), {
    width: 800,
    height: 800,
  });
  expectInputError(() => resolveCanvas({ aspect: '5:4' }));
});

test('normalizeBackground：命名色、#rgb、#rrggbb、0x 都能识别', () => {
  assert.equal(normalizeBackground('white'), '0xFFFFFF');
  assert.equal(normalizeBackground('#fff'), '0xFFFFFF');
  assert.equal(normalizeBackground('#0a0B0c'), '0x0A0B0C');
  assert.equal(normalizeBackground('0x123456'), '0x123456');
  expectInputError(() => normalizeBackground('#12'));
  expectInputError(() => normalizeBackground('rgb(1,2,3)'));
});

test('buildScaleFilter：只缩小、表达式逗号转义、可选 pad', () => {
  const plain = buildScaleFilter({ maxWidth: 1600, maxHeight: 1200 });
  assert.ok(plain.startsWith('scale=w=min(iw\\,1600):h=min(ih\\,1200)'));
  assert.ok(plain.includes('force_original_aspect_ratio=decrease'));
  assert.ok(plain.includes('setsar=1'));
  assert.equal(plain.includes('pad='), false);

  const padded = buildScaleFilter({
    maxWidth: 1600,
    maxHeight: 1600,
    canvas: { width: 1600, height: 1200 },
    background: '#ffffff',
  });
  assert.ok(padded.includes('pad=1600:1200:(ow-iw)/2:(oh-ih)/2:color=0xFFFFFF'));
});

test('buildWatermarkFilter：文字只走 textfile，位置映射正确', () => {
  const filter = buildWatermarkFilter({
    position: 'bottom-right',
    opacity: 0.5,
    fontSize: 32,
  });
  assert.ok(filter.startsWith('drawtext='));
  assert.ok(filter.includes("fontfile='font.ttf'"));
  assert.ok(filter.includes("textfile='watermark.txt'"));
  assert.ok(filter.includes('expansion=none'));
  assert.ok(filter.includes('fontsize=32'));
  assert.ok(filter.includes('fontcolor=white@0.50'));
  assert.ok(filter.includes('x=w-text_w-24:y=h-text_h-24'));
  assert.equal(filter.includes('SinoAutoCars'), false);

  const centered = buildWatermarkFilter({ position: 'center' });
  assert.ok(centered.includes('x=(w-text_w)/2:y=(h-text_h)/2'));
  expectInputError(() => buildWatermarkFilter({ position: 'somewhere' }));
  expectInputError(() => buildWatermarkFilter({ textFile: '../wm.txt' }));
});

test('buildFilter：scale 与 watermark 用逗号串联', () => {
  const filter = buildFilter({
    maxWidth: 800,
    maxHeight: 600,
    canvas: null,
    watermark: true,
    watermarkPosition: 'top-left',
    watermarkOpacity: 0.6,
    watermarkFontSize: 20,
  });
  assert.ok(filter.includes('scale='));
  assert.ok(filter.includes('drawtext='));
  assert.ok(filter.indexOf(',drawtext=') > 0);
});

test('qualityToJpegQ：质量越高 q 越小，范围 2-31', () => {
  assert.equal(qualityToJpegQ(100), 2);
  assert.equal(qualityToJpegQ(1), 31);
  assert.equal(qualityToJpegQ(82), 7);
  assert.ok(qualityToJpegQ(-5) <= 31);
  assert.ok(qualityToJpegQ(1000) >= 2);
});

test('outputName：两位序号 + 格式扩展名', () => {
  assert.equal(outputName(0, 'jpeg'), '01.jpg');
  assert.equal(outputName(9, 'jpeg'), '10.jpg');
  assert.equal(outputName(0, 'webp'), '01.webp');
  assert.equal(outputName(0, 'png'), '01.png');
  expectInputError(() => outputName(0, 'gif'));
});

test('buildFfmpegArgs：绝对路径、编解码参数、输出在最后', () => {
  const args = buildFfmpegArgs({
    ffmpeg: '/opt/ffmpeg',
    inputPath: '/tmp/in.jpg',
    outputPath: '/tmp/out/01.jpg',
    filter: 'scale=1:1',
    format: 'jpeg',
    quality: 82,
  });
  assert.equal(args[0], '/opt/ffmpeg');
  assert.equal(args[args.indexOf('-i') + 1], '/tmp/in.jpg');
  assert.equal(args[args.indexOf('-vf') + 1], 'scale=1:1');
  assert.ok(args.includes('-map_metadata'));
  assert.ok(args.includes('mjpeg'));
  assert.ok(args.includes('yuvj420p'));
  assert.equal(args.at(-1), '/tmp/out/01.jpg');
  assert.equal(args.some((arg) => arg.includes('watermark')), false);
  // ffmpeg 硬化：显式输入格式与协议白名单，且都出现在 -i 之前。
  assert.equal(args[args.indexOf('-f') + 1], 'image2');
  assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file,crypto,data');
  assert.ok(args.indexOf('-f') < args.indexOf('-i'));
  assert.ok(args.indexOf('-protocol_whitelist') < args.indexOf('-i'));
  assert.ok(args.includes('-nostdin'));

  const webp = buildFfmpegArgs({
    inputPath: '/tmp/in.png',
    outputPath: '/tmp/out/01.webp',
    filter: 'scale=1:1',
    format: 'webp',
    quality: 70,
  });
  assert.ok(webp.includes('libwebp'));
  assert.ok(webp.includes('70'));

  expectInputError(() => buildFfmpegArgs({
    inputPath: 'relative.jpg',
    outputPath: '/tmp/out/01.jpg',
    filter: 'scale=1:1',
  }));
  expectInputError(() => buildFfmpegArgs({
    inputPath: '/tmp/in.jpg',
    outputPath: '/tmp/out/01.png',
    filter: 'scale=1:1',
    format: 'jpeg',
  }));
});

test('normalizeParams：默认值、画布与格式', () => {
  const options = normalizeParams(base);
  assert.equal(options.maxWidth, 1600);
  assert.equal(options.maxHeight, 1600);
  assert.equal(options.quality, 82);
  assert.equal(options.format, 'jpeg');
  assert.equal(options.aspect, 'source');
  assert.equal(options.canvas, null);
  assert.equal(options.watermark, null);
  assert.equal(options.watermarkPosition, 'bottom-right');
  assert.equal(options.maxImages, 20);
  assert.equal(options.outDir, '/tmp/vehicle-images-art');

  const padded = normalizeParams({ ...base, aspect: '4:3', format: 'webp', quality: 60 });
  assert.deepEqual(padded.canvas, { width: 1600, height: 1200 });
  assert.equal(padded.format, 'webp');
  assert.equal(padded.quality, 60);
});

test('normalizeParams：尺寸/质量/超时钳制', () => {
  assert.equal(normalizeParams({ ...base, maxWidth: 1 }).maxWidth, 320);
  assert.equal(normalizeParams({ ...base, maxWidth: 99999 }).maxWidth, 6000);
  assert.equal(normalizeParams({ ...base, quality: 0 }).quality, 1);
  assert.equal(normalizeParams({ ...base, quality: 500 }).quality, 100);
  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }).timeoutMs, 10000);
  assert.equal(normalizeParams({ ...base, timeoutMs: 9_999_999 }).timeoutMs, 900000);
});

test('normalizeParams：maxImages 上限与非法参数', () => {
  expectInputError(() => normalizeParams({
    images: Array.from({ length: 5 }, (_, i) => `/tmp/a/${i}.jpg`),
    artifactDir: '/tmp/a',
    maxImages: 2,
  }));
  expectInputError(() => normalizeParams({ ...base, format: 'gif' }));
  expectInputError(() => normalizeParams({ ...base, aspect: '5:4' }));
  expectInputError(() => normalizeParams({ ...base, watermark: 'x'.repeat(121) }));
  expectInputError(() => normalizeParams({ ...base, watermarkPosition: 'somewhere' }));
  expectInputError(() => normalizeParams({ images: ['/tmp/a.jpg'], outDir: '/tmp/out' }));
  expectInputError(() => normalizeParams({
    images: ['/tmp/art/a.jpg'],
    artifactDir: '/tmp/art',
    outDir: '/tmp/other',
  }));
});

test('normalizeParams：outDir 必须在 artifactDir 内', () => {
  const options = normalizeParams({ ...base, outDir: '/tmp/vehicle-images-art/cars' });
  assert.equal(options.outDir, '/tmp/vehicle-images-art/cars');
  assert.equal(isPathInside('/tmp/art/sub', '/tmp/art'), true);
  assert.equal(isPathInside('/tmp/art/..foo', '/tmp/art'), true);
  assert.equal(isPathInside('/tmp/art/../evil', '/tmp/art'), false);
  assert.equal(isPathInside('/tmp/artifact', '/tmp/art'), false);
});

test('normalizeParams：本地图片只能位于 runner 注入的 artifactDir 内', () => {
  const options = normalizeParams({
    images: ['/tmp/art/a.jpg'],
    artifactDir: '/tmp/art',
  });
  assert.equal(options.inputRoot, undefined);
  expectInputError(() => normalizeParams({
    images: ['/etc/passwd.jpg'],
    artifactDir: '/tmp/art',
  }));
  expectInputError(() => normalizeParams({
    images: ['/tmp/../../../etc/passwd.jpg'],
    artifactDir: '/tmp/art',
  }));
  // 调用方伪造 inputRoot 不能扩大读取范围。
  expectInputError(() => normalizeParams({
    images: ['/tmp/other-tenant/photo.png'],
    inputRoot: '/tmp/other-tenant',
    artifactDir: '/tmp/art',
  }));
});

test('normalizeParams：allowedHosts 会被归一为小写主机名', () => {
  const options = normalizeParams({ ...base, allowedHosts: ['CDN.Example.com'] });
  assert.deepEqual(options.allowedHosts, ['cdn.example.com']);
  expectInputError(() => normalizeParams({ ...base, allowedHosts: 'cdn.example.com' }));
});

test('resolveBudget：取参数预算与 runner ctx.timeoutMs 的较小值', () => {
  assert.equal(resolveBudget(300000, 5000), 5000);
  assert.equal(resolveBudget(300000, 900000), 300000);
  assert.equal(resolveBudget(300000, undefined), 300000);
  assert.equal(resolveBudget(300000, 0), 300000);
  assert.equal(resolveBudget(300000, NaN), 300000);
});

test('buildImagesResult：0 张成功时 ok:false，部分成功 ok:true', () => {
  const none = buildImagesResult({
    requested: 2,
    artifactDir: '/tmp/a',
    images: [],
    errors: [
      { index: 0, source: 'u1', code: 'download_failed', message: 'x' },
      { index: 1, source: 'u2', code: 'download_failed', message: 'y' },
    ],
  });
  assert.equal(none.ok, false);
  assert.equal(none.count, 0);
  assert.equal(none.failed, 2);
  assert.deepEqual(none.paths, []);

  const partial = buildImagesResult({
    requested: 2,
    artifactDir: '/tmp/a',
    images: [{
      index: 1,
      order: 1,
      name: '01.jpg',
      path: '/tmp/a/01.jpg',
      source: 'u2',
      bytes: 10,
      width: 1600,
      height: 1200,
      format: 'jpeg',
      watermarked: false,
    }],
    errors: [{ index: 0, source: 'u1', code: 'download_failed', message: 'x' }],
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.count, 1);
  assert.equal(partial.failed, 1);
  assert.deepEqual(partial.paths, ['/tmp/a/01.jpg']);
});
