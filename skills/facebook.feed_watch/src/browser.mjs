// facebook.feed_watch 的浏览器适配层：读取关注源近期帖子，可选点赞命中帖。
//
// 只读为主：除非 like=true 且 dryRun=false，否则不点击任何点赞按钮。
// 登录墙/检查点/验证码/风控 → need_human，不自动登录、不绕过验证。
// 选择器只依赖 role=article、data-ad-preview=message、<time> 等较稳定结构。

import {
  cleanInline,
  parsePostPermalink,
  parseProfileLink,
} from './params.mjs';

const NAV_TIMEOUT_MAX = 45000;
const FB_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
const URL_SHORTCUT_PATH = /^\/(?:l\.php|sharer|dialog|plugins)(?:[/?#]|$)/i;
const AUTH_PATH = /^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i;
const WAIT_FIRST_ARTICLE_MS = 15000;
const SCROLL_WAIT_MS = 1200;
const MAX_SCROLL_ROUNDS = 40;
const IDLE_ROUNDS = 3;
const LIKE_VERIFY_MS = 2500;

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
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

/** Reject redirects that leave facebook.com or land on a redirectable path. */
export function assertFinalFacebookUrl(raw, sdk) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new sdk.SkillError('url_not_allowed', 'navigation ended on an invalid URL');
  }
  if (!FB_HOSTS.has(url.hostname.toLowerCase())) {
    throw new sdk.SkillError('url_not_allowed', 'redirect left facebook.com; navigation refused');
  }
  if (URL_SHORTCUT_PATH.test(url.pathname)) {
    throw new sdk.SkillError('url_not_allowed', 'redirect landed on a shortcut/share path; navigation refused');
  }
  if (AUTH_PATH.test(url.pathname)) {
    throw new sdk.SkillError('need_human', 'redirect landed on a Facebook login/checkpoint page');
  }
}

