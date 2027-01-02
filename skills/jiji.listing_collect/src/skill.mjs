// skill: jiji.listing_collect@0.2.0
//
// 只读采集 jiji.ng 车辆列表/搜索结果页（只采不发，绝不发布）：
//   - 持久 profile 由 params.profileDir ?? ctx.sdk.ensureProfileDir(accountRef) 决定；
//     headless 默认 true，与有头模式共用同一 profile。
//   - 支持 url 或 urls[]（最多 20 个列表/搜索页）；先解析 JSON-LD，再按车源卡片/
//     车源链接抽取；滚动加载与「下一页」都会走，直到拿到 maxItems 条（1..200）。
//   - 输出保留 listings[]，并追加统一市场信号 items[]（site="jiji", sourceType="listing"）。
//   - includeReplies=true 时逐条只读打开车源详情页，抽取可见评论/回复/询价 →
//     replies[]（price_ask / buy / procurement / sell）；单条详情页失败不影响整体。
//   - 「0 条结果」返回 count=0；页面结构异常/被拦截则抛错，绝不静默返回空。
//
// 错误码：url_not_allowed / page_load_timeout / selector_timeout /
//         browser_launch_failed / need_human。
// 取消：所有等待都用 ctx.sdk.abortable / ctx.sdk.sleep，AbortError 原样抛出。

