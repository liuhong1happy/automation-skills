// skill: facebook.page_register@0.1.1
//
// 用持久 Chrome profile 在 Facebook 创建公共主页。
//   - dryRun 默认 true：只填名称/类别并截图预览，不点击「继续」，不创建主页。
//   - 只有显式 dryRun=false 才提交；创建后到「你管理的公共主页」列表校验。
//   - 未登录 / 验证码 / 检查点 / 风控 → need_human，不自动登录、不绕过。
//   - 点击「继续」后主页可能已创建，任何不确定都返回 need_human，绝不自动重试。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  InputError,
  isAuthPath,
  normalizeParams,
} from './params.mjs';
import { registerPage } from './browser.mjs';

export const id = 'facebook.page_register';
export const version = '0.1.1';

const DEADLINE_RESERVE_MS = 15000;

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}

function progress(ctx, percent, note) {
  try { ctx.progress(percent, note); } catch { /* ignore */ }
}

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const outerBudget = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : options.timeoutMs;
  options.timeoutMs = Math.max(1000, Math.min(options.timeoutMs, outerBudget) - DEADLINE_RESERVE_MS);

  try {
    await fs.mkdir(options.artifactDir, { recursive: true });
  } catch (error) {
    throw new sdk.SkillError(
      'artifact_write_failed',
      `failed to prepare artifactDir: ${error?.message ?? error}`,
    );
  }

  const profileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  try {
    progress(ctx, 5, 'launching browser');
    log(
      ctx,
      'info',
      `facebook.page_register dryRun=${options.dryRun} pageName=${options.pageName} category=${options.category} profile=${options.accountRef}`,
    );
    const launchPromise = sdk.launchChrome({ profileDir, headless: options.headless }).then((late) => {
      handle = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });
    try {
      handle = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    const result = await registerPage(page, ctx, options);
    return result;
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    if (error instanceof sdk.SkillError) throw error;
    throw new sdk.SkillError('page_register_failed', error?.message ? String(error.message) : String(error));
  } finally {
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // ignore close errors
      }
    }
  }
}
