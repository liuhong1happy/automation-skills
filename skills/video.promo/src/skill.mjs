// skill: video.promo@0.1.0
//
// 把车辆图片生成本地竖版营销短视频（Ken Burns 运镜 + 交叉淡入 + 可选片头/片尾卡）。
//
// 约束：
//   - 纯本地 ffmpeg，不依赖 AI 视频模型；无 npm 依赖。
//   - 用户文案只写进 textfile，绝不拼进 ffmpeg argv；图片/音乐路径走 argv 数组，
//     不经过 shell。
//   - 远端图片先用 ctx.sdk.assertPublicHttpUrl 做 SSRF 校验，再交给 downloadImages。
//   - 找不到 ffmpeg 或字体时给出明确错误/降级，不静默产出坏文件。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  InputError,
  buildRenderPlan,
  buildRenderResult,
  buildTimeline,
  isDecodableImageFile,
  normalizeParams,
} from './params.mjs';
import { findFont, resolveFfmpeg } from './ffmpeg.mjs';

export const id = 'video.promo';
export const version = '0.1.0';

const DOWNLOAD_MAX_TOTAL_BYTES = 200 * 1024 * 1024;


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

function linkFont(fontPath, workDir) {
  const target = path.join(workDir, 'font.ttf');
  try {
    fs.symlinkSync(fontPath, target);
  } catch {
    fs.copyFileSync(fontPath, target);
  }
  return target;
}

function assertLocalFile(filePath, label) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new InputError('invalid_params', `${label} does not exist: ${filePath}`);
  }
  if (!stat.isFile()) throw new InputError('invalid_params', `${label} is not a file: ${filePath}`);
  return filePath;
}

/**
 * 把 normalize 后的 images 解析成一组本地绝对路径，保持输入顺序。
 * 远端 URL 先 SSRF 校验，再一次性交给 ctx.sdk.downloadImages。
 * 下载文件放在临时 workDir 里，不污染 artifactDir；不可解码的格式直接跳过。
 */
async function resolveImagePaths(items, workDir, ctx) {
  const remoteItems = items.filter((item) => item.kind === 'url');
  const downloadDir = path.join(workDir, 'downloads');
  const indexByUrl = new Map();
  for (const item of remoteItems) {
    if (!indexByUrl.has(item.value)) indexByUrl.set(item.value, item.index);
  }
  const queues = new Map();

  const describe = (url) => {
    let host = 'unknown-host';
    try {
      host = new URL(url).hostname;
    } catch {
      // 保留 unknown-host。
    }
    const index = indexByUrl.get(url);
    return index === undefined ? `host=${host}` : `images[${index}] host=${host}`;
  };

  if (remoteItems.length > 0) {
    fs.mkdirSync(downloadDir, { recursive: true });
    for (const item of remoteItems) {
      try {
        await ctx.sdk.assertPublicHttpUrl(item.value);
      } catch (error) {
        let host = 'unknown-host';
        try {
          host = new URL(item.value).hostname;
        } catch {
          // 保留 unknown-host。
        }
        throw new InputError(
          error?.code === 'url_not_allowed' ? 'url_not_allowed' : 'invalid_params',
          `images[${item.index}] host=${host} rejected (${error?.code ?? 'invalid'})`,
        );
      }
    }

    const allowedImageHosts = new Set(remoteItems.map((item) => new URL(item.value).hostname));
    const downloaded = await ctx.sdk.downloadImages({
      urls: remoteItems.map((item) => item.value),
      artifactDir: downloadDir,
      maxTotalBytes: DOWNLOAD_MAX_TOTAL_BYTES,
      signal: ctx.signal,
      allowedImageHosts,
      onDownloaded: ({ name, bytes, index, total }) => {
        log(ctx, 'info', `image ${index + 1}/${total} downloaded: ${name} (${bytes} bytes)`);
      },
      onSkipped: (reason, url) => {
        log(ctx, 'warn', `${describe(url)} skipped (${reason})`);
      },
    });

    for (const image of Array.isArray(downloaded?.images) ? downloaded.images : []) {
      if (!isDecodableImageFile(image.name)) {
        log(
          ctx,
          'warn',
          `${describe(image.sourceUrl)} skipped `
            + `(undecodable_format=${path.extname(image.name) || 'none'})`,
        );
        continue;
      }
      const queue = queues.get(image.sourceUrl) ?? [];
      queue.push(image.name);
      queues.set(image.sourceUrl, queue);
    }
  }

  const resolved = [];
  for (const item of items) {
    if (item.kind === 'path') {
      resolved.push(assertLocalFile(item.value, `images[${item.index}]`));
      continue;
    }
    const queue = queues.get(item.value) ?? [];
    const name = queue.shift();
    if (!name) {
      log(ctx, 'warn', `images[${item.index}] has no decodable download; skipping`);
      continue;
    }
    resolved.push(assertLocalFile(path.join(downloadDir, name), `images[${item.index}]`));
  }
  return resolved;
}

