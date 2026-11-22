import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { execute } from '../src/skill.mjs';
import { resolveFfmpeg } from '../src/ffmpeg.mjs';

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

class AbortError extends Error {}

function makeCtx() {
  return {
    signal: new AbortController().signal,
    log: () => {},
    progress: () => {},
    sdk: { SkillError, AbortError },
  };
}

test('execute：本地图片全缺失时返回 ok:false + errors，不静默 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-unit-'));
  try {
    const result = await execute({
      params: {
        images: [path.join(dir, 'missing.jpg')],
        artifactDir: dir,
      },
      ctx: makeCtx(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.requested, 1);
    assert.equal(result.count, 0);
    assert.equal(result.failed, 1);
    assert.deepEqual(result.paths, []);
    assert.equal(result.errors[0].index, 0);
    assert.equal(result.errors[0].code, 'invalid_params');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute：远端下载被跳过时逐张记 errors，不静默 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-unit-remote-'));
  try {
    const ctx = makeCtx();
    ctx.sdk.assertPublicHttpUrl = async (url) => new URL(url);
    ctx.sdk.downloadImages = async () => ({ images: [] });
    const result = await execute({
      params: {
        images: ['https://cdn.example.com/a.jpg'],
        artifactDir: dir,
      },
      ctx,
    });
    assert.equal(result.ok, false);
    assert.equal(result.count, 0);
    assert.equal(result.failed, 1);
    assert.equal(result.errors[0].index, 0);
    assert.equal(result.errors[0].code, 'download_failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute：远端 URL 被 SSRF 校验拒绝时记 url_not_allowed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-unit-reject-'));
  try {
    const ctx = makeCtx();
    ctx.sdk.assertPublicHttpUrl = async () => {
      const error = new Error('private address');
      error.code = 'url_not_allowed';
      throw error;
    };
    ctx.sdk.downloadImages = async () => ({ images: [] });
    const result = await execute({
      params: {
        images: ['https://127.0.0.1/a.jpg'],
        artifactDir: dir,
      },
      ctx,
    });
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].code, 'url_not_allowed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute：缺 artifactDir 时抛 invalid_params', async () => {
  await assert.rejects(
    execute({
      params: { images: ['/tmp/does-not-matter.jpg'] },
      ctx: makeCtx(),
    }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
});

test('execute：本地路径不能在 artifactDir 之外', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-escape-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-outside-'));
  try {
    const target = path.join(outside, 'car.jpg');
    fs.writeFileSync(target, Buffer.from('not an image'));
    await assert.rejects(
      execute({
        params: { images: [target], artifactDir: dir },
        ctx: makeCtx(),
      }),
      (error) => error instanceof SkillError
        && error.code === 'invalid_params'
        && /inside artifactDir/.test(error.message),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('execute：调用方伪造 inputRoot 不能读取 artifactDir 之外的文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-root-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-other-tenant-'));
  try {
    const target = path.join(other, 'photo.png');
    fs.writeFileSync(target, Buffer.from('tenant secret'));
    await assert.rejects(
      execute({
        params: { images: [target], inputRoot: other, artifactDir: dir },
        ctx: makeCtx(),
      }),
      (error) => error instanceof SkillError
        && error.code === 'invalid_params'
        && /inside artifactDir/.test(error.message),
    );
    // 默认路径（文件确实在 artifactDir 内）仍然可用：无 ffmpeg 时会走到 ffmpeg_not_found，
    // 说明本地读取/校验阶段已经通过。
    const inside = path.join(dir, 'inside.png');
    // 1x1 PNG
    fs.writeFileSync(inside, Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ));
    try {
      const result = await execute({
        params: { images: [inside], artifactDir: dir },
        ctx: makeCtx(),
      });
      // 有 ffmpeg 时可能成功；无论成功与否，都不应在本地路径校验阶段被拒绝。
      assert.ok(
        result.ok || result.errors.every((error) => error.code !== 'invalid_params'),
        JSON.stringify(result.errors),
      );
    } catch (error) {
      assert.equal(error.code, 'ffmpeg_not_found');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('execute：本地 symlink 会被 O_NOFOLLOW 拒绝（不读取链接目标）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-link-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-secret-'));
  try {
    const secret = path.join(outside, 'secret.jpg');
    fs.writeFileSync(secret, Buffer.from('secret bytes'));
    const link = path.join(dir, 'link.jpg');
    fs.symlinkSync(secret, link);

    const result = await execute({
      params: { images: [link], artifactDir: dir },
      ctx: makeCtx(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].code, 'invalid_params');
    assert.match(result.errors[0].message, /symlink/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('execute：图片头宽高超过上限时在解码前拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-bomb-'));
  try {
    // 合法 PNG 签名 + IHDR，但宽高是 50000x50000。
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.writeUInt32BE(13, 8);
    header.write('IHDR', 12, 'ascii');
    header.writeUInt32BE(50000, 16);
    header.writeUInt32BE(50000, 20);
    const bomb = path.join(dir, 'bomb.png');
    fs.writeFileSync(bomb, header);

    const result = await execute({
      params: { images: [bomb], artifactDir: dir },
      ctx: makeCtx(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].code, 'invalid_params');
    assert.match(result.errors[0].message, /exceed|pixel/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute：下载图片的头部宽高超限时在解码前拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-dl-bomb-'));
  try {
    const ctx = makeCtx();
    ctx.sdk.assertPublicHttpUrl = async (url) => new URL(url);
    ctx.sdk.downloadImages = async ({ artifactDir }) => {
      const header = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
      header.writeUInt32BE(13, 8);
      header.write('IHDR', 12, 'ascii');
      header.writeUInt32BE(50000, 16);
      header.writeUInt32BE(50000, 20);
      fs.writeFileSync(path.join(artifactDir, 'bomb.png'), header);
      return { images: [{ sourceUrl: 'https://cdn.example.com/a.jpg', name: 'bomb.png' }] };
    };
    const result = await execute({
      params: { images: ['https://cdn.example.com/a.jpg'], artifactDir: dir },
      ctx,
    });
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].code, 'download_failed');
    assert.match(result.errors[0].message, /exceed|pixel/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute：下载文件名带路径穿越 / 非图片扩展名时拒绝', async () => {
  for (const name of ['../evil.jpg', 'sub/evil.jpg', 'evil.txt', 'evil']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-name-'));
    try {
      const ctx = makeCtx();
      ctx.sdk.assertPublicHttpUrl = async (url) => new URL(url);
      ctx.sdk.downloadImages = async () => ({
        images: [{ sourceUrl: 'https://cdn.example.com/a.jpg', name }],
      });
      const result = await execute({
        params: { images: ['https://cdn.example.com/a.jpg'], artifactDir: dir },
        ctx,
      });
      assert.equal(result.ok, false, name);
      assert.equal(result.errors[0].code, 'download_failed', name);
      assert.match(result.errors[0].message, /unsafe|image extension|missing|regular/i, name);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('resolveFfmpeg：环境变量必须是绝对可执行路径', () => {
  const previous = process.env.VEHICLE_IMAGES_FFMPEG_BIN;
  try {
    process.env.VEHICLE_IMAGES_FFMPEG_BIN = './ffmpeg';
    assert.throws(() => resolveFfmpeg(), (error) => error.code === 'ffmpeg_not_found');
    process.env.VEHICLE_IMAGES_FFMPEG_BIN = '/definitely/missing/ffmpeg';
    assert.throws(() => resolveFfmpeg(), (error) => error.code === 'ffmpeg_not_found');
    process.env.VEHICLE_IMAGES_FFMPEG_BIN = process.execPath;
    assert.equal(resolveFfmpeg().path, process.execPath);
    assert.equal(resolveFfmpeg().source, 'env');
  } finally {
    if (previous === undefined) delete process.env.VEHICLE_IMAGES_FFMPEG_BIN;
    else process.env.VEHICLE_IMAGES_FFMPEG_BIN = previous;
  }
});

test('execute：artifactDir 无法创建时抛 artifact_write_failed 而不是内部错误', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-bad-art-'));
  try {
    const file = path.join(dir, 'not-a-dir');
    fs.writeFileSync(file, 'x');
    await assert.rejects(
      execute({
        params: { images: ['https://cdn.example.com/a.jpg'], artifactDir: file },
        ctx: makeCtx(),
      }),
      (error) => error instanceof SkillError && error.code === 'artifact_write_failed',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute：outDir 指向 symlink 逃逸 artifactDir 时抛 artifact_write_failed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-outdir-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-outdir-out-'));
  try {
    const link = path.join(dir, 'out');
    fs.symlinkSync(outside, link);
    await assert.rejects(
      execute({
        params: { images: ['https://cdn.example.com/a.jpg'], artifactDir: dir, outDir: link },
        ctx: makeCtx(),
      }),
      (error) => error instanceof SkillError && error.code === 'artifact_write_failed',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
