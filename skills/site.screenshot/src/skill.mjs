// skill: site.screenshot@0.1.0
//
// 用真实 Chrome 打开页面并截图到本次任务的 artifactDir，只回路径与尺寸。
//   - 可选 accountRef：提供时复用该持久 profile；否则使用匿名 web-guest profile；
//   - 不点击、不输入、不提交，只等 waitMs 后截图；
//   - 公网 URL 先过 ctx.sdk.assertPublicHttpUrl（SSRF 防护）。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  ParamError,
  SCREENSHOT_FILE,
  buildScreenshotResult,
  normalizeParams,
} from './params.mjs';

export const id = 'site.screenshot';
export const version = '0.1.0';

const NAV_TIMEOUT_CAP_MS = 30000;
const VIEWPORT = { width: 1440, height: 900 };
const ANONYMOUS_PROFILE = 'web-guest';

function toSkillError(error, sdk) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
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

function timeoutFor(deadline, cap = NAV_TIMEOUT_CAP_MS) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function launchBrowser(ctx, profileDir) {
  const { sdk, signal } = ctx;
  let handle = null;
  const launch = sdk.launchChrome({ profileDir, headless: true }).then((late) => {
    handle = late;
    if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
    return late;
  });
  try {
    return await sdk.abortable(launch, signal);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to launch Chrome: ${error?.message ?? error}`,
    );
  }
}

async function navigate(page, url, ctx, deadline) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to open ${url}: ${error?.message ?? error}`,
    );
  }
}

/**
 * 页面上下文里执行：取整页 / 视口的像素尺寸。
 * 会被 Playwright 序列化注入，不能引用模块作用域变量。
 */
function readPageSize(fullPage) {
  const doc = document.documentElement;
  const body = document.body;
  const width = Math.max(
    window.innerWidth || 0,
    doc?.scrollWidth || 0,
    body?.scrollWidth || 0,
  );
  const height = fullPage
    ? Math.max(window.innerHeight || 0, doc?.scrollHeight || 0, body?.scrollHeight || 0)
    : (window.innerHeight || 0);
  return { width: Math.round(width), height: Math.round(height) };
}

/**
 * @param {{params: object, ctx: {signal: AbortSignal, log: Function, progress: Function,
 *   sdk: object}}} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  let site;
  try {
    site = await sdk.abortable(sdk.assertPublicHttpUrl(options.url), signal);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  try {
    await fs.mkdir(options.artifactDir, { recursive: true });
  } catch (error) {
    throw new sdk.SkillError(
      'artifact_write_failed',
      `failed to prepare artifactDir: ${error?.message ?? error}`,
    );
  }

  const profileDir = options.profileDir
    ?? sdk.ensureProfileDir(options.accountRef ?? ANONYMOUS_PROFILE);
  const deadline = Date.now() + options.timeoutMs;
  const screenshotPath = path.join(options.artifactDir, SCREENSHOT_FILE);
  let handle = null;

  try {
    progress(ctx, 10, 'launching browser');
    log(ctx, 'info', `opening ${site.href} (fullPage=${options.fullPage})`);
    handle = await launchBrowser(ctx, profileDir);
    const page = handle.page;

    try {
      await sdk.abortable(
        page.setViewportSize({ width: VIEWPORT.width, height: VIEWPORT.height }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      log(ctx, 'warn', 'failed to set viewport size; using browser default');
    }

    progress(ctx, 35, 'opening page');
    await navigate(page, site.href, ctx, deadline);
    await sdk.abortable(sdk.sleep(options.waitMs), signal);

    const size = await sdk.abortable(page.evaluate(readPageSize, options.fullPage), signal);
    const title = await sdk.abortable(page.title(), signal);

    progress(ctx, 75, 'taking screenshot');
    try {
      await sdk.abortable(
        page.screenshot({ path: screenshotPath, fullPage: options.fullPage, type: 'png' }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'artifact_write_failed',
        `failed to write ${screenshotPath}: ${error?.message ?? error}`,
      );
    }

    const result = buildScreenshotResult({
      path: screenshotPath,
      width: size?.width,
      height: size?.height,
      title,
    });
    log(ctx, 'info', `screenshot written: ${result.path} (${result.width}x${result.height})`);
    progress(ctx, 100, 'done');
    return result;
  } catch (error) {
    throw toSkillError(error, sdk);
  } finally {
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响结果。
      }
    }
  }
}
