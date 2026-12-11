// skill: tiktok.collect@0.1.0
//
// 只读采集 TikTok 个人主页或单条视频：
//   - 主页：有界滚动收集 /@handle/video/<id> 链接，再逐条打开视频页读取文案、
//     发布时间，includeComments=true 时读取前 N 条评论；
//   - 单条视频：打开 watch 页直接读取文案/时间/评论；
//   - 输出统一的 posts / people 形状，people[] 带 {type,text,url} 证据。
//
// 只读：不点赞、不评论、不关注、不分享、不登录。登录墙 / 验证码 / 风控抛 need_human。
// 0 条视频是有效结果（count=0）；找不到视频容器才是 selector_timeout。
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

export const id = 'tiktok.collect';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const CONTAINER_WAIT_MS = 15000;
const VIDEO_WAIT_MS = 12000;
const COMMENT_WAIT_MS = 5000;
const MAX_SCROLL_ROUNDS = 12;
const SCROLL_WAIT_MS = 1200;
const URL_CAP = 150;
const IDLE_ROUNDS = 2;
const VIDEO_DELAY_MIN_MS = 1200;
const VIDEO_DELAY_MAX_MS = 2500;
const COMMENT_SCROLL_ROUNDS = 3;
const COMMENT_SCROLL_WAIT_MS = 800;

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

async function assertAccess(page, ctx, accountRef, headless) {
  const state = await ctx.sdk.abortable(
    page.evaluate(() => {
      const path = location.pathname;
      const text = (document.body?.innerText || '').slice(0, 4000).toLowerCase();
      const hasContent = Boolean(
        document.querySelector(
          '[data-e2e="user-post-item"], [data-e2e="browse-video-desc"], article, video',
        ),
      );
      const emptyHint = /no content|no videos yet|when they post|couldn't find any results/.test(text);
      const loginText = /log in to tiktok|log in to continue|sign up to see|登录 tiktok|登录以继续/.test(text);
      const loginWall = /^\/(login|signup)/.test(path) || (loginText && !hasContent && !emptyHint);
      const captcha = Boolean(
        document.querySelector(
          '#captcha-verify-image, .captcha_verify_container, img[src*="captcha"], [data-e2e="captcha"]',
        ),
      ) || /verify to continue|drag the slider|complete the captcha|captcha/.test(text);
      const rateLimited = /too many requests|please wait a few minutes|try again later|temporarily blocked/.test(text);
      return { loginWall, captcha, rateLimited };
    }),
    ctx.signal,
  );

  if (state.loginWall) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `TikTok requires login for account ${accountRef}; `
        + `sign in once in the persistent profile${headless ? ' (rerun with headless=false)' : ''}`,
    );
  }
  if (state.captcha) {
    throw new ctx.sdk.SkillError(
      'need_human',
      'TikTok returned a captcha / checkpoint; complete it manually in the persistent profile',
    );
  }
  if (state.rateLimited) {
    throw new ctx.sdk.SkillError(
      'need_human',
      'TikTok returned a rate-limit page; stop and retry later after manual review',
    );
  }
}

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

/**
 * 页面上下文函数：主页滚动阶段收集视频链接与账号元信息。
 * 被 Playwright 序列化执行，不能引用模块作用域变量。
 */
