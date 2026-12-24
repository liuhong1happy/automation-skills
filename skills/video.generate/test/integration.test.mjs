// video.generate 集成测试（全 mock，不访问网络）：验证 5 步流水线的接线与输出契约。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { execute } from '../src/skill.mjs';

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

const VIEWS = [
  ['exterior', 'front45_left'],
  ['exterior', 'front'],
  ['exterior', 'side'],
  ['exterior', 'rear45'],
  ['detail', 'wheel'],
  ['detail', 'headlight'],
  ['interior', 'interior_steering'],
  ['interior', 'interior_dash'],
];
const URLS = VIEWS.map((_, i) => `https://cdn.example.com/car/${i}.jpg`);

function makeFakeFfmpeg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-ffmpeg-'));
  const script = path.join(dir, 'ffmpeg');
  fs.writeFileSync(script, `#!/bin/sh\nfor last; do true; done\nhead -c 20000 /dev/zero > "$last"\nexit 0\n`);
  fs.chmodSync(script, 0o755);
  return { dir, script };
}

async function withFakeFfmpeg(fn) {
  const prev = process.env.VIDEO_GENERATE_FFMPEG_BIN;
  const { dir, script } = makeFakeFfmpeg();
  process.env.VIDEO_GENERATE_FFMPEG_BIN = script;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.VIDEO_GENERATE_FFMPEG_BIN;
    else process.env.VIDEO_GENERATE_FFMPEG_BIN = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeCtx(artifactDir, calls) {
  const sdk = {
    SkillError,
    AbortError,
    async assertPublicHttpUrl(url) {
      return new URL(url);
    },
    async downloadImages({ urls, artifactDir: dir, allowedImageHosts }) {
      fs.mkdirSync(dir, { recursive: true });
      const images = [];
      for (const url of urls) {
        const host = new URL(url).hostname;
        assert.ok(allowedImageHosts.has(host));
        const name = path.basename(new URL(url).pathname);
        const idx = Number(name.replace(/\D/g, '')) || 0;
        fs.writeFileSync(path.join(dir, name), `IMG:${idx}`);
        images.push({ name, sourceUrl: url, bytes: 7 });
      }
      return { images };
    },
  };
  return {
    signal: new AbortController().signal,
    timeoutMs: 60000,
    log: (level, msg) => calls.logs.push(`${level}:${msg}`),
    progress: (p, note) => calls.progress.push([p, note]),
    sdk,
    artifactDir,
  };
}

function mockFetch(calls) {
  const original = globalThis.fetch;
  const videoPolls = { vid1: 0, up1: 0 };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.fetch.push({ url: u, body: init.body ? JSON.parse(init.body) : null });
    if (u === 'https://cdn.example.com/source.mp4') {
      return new Response(Buffer.alloc(30000, 3), { status: 200 });
    }
    if (u.endsWith('/v1/chat/completions')) {
      const b64 = init.body.match(/base64,([A-Za-z0-9+/=]+)/)[1];
      const text = Buffer.from(b64, 'base64').toString('utf8');
      const idx = Number(text.replace(/\D/g, '')) || 0;
      const [kind, view] = VIEWS[idx];
      const content = JSON.stringify({ kind, view, description: `${kind}-${view}`, quality: 'good', usable: true });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    }
    if (u.endsWith('/v1/video/create')) {
      const body = JSON.parse(init.body);
      if (body.model === 'video-upscale') return new Response(JSON.stringify({ id: 'up1', status: 'IN_PROGRESS' }), { status: 200 });
      return new Response(JSON.stringify({ id: 'vid1', status: 'IN_PROGRESS' }), { status: 200 });
    }
    if (u.includes('/v1/video/query/')) {
      const id = u.split('/').pop();
      videoPolls[id] = (videoPolls[id] ?? 0) + 1;
      const url = id === 'up1' ? 'https://files.example/final-1080.mp4' : 'https://files.example/final-480.mp4';
      return new Response(JSON.stringify({ data: { id, status: 'completed', progress: 100, video_url: url }, success: true }), { status: 200 });
    }
    if (u.startsWith('https://files.example/')) {
      return new Response(Buffer.alloc(20000, 7), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  return () => { globalThis.fetch = original; };
}

test('execute runs the 5-step pipeline end-to-end (mocked)', async () => {
  const prevKey = process.env.HFSY_API_KEY;
  process.env.HFSY_API_KEY = 'test-key';
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-gen-test-'));
  const calls = { logs: [], progress: [], fetch: [] };
  const restore = mockFetch(calls);
  try {
    const ctx = makeCtx(artifactDir, calls);
    const result = await execute({
      params: { images: URLS, title: '2021 Tesla Model Y', caption: 'Blue Model Y for export', artifactDir },
      ctx,
    });

    // 1) 图片全部下载（8 张）
    assert.equal(result.mode, 'ai');
    assert.equal(result.fallback, false);
    assert.equal(result.imageCount, 8);
    assert.equal(result.referenceCount, 8);
    // 生成完成后本地下载的图片与临时目录必须清理，artifactDir 只保留成片
    assert.ok(!fs.existsSync(path.join(artifactDir, 'photos')));
    assert.deepEqual(fs.readdirSync(artifactDir), ['video.mp4']);
    assert.equal(result.photos[0].localPath, undefined);

    // 2) DeepSeek 逐张识图：8 次 chat/completions，且都用本地图片的 base64 data URL
    const chats = calls.fetch.filter((f) => f.url.endsWith('/v1/chat/completions'));
    assert.equal(chats.length, 8);
    assert.ok(calls.fetch.filter((f) => f.url.endsWith('/v1/chat/completions')).every((f) => f.url.includes('chat')));
    assert.equal(result.photos[0].kind, 'exterior');
    assert.equal(result.photos[6].view, 'interior_steering');
    assert.match(result.summary, /共 8 张实拍图/);

    // 3) 分镜与提示词
    assert.equal(result.scenes[0].id, 'far_pushin');
    assert.equal(result.scenes[result.scenes.length - 1].id, 'front_hero');
    assert.equal(result.scenes[result.scenes.length - 1].endSec, 16);
    assert.match(result.videoPrompt, /一条 16 秒/);
    assert.match(result.videoPrompt, /由远及近/);
    assert.match(result.videoPrompt, /@image1/);

    // 4) 一次性视频生成 + 超分
    const creates = calls.fetch.filter((f) => f.url.endsWith('/v1/video/create')).map((f) => f.body);
    assert.equal(creates.length, 2);
    assert.equal(creates[0].model, 'sd-2.6-flash-480');
    assert.equal(creates[0].duration, 16);
    assert.equal(creates[0].orientation, 'portrait');
    assert.equal(creates[0].images.length, 8);
    assert.equal(creates[0].images[0], URLS[0]);
    assert.equal(creates[1].model, 'video-upscale');
    assert.equal(creates[1].video_url, 'https://files.example/final-480.mp4');
    assert.equal(creates[1].resolution, '1080p');

    // 5) 成片落盘 + 下游输入
    const out = path.join(artifactDir, 'video.mp4');
    assert.equal(result.path, out);
    assert.equal(result.videoPath, out);
    assert.equal(fs.statSync(out).size, 20000);
    assert.equal(result.width, 1080);
    assert.equal(result.height, 1920);
    assert.equal(result.next.skill, 'social.video_publish');
    assert.equal(result.next.params.videoPath, out);
    assert.equal(result.next.params.caption, 'Blue Model Y for export');
    assert.equal(result.videoTaskId, 'vid1');
    assert.equal(result.upscaleTaskId, 'up1');

    // 日志里不能出现密钥
    assert.ok(!calls.logs.join('\n').includes('test-key'));
  } finally {
    restore();
    if (prevKey === undefined) delete process.env.HFSY_API_KEY;
    else process.env.HFSY_API_KEY = prevKey;
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test('execute layer1: source video from vehicle detail is used directly (no AI/slideshow)', async () => {
  const prevKey = process.env.HFSY_API_KEY;
  process.env.HFSY_API_KEY = 'test-key';
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-gen-test-'));
  const calls = { logs: [], progress: [], fetch: [] };
  const restore = mockFetch(calls);
  try {
    const ctx = makeCtx(artifactDir, calls);
    const result = await execute({
      params: { videoUrl: 'https://cdn.example.com/source.mp4', artifactDir },
      ctx,
    });
    assert.equal(result.mode, 'video');
    assert.equal(result.fallback, false);
    assert.equal(result.sourceVideoUrl, 'https://cdn.example.com/source.mp4');
    assert.equal(fs.statSync(result.path).size, 30000);
    assert.equal(calls.fetch.filter((f) => f.url.includes('/v1/')).length, 0);
  } finally {
    restore();
    if (prevKey === undefined) delete process.env.HFSY_API_KEY;
    else process.env.HFSY_API_KEY = prevKey;
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test('execute layer3: <=7 images skips AI and renders local slideshow', async () => {
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-gen-test-'));
  const calls = { logs: [], progress: [], fetch: [] };
  const restore = mockFetch(calls);
  await withFakeFfmpeg(async () => {
    try {
      const prevKey = process.env.HFSY_API_KEY;
      delete process.env.HFSY_API_KEY;
      const ctx = makeCtx(artifactDir, calls);
      const result = await execute({ params: { images: URLS.slice(0, 7), artifactDir }, ctx });
      assert.equal(result.mode, 'slideshow');
      assert.equal(result.fallback, true);
      assert.match(result.fallbackReason, /images_not_enough_for_ai/);
      assert.equal(result.slideshowEffects.length, 7);
      assert.equal(fs.statSync(result.path).size, 20000);
      assert.equal(calls.fetch.length, 0);
      if (prevKey !== undefined) process.env.HFSY_API_KEY = prevKey;
    } finally {
      restore();
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
  });
});

test('execute layer2->3: AI failure (DeepSeek unusable) falls back to slideshow', async () => {
  const prevKey = process.env.HFSY_API_KEY;
  process.env.HFSY_API_KEY = 'test-key';
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-gen-test-'));
  const calls = { logs: [], progress: [], fetch: [] };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.fetch.push({ url: String(url), body: init.body });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'sorry I cannot help' } }] }), { status: 200 });
  };
  await withFakeFfmpeg(async () => {
    try {
      const ctx = makeCtx(artifactDir, calls);
      const result = await execute({ params: { images: URLS, artifactDir }, ctx });
      assert.equal(result.mode, 'slideshow');
      assert.equal(result.fallback, true);
      assert.match(result.fallbackReason, /ai_generation_failed/);
      assert.match(result.fallbackReason, /DeepSeek could not interpret/);
      assert.ok(!calls.fetch.some((f) => f.url.endsWith('/v1/video/create')));
      assert.equal(fs.statSync(result.path).size, 20000);
    } finally {
      globalThis.fetch = original;
      if (prevKey === undefined) delete process.env.HFSY_API_KEY;
      else process.env.HFSY_API_KEY = prevKey;
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
  });
});

test('execute supports upscale=false (no video-upscale call)', async () => {
  const prevKey = process.env.HFSY_API_KEY;
  process.env.HFSY_API_KEY = 'test-key';
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-gen-test-'));
  const calls = { logs: [], progress: [], fetch: [] };
  const restore = mockFetch(calls);
  try {
    const ctx = makeCtx(artifactDir, calls);
    const result = await execute({ params: { images: URLS, upscale: false, artifactDir }, ctx });
    const creates = calls.fetch.filter((f) => f.url.endsWith('/v1/video/create')).map((f) => f.body);
    assert.equal(creates.length, 1);
    assert.equal(creates[0].model, 'sd-2.6-flash-480');
    assert.equal(result.mode, 'ai');
    assert.equal(result.upscaleTaskId, '');
    assert.equal(fs.statSync(result.path).size, 20000);
  } finally {
    restore();
    if (prevKey === undefined) delete process.env.HFSY_API_KEY;
    else process.env.HFSY_API_KEY = prevKey;
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});
