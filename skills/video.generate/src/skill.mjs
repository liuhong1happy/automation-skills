// skill: video.generate@0.2.0
//
// AI 车辆视频生成（一次成片）：
//   1. 校验车辆图片数量 > 7（至少 8 张，不足直接拒绝，不下载不调用模型）；
//   2. 把所有图片下载到本地临时目录（只用于识图，成片后连同临时目录一起清理）；
//   3. 用 DeepSeek 视觉模型逐张识图，解读外观/细节/内饰场景；
//   4. 挑选 ≤10 张关键参考图，按识图结果生成「由远及近 + 查内饰」的分镜时间线提示词，
//      调用 sd-2.6-flash-480 一次性生成 15s+ 竖版视频；
//   5. 可选 video-upscale 超分到 1080p，成片写入 artifactDir/video.mp4，
//      输出 videoPath/path 直接作为 social.video_publish 等后续 skill 的输入。
//
// 约束：
//   - 密钥不进参数、不进日志：读 HFSY_API_KEY 环境变量或 ~/.ops/secrets/hfsyapi.json；
//   - 远端图片先经 ctx.sdk.assertPublicHttpUrl 做 SSRF 校验，再交给 ctx.sdk.downloadImages；
//   - 所有等待（轮询视频任务前的 sleep）都可被 ctx.signal 中断；AbortError 直接抛出。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  InputError,
  MAX_VIDEO_REF_IMAGES,
  MIN_IMAGES,
  UPSCALE_MODEL,
  buildAnalysisPayload,
  buildGenerateResult,
  buildStoryboard,
  buildVideoPrompt,
  extractVideoResult,
  fallbackAnalysis,
  normalizeParams,
  orderedRefUrls,
  parseAnalysisText,
  selectReferenceImages,
} from './params.mjs';
import { buildSlideshowPlan, resolveFfmpeg, runFfmpeg } from './slideshow.mjs';

export const id = 'video.generate';
export const version = '0.2.0';

const DEFAULT_BASE_URL = 'https://api.hfsyapi.cn';
const POLL_INTERVAL_MS = 8000;
const ANALYSIS_CONCURRENCY = 3;
const ANALYSIS_TIMEOUT_MS = 120000;
const ANALYSIS_ATTEMPTS = 3;
const MIN_USABLE_REFS = 4;
const VIDEO_CREATE_TIMEOUT_MS = 60000;
const VIDEO_POLL_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 300000;
const DOWNLOAD_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const MIN_VIDEO_BYTES = 10 * 1024;

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function progress(ctx, percent, note) {
  try {
    ctx.progress(percent, note);
  } catch {
    // 进度上报失败不影响主流程。
  }
}

// ---------------------------------------------------------------------------
// 配置：密钥只从本机环境或 secrets 文件读取，绝不写进日志
// ---------------------------------------------------------------------------

export function hfsyConfigPaths({ env = process.env, home = os.homedir() } = {}) {
  const opsHome = (env.OPS_HOME && env.OPS_HOME.trim()) || path.join(home, '.ops');
  return [
    path.join(opsHome, 'secrets', 'hfsyapi.json'),
    path.join(home, '.ops', 'secrets', 'hfsyapi.json'),
    path.join(home, '.claude', 'skills', 'hfsyapi', '.env'),
  ];
}

