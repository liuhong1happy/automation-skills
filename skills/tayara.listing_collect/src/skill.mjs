// skill: tayara.listing_collect@0.1.0
//
// 只读采集 Tayara（tayara.tn）突尼斯汽车分类列表：
//   - 纯 HTTP fetch 列表页（不登录），解析 <script id="__NEXT_DATA__"> 的
//     props.pageProps.searchedListingsAction.newHits（30 条/页），
//     按 ?page=N 翻页直到 maxItems/maxPages；
//   - 条目 → 统一市场信号 items[]（site="tayara"，countryCode="TN"，language="fr"，currency="TND"）；
//   - 遇到 Cloudflare 挑战/403 才懒加载 Chrome 回退（headless 默认 true），仍失败抛 need_human；
//   - 0 条结果返回 count=0；页面结构异常抛 selector_timeout。
//
// 错误码：url_not_allowed / invalid_params / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单。

import {
  ParamError,
  SITE,
  buildTayaraResult,
  extractNextData,
  isChallengeHtml,
  normalizeParams,
  parseTayaraNextData,
  toTayaraItem,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'tayara.listing_collect';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const REQUEST_TIMEOUT_MAX = 30000;
const CHALLENGE_GRACE_MS = 15000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|attention required|pardon our interruption|ddos-guard/i;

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

async function httpGet(url, { sdk, signal, deadline }) {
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
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'fr-FR,fr;q=0.9,ar;q=0.8,en;q=0.7',
        'user-agent': UA,
      },
    }), signal);
    const text = await sdk.abortable(response.text(), signal);
    return { status: response.status, text, finalUrl: response.url || url };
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

async function fetchHtmlViaBrowser(browser, url, { sdk, signal, deadline, ctx }) {
  const page = await browser.ensure(signal);
  let response;
  try {
    response = await sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(remainingMs(deadline, sdk), NAV_TIMEOUT_MAX) }),
      signal,
    );
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `navigation failed (${url}): ${error?.message ?? error}`);
  }
  const status = response && typeof response.status === 'function' ? response.status() : 0;
  if (status === 429) throw new sdk.SkillError('rate_limited', `page returned HTTP 429: ${url}`);
  if (status >= 400 && status !== 403) {
    throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${status}: ${url}`);
  }
  const started = Date.now();
  let cfSolved = false;
  for (;;) {
    let state;
    try {
      state = await sdk.abortable(page.evaluate((selector) => {
        const text = `${document.title || ''}\n${(document.body?.innerText || '').slice(0, 800)}`;
        return {
          hasData: Boolean(document.querySelector('#__NEXT_DATA__')),
          marker: Boolean(document.querySelector(selector)),
          text,
        };
      }, '#challenge-form, #challenge-running, #challenge-stage, .cf-browser-verification, #cf-please-wait'), signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      state = { hasData: false, marker: false, text: '' };
    }
    if (state.hasData) break;
    const challenge = state.marker || CHALLENGE_RE.test(state.text);
    if (challenge && !cfSolved) {
      cfSolved = true;
      await settleCloudflareChallenge(
        { sdk, signal, log: (level, message) => { try { log(ctx, level, message); } catch { /* ignore */ } } },
        page,
        { deadline, firstClickMs: 0, clickWaitMs: 10000, finalWaitMs: 8000, maxClicks: 2 },
      );
    }
    if (Date.now() - started >= CHALLENGE_GRACE_MS || Date.now() >= deadline) {
      if (challenge) {
        throw new sdk.SkillError('need_human', 'Cloudflare challenge still present；请在终端浏览器里手动完成验证后重跑');
      }
      break;
    }
    if (challenge) log(ctx, 'info', 'tayara challenge in progress, waiting');
    try {
      await sdk.abortable(sdk.sleep(600), signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
    }
  }
  try {
    return await sdk.abortable(page.content(), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `failed to read rendered page (${url})`);
  }
}

async function fetchListingHtml(url, { sdk, signal, deadline, ctx, browser }) {
  const res = await httpGet(url, { sdk, signal, deadline });
  if (res.status === 429) throw new sdk.SkillError('rate_limited', `page returned HTTP 429: ${url}`);
  if (res.status === 403 || (res.status < 400 && isChallengeHtml(res.text))) {
    log(ctx, 'warn', `tayara HTTP ${res.status}/challenge on ${url}; trying browser fallback`);
    return fetchHtmlViaBrowser(browser, url, { sdk, signal, deadline, ctx });
  }
  if (res.status >= 400) {
    throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${res.status}: ${url}`);
  }
  return res.text;
}

function withPageParam(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  url.searchParams.set('page', String(pageNumber));
  return url.href;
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

  log(ctx, 'info', `tayara collect start urls=${urls.length} maxItems=${maxItems} maxPages=${maxPages}`);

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
        const url = pageNumber === 1 ? baseUrl : withPageParam(baseUrl, pageNumber);
        progress(ctx, Math.min(95, 5 + Math.round((items.length / Math.max(1, maxItems)) * 90)), `fetching page ${pageNumber}`);

        const html = await fetchListingHtml(url, { sdk, signal, deadline, ctx, browser });
        pagesFetched += 1;
        const nextData = extractNextData(html);
        if (nextData === null || nextData === undefined) {
          throw new sdk.SkillError('selector_timeout', `__NEXT_DATA__ not found on ${url} (layout may have changed)`);
        }
        const payload = parseTayaraNextData(nextData);
        if (!payload) {
          throw new sdk.SkillError('selector_timeout', `searchedListingsAction.newHits not found on ${url} (layout may have changed)`);
        }
        if (payload.totalHits !== null) totalCount = payload.totalHits;
        if (payload.pageNum !== null && payload.pageNum !== pageNumber && pageNumber > 1) break;

        let added = 0;
        for (const hit of payload.hits) {
          if (items.length >= maxItems) break;
          const key = hit?.id ?? `${hit?.title}|${hit?.price}`;
          if (!key || seen.has(key)) continue;
          seen.add(key);
          const item = toTayaraItem(hit, { pageUrl: url, totalHits: payload.totalHits });
          if (!item.url && !item.title) continue;
          items.push(item);
          added += 1;
        }
        if (payload.hits.length === 0) break;
        if (added === 0) break;
        if (totalCount !== null && items.length >= totalCount) break;
      }
    }

    const output = buildTayaraResult({ items, totalCount, pagesFetched });
    log(ctx, 'info', `tayara collect done items=${output.count} totalCount=${output.totalCount} pages=${output.pagesFetched}`);
    progress(ctx, 100, 'done');
    return output;
  } finally {
    await browser.close();
  }
}
