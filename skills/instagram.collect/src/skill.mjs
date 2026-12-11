// skill: instagram.collect@0.1.0
//
// 只读采集 Instagram 个人主页或话题页：
//   - 滚动收集最近的 /p/<code>、/reel/<code> 链接（有界轮次），再逐条打开帖子页
//     读取正文、发布时间，includeComments=true 时读取前 N 条一级评论；
//   - 输出统一的 posts / people 形状，people[] 带 {type,text,url} 证据，
//     可直接交给服务端的线索入库流程；
//   - 只读：不点赞、不评论、不关注、不发消息、不登录。
//
// 登录墙 / 检查点 / 风控一律抛 need_human，不自动登录、不绕过验证码。
// 0 条帖子是有效结果（count=0）；页面上完全找不到帖子容器才是 selector_timeout。
//
// 错误码：url_not_allowed / invalid_params / page_load_timeout / selector_timeout /
//         browser_launch_failed / need_human。

import {
  InputError,
  SITE,
  finalizeCollect,
  isOutsideWindow,
  normalizeParams,
  parsePostedAt,
} from './params.mjs';

export const id = 'instagram.collect';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const CONTAINER_WAIT_MS = 15000;
const POST_WAIT_MS = 12000;
const MAX_SCROLL_ROUNDS = 12;
const SCROLL_WAIT_MS = 1200;
const URL_CAP = 150;
const IDLE_ROUNDS = 2;
const POST_DELAY_MIN_MS = 1200;
const POST_DELAY_MAX_MS = 2500;

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError) || error?.name === 'AbortError';
}

function toSkillError(sdk, error) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function log(ctx, level, message) {
  try {
    ctx.log?.(level, message);
  } catch {
    // 日志失败不影响采集。
  }
}

function progress(ctx, percent, note) {
  try {
    ctx.progress?.(percent, note);
  } catch {
    // 进度上报失败不影响采集。
  }
}

function remainingMs(deadline, sdk) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('page_load_timeout', 'run timed out');
  return left;
}

async function navigate(page, url, { ctx, deadline }) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remainingMs(deadline, ctx.sdk), NAV_TIMEOUT_MAX),
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to open ${url}: ${error?.message ?? error}`,
    );
  }
}

async function waitForAny(page, selectors, ctx, timeoutMs) {
  for (const selector of selectors) {
    try {
      await ctx.sdk.abortable(
        page.waitForSelector(selector, { state: 'attached', timeout: timeoutMs }),
        ctx.signal,
      );
      return true;
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      // 继续试下一个选择器。
    }
  }
  return false;
}

/**
 * 登录墙 / 检查点 / 限流检测。命中即 need_human，skill 自己不登录。
 */
async function assertAccess(page, ctx, accountRef, headless) {
  const state = await ctx.sdk.abortable(
    page.evaluate(() => {
      const path = location.pathname;
      const text = (document.body?.innerText || '').slice(0, 4000).toLowerCase();
      const loginWall = /^\/(accounts\/login|challenge|emailsignup|accounts\/signup)/.test(path)
        || /log in to instagram|log into instagram|you must log in|sign up to see/.test(text);
      const checkpoint = Boolean(
        document.querySelector(
          '#challenge-form, form[action*="challenge"], input[name="password"]',
        ),
      );
      const rateLimited = /please wait a few minutes|we restrict certain activity|rate limit|try again later/.test(text);
      return { loginWall, checkpoint, rateLimited };
    }),
    ctx.signal,
  );

  if (state.loginWall || state.checkpoint) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Instagram requires login or human verification for account ${accountRef}; `
        + `sign in once in the persistent profile${headless ? ' (rerun with headless=false)' : ''}`,
    );
  }
  if (state.rateLimited) {
    throw new ctx.sdk.SkillError(
      'need_human',
      'Instagram returned a rate-limit / activity restriction page; stop and handle it manually',
    );
  }
}

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

/**
 * 页面上下文函数：滚动阶段收集帖子链接与主页元信息。
 * 被 Playwright 序列化执行，不能引用模块作用域变量。
 */
