// skill: web.form_fill@0.1.0
//
// 只填表单字段，永不提交：
//   - submit=true 在参数校验阶段就拒绝，连浏览器都不会启动；
//   - 不按 Enter、不点按钮、不调用 form.submit()，提交留给站点专属 publish skill；
//   - 找不到 / 填不进去的 selector 记入 missing，不因此整次失败。

import {
  ParamError,
  buildFormFillResult,
  normalizeParams,
} from './params.mjs';

export const id = 'web.form_fill';
export const version = '0.1.0';

const NAV_TIMEOUT_CAP_MS = 30000;
const FIELD_TIMEOUT_MS = 2000;
const ANONYMOUS_PROFILE = 'web-form-fill';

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

/** 填一个字段。只做 fill / selectOption / check / uncheck，绝不 submit。 */
async function applyField(page, field, ctx) {
  const { sdk, signal } = ctx;
  await sdk.abortable(
    page.waitForSelector(field.selector, { state: 'attached', timeout: FIELD_TIMEOUT_MS }),
    signal,
  );

  if (field.type === 'text') {
    await sdk.abortable(page.fill(field.selector, field.value), signal);
    return;
  }
  if (field.type === 'select') {
    await sdk.abortable(page.selectOption(field.selector, field.value), signal);
    return;
  }
  if (field.value) {
    await sdk.abortable(page.check(field.selector), signal);
  } else {
    await sdk.abortable(page.uncheck(field.selector), signal);
  }
}

/**
 * @param {{params: object, ctx: {signal: AbortSignal, log: Function, progress: Function,
 *   sdk: object}}} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  // submit=true 在这里就被拒绝，不会启动浏览器。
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

  const profileDir = options.profileDir
    ?? sdk.ensureProfileDir(options.accountRef ?? ANONYMOUS_PROFILE);
  const deadline = Date.now() + options.timeoutMs;
  let handle = null;

  try {
    progress(ctx, 10, 'launching browser');
    log(ctx, 'info', `opening ${site.href} to fill ${options.fields.length} field(s)`);
    handle = await launchBrowser(ctx, profileDir);
    const page = handle.page;

    progress(ctx, 35, 'opening page');
    await navigate(page, site.href, ctx, deadline);

    const missing = [];
    let filled = 0;

    for (const [index, field] of options.fields.entries()) {
      if (signal?.aborted) throw new sdk.AbortError();
      try {
        await applyField(page, field, ctx);
        filled += 1;
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        missing.push(field.selector);
        log(ctx, 'warn', `field ${index} not filled: ${field.selector}`);
      }
      progress(
        ctx,
        Math.min(95, 35 + Math.round(((index + 1) / options.fields.length) * 60)),
        'filling fields',
      );
    }

    // 明确不提交：没有 click / press / form.submit()。
    const result = buildFormFillResult({ url: site.href, filled, missing });
    log(ctx, 'info', `filled ${result.filled}/${options.fields.length}; missing ${result.missing.length}`);
    progress(ctx, 100, 'done (not submitted)');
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
