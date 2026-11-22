// skill: vehicle.images@0.1.0
//
// 下载车辆图片 -> 统一缩放/压缩 -> 可选水印 -> 按输入顺序写入 artifactDir。
//
// 明确的前置条件：
//   - 输入是 https 图片地址，或位于 runner 注入的 artifactDir 内的本地路径；
//     本地路径执行时用 realpath + O_NOFOLLOW 复核并复制到私有工作目录；
//   - 远端图片需要 runner 注入 ctx.sdk.downloadImages / assertPublicHttpUrl，
//     否则直接 invalid_params（本 skill 不自己发网络请求）；
//   - 输出只能写 runner 注入的 artifactDir（可用 outDir 指定其子目录），最终文件用
//     O_EXCL 独占创建，拒绝 symlink；
//   - 单张失败写入 errors[]，全部失败时返回 {ok:false, errors}，绝不静默返回 0 张。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  InputError,
  MAX_INPUT_DIMENSION,
  MAX_INPUT_PIXELS,
  MAX_LOCAL_INPUT_BYTES,
  MAX_LOCAL_INPUT_TOTAL_BYTES,
  MAX_OUTPUT_BYTES,
  buildFfmpegArgs,
  buildFilter,
  buildImagesResult,
  isDecodableImageFile,
  isPathInside,
  normalizeParams,
  outputName,
  resolveBudget,
} from './params.mjs';
import { readImageDimensions, validateImageDimensions } from './image-header.mjs';
import { findFont, resolveFfmpeg } from './ffmpeg.mjs';

export const id = 'vehicle.images';
export const version = '0.1.0';

const DOWNLOAD_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const PROCESS_TIMEOUT_MAX_MS = 120000;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const HEADER_READ_BYTES = 1024 * 1024;

function toSkillError(error, sdk) {
  if (error instanceof InputError || error instanceof SkillPathError) {
    return new sdk.SkillError(error.code, error.message);
  }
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

function describeSource(item) {
  const source = item.source ?? item.value ?? '';
  if (item.kind === 'path') return `images[${item.index}] ${source}`;
  try {
    return `images[${item.index}] host=${new URL(source).hostname}`;
  } catch {
    return `images[${item.index}] host=unknown-host`;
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

/**
 * 确保 dir 的 realpath 位于 rootReal 内；不存在时先找最近的已存在祖先做校验，
 * 再 mkdir 并复核。返回 dir 的 realpath。
 */
function ensureDirInside(rootReal, dir) {
  const resolved = path.resolve(dir);
  if (!isPathInside(resolved, rootReal)) {
    throw new SkillPathError('artifact_write_failed', 'output directory escapes artifactDir');
  }

  let probe = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      if (!isPathInside(real, rootReal)) {
        throw new SkillPathError('artifact_write_failed', 'output directory escapes artifactDir');
      }
      break;
    } catch (error) {
      if (error instanceof SkillPathError) throw error;
      if (error?.code !== 'ENOENT') {
        throw new SkillPathError(
          'artifact_write_failed',
          `cannot inspect output directory: ${error?.message ?? error}`,
        );
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new SkillPathError('artifact_write_failed', 'output directory has no existing ancestor');
      }
      probe = parent;
    }
  }

  fs.mkdirSync(resolved, { recursive: true });
  const real = fs.realpathSync(resolved);
  if (!isPathInside(real, rootReal)) {
    throw new SkillPathError('artifact_write_failed', 'output directory escapes artifactDir');
  }
  return real;
}

/** 供 execute 内部抛出的路径错误；顶层再转换成 ctx.sdk.SkillError。 */
class SkillPathError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillPathError';
    this.code = code;
  }
}

/**
 * 独占写文件：拒绝 symlink，创建时使用 O_EXCL（'wx'），写入后 fsync。
 * dirReal 必须是已经 realpath 过的 artifactDir 子目录。
 */
