// skill: megebeya.listing_collect@0.1.0
//
// 只读采集 megebeya.com（埃塞俄比亚）二手车/车辆分类广告：
//   - 直连 fetch（Node 内置），不启动浏览器、不登录、不提交任何表单；
//   - 列表页 WordPress /ad_condition/used-cars/（/page/N/ 分页），卡片
//     <div class="col-... category-grid-box-1-wrap">：标题/价格(ETB)/年份/车况/
//     变速箱/Sell|Buy/日期/卖家类型/电话；
//   - 详情页 /ad/{slug}/ 可选补齐描述（text）、城市、里程、车身/排量/燃料/颜色
//     （includeDetails 默认 true；单条失败只记 warn，不影响列表结果）；
//   - 也支持直接传入详情页 URL，抓取单条车源；
//   - 输出统一市场信号 items[]（site="megebeya", countryCode=ET, language=en,
//     currency=ETB），0 条结果返回 count=0，页面结构异常/被拦截抛错。
//
// 错误码：invalid_params / url_not_allowed / page_load_timeout /
//         selector_timeout / need_human / rate_limited。
// 取消：所有等待都用 ctx.sdk.abortable / ctx.sdk.sleep，AbortError 原样抛出。

import {
  DEFAULT_URL,
  ParamError,
  buildMegebeyaPageUrl,
  buildMegebeyaResult,
  isAllowedMegebeyaHost,
  mergeMegebeyaDetail,
  normalizeParams,
  parseMegebeyaDetailHtml,
  parseMegebeyaListHtml,
  parseMegebeyaUrl,
  toMegebeyaItem,
} from './lib.mjs';
import { fetchWithBrowserFallback } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'megebeya.listing_collect';
export const version = '0.1.0';

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ACCEPT_LANGUAGE = 'en-US,en;q=0.9,am;q=0.6';
const FETCH_TIMEOUT_MAX_MS = 25000;
const REQUEST_DELAY_MS = 300;
const DETAIL_DELAY_MS = 200;
const BLOCKED_RE = /just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard|access denied/i;
const RATE_LIMIT_RE = /too many requests|rate limit/i;