function runFfmpeg(args, { cwd, signal, timeoutMs, sdk }) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), {
      cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish(new sdk.SkillError('render_failed', 'ffmpeg timed out'));
    }, Math.max(1000, timeoutMs));

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish(new sdk.AbortError());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-8000);
    });
    child.on('error', (error) => {
      finish(new sdk.SkillError('render_failed', `failed to run ffmpeg: ${error?.message ?? error}`));
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish(null);
        return;
      }
      finish(new sdk.SkillError(
        'render_failed',
        `ffmpeg exited with code ${code}: ${stderr.slice(-2000) || 'no stderr'}`,
      ));
    });
  });
}

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, timeoutMs: number, log: Function,
 *   progress: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const outDir = options.outDir;
  if (!outDir) {
    throw new sdk.SkillError(
      'invalid_params',
      'outDir is required (or let the runner inject artifactDir)',
    );
  }

  const deadline = Date.now() + options.timeoutMs;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-promo-'));
  let renderAttempted = false;
  let renderSucceeded = false;

  try {
    fs.mkdirSync(outDir, { recursive: true });
    if (options.music) assertLocalFile(options.music, 'music');

    progress(ctx, 5, 'resolving images');
    const imagePaths = await resolveImagePaths(options.images, workDir, ctx);
    if (imagePaths.length === 0) {
      throw new sdk.SkillError(
        'artifact_write_failed',
        `none of the ${options.images.length} images could be used`,
      );
    }
    log(ctx, 'info', `using ${imagePaths.length}/${options.images.length} image(s)`);

    progress(ctx, 15, 'resolving ffmpeg');
    let ffmpeg;
    try {
      ffmpeg = resolveFfmpeg();
    } catch (error) {
      throw toSkillError(error, sdk);
    }
    log(ctx, 'info', `ffmpeg: ${ffmpeg.path} (${ffmpeg.source})`);

    const fontPath = findFont();
    let fontAvailable = false;
    if (fontPath) {
      try {
        linkFont(fontPath, workDir);
        fontAvailable = true;
        log(ctx, 'info', `font: ${fontPath}`);
      } catch (error) {
        log(ctx, 'warn', `font unusable, text overlays disabled: ${error?.message ?? error}`);
      }
    } else {
      log(ctx, 'warn', 'no usable font found; text overlays and cards are disabled');
    }

    // 没有字体时跳过纯文字卡片，避免产出几秒纯色空镜。
    const hasIntro = options.hasIntro && fontAvailable;
    const hasOutro = options.hasOutro && fontAvailable;
    const timeline = buildTimeline({
      imageCount: imagePaths.length,
      durationPerImageSec: options.durationPerImageSec,
      hasIntro,
      hasOutro,
      crossfadeSec: 0.5,
    });

    const outputPath = path.join(outDir, 'video.mp4');
    const plan = buildRenderPlan({
      ffmpeg: ffmpeg.path,
      width: options.width,
      height: options.height,
      fps: options.fps,
      segments: timeline.segments,
      imagePaths,
      brand: options.brand,
      title: options.title,
      price: options.price,
      location: options.location,
      musicPath: options.music,
      outputPath,
      fontAvailable,
      crossfadeSec: timeline.crossfadeSec,
      totalSec: timeline.totalSec,
    });

    for (const textFile of plan.textFiles) {
      fs.writeFileSync(path.join(workDir, textFile.name), textFile.text, 'utf8');
    }

    progress(ctx, 45, 'rendering video');
    const remaining = Math.max(1000, deadline - Date.now());
    renderAttempted = true;
    await runFfmpeg(plan.args, { cwd: workDir, signal, timeoutMs: remaining, sdk });

    let stat;
    try {
      stat = fs.statSync(outputPath);
    } catch {
      throw new sdk.SkillError('artifact_write_failed', `ffmpeg finished but ${outputPath} is missing`);
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new sdk.SkillError('artifact_write_failed', `rendered video is empty: ${outputPath}`);
    }
    renderSucceeded = true;

    log(
      ctx,
      'info',
      `rendered ${outputPath} (${(stat.size / 1e6).toFixed(1)} MB, `
        + `${timeline.totalSec.toFixed(2)}s, ${options.width}x${options.height})`,
    );
    progress(ctx, 100, 'done');
    return buildRenderResult({
      path: outputPath,
      durationMs: timeline.totalMs,
      width: options.width,
      height: options.height,
      imagesUsed: imagePaths.length,
      ffmpeg: ffmpeg.path,
    });
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw toSkillError(error, sdk);
  } finally {
    // 渲染失败时清理可能留下的半成品，避免下游把坏文件当成成片。
    if (renderAttempted && !renderSucceeded) {
      try {
        fs.rmSync(path.join(outDir, 'video.mp4'), { force: true });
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