function extractGridSnapshot() {
  const clean = (value, max) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return text.length > max ? text.slice(0, max) : text;
  };

  const urls = [];
  const seen = new Set();
  for (const anchor of document.querySelectorAll('a[href*="/video/"]')) {
    const href = anchor.getAttribute('href') || '';
    const match = href.match(/\/@([A-Za-z0-9._]{2,24})\/video\/(\d{5,25})/);
    if (!match) continue;
    const url = `${location.origin}/@${match[1].toLowerCase()}/video/${match[2]}`;
    if (seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }

  const body = (document.body?.innerText || '').toLowerCase();
  const emptyHint = /no content|no videos yet|when they post|couldn't find any results/.test(body);
  const hasContainer = Boolean(
    document.querySelector(
      '[data-e2e="user-post-item"], [data-e2e="user-post-item-list"], [data-e2e="user-post-item-desc"]',
    ),
  );

  const name = clean(document.querySelector('h1[data-e2e="user-title"]')?.innerText, 120)
    || clean(document.querySelector('[data-e2e="user-title"]')?.innerText, 120)
    || clean(document.title?.replace(/\s*\(@[^)]*\).*$/i, ''), 120);
  const bio = clean(
    document.querySelector('h2[data-e2e="user-bio"]')?.innerText
      ?? document.querySelector('[data-e2e="user-bio"]')?.innerText,
    500,
  );
  const handle = clean(
    document.querySelector('h2[data-e2e="user-subtitle"]')?.innerText?.replace(/^@/, '')
      ?? document.querySelector('[data-e2e="user-subtitle"]')?.innerText?.replace(/^@/, ''),
    60,
  );

  return { videoUrls: urls, name, bio, handle, hasContainer, emptyHint };
}

