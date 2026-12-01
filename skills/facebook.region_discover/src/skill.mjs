// skill: facebook.region_discover@0.2.0
//
// 当 following / friends 覆盖不足时，按国家/城市/语言关键词在 Facebook 搜索
// 公共主页、个人主页与群组，输出候选清单，供 facebook.market_scan 或人工筛选。
//
// 只读：不关注、不加好友、不点赞、不评论、不发私信、不点提交类按钮。
// 单线程：一个浏览器、一个页面，所有搜索串行执行；搜索页之间随机间隔 3–8 秒，
// 每页滚动 2–4 次。命中登录墙 / checkpoint / 风控限流立即 need_human 并停止。
//
// 选择器只依赖相对稳定的结构（div[role="main"]、a[href]、div[role="article"]、
// img alt），Facebook 改版后抽不到的字段为 null，不臆造。
// 日志不打印昵称与完整主页 URL，只用 sha256 短哈希引用。

import { createHash } from 'node:crypto';

import {
  InputError,
  MAX_SEARCHES,
  buildQueries,
  buildResult,
  candidateKey,
  computeDeadline,
  normalizeCandidate,
  normalizeParams,
} from './params.mjs';

export const id = 'facebook.region_discover';
export const version = '0.2.0';

const NAV_TIMEOUT_MAX = 45000;
const WAIT_RESULTS_MS = 12000;
const SCROLL_MIN_ROUNDS = 2;
const SCROLL_MAX_ROUNDS = 4;
const MAX_RAW_RESULTS_PER_PAGE = 300;

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

/** Stable, non-reversible reference for logs: never print names/profile URLs. */
function refHash(value) {
  try {
    return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 10);
  } catch {
    return 'unknown';
  }
}