function writeArtifactExclusive(dirReal, name, data, displayDir = dirReal) {
  if (
    typeof name !== 'string'
    || name === ''
    || name === '.'
    || name === '..'
    || name !== path.basename(name)
    || /[\\/\u0000]/.test(name)
  ) {
    throw new SkillPathError('artifact_write_failed', `unsafe artifact name: ${JSON.stringify(name)}`);
  }
  const target = path.join(dirReal, name);
  if (!isPathInside(target, dirReal)) {
    throw new SkillPathError('artifact_write_failed', 'artifact path escapes output directory');
  }

  let existing = null;
  try {
    existing = fs.lstatSync(target);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new SkillPathError(
        'artifact_write_failed',
        `cannot inspect artifact target: ${error?.message ?? error}`,
      );
    }
  }
  if (existing?.isSymbolicLink()) {
    throw new SkillPathError('artifact_write_failed', 'refusing to write through a symlink');
  }
  if (existing) {
    if (!existing.isFile()) {
      throw new SkillPathError('artifact_write_failed', 'artifact target is not a regular file');
    }
    fs.unlinkSync(target);
  }

  let fd = null;
  try {
    // 'wx' = O_CREAT|O_EXCL|O_WRONLY：即使 lstat 后被塞入 symlink 也会 EEXIST。
    fd = fs.openSync(target, 'wx', 0o600);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) {
      throw new SkillPathError('artifact_write_failed', `output is empty: ${name}`);
    }
    // 对外返回调用方传入的 artifactDir/outDir 路径（macOS /var -> /private/var
    // 这类 realpath 差异不应泄漏到结果里）。
    return { path: path.join(displayDir, name), bytes: stat.size };
  } catch (error) {
    if (error instanceof SkillPathError) throw error;
    throw new SkillPathError(
      'artifact_write_failed',
      `failed to write ${name}: ${error?.message ?? error}`,
    );
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 已关闭 */ }
    }
  }
}

/** 只读文件头，用于在完整解码前检查下载图片的宽高。 */
function readFileHead(filePath, maxBytes = HEADER_READ_BYTES) {
  let fd = null;
  try {
    const linkStat = fs.lstatSync(filePath);
    if (!linkStat.isFile()) return null;
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0),
    );
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(maxBytes, size));
    if (buffer.length === 0) return null;
    fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 已关闭 */ }
    }
  }
}

function safeDownloadName(name) {
  if (typeof name !== 'string' || name === '') return null;
  if (name === '.' || name === '..') return null;
  if (name !== path.basename(name)) return null;
  if (/[\\/\u0000]/.test(name)) return null;
  if (!isDecodableImageFile(name)) return null;
  return name;
}

/**
 * 把一个本地图片读进私有 workDir：
 *   - 词法 containment（参数阶段已做）+ realpath containment；
 *   - O_NOFOLLOW 打开最终路径，避免 symlink 指向任意本地文件；
 *   - stat 大小上限 + 图片头宽高/像素上限；
 *   - 复制到 workDir 后再交给 ffmpeg，消除检查与解码之间的 TOCTOU 窗口。
 */
function loadLocalImage(item, { rootReal, workDir, totalBytes }) {
  const target = item.value;
  if (!isPathInside(target, rootReal)) {
    return { error: 'local image escapes artifactDir' };
  }

  let fd = null;
  try {
    // 先 lstat 挡住 symlink/FIFO/设备；O_NONBLOCK 防止检查与 open 之间被换成 FIFO
    // 后卡住，fstat 再复核一次。
    const linkStat = fs.lstatSync(target);
    if (linkStat.isSymbolicLink()) return { error: 'local image must not be a symlink' };
    if (!linkStat.isFile()) return { error: 'local image is not a regular file' };
    fd = fs.openSync(
      target,
      fs.constants.O_RDONLY | O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0),
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: 'local image is not a regular file' };
    if (stat.size > MAX_LOCAL_INPUT_BYTES) {
      return { error: `local image exceeds ${MAX_LOCAL_INPUT_BYTES} bytes` };
    }
    if (totalBytes.value + stat.size > MAX_LOCAL_INPUT_TOTAL_BYTES) {
      return { error: `local images exceed ${MAX_LOCAL_INPUT_TOTAL_BYTES} bytes in total` };
    }

    const real = fs.realpathSync(target);
    if (!isPathInside(real, rootReal)) {
      return { error: 'local image realpath escapes artifactDir' };
    }

    const buffer = fs.readFileSync(fd);
    const dimensions = validateImageDimensions(readImageDimensions(buffer), {
      maxDimension: MAX_INPUT_DIMENSION,
      maxPixels: MAX_INPUT_PIXELS,
    });
    if (!dimensions.ok) return { error: dimensions.reason };

    totalBytes.value += buffer.length;
    const workName = `input-${item.index}${path.extname(target).toLowerCase()}`;
    const workPath = path.join(workDir, workName);
    fs.writeFileSync(workPath, buffer, { mode: 0o600, flag: 'wx' });
    return { path: workPath, bytes: buffer.length };
  } catch (error) {
    if (error?.code === 'ELOOP') return { error: 'local image must not be a symlink' };
    return { error: `local image is not readable: ${error?.message ?? error}` };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 已关闭 */ }
    }
  }
}

