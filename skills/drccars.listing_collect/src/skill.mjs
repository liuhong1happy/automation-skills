// skill: drccars.listing_collect@0.1.0
//
// 只读采集 DRCCARS（drccars.com，刚果金，法语 Next.js 分类站）在售车辆列表：
//   - 持久 profile 默认 drccars-main（ctx.sdk.ensureProfileDir），headless 默认 true；
//   - 优先从页面 RSC 流里的 "initialCars":[...] 读取结构化合集（字段齐全），
//     其次监听页面自身请求到的 /api 或 Supabase rest/v1/cars JSON，
//     最后用 article.listing-card DOM 卡片兜底；
//   - includeDetails=true 时逐条打开 /cars/<id> 补全 Description / Localisation /
//     État / Vendeur / Publié 等字段；
//   - 命中 recherche / achat / wanted 等求购字样归 relationType=buy，默认 sell；
//   - 输出统一市场信号 items[]（site="drccars", language="fr", countryCode="CD"）。
//
// 错误码：url_not_allowed / invalid_params / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human / rate_limited。
// 只读：不登录、不发帖、不提交任何表单。

import {
  ParamError,
  buildDrccarsResult,
  extractDetailFromPage,
  extractFromPage,
  fromDomCard,
  mergeDetailIntoCard,
  matchRateLimit,
  normalizeJsonCar,
  normalizeParams,
  toDrccarsItem,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'drccars.listing_collect';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const CHALLENGE_GRACE_MS = 15000;
const PAGE_SETTLE_MS = 600;

const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|attention required|pardon our interruption|ddos-guard/i;
const CHALLENGE_MARKER_SELECTOR =
  '#challenge-form, #challenge-running, #challenge-stage, .cf-browser-verification, #cf-please-wait';

function toSkillError(sdk, error) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  if (isAbort(sdk, error)) return error;
  if (isSkillError(sdk, error)) return error;
  return new sdk.SkillError('page_load_timeout', error?.message ?? String(error));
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
    if (status === 403) return; // 可能是 Cloudflare 挑战，交给 settleChallenge 判定。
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

async function settle(page, sdk, signal, ms = PAGE_SETTLE_MS) {
  try {
    await sdk.abortable(sdk.sleep(ms), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
  }
}

function selectRawCars(snapshot, capturedJson) {
  const embedded = Array.isArray(snapshot?.embeddedCars) ? snapshot.embeddedCars : [];
  if (embedded.length > 0) {
    return { raw: embedded.map(normalizeJsonCar), source: 'embedded' };
  }
  if (Array.isArray(capturedJson) && capturedJson.length > 0) {
    return { raw: capturedJson.map(normalizeJsonCar), source: 'json' };
  }
  const dom = Array.isArray(snapshot?.domCards) ? snapshot.domCards : [];
  return { raw: dom.map(fromDomCard), source: 'dom' };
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

  const { url, maxItems, includeDetails, headless, timeoutMs, accountRef } = normalized;

  try {
    await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
  }

  let profileDir;
  try {
    profileDir = normalized.profileDir ?? sdk.ensureProfileDir(accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${error?.message ?? error}`,
    );
  }

  const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
    ? Math.min(timeoutMs, ctx.timeoutMs)
    : timeoutMs;
  const deadline = Date.now() + budget;

  let launcher = null;
  let launchPromise = null;

  try {
    log(ctx, 'info', `drccars collect start url=${url} maxItems=${maxItems} includeDetails=${includeDetails} headless=${headless} profile=${profileDir}`);
    progress(ctx, 5, 'launching browser');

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

    // 顺手监听页面自身请求到的 JSON（/api 或 Supabase rest/v1/cars），不主动构造请求。
    const capturedJson = [];
    if (typeof page.on === 'function') {
      try {
        page.on('response', (response) => {
          try {
            const respUrl = typeof response.url === 'function' ? response.url() : response.url;
            if (!respUrl) return;
            if (!/drccars\.com\/api\//i.test(respUrl) && !/supabase\.co\/rest\/v1\/cars/i.test(respUrl)) return;
            const headers = typeof response.headers === 'function' ? response.headers() : {};
            if (!/json/i.test(headers?.['content-type'] ?? '')) return;
            Promise.resolve(response.json()).then((data) => {
              if (Array.isArray(data)) capturedJson.push(...data);
              else if (Array.isArray(data?.cars)) capturedJson.push(...data.cars);
              else if (Array.isArray(data?.data)) capturedJson.push(...data.data);
            }).catch(() => {});
          } catch {
            // 忽略响应捕获异常。
          }
        });
      } catch {
        // page.on 不可用时忽略。
      }
    }

    progress(ctx, 20, 'opening listing page');
    await navigate(page, url, { deadline, signal, sdk });
    await settleChallenge(page, { deadline, signal, sdk, ctx });
    await settle(page, sdk, signal);

    let titleText = '';
    try {
      titleText = await sdk.abortable(page.title(), signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
    }
    const notice = matchRateLimit(titleText);
    if (notice) throw new sdk.SkillError('rate_limited', `page shows rate-limit/maintenance notice: ${notice}`);

    let snapshot;
    try {
      snapshot = await sdk.abortable(page.evaluate(extractFromPage), signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('page_load_timeout', `failed to extract listings: ${error?.message ?? error}`);
    }
    if (snapshot?.blocked) {
      throw new sdk.SkillError('need_human', 'DRCCARS 返回人机验证/访问受限页面，请人工处理后重试');
    }
    if (snapshot?.rateLimited) {
      throw new sdk.SkillError('rate_limited', `DRCCARS shows rate-limit/maintenance notice: ${snapshot.rateLimited}`);
    }

    const { raw, source } = selectRawCars(snapshot, capturedJson);
    // 过滤已售与租赁广告。
    const filtered = raw.filter((car) => car && !car.isSold && !/^rental$/i.test(car.listingType ?? ''));

    if (filtered.length === 0) {
      if (snapshot?.emptyHint || snapshot?.hasListingDom) {
        log(ctx, 'info', 'drccars page loaded with zero listings');
        progress(ctx, 100, 'done');
        return buildDrccarsResult(url, [], { source: source === 'dom' ? 'dom' : 'none' });
      }
      throw new sdk.SkillError(
        'selector_timeout',
        'no recognizable vehicle listings on DRCCARS page; layout may have changed',
      );
    }

    const cards = [];
    const seen = new Set();
    for (const car of filtered) {
      if (cards.length >= maxItems) break;
      if (!car.url && !car.id && !car.title) continue;
      const key = car.url || car.id || `${car.title}|${car.priceRaw}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cards.push(car);
    }

    let items = cards.map(toDrccarsItem);

    if (includeDetails && items.length > 0) {
      for (let index = 0; index < cards.length; index += 1) {
        if (signal?.aborted) throw new sdk.AbortError();
        if (Date.now() >= deadline) break;
        const detailUrl = items[index]?.url;
        if (!detailUrl) continue;
        progress(ctx, Math.min(95, 40 + Math.round(((index + 1) / cards.length) * 50)), `reading detail ${index + 1}/${cards.length}`);
        try {
          await navigate(page, detailUrl, { deadline, signal, sdk });
          await settleChallenge(page, { deadline, signal, sdk, ctx });
          await settle(page, sdk, signal, 400);
          const detail = await sdk.abortable(page.evaluate(extractDetailFromPage), signal);
          const merged = mergeDetailIntoCard(cards[index], detail);
          cards[index] = merged;
          items[index] = toDrccarsItem(merged);
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          if (isSkillError(sdk, error) && error.code === 'need_human') throw error;
          log(ctx, 'warn', `drccars detail failed for ${detailUrl}: ${error?.message ?? error}`);
        }
      }
    }

    const result = buildDrccarsResult(url, items, { source });
    log(ctx, 'info', `drccars collect done items=${result.count} source=${source}`);
    progress(ctx, 100, 'done');
    return result;
  } catch (error) {
    throw toSkillError(sdk, error);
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
