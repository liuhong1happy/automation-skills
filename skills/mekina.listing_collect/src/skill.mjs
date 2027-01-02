// skill: mekina.listing_collect@0.1.2
//
// 只读采集 Mekina（mekina.net，埃塞俄比亚）二手车列表：
//   - 纯 HTTP GET 公开 API：/api/cars/search?meta=1&page=N&pageSize=20&sortBy=default（不登录）；
//   - 按 page 翻页直到 maxItems/maxPages；响应兼容 cars/data/results 等常见外形；
//   - 条目 → 统一市场信号 items[]（site="mekina"，countryCode="ET"，language="en"，currency="ETB"）；
//   - HTTP 返回 403/Cloudflare 挑战时才懒加载 Chrome 回退（先开 /cars/search 再同源 fetch API，
//     headless 默认 true），仍被拦抛 need_human；
//   - 0 条结果返回 count=0；响应不是 JSON 或结构不符抛 selector_timeout。
//
// 错误码：url_not_allowed / invalid_params / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单。

import {
  ParamError,
  SITE,
  buildMekinaPageUrl,
  buildMekinaResult,
  extractMekinaPage,
  normalizeParams,
  toMekinaItem,
  unwrapMekinaVehicle,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'mekina.listing_collect';
export const version = '0.1.5';

const NAV_TIMEOUT_MAX = 45000;
const REQUEST_TIMEOUT_MAX = 30000;
const CHALLENGE_GRACE_MS = 15000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|attention required|pardon our interruption|ddos-guard|challenge-platform|cf-chl/i;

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
  try { ctx.log?.(level, message); } catch { /* 日志失败不影响采集 */ }
}

function progress(ctx, pct, note) {
  try { ctx.progress?.(pct, note); } catch { /* 进度失败不影响采集 */ }
}

function remainingMs(deadline, sdk) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('page_load_timeout', 'run timed out');
  return left;
}

function looksLikeChallenge(text) {
  return typeof text === 'string' && CHALLENGE_RE.test(text.slice(0, 4000));
}

