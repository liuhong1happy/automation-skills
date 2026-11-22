// skill: facebook.feed_watch@0.1.0
//
// 读取配置的关注源（主页/个人主页 URL 或 following）最近 X 天帖子，按关键词筛选，
// 输出帖子与证据；可选对命中帖点赞。
//
// 关键约束：
//   - 默认只读：like 默认 false；dryRun 默认 true。
//   - 只有 like=true 且 dryRun=false 才真正点赞；每日最多 80，单次最多 20。
//   - 同一作者 7 天内不重复点赞；同一条帖子不重复点赞。
//   - 读不到来源时区分「空」与「失败」，不静默返回 0。
//   - 风控/检查点/验证码 → need_human，不绕过、不自动重试。
//   - 不自动登录、不批量关注、不加好友、不发私信。

import {
  InputError,
  mergeStates,
  normalizeParams,
  normalizeState,
} from './params.mjs';
import { runFeedWatch } from './engine.mjs';
import { likePost, readSources } from './browser.mjs';
import {
  deriveStateDir,
  lockState,
  readStateFile,
  stateFileName,
  writeStateFile,
} from './state.mjs';

export const id = 'facebook.feed_watch';
export const version = '0.1.0';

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

    log(
      ctx,
      'info',
      `starting facebook.feed_watch dryRun=${options.dryRun} like=${options.like} `
        + `sources=${options.sources.length} keywords=${options.keywords.length}`,
    );

    progress(ctx, 10, 'launching browser');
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

    const adapter = {
      readSources: (args) => readSources(page, ctx, {
        ...args,
        accountRef: options.accountRef,
      }),
      likePost: (args) => likePost(page, ctx, {
        ...args,
        accountRef: options.accountRef,
      }),
      sleep: (ms) => ctx.sdk.abortable(ctx.sdk.sleep(ms), signal),
    };

    result = await runFeedWatch({ options, ctx, adapter });
    progress(ctx, 100, result.status === 'dry_run' ? 'dry run complete' : 'done');
    log(
      ctx,
      'info',
      `run ${result.status}: ${result.posts.length} matched post(s), `
        + `${result.actions.filter((action) => action.action === 'like').length} like action(s)`,
    );
    return result;
  } catch (error) {
    thrown = error;
    throw toSkillError(error, sdk);
  } finally {
    const state = thrown?.state ?? thrown?.result?.state ?? result?.state ?? options.state;
    const saveError = await closeTrustedState(trusted, state, ctx);
    if (saveError) {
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