async function navigate(page, url, ctx, deadline) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to open ${url}: ${error?.message ?? error}`,
    );
  }
  // Redirects are followed by the browser; verify the final host every time.
  assertFinalFacebookUrl(page.url(), ctx.sdk);
}

async function readPageState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => {
      const body = document.body?.innerText || '';
      const lower = body.toLowerCase();
      const alertText = [...document.querySelectorAll(
        '[role="alert"], [role="alertdialog"], .blockMessage--error, [data-testid*="error" i]',
      )]
        .map((element) => element.innerText || '')
        .join('\n')
        .trim()
        .slice(0, 4000);
      return {
        hasFeed: Boolean(document.querySelector('div[role="feed"], div[role="main"]')),
        checkpoint: Boolean(document.querySelector(
          'form[action*="checkpoint"], input[name="approvals_code"], #checkpoint, [data-testid="checkpoint"]',
        )),
        loginForm: Boolean(document.querySelector(
          'input[name="email"][type="text"], input[name="pass"]',
        )),
        loginText: /log in to facebook|you must log in|登录 facebook|登录以继续|iniciar sesión|войти в facebook|connectez-vous à facebook/.test(lower),
        captcha: /captcha|security check|confirm your identity|安全验证|验证码/.test(lower),
        unavailable: /this content isn't available|content not available|该内容暂时无法显示|内容暂时无法显示|you don't have permission|无权查看/.test(lower),
        followingEmpty: /not following anyone|aren't following anyone|no one to show|还没有关注|未关注任何人/.test(lower),
        noPosts: /no posts yet|there are no posts|还没有帖子|暂无帖子|no stories to show/.test(lower),
        alertText,
        bodyText: body.slice(0, 4000),
      };
    }),
    ctx.signal,
  );
}

const RISK_PATTERNS = [
  /temporarily (?:restricted|blocked|suspended)/i,
  /you(?:'| a)re (?:posting|liking) too (?:fast|frequently)/i,
  /we limit how often you can (?:post|comment|like)/i,
  /action blocked/i,
  /automated (?:behavior|activity)/i,
  /unusual activity/i,
  /security check/i,
  /confirm your identity/i,
  /captcha/i,
  /checkpoint/i,
  /temporarily unavailable/i,
  /performing maintenance/i,
  /操作已被阻止/,
  /异常活动/,
  /安全验证/,
  /验证码/,
  /限制了?你(?:可以)?(?:点赞|发帖)的频率/,
  /vous êtes temporairement (?:bloqué|limité|restreint)/i,
  /vous (?:envoyez|ajoutez|aimez) (?:des )?(?:invitations|amis|posts)? ?trop (?:rapidement|souvent)/i,
  /nous limitons la fréquence/i,
  /(?:has sido|estás) (?:temporalmente )?(?:bloqueado|limitado|restringido)/i,
  /estás (?:enviando|agregando|dando me gusta) (?:solicitudes|amigos)? ?demasiado (?:rápido|seguido)/i,
  /limitamos la frecuencia/i,
  /вы временно (?:заблокированы|ограничены)/i,
  /вы (?:отправляете|добавляете|ставите лайки) слишком часто/i,
  /мы ограничиваем частоту/i,
];

function matchRisk(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RISK_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text.split(/\r?\n/).map((item) => item.trim()).find((item) => item && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

async function assertAccess(page, ctx, accountRef, label) {
  let pathname = '';
  try {
    pathname = new URL(page.url()).pathname;
  } catch {
    pathname = '';
  }
  if (/^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(pathname)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in while opening ${label} (landed on a Facebook login/checkpoint page); `
        + 'sign in once in the persistent profile and rerun',
    );
  }

  const state = await readPageState(page, ctx);
  if (state.checkpoint || state.captcha
    || (state.loginForm && !state.hasFeed)
    || (state.loginText && !state.hasFeed)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook requires login or human verification for account ${accountRef} while opening ${label}; `
        + 'complete it in the persistent profile. This skill never bypasses CAPTCHA.',
    );
  }

  const notice = matchRisk(state.alertText) ?? (state.hasFeed ? null : matchRisk(state.bodyText));
  return { state, notice };
}

/* ------------------------------------------------------------------ */
/* 页面内抽取                                                           */
/* ------------------------------------------------------------------ */

function extractFollowingProfiles() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const scope = document.querySelector('div[role="main"]') || document.body;
  const anchors = [];
  const seen = new Set();
  for (const anchor of scope.querySelectorAll('a[href]')) {
    if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"]')) continue;
    const href = anchor.getAttribute('href');
    if (!href || seen.has(href)) continue;
    seen.add(href);
    anchors.push({
      href,
      text: clean(anchor.innerText || anchor.textContent || anchor.getAttribute('aria-label')).slice(0, 120),
    });
    if (anchors.length >= 1000) break;
  }
  return { anchors, bodyText: (document.body?.innerText || '').slice(0, 6000) };
}

function extractFeedPosts() {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|comment|share|reply|see more|view more|follow|following|message|more|点赞|评论|分享|回复|查看更多|关注|发消息|更多)$/i;

  const containers = [];
  for (const article of document.querySelectorAll('div[role="article"], [role="article"]')) {
    const parent = article.parentElement;
    if (parent && parent.closest('[role="article"]')) continue;
    containers.push(article);
  }

  const posts = [];
  for (const article of containers) {
    const hrefs = [];
    for (const anchor of article.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href');
      if (href) hrefs.push(href);
      if (hrefs.length >= 40) break;
    }

    let text = null;
    const message = article.querySelector('div[data-ad-preview="message"], div[data-testid="post_message"]');
    if (message) text = clean(message.innerText) || null;
    if (!text) {
      for (const element of article.querySelectorAll('div[dir="auto"]')) {
        if (element.closest('[role="article"]') !== article) continue;
        const value = clean(element.innerText);
        if (!value || value.length < 2 || uiLabels.test(value)) continue;
        if (!text || value.length > text.length) text = value;
      }
    }

    let author = null;
    let authorHref = null;
    for (const anchor of article.querySelectorAll('h3 a[href], h4 a[href], strong a[href], a[role="link"][href]')) {
      const value = clean(anchor.innerText || anchor.textContent);
      if (!value || value.length > 80 || uiLabels.test(value)) continue;
      author = value;
      authorHref = anchor.getAttribute('href');
      break;
    }

    let postedAt = null;
    const time = article.querySelector('time');
    if (time) {
      postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;
    }
    if (!postedAt) {
      for (const anchor of article.querySelectorAll('a[href][aria-label]')) {
        const href = anchor.getAttribute('href') || '';
        if (!/(?:\/posts\/|\/permalink\/|story\.php|permalink\.php)/.test(href)) continue;
        postedAt = clean(anchor.getAttribute('aria-label')) || null;
        if (postedAt) break;
      }
    }

    if (!text && hrefs.length === 0) continue;
    posts.push({ hrefs, text, author, authorHref, postedAt });
  }

  return {
    posts,
    hasFeed: Boolean(document.querySelector('div[role="feed"], div[role="main"]')),
    bodyText: (document.body?.innerText || '').slice(0, 6000),
  };
}

/* ------------------------------------------------------------------ */
/* 读取来源                                                             */
/* ------------------------------------------------------------------ */

function dedupeSourcePosts(rawPosts) {
  const out = [];
  const seen = new Set();
  for (const raw of rawPosts) {
    const url = Array.isArray(raw?.hrefs)
      ? raw.hrefs.map((href) => parsePostPermalink(href)).find(Boolean) ?? null
      : parsePostPermalink(raw?.url);
    const text = cleanInline(raw?.text) || null;
    const author = cleanInline(raw?.author) || null;
    const authorUrl = parseProfileLink(raw?.authorHref) ?? parseProfileLink(raw?.authorUrl);
    const postedAt = cleanInline(raw?.postedAt) || null;
    const key = url ?? `${author ?? ''}|${text ?? ''}|${postedAt ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url, author, authorUrl, text, postedAt });
  }
  return out;
}