/** 页面上下文函数：视频详情页读取文案、时间、作者与（可选）评论。 */
function extractVideoSnapshot({ includeComments, maxComments }) {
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

  const profileUrlOf = (href) => {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    if (!/(^|\.)tiktok\.com$/i.test(url.hostname)) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length !== 1 || !segments[0].startsWith('@')) return null;
    const handle = segments[0].slice(1);
    if (!/^[A-Za-z0-9._]{2,24}$/.test(handle)) return null;
    return `https://www.tiktok.com/@${handle.toLowerCase()}`;
  };

  const bodyText = (document.body?.innerText || '').toLowerCase();
  const unavailable = /video currently unavailable|couldn't find this video|video not available|this video is unavailable/.test(bodyText);

  const text = clean(
    document.querySelector('[data-e2e="browse-video-desc"]')?.innerText
      ?? document.querySelector('h1[data-e2e="browse-video-desc"]')?.innerText
      ?? document.querySelector('[data-e2e="video-desc"]')?.innerText
      ?? document.querySelector('h1')?.innerText,
    2000,
  );

  const authorNode = document.querySelector('[data-e2e="browse-username"]');
  const authorAnchor = (authorNode?.matches?.('a') ? authorNode : authorNode?.querySelector?.('a'))
    ?? document.querySelector('a[href*="/@"][data-e2e*="user"]')
    ?? null;
  const authorProfileUrl = profileUrlOf(authorAnchor?.getAttribute('href'));
  const authorName = clean(
    authorNode?.innerText ?? authorAnchor?.innerText,
    120,
  );

  // 发布时间：页面 date 元素 -> JSON-LD datePublished -> <time datetime>。
  let postedAt = clean(document.querySelector('[data-e2e="browse-video-date"]')?.innerText, 80);
  if (!postedAt) {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const parsed = JSON.parse(script.textContent || '');
        const queue = [parsed];
        while (queue.length > 0) {
          const node = queue.shift();
          if (!node || typeof node !== 'object') continue;
          if (typeof node.datePublished === 'string') {
            postedAt = node.datePublished;
            break;
          }
          for (const value of Object.values(node)) {
            if (value && typeof value === 'object') queue.push(value);
          }
        }
      } catch {
        // 忽略坏 JSON-LD。
      }
      if (postedAt) break;
    }
  }
  if (!postedAt) postedAt = document.querySelector('time[datetime]')?.getAttribute('datetime') ?? null;

  const comments = [];
  if (includeComments) {
    const seen = new Set();
    for (const node of document.querySelectorAll('[data-e2e="comment-level-1"]')) {
      const anchor = node.querySelector('a[href*="/@"]');
      const profileUrl = profileUrlOf(anchor?.getAttribute('href'));
      if (!profileUrl) continue;

      const nameEl = node.querySelector('[data-e2e="comment-username-1"]');
      const name = clean(nameEl?.innerText ?? anchor?.innerText, 80);

      let commentText = null;
      for (const paragraph of node.querySelectorAll('p, span[dir="auto"], div[dir="auto"]')) {
        const value = clean(paragraph.innerText, 1000);
        if (!value || value === name) continue;
        commentText = value;
        break;
      }
      if (!commentText) {
        const full = clean(node.innerText, 1000);
        if (full && full !== name) commentText = clean(full.replace(name || '', ''), 1000);
      }

      const key = `${profileUrl}|${commentText || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);

      comments.push({
        authorName: name,
        authorProfileUrl: profileUrl,
        text: commentText,
        postedAt: clean(
          node.querySelector('[data-e2e="comment-time-1"], time')?.innerText,
          60,
        ),
        url: location.href,
      });
      if (comments.length >= maxComments) break;
    }
  }

  return {
    text,
    postedAt,
    authorName,
    authorProfileUrl,
    comments,
    hasContainer: Boolean(
      document.querySelector('[data-e2e="browse-video-desc"], video, main'),
    ),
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

function mergeComments(existing, incoming, maxComments) {
  const seen = new Set(
    (Array.isArray(existing) ? existing : [])
      .map((comment) => `${comment.authorProfileUrl ?? ''}|${comment.text ?? ''}`),
  );
  const out = [...(Array.isArray(existing) ? existing : [])];
  let added = 0;
  for (const comment of Array.isArray(incoming) ? incoming : []) {
    if (out.length >= maxComments) break;
    const key = `${comment.authorProfileUrl ?? ''}|${comment.text ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(comment);
    added += 1;
  }
  return { comments: out.slice(0, maxComments), added };
}

async function collectUrls(page, ctx, { deadline, sdk }) {
  const urls = [];
  const seen = new Set();
  let snapshot = null;
  let idle = 0;

  for (let round = 0; round < MAX_SCROLL_ROUNDS && urls.length < URL_CAP; round += 1) {
    if (ctx.signal?.aborted) throw new sdk.AbortError();
    remainingMs(deadline, sdk);

    snapshot = await readSnapshot(page, extractGridSnapshot, undefined, ctx, sdk);
    for (const raw of Array.isArray(snapshot?.videoUrls) ? snapshot.videoUrls : []) {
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
    progress(ctx, Math.min(35, 15 + round * 2), `scrolling profile (${urls.length} videos)`);
  }

  return { urls, snapshot };
}

/** 读取单条视频；includeComments 时滚动评论区再合并评论。 */
async function readVideo(page, ctx, {
  url,
  includeComments,
  maxComments,
  deadline,
  sdk,
  accountRef,
  headless,
}) {
  await navigate(page, url, { ctx, deadline });
  await assertAccess(page, ctx, accountRef, headless);
  await waitForAny(page, ['[data-e2e="browse-video-desc"]', 'video', 'main'], ctx, VIDEO_WAIT_MS);

  let snapshot = await readSnapshot(
    page,
    extractVideoSnapshot,
    { includeComments, maxComments },
    ctx,
    sdk,
  );
  if (!includeComments || !snapshot) return snapshot;

  if (snapshot.comments.length < maxComments) {
    try {
      await ctx.sdk.abortable(
        page.waitForSelector('[data-e2e="comment-level-1"]', {
          state: 'attached',
          timeout: Math.min(remainingMs(deadline, sdk), COMMENT_WAIT_MS),
        }),
        ctx.signal,
      );
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
    }
  }

  let comments = snapshot.comments;
  for (let round = 0; round < COMMENT_SCROLL_ROUNDS && comments.length < maxComments; round += 1) {
    await ctx.sdk.abortable(
      page.evaluate(() => {
        const list = document.querySelector('[data-e2e="comment-list"]')
          ?? document.querySelector('[class*="DivCommentListContainer"]');
        if (list) list.scrollTop = list.scrollHeight;
        else window.scrollBy(0, Math.max(window.innerHeight * 1.2, 900));
      }),
      ctx.signal,
    );
    await sleepAbortable(ctx, COMMENT_SCROLL_WAIT_MS);

    const next = await readSnapshot(
      page,
      extractVideoSnapshot,
      { includeComments, maxComments },
      ctx,
      sdk,
    );
    if (!next) break;
    const merged = mergeComments(comments, next.comments, maxComments);
    comments = merged.comments;
    if (merged.added === 0) break;
  }

  return { ...snapshot, comments };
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
    log(ctx, 'info', `tiktok collect start target=${target.url} limit=${limit} xDays=${xDays}`);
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

    let urls = [target.url];
    let snapshot = null;
    let profileHint = null;

    if (target.kind === 'profile') {
      progress(ctx, 15, 'opening profile');
      await navigate(page, target.url, { ctx, deadline });
      await assertAccess(page, ctx, accountRef, headless);
      await waitForAny(page, ['[data-e2e="user-post-item"]', 'main'], ctx, CONTAINER_WAIT_MS);

      const collected = await collectUrls(page, ctx, { deadline, sdk });
      urls = collected.urls;
      snapshot = collected.snapshot;

      if (urls.length === 0 && snapshot && !snapshot.hasContainer && !snapshot.emptyHint) {
        throw new sdk.SkillError(
          'selector_timeout',
          'no TikTok video container found; the page markup may have changed or access is restricted',
        );
      }

      profileHint = {
        uid: target.handle,
        profileUrl: target.url,
        name: snapshot?.name ?? null,
        bio: snapshot?.bio ?? null,
      };
    }

    log(ctx, 'info', `found ${urls.length} video link(s) on ${target.url}`);
    progress(ctx, 40, 'reading video(s)');

    const collected = [];
    const openCap = target.kind === 'video' ? 1 : Math.min(urls.length, limit * 3, URL_CAP);
    let consecutiveOld = 0;

    for (let index = 0; index < openCap && collected.length < limit; index += 1) {
      if (signal?.aborted) throw new sdk.AbortError();
      remainingMs(deadline, sdk);

      const videoUrl = urls[index];
      const video = await readVideo(page, ctx, {
        url: videoUrl,
        includeComments,
        maxComments,
        deadline,
        sdk,
        accountRef,
        headless,
      });

      if (video?.unavailable) {
        skipped.push({ stage: 'video', target: videoUrl, reason: 'video_unavailable' });
        continue;
      }
      if (!video?.text && !video?.authorProfileUrl && !video?.postedAt) {
        skipped.push({ stage: 'video', target: videoUrl, reason: 'empty_video' });
        continue;
      }

      const postedAt = parsePostedAt(video.postedAt, now);
      if (isOutsideWindow(postedAt, xDays, now)) {
        skipped.push({ stage: 'video', target: videoUrl, reason: 'outside_window' });
        consecutiveOld += 1;
        if (consecutiveOld >= 3) {
          log(ctx, 'info', 'three consecutive videos outside xDays; stopping video scan');
          break;
        }
        continue;
      }
      consecutiveOld = 0;

      collected.push({
        url: videoUrl,
        text: video.text,
        postedAt: video.postedAt,
        authorName: video.authorName,
        authorProfileUrl: video.authorProfileUrl ?? (target.kind === 'profile' ? target.url : null),
        comments: video.comments,
      });

      if (target.kind === 'video' && !profileHint) {
        profileHint = {
          uid: target.handle,
          profileUrl: video.authorProfileUrl ?? target.url,
          name: video.authorName ?? null,
          bio: null,
        };
      }

      progress(
        ctx,
        Math.min(90, 40 + Math.round((collected.length / limit) * 50)),
        `collected ${collected.length} video(s)`,
      );

      if (index < openCap - 1) {
        const delay = VIDEO_DELAY_MIN_MS + Math.round(Math.random() * (VIDEO_DELAY_MAX_MS - VIDEO_DELAY_MIN_MS));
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
    for (const entry of skipped) result.skipped.push(entry);
    result.skipped.sort((a, b) => `${a.stage}|${a.target ?? ''}|${a.reason}`
      .localeCompare(`${b.stage}|${b.target ?? ''}|${b.reason}`));
    result.skipped = result.skipped.slice(0, 200);
    result.tookMs = Date.now() - startedAt;

    log(ctx, 'info', `tiktok collect done videos=${result.count} people=${result.peopleCount}`);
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