async function httpGet(url, { sdk, signal, deadline, accept }) {
  const controller = new AbortController();
  const timeoutMs = Math.min(remainingMs(deadline, sdk), REQUEST_TIMEOUT_MAX);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    const response = await sdk.abortable(fetch(url, {
      method: 'GET',
      redirect: 'follow',
      credentials: 'omit',
      signal: controller.signal,
      headers: {
        accept: accept ?? 'application/json, text/plain, */*',
        'accept-language': 'en-US,en;q=0.9,am;q=0.8',
        referer: `${SITE.origin}/cars/search`,
        'user-agent': UA,
      },
    }), signal);
    const text = await sdk.abortable(response.text(), signal);
    return { status: response.status, text, contentType: response.headers?.get?.('content-type') ?? '' };
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    if (error?.name === 'AbortError' || error?.code === 'aborted') {
      throw new sdk.SkillError('page_load_timeout', `request timed out or aborted (${url})`);
    }
    throw new sdk.SkillError('page_load_timeout', `request failed (${url}): ${error?.message ?? error}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

function createBrowser(sdk, { accountRef, headless }) {
  let launcher = null;
  let launching = null;
  return {
    async ensure(signal) {
      if (launcher) return launcher.page ?? launcher.context?.pages?.()[0];
      if (!launching) {
        let profileDir;
        try {
          profileDir = sdk.ensureProfileDir(accountRef);
        } catch (error) {
          throw new sdk.SkillError('browser_launch_failed', `failed to prepare profile dir: ${error?.message ?? error}`);
        }
        launching = sdk.launchChrome({ profileDir, headless });
        launching.then(
          (late) => {
            if (signal?.aborted) {
              try { late?.close?.(); } catch { /* 补关失败不影响结果 */ }
            }
          },
          () => {},
        );
      }
      try {
        launcher = await sdk.abortable(launching, signal);
      } catch (error) {
        launching = null;
        if (isAbort(sdk, error)) throw error;
        throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
      }
      const page = launcher?.page ?? launcher?.context?.pages?.()[0];
      if (!page) throw new sdk.SkillError('browser_launch_failed', 'launchChrome returned no page');
      return page;
    },
    async close() {
      if (launcher) {
        try { await launcher.close(); } catch { /* close 失败不影响结果 */ }
      }
      launcher = null;
      launching = null;
    },
  };
}

async function readBrowserState(page, sdk, signal) {
  try {
    return await sdk.abortable(page.evaluate((selector) => ({
      title: document.title || '',
      text: (document.body?.innerText || '').slice(0, 1500),
      marker: Boolean(document.querySelector(selector)),
    }), '#challenge-form, #challenge-running, #challenge-stage, .cf-browser-verification, #cf-please-wait, #challenges-form'), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    return { title: '', text: '', marker: false };
  }
}

/** 浏览器回退：打开搜索页（同源会话）后 fetch 公开 API。 */
async function fetchApiViaBrowser(browser, apiUrl, { sdk, signal, deadline, ctx }) {
  const page = await browser.ensure(signal);
  let response;
  try {
    response = await sdk.abortable(
      page.goto(SITE.defaultPageUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(remainingMs(deadline, sdk), NAV_TIMEOUT_MAX) }),
      signal,
    );
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `navigation failed (${SITE.defaultPageUrl}): ${error?.message ?? error}`);
  }
  const pageStatus = response && typeof response.status === 'function' ? response.status() : 0;
  if (pageStatus === 429) throw new sdk.SkillError('rate_limited', `page returned HTTP 429: ${SITE.defaultPageUrl}`);

  const started = Date.now();
  let cfSolved = false;
  for (;;) {
    const state = await readBrowserState(page, sdk, signal);
    const challenge = state.marker || looksLikeChallenge(`${state.title}\n${state.text}`);
    if (!challenge) break;
    if (!cfSolved) {
      cfSolved = true;
      await settleCloudflareChallenge(
        { sdk, signal, log: (level, message) => { try { log(ctx, level, message); } catch { /* ignore */ } } },
        page,
        { deadline, firstClickMs: 0, clickWaitMs: 10000, finalWaitMs: 8000, maxClicks: 2 },
      );
      continue;
    }
    if (Date.now() - started >= CHALLENGE_GRACE_MS || Date.now() >= deadline) {
      throw new sdk.SkillError('need_human', 'Cloudflare challenge still present；请在终端浏览器里手动完成验证后重跑');
    }
    log(ctx, 'info', 'mekina challenge in progress, waiting');
    try {
      await sdk.abortable(sdk.sleep(600), signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
    }
  }

  const target = new URL(apiUrl);
  const relative = `${target.pathname}${target.search}`;
  let result;
  try {
    result = await sdk.abortable(page.evaluate(async (relUrl) => {
      try {
        const res = await fetch(relUrl, {
          method: 'GET',
          credentials: 'include',
          headers: { accept: 'application/json, text/plain, */*' },
        });
        const text = await res.text();
        return { status: res.status, text };
      } catch (error) {
        return { status: 0, error: String(error?.message ?? error), text: '' };
      }
    }, relative), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `in-page API fetch failed: ${error?.message ?? error}`);
  }
  if (result.status === 429) throw new sdk.SkillError('rate_limited', `API returned HTTP 429: ${apiUrl}`);
  if (result.status === 403) throw new sdk.SkillError('need_human', `API access blocked (HTTP 403) from browser session: ${apiUrl}`);
  if (result.status !== 200) throw new sdk.SkillError('page_load_timeout', `API returned HTTP ${result.status || 'network error'}: ${apiUrl}`);
  return result.text;
}

/** 取一页 API JSON 文本：HTTP 优先，403/挑战时回退浏览器。 */
async function fetchApiText(apiUrl, { sdk, signal, deadline, ctx, browser }) {
  const res = await httpGet(apiUrl, { sdk, signal, deadline });
  if (res.status === 429) throw new sdk.SkillError('rate_limited', `API returned HTTP 429: ${apiUrl}`);
  const challenge = res.status === 403 || looksLikeChallenge(res.text);
  if (challenge) {
    log(ctx, 'warn', `mekina HTTP ${res.status}/challenge on ${apiUrl}; trying browser fallback`);
    return fetchApiViaBrowser(browser, apiUrl, { sdk, signal, deadline, ctx });
  }
  if (res.status >= 400) {
    throw new sdk.SkillError('page_load_timeout', `API returned HTTP ${res.status}: ${apiUrl}`);
  }
  return res.text;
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

  const { urls, maxItems, maxPages, headless, timeoutMs, accountRef } = normalized;

  for (const url of urls) {
    try {
      await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
    }
  }

  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0 ? Math.min(timeoutMs, ctx.timeoutMs) : timeoutMs;
  const deadline = Date.now() + budget;

  log(ctx, 'info', `mekina collect start urls=${urls.length} maxItems=${maxItems} maxPages=${maxPages}`);

  const browser = createBrowser(sdk, { accountRef, headless });
  const items = [];
  const seen = new Set();
  let totalCount = null;
  let pagesFetched = 0;

  try {
    outer: for (const baseUrl of urls) {
      for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
        if (items.length >= maxItems) break outer;
        if (signal?.aborted) throw new sdk.AbortError();
        remainingMs(deadline, sdk);
        const apiUrl = buildMekinaPageUrl(baseUrl, pageNumber);
        progress(ctx, Math.min(95, 5 + Math.round((items.length / Math.max(1, maxItems)) * 90)), `fetching page ${pageNumber}`);

        const text = await fetchApiText(apiUrl, { sdk, signal, deadline, ctx, browser });
        pagesFetched += 1;
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw new sdk.SkillError('selector_timeout', `mekina API returned non-JSON on ${apiUrl}`);
        }
        const page = extractMekinaPage(json);
        if (!page) {
          throw new sdk.SkillError('selector_timeout', `unexpected mekina API response shape on ${apiUrl}`);
        }
        if (page.total !== null) totalCount = page.total;
        if (page.page !== null && page.page !== pageNumber && pageNumber > 1) break;

        let added = 0;
        for (const car of page.cars) {
          if (items.length >= maxItems) break;
          const flat = unwrapMekinaVehicle(car) || {};
          const key = flat.id ?? flat._id ?? flat.carId ?? flat.slug ?? flat.permalink ?? `${flat.title}|${flat.price}`;
          if (!key || seen.has(key)) continue;
          seen.add(key);
          const item = toMekinaItem(car, { apiUrl, page: pageNumber, total: page.total });
          if (!item.url && !item.title) continue;
          items.push(item);
          added += 1;
        }
        if (page.cars.length === 0) break;
        if (added === 0) break;
        if (totalCount !== null && items.length >= totalCount) break;
        if (page.totalPages !== null && pageNumber >= page.totalPages) break;
      }
    }

    const output = buildMekinaResult({ items, totalCount, pagesFetched });
    log(ctx, 'info', `mekina collect done items=${output.count} totalCount=${output.totalCount} pages=${output.pagesFetched}`);
    progress(ctx, 100, 'done');
    return output;
  } finally {
    await browser.close();
  }
}
