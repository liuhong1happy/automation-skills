// skill: nairaland.board_collect@0.1.0
//
// 只读采集 Nairaland 版块/搜索列表页（配合 nairaland.thread_collect 取正文）：
//   - 用 runner 注入的持久 Chrome profile（默认 nairaland-main，headless 默认 false），
//     走 ctx.sdk.launchChrome，与 nairaland.thread_collect 同一套 Cloudflare 处理。
//   - 抽取列表里的主题：标题、绝对 URL、作者/作者主页、发布时间、回复数、摘要。
//   - 跟随「next / 下一页页码」翻页，最多 maxPages（1..10，按每个入口 URL 计），
//     按 URL 去重，最多 maxItems（1..100）。
//   - 输出统一市场信号 items[]（site=nairaland, sourceType=forum_post）。
//   - 0 条（页面明确无结果）返回 count=0；页面结构异常/被拦截抛明确错误码。
//
// 错误码：url_not_allowed / invalid_params / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human。
// 只读：不登录、不发帖、不回帖、不点赞。

import {
  ParamError,
  buildBoardResult,
  extractTopicsFromPage,
  mergeTopics,
  normalizeParams,
  pickNextPageUrl,
  topicKey,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'nairaland.board_collect';
export const version = '0.1.4';

const NAV_TIMEOUT_MAX = 45000;
const LIST_WAIT_TIMEOUT_MS = 20000;
const CHALLENGE_GRACE_MS = 15000;

const CHALLENGE_MARKER_SELECTOR =
  '#challenge-running, #challenge-stage, #challenge-form, .cf-browser-verification, #cf-please-wait, iframe[src*="challenges.cloudflare.com"]';
const CHALLENGE_TITLE = /just a moment|attention required|请稍候|잠시만|un momento|安全验证|正在验证/i;
const CHALLENGE_TEXT =
  /正在进行安全验证|进行安全验证|正在验证您是否是真人|just a moment|checking your browser|verify you are human|attention required/i;

function toSkillError(sdk, error) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function log(ctx, level, message) {
  try {
    ctx.log?.(level, message);
  } catch {
    // 日志失败不影响采集。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress?.(pct, note);
  } catch {
    // 进度上报失败不影响采集。
  }
}

function remainingMs(deadline, sdk) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('page_load_timeout', 'run timed out');
  return left;
}

