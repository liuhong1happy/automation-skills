// skill: proxy.check@0.1.0
//
// 在浏览器上下文里请求 IP 探针页，报告出口 IP 与国家，用于确认代理/出口地区。
//   - 探针地址默认 https://ifconfig.co/json/，可换；
//   - 先过 parseHttpUrl + ctx.sdk.assertPublicHttpUrl（防 SSRF）；
//   - 只读：不登录、不点击、不提交。
//
// 主路径用 page.goto 读页面正文；正文不是 JSON 时回退到
// handle.context.request.get（同一浏览器上下文的网络栈），再解析一次。

import {
  ParamError,
  buildProxyResult,
  normalizeParams,
  parseProbeBody,
} from './params.mjs';

export const id = 'proxy.check';
export const version = '0.1.2';

const NAV_TIMEOUT_CAP_MS = 20000;
const SETTLE_MS = 600;
const PROFILE_REF = 'proxy-check';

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

async function readBodyViaPage(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => {
        const text = document.body?.innerText ?? '';
        if (text.trim() !== '') return text;
        return document.documentElement?.textContent ?? '';
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to read probe page: ${error?.message ?? error}`,
    );
  }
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

  let probe;
  try {
    probe = await sdk.abortable(sdk.assertPublicHttpUrl(options.probeUrl), signal);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const profileDir = options.profileDir ?? sdk.ensureProfileDir(PROFILE_REF);
  const deadline = Date.now() + options.timeoutMs;
  let handle = null;

  try {
    progress(ctx, 10, 'launching browser');
    log(ctx, 'info', `probing ${probe.href}`);
    handle = await launchBrowser(ctx, profileDir);
    const page = handle.page;

    progress(ctx, 35, 'opening probe page');
    try {
      await sdk.abortable(
        page.goto(probe.href, {
          waitUntil: 'domcontentloaded',
          timeout: timeoutFor(deadline),
        }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'page_load_timeout',
        `failed to open probe ${probe.href}: ${error?.message ?? error}`,
      );
    }
    await sdk.abortable(sdk.sleep(SETTLE_MS), signal);

    let parsed = null;
    let firstError = null;
    try {
      const body = await readBodyViaPage(page, ctx);
      parsed = parseProbeBody(body);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      firstError = error;
    }

    // 页面渲染的 JSON 读不出来时，用同一浏览器上下文的 request 再取一次。
    if (!parsed) {
      const requestContext = handle.context?.request;
      if (requestContext?.get) {
        try {
          progress(ctx, 65, 'reading probe response');
          const response = await sdk.abortable(
            requestContext.get(probe.href, { timeout: timeoutFor(deadline) }),
            signal,
          );
          const text = await sdk.abortable(response.text(), signal);
          parsed = parseProbeBody(text);
        } catch (error) {
          if (isAbort(error, sdk)) throw error;
          firstError = firstError ?? error;
        }
      }
    }

    if (!parsed) {
      throw firstError
        ? toSkillError(firstError, sdk)
        : new sdk.SkillError('probe_parse_failed', 'probe response could not be parsed');
    }

    const result = buildProxyResult({ ...parsed, expectedCountry: options.expectedCountry });
    log(ctx, 'info', `egress country=${result.country ?? 'unknown'} matches=${result.matches}`);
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