import {
  ParamError,
  buildCollectResult,
  extractListingsFromPage,
  extractRepliesFromPage,
  isAllowedJijiHost,
  normalizeListing,
  normalizeParams,
  normalizeReply,
  toListingItem,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'jiji.listing_collect';
export const version = '0.2.6';

const NAV_TIMEOUT_MAX = 45000;
const MAX_ROUNDS = 25;
const SCROLL_WAIT_MS = 1200;
const REPLY_SETTLE_MS = 600;
const CHALLENGE_WAIT_MS = 30000;
const CHALLENGE_POLL_MS = 1500;

const BLOCKED_RE = /captcha|verify you are human|are you a robot|access denied|just a moment|attention required|cf-challenge|请稍候|正在进行安全验证|正在验证您/i;

function isAbortError(sdk, error) {
  return (typeof sdk.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function asSkillError(sdk, error) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  if (isAbortError(sdk, error)) return error;
  if (error?.name === 'SkillError') return error;
  // 兜底：Playwright/页面抛出的原始异常也要变成业务错误码，不能裸抛。
  return new sdk.SkillError('page_load_timeout', error?.message ?? String(error));
}

function remainingMs(sdk, deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('page_load_timeout', 'run timed out');
  return left;
}

function progress(ctx, pct, note) {
  try {
    ctx.progress(pct, note);
  } catch {
    // 进度通知失败不影响执行。
  }
}

async function gotoPage(page, url, sdk, signal, deadline) {
  let response;
  try {
    response = await sdk.abortable(
      page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remainingMs(sdk, deadline), NAV_TIMEOUT_MAX),
      }),
      signal,
    );
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
  }
  // 403/429 常是 Cloudflare 挑战页，留给后面的 blocked 检测报 need_human；
  // 其它 4xx/5xx 才是真正的加载失败。
  if (response && typeof response.status === 'function') {
    const status = response.status();
    if (status >= 400 && status !== 403 && status !== 429) {
      throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${status}: ${url}`);
    }
  }
}

/**
 * Cloudflare 的托管挑战页（「请稍候… / 正在进行安全验证」）通常在 JS 校验完成后
 * 自动跳转；刚 domcontentloaded 就判 need_human 会误杀。这里在预算内轮询等待
 * 挑战消失，超时仍被拦才由调用方抛 need_human（不点击/不绕过验证码）。
 */
async function waitForChallengeClear(page, sdk, signal, deadline) {
  let snapshot = await snapshotPage(page, sdk, signal);
  if (!snapshot.blocked) return snapshot;
  await settleCloudflareChallenge(
    { sdk, signal, log: () => {} },
    page,
    { deadline, firstClickMs: 0, clickWaitMs: 10000, finalWaitMs: 8000, maxClicks: 2 },
  );
  return await snapshotPage(page, sdk, signal);
}

async function snapshotPage(page, sdk, signal) {
  let snapshot;
  try {
    snapshot = await sdk.abortable(page.evaluate(extractListingsFromPage), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `failed to extract listings: ${error?.message ?? error}`);
  }
  return snapshot && typeof snapshot === 'object'
    ? snapshot
    : { items: [], hasListingDom: false, emptyHint: false, blocked: false };
}

/** 找到「下一页」链接；只接受 jiji.ng 主机。 */
async function findNextHref(page, sdk, signal) {
  let href;
  try {
    href = await sdk.abortable(page.evaluate(() => {
      const candidates = [
        'a[rel="next"]',
        'a[aria-label*="next" i]',
        'a[title*="next" i]',
      ];
      for (const selector of candidates) {
        for (const anchor of document.querySelectorAll(selector)) {
          if (anchor.hasAttribute('disabled') || anchor.getAttribute('aria-disabled') === 'true') continue;
          const raw = anchor.getAttribute('href');
          if (!raw) continue;
          try {
            const url = new URL(raw, location.href);
            if (url.hostname !== location.hostname) continue;
            return url.href;
          } catch {
            // 忽略非法 href。
          }
        }
      }
      // 通用分页条：只有文案明确是「下一页」才点，避免在页码之间来回跳。
      const nextLabel = /next|›|»|→/i;
      for (const anchor of document.querySelectorAll('a[href*="page="]')) {
        if (anchor.hasAttribute('disabled') || anchor.getAttribute('aria-disabled') === 'true') continue;
        const label = `${anchor.textContent || ''} ${anchor.getAttribute('aria-label') || ''} ${anchor.getAttribute('title') || ''}`;
        if (!nextLabel.test(label)) continue;
        const raw = anchor.getAttribute('href');
        if (!raw) continue;
        try {
          const url = new URL(raw, location.href);
          if (url.hostname !== location.hostname) continue;
          return url.href;
        } catch {
          // 忽略非法 href。
        }
      }
      return null;
    }), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return null;
  }

  if (typeof href !== 'string' || href === '') return null;
  try {
    if (!isAllowedJijiHost(new URL(href).hostname)) return null;
  } catch {
    return null;
  }
  return href;
}

function addListings(target, seen, rawItems, maxItems) {
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    if (target.length >= maxItems) return;
    const listing = normalizeListing(raw);
    if (!listing.url && !listing.title) continue;
    const key = listing.id || listing.url || `${listing.title}|${listing.price}|${listing.location}`;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(listing);
  }
}

async function detailPageBlocked(page, sdk, signal) {
  try {
    const state = await sdk.abortable(
      page.evaluate(() => ({
        title: document.title || '',
        text: (document.body?.innerText || '').slice(0, 3000),
      })),
      signal,
    );
    return BLOCKED_RE.test(`${state?.title ?? ''} ${state?.text ?? ''}`);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return false;
  }
}

/** 只读打开详情页抓评论/回复；任何非 abort 错误只跳过该条，不失败整个 run。 */
async function collectListingReplies(page, listing, options) {
  const { sdk, signal, deadline, ctx, maxRepliesPerListing } = options;
  const replies = [];
  if (!listing.url) return replies;
  try {
    if (Date.now() >= deadline) return replies;
    await gotoPage(page, listing.url, sdk, signal, deadline);
    if (await detailPageBlocked(page, sdk, signal)) {
      ctx.log?.('warn', `jiji detail page looks blocked, skip replies: ${listing.url}`);
      return replies;
    }
    try {
      await sdk.abortable(sdk.sleep(REPLY_SETTLE_MS), signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
    }
    const rawReplies = await sdk.abortable(page.evaluate(extractRepliesFromPage), signal);
    const list = Array.isArray(rawReplies) ? rawReplies : [];
    let index = 0;
    for (const raw of list) {
      if (replies.length >= maxRepliesPerListing) break;
      index += 1;
      const reply = normalizeReply(raw, { listing, index });
      if (!reply) continue;
      replies.push(reply);
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    if (error?.name === 'SkillError' && (error.code === 'page_load_timeout' || error.code === 'need_human')) {
      // 采集预算耗尽：直接结束其余详情页；单页超时/被拦只跳过本条。
      if (Date.now() >= deadline) throw error;
    }
    ctx.log?.('warn', `jiji detail page failed, skip replies: ${listing.url} (${error?.message ?? error})`);
  }
  return replies;
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let launcher = null;
  let launchPromise = null;

  try {
    let normalized;
    try {
      normalized = normalizeParams(params);
    } catch (error) {
      throw asSkillError(sdk, error);
    }

    const {
      url: firstUrl,
      urls,
      maxItems,
      includeReplies,
      maxRepliesPerListing,
      headless,
      timeoutMs,
      accountRef,
      profileDir: requestedProfileDir,
      proxy: paramProxy,
    } = normalized;
    const proxy = paramProxy || (process.env.OPS_COLLECT_PROXY || '').trim() || null;

    // SSRF 防护：逐个校验公网地址（主机白名单已在 parseJijiUrl 做）。
    for (const url of urls) {
      try {
        await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
      } catch (error) {
        if (isAbortError(sdk, error)) throw error;
        throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
      }
    }

    const profileDir = requestedProfileDir ?? sdk.ensureProfileDir(accountRef);
    const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
      ? Math.min(timeoutMs, ctx.timeoutMs)
      : timeoutMs;
    const deadline = Date.now() + budget;

    ctx.log(
      'info',
      `jiji collect start urls=${urls.length} maxItems=${maxItems} includeReplies=${includeReplies} headless=${headless} profile=${profileDir}${proxy ? ` proxy=${proxy}` : ''}`,
    );
    progress(ctx, 5, '启动浏览器');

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
        if (signal?.aborted) late.close().catch(() => {});
      },
      () => {},
    );

    try {
      launcher = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = launcher.page
      ?? launcher.context?.pages?.()[0]
      ?? (await sdk.abortable(launcher.context.newPage(), signal));

    const listings = [];
    const seen = new Set();
    const visitedPages = new Set(urls);
    const listTotal = urls.length;

    for (let urlIndex = 0; urlIndex < urls.length && listings.length < maxItems; urlIndex += 1) {
      const url = urls[urlIndex];
      if (signal?.aborted) throw new sdk.AbortError();

      progress(ctx, 15, `打开页面 ${urlIndex + 1}/${listTotal}`);
      await gotoPage(page, url, sdk, signal, deadline);
      progress(ctx, 30, '页面已加载');

      let currentUrl = page.url ? page.url() : url;
      let firstRound = true;

      for (let round = 0; round < MAX_ROUNDS && listings.length < maxItems; round += 1) {
        if (signal?.aborted) throw new sdk.AbortError();

        const snapshot = await waitForChallengeClear(page, sdk, signal, deadline);
        if (snapshot.blocked) {
          throw new sdk.SkillError('need_human', 'Jiji 返回人机验证/访问受限页面（已等待自动校验），请人工处理后重试');
        }

        const beforeRound = listings.length;
        addListings(listings, seen, snapshot.items, maxItems);
        if (firstRound && listings.length === 0 && !snapshot.hasListingDom && !snapshot.emptyHint) {
          throw new sdk.SkillError(
            'selector_timeout',
            '页面上找不到车源卡片，可能是页面结构变化或被拦截（0 条结果会返回 count=0，不报此错）',
          );
        }
        firstRound = false;
        if (listings.length >= maxItems) break;

        // 懒加载：滚到底再抓一次。
        try {
          await sdk.abortable(
            page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)),
            signal,
          );
          await sdk.abortable(sdk.sleep(SCROLL_WAIT_MS), signal);
        } catch (error) {
          if (isAbortError(sdk, error)) throw error;
        }

        const afterScroll = await waitForChallengeClear(page, sdk, signal, deadline);
        if (afterScroll.blocked) {
          throw new sdk.SkillError('need_human', 'Jiji 返回人机验证/访问受限页面（已等待自动校验），请人工处理后重试');
        }
        const before = listings.length;
        addListings(listings, seen, afterScroll.items, maxItems);
        if (listings.length >= maxItems) break;

        progress(
          ctx,
          Math.min(90, 30 + Math.round((listings.length / maxItems) * 55)),
          `已采集 ${listings.length} 条`,
        );

        const nextHref = await findNextHref(page, sdk, signal);
        if (!nextHref || nextHref === currentUrl || visitedPages.has(nextHref)) {
          // 翻不动且滚动也没有新条目 -> 结束（0 条也走这里，由 count 表达）。
          if (listings.length === before) break;
          if (listings.length === beforeRound && round > 0) break;
          continue;
        }

        visitedPages.add(nextHref);
        currentUrl = nextHref;
        await gotoPage(page, nextHref, sdk, signal, deadline);
      }
    }

    const items = listings.map((listing) => toListingItem(listing));
    const replies = [];
    if (includeReplies && listings.length > 0) {
      for (let i = 0; i < listings.length; i += 1) {
        if (signal?.aborted) throw new sdk.AbortError();
        if (Date.now() >= deadline) break;
        progress(
          ctx,
          Math.min(95, 60 + Math.round(((i + 1) / listings.length) * 30)),
          `读取详情回复 ${i + 1}/${listings.length}`,
        );
        const found = await collectListingReplies(page, listings[i], {
          sdk,
          signal,
          deadline,
          ctx,
          maxRepliesPerListing,
        });
        replies.push(...found);
      }
    }

    progress(ctx, 100, '完成');
    ctx.log(
      'info',
      `jiji collect done count=${listings.length} items=${items.length} replies=${replies.length}`,
    );
    return buildCollectResult(firstUrl, listings, { urls, items, replies });
  } catch (error) {
    throw asSkillError(sdk, error);
  } finally {
    if (launcher) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果；sidecar 进程退出时还会兜底清理。
      }
    }
  }
}