function extractGridSnapshot({ kind }) {
  const clean = (value, max) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return text.length > max ? text.slice(0, max) : text;
  };
  const hrefs = [];
  const seen = new Set();
  for (const anchor of document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')) {
    const href = anchor.getAttribute('href') || '';
    const match = href.match(/\/(p|reel)\/([A-Za-z0-9_-]{5,32})/);
    if (!match) continue;
    const url = `${location.origin}/${match[1]}/${match[2]}/`;
    if (seen.has(url)) continue;
    seen.add(url);
    hrefs.push(url);
  }

  const body = (document.body?.innerText || '').toLowerCase();
  const emptyHint = /no posts yet|when they post|no results|no posts/.test(body);
  const hasContainer = Boolean(document.querySelector('article'));
  const title = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
  const description = document.querySelector('meta[property="og:description"]')?.getAttribute('content');

  let name = clean(document.querySelector('header h1, header h2')?.innerText, 120);
  if (!name) name = clean(title, 120);
  let bio = null;
  if (kind === 'profile') {
    bio = clean(description, 500);
    const headerText = clean(document.querySelector('header')?.innerText, 500);
    if (!bio || /instagram/i.test(bio)) bio = headerText;
  }

  return { postUrls: hrefs, name, bio, hasContainer, emptyHint };
}

/**
 * 页面上下文函数：帖子详情页读取正文、时间、作者与（可选）一级评论。
 */