/** Strip URLs from anything that could reach progress/logs or a SkillError. */
function scrubMessage(value) {
  const text = typeof value === 'string' ? value : String(value?.message ?? value ?? '');
    return text.replace(/https?:\/\/[^\s"'<>]+/gi, '[url]').slice(0, 400);
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function progress(ctx, percent, note) {
  try {
    ctx.progress(percent, note);
  } catch {
    // 进度上报失败不影响主流程。
  }
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

function randomBetween(min, max) {
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  return low + Math.floor(Math.random() * (high - low + 1));
}

async function navigate(page, url, ctx, deadline, label) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to open ${label}: ${scrubMessage(error)}`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* 页面内执行的抽取函数（必须自包含）                                   */
/* ------------------------------------------------------------------ */

/**
 * 搜索结果卡片抽取。返回 href / text / cardText，身份 URL 的最终判断在 Node 侧。
 * 不按 class 名选择，避免 Facebook 混淆类名改版；只看 role="main" 下的锚点，
 * 跳过导航、页脚、搜索过滤器和帖子/照片等非身份链接。
 */
function extractSearchResults({ kindHint }) {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, ' ')
    .trim();

  const uiLabels = /^(like|follow|following|unfollow|message|add friend|friends|join|joined|see all|see more|view more|more|点赞|关注|已关注|发消息|加好友|好友|加入|已加入|查看更多|更多)$/i;
  const uiSuffix = /\s*(?:·?\s*(?:follow|following|unfollow|like|message|add friend|join|joined|关注|已关注|点赞|发消息|加好友|加入|已加入))$/i;

  const reserved = new Set([
    'groups', 'pages', 'photo', 'photo.php', 'reel', 'reels', 'watch', 'story',
    'story.php', 'permalink.php', 'video', 'videos', 'marketplace', 'hashtag', 'events',
    'share', 'login', 'checkpoint', 'recover', 'two_step_verification', 'help',
    'policies', 'privacy', 'settings', 'notifications', 'messages', 'bookmarks',
    'gaming', 'fundraisers', 'live', 'memories', 'saved', 'friends', 'followers',
    'following', 'photos', 'albums', 'about', 'reviews', 'services', 'shop', 'ads',
    'business', 'developer', 'l.php', 'dialogs', 'plugins', 'search', 'find-friends',
    'notes', 'places', 'weather', 'offers', 'jobs', 'public', 'watchparty', 'music',
    'podcast', 'professional_dashboard', 'meta', 'terms', 'cookie', 'legal', 'payments',
    'feed', 'email', 'pokes', 'lists', 'n', 'media', 'community', 'home', 'comet',
    'stories',
  ]);

  const resolveHref = (href) => {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, window.location.href);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(url.protocol)) return null;
    if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
    if (url.username || url.password) return null;
    return url;
  };

  const identityOf = (href) => {
    const url = resolveHref(href);
    if (!url) return null;
    const path = url.pathname;

    if (path === '/profile.php') {
      const id = url.searchParams.get('id');
      return /^\d{3,}$/.test(id || '') ? { kind: 'profile' } : null;
    }
    if (/^\/people\/[^/]+\/\d{3,}\/?$/.test(path)) return { kind: 'profile' };
    if (/^\/groups\/[^/]+\/?$/.test(path)) {
      if (kindHint === 'pages' || kindHint === 'people') return null;
      return { kind: 'group' };
    }

    const segments = path.split('/').filter(Boolean);
    if (segments.length !== 1) return null;
    const slug = segments[0];
    if (!/^[A-Za-z0-9._-]{2,120}$/.test(slug)) return null;
    if (reserved.has(slug.toLowerCase())) return null;
    if (/\.(?:php|html?)$/i.test(slug)) return null;
    if (kindHint === 'groups' || kindHint === 'group') return null;
    return { kind: 'slug' };
  };

  const nameOf = (anchor) => {
    const candidates = [
      clean(anchor.innerText || anchor.textContent),
      clean(anchor.getAttribute('aria-label')),
      clean(anchor.querySelector('img')?.getAttribute('alt')),
    ];
    for (const raw of candidates) {
      let value = clean(raw).replace(uiSuffix, '').trim();
      if (!value || value.length < 2 || value.length > 120 || uiLabels.test(value)) continue;
      // 长文本多半是整张卡片，截到第一行再判断。
      if (value.includes('\n')) value = clean(value.split('\n')[0]);
      if (value.length >= 2 && value.length <= 120 && !uiLabels.test(value)) return value;
    }
    return null;
  };

  const cardTextOf = (anchor, name) => {
    let node = anchor.parentElement;
    for (let depth = 0; depth < 5 && node; depth += 1) {
      const text = clean(node.innerText || node.textContent);
      if (text.length >= Math.max(10, (name?.length ?? 0) + 6) && text.length <= 1200) {
        return text.slice(0, 300);
      }
      node = node.parentElement;
    }
    return null;
  };

  const scope = document.querySelector('div[role="main"]') || document.body;
  const out = [];
  const seen = new Set();

  for (const anchor of scope.querySelectorAll('a[href]')) {
    if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [role="dialog"]')) {
      continue;
    }
    if (out.length >= 300) break;
    const href = anchor.getAttribute('href');
    if (!href || seen.has(href) || !identityOf(href)) continue;
    seen.add(href);

    const name = nameOf(anchor);
    const cardText = cardTextOf(anchor, name);
    out.push({ href, name, text: cardText });
  }

  return { results: out };
}

/* ------------------------------------------------------------------ */
/* 会话状态 / 登录墙                                                    */
/* ------------------------------------------------------------------ */

async function readSessionState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => {
      const body = (document.body?.innerText || '').toLowerCase();
      return {
        hasMain: Boolean(document.querySelector('div[role="main"], main')),
        checkpoint: Boolean(document.querySelector(
          'form[action*="checkpoint"], input[name="approvals_code"], #checkpoint, [data-testid="checkpoint"]',
        )),
        loginForm: Boolean(document.querySelector(
          'input[name="email"][type="text"], input[name="pass"]',
        )),
        loginText: /log in to facebook|you must log in|登录 facebook|登录以继续|iniciar sesión|войти в facebook|connectez-vous à facebook/.test(body),
        blocked: /temporarily blocked|we limit how often|unusual activity|account has been (?:locked|disabled|suspended)|temporarily restricted|操作过于频繁|账号已被限制|账号已被锁定|确认你是真人|安全检查/.test(body),
        unavailable: /this content isn't available|content not available|该内容暂时无法显示|内容暂时无法显示|you don't have permission|you must be a member|join this group to see|无权查看|需要加入该群组/.test(body),
        emptyResults: /no results found|we didn't find anything|no search results|没有找到|无搜索结果|aucun résultat|no se encontraron resultados/.test(body),
      };
    }),
    ctx.signal,
  );
}

/** 登录墙/检查点/限流检测；命中一律 need_human，绝不自动登录或绕过。 */
async function assertSession(page, ctx, accountRef, headless, label) {
  let pathname = '';
  try {
    pathname = new URL(page.url()).pathname;
  } catch {
    pathname = '';
  }

  if (/^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(pathname)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in while opening ${label}; `
        + 'sign in once in the persistent profile and rerun',
    );
  }

  const state = await readSessionState(page, ctx);
  if (state.checkpoint || (state.loginForm && !state.hasMain) || (state.loginText && !state.hasMain)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook requires login or human verification for account ${accountRef} while opening ${label}; `
        + `complete it in the persistent profile${headless ? ' (headless=false is recommended)' : ''}`,
    );
  }
  if (state.blocked) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook returned a risk-control/rate-limit notice for account ${accountRef} while opening ${label}; `
        + 'stop the run, wait at least 24 hours, and complete any challenge manually in the persistent profile',
    );
  }
  return state;
}

