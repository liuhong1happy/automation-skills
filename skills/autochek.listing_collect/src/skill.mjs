// skill: autochek.listing_collect@0.1.0
//
// 只读采集 Autochek（autochek.africa）左舵国家站（ng/gh/ci，及预留 sn/ma/eg）的在售车辆列表：
//   - 纯 HTTP fetch 列表页（不登录），解析 <script id="__NEXT_DATA__"> 的
//     props.pageProps.cars.result，按 ?page_number=N 翻页直到 maxItems/maxPages；
//   - 列表缺字段（品牌/车型/年/价）时用详情页 Product JSON-LD 兜底（detailFallback，默认 true）；
//   - 无 Cloudflare 挑战时不开浏览器；遇到挑战/403 才懒加载 Chrome 回退，仍失败抛 need_human；
//   - 输出统一市场信号 items[]（site="autochek"），perSite[] 附各国家站结果数与总数；
//   - 单站失败不拖垮其它站；全部站点失败时抛出首个错误码；0 条结果返回 count=0。
//
// 错误码：url_not_allowed / invalid_params / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单。

import {
  ParamError,
  SITES,
  applyDetailToItem,
  buildAutochekResult,
  extractNextData,
  isChallengeHtml,
  normalizeParams,
  parseAutochekNextData,
  parseProductJsonLd,
  toAutochekItem,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'autochek.listing_collect';
export const version = '0.1.3';

const NAV_TIMEOUT_MAX = 45000;
const REQUEST_TIMEOUT_MAX = 30000;
const CHALLENGE_GRACE_MS = 15000;
const DETAIL_FALLBACK_MAX = 10;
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

function isSkillError(sdk, error) {
  return error?.name === 'SkillError' || (typeof sdk.SkillError === 'function' && error instanceof sdk.SkillError);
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

/** 纯 HTTP GET，返回 { status, text, finalUrl }。 */
async function httpGet(url, { accept, sdk, signal, deadline }) {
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
        accept: accept ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9,fr;q=0.8',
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

/** 浏览器回退：导航后等 __NEXT_DATA__ 就绪（挑战超过宽限期抛 need_human）。 */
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
    if (challenge) log(ctx, 'info', 'autochek challenge in progress, waiting');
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

/** HTTP 优先取 HTML；403/挑战时懒加载浏览器回退。 */
async function fetchListingHtml(url, { sdk, signal, deadline, ctx, getBrowser }) {
  const res = await httpGet(url, { sdk, signal, deadline });
  if (res.status === 429) throw new sdk.SkillError('rate_limited', `page returned HTTP 429: ${url}`);
  if (res.status === 403 || (res.status < 400 && isChallengeHtml(res.text))) {
    log(ctx, 'warn', `autochek HTTP ${res.status}/challenge on ${url}; trying browser fallback`);
    const browser = await getBrowser();
    if (!browser) throw new sdk.SkillError('need_human', `access blocked (HTTP ${res.status}) on ${url}`);
    return fetchHtmlViaBrowser(browser, url, { sdk, signal, deadline, ctx });
  }
  if (res.status >= 400) {
    throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${res.status}: ${url}`);
  }
  return res.text;
}

function withPageNumber(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  url.searchParams.set('page_number', String(pageNumber));
  return url.href;
}

function needsDetailFallback(item) {
  return Boolean(item?.url) && (item.brand === null || item.model === null || item.year === null || item.price === null);
}

async function collectTarget(target, options) {
  const { sdk, signal, ctx, deadline, maxItems, maxPages, detailFallback, getBrowser, detailBudget } = options;
  const config = SITES[target.key];
  const result = {
    site: 'autochek',
    siteKey: config.key,
    countryCode: config.countryCode,
    language: config.lang,
    currency: config.currency,
    url: target.urls[0] ?? config.defaultUrl,
    count: 0,
    totalCount: null,
    status: 'ok',
  };
  const items = [];
  const seen = new Set();
  let totalCount = null;

  outer: for (const baseUrl of target.urls) {
    for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
      if (items.length >= maxItems) break outer;
      if (signal?.aborted) throw new sdk.AbortError();
      remainingMs(deadline, sdk);
      const url = pageNumber === 1 ? baseUrl : withPageNumber(baseUrl, pageNumber);

      const html = await fetchListingHtml(url, { sdk, signal, deadline, ctx, getBrowser });
      const nextData = extractNextData(html);
      if (nextData === null || nextData === undefined) {
        throw new sdk.SkillError('selector_timeout', `__NEXT_DATA__ not found on ${url} (layout may have changed)`);
      }
      const pp = nextData?.props?.pageProps;
      if (nextData?.page === '/welcome' || pp?.url === '/welcome') {
        throw new sdk.SkillError('selector_timeout', `autochek ${config.key} is unavailable (redirected to /welcome): ${url}`);
      }
      const payload = parseAutochekNextData(nextData);
      if (!payload) {
        throw new sdk.SkillError('selector_timeout', `pageProps.cars.result not found on ${url} (layout may have changed)`);
      }
      if (payload.total !== null) totalCount = payload.total;
      if (payload.currentPage !== null && payload.currentPage !== pageNumber) {
        // 站点忽略了 page_number 参数、仍返回第 1 页 → 不再翻页。
        if (pageNumber > 1) break;
      }

      let added = 0;
      for (const car of payload.cars) {
        if (items.length >= maxItems) break;
        const key = car?.id ?? car?.websiteUrl ?? `${car?.title}|${car?.marketplacePrice}`;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const item = toAutochekItem(car, config, {
          pageUrl: url,
          pageCurrency: payload.currency ?? config.currency,
          total: payload.total,
        });
        if (!item.url && !item.title) continue;
        items.push(item);
        added += 1;
      }
      if (payload.cars.length === 0) break;
      if (added === 0) break;
      if (totalCount !== null && items.length >= totalCount) break;
    }
  }

  if (detailFallback) {
    for (let index = 0; index < items.length; index += 1) {
      if (detailBudget.used >= DETAIL_FALLBACK_MAX) break;
      if (!needsDetailFallback(items[index])) continue;
      if (signal?.aborted) throw new sdk.AbortError();
      if (Date.now() >= deadline) break;
      detailBudget.used += 1;
      try {
        const res = await httpGet(items[index].url, { sdk, signal, deadline });
        if (res.status !== 200) continue;
        const detail = parseProductJsonLd(res.text);
        if (detail) items[index] = applyDetailToItem(items[index], detail);
      } catch (error) {
        if (isAbort(sdk, error)) throw error;
        log(ctx, 'warn', `autochek detail fallback failed for ${items[index].url}: ${error?.message ?? error}`);
      }
    }
  }

  result.count = items.length;
  result.totalCount = totalCount;
  return { result, items };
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

  const { targets, maxItems, maxPages, detailFallback, headless, timeoutMs, accountRef } = normalized;

  for (const target of targets) {
    for (const url of target.urls) {
      try {
        await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
      } catch (error) {
        if (isAbort(sdk, error)) throw error;
        throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
      }
    }
  }

  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0 ? Math.min(timeoutMs, ctx.timeoutMs) : timeoutMs;
  const deadline = Date.now() + budget;

  log(ctx, 'info', `autochek collect start sites=${targets.map((t) => t.key).join(',')} maxItems=${maxItems} maxPages=${maxPages}`);

  const browser = createBrowser(sdk, { accountRef, headless });
  const getBrowser = async () => browser;
  const detailBudget = { used: 0 };
  const allItems = [];
  const perSite = [];
  const errors = [];

  try {
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      const config = SITES[target.key];
      if (signal?.aborted) throw new sdk.AbortError();
      if (allItems.length >= maxItems) break;
      progress(ctx, Math.min(95, 5 + Math.round((index / Math.max(1, targets.length)) * 90)), `collecting ${config.key} (${index + 1}/${targets.length})`);
      try {
        const { result, items } = await collectTarget(target, {
          sdk,
          signal,
          ctx,
          deadline,
          maxItems: maxItems - allItems.length,
          maxPages,
          detailFallback,
          getBrowser,
          detailBudget,
        });
        // 重新按 target 的站点配置映射 countryCode 等字段已在 collectTarget 内完成。
        allItems.push(...items);
        perSite.push(result);
      } catch (error) {
        if (isAbort(sdk, error)) throw error;
        const skillError = isSkillError(sdk, error)
          ? error
          : new sdk.SkillError('page_load_timeout', error?.message ?? String(error));
        errors.push(skillError);
        log(ctx, 'warn', `autochek ${config.key} failed: ${skillError.code} ${skillError.message}`);
        perSite.push({
          site: 'autochek',
          siteKey: config.key,
          countryCode: config.countryCode,
          language: config.lang,
          currency: config.currency,
          url: target.urls[0] ?? config.defaultUrl,
          count: 0,
          totalCount: null,
          status: 'error',
          error: { code: skillError.code, message: skillError.message },
        });
      }
    }

    if (errors.length === targets.length && errors.length > 0) throw errors[0];

    const output = buildAutochekResult({ items: allItems, perSite });
    log(ctx, 'info', `autochek collect done items=${output.count} perSite=${perSite.map((entry) => `${entry.siteKey}:${entry.count}${entry.status === 'ok' ? '' : `(${entry.status})`}`).join(',')}`);
    progress(ctx, 100, 'done');
    return output;
  } finally {
    await browser.close();
  }
}
