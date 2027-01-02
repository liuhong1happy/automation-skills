// skill: cari.listing_collect@0.1.0
//
// 只读采集 Cari（cari.africa）13 个左舵国家汽车站的在售车辆列表：
//   ao / bf / cd / ci / cm / dz / et / gh / ml / rw / sd / sn / tn
//   - 单次 Chrome 会话复用 cari-main profile（无登录），顺序访问各国家站；
//   - 默认打开各站汽车列表页（/cars、/voitures、/carros），可选 maxPagesPerSite 翻页；
//   - 抽取 article.car-card：标题/链接/价格/城市/发布时间/来源站/年款/里程/变速箱/燃料；
//   - 输出统一市场信号 items[]（site="cari-<site>"），perSite[] 附每站结果数与页面总数；
//   - 单站失败不拖垮其它站（记入 perSite[].status='error'）；全部站点失败时抛出首个错误码。
//
// 错误码：url_not_allowed / invalid_params / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单。

import {
  ParamError,
  SITES,
  buildCariResult,
  extractCardsFromPage,
  normalizeParams,
  toCariItem,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'cari.listing_collect';
export const version = '0.1.3';

const NAV_TIMEOUT_MAX = 45000;
const LIST_WAIT_TIMEOUT_MS = 15000;
const CHALLENGE_GRACE_MS = 15000;
const PAGE_SETTLE_MS = 350;

const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|attention required|pardon our interruption|ddos-guard/i;
const CHALLENGE_MARKER_SELECTOR =
  '#challenge-form, #challenge-running, #challenge-stage, .cf-browser-verification, #cf-please-wait';
const RATE_LIMIT_RE = /too many requests|rate limit|trop de demandes|demasiados pedidos|muitos pedidos/i;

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
    throw new sdk.SkillError('page_load_timeout', `navigation failed (${url}): ${error?.message ?? error}`);
  }
  if (response && typeof response.status === 'function') {
    const status = response.status();
    if (status === 429) {
      throw new sdk.SkillError('rate_limited', `page returned HTTP 429: ${url}`);
    }
    if (status === 403) return;
    if (status >= 400) {
      throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${status}: ${url}`);
    }
  }
}

async function looksLikeChallenge(page, sdk, signal) {
  try {
    const state = await sdk.abortable(
      page.evaluate((selector) => ({
        title: document.title || '',
        marker: Boolean(document.querySelector(selector)),
        text: (document.body?.innerText || '').slice(0, 500),
      }), CHALLENGE_MARKER_SELECTOR),
      signal,
    );
    if (state.marker) return true;
    if (CHALLENGE_RE.test(state.title)) return true;
    return CHALLENGE_RE.test(state.text);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    return false;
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

async function settle(page, sdk, signal) {
  try {
    await sdk.abortable(sdk.sleep(PAGE_SETTLE_MS), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
  }
  try {
    const text = await sdk.abortable(
      page.evaluate(() => ({
        title: document.title || '',
        text: (document.body?.innerText || '').slice(0, 2000),
      })),
      signal,
    );
    if (RATE_LIMIT_RE.test(`${text?.title ?? ''} ${text?.text ?? ''}`)) {
      throw new sdk.SkillError('rate_limited', 'site shows rate-limit notice');
    }
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    if (isSkillError(sdk, error)) throw error;
  }
}

function withPageParam(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  url.searchParams.set('page', String(pageNumber));
  return url.href;
}

async function collectSite(page, target, options) {
  const { sdk, signal, ctx, deadline, maxItemsPerSite, maxPagesPerSite } = options;
  const config = SITES[target.key];
  const result = {
    site: config.siteId,
    siteKey: config.key,
    domain: config.domain,
    countryCode: config.countryCode,
    language: config.lang,
    currency: config.currency,
    url: target.urls[0] ?? config.defaultUrl,
    count: 0,
    totalCount: null,
    status: 'ok',
  };
  const cards = [];
  const seen = new Set();
  const evalConfig = { allowedHosts: [...config.hostnames] };
  let totalCount = null;

  for (const baseUrl of target.urls) {
    if (cards.length >= maxItemsPerSite) break;
    for (let pageNumber = 1; pageNumber <= maxPagesPerSite; pageNumber += 1) {
      if (cards.length >= maxItemsPerSite) break;
      if (signal?.aborted) throw new sdk.AbortError();
      if (Date.now() >= deadline) throw new sdk.SkillError('page_load_timeout', 'run timed out');
      const url = pageNumber === 1 ? baseUrl : withPageParam(baseUrl, pageNumber);

      await navigate(page, url, { deadline, signal, sdk });
      await settleChallenge(page, { deadline, signal, sdk, ctx });
      try {
        await sdk.abortable(
          page.waitForSelector('article.car-card, .listing-grid, .car-page, main, body', {
            state: 'attached',
            timeout: Math.min(remainingMs(deadline, sdk), LIST_WAIT_TIMEOUT_MS),
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(sdk, error)) throw error;
        throw new sdk.SkillError('selector_timeout', `listing page did not render: ${error?.message ?? error}`);
      }
      await settle(page, sdk, signal);

      const snapshot = await sdk.abortable(page.evaluate(extractCardsFromPage, evalConfig), signal);
      if (snapshot?.blocked) {
        throw new sdk.SkillError('need_human', `${config.domain} 返回人机验证/访问受限页面，请人工处理后重试`);
      }
      if (Number.isFinite(Number(snapshot?.totalCount))) totalCount = Number(snapshot.totalCount);

      const rawCards = Array.isArray(snapshot?.cards) ? snapshot.cards : [];
      if (pageNumber === 1 && rawCards.length === 0 && !snapshot?.emptyHint && !snapshot?.hasListingDom) {
        throw new sdk.SkillError(
          'selector_timeout',
          `no car cards found on ${config.domain} (0 results return count=0; layout may have changed)`,
        );
      }

      let added = 0;
      for (const rawCard of rawCards) {
        if (cards.length >= maxItemsPerSite) break;
        const key = rawCard.url || `${rawCard.title}|${rawCard.priceText}`;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        cards.push(rawCard);
        added += 1;
      }
      if (rawCards.length === 0) break;
      if (added === 0) break;
      if (totalCount !== null && cards.length >= totalCount) break;
    }
  }

  const items = [];
  for (const card of cards) {
    const item = toCariItem(card, config);
    if (!item.url && !item.title) continue;
    items.push(item);
  }
  result.count = items.length;
  result.totalCount = totalCount;
  result.url = target.urls[0] ?? config.defaultUrl;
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

  const {
    targets,
    maxItemsPerSite,
    maxPagesPerSite,
    headless,
    timeoutMs,
  } = normalized;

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

  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
    ? Math.min(timeoutMs, ctx.timeoutMs)
    : timeoutMs;
  const deadline = Date.now() + budget;

  log(ctx, 'info', `cari collect start sites=${targets.map((t) => t.key).join(',')} maxItemsPerSite=${maxItemsPerSite} maxPagesPerSite=${maxPagesPerSite} headless=${headless}`);

  let profileDir;
  try {
    profileDir = sdk.ensureProfileDir('cari-main');
  } catch (error) {
    throw new sdk.SkillError('browser_launch_failed', `failed to prepare profile dir: ${error?.message ?? error}`);
  }
  await sdk.abortable(sdk.assertPublicHttpUrl('https://cars.gh.cari.africa/cars'), signal).catch(() => {});

  let launcher = null;
  let launchPromise = null;
  try {
    launchPromise = sdk.launchChrome({ profileDir, headless });
    launchPromise.then(
      (late) => {
        if (signal?.aborted) {
          try { late?.close?.(); } catch { /* 补关失败不影响结果 */ }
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
    if (!page) throw new sdk.SkillError('browser_launch_failed', 'launchChrome returned no page');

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
        const { result, items } = await collectSite(page, target, {
          sdk,
          signal,
          ctx,
          deadline,
          maxItemsPerSite,
          maxPagesPerSite,
        });
        allItems.push(...items);
        perSite.push(result);
      } catch (error) {
        if (isAbort(sdk, error)) throw error;
        const skillError = isSkillError(sdk, error)
          ? error
          : new sdk.SkillError('page_load_timeout', error?.message ?? String(error));
        errors.push(skillError);
        log(ctx, 'warn', `cari ${config.key} failed: ${skillError.code} ${skillError.message}`);
        perSite.push({
          site: config.siteId,
          siteKey: config.key,
          domain: config.domain,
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

    if (errors.length === targets.length && errors.length > 0) {
      throw errors[0];
    }

    const output = buildCariResult({ items: allItems, perSite });
    log(ctx, 'info', `cari collect done items=${output.count} perSite=${perSite.map((entry) => `${entry.siteKey}:${entry.count}${entry.status === 'ok' ? '' : `(${entry.status})`}`).join(',')}`);
    progress(ctx, 100, 'done');
    return output;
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