export function parseHfsyEnvFile(text) {
  const out = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(HFSY_API_KEY|HFSY_BASE)\s*=\s*(.+?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export function resolveHfsyConfig({ env = process.env, home = os.homedir() } = {}) {
  let apiKey = (env.HFSY_API_KEY ?? '').trim();
  let baseUrl = (env.HFSY_BASE ?? '').trim();
  if (!apiKey) {
    for (const file of hfsyConfigPaths({ env, home })) {
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      let parsed = null;
      if (file.endsWith('.json')) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      } else {
        parsed = parseHfsyEnvFile(text);
      }
      if (parsed && typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) {
        apiKey = parsed.apiKey.trim();
        if (!baseUrl && typeof parsed.baseUrl === 'string') baseUrl = parsed.baseUrl.trim();
        break;
      }
      if (parsed && typeof parsed.HFSY_API_KEY === 'string' && parsed.HFSY_API_KEY.trim()) {
        apiKey = parsed.HFSY_API_KEY.trim();
        if (!baseUrl && parsed.HFSY_BASE) baseUrl = String(parsed.HFSY_BASE).trim();
        break;
      }
    }
  }
  if (!apiKey) {
    throw new InputError(
      'missing_credentials',
      'hfsyapi API key not found: set HFSY_API_KEY or write {"apiKey":"..."} to ~/.ops/secrets/hfsyapi.json',
    );
  }
  return { apiKey, baseUrl: (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '') };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function abortableSleep(ms, ctx) {
  return new Promise((resolve, reject) => {
    const signal = ctx.signal;
    if (signal?.aborted) {
      reject(new ctx.sdk.AbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ctx.sdk.AbortError());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function timeoutSignal(ctx, ms) {
  const signals = [AbortSignal.timeout(ms)];
  if (ctx.signal) signals.push(ctx.signal);
  return AbortSignal.any ? AbortSignal.any(signals) : signals[0];
}

async function requestJson(ctx, cfg, method, urlPath, payload, { timeoutMs, expectJson = true }) {
  const url = `${cfg.baseUrl}${urlPath}`;
  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        Accept: 'application/json',
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: timeoutSignal(ctx, timeoutMs),
    });
  } catch (error) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new ctx.sdk.SkillError('upstream_timeout', `request timeout: ${method} ${urlPath}`);
    }
    throw new ctx.sdk.SkillError('upstream_error', `request failed: ${error?.message ?? error}`);
  }
  const text = await resp.text();
  let data;
  try {
    data = expectJson ? JSON.parse(text) : text;
  } catch {
    throw new ctx.sdk.SkillError('upstream_error', `non-JSON response (${resp.status}): ${text.slice(0, 200)}`);
  }
  if (!resp.ok) {
    const msg = data?.error?.message || data?.message || text.slice(0, 300);
    throw new ctx.sdk.SkillError('upstream_error', `HTTP ${resp.status}: ${msg}`);
  }
  if (data && typeof data === 'object' && data.error && !data.id && !data.choices) {
    throw new ctx.sdk.SkillError('upstream_error', `upstream error: ${JSON.stringify(data.error).slice(0, 300)}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// 第 2 步：下载全部图片到本地
// ---------------------------------------------------------------------------

async function downloadAllImages(options, photosDir, ctx) {
  const urlItems = options.images.filter((x) => x.kind === 'url');
  const byUrl = new Map();
  for (const item of urlItems) {
    if (!byUrl.has(item.value)) byUrl.set(item.value, []);
    byUrl.get(item.value).push(item.index);
  }
  const localByIndex = new Map();

  if (urlItems.length > 0) {
    fs.mkdirSync(photosDir, { recursive: true });
    for (const item of urlItems) {
      let ok = false;
      try {
        await ctx.sdk.assertPublicHttpUrl(item.value);
        ok = true;
      } catch (error) {
        if (error?.code === 'url_not_allowed') {
          throw new InputError('url_not_allowed', `images[${item.index}] rejected by URL policy (${error?.message ?? ''})`);
        }
      }
      if (!ok) throw new InputError('url_not_allowed', `images[${item.index}] rejected by URL policy`);
    }
    const allowedImageHosts = new Set(urlItems.map((x) => new URL(x.value).hostname));
    const downloaded = await ctx.sdk.downloadImages({
      urls: [...new Set(urlItems.map((x) => x.value))],
      artifactDir: photosDir,
      maxTotalBytes: DOWNLOAD_MAX_TOTAL_BYTES,
      signal: ctx.signal,
      allowedImageHosts,
      onDownloaded: ({ name, bytes, index, total }) => {
        log(ctx, 'info', `image ${index + 1}/${total} downloaded: ${name} (${bytes} bytes)`);
      },
      onSkipped: (reason, url) => {
        log(ctx, 'warn', `image skipped (${reason}) host=${safeHost(url)}`);
      },
    });
    const queues = new Map();
    for (const img of Array.isArray(downloaded?.images) ? downloaded.images : []) {
      if (!img?.sourceUrl || !img?.name) continue;
      const q = queues.get(img.sourceUrl) ?? [];
      q.push(img.name);
      queues.set(img.sourceUrl, q);
    }
    for (const [url, indices] of byUrl.entries()) {
      const names = queues.get(url) ?? [];
      for (const index of indices) {
        const name = names.shift();
        if (name) localByIndex.set(index, path.join(photosDir, name));
      }
    }
  }

  // 本地路径输入：校验存在后复制到 photosDir 统一管理。
  for (const item of options.images.filter((x) => x.kind === 'path')) {
    let stat;
    try {
      stat = fs.statSync(item.value);
    } catch {
      throw new InputError('invalid_params', `images[${item.index}] local file does not exist: ${item.value}`);
    }
    if (!stat.isFile()) {
      throw new InputError('invalid_params', `images[${item.index}] is not a file: ${item.value}`);
    }
    fs.mkdirSync(photosDir, { recursive: true });
    const ext = path.extname(item.value).toLowerCase() || '.jpg';
    const dest = path.join(photosDir, `${String(item.index).padStart(2, '0')}_local${ext}`);
    fs.copyFileSync(item.value, dest);
    localByIndex.set(item.index, dest);
  }

  const photos = [];
  for (const item of options.images) {
    const localPath = localByIndex.get(item.index) ?? '';
    photos.push({
      index: item.index,
      name: localPath ? path.basename(localPath) : '',
      localPath,
      publicUrl: item.kind === 'url' ? item.value : '',
      sourceUrl: item.kind === 'url' ? item.value : '',
      bytes: localPath ? safeSize(localPath) : 0,
    });
  }
  return photos;
}

function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown-host';
  }
}

function safeSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function imageDataUrl(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'image/jpeg';
  const b64 = fs.readFileSync(filePath).toString('base64');
  return `data:${mime};base64,${b64}`;
}

// ---------------------------------------------------------------------------
// 第 3 步：DeepSeek 逐张识图
// ---------------------------------------------------------------------------

async function analyzeOne(ctx, cfg, model, photo) {
  if (!photo.localPath) return fallbackAnalysis(photo, 'missing_local_file');
  let lastErr = '';
  for (let attempt = 1; attempt <= ANALYSIS_ATTEMPTS; attempt += 1) {
    try {
      const payload = buildAnalysisPayload({ model, imageDataUrl: imageDataUrl(photo.localPath) });
      const resp = await requestJson(ctx, cfg, 'POST', '/v1/chat/completions', payload, {
        timeoutMs: ANALYSIS_TIMEOUT_MS,
      });
      const content = resp?.choices?.[0]?.message?.content;
      const text = Array.isArray(content)
        ? content.map((c) => c?.text ?? '').join('')
        : String(content ?? '');
      const parsed = parseAnalysisText(text);
      if (parsed) return parsed;
      lastErr = 'unparseable_analysis';
    } catch (error) {
      if (isAbort(error, ctx.sdk) || ctx.signal?.aborted) throw error;
      if (error?.code === 'missing_credentials') throw error;
      lastErr = error?.message ?? String(error);
    }
    if (attempt < ANALYSIS_ATTEMPTS) await abortableSleep(800 * attempt, ctx);
  }
  return fallbackAnalysis(photo, lastErr);
}

async function analyzeAll(ctx, cfg, model, photos) {
  const results = new Array(photos.length);
  let cursor = 0;
  let done = 0;
  const worker = async () => {
    while (cursor < photos.length) {
      const i = cursor;
      cursor += 1;
      results[i] = await analyzeOne(ctx, cfg, model, photos[i]);
      if (results[i].error) {
        log(ctx, 'warn', `photo ${i} analysis fallback (${results[i].error})`);
      }
      done += 1;
      progress(ctx, 20 + Math.round((done / photos.length) * 25), `interpreting photos ${done}/${photos.length}`);
      log(ctx, 'info', `photo ${i} interpreted: ${results[i].kind}/${results[i].view} usable=${results[i].usable}`);
    }
  };
  const n = Math.min(ANALYSIS_CONCURRENCY, photos.length);
  await Promise.all(Array.from({ length: n }, () => worker()));
  return photos.map((p, i) => ({ ...p, ...results[i] }));
}

// ---------------------------------------------------------------------------
// 第 4 步：一次性生成视频 + 超分 + 下载
// ---------------------------------------------------------------------------

async function waitVideoTask(ctx, cfg, taskId, label, deadline) {
  let lastNote = '';
  let pollErrors = 0;
  while (true) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (Date.now() > deadline) {
      throw new ctx.sdk.SkillError('timeout', `${label} task ${taskId} not finished before deadline`);
    }
    let resp;
    try {
      resp = await requestJson(ctx, cfg, 'GET', `/v1/video/query/${encodeURIComponent(taskId)}`, null, {
        timeoutMs: VIDEO_POLL_TIMEOUT_MS,
      });
      pollErrors = 0;
    } catch (error) {
      if (isAbort(error, ctx.sdk) || ctx.signal?.aborted) throw error;
      const msg = error?.message ?? String(error);
      // 4xx（除 429 限流）是确定性错误，直接失败；网络抖动/超时/5xx 继续轮询到 deadline。
      if (/HTTP 4\d\d/.test(msg) && !/HTTP 429/.test(msg)) throw error;
      pollErrors += 1;
      log(ctx, 'warn', `${label} poll error #${pollErrors}: ${msg}`);
      await abortableSleep(Math.min(POLL_INTERVAL_MS * (1 + pollErrors), 30000), ctx);
      continue;
    }
    const r = extractVideoResult(resp);
    const note = `${label} ${r.status || 'pending'}${r.progress != null ? ` ${r.progress}%` : ''}`;
    if (note !== lastNote) {
      log(ctx, 'info', `${note} (${taskId})`);
      lastNote = note;
    }
    if (r.status === 'completed' || r.status === 'succeeded') {
      if (!r.url) throw new ctx.sdk.SkillError('upstream_error', `${label} completed without video url`);
      return r;
    }
    if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(r.status) || r.failReason) {
      throw new ctx.sdk.SkillError(
        'generation_failed',
        `${label} failed: ${r.failReason || r.status || 'unknown'}`,
      );
    }
    await abortableSleep(POLL_INTERVAL_MS, ctx);
  }
}