function isAbortError(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function toSkillError(sdk, error) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  return error;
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

async function politeDelay(sdk, signal, ms) {
  if (!ms) return;
  try {
    await sdk.abortable(sdk.sleep(ms), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
  }
}

/** 只读 GET 一页 HTML：SSRF 校验 + 超时 + 反爬识别 + HTTP 错误码映射。 */
async function fetchPage(url, { sdk, signal, deadline }) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('page_load_timeout', 'run timed out');

  try {
    await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    if (error instanceof ParamError) throw toSkillError(sdk, error);
    throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch { /* ignore */ }
  }, Math.min(left, FETCH_TIMEOUT_MAX_MS));
  const onAbort = () => {
    try { controller.abort(); } catch { /* ignore */ }
  };
  signal?.addEventListener?.('abort', onAbort);

  let response;
  let body;
  try {
    response = await sdk.abortable(
      fetch(url, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': ACCEPT_LANGUAGE,
        },
        signal: controller.signal,
      }),
      signal,
    );
    body = await sdk.abortable(response.text(), signal);
  } catch (error) {
    if (signal?.aborted) throw new sdk.AbortError();
    if (isAbortError(sdk, error)) throw error;
    if (timedOut) throw new sdk.SkillError('page_load_timeout', `request timed out: ${url}`);
    throw new sdk.SkillError('page_load_timeout', `request failed (${url}): ${error?.message ?? error}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }

  const status = Number(response?.status ?? 0);
  const finalUrl = typeof response?.url === 'string' && response.url !== '' ? response.url : url;
  let finalHost = '';
  try {
    finalHost = new URL(finalUrl).hostname.toLowerCase();
  } catch {
    finalHost = '';
  }
  if (!isAllowedMegebeyaHost(finalHost)) {
    throw new sdk.SkillError('url_not_allowed', `redirected to disallowed host: ${finalHost || finalUrl}`);
  }
  if (status === 429) throw new sdk.SkillError('rate_limited', `HTTP 429: ${url}`);
  if (status === 401 || status === 403) {
    return await fetchWithBrowserFallback({ sdk, signal, log: () => {} }, url, {
      profile: 'megebeya-main', deadline, blockedRe: BLOCKED_RE,
    });
  }
  if (status < 200 || status >= 400) {
    throw new sdk.SkillError('page_load_timeout', `HTTP ${status}: ${url}`);
  }
  if (typeof body !== 'string' || body.length === 0) {
    throw new sdk.SkillError('page_load_timeout', `empty response: ${url}`);
  }
  const head = body.slice(0, 4000);
  if (BLOCKED_RE.test(head)) {
    return await fetchWithBrowserFallback({ sdk, signal, log: () => {} }, url, {
      profile: 'megebeya-main', deadline, blockedRe: BLOCKED_RE,
    });
  }
  if (RATE_LIMIT_RE.test(head)) {
    throw new sdk.SkillError('rate_limited', `rate-limit notice detected: ${url}`);
  }
  return { html: body, finalUrl, status };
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

  const {
    urls,
    maxItems,
    maxPages,
    includeDetails,
    headless,
    timeoutMs,
  } = normalized;

  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
    ? Math.min(timeoutMs, ctx.timeoutMs)
    : timeoutMs;
  const deadline = Date.now() + budget;

  // 先把所有 URL 校验一遍（主机/路径/协议），任何非法 URL 在发请求前拒绝。
  const parsedUrls = urls.map((rawUrl) => {
    try {
      return parseMegebeyaUrl(rawUrl);
    } catch (error) {
      throw toSkillError(sdk, error);
    }
  });

  log(ctx, 'info', `megebeya collect start urls=${urls.length} maxItems=${maxItems} maxPages=${maxPages} includeDetails=${includeDetails} headless=${headless}(fetch-only)`);

  const cards = [];
  const seen = new Set();
  const pages = [];

  const addCard = (card) => {
    if (!card || !card.url || seen.has(card.url)) return false;
    if (cards.length >= maxItems) return false;
    seen.add(card.url);
    cards.push(card);
    return true;
  };

  for (let u = 0; u < parsedUrls.length; u += 1) {
    if (cards.length >= maxItems) break;
    if (signal?.aborted) throw new sdk.AbortError();
    const parsed = parsedUrls[u];
    progress(ctx, Math.min(90, 5 + Math.round((u / parsedUrls.length) * 80)), `collecting ${parsed.kind} ${parsed.url}`);

    if (parsed.kind === 'detail') {
      const page = await fetchPage(parsed.url, { sdk, signal, deadline });
      const detail = parseMegebeyaDetailHtml(page.html, parsed.url);
      if (!detail || (!detail.title && !detail.priceText && !detail.description)) {
        throw new sdk.SkillError('selector_timeout', `detail page layout unexpected: ${parsed.url}`);
      }
      detail.url = parsed.url;
      addCard(detail);
      continue;
    }

    const startPage = parsed.pageNumber ?? 1;
    for (let offset = 0; offset < maxPages; offset += 1) {
      if (cards.length >= maxItems) break;
      if (signal?.aborted) throw new sdk.AbortError();
      const pageNo = startPage + offset;
      const pageUrl = buildMegebeyaPageUrl(parsed.url, pageNo);
      let page;
      try {
        page = await fetchPage(pageUrl, { sdk, signal, deadline });
      } catch (error) {
        if (offset === 0 || isAbortError(sdk, error) || ['need_human', 'rate_limited'].includes(error?.code)) throw error;
        log(ctx, 'warn', `megebeya page ${pageNo} failed: ${error?.code ?? ''} ${error?.message ?? error}`);
        break;
      }
      pages.push(pageUrl);
      const snapshot = parseMegebeyaListHtml(page.html, { baseUrl: pageUrl });
      if (snapshot.cards.length === 0) {
        if (offset === 0 && !snapshot.emptyHint) {
          throw new sdk.SkillError(
            'selector_timeout',
            `no listing cards found on ${pageUrl} (0 results return count=0; layout may have changed)`,
          );
        }
        break;
      }
      let added = 0;
      for (const card of snapshot.cards) {
        if (addCard(card)) added += 1;
        if (cards.length >= maxItems) break;
      }
      if (added === 0) break;
      if (offset + 1 < maxPages) await politeDelay(sdk, signal, REQUEST_DELAY_MS);
    }
  }

  if (includeDetails && cards.length > 0) {
    for (let i = 0; i < cards.length; i += 1) {
      if (signal?.aborted) throw new sdk.AbortError();
      const card = cards[i];
      if (card.detailFetched || card.source === 'detail') continue;
      if (Date.now() >= deadline - 500) break;
      try {
        await politeDelay(sdk, signal, DETAIL_DELAY_MS);
        const page = await fetchPage(card.url, { sdk, signal, deadline });
        const detail = parseMegebeyaDetailHtml(page.html, card.url);
        if (detail && (detail.title || detail.description || detail.priceText)) {
          Object.assign(card, mergeMegebeyaDetail(card, detail));
        } else {
          card.detailFetched = false;
        }
      } catch (error) {
        if (isAbortError(sdk, error) || signal?.aborted) throw error;
        log(ctx, 'warn', `megebeya detail failed ${card.url}: ${error?.code ?? ''} ${error?.message ?? error}`);
        card.detailFetched = false;
      }
      progress(ctx, Math.min(95, 85 + Math.round(((i + 1) / cards.length) * 10)), `details ${i + 1}/${cards.length}`);
    }
  }

  const items = cards.slice(0, maxItems).map((card) => toMegebeyaItem(card)).filter((item) => item.url || item.title);
  const output = buildMegebeyaResult({ items, url: urls[0] ?? DEFAULT_URL, urls, pages });
  log(ctx, 'info', `megebeya collect done items=${output.count} pages=${pages.length}`);
  progress(ctx, 100, 'done');
  return output;
}
