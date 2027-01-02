// skill: africar.listing_collect@0.2.0
//
// 只读采集 AfriCar Group 左舵国家站（cargambia / carliberia / angolacar / carisowo / carmunu /
// carsugu / carsuq / cargebeya / gaadhi / carasigbe / carguinee / carkugura / fiarakodia /
// mobili / carisoko / voituresci）
// 的车辆分类广告列表（可选出详情页补全描述/车况/卖家）：
//   - 每个国家站用各自持久 Chrome profile（默认 africar-<site>，headless 默认 true）；
//   - 默认打开各站 /<lang> 首页（含 .sm-ad-card 广告卡片），必要时回退 /<lang>/vehicle_listings；
//   - 每站最多 maxItemsPerSite（1..50）条，按各站语言/本币归一；
//   - 输出统一市场信号 items[]（site="africar-<site>"，countryCode/language/currency 按站点）；
//   - wanted / recherche / achat / procura / buying 等求购字样归 relationType=buy，默认 sell。
//   - 单站失败不拖垮其它站（记入 perSite[].status='error'）；全部站点失败时抛出首个错误码。
//
// 错误码：url_not_allowed / invalid_params / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单。

import {
  ParamError,
  SITES,
  buildAfricarResult,
  extractCardsFromPage,
  extractDetailFromPage,
  mergeDetailIntoCard,
  normalizeParams,
  toAfricarItem,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'africar.listing_collect';
export const version = '0.2.3';

const NAV_TIMEOUT_MAX = 45000;
const LIST_WAIT_TIMEOUT_MS = 15000;
const CHALLENGE_GRACE_MS = 15000;
const PAGE_SETTLE_MS = 400;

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
    if (status === 403) {
      // Cloudflare 挑战页常返回 403，交给 settleChallenge 判定 need_human。
      return;
    }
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

async function collectSite(target, options) {
  const { sdk, signal, ctx, deadline, maxItemsPerSite, includeDetails, maxDetailsPerSite } = options;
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
    status: 'ok',
  };
  const items = [];
  const cards = [];
  const seenUrls = new Set();

  let profileDir;
  try {
    profileDir = sdk.ensureProfileDir(target.accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${target.accountRef}: ${error?.message ?? error}`,
    );
  }
  log(ctx, 'info', `africar ${config.key}: launching chrome (profile=${profileDir})`);
  let launcher = null;
  let launchPromise = null;
  try {
    launchPromise = sdk.launchChrome({ profileDir, headless: options.headless });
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

    const evalConfig = { allowedHosts: [...config.hostnames] };
    let firstUrlLoaded = false;

    for (const url of target.urls) {
      if (cards.length >= maxItemsPerSite) break;
      if (signal?.aborted) throw new sdk.AbortError();
      let loadedUrl = url;
      await navigate(page, loadedUrl, { deadline, signal, sdk });
      await settleChallenge(page, { deadline, signal, sdk, ctx });
      try {
        await sdk.abortable(
          page.waitForSelector('.sm-ad-card, .ad-description-car, .ad-model, body', {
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

      let snapshot = await sdk.abortable(page.evaluate(extractCardsFromPage, evalConfig), signal);
      if (snapshot?.blocked) {
        throw new sdk.SkillError('need_human', `${config.domain} 返回人机验证/访问受限页面，请人工处理后重试`);
      }

      // 首页没有卡片也没明确无结果时，尝试站点的 /<lang>/vehicle_listings 列表页。
      if (
        loadedUrl === config.defaultUrl
        && (!snapshot?.cards || snapshot.cards.length === 0)
        && !snapshot?.emptyHint
        && !snapshot?.hasListingDom
      ) {
        const fallback = config.fallbackListingUrl;
        await navigate(page, fallback, { deadline, signal, sdk });
        await settleChallenge(page, { deadline, signal, sdk, ctx });
        await settle(page, sdk, signal);
        snapshot = await sdk.abortable(page.evaluate(extractCardsFromPage, evalConfig), signal);
        if (snapshot?.blocked) {
          throw new sdk.SkillError('need_human', `${config.domain} 返回人机验证/访问受限页面，请人工处理后重试`);
        }
        loadedUrl = fallback;
      }
      firstUrlLoaded = true;
      const rawCards = Array.isArray(snapshot?.cards) ? snapshot.cards : [];
      if (rawCards.length === 0 && !snapshot?.emptyHint && !snapshot?.hasListingDom) {
        throw new sdk.SkillError(
          'selector_timeout',
          `no ad cards found on ${config.domain} (0 results return count=0; layout may have changed)`,
        );
      }
      for (const rawCard of rawCards) {
        if (cards.length >= maxItemsPerSite) break;
        const key = rawCard.url || `${rawCard.title}|${rawCard.priceText}`;
        if (!key || seenUrls.has(key)) continue;
        seenUrls.add(key);
        cards.push(rawCard);
      }
      if (cards.length === 0 && rawCards.length === 0 && snapshot?.emptyHint) {
        log(ctx, 'info', `africar ${config.key}: listing page explicitly empty`);
      }
    }

    if (!firstUrlLoaded && cards.length === 0) {
      // 没有入口 URL 的极端情况，按 0 条处理。
    }

    // 详情页补全（可选）：只对前 maxDetailsPerSite 条。
    if (includeDetails && maxDetailsPerSite > 0 && cards.length > 0) {
      const detailCap = Math.min(cards.length, maxDetailsPerSite);
      for (let i = 0; i < detailCap; i += 1) {
        if (signal?.aborted) throw new sdk.AbortError();
        if (Date.now() >= deadline) break;
        const card = cards[i];
        if (!card.url) continue;
        try {
          await navigate(page, card.url, { deadline, signal, sdk });
          await settleChallenge(page, { deadline, signal, sdk, ctx });
          await settle(page, sdk, signal);
          const detail = await sdk.abortable(page.evaluate(extractDetailFromPage), signal);
          cards[i] = mergeDetailIntoCard(card, detail);
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          if (isSkillError(sdk, error) && error.code === 'need_human') throw error;
          log(ctx, 'warn', `africar ${config.key}: detail failed for ${card.url}: ${error?.message ?? error}`);
        }
      }
    }

    for (const card of cards) {
      const item = toAfricarItem(card, config);
      if (!item.url && !item.title) continue;
      items.push(item);
    }
    result.count = items.length;
    result.url = target.urls[0] ?? config.defaultUrl;
    return { result, items };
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
    includeDetails,
    maxDetailsPerSite,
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

  log(ctx, 'info', `africar collect start sites=${targets.map((t) => t.key).join(',')} maxItemsPerSite=${maxItemsPerSite} includeDetails=${includeDetails} headless=${headless}`);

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
      const { result, items } = await collectSite(target, {
        sdk,
        signal,
        ctx,
        deadline,
        maxItemsPerSite,
        includeDetails,
        maxDetailsPerSite,
        headless,
      });
      allItems.push(...items);
      perSite.push(result);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      const skillError = isSkillError(sdk, error)
        ? error
        : new sdk.SkillError('page_load_timeout', error?.message ?? String(error));
      errors.push(skillError);
      log(ctx, 'warn', `africar ${config.key} failed: ${skillError.code} ${skillError.message}`);
      perSite.push({
        site: config.siteId,
        siteKey: config.key,
        domain: config.domain,
        countryCode: config.countryCode,
        language: config.lang,
        currency: config.currency,
        url: target.urls[0] ?? config.defaultUrl,
        count: 0,
        status: 'error',
        error: { code: skillError.code, message: skillError.message },
      });
    }
  }

  if (errors.length === targets.length && errors.length > 0) {
    throw errors[0];
  }

  const output = buildAfricarResult({ items: allItems, perSite });
  log(ctx, 'info', `africar collect done items=${output.count} perSite=${perSite.map((entry) => `${entry.siteKey}:${entry.count}${entry.status === 'ok' ? '' : `(${entry.status})`}`).join(',')}`);
  progress(ctx, 100, 'done');
  return output;
}