async function createVideoTask(ctx, cfg, payload) {
  const resp = await requestJson(ctx, cfg, 'POST', '/v1/video/create', payload, {
    timeoutMs: VIDEO_CREATE_TIMEOUT_MS,
  });
  const taskId = resp?.id || resp?.data?.id;
  if (!taskId) {
    const msg = resp?.message || resp?.error?.message || JSON.stringify(resp).slice(0, 200);
    throw new ctx.sdk.SkillError('upstream_error', `create video failed: ${msg}`);
  }
  return taskId;
}

async function downloadVideo(ctx, url, dest) {
  let resp;
  try {
    resp = await fetch(url, {
      headers: { 'User-Agent': 'automation-video-generate/0.1' },
      signal: timeoutSignal(ctx, DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    throw new ctx.sdk.SkillError('artifact_write_failed', `download video failed: ${error?.message ?? error}`);
  }
  if (!resp.ok) {
    throw new ctx.sdk.SkillError('artifact_write_failed', `download video HTTP ${resp.status}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < MIN_VIDEO_BYTES) {
    throw new ctx.sdk.SkillError('artifact_write_failed', `downloaded video is too small (${buf.length} bytes)`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  return buf.length;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const artifactDir = typeof params?.artifactDir === 'string' ? params.artifactDir.trim() : '';
  if (!artifactDir || !path.isAbsolute(artifactDir)) {
    throw new sdk.SkillError('invalid_params', 'artifactDir is required (injected by runner as an absolute path)');
  }

  const deadline = Date.now() + options.timeoutMs;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-generate-'));
  // 下载的图片只放在临时目录，成片后随 workDir 一起清理，不在 artifactDir 长期堆积。
  const photosDir = path.join(workDir, 'photos');
  const outputPath = path.join(artifactDir, 'video.mp4');
  const width = options.aspect === '9:16' ? 1080 : 1920;
  const height = options.aspect === '9:16' ? 1920 : 1080;
  let wroteOutput = false;
  const fallbackReasons = [];
  // 清理上一次失败尝试可能留下的成片，避免把旧文件当成新成片。
  try { fs.rmSync(outputPath, { force: true }); } catch { /* ignore */ }

  try {
    fs.mkdirSync(artifactDir, { recursive: true });
    log(
      ctx,
      'info',
      `start: ${options.images.length} images, sourceVideo=${options.videoUrl ? 'yes' : 'no'}, `
        + `${options.durationSec}s, ${options.aspect}, video=${options.videoModel}, analysis=${options.analysisModel}`,
    );

    // ---- 第一层：车辆详情自带视频 → 直接下载使用 ----
    if (options.videoUrl) {
      progress(ctx, 15, 'downloading source video');
      try {
        if (typeof ctx.sdk.assertPublicHttpUrl === 'function') {
          await ctx.sdk.assertPublicHttpUrl(options.videoUrl);
        }
        const bytes = await downloadVideo(ctx, options.videoUrl, outputPath);
        wroteOutput = true;
        log(ctx, 'info', `layer1: using source vehicle video ${options.videoUrl} (${(bytes / 1e6).toFixed(1)} MB)`);
        progress(ctx, 100, 'done');
        return buildGenerateResult({
          options,
          mode: 'video',
          fallback: false,
          sourceVideoUrl: options.videoUrl,
          outputPath,
          outputBytes: bytes,
          upscale: { width, height },
        });
      } catch (error) {
        if (isAbort(error, sdk) || signal?.aborted) throw error;
        const reason = `video_download_failed: ${error?.message ?? error}`;
        fallbackReasons.push(reason);
        log(ctx, 'warn', `layer1 source video failed, falling back: ${reason}`);
      }
    }

    if (options.images.length === 0) {
      throw new sdk.SkillError(
        'artifact_write_failed',
        `no source video available and no images to fall back to (${fallbackReasons.join('; ') || 'no input'})`,
      );
    }

    // ---- 下载全部图片到临时目录（第二/三层共用）----
    progress(ctx, 8, 'downloading images');
    let photos = await downloadAllImages(options, photosDir, ctx);
    const localPhotos = photos.filter((p) => p.localPath);
    if (localPhotos.length === 0) {
      throw new sdk.SkillError(
        'invalid_params',
        `none of the ${options.images.length} images could be downloaded: indexes ${photos.map((m) => m.index).join(',')}`,
      );
    }
    photos = localPhotos;
    log(ctx, 'info', `downloaded ${photos.length}/${options.images.length} images to ${photosDir}`);

    // ---- 第二层：无视频且图片 > 7 张 → DeepSeek 识图 + AI 生成 ----
    const publicUrlCount = photos.filter((p) => p.publicUrl).length;
    const imagesOverSeven = photos.length > MIN_IMAGES - 1;
    let analyzed = photos.map((p) => ({
      ...p, kind: 'other', view: 'other', description: '', usable: false,
    }));
    let references = [];
    let scenes = [];
    let videoPrompt = '';
    let videoTaskId = '';
    let upscaleTaskId = '';

    if (imagesOverSeven && publicUrlCount > MIN_IMAGES - 1) {
      try {
        const config = resolveHfsyConfig();

        progress(ctx, 20, 'interpreting photos with DeepSeek');
        analyzed = await analyzeAll(ctx, config, options.analysisModel, photos);
        const usableCount = analyzed.filter((p) => p.usable).length;
        if (usableCount === 0) {
          throw new sdk.SkillError(
            'analysis_failed',
            `DeepSeek could not interpret any of the ${analyzed.length} photos as usable reference images`,
          );
        }
        log(ctx, 'info', `DeepSeek analysis done: usable=${usableCount}/${analyzed.length}`);

        references = selectReferenceImages(analyzed, MAX_VIDEO_REF_IMAGES);
        if (references.length < MIN_USABLE_REFS) {
          throw new sdk.SkillError(
            'analysis_failed',
            `only ${references.length} usable reference image(s) after DeepSeek analysis (need >= ${MIN_USABLE_REFS})`,
          );
        }
        scenes = buildStoryboard(references, options.durationSec);
        videoPrompt = buildVideoPrompt({
          references,
          scenes,
          title: options.title,
          price: options.price,
          style: options.style,
          extraPrompt: options.extraPrompt,
        });
        const refUrls = orderedRefUrls(references);
        log(
          ctx,
          'info',
          `storyboard: ${scenes.map((s) => `${s.id}@${s.startSec}-${s.endSec}s`).join(', ')}; refs=${refUrls.length}`,
        );

        progress(ctx, 50, 'generating video');
        videoTaskId = await createVideoTask(ctx, config, {
          model: options.videoModel,
          prompt: videoPrompt,
          images: refUrls,
          orientation: options.orientation,
          duration: options.durationSec,
        });
        log(ctx, 'info', `video task created: ${videoTaskId}`);
        const videoResult = await waitVideoTask(ctx, config, videoTaskId, 'video', deadline);

        let upscaleResult = null;
        let finalUrl = videoResult.url;
        if (options.upscale) {
          progress(ctx, 80, 'upscaling video');
          upscaleTaskId = await createVideoTask(ctx, config, {
            model: UPSCALE_MODEL,
            video_url: videoResult.url,
            resolution: options.upscaleResolution,
          });
          log(ctx, 'info', `upscale task created: ${upscaleTaskId}`);
          upscaleResult = await waitVideoTask(ctx, config, upscaleTaskId, 'upscale', deadline);
          finalUrl = upscaleResult.url;
        }

        progress(ctx, 92, 'downloading final video');
        const bytes = await downloadVideo(ctx, finalUrl, outputPath);
        wroteOutput = true;
        log(ctx, 'info', `layer2 AI video saved: ${outputPath} (${(bytes / 1e6).toFixed(1)} MB)`);
        progress(ctx, 100, 'done');
        return buildGenerateResult({
          options,
          photos: analyzed,
          references,
          scenes: scenes.map((s) => ({
            ...s,
            refs: s.refIndices.map((ri) => {
              const r = references.find((x) => x.refIndex === ri);
              return r ? `@image${ri}(${r.view})` : `@image${ri}`;
            }),
          })),
          prompt: videoPrompt,
          video: { taskId: videoTaskId },
          upscale: options.upscale
            ? { taskId: upscaleTaskId, width, height }
            : { taskId: '', width, height },
          mode: 'ai',
          fallback: fallbackReasons.length > 0,
          fallbackReason: fallbackReasons.join('; '),
          outputPath,
          outputBytes: bytes,
        });
      } catch (error) {
        if (isAbort(error, sdk) || signal?.aborted) throw error;
        const reason = `ai_generation_failed: ${error?.message ?? error}`;
        fallbackReasons.push(reason);
        log(ctx, 'warn', `layer2 AI generation failed, falling back to local slideshow: ${reason}`);
        if (wroteOutput) {
          try { fs.rmSync(outputPath, { force: true }); } catch { /* ignore */ }
          wroteOutput = false;
        }
      }
    } else {
      const reason = imagesOverSeven
        ? `ai_skipped: only ${publicUrlCount} public https image(s)`
        : `images_not_enough_for_ai (${photos.length} <= 7)`;
      fallbackReasons.push(reason);
      log(ctx, 'info', `layer2 skipped: ${reason}`);
    }

    // ---- 第三层：本机 ffmpeg 图片轮播（多种运镜/转场/切图风格）----
    progress(ctx, 80, 'rendering local slideshow');
    const ffmpeg = resolveFfmpeg();
    if (!ffmpeg) {
      throw new sdk.SkillError(
        'ffmpeg_not_found',
        'ffmpeg not found: install it (brew install ffmpeg), set VIDEO_GENERATE_FFMPEG_BIN / VIDEO_PROMO_FFMPEG_BIN, '
          + 'or install imageio-ffmpeg (python3 -m pip install imageio-ffmpeg)',
      );
    }
    log(ctx, 'info', `layer3 slideshow ffmpeg: ${ffmpeg.path} (${ffmpeg.source})`);
    const plan = buildSlideshowPlan({
      ffmpeg: ffmpeg.path,
      imagePaths: photos.map((p) => p.localPath),
      width,
      height,
      durationSec: options.durationSec,
      outputPath,
    });
    try {
      await runFfmpeg(plan.args, {
        signal,
        timeoutMs: Math.max(5000, deadline - Date.now()),
        onAbort: () => new sdk.AbortError(),
      });
    } catch (error) {
      if (isAbort(error, sdk) || signal?.aborted) throw error;
      throw new sdk.SkillError('render_failed', `slideshow ffmpeg failed: ${error?.message ?? error}`);
    }
    let stat;
    try {
      stat = fs.statSync(outputPath);
    } catch {
      throw new sdk.SkillError('render_failed', `ffmpeg finished but ${outputPath} is missing`);
    }
    if (!stat.isFile() || stat.size < MIN_VIDEO_BYTES) {
      throw new sdk.SkillError('render_failed', `slideshow output is empty: ${outputPath}`);
    }
    wroteOutput = true;
    log(
      ctx,
      'info',
      `layer3 slideshow saved: ${outputPath} (${(stat.size / 1e6).toFixed(1)} MB, `
        + `${plan.effects.length} images, effects=${plan.effects.map((e) => `${e.motion}/${e.style}/${e.transition}`).join(',')})`,
    );
    progress(ctx, 100, 'done');
    return buildGenerateResult({
      options,
      photos: analyzed,
      mode: 'slideshow',
      fallback: true,
      fallbackReason: fallbackReasons.join('; ') || 'slideshow_selected',
      slideshowEffects: plan.effects,
      upscale: { width, height },
      outputPath,
      outputBytes: stat.size,
    });
  } catch (error) {
    if (isAbort(error, sdk) || signal?.aborted) throw error;
    throw toSkillError(error, sdk);
  } finally {
    if (!wroteOutput) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {
        // 清理失败不影响原始错误。
      }
    }
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响结果。
    }
  }
}
