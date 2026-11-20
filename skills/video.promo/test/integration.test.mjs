// 真实渲染的集成测试：默认跳过，只有显式 `VIDEO_PROMO_FFMPEG=1` 时才跑。
// 需要本机有 ffmpeg（PATH / VIDEO_PROMO_FFMPEG_BIN / imageio-ffmpeg 任一）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { execute } from '../src/skill.mjs';
import { resolveFfmpeg } from '../src/ffmpeg.mjs';

const ENABLED = process.env.VIDEO_PROMO_FFMPEG === '1';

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

function makeCtx(timeoutMs) {
  return {
    signal: new AbortController().signal,
    timeoutMs,
    log: () => {},
    progress: () => {},
    sdk: { SkillError, AbortError },
  };
}

test('integration: renders a 2-image ~6s vertical video', { skip: !ENABLED, timeout: 240000 }, async () => {
  const { path: ffmpeg } = resolveFfmpeg();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-promo-it-'));
  const imageA = path.join(dir, 'a.png');
  const imageB = path.join(dir, 'b.png');

  makeImage(ffmpeg, imageA, 'testsrc2=size=1200x900:rate=1');
  makeImage(ffmpeg, imageB, 'color=c=0x335577:s=900x1200');

  try {
    const result = await execute({
      params: {
        images: [imageA, imageB],
        aspect: '9:16',
        durationPerImageSec: 3.25, // 3.25 + 3.25 - 0.5 crossfade = 6.0s
        artifactDir: dir,
        timeoutMs: 240000,
      },
      ctx: makeCtx(240000),
    });

    assert.equal(result.width, 1080);
    assert.equal(result.height, 1920);
    assert.equal(result.imagesUsed, 2);
    assert.equal(result.durationMs, 6000);
    assert.equal(result.path, path.join(dir, 'video.mp4'));
    assert.ok(fs.statSync(result.path).size > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('integration: literal % and %{pts} in text do not break drawtext', { skip: !ENABLED, timeout: 240000 }, async () => {
  const { path: ffmpeg } = resolveFfmpeg();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-promo-text-'));
  const image = path.join(dir, 'car.png');
  makeImage(ffmpeg, image, 'color=c=0x445566:s=1200x900');

  try {
    const result = await execute({
      params: {
        images: [image],
        aspect: '1:1',
        durationPerImageSec: 2,
        brand: "Brand: [X] 'Y'",
        title: '100% off %{pts} [A:B] "Q"',
        price: 'USD 9,999 (50% off)',
        location: "Chengdu: [A] 'B'",
        artifactDir: dir,
        timeoutMs: 240000,
      },
      ctx: makeCtx(240000),
    });

    assert.equal(result.width, 1080);
    assert.equal(result.height, 1080);
    assert.equal(result.imagesUsed, 1);
    assert.equal(result.path, path.join(dir, 'video.mp4'));
    assert.ok(fs.statSync(result.path).size > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
