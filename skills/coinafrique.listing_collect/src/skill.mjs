// skill: coinafrique.listing_collect@0.1.0
//
// 只读采集 CoinAfrique（{cc}.coinafrique.com，法语非洲 17 国配置 / 13 国实测可访问）
// 汽车分类页的在售车辆列表：
//   - 纯 HTTP SSR 抓取（Node 内置 fetch，不启动浏览器、不登录、不提交任何表单）；
//   - 默认打开各国家站 /categorie/voitures，按 ?page=N 翻页到 maxPages / maxItems；
//   - 解析 card ad__card 卡片：链接/标题/价格/地点/卖家/发布时间；
//   - urls 里给出 /annonce/voitures/{slug}-{id} 详情页时抓详情补全描述与车况字段；
//   - 输出统一市场信号 items[]（site="coinafrique"，语言 fr，国家/本币按站点）；
//   - 单站失败不拖垮其它站（记入 perSite[].status='error'）；全部站点失败时抛出首个错误码。
//
// 错误码：url_not_allowed / invalid_params / page_load_timeout /
//         selector_timeout / need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单，不绕过验证码/登录。

import {
  ParamError,
  SITES,
  buildCoinafriqueResult,
  parseDetailHtml,
  parseListingHtml,
  normalizeParams,
  toCoinafriqueItem,
} from './lib.mjs';
import { fetchWithBrowserFallback } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'coinafrique.listing_collect';
export const version = '0.1.2';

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

function isSkillError(sdk, error) {
  return error?.name === 'SkillError' || (typeof sdk.SkillError === 'function' && error instanceof sdk.SkillError);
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
          'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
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
      profile: 'coinafrique-main', deadline,
    })).html;
  }
  if (response.status >= 400) {
    throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${response.status}: ${url}`);
  }

  try {
    const text = await sdk.abortable(response.text(), combined);
    if (/just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard|access denied/i.test(text.slice(0, 4000))) {
      return (await fetchWithBrowserFallback({ sdk, signal, log: () => {} }, url, {
        profile: 'coinafrique-main', deadline,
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

function withPageParam(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  url.searchParams.set('page', String(pageNumber));
  return url.href;
}

async function collectTarget(target, options) {
  const { sdk, signal, ctx, deadline, maxItems, maxPages } = options;
  const config = SITES[target.key];
  const items = [];
  const seen = new Set();

  for (const entry of target.urls) {
    if (items.length >= maxItems) break;
    if (signal?.aborted) throw new sdk.AbortError();
    if (Date.now() >= deadline) throw new sdk.SkillError('page_load_timeout', 'run timed out');

    if (entry.kind === 'annonce') {
      const html = await fetchHtml(entry.url, { deadline, signal, sdk });
      const detail = parseDetailHtml(html, { config, url: entry.url });
      if (detail.blocked) {
        throw new sdk.SkillError('need_human', `${config.domain} 返回人机验证/访问受限页面，请人工处理后重试`);
      }
      if (detail.rateLimited) {
        throw new sdk.SkillError('rate_limited', `${config.domain} 返回限流提示`);
      }
      if (!detail.card || (!detail.card.title && !detail.card.priceText)) {
        throw new sdk.SkillError('selector_timeout', `no listing detail found on ${config.domain} (layout may have changed)`);
      }
      if (!seen.has(entry.url)) {
        seen.add(entry.url);
        const item = toCoinafriqueItem(detail.card, config);
        if (item.url && item.title) items.push(item);
      }
      continue;
    }

    for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
      if (items.length >= maxItems) break;
      if (signal?.aborted) throw new sdk.AbortError();
      if (Date.now() >= deadline) throw new sdk.SkillError('page_load_timeout', 'run timed out');
      const url = pageNumber === 1 ? entry.url : withPageParam(entry.url, pageNumber);

      const html = await fetchHtml(url, { deadline, signal, sdk });
      const snapshot = parseListingHtml(html, config);
      if (snapshot.blocked) {
        throw new sdk.SkillError('need_human', `${config.domain} 返回人机验证/访问受限页面，请人工处理后重试`);
      }
      if (snapshot.rateLimited) {
        throw new sdk.SkillError('rate_limited', `${config.domain} 返回限流提示`);
      }
      if (pageNumber === 1 && snapshot.cards.length === 0 && !snapshot.emptyHint && !snapshot.hasListingDom) {
        throw new sdk.SkillError(
          'selector_timeout',
          `no car cards found on ${config.domain} (0 results return count=0; layout may have changed)`,
        );
      }

      let added = 0;
      for (const card of snapshot.cards) {
        if (items.length >= maxItems) break;
        if (seen.has(card.url)) continue;
        seen.add(card.url);
        const item = toCoinafriqueItem(card, config);
        if (!item.url || !item.title) continue;
        items.push(item);
        added += 1;
      }
      if (snapshot.cards.length === 0) break;
      if (added === 0) break;
    }
  }
  return items;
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

  const { targets, maxItems, maxPages, headless, timeoutMs } = normalized;

  for (const target of targets) {
    for (const entry of target.urls) {
      try {
        await sdk.abortable(sdk.assertPublicHttpUrl(entry.url), signal);
      } catch (error) {
        if (isAbort(sdk, error)) throw error;
        throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
      }
    }
  }

  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
    ? Math.min(timeoutMs, ctx.timeoutMs)
    : timeoutMs;
  const deadline = Date.now() + budget;

  log(ctx, 'info', `coinafrique collect start sites=${targets.map((t) => t.key).join(',')} maxItems=${maxItems} maxPages=${maxPages} headless=${headless}`);

  const allItems = [];
  const perSite = [];
  const errors = [];

  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    const config = SITES[target.key];
    if (signal?.aborted) throw new sdk.AbortError();
    progress(
      ctx,
      Math.min(95, 5 + Math.round((index / Math.max(1, targets.length)) * 90)),
      `collecting ${config.key} (${index + 1}/${targets.length})`,
    );
    try {
      const items = await collectTarget(target, { sdk, signal, ctx, deadline, maxItems, maxPages });
      allItems.push(...items);
      perSite.push({
        site: config.siteId,
        siteKey: config.key,
        domain: config.domain,
        countryCode: config.countryCode,
        language: config.lang,
        currency: config.currency,
        url: target.urls[0]?.url ?? config.defaultUrl,
        count: items.length,
        status: 'ok',
      });
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      const skillError = isSkillError(sdk, error)
        ? error
        : new sdk.SkillError('page_load_timeout', error?.message ?? String(error));
      errors.push(skillError);
      log(ctx, 'warn', `coinafrique ${config.key} failed: ${skillError.code} ${skillError.message}`);
      perSite.push({
        site: config.siteId,
        siteKey: config.key,
        domain: config.domain,
        countryCode: config.countryCode,
        language: config.lang,
        currency: config.currency,
        url: target.urls[0]?.url ?? config.defaultUrl,
        count: 0,
        status: 'error',
        error: { code: skillError.code, message: skillError.message },
      });
    }
  }

  if (errors.length === targets.length && errors.length > 0) {
    throw errors[0];
  }

  const output = buildCoinafriqueResult({ items: allItems, perSite });
  log(ctx, 'info', `coinafrique collect done items=${output.count} perSite=${perSite.map((entry) => `${entry.siteKey}:${entry.count}${entry.status === 'ok' ? '' : `(${entry.status})`}`).join(',')}`);
  progress(ctx, 100, 'done');
  return output;
}
