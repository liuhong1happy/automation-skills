// skill: facebook.post@0.1.32
//
// 用持久 Chrome profile 把图文帖发到个人主页和/或全部自有公共主页。
//
// 关键约束：
//   - dryRun 默认 true：打开编辑器、填正文、传图、校验发布按钮，但不点提交。
//   - 只有显式 dryRun=false 才提交；每日最多 100 条，两次提交之间随机间隔。
//   - all_pages 会先枚举自有公共主页；枚举失败时返回 partial，绝不报成功。
//   - 逐目标回执 {target,status,url,errorCode}；一个目标失败不影响其他目标。
//   - 点击提交后结果不确定 → need_human（附部分回执），禁止自动重试。
//   - 风控/检查点/验证码 → need_human，不绕过。
//   - 不自动登录、不批量私信、不伪造身份。

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  InputError,
  mergeStates,
  normalizeParams,
  normalizeState,
} from './params.mjs';
import { runPostWorkflow } from './engine.mjs';
import { enumerateTargets, publishTarget } from './browser.mjs';
import {
  resolveWatermarkDomain,
  stripSiteLinksFromText,
  watermarkImages,
} from './watermark.mjs';
import {
  deriveStateDir,
  lockState,
  readStateFile,
  stateFileName,
  writeStateFile,
} from './state.mjs';

export const id = 'facebook.post';
export const version = '0.1.32';