/**
 * 把输入解析成一组本地可读文件，保持输入顺序。
 * 远端 URL 先逐个 assertPublicHttpUrl，再一次性 downloadImages；
 * 每个解析不到的输入都生成一条 errors[]，不静默丢弃。
 */
async function resolveSources(options, workDir, ctx) {
  const resolved = [];
  const errors = [];
  const remoteItems = [];

  // 只信任 runner 注入的 artifactDir；调用方无法通过 inputRoot 扩大读取范围。
  const inputRoot = options.artifactDir;
  let rootReal;
  try {
    rootReal = fs.realpathSync(inputRoot);
    if (!fs.statSync(rootReal).isDirectory()) throw new Error('not a directory');
  } catch (error) {
    throw new InputError(
      'invalid_params',
      `artifactDir is not a readable directory: ${error?.message ?? error}`,
    );
  }
  const totalBytes = { value: 0 };

  for (const item of options.images) {
    if (item.kind !== 'path') {
      remoteItems.push(item);
      continue;
    }
    // params 阶段的 containment 基于词法路径；这里把路径映射到 realpath 根下，
    // 防止 artifactDir 本身是 symlink 时被误判为越界。
    const relative = path.relative(path.resolve(inputRoot), path.resolve(item.value));
    const candidate = path.join(rootReal, relative);
    const loaded = loadLocalImage(
      { ...item, value: candidate },
      { rootReal, workDir, totalBytes },
    );
    if (loaded.error) {
      errors.push({
        index: item.index,
        source: item.value,
        code: 'invalid_params',
        message: loaded.error,
      });
      continue;
    }
    resolved.push({
      index: item.index,
      kind: 'path',
      source: item.value,
      path: loaded.path,
      bytes: loaded.bytes,
    });
  }

  if (remoteItems.length > 0) {
    if (typeof ctx.sdk?.downloadImages !== 'function'
      || typeof ctx.sdk?.assertPublicHttpUrl !== 'function') {
      throw new InputError(
        'invalid_params',
        'remote images require runner-injected ctx.sdk.downloadImages and assertPublicHttpUrl',
      );
    }

    const valid = [];
    for (const item of remoteItems) {
      try {
        const checked = await ctx.sdk.assertPublicHttpUrl(item.value);
        if (checked && typeof checked === 'object' && checked.protocol && checked.protocol !== 'https:') {
          throw Object.assign(new Error('non-https URL'), { code: 'url_not_allowed' });
        }
        if (
          options.allowedHosts !== null
          && !options.allowedHosts.includes(new URL(item.value).hostname.toLowerCase())
        ) {
          throw Object.assign(new Error('host not allowed'), { code: 'url_not_allowed' });
        }
        valid.push(item);
      } catch (error) {
        errors.push({
          index: item.index,
          source: item.value,
          code: error?.code === 'url_not_allowed' ? 'url_not_allowed' : 'invalid_params',
          message: `image URL rejected (${error?.code ?? 'invalid'})`,
        });
      }
    }

    if (valid.length > 0) {
      const downloadDir = path.join(workDir, 'downloads');
      let downloadDirReal;
      try {
        fs.mkdirSync(downloadDir, { recursive: true });
        downloadDirReal = fs.realpathSync(downloadDir);
      } catch (error) {
        throw new InputError(
          'artifact_write_failed',
          `cannot create download directory: ${error?.message ?? error}`,
        );
      }
      const urls = [...new Set(valid.map((item) => item.value))];
      const allowedImageHosts = new Set(
        (options.allowedHosts !== null
          ? options.allowedHosts
          : urls.map((url) => new URL(url).hostname))
          .map((host) => host.toLowerCase()),
      );
      let downloaded = { images: [] };
      try {
        downloaded = await ctx.sdk.downloadImages({
          urls,
          artifactDir: downloadDir,
          maxTotalBytes: DOWNLOAD_MAX_TOTAL_BYTES,
          signal: ctx.signal,
          allowedImageHosts,
          onDownloaded: ({ name, bytes, index, total }) => {
            log(ctx, 'info', `image ${index + 1}/${total} downloaded: ${name} (${bytes} bytes)`);
          },
          onSkipped: (reason, url) => {
            let host = 'unknown-host';
            try { host = new URL(url).hostname; } catch { /* 保留默认值 */ }
            log(ctx, 'warn', `host=${host} skipped (${reason})`);
          },
        });
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        log(ctx, 'warn', `batch download failed: ${error?.message ?? error}`);
      }

      const byUrl = new Map();
      for (const image of Array.isArray(downloaded?.images) ? downloaded.images : []) {
        if (image?.sourceUrl && image?.name) byUrl.set(image.sourceUrl, image.name);
      }

      for (const item of valid) {
        const name = byUrl.get(item.value);
        if (!name) {
          errors.push({
            index: item.index,
            source: item.value,
            code: 'download_failed',
            message: 'download skipped or response was not an image',
          });
          continue;
        }
        const safeName = safeDownloadName(name);
        if (!safeName) {
          errors.push({
            index: item.index,
            source: item.value,
            code: 'download_failed',
            message: 'downloaded file name is unsafe or lacks an image extension',
          });
          continue;
        }
        let downloadedPath;
        try {
          downloadedPath = fs.realpathSync(path.join(downloadDir, safeName));
          const stat = fs.statSync(downloadedPath);
          if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LOCAL_INPUT_BYTES) {
            throw new Error('not a usable image file');
          }
        } catch {
          errors.push({
            index: item.index,
            source: item.value,
            code: 'download_failed',
            message: 'downloaded file is missing or not a regular image',
          });
          continue;
        }
        if (!isPathInside(downloadedPath, downloadDirReal)) {
          errors.push({
            index: item.index,
            source: item.value,
            code: 'download_failed',
            message: 'downloaded file escaped the download directory',
          });
          continue;
        }
        let dimensions;
        try {
          dimensions = validateImageDimensions(readImageDimensions(readFileHead(downloadedPath)), {
            maxDimension: MAX_INPUT_DIMENSION,
            maxPixels: MAX_INPUT_PIXELS,
          });
        } catch (error) {
          dimensions = { ok: false, reason: `cannot read downloaded image header: ${error?.message ?? error}` };
        }
        if (!dimensions.ok) {
          errors.push({
            index: item.index,
            source: item.value,
            code: 'download_failed',
            message: dimensions.reason,
          });
          continue;
        }
        resolved.push({
          index: item.index,
          kind: 'url',
          source: item.value,
          path: downloadedPath,
        });
      }
    }
  }

  resolved.sort((a, b) => a.index - b.index);
  errors.sort((a, b) => a.index - b.index);
  return { resolved, errors };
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
      finish(new sdk.SkillError('process_failed', 'ffmpeg timed out'));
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
      finish(new sdk.SkillError(
        'process_failed',
        `failed to run ffmpeg: ${error?.message ?? error}`,
      ));
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish(null);
        return;
      }
      finish(new sdk.SkillError(
        'process_failed',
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

  if (!options.artifactDir) {
    throw new sdk.SkillError(
      'invalid_params',
      'artifactDir is required (the runner injects it; outDir may only point inside it)',
    );
  }

  // runner 的执行预算与参数预算取较小值；ctx.timeoutMs 缺失时只用参数预算。
  const deadline = Date.now() + resolveBudget(options.timeoutMs, ctx?.timeoutMs);

  let workDir;
  try {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vehicle-images-'));
  } catch (error) {
    throw new sdk.SkillError(
      'artifact_write_failed',
      `cannot create working directory: ${error?.message ?? error}`,
    );
  }

  try {
    // artifactDir 由 runner 注入；先 realpath 再推导 outDir，任何 symlink 逃逸都拒绝。
    let artifactRootReal;
    try {
      fs.mkdirSync(options.artifactDir, { recursive: true });
      artifactRootReal = fs.realpathSync(options.artifactDir);
      if (!fs.statSync(artifactRootReal).isDirectory()) {
        throw new Error('not a directory');
      }
    } catch (error) {
      throw new sdk.SkillError(
        'artifact_write_failed',
        `cannot prepare artifactDir: ${error?.message ?? error}`,
      );
    }
    const outRelative = path.relative(path.resolve(options.artifactDir), path.resolve(options.outDir));
    if (outRelative.startsWith('..') || path.isAbsolute(outRelative)) {
      throw new sdk.SkillError('invalid_params', 'outDir must stay inside artifactDir');
    }
    const outDirReal = ensureDirInside(
      artifactRootReal,
      outRelative === '' ? artifactRootReal : path.join(artifactRootReal, outRelative),
    );

    progress(ctx, 5, 'resolving images');
    const { resolved, errors } = await resolveSources(options, workDir, ctx);
    const requested = options.images.length;
    log(ctx, 'info', `resolved ${resolved.length}/${requested} image(s)`);

    // 全部下载/校验失败：明确返回 ok:false，而不是让下游以为「0 张图」是成功。
    if (resolved.length === 0) {
      progress(ctx, 100, 'no images processed');
      return buildImagesResult({
        requested,
        artifactDir: options.artifactDir,
        images: [],
        errors,
      });
    }

    progress(ctx, 25, 'resolving ffmpeg');
    let ffmpeg;
    try {
      ffmpeg = resolveFfmpeg();
    } catch (error) {
      throw toSkillError(error, sdk);
    }
    log(ctx, 'info', `ffmpeg: ${ffmpeg.path} (${ffmpeg.source})`);

    const watermark = Boolean(options.watermark);
    if (watermark) {
      const fontPath = findFont();
      if (!fontPath) {
        // 要求水印却找不到字体时显式失败，绝不静默输出无水印图。
        throw new sdk.SkillError(
          'invalid_params',
          'watermark requested but no usable font was found',
        );
      }
      linkFont(fontPath, workDir);
      fs.writeFileSync(path.join(workDir, 'watermark.txt'), options.watermark, 'utf8');
      log(ctx, 'info', `watermark enabled (${options.watermarkPosition})`);
    }

    const filter = buildFilter({
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
      canvas: options.canvas,
      background: options.background,
      watermark,
      watermarkPosition: options.watermarkPosition,
      watermarkOpacity: options.watermarkOpacity,
      watermarkFontSize: options.watermarkFontSize,
    });

    const images = [];
    for (const item of resolved) {
      if (Date.now() >= deadline) {
        errors.push({
          index: item.index,
          source: item.source,
          code: 'process_failed',
          message: 'run timed out before this image was processed',
        });
        continue;
      }

      const order = images.length + 1;
      const name = outputName(order - 1, options.format);
      // ffmpeg 只写私有 workDir；成功后再用 O_EXCL 复制进 artifactDir，避免 symlink 写入。
      const tempOutput = path.join(workDir, `out-${order}${path.extname(name)}`);
      try {
        const remaining = Math.max(1000, Math.min(deadline - Date.now(), PROCESS_TIMEOUT_MAX_MS));
        await runFfmpeg(
          buildFfmpegArgs({
            ffmpeg: ffmpeg.path,
            inputPath: item.path,
            outputPath: tempOutput,
            filter,
            format: options.format,
            quality: options.quality,
          }),
          { cwd: workDir, signal, timeoutMs: remaining, sdk },
        );

        let stat;
        try {
          stat = fs.statSync(tempOutput);
        } catch {
          throw new sdk.SkillError(
            'artifact_write_failed',
            `ffmpeg finished but output is missing: ${name}`,
          );
        }
        if (!stat.isFile() || stat.size === 0) {
          throw new sdk.SkillError('artifact_write_failed', `output is empty: ${name}`);
        }
        if (stat.size > MAX_OUTPUT_BYTES) {
          throw new sdk.SkillError(
            'artifact_write_failed',
            `output exceeds ${MAX_OUTPUT_BYTES} bytes: ${name}`,
          );
        }

        const outputBuffer = fs.readFileSync(tempOutput);
        // aspect=source 时没有固定画布，直接读输出图片头拿到真实宽高。
        const outputDimensions = readImageDimensions(outputBuffer);
        const written = writeArtifactExclusive(outDirReal, name, outputBuffer, options.outDir);
        images.push({
          index: item.index,
          order,
          name,
          path: written.path,
          source: item.source,
          bytes: written.bytes,
          width: outputDimensions?.width ?? options.canvas?.width ?? null,
          height: outputDimensions?.height ?? options.canvas?.height ?? null,
          format: options.format,
          watermarked: watermark,
        });
        log(ctx, 'info', `${name} <- ${describeSource(item)} (${written.bytes} bytes)`);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        try { fs.rmSync(tempOutput, { force: true }); } catch { /* 清理失败不影响原错误 */ }
        errors.push({
          index: item.index,
          source: item.source,
          code: error?.code ?? 'process_failed',
          message: error?.message ?? String(error),
        });
        log(ctx, 'warn', `${describeSource(item)} failed: ${error?.message ?? error}`);
      }

      progress(ctx, 30 + Math.round((images.length / resolved.length) * 60), `${images.length} image(s) done`);
    }

    const result = buildImagesResult({
      requested,
      artifactDir: options.artifactDir,
      images,
      errors,
    });
    if (!result.ok) {
      log(ctx, 'warn', `no image was produced (${errors.length} error(s))`);
    }
    progress(ctx, 100, `${result.count}/${requested} image(s) processed`);
    return result;
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw toSkillError(error, sdk);
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响结果。
    }
  }
}
