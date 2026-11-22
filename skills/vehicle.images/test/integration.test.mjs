// 真实 ffmpeg 集成测试：默认跳过，只有显式 `VEHICLE_IMAGES_FFMPEG=1` 时才跑。
// 需要本机有 ffmpeg（PATH / VEHICLE_IMAGES_FFMPEG_BIN / imageio-ffmpeg 任一）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { execute } from '../src/skill.mjs';
import { findFont, resolveFfmpeg } from '../src/ffmpeg.mjs';

const ENABLED = process.env.VEHICLE_IMAGES_FFMPEG === '1';

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

class AbortError extends Error {
  constructor(message = 'aborted') {
    super(message);
    this.name = 'AbortError';
    this.code = 'aborted';
  }
}

function makeImage(ffmpeg, output, source) {
  const result = spawnSync(
    ffmpeg,
    ['-hide_banner', '-y', '-f', 'lavfi', '-i', source, '-frames:v', '1', '-update', '1', output],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, `failed to create fixture ${output}: ${result.stderr?.slice(-800)}`);
}

function makeCtx() {
  return {
    signal: new AbortController().signal,
    timeoutMs: 120000,
    log: () => {},
    progress: () => {},
    sdk: { SkillError, AbortError },
  };
}

test('integration: 两张图缩放/压缩/水印，输出顺序固定', { skip: !ENABLED, timeout: 180000 }, async () => {
  const { path: ffmpeg } = resolveFfmpeg();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-it-'));
  // 本地输入必须位于 runner 注入的 artifactDir 内。
  const artifactDir = path.join(dir, 'artifacts');
  fs.mkdirSync(artifactDir, { recursive: true });
  const imageA = path.join(artifactDir, 'a.png');
  const imageB = path.join(artifactDir, 'b.png');

  makeImage(ffmpeg, imageA, 'testsrc2=size=1200x900:rate=1');
  makeImage(ffmpeg, imageB, 'color=c=0x335577:s=800x1200');

  try {
    const result = await execute({
      params: {
        images: [imageA, imageB],
        artifactDir,
        aspect: '4:3',
        maxWidth: 1600,
        maxHeight: 1600,
        quality: 75,
        watermark: findFont() ? 'SinoAutoCars' : '',
        timeoutMs: 120000,
      },
      ctx: makeCtx(),
    });

    assert.equal(result.ok, true);
    assert.equal(result.requested, 2);
    assert.equal(result.count, 2);
    assert.equal(result.failed, 0);
    assert.deepEqual(result.images.map((image) => image.name), ['01.jpg', '02.jpg']);
    assert.deepEqual(result.images.map((image) => image.index), [0, 1]);
    assert.deepEqual(result.paths, [
      path.join(artifactDir, '01.jpg'),
      path.join(artifactDir, '02.jpg'),
    ]);
    for (const image of result.images) {
      assert.ok(fs.statSync(image.path).size > 0, `${image.name} should not be empty`);
      assert.equal(image.width, 1600);
      assert.equal(image.height, 1200);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('integration: 图片缺失时返回 errors 而不是静默 0', { skip: !ENABLED, timeout: 60000 }, async () => {
  const { path: ffmpeg } = resolveFfmpeg();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-it-missing-'));
  const artifactDir = path.join(dir, 'artifacts');
  fs.mkdirSync(artifactDir, { recursive: true });
  const good = path.join(artifactDir, 'good.png');
  const missing = path.join(artifactDir, 'missing.jpg');
  makeImage(ffmpeg, good, 'color=c=0x112233:s=640x480');

  try {
    const partial = await execute({
      params: { images: [missing, good], artifactDir },
      ctx: makeCtx(),
    });
    assert.equal(partial.ok, true);
    assert.equal(partial.count, 1);
    assert.equal(partial.failed, 1);
    assert.equal(partial.images[0].index, 1);
    assert.equal(partial.images[0].name, '01.jpg');
    assert.equal(partial.errors[0].index, 0);
    assert.equal(partial.errors[0].code, 'invalid_params');

    const none = await execute({
      params: { images: [missing], artifactDir },
      ctx: makeCtx(),
    });
    assert.equal(none.ok, false);
    assert.equal(none.count, 0);
    assert.equal(none.failed, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