async function navigate(page, url, { deadline, signal, sdk }) {
  let response;
  try {
    response = await sdk.abortable(
      page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remainingMs(deadline, sdk), NAV_TIMEOUT_MAX),
      }),
      signal,
    );
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
  }
  if (response && typeof response.status === 'function') {
    const status = response.status();
    if (status >= 400 && status !== 403 && status !== 429) {
      throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${status}: ${url}`);
    }
  }
}

async function stillChallenged(page, title, run) {
  try {
    const state = await run(
      page.evaluate((selector) => ({
        marker: Boolean(document.querySelector(selector)),
        text: (document.body?.innerText ?? '').slice(0, 600),
      }), CHALLENGE_MARKER_SELECTOR),
    );
    if (state.marker) return true;
    if (CHALLENGE_TEXT.test(state.text)) return true;
    if (state.text.trim() === '') return CHALLENGE_TITLE.test(title ?? '');
    return false;
  } catch {
    return CHALLENGE_TITLE.test(title ?? '');
  }
}

async function settleChallenge(page, { deadline, signal, sdk, ctx }) {
  const logFn = (level, message) => {
    try {
      if (typeof log === 'function') log(ctx, level, message);
      else if (typeof ctx?.log === 'function') ctx.log(level, message);
    } catch { /* ignore */ }
  };
  await settleCloudflareChallenge({ ...ctx, sdk, signal, log: logFn }, page, {
    deadline,
    firstClickMs: 5000,
    clickWaitMs: 12000,
    finalWaitMs: 8000,
    maxClicks: 3,
  });
}

export async function execute({ params, ctx }) {
  const sdk = ctx.sdk;
  const signal = ctx.signal;

  let normalized;
  try {
    normalized = normalizeParams(params);
  } catch (error) {
    throw toSkillError(sdk, error);
  }

  const { urls, maxPages, maxItems, headless, accountRef, timeoutMs, proxy: paramProxy } = normalized;
  const proxy = paramProxy || (process.env.OPS_COLLECT_PROXY || '').trim() || null;

  for (const url of urls) {
    try {
      await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
    }
  }

  let profileDir;
  try {
    profileDir = normalized.profileDir ?? sdk.ensureProfileDir(accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${error?.message ?? error}`,
    );
  }

  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
    ? Math.min(timeoutMs, ctx.timeoutMs)
    : timeoutMs;
  const deadline = Date.now() + budget;

  let launcher = null;
  let launchPromise = null;

  try {
    log(ctx, 'info', `nairaland board collect start urls=${urls.length} maxPages=${maxPages} maxItems=${maxItems} headless=${headless} profile=${profileDir}${proxy ? ` proxy=${proxy}` : ''}`);
    progress(ctx, 5, 'launching browser');

    const prevProxy = process.env.OPS_CHROME_PROXY;
    const restoreProxy = () => {
      if (!proxy) return;
      if (prevProxy === undefined) delete process.env.OPS_CHROME_PROXY;
      else process.env.OPS_CHROME_PROXY = prevProxy;
    };
    if (proxy) process.env.OPS_CHROME_PROXY = proxy;
    launchPromise = sdk.launchChrome({ profileDir, headless });
    launchPromise.then(restoreProxy, restoreProxy);
    launchPromise.then(
      (late) => {
        if (signal?.aborted) {
          try {
            late?.close?.();
          } catch {
            // 补关失败不影响结果。
          }
        }
      },
      () => {},
    );
    try {
      launcher = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = launcher?.page ?? launcher?.context?.pages?.()[0];
    if (!page) {
      throw new sdk.SkillError('browser_launch_failed', 'launchChrome returned no page');
    }

    const topics = [];
    const seen = new Set();
    const visitedPages = new Set(urls.map((url) => {
      try {
        return new URL(url).href;
      } catch {
        return url;
      }
    }));
    let pagesFetched = 0;
    const totalUrls = urls.length;

    for (let urlIndex = 0; urlIndex < urls.length && topics.length < maxItems; urlIndex += 1) {
      let currentUrl = urls[urlIndex];
      let pagesForUrl = 0;
      visitedPages.add(currentUrl);

      while (pagesForUrl < maxPages && topics.length < maxItems) {
        if (signal?.aborted) throw new sdk.AbortError();
        progress(
          ctx,
          Math.min(90, 15 + Math.round(((urlIndex + pagesForUrl / Math.max(1, maxPages)) / totalUrls) * 70)),
          `opening page ${pagesForUrl + 1}/${maxPages}`,
        );
        log(ctx, 'info', `opening ${currentUrl}`);
        await navigate(page, currentUrl, { deadline, signal, sdk });
        // 重定向后仍必须是 Nairaland 主机，避免被带去第三方页面。
        let finalHost = '';
        try {
          finalHost = new URL(page.url()).hostname.toLowerCase();
        } catch {
          finalHost = '';
        }
        if (finalHost !== 'nairaland.com' && finalHost !== 'www.nairaland.com') {
          throw new sdk.SkillError('url_not_allowed', `redirected to non-nairaland host: ${finalHost || 'unknown'}`);
        }
        await settleChallenge(page, { deadline, signal, sdk, ctx });

        try {
          await sdk.abortable(
            page.waitForSelector('a[href], body', {
              state: 'attached',
              timeout: Math.min(remainingMs(deadline, sdk), LIST_WAIT_TIMEOUT_MS),
            }),
            signal,
          );
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          throw new sdk.SkillError('selector_timeout', `board page did not render: ${error?.message ?? error}`);
        }

        let pageData;
        try {
          pageData = await sdk.abortable(page.evaluate(extractTopicsFromPage), signal);
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          throw new sdk.SkillError('page_load_timeout', `failed to extract topics: ${error?.message ?? error}`);
        }
        pagesFetched += 1;
        pagesForUrl += 1;

        if (pageData?.blocked) {
          throw new sdk.SkillError('need_human', 'Nairaland 返回人机验证/访问受限页面，请人工处理后重试');
        }

        const rawTopics = Array.isArray(pageData?.topics) ? pageData.topics : [];
        const added = mergeTopics(topics, seen, rawTopics, maxItems);

        if (pagesForUrl === 1 && rawTopics.length === 0 && !pageData?.emptyHint) {
          throw new sdk.SkillError(
            'selector_timeout',
            'no recognizable topic rows on the page; site layout may have changed',
          );
        }
        if (pagesForUrl === 1 && topics.length === 0 && pageData?.emptyHint) {
          log(ctx, 'info', 'board page loaded with zero topics (explicit empty result)');
        }

        if (topics.length >= maxItems) break;

        const nextUrl = pickNextPageUrl(currentUrl, pageData?.nextCandidates ?? [], [...visitedPages]);
        if (!nextUrl) break;
        if (added === 0 && pagesForUrl > 1) {
          // 翻页后没有新主题（可能被重定向回首页/末页）。
          if (!seen.has(topicKey(nextUrl) ?? '')) {
            // 仍尝试下一页一次；若下一轮仍无新增会在下轮结束。
          }
        }
        visitedPages.add(currentUrl);
        visitedPages.add(nextUrl);
        currentUrl = nextUrl;
      }
    }

    const result = buildBoardResult({
      boardUrl: urls[0],
      urls,
      topics,
      pagesFetched,
    });

    log(ctx, 'info', `nairaland board collect done items=${result.count} pagesFetched=${result.pagesFetched}`);
    progress(ctx, 100, 'done');
    return result;
  } catch (error) {
    throw toSkillError(sdk, error);
  } finally {
    if (launcher) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果。
      }
    }
  }
}