function extractPostSnapshot({ includeComments, maxComments }) {
  const clean = (value, max) => {
    const text = String(value || '')
      .replace(/​/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!text) return null;
    return text.length > max ? text.slice(0, max) : text;
  };

  const reserved = [
    'about', 'accounts', 'api', 'challenge', 'developer', 'direct', 'directory',
    'emailsignup', 'explore', 'graphql', 'help', 'legal', 'oauth', 'p', 'press',
    'privacy', 'reel', 'reels', 's', 'session', 'static', 'stories', 'terms', 'tv', 'web',
  ];
  const profileUrlOf = (href) => {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    if (!/(^|\.)instagram\.com$/i.test(url.hostname)) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length !== 1) return null;
    const slug = segments[0];
    if (!/^[A-Za-z0-9._]{2,30}$/.test(slug)) return null;
    if (reserved.includes(slug.toLowerCase())) return null;
    return `https://www.instagram.com/${slug.toLowerCase()}/`;
  };

  const bodyText = (document.body?.innerText || '').toLowerCase();
  const unavailable = /sorry, this page isn't available|page not found|post unavailable/.test(bodyText);

  const og = document.querySelector('meta[property="og:description"]')?.getAttribute('content') || '';

  // 正文：og:description 形如 `1,234 likes, 56 comments - username on January 5, 2024: "caption"`。
  let text = null;
  const quoted = og.match(/:\s*"([\s\S]*)"\s*$/);
  if (quoted) text = clean(quoted[1], 2000);
  if (!text) {
    text = clean(document.querySelector('article h1')?.innerText, 2000);
  }

  // 作者：优先 og:description，再退回帖子头部的个人主页链接。
  let authorName = null;
  let authorProfileUrl = null;
  const ogUser = og.match(/-\s*([A-Za-z0-9._]+)\s+on\s+/);
  if (ogUser) {
    authorName = ogUser[1];
    authorProfileUrl = `https://www.instagram.com/${ogUser[1].toLowerCase()}/`;
  }
  for (const anchor of document.querySelectorAll('article header a[href], header a[href]')) {
    const profileUrl = profileUrlOf(anchor.getAttribute('href'));
    if (!profileUrl) continue;
    authorName = authorName || clean(anchor.innerText, 80);
    authorProfileUrl = authorProfileUrl || profileUrl;
    break;
  }

  // 时间：<time datetime> 优先；没有时用 og:description 里的 "on January 5, 2024"。
  let postedAt = document.querySelector('time[datetime]')?.getAttribute('datetime') || null;
  if (!postedAt) {
    postedAt = og.match(/\bon\s+([A-Z][a-z]+\.?\s+\d{1,2},?\s+\d{4})/)?.[1] ?? null;
  }

  const comments = [];
  if (includeComments) {
    const list = document.querySelector('article ul');
    if (list) {
      const seen = new Set();
      for (const li of list.querySelectorAll(':scope > li')) {
        const authorAnchor = li.querySelector('a[href^="/"]');
        const profileUrl = profileUrlOf(authorAnchor?.getAttribute('href'));
        if (!profileUrl) continue;

        let commentText = null;
        for (const span of li.querySelectorAll('span[dir="auto"], div[dir="auto"]')) {
          const value = clean(span.innerText, 1000);
          if (!value) continue;
          if (value === clean(authorAnchor?.innerText, 80)) continue;
          commentText = value;
          break;
        }
        if (!commentText) {
          const full = clean(li.innerText, 1000);
          const author = clean(authorAnchor?.innerText, 80);
          if (full && full !== author) {
            commentText = clean(full.replace(author || '', ''), 1000);
          }
        }

        const key = `${profileUrl}|${commentText || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);

        comments.push({
          authorName: clean(authorAnchor?.innerText, 80),
          authorProfileUrl: profileUrl,
          text: commentText,
          postedAt: clean(li.querySelector('time')?.innerText, 60),
          url: location.href,
        });
        if (comments.length >= maxComments) break;
      }
    }
  }

  return {
    text,
    postedAt,
    authorName,
    authorProfileUrl,
    comments,
    hasContainer: Boolean(document.querySelector('article, main')),
    unavailable,
  };
}

async function readSnapshot(page, fn, arg, ctx, sdk) {
  try {
    return await ctx.sdk.abortable(page.evaluate(fn, arg), ctx.signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `failed to read page: ${error?.message ?? error}`);
  }
}

/** 滚动收集链接；有界轮次、可中断等待。 */
async function collectUrls(page, ctx, { kind, deadline, sdk }) {
  const urls = [];
  const seen = new Set();
  let snapshot = null;
  let idle = 0;

  for (let round = 0; round < MAX_SCROLL_ROUNDS && urls.length < URL_CAP; round += 1) {
    if (ctx.signal?.aborted) throw new sdk.AbortError();
    remainingMs(deadline, sdk);

    snapshot = await readSnapshot(page, extractGridSnapshot, { kind }, ctx, sdk);
    for (const raw of Array.isArray(snapshot?.postUrls) ? snapshot.postUrls : []) {
      if (urls.length >= URL_CAP) break;
      if (seen.has(raw)) continue;
      seen.add(raw);
      urls.push(raw);
    }

    if (urls.length >= URL_CAP) break;

    const heightBefore = await ctx.sdk.abortable(
      page.evaluate(() => document.body?.scrollHeight || 0),
      ctx.signal,
    );
    await ctx.sdk.abortable(
      page.evaluate(() => {
        window.scrollBy(0, Math.max(window.innerHeight * 1.5, 1200));
      }),
      ctx.signal,
    );
    await sleepAbortable(ctx, SCROLL_WAIT_MS);
    const heightAfter = await ctx.sdk.abortable(
      page.evaluate(() => document.body?.scrollHeight || 0),
      ctx.signal,
    );

    if (heightAfter === heightBefore) {
      idle += 1;
      if (idle >= IDLE_ROUNDS) break;
    } else {
      idle = 0;
    }
    progress(ctx, Math.min(35, 15 + round * 2), `scrolling grid (${urls.length} links)`);
  }

  return { urls, snapshot };
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  const startedAt = Date.now();

  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(sdk, error);
  }

  const {
    target,
    limit,
    xDays,
    includeComments,
    maxComments,
    headless,
    timeoutMs,
    accountRef,
  } = options;

  try {
    await sdk.abortable(sdk.assertPublicHttpUrl(target.url), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('url_not_allowed', `target rejected: ${error?.message ?? error}`);
  }

  const deadline = Date.now() + timeoutMs;
  const now = Date.now();
  let profileDir;
  try {
    profileDir = options.profileDir ?? sdk.ensureProfileDir(accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${error?.message ?? error}`,
    );
  }

  let launcher = null;
  let launchPromise = null;
  const skipped = [];

  try {
    log(ctx, 'info', `instagram collect start target=${target.url} limit=${limit} xDays=${xDays}`);
    progress(ctx, 5, 'launching browser');

    launchPromise = sdk.launchChrome({ profileDir, headless });
    launchPromise.then(
      (late) => {
        if (signal?.aborted) {
          try {
            late?.close?.();
          } catch {
            // 补关失败不影响结果。
          }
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

    let page = launcher?.page ?? launcher?.context?.pages?.()[0] ?? null;
    if (!page && launcher?.context?.newPage) {
      page = await sdk.abortable(launcher.context.newPage(), signal);
    }
    if (!page) throw new sdk.SkillError('browser_launch_failed', 'launchChrome returned no page');

    progress(ctx, 15, 'opening target');
    await navigate(page, target.url, { ctx, deadline });
    await assertAccess(page, ctx, accountRef, headless);

    await waitForAny(page, ['article', 'main'], ctx, CONTAINER_WAIT_MS);
    const { urls, snapshot } = await collectUrls(page, ctx, { kind: target.kind, deadline, sdk });

    if (urls.length === 0 && snapshot && !snapshot.hasContainer && !snapshot.emptyHint) {
      throw new sdk.SkillError(
        'selector_timeout',
        'no Instagram post container found; the page markup may have changed or access is restricted',
      );
    }

    const profileHint = target.kind === 'profile'
      ? {
        uid: target.handle,
        profileUrl: target.url,
        name: snapshot?.name ?? null,
        bio: snapshot?.bio ?? null,
      }
      : null;

    log(ctx, 'info', `found ${urls.length} post link(s) on ${target.url}`);
    progress(ctx, 40, `opening up to ${Math.min(urls.length, limit * 3)} post(s)`);

    const collected = [];
    const openCap = Math.min(urls.length, limit * 3, URL_CAP);
    let consecutiveOld = 0;

    for (let index = 0; index < openCap && collected.length < limit; index += 1) {
      if (signal?.aborted) throw new sdk.AbortError();
      remainingMs(deadline, sdk);

      const postUrl = urls[index];
      await navigate(page, postUrl, { ctx, deadline });
      await assertAccess(page, ctx, accountRef, headless);
      await waitForAny(page, ['article', 'main'], ctx, POST_WAIT_MS);

      const post = await readSnapshot(
        page,
        extractPostSnapshot,
        { includeComments, maxComments },
        ctx,
        sdk,
      );

      if (post?.unavailable) {
        skipped.push({ stage: 'post', target: postUrl, reason: 'post_unavailable' });
        continue;
      }
      if (!post?.text && !post?.authorProfileUrl && !post?.postedAt) {
        skipped.push({ stage: 'post', target: postUrl, reason: 'empty_post' });
        continue;
      }

      const postedAt = parsePostedAt(post.postedAt, now);
      if (isOutsideWindow(postedAt, xDays, now)) {
        skipped.push({ stage: 'post', target: postUrl, reason: 'outside_window' });
        consecutiveOld += 1;
        if (consecutiveOld >= 3) {
          log(ctx, 'info', 'three consecutive posts outside xDays; stopping post scan');
          break;
        }
        continue;
      }
      consecutiveOld = 0;

      collected.push({
        url: postUrl,
        text: post.text,
        postedAt: post.postedAt,
        authorName: post.authorName,
        authorProfileUrl: post.authorProfileUrl,
        comments: post.comments,
      });

      progress(
        ctx,
        Math.min(90, 40 + Math.round((collected.length / limit) * 50)),
        `collected ${collected.length} post(s)`,
      );

      if (index < openCap - 1) {
        const delay = POST_DELAY_MIN_MS + Math.round(Math.random() * (POST_DELAY_MAX_MS - POST_DELAY_MIN_MS));
        await sleepAbortable(ctx, delay);
      }
    }

    const result = finalizeCollect({
      site: SITE,
      accountRef,
      target,
      profileHint,
      posts: collected,
      limit,
      xDays,
      includeComments,
      maxComments,
      now,
    });
    // 滚动阶段发现、但没进入 finalizeCollect 的跳过项也要带上。
    for (const entry of skipped) result.skipped.push(entry);
    result.skipped.sort((a, b) => `${a.stage}|${a.target ?? ''}|${a.reason}`
      .localeCompare(`${b.stage}|${b.target ?? ''}|${b.reason}`));
    result.skipped = result.skipped.slice(0, 200);
    result.tookMs = Date.now() - startedAt;

    log(ctx, 'info', `instagram collect done posts=${result.count} people=${result.peopleCount}`);
    progress(ctx, 100, 'done');
    return result;
  } catch (error) {
    throw toSkillError(sdk, error);
  } finally {
    if (launcher?.close) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果；sidecar 退出前还会兜底清理。
      }
    }
  }
}