/* ------------------------------------------------------------------ */
/* 搜索页采集                                                           */
/* ------------------------------------------------------------------ */

function searchLabel(query) {
  const country = query.countryCode ? ` country=${query.countryCode}` : '';
  const type = query.target === 'group' ? `group ${query.groupId}` : query.target;
  return `${type} ref #${refHash(query.url)}${country}`;
}

function mergeRawResults(target, incoming) {
  const seen = new Set(target.map((item) => item.href));
  let added = 0;
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (!raw || typeof raw.href !== 'string' || seen.has(raw.href)) continue;
    seen.add(raw.href);
    target.push(raw);
    added += 1;
    if (target.length >= MAX_RAW_RESULTS_PER_PAGE) break;
  }
  return added;
}

async function collectSearchPage(page, ctx, query, options, deadline) {
  const label = searchLabel(query);
  await navigate(page, query.url, ctx, deadline, label);
  const state = await assertSession(page, ctx, options.accountRef, options.headless, label);

  if (state.unavailable) {
    return { results: [], unavailable: true, empty: false };
  }

  try {
    await ctx.sdk.abortable(
      page.waitForSelector('div[role="main"] a[href], main a[href]', {
        state: 'attached',
        timeout: timeoutFor(deadline, WAIT_RESULTS_MS),
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `no result links appeared on ${label}; continuing to scroll`);
  }

  const results = [];
  const first = await ctx.sdk.abortable(
    page.evaluate(extractSearchResults, { kindHint: query.target }),
    ctx.signal,
  );
  mergeRawResults(results, first?.results);

  // 每页滚动 2–4 次；每次滚动后都重新抽取，支持懒加载。
  const scrolls = randomBetween(SCROLL_MIN_ROUNDS, SCROLL_MAX_ROUNDS);
  for (let round = 0; round < scrolls; round += 1) {
    if (Date.now() >= deadline) break;
    await ctx.sdk.abortable(
      page.evaluate(() => {
        window.scrollBy(0, Math.max(window.innerHeight * 1.5, 1200));
      }),
      ctx.signal,
    );
    await sleepAbortable(ctx, options.pagePauseMs);
    const extracted = await ctx.sdk.abortable(
      page.evaluate(extractSearchResults, { kindHint: query.target }),
      ctx.signal,
    );
    mergeRawResults(results, extracted?.results);
    if (results.length >= MAX_RAW_RESULTS_PER_PAGE) break;
  }

  return {
    results,
    unavailable: false,
    empty: results.length === 0 && Boolean(state.emptyResults),
    layoutUnknown: results.length === 0 && !state.emptyResults,
  };
}

function candidateFromRaw(raw, query, options) {
  return normalizeCandidate(raw, {
    target: query.target,
    countryCode: query.countryCode,
    city: query.city,
    source: query.target === 'group' ? 'group' : 'query',
    evidenceUrl: query.url,
    keywords: options.keywords,
  });
}

/* ------------------------------------------------------------------ */
/* 入口                                                                 */
/* ------------------------------------------------------------------ */

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, timeoutMs: number,
 *   log: Function, progress: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const startedAt = Date.now();
  const deadline = computeDeadline(startedAt, options.timeoutMs, ctx.timeoutMs);
  const queries = buildQueries({
    countries: options.countries,
    cities: options.cities,
    keywords: options.keywords,
    groups: options.groups,
    maxGroups: options.maxGroups,
    targets: options.targets,
  });

  if (queries.length === 0) {
    throw new sdk.SkillError('invalid_params', 'no search queries could be planned from the given params');
  }
  if (queries.length >= MAX_SEARCHES) {
    log(ctx, 'warn', `search plan capped at ${MAX_SEARCHES} pages; later query variants were dropped`);
  }

  const candidates = [];
  const candidateKeys = new Set();
  const skipped = [];
  let searched = 0;
  let groupsScanned = 0;
  let handle = null;

  const addCandidate = (candidate) => {
    const key = candidateKey(candidate);
    if (!key || candidateKeys.has(key)) return false;
    candidateKeys.add(key);
    candidates.push(candidate);
    return true;
  };

  let groupProfileDir = null;
  try {
    groupProfileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${options.accountRef}: ${scrubMessage(error)}`,
    );
  }

  try {
    progress(ctx, 3, 'launching browser');
    const launchPromise = sdk.launchChrome({
      profileDir: groupProfileDir,
      headless: options.headless,
    }).then((late) => {
      handle = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });

    try {
      handle = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'browser_launch_failed',
        `failed to launch Chrome: ${scrubMessage(error)}`,
      );
    }

    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    log(
      ctx,
      'info',
      `starting region discovery: countries=${options.countries.join(',') || '-'} `
        + `cities=${options.cities.length} keywords=${options.keywords.length} `
        + `groups=${options.groups.length} queries=${queries.length}`,
    );

    for (let index = 0; index < queries.length; index += 1) {
      if (candidates.length >= options.maxCandidates) break;
      if (Date.now() >= deadline) {
        skipped.push({
          stage: 'search',
          target: refHash(queries[index].url),
          reason: 'deadline_reached',
        });
        log(ctx, 'warn', 'deadline reached; returning partial candidates');
        break;
      }

      const query = queries[index];
      progress(
        ctx,
        Math.min(95, 10 + Math.round((80 * index) / queries.length)),
        `searching ${query.target} #${index + 1}/${queries.length} (${refHash(query.url)})`,
      );

      try {
        const pageData = await collectSearchPage(page, ctx, query, options, deadline);
        searched += 1;
        if (query.target === 'group') groupsScanned += 1;

        if (pageData.unavailable) {
          skipped.push({
            stage: query.target === 'group' ? 'group' : 'search',
            target: refHash(query.url),
            reason: 'search_unavailable',
          });
        } else if (pageData.empty) {
          skipped.push({
            stage: query.target === 'group' ? 'group' : 'search',
            target: refHash(query.url),
            reason: 'search_empty',
          });
        } else if (pageData.layoutUnknown) {
          skipped.push({
            stage: query.target === 'group' ? 'group' : 'search',
            target: refHash(query.url),
            reason: 'search_layout_unknown',
          });
        }

        for (const raw of pageData.results) {
          const candidate = candidateFromRaw(raw, query, options);
          if (candidate && addCandidate(candidate)) {
            if (candidates.length >= options.maxCandidates) break;
          }
        }
        log(
          ctx,
          'info',
          `searched ${searchLabel(query)}: ${pageData.results.length} raw result(s), `
            + `${candidates.length} unique candidate(s) so far`,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        skipped.push({
          stage: query.target === 'group' ? 'group' : 'search',
          target: refHash(query.url),
          reason: 'search_failed',
        });
        log(ctx, 'warn', `search ${refHash(query.url)} failed: ${scrubMessage(error)}`);
      }

      if (candidates.length >= options.maxCandidates) break;
      if (index < queries.length - 1 && Date.now() < deadline) {
        await sleepAbortable(
          ctx,
          randomBetween(options.minDelayMs, options.maxDelayMs),
        );
      }
    }

    if (Date.now() >= deadline && candidates.length === 0) {
      throw new sdk.SkillError(
        'page_load_timeout',
        `run timed out before any candidate could be collected (${searched} search page(s) read)`,
      );
    }

    if (candidates.length === 0) {
      throw new sdk.SkillError(
        'no_candidates_found',
        `no candidates were extracted from ${searched} search page(s); `
          + 'the selected countries/cities may have no public results, or the search layout changed '
          + '(0 results is not reported as success)',
      );
    }

    const result = buildResult({
      countries: options.countries,
      cities: options.cities,
      maxCandidates: options.maxCandidates,
      searched,
      groupsScanned,
      candidates,
      skipped,
      tookMs: Date.now() - startedAt,
    });

    log(
      ctx,
      'info',
      `done: ${result.candidateCount} candidate(s), ${result.candidateUrls.length} candidate URL(s), `
        + `${result.searched} search page(s)`
        + `${result.skipped.length ? `, ${result.skipped.length} skipped` : ''}`
        + ` in ${result.tookMs}ms`,
    );
    progress(ctx, 100, 'done');
    return result;
  } catch (error) {
    throw toSkillError(error, sdk);
  } finally {
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响结果；sidecar 退出前还会兜底清理。
      }
    }
  }
}