async function readOneSource(page, ctx, { url, configuredSource, deadline, maxPosts, accountRef }) {
  await navigate(page, url, ctx, deadline);
  const { state, notice } = await assertAccess(page, ctx, accountRef, url);
  if (notice) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook 风控提示出现在来源 ${url}（${notice}）；已停止读取`,
    );
  }
  if (state.unavailable) {
    return {
      configuredSource,
      source: url,
      status: 'failed',
      count: 0,
      errorCode: 'source_unavailable',
      posts: [],
    };
  }

  try {
    await ctx.sdk.abortable(
      page.waitForSelector('div[role="article"], [role="article"]', {
        state: 'attached',
        timeout: timeoutFor(deadline, WAIT_FIRST_ARTICLE_MS),
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    // 首屏可能没有帖子，继续滚动/抽取再判断空与失败。
  }

  const collected = [];
  const seen = new Set();
  let idle = 0;
  let rounds = 0;

  while (rounds < MAX_SCROLL_ROUNDS && idle < IDLE_ROUNDS && collected.length < maxPosts) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (Date.now() >= deadline) break;

    const extracted = await ctx.sdk.abortable(page.evaluate(extractFeedPosts), ctx.signal);
    const posts = dedupeSourcePosts(extracted?.posts ?? []);
    let added = 0;
    for (const post of posts) {
      const key = post.url ?? `${post.author ?? ''}|${post.text ?? ''}|${post.postedAt ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push(post);
      added += 1;
      if (collected.length >= maxPosts) break;
    }

    rounds += 1;
    if (added === 0) idle += 1;
    else idle = 0;
    if (collected.length >= maxPosts) break;

    const heightBefore = await ctx.sdk.abortable(
      page.evaluate(() => document.body?.scrollHeight || 0),
      ctx.signal,
    );
    await ctx.sdk.abortable(
      page.evaluate(() => window.scrollBy(0, Math.max(window.innerHeight * 1.5, 1200))),
      ctx.signal,
    );
    await sleepAbortable(ctx, SCROLL_WAIT_MS);
    const heightAfter = await ctx.sdk.abortable(
      page.evaluate(() => document.body?.scrollHeight || 0),
      ctx.signal,
    );
    if (heightAfter === heightBefore && added === 0) idle += 1;
  }

  const finalState = await readPageState(page, ctx);
  const finalNotice = matchRisk(finalState.alertText)
    ?? (finalState.hasFeed ? null : matchRisk(finalState.bodyText));
  if (finalNotice) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook 风控提示在读取来源 ${url} 时出现（${finalNotice}）；已停止`,
    );
  }
  if (collected.length > 0) {
    return {
      configuredSource,
      source: url,
      status: 'ok',
      count: collected.length,
      errorCode: null,
      posts: collected,
    };
  }
  // 只有页面明确说「还没有帖子」才算合法的空；有 feed 但一条都抽不出来
  // 更可能是改版/权限问题，按失败处理，避免把「读不到」伪装成 0 条。
  if (finalState.noPosts) {
    return {
      configuredSource,
      source: url,
      status: 'empty',
      count: 0,
      errorCode: null,
      posts: [],
    };
  }
  return {
    configuredSource,
    source: url,
    status: 'failed',
    count: 0,
    errorCode: 'feed_unavailable',
    posts: [],
  };
}

async function resolveFollowing(page, ctx, { deadline, accountRef, maxSources }) {
  const url = 'https://www.facebook.com/me/following';
  await navigate(page, url, ctx, deadline);
  const { state, notice } = await assertAccess(page, ctx, accountRef, 'following list');
  if (notice) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook 风控提示出现在关注列表（${notice}）；已停止读取`,
    );
  }
  if (state.unavailable) {
    return { status: 'failed', errorCode: 'following_unavailable', profiles: [] };
  }

  const profiles = [];
  const seen = new Set();
  let idle = 0;

  for (let round = 0; round < 8 && profiles.length < maxSources && idle < 3; round += 1) {
    if (Date.now() >= deadline) break;
    const extracted = await ctx.sdk.abortable(page.evaluate(extractFollowingProfiles), ctx.signal);
    let added = 0;
    for (const anchor of extracted?.anchors ?? []) {
      const profileUrl = parseProfileLink(anchor?.href);
      if (!profileUrl || seen.has(profileUrl)) continue;
      seen.add(profileUrl);
      profiles.push({ profileUrl, name: cleanInline(anchor?.text) || null });
      added += 1;
      if (profiles.length >= maxSources) break;
    }
    if (added === 0) idle += 1;
    else idle = 0;
    if (profiles.length >= maxSources) break;
    if (Date.now() >= deadline) break;

    const heightBefore = await ctx.sdk.abortable(
      page.evaluate(() => document.body?.scrollHeight || 0),
      ctx.signal,
    );
    await ctx.sdk.abortable(
      page.evaluate(() => window.scrollBy(0, Math.max(window.innerHeight * 1.5, 1200))),
      ctx.signal,
    );
    await sleepAbortable(ctx, SCROLL_WAIT_MS);
    const heightAfter = await ctx.sdk.abortable(
      page.evaluate(() => document.body?.scrollHeight || 0),
      ctx.signal,
    );
    if (heightAfter === heightBefore && added === 0) idle += 1;
  }

  const finalState = await readPageState(page, ctx);
  const finalNotice = matchRisk(finalState.alertText)
    ?? (finalState.hasFeed ? null : matchRisk(finalState.bodyText));
  if (finalNotice) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook 风控提示在读取关注列表时出现（${finalNotice}）；已停止`,
    );
  }
  if (profiles.length > 0) {
    return { status: 'ok', errorCode: null, profiles };
  }
  if (finalState.followingEmpty) {
    return { status: 'empty', errorCode: null, profiles: [] };
  }
  return { status: 'failed', errorCode: 'following_unavailable', profiles: [] };
}

/**
 * Fair per-source collection slice: never let one verbose source consume the
 * whole raw scan budget and starve later sources.
 */
export function fairScanSlice({ scanBudget, total, maxPosts, maxSources, seenSources }) {
  const remainingBudget = Math.max(1, Number(scanBudget) - Number(total));
  const remainingSlots = Math.max(1, Number(maxSources) - Number(seenSources));
  const outputCap = Math.max(1, Number(maxPosts) || 1);
  const fairShare = Math.ceil(remainingBudget / remainingSlots);
  return Math.max(1, Math.min(remainingBudget, Math.max(outputCap, fairShare)));
}

export async function readSources(page, ctx, {
  sources,
  maxSources,
  maxPosts,
  scanLimit = null,
  deadline,
  accountRef,
}) {
  const summaries = [];
  const seenSources = new Set();
  // Raw scan budget is separate from the matched-output cap; otherwise later
  // sources are starved and real keyword hits are never seen.
  const scanBudget = Number.isFinite(Number(scanLimit)) && Number(scanLimit) > 0
    ? Math.max(Number(scanLimit), Number(maxPosts) || 1)
    : Math.max(Number(maxPosts) || 1, 50);
  let total = 0;

  for (const source of sources) {
    if (total >= scanBudget) break;
    if (source.kind === 'following') {
      progress(ctx, 20, 'resolving following list');
      const resolved = await resolveFollowing(page, ctx, { deadline, accountRef, maxSources });
      if (resolved.status !== 'ok') {
        summaries.push({
          configuredSource: 'following',
          source: 'following',
          status: resolved.status,
          count: 0,
          errorCode: resolved.errorCode,
          posts: [],
        });
        continue;
      }
      for (const profile of resolved.profiles) {
        if (total >= scanBudget || seenSources.size >= maxSources) break;
        if (seenSources.has(profile.profileUrl)) continue;
        const slice = fairScanSlice({
          scanBudget,
          total,
          maxPosts,
          maxSources,
          seenSources: seenSources.size,
        });
        seenSources.add(profile.profileUrl);
        const summary = await readOneSource(page, ctx, {
          url: profile.profileUrl,
          configuredSource: 'following',
          deadline,
          // Fair slice; matched output is capped later.
          maxPosts: slice,
          accountRef,
        });
        summaries.push(summary);
        total += summary.count;
      }
      continue;
    }

    // maxSources also applies to explicitly configured URLs.
    if (seenSources.size >= maxSources) break;
    if (seenSources.has(source.source)) continue;
    const slice = fairScanSlice({
      scanBudget,
      total,
      maxPosts,
      maxSources,
      seenSources: seenSources.size,
    });
    seenSources.add(source.source);
    const summary = await readOneSource(page, ctx, {
      url: source.url,
      configuredSource: source.source,
      deadline,
      maxPosts: slice,
      accountRef,
    });
    summaries.push(summary);
    total += summary.count;
  }

  return { sources: summaries };
}

/* ------------------------------------------------------------------ */
/* 点赞                                                                 */
/* ------------------------------------------------------------------ */

function readLikeState(arg) {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const findTargetArticleInline = (target) => {
    const canonical = (href) => {
      try {
        const url = new URL(href, location.href);
        if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
        const pathname = url.pathname.replace(/\/+$/, '');
        if (/^\/(?:story|permalink)\.php$/.test(pathname)) {
          const ids = ['story_fbid', 'fbid', 'id']
            .map((name) => url.searchParams.get(name))
            .filter(Boolean);
          return ids.length > 0 ? `${pathname}?${ids.join('&')}` : null;
        }
        if (/^\/(?:photo|photo\.php)$/.test(pathname)) {
          const fbid = url.searchParams.get('fbid') || url.searchParams.get('id');
          return fbid ? `${pathname}?${fbid}` : null;
        }
        return pathname;
      } catch {
        return null;
      }
    };
    const targetKey = canonical(target);
    if (!targetKey) return null;
    for (const article of document.querySelectorAll('div[role="article"], [role="article"]')) {
      const parent = article.parentElement;
      if (parent && parent.closest('[role="article"]')) continue;
      for (const anchor of article.querySelectorAll('a[href]')) {
        if (canonical(anchor.getAttribute('href')) === targetKey) return article;
      }
    }
    return null;
  };
  const post = findTargetArticleInline(arg?.url);
  if (!post) return { found: false, alreadyLiked: false, reason: 'post_not_found' };

  let like = null;
  let unlike = null;
  for (const element of post.querySelectorAll('[role="button"], button')) {
    // 只看本帖自己的操作栏，不要误点评论里的 Like。
    const owner = element.closest('[role="article"]');
    if (owner && owner !== post) continue;
    const label = clean(element.getAttribute('aria-label') || element.innerText || element.textContent);
    if (/^(?:like|点赞|j'aime|me gusta|нравится)$/i.test(label)) like ??= element;
    if (/^(?:unlike|remove like|取消赞|je n'aime plus|retirer j'aime|ya no me gusta|больше не нравится)$/i.test(label)) unlike ??= element;
  }
  if (unlike) return { found: true, alreadyLiked: true };
  if (like) return { found: true, alreadyLiked: false };
  return { found: false, alreadyLiked: false, reason: 'like_button_not_found' };
}

function clickLike(arg) {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const findTargetArticleInline = (target) => {
    const canonical = (href) => {
      try {
        const url = new URL(href, location.href);
        if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
        const pathname = url.pathname.replace(/\/+$/, '');
        if (/^\/(?:story|permalink)\.php$/.test(pathname)) {
          const ids = ['story_fbid', 'fbid', 'id']
            .map((name) => url.searchParams.get(name))
            .filter(Boolean);
          return ids.length > 0 ? `${pathname}?${ids.join('&')}` : null;
        }
        if (/^\/(?:photo|photo\.php)$/.test(pathname)) {
          const fbid = url.searchParams.get('fbid') || url.searchParams.get('id');
          return fbid ? `${pathname}?${fbid}` : null;
        }
        return pathname;
      } catch {
        return null;
      }
    };
    const targetKey = canonical(target);
    if (!targetKey) return null;
    for (const article of document.querySelectorAll('div[role="article"], [role="article"]')) {
      const parent = article.parentElement;
      if (parent && parent.closest('[role="article"]')) continue;
      for (const anchor of article.querySelectorAll('a[href]')) {
        if (canonical(anchor.getAttribute('href')) === targetKey) return article;
      }
    }
    return null;
  };
  const post = findTargetArticleInline(arg?.url);
  if (!post) return { clicked: false, alreadyLiked: false, reason: 'post_not_found' };

  for (const element of post.querySelectorAll('[role="button"], button')) {
    const owner = element.closest('[role="article"]');
    if (owner && owner !== post) continue;
    const label = clean(element.getAttribute('aria-label') || element.innerText || element.textContent);
    if (/^(?:unlike|remove like|取消赞|je n'aime plus|retirer j'aime|ya no me gusta|больше не нравится)$/i.test(label)) {
      return { clicked: false, alreadyLiked: true };
    }
  }
  for (const element of post.querySelectorAll('[role="button"], button')) {
    const owner = element.closest('[role="article"]');
    if (owner && owner !== post) continue;
    const label = clean(element.getAttribute('aria-label') || element.innerText || element.textContent);
    if (!/^(?:like|点赞|j'aime|me gusta|нравится)$/i.test(label)) continue;
    if (element.getAttribute('aria-disabled') === 'true' || element.disabled === true) {
      return { clicked: false, alreadyLiked: false };
    }
    element.click();
    return { clicked: true, alreadyLiked: false };
  }
  return { clicked: false, alreadyLiked: false, reason: 'like_button_not_found' };
}

export async function likePost(page, ctx, { post, deadline, accountRef }) {
  const postUrl = post?.url;
  if (!postUrl) {
    return { status: 'failed', errorCode: 'no_permalink' };
  }

  await navigate(page, postUrl, ctx, deadline);
  const { state, notice } = await assertAccess(page, ctx, accountRef, postUrl);
  if (notice) {
    return { status: 'rate_limited', errorCode: 'rate_limited', message: notice };
  }
  if (state.unavailable) {
    return { status: 'failed', errorCode: 'post_unavailable' };
  }

  let current;
  try {
    current = await ctx.sdk.abortable(page.evaluate(readLikeState, { url: postUrl }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return {
      status: 'failed',
      errorCode: current?.reason === 'post_not_found' ? 'post_not_found' : 'like_button_not_found',
    };
  }
  if (current?.alreadyLiked) return { status: 'already_liked' };
  if (!current?.found) {
    return {
      status: 'failed',
      errorCode: current?.reason === 'post_not_found' ? 'post_not_found' : 'like_button_not_found',
    };
  }

  let clicked;
  try {
    clicked = await ctx.sdk.abortable(page.evaluate(clickLike, { url: postUrl }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    // element.click() 可能已派发，无法确认时转人工。
    return { status: 'post_unknown', errorCode: 'post_unknown', message: error?.message ?? String(error) };
  }
  if (clicked?.alreadyLiked) return { status: 'already_liked' };
  if (!clicked?.clicked) {
    return {
      status: 'failed',
      errorCode: clicked?.reason === 'post_not_found' ? 'post_not_found' : 'like_button_not_found',
    };
  }

  const end = Math.min(deadline, Date.now() + LIKE_VERIFY_MS);
  while (Date.now() < end) {
    await sleepAbortable(ctx, 400);
    const after = await ctx.sdk.abortable(
      page.evaluate(readLikeState, { url: postUrl }),
      ctx.signal,
    ).catch(() => null);
    if (after?.alreadyLiked) {
      log(ctx, 'info', 'liked a matched post (url withheld from logs)');
      return { status: 'liked' };
    }
    if (Date.now() >= end) break;
  }

  const finalState = await readPageState(page, ctx).catch(() => null);
  const risk = finalState
    ? matchRisk(finalState.alertText) ?? (finalState.hasFeed ? null : matchRisk(finalState.bodyText))
    : null;
  return {
    status: 'post_unknown',
    errorCode: 'post_unknown',
    message: risk ?? 'clicked like but the button state did not change',
  };
}
