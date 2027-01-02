// skill: carxus.listing_collect@0.1.0
//
// 只读采集 CarXus（carxus.com，尼日利亚/加纳二手车与进口车门户，ASP.NET SSR）：
//   - 纯 HTTP SSR 抓取（Node 内置 fetch，不启动浏览器、不登录、不提交任何表单）；
//   - 默认打开 /en/Inventory/Search?page=1&pageSize=20，按 page=N 翻页到 maxPages / maxItems；
//   - 解析 div.c_SearchCar 卡片：详情链接 /en/Inventory/Vehicle/{Year-Make-Model-id}、
//     标题、地区、里程、三币种价格（USD/NGN/GHS）、卖家主页；/rss.xml 为站点文章 RSS（无车辆条目，不使用）；
//   - urls 里给出详情页地址时抓详情页补全里程/车身/变速箱/燃料/颜色等字段；
//   - 输出统一市场信号 items[]（site="carxus"，countryCode 按车辆所在地 US/NG/GH，currency 随地区币种）。
//
// 错误码：url_not_allowed / invalid_params / page_load_timeout /
//         selector_timeout / need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单，不绕过验证码/登录。

import {
  ParamError,
  SITE,
  buildCarxusResult,
  buildPageUrl,
  normalizeParams,
  parseDetailHtml,
  parseListingHtml,
  toCarxusItem,
} from './lib.mjs';
import { fetchWithBrowserFallback } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'carxus.listing_collect';
export const version = '0.1.0';

const FETCH_TIMEOUT_MAX_MS = 45000;
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

async function fetchHtml(url, { deadline, signal, sdk }) {
  const timeout = Math.min(remainingMs(deadline, sdk), FETCH_TIMEOUT_MAX_MS);
  const timeoutSignal = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let response;
  try {
    response = await sdk.abortable(
      fetch(url, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-NG,en;q=0.9',
          'User-Agent': USER_AGENT,
        },
        signal: combined,
      }),
      combined,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new sdk.SkillError('page_load_timeout', `request timed out after ${timeout}ms: ${url}`);
    }
    throw new sdk.SkillError('page_load_timeout', `request failed (${url}): ${error?.message ?? error}`);
  }

  if (response.status === 429) {
    throw new sdk.SkillError('rate_limited', `page returned HTTP 429: ${url}`);
  }
  if (response.status === 403) {
    return (await fetchWithBrowserFallback({ sdk, signal, log: () => {} }, url, {
      profile: 'carxus-main', deadline,
    })).html;
  }
  if (response.status >= 400) {
    throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${response.status}: ${url}`);
  }

  try {
    const text = await sdk.abortable(response.text(), combined);
    if (/just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard|access denied/i.test(text.slice(0, 4000))) {
      return (await fetchWithBrowserFallback({ sdk, signal, log: () => {} }, url, {
        profile: 'carxus-main', deadline,
      })).html;
    }
    return text;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new sdk.SkillError('page_load_timeout', `response body timed out after ${timeout}ms: ${url}`);
    }
    throw new sdk.SkillError('page_load_timeout', `failed to read response (${url}): ${error?.message ?? error}`);
  }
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

  const { country, urls, maxItems, maxPages, headless, timeoutMs } = normalized;

  for (const entry of urls) {
    try {
      await sdk.abortable(sdk.assertPublicHttpUrl(entry.url), signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
    }
  }

  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
    ? Math.min(timeoutMs, ctx.timeoutMs)
    : timeoutMs;
  const deadline = Date.now() + budget;

  log(ctx, 'info', `carxus collect start country=${country} urls=${urls.length} maxItems=${maxItems} maxPages=${maxPages} headless=${headless}`);

  const items = [];
  const seen = new Set();
  const fetchedPages = [];
  let totalCount = null;
  const state = { sdk, signal, ctx, deadline };

  for (const entry of urls) {
    if (items.length >= maxItems) break;
    if (signal?.aborted) throw new sdk.AbortError();
    if (Date.now() >= deadline) throw new sdk.SkillError('page_load_timeout', 'run timed out');

    if (entry.kind === 'detail') {
      const html = await fetchHtml(entry.url, state);
      fetchedPages.push(entry.url);
      const detail = parseDetailHtml(html, { url: entry.url, origin: SITE.origin });
      if (detail.blocked) throw new sdk.SkillError('need_human', `${SITE.domain} 返回人机验证/访问受限页面，请人工处理后重试`);
      if (detail.rateLimited) throw new sdk.SkillError('rate_limited', `${SITE.domain} 返回限流提示`);
      if (!detail.card) {
        throw new sdk.SkillError('selector_timeout', `no listing detail found on ${SITE.domain} (layout may have changed)`);
      }
      const item = toCarxusItem(detail.card, SITE);
      if (item.url && item.title && !seen.has(item.url)) {
        seen.add(item.url);
        items.push(item);
      }
      continue;
    }

    for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
      if (items.length >= maxItems) break;
      if (signal?.aborted) throw new sdk.AbortError();
      if (Date.now() >= deadline) throw new sdk.SkillError('page_load_timeout', 'run timed out');
      const url = buildPageUrl(entry.url, pageNumber);
      progress(ctx, Math.min(95, Math.round((items.length / Math.max(1, maxItems)) * 90)), `page ${pageNumber}: ${url}`);

      const html = await fetchHtml(url, state);
      fetchedPages.push(url);
      const snapshot = parseListingHtml(html);
      if (snapshot.blocked) throw new sdk.SkillError('need_human', `${SITE.domain} 返回人机验证/访问受限页面，请人工处理后重试`);
      if (snapshot.rateLimited) throw new sdk.SkillError('rate_limited', `${SITE.domain} 返回限流提示`);
      if (snapshot.totalCount !== null) totalCount = snapshot.totalCount;
      if (pageNumber === 1 && snapshot.cards.length === 0 && !snapshot.emptyHint && !snapshot.hasListingDom) {
        throw new sdk.SkillError(
          'selector_timeout',
          `no car cards found on ${SITE.domain} (0 results return count=0; layout may have changed)`,
        );
      }

      let added = 0;
      for (const card of snapshot.cards) {
        if (items.length >= maxItems) break;
        if (seen.has(card.url)) continue;
        seen.add(card.url);
        const item = toCarxusItem(card, SITE);
        if (!item.url || !item.title) continue;
        items.push(item);
        added += 1;
      }
      if (snapshot.cards.length === 0) break;
      if (added === 0) break;
    }
  }

  const output = buildCarxusResult({ url: fetchedPages[0] ?? urls[0].url, urls: fetchedPages, items, totalCount });
  log(ctx, 'info', `carxus collect done items=${output.count} pages=${fetchedPages.length} totalCount=${output.totalCount}`);
  progress(ctx, 100, 'done');
  return output;
}