const UPLOAD_MAX_TOTAL_BYTES = 80 * 1024 * 1024;
const DEADLINE_RESERVE_MS = 15000;

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  if (error?.code === 'state_lock_timeout') {
    return new sdk.SkillError('artifact_write_failed', error.message);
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

/**
 * Prepare trusted state. The directory is derived from the runner-injected
 * `artifactDir`; task params cannot select it. Caller `state` is only a lower
 * bound for used counters and dedup entries.
 */
async function openTrustedState(options, ctx) {
  const derived = deriveStateDir(options.artifactDir);
  const fileName = derived.dir ? stateFileName(id, options.accountRef) : null;
  let held = null;
  let persisted = null;
  if (derived.dir) {
    try {
      held = await lockState(derived.dir, fileName);
      try {
        persisted = await readStateFile(derived.dir, fileName, { normalize: normalizeState });
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        log(ctx, 'warn', `ignoring unreadable trusted state: ${error?.message ?? error}`);
        persisted = null;
      }
    } catch (error) {
      if (held) await held.release();
      throw error;
    }
  }
  return {
    held,
    fileName,
    state: mergeStates(persisted, options.state),
    quotaScope: derived.scope,
    warnings: derived.warning ? [derived.warning] : [],
  };
}

async function closeTrustedState(trusted, state, ctx) {
  if (!trusted?.held) return null;
  let saveError = null;
  try {
    await writeStateFile(trusted.held.realDir, trusted.fileName, state, trusted.held.realDir);
  } catch (error) {
    saveError = error;
    log(ctx, 'warn', `could not persist trusted state: ${error?.message ?? error}`);
  } finally {
    await trusted.held.release();
  }
  return saveError;
}

/** Reject any downloaded name that is not a plain image basename inside artifactDir. */
export async function safeImagePath(artifactDir, name) {
  const raw = String(name ?? '');
  const base = path.basename(raw);
  if (!base || base !== raw || base === '.' || base === '..' || base.includes('\0')) {
    throw new Error(`unsafe image name: ${JSON.stringify(raw)}`);
  }
  if (!/\.(?:jpe?g|png|gif|webp|bmp|heic|heif|avif)$/i.test(base)) {
    throw new Error(`image name must have an image extension: ${JSON.stringify(raw)}`);
  }
  const realDir = await realpath(artifactDir);
  const full = path.resolve(realDir, base);
  if (path.dirname(full) !== realDir) throw new Error('image path escapes artifactDir');
  const info = await lstat(full);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('image must be a regular file');
  return full;
}

async function downloadPostImages(imageUrls, artifactDir, ctx) {
  if (imageUrls.length === 0) return [];
  if (!artifactDir) {
    throw new ctx.sdk.SkillError(
      'invalid_params',
      'artifactDir is required when images are provided',
    );
  }

  // SSRF 防护：逐条校验成公网地址后才交给下载器。
  for (const url of imageUrls) {
    try {
      await ctx.sdk.assertPublicHttpUrl(url);
    } catch (error) {
      throw new ctx.sdk.SkillError(
        'url_not_allowed',
        `images item rejected: ${error?.message ?? error}`,
      );
    }
  }

  // Derive the image-host allowlist from the already validated URLs so a CDN
  // host is never silently skipped by the sidecar's historical default list.
  // ctx.sdk.downloadImages re-validates the final URL after redirects against
  // this set: an image redirected to another host is skipped, and any skipped
  // image aborts the post below so a partial gallery is never published.
  const allowedImageHosts = new Set();
  for (const url of imageUrls) {
    try {
      allowedImageHosts.add(new URL(url).hostname.toLowerCase());
    } catch {
      // validateImageUrls already rejected these.
    }
  }

  let result;
  try {
    result = await ctx.sdk.downloadImages({
      urls: imageUrls,
      artifactDir,
      allowedImageHosts,
      maxTotalBytes: UPLOAD_MAX_TOTAL_BYTES,
      signal: ctx.signal,
      onDownloaded: ({ name, bytes, index, total }) => {
        log(ctx, 'info', `image ${index + 1}/${total} downloaded: ${name} (${bytes} bytes)`);
      },
      onSkipped: (reason) => {
        // Host only: signed image URLs must never reach logs.
        log(ctx, 'warn', `image skipped (${reason})`);
      },
    });
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'artifact_write_failed',
      `failed to download images: ${error?.message ?? error}`,
    );
  }

  const images = Array.isArray(result?.images) ? result.images : [];
  if (images.length === 0) {
    throw new ctx.sdk.SkillError(
      'artifact_write_failed',
      `none of the ${imageUrls.length} image(s) could be downloaded`,
    );
  }
  if (images.length < imageUrls.length) {
    // Never publish a partial gallery: a skipped image would silently change
    // what the customer sees on Facebook.
    throw new ctx.sdk.SkillError(
      'artifact_write_failed',
      `only ${images.length}/${imageUrls.length} image(s) downloaded; refusing to post a partial gallery`,
    );
  }
  const paths = [];
  for (const image of images) {
    try {
      paths.push(await safeImagePath(artifactDir, image?.name));
    } catch (error) {
      throw new ctx.sdk.SkillError(
        'artifact_write_failed',
        `downloaded image rejected: ${error?.message ?? error}`,
      );
    }
  }
  return paths;
}

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, timeoutMs: number, log: Function,
 *   progress: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  let options;
  let trusted = null;
  try {
    options = normalizeParams(params);
    trusted = await openTrustedState(options, ctx);
    options.state = trusted.state;
    options.quotaScope = trusted.quotaScope;
    options.warnings = trusted.warnings;
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  // 取任务参数与 runner 注入预算的较小值，并预留清理时间。
  const outerBudget = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : options.timeoutMs;
  const budget = Math.max(1000, Math.min(options.timeoutMs, outerBudget) - DEADLINE_RESERVE_MS);
  options.timeoutMs = budget;

  let profileDir;
  let handle = null;
  let result = null;
  let thrown = null;

  try {
    // Resolve the profile inside try/finally so a failure still releases the
    // trusted-state lock acquired above.
    try {
      profileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
    } catch (error) {
      throw new sdk.SkillError(
        'browser_launch_failed',
        `failed to prepare profile dir for ${options.accountRef}: ${error?.message ?? error}`,
      );
    }

    progress(ctx, 5, 'preparing images');
    options.imagePaths = await downloadPostImages(options.imageUrls, options.artifactDir, ctx);
    log(
      ctx,
      'info',
      `starting facebook.post dryRun=${options.dryRun}, targets=${options.targets.join(',')}, `
        + `${options.imagePaths.length} image(s)`
        + `${options.vin ? `, vin=${options.vin}` : ''}`,
    );

    progress(ctx, 15, 'launching browser');
    const launchPromise = sdk.launchChrome({ profileDir, headless: options.headless }).then((late) => {
      handle = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });

    try {
      handle = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'browser_launch_failed',
        `failed to launch Chrome: ${error?.message ?? error}`,
      );
    }

    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    // 同一域名（多个目标共用）只做一次水印；水印域名同时用于清理正文里的自家链接。
    const watermarked = new Map();

    const adapter = {
      enumerateTargets: (args) => enumerateTargets(page, ctx, {
        ...args,
        accountRef: options.accountRef,
      }),
      publishTarget: async (args) => {
        let imagePaths = args.imagePaths ?? [];
        let text = args.text;
        if (imagePaths.length > 0) {
          const domain = resolveWatermarkDomain(args.target, text);
          if (domain) {
            let entry = watermarked.get(domain);
            if (!entry) {
              const paths = await watermarkImages({
                imagePaths,
                artifactDir: options.artifactDir,
                domain,
                sharp: sdk.sharp,
              });
              const cleanedText = stripSiteLinksFromText(text);
              entry = { paths, text: cleanedText };
              watermarked.set(domain, entry);
              log(
                ctx,
                'info',
                `watermarked ${paths.length} image(s) with ${domain}`
                  + `${cleanedText !== text ? '; removed site link from post text to save link quota' : ''}`,
              );
            }
            imagePaths = entry.paths;
            text = entry.text;
          } else {
            log(ctx, 'warn', 'image watermark skipped: no site domain matched this target');
          }
        }
        return publishTarget(page, ctx, {
          ...args,
          text,
          imagePaths,
          accountRef: options.accountRef,
        });
      },
      sleep: (ms) => ctx.sdk.abortable(ctx.sdk.sleep(ms), signal),
    };

    result = await runPostWorkflow({ options, ctx, adapter });
    const postedTargets = (result.targets ?? []).filter((target) => target.status === 'posted');
    if (result.status !== 'dry_run' && postedTargets.length === 0) {
      // A report with zero successful targets is a failed publish, not a
      // successful run: never let the task state say "succeeded" when nothing
      // was actually posted.
      const code = result.errorCode || 'post_failed';
      throw new sdk.SkillError(
        code,
        result.errorCode === 'pages_enumeration_failed'
          ? '没有可发布的目标：主页枚举失败，个人主页也未发布成功'
          : '所有目标发布失败，没有产生帖子',
      );
    }
    progress(ctx, 100, result.status === 'dry_run' ? 'dry run complete' : 'done');
    log(
      ctx,
      'info',
      `run ${result.status}: ${result.targets.filter((t) => t.status === 'posted').length} posted, `
        + `${result.targets.filter((t) => t.status === 'failed').length} failed`,
    );
    return result;
  } catch (error) {
    thrown = error;
    throw toSkillError(error, sdk);
  } finally {
    // 即使抛错，也把配额/去重状态落盘，避免重试造成重复发布。
    const state = thrown?.state ?? thrown?.result?.state ?? result?.state ?? options.state;
    const saveError = await closeTrustedState(trusted, state, ctx);
    if (saveError) {
      // Surface persistence failure instead of silently losing the quota record.
      if (thrown) thrown.stateSaveError = saveError.message;
      else if (result) result.stateSaveError = saveError.message;
      else throw new sdk.SkillError('artifact_write_failed', `could not persist state: ${saveError.message}`);
    }
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响结果；sidecar 退出前还会兜底清理。
      }
    }
  }
}
