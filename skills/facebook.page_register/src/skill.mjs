// skill: facebook.page_register@0.1.4
//
// 用持久 Chrome profile 在 Facebook 创建公共主页。
//   - dryRun 默认 true：只填名称/类别并截图预览，不点击「继续」，不创建主页。
//   - 只有显式 dryRun=false 才提交；创建后到「你管理的公共主页」列表校验。
//   - 未登录 / 验证码 / 检查点 / 风控 → need_human，不自动登录、不绕过。
//   - 点击「继续」后主页可能已创建，任何不确定都返回 need_human，绝不自动重试。
//   - 终端每日最多创建 1 个公共主页：按本地自然日持久计数（跨任务生效），
//     已提交但未确认的记录为 unconfirmed，同样占用当日额度。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  DAILY_CREATE_LIMIT,
  InputError,
  countCreationsOn,
  isAuthPath,
  localDateKey,
  normalizeDailyState,
  normalizeParams,
  recordCreation,
} from './params.mjs';
import { registerPage } from './browser.mjs';
import {
  deriveStateDir,
  lockState,
  readStateFile,
  stateFileName,
  writeStateFile,
} from './state.mjs';

export const id = 'facebook.page_register';
export const version = '0.1.4';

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


async function openDailyState(options, ctx) {
  const { sdk } = ctx;
  const derived = deriveStateDir(options.artifactDir);
  const dateKey = localDateKey();
  if (!derived.dir) {
    return {
      held: null,
      fileName: null,
      state: normalizeDailyState(null, options.accountRef),
      dateKey,
      quotaScope: 'per_run',
      warning: derived.warning,
    };
  }
  const fileName = stateFileName(id, options.accountRef, 'daily');
  let held = null;
  let persisted = null;
  try {
    held = await lockState(derived.dir, fileName);
    try {
      persisted = await readStateFile(derived.dir, fileName, {
        normalize: (raw) => normalizeDailyState(raw, options.accountRef),
      });
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      log(ctx, 'warn', `ignoring unreadable daily quota state: ${error?.message ?? error}`);
      persisted = null;
    }
  } catch (error) {
    if (held) await held.release();
    throw new sdk.SkillError(
      'artifact_write_failed',
      `无法读取终端每日创建配额状态：${error?.message ?? error}`,
    );
  }
  return {
    held,
    fileName,
    state: persisted ?? normalizeDailyState(null, options.accountRef),
    dateKey,
    quotaScope: derived.scope,
    warning: derived.warning,
  };
}

async function saveDailyState(daily, ctx) {
  if (!daily?.held) return null;
  try {
    await writeStateFile(daily.held.realDir, daily.fileName, daily.state, daily.held.realDir);
    return null;
  } catch (error) {
    log(ctx, 'warn', `could not persist daily quota state: ${error?.message ?? error}`);
    return error;
  }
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
  let daily = null;
  try {
    daily = await openDailyState(options, ctx);
    if (daily.warning) log(ctx, 'warn', daily.warning);
    const createdToday = countCreationsOn(daily.state, daily.dateKey);
    if (!options.dryRun && createdToday >= DAILY_CREATE_LIMIT) {
      const last = [...daily.state.entries].reverse().find((e) => e.date === daily.dateKey);
      const suffix = last?.pageName ? `（最近：${last.pageName}${last.status === 'unconfirmed' ? '，未确认' : ''}）` : '';
      throw new sdk.SkillError(
        'rate_limited',
        `终端限制：同一终端（profile ${options.accountRef}）每天最多创建 ${DAILY_CREATE_LIMIT} 个 Facebook 公共主页；`
          + `今天（${daily.dateKey}）已创建/提交 ${createdToday} 个${suffix}，请明天再试`,
      );
    }

    progress(ctx, 5, 'launching browser');
    log(
      ctx,
      'info',
      `facebook.page_register dryRun=${options.dryRun} pageName=${options.pageName} category=${options.category} profile=${options.accountRef} createdToday=${createdToday}/${DAILY_CREATE_LIMIT}`,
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
    if (result && result.status === 'created') {
      daily.state = recordCreation(daily.state, {
        date: daily.dateKey,
        pageName: options.pageName,
        pageId: result.pageId ?? null,
        status: 'created',
        at: new Date().toISOString(),
      });
      const saveError = await saveDailyState(daily, ctx);
      result.dailyLimit = DAILY_CREATE_LIMIT;
      result.createdToday = countCreationsOn(daily.state, daily.dateKey);
      result.quotaScope = daily.quotaScope;
      if (saveError) result.dailyStateError = String(saveError?.message ?? saveError);
    } else if (result) {
      result.dailyLimit = DAILY_CREATE_LIMIT;
      result.createdToday = countCreationsOn(daily.state, daily.dateKey);
      result.quotaScope = daily.quotaScope;
    }
    return result;
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    if (error?.name === 'SkillError' && error.code === 'need_human' && daily && !options.dryRun) {
      const steps = Array.isArray(error.result?.steps) ? error.result.steps : [];
      const submitted = steps.some((st) => st?.step === 'click_final_create' || st?.step === 'click_continue');
      if (submitted) {
        daily.state = recordCreation(daily.state, {
          date: daily.dateKey,
          pageName: options.pageName,
          pageId: null,
          status: 'unconfirmed',
          at: new Date().toISOString(),
        });
        await saveDailyState(daily, ctx);
        if (error.result && typeof error.result === 'object') {
          error.result.dailyLimit = DAILY_CREATE_LIMIT;
          error.result.createdToday = countCreationsOn(daily.state, daily.dateKey);
          error.result.quotaScope = daily.quotaScope;
        }
      }
    }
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
    if (daily?.held) {
      try {
        await daily.held.release();
      } catch {
        // ignore release errors
      }
    }
  }
}
