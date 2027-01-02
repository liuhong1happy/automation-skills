// skill: wandaloo.forum_collect@0.1.0
//
// 只读采集 Wandaloo 论坛（wandaloo.com/forum/）评论/求购帖：
//   - 纯 HTTP GET 论坛 SSR 页（/forum/、/forum/2.html …），不登录、不注册、不发帖；
//   - 解析 wl-cm-item 评论（评论 id、车型上下文、作者、法语日期、正文、赞/踩、心情）；
//   - 默认 wantedOnly=true：只返回命中求购/采购意向的帖子（relationType=buy/procurement），
//     wantedOnly=false 返回全部评论；
//   - 输出统一市场信号 { site:'wandaloo', items[], count, pagesFetched, scannedComments }；
//   - 0 条结果返回 count=0；0 评论页视为翻页尽头；反爬/挑战/结构异常明确报错。
//
// 错误码：invalid_params / url_not_allowed / page_load_timeout / selector_timeout /
//         need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单。

import {
  ParamError,
  SITE_ORIGIN,
  buildWandalooForumResult,
  forumPageNumber,
  forumPageUrl,
  normalizeParams,
  parseForumPage,
} from './lib.mjs';
import { fetchWithBrowserFallback } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'wandaloo.forum_collect';
export const version = '0.1.0';

const REQUEST_TIMEOUT_MAX = 25000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function toSkillError(sdk, error) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function remainingMs(deadline, sdk) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('page_load_timeout', 'run timed out');
  return left;
}

async function httpGetPage(url, { sdk, signal, deadline }) {
  const timeoutMs = Math.min(remainingMs(deadline, sdk), REQUEST_TIMEOUT_MAX);
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    const request = fetch(url, {
      method: 'GET',
      redirect: 'follow',
      credentials: 'omit',
      signal: combined,
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'fr-MA,fr;q=0.9,en;q=0.6',
        referer: `${SITE_ORIGIN}/forum/`,
        'user-agent': UA,
      },
    });
    response = await (sdk.abortable ? sdk.abortable(request, signal) : request);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    if (error?.name === 'AbortError' || error?.code === 'aborted' || error?.name === 'TimeoutError') {
      throw new sdk.SkillError('page_load_timeout', `request timed out (${url})`);
    }
    throw new sdk.SkillError('page_load_timeout', `request failed (${url}): ${error?.message ?? error}`);
  }
  const html = await response.text().catch(() => '');
  if (response.status === 429) throw new sdk.SkillError('rate_limited', `HTTP 429 on ${url}`);
  if (response.status === 403) {
    return (await fetchWithBrowserFallback({ sdk, signal, log: () => {} }, url, {
      profile: 'wandaloo-forum-main', deadline,
    })).html;
  }
  if (response.status < 200 || response.status >= 300) throw new sdk.SkillError('page_load_timeout', `HTTP ${response.status} on ${url}`);
  if (/just a moment|attention required|verify you are human|cloudflare|access denied|challenge-platform/i.test(html.slice(0, 6000))) {
    return (await fetchWithBrowserFallback({ sdk, signal, log: () => {} }, url, {
      profile: 'wandaloo-forum-main', deadline,
    })).html;
  }
  return html;
}

function pageUrlFor(startUrl, offset) {
  const startPage = forumPageNumber(startUrl);
  const pageNumber = startPage + offset;
  if (pageNumber === 1 && startPage === 1) return startUrl;
  return forumPageUrl(pageNumber);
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
  const { urls, maxItems, maxPages, wantedOnly, timeoutMs } = normalized;
  for (const url of urls) {
    if (sdk.assertPublicHttpUrl) {
      try { await sdk.abortable(sdk.assertPublicHttpUrl(url), signal); } catch (error) {
        if (isAbort(sdk, error)) throw error;
        throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
      }
    }
  }
  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0 ? Math.min(timeoutMs, ctx.timeoutMs) : timeoutMs;
  const deadline = Date.now() + budget;
  const items = [];
  const seen = new Set();
  let pagesFetched = 0;
  let scannedComments = 0;

  try {
    outer: for (const startUrl of urls) {
      const startPage = forumPageNumber(startUrl);
      for (let offset = 0; offset < maxPages; offset += 1) {
        if (items.length >= maxItems) break outer;
        if (signal?.aborted) throw new sdk.AbortError();
        const pageNumber = startPage + offset;
        const pageUrl = pageUrlFor(startUrl, offset);
        const html = await httpGetPage(pageUrl, { sdk, signal, deadline });
        pagesFetched += 1;
        const page = parseForumPage(html, { pageUrl, pageNumber });
        if (page.blocked) throw new sdk.SkillError('need_human', `Wandaloo forum challenge/blocked page on ${pageUrl}`);
        if (!page.hasCommentList && page.comments.length === 0) {
          throw new sdk.SkillError('selector_timeout', `unexpected wandaloo forum page structure on ${pageUrl}`);
        }
        if (page.comments.length === 0) break;
        for (const entry of page.comments) {
          scannedComments += 1;
          if (wantedOnly && !entry.wanted) continue;
          const key = `${pageUrl}#${entry.commentId ?? entry.item.text ?? scannedComments}`;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(entry.item);
          if (items.length >= maxItems) break;
        }
        if (page.comments.length < 10) break;
      }
    }
    return buildWandalooForumResult({ items, pagesFetched, scannedComments });
  } finally {
    /* 纯 HTTP，无需清理资源 */
  }
}
