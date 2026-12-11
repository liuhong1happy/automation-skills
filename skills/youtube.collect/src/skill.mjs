// skill: youtube.collect@0.1.0
//
// 只读采集 YouTube 频道或单条视频：
//   - 频道：打开 /videos 页，有界滚动收集视频 URL、标题与发布时间（相对时间）；
//     不在频道模式下逐条打开视频（includeComments 只适用于 target=video）；
//   - 视频：打开 watch 页读取标题、发布时间、频道，includeComments=true 时滚动
//     评论区读取前 N 条评论；
//   - 输出统一的 posts / people 形状，people[] 带 {type,text,url} 证据。
//
// 只读：不点赞、不评论、不订阅、不登录。同意页 / 年龄门 / 机器人验证抛 need_human。
// 0 条视频是有效结果（count=0）；找不到视频容器才是 selector_timeout。
//
// 错误码：url_not_allowed / invalid_params / page_load_timeout / selector_timeout /
//         browser_launch_failed / need_human。

import {
  InputError,
  SITE,
  channelKeyFromUrl,
  finalizeCollect,
  normalizeParams,
} from './params.mjs';

export const id = 'youtube.collect';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const CONTAINER_WAIT_MS = 15000;
const VIDEO_WAIT_MS = 15000;
const MAX_SCROLL_ROUNDS = 10;
const SCROLL_WAIT_MS = 1200;
const COMMENT_SCROLL_ROUNDS = 4;
const COMMENT_SCROLL_WAIT_MS = 900;
const ITEM_CAP = 200;
const IDLE_ROUNDS = 2;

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

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

/**
 * 同意页 / 年龄门 / 机器人验证检测。这些都是需要人工处理的状态，
 * 一律 need_human；公开视频不可用交给页面快照记 skipped。
 */
async function assertAccess(page, ctx, accountRef, headless) {
  const state = await ctx.sdk.abortable(
    page.evaluate(() => {
      const path = location.pathname;
      const text = (document.body?.innerText || '').slice(0, 4000).toLowerCase();
      const consent = path === '/consent' || /before you continue to youtube/.test(text);
      const bot = /sign in to confirm you.?re not a bot|confirm you.?re not a bot|verify you.?re not a bot/.test(text);
      const age = /sign in to confirm your age|age-restricted|this video may be inappropriate/.test(text);
      return { consent, bot, age };
    }),
    ctx.signal,
  );

  if (state.consent) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `YouTube is showing a consent page for account ${accountRef}; `
        + `accept it once in the persistent profile${headless ? ' (rerun with headless=false)' : ''}`,
    );
  }
  if (state.bot || state.age) {
    throw new ctx.sdk.SkillError(
      'need_human',
      'YouTube requires a sign-in / age confirmation; complete it manually in the persistent profile',
    );
  }
}

/** 页面上下文函数：频道 /videos 页滚动阶段收集视频卡片。 */
function extractChannelSnapshot() {
  const clean = (value, max) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return text.length > max ? text.slice(0, max) : text;
  };

  const videoUrlOf = (href) => {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return null;
    if (url.pathname === '/watch' || url.pathname === '/watch/') {
      const id = url.searchParams.get('v');
      if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
      return `https://www.youtube.com/watch?v=${id}`;
    }
    const short = url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})$/);
    if (short) return `https://www.youtube.com/watch?v=${short[1]}`;
    return null;
  };

  const timeOf = (container) => {
    for (const span of container.querySelectorAll('#metadata-line span, .inline-metadata-item')) {
      const text = clean(span.innerText, 80);
      if (text && /(ago|yesterday|today|premiere|stream)/i.test(text)) return text;
    }
    const line = clean(container.querySelector('#metadata-line')?.innerText, 200);
    if (line) {
      for (const part of line.split('•')) {
        const candidate = clean(part, 80);
        if (candidate && /(ago|yesterday|today|premiere|stream)/i.test(candidate)) return candidate;
      }
    }
    return null;
  };

  const items = [];
  const containers = document.querySelectorAll(
    'ytd-rich-item-renderer, ytd-grid-video-renderer, ytd-video-renderer, yt-lockup-view-model',
  );
  const seenContainers = new Set();
  for (const container of containers) {
    if (seenContainers.has(container)) continue;
    seenContainers.add(container);

    let url = null;
    let text = null;
    for (const anchor of container.querySelectorAll(
      'a#video-title-link, a#video-title, a#thumbnail[href*="/watch?v="], a[href*="/watch?v="]',
    )) {
      const candidate = videoUrlOf(anchor.getAttribute('href'));
      if (!candidate) continue;
      url = candidate;
      text = clean(anchor.getAttribute('title'), 300) ?? clean(anchor.innerText, 300);
      break;
    }
    if (!url) continue;
    if (!text) text = clean(container.querySelector('#video-title')?.innerText, 300);
    items.push({ url, text, postedAt: timeOf(container) });
  }

  // 改版兜底：只取 watch 链接，抽不到标题也给 null，不臆造。
  if (items.length === 0) {
    for (const anchor of document.querySelectorAll('a[href*="/watch?v="]')) {
      const url = videoUrlOf(anchor.getAttribute('href'));
      if (!url) continue;
      items.push({
        url,
        text: clean(anchor.getAttribute('title'), 300) ?? clean(anchor.innerText, 300),
        postedAt: null,
      });
    }
  }

  const seen = new Set();
  const uniqueItems = [];
  for (const item of items) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    uniqueItems.push(item);
    if (uniqueItems.length >= 400) break;
  }

  const body = (document.body?.innerText || '').toLowerCase();
  const emptyHint = /no videos|this channel has no videos|no content/.test(body);
  const unavailable = /this channel doesn.?t exist|channel not found|channel is not available/.test(body);

  const name = clean(
    document.querySelector('#channel-name a, ytd-channel-name a, #text.ytd-channel-name')?.innerText,
    120,
  )
    ?? clean(document.querySelector('h1')?.innerText, 120)
    ?? clean(document.querySelector('meta[property="og:title"]')?.getAttribute('content')?.replace(/ - YouTube$/i, ''), 120);
  const bio = clean(
    document.querySelector('#description')?.innerText
      ?? document.querySelector('meta[property="og:description"]')?.getAttribute('content'),
    500,
  );

  return {
    items: uniqueItems,
    name,
    bio,
    hasContainer: containers.length > 0 || uniqueItems.length > 0,
    emptyHint,
    unavailable,
  };
}

/** 页面上下文函数：watch 页读取标题、频道、发布时间与（可选）评论。 */
function extractWatchSnapshot({ includeComments, maxComments }) {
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

  const channelUrlOf = (href) => {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length === 0) return null;
    if (segments[0].startsWith('@') && segments.length <= 2) {
      const handle = segments[0].slice(1);
      if (!/^[A-Za-z0-9._-]{3,30}$/.test(handle)) return null;
      return `https://www.youtube.com/@${handle.toLowerCase()}`;
    }
    if (segments[0] === 'channel' && segments[1] && /^UC[A-Za-z0-9_-]{10,30}$/.test(segments[1])) {
      return `https://www.youtube.com/channel/${segments[1]}`;
    }
    if ((segments[0] === 'c' || segments[0] === 'user') && segments[1]
      && /^[A-Za-z0-9._-]{2,100}$/.test(segments[1])) {
      return `https://www.youtube.com/${segments[0]}/${segments[1].toLowerCase()}`;
    }
    return null;
  };

  const bodyText = (document.body?.innerText || '').toLowerCase();
  const unavailable = /this video isn.?t available anymore|video unavailable|this video is private|this video is unavailable/.test(bodyText);
  const commentsDisabled = /comments are turned off|comments are disabled/.test(bodyText);

  // JSON-LD VideoObject 是标题/日期/频道的稳定兜底。
  let ld = null;
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const parsed = JSON.parse(script.textContent || '');
      const queue = [parsed];
      while (queue.length > 0) {
        const node = queue.shift();
        if (!node || typeof node !== 'object') continue;
        const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
        if (types.includes('VideoObject')) {
          ld = node;
          break;
        }
        for (const value of Object.values(node)) {
          if (value && typeof value === 'object') queue.push(value);
        }
      }
    } catch {
      // 忽略坏 JSON-LD。
    }
    if (ld) break;
  }

  const title = clean(
    document.querySelector('h1.ytd-watch-metadata #title, ytd-watch-metadata #title, #title h1')?.innerText
      ?? document.querySelector('meta[name="title"]')?.getAttribute('content')
      ?? ld?.name,
    2000,
  );

  const authorAnchor = document.querySelector(
    '#owner #channel-name a, ytd-channel-name a, #channel-name a, #owner a[href^="/@"]',
  );
  const authorProfileUrl = channelUrlOf(authorAnchor?.getAttribute('href'))
    ?? channelUrlOf(ld?.author?.url);
  const authorName = clean(
    authorAnchor?.innerText ?? ld?.author?.name,
    120,
  );

  // #info-strings 里同时有播放量和日期，按文案特征挑日期那一条。
  const infoTexts = [...document.querySelectorAll('#info-strings yt-formatted-string, #info-strings span')]
    .map((element) => clean(element.innerText, 120))
    .filter(Boolean);
  const infoDate = infoTexts.find(
    (text) => /\b(ago|yesterday|today|premiered|streamed)\b/i.test(text) || /\b\d{4}\b/.test(text),
  ) ?? null;

  const postedAt = clean(
    document.querySelector('meta[itemprop="datePublished"]')?.getAttribute('content')
      ?? ld?.datePublished
      ?? infoDate
      ?? document.querySelector('time[datetime]')?.getAttribute('datetime'),
    120,
  );

  const videoUrl = location.pathname === '/watch'
    ? `https://www.youtube.com/watch?v=${new URL(location.href).searchParams.get('v') ?? ''}`
    : location.href;

  const comments = [];
  if (includeComments && !commentsDisabled) {
    const seen = new Set();
    for (const node of document.querySelectorAll('ytd-comment-thread-renderer')) {
      const authorEl = node.querySelector('#author-text, a#author-text');
      const anchor = authorEl?.matches?.('a') ? authorEl : authorEl?.querySelector?.('a')
        ?? node.querySelector('#author-text a, a#author-text');
      const profileUrl = channelUrlOf(anchor?.getAttribute('href'));
      const name = clean(authorEl?.innerText ?? anchor?.innerText, 80);
      const text = clean(node.querySelector('#content-text')?.innerText, 1000);
      if (!profileUrl && !name && !text) continue;

      const key = `${profileUrl ?? ''}|${name ?? ''}|${text ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);

      comments.push({
        authorName: name,
        authorProfileUrl: profileUrl,
        text,
        postedAt: clean(node.querySelector('#published-time-text')?.innerText, 60),
        url: videoUrl,
      });
      if (comments.length >= maxComments) break;
    }
  }

  return {
    title,
    postedAt,
    authorName,
    authorProfileUrl,
    comments,
    commentsDisabled,
    hasContainer: Boolean(document.querySelector('ytd-watch-metadata, #player, video')),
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

function mergeItems(existing, incoming) {
  const index = new Map(existing.map((item) => [item.url, item]));
  let added = 0;
  for (const item of Array.isArray(incoming) ? incoming : []) {
    if (!item?.url) continue;
    const previous = index.get(item.url);
    if (!previous) {
      const copy = { ...item };
      existing.push(copy);
      index.set(item.url, copy);
      added += 1;
      continue;
    }
    if (!previous.text && item.text) previous.text = item.text;
    if (!previous.postedAt && item.postedAt) previous.postedAt = item.postedAt;
  }
  return added;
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

/** 频道页有界滚动，合并视频卡片。 */
async function collectChannelItems(page, ctx, { deadline, sdk }) {
  const items = [];
  let snapshot = null;
  let idle = 0;

  for (let round = 0; round < MAX_SCROLL_ROUNDS && items.length < ITEM_CAP; round += 1) {
    if (ctx.signal?.aborted) throw new sdk.AbortError();
    remainingMs(deadline, sdk);

    snapshot = await readSnapshot(page, extractChannelSnapshot, undefined, ctx, sdk);
    if (snapshot?.unavailable) break;
    mergeItems(items, snapshot?.items);
    if (items.length >= ITEM_CAP) break;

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
    progress(ctx, Math.min(55, 20 + round * 3), `scrolling channel (${items.length} videos)`);
  }

  return { items: items.slice(0, ITEM_CAP), snapshot };
}

/** 打开单条视频；includeComments 时滚动评论区并合并评论。 */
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
  await waitForAny(page, ['ytd-watch-metadata', '#player', 'video'], ctx, VIDEO_WAIT_MS);

  let snapshot = await readSnapshot(
    page,
    extractWatchSnapshot,
    { includeComments, maxComments },
    ctx,
    sdk,
  );
  if (!includeComments || !snapshot || snapshot.commentsDisabled) return snapshot;

  await ctx.sdk.abortable(
    page.evaluate(() => {
      const comments = document.querySelector('#comments');
      if (comments) comments.scrollIntoView({ block: 'start' });
      else window.scrollBy(0, Math.max(window.innerHeight * 2, 1400));
    }),
    ctx.signal,
  );
  await sleepAbortable(ctx, SCROLL_WAIT_MS);

  let comments = snapshot.comments;
  for (let round = 0; round < COMMENT_SCROLL_ROUNDS && comments.length < maxComments; round += 1) {
    const next = await readSnapshot(
      page,
      extractWatchSnapshot,
      { includeComments, maxComments },
      ctx,
      sdk,
    );
    if (!next) break;
    const merged = mergeComments(comments, next.comments, maxComments);
    comments = merged.comments;
    if (merged.added === 0) break;

    await ctx.sdk.abortable(
      page.evaluate(() => {
        window.scrollBy(0, Math.max(window.innerHeight * 1.2, 900));
      }),
      ctx.signal,
    );
    await sleepAbortable(ctx, COMMENT_SCROLL_WAIT_MS);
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
    log(ctx, 'info', `youtube collect start target=${target.url} kind=${target.kind} limit=${limit}`);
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

    let posts = [];
    let profileHint = null;

    if (target.kind === 'channel') {
      const channelUrl = target.videosUrl ?? `${target.url}/videos`;
      progress(ctx, 15, 'opening channel');
      await navigate(page, channelUrl, { ctx, deadline });
      await assertAccess(page, ctx, accountRef, headless);
      await waitForAny(
        page,
        ['ytd-rich-item-renderer', 'ytd-grid-video-renderer', 'a#video-title-link', 'main'],
        ctx,
        CONTAINER_WAIT_MS,
      );

      const { items, snapshot } = await collectChannelItems(page, ctx, { deadline, sdk });
      if (snapshot?.unavailable) {
        skipped.push({ stage: 'channel', target: target.url, reason: 'channel_unavailable' });
      }
      if (!snapshot?.unavailable && items.length === 0 && snapshot
        && !snapshot.hasContainer && !snapshot.emptyHint) {
        throw new sdk.SkillError(
          'selector_timeout',
          'no YouTube video container found; the page markup may have changed or access is restricted',
        );
      }

      profileHint = {
        uid: target.handle,
        profileUrl: target.url,
        name: snapshot?.name ?? null,
        bio: snapshot?.bio ?? null,
      };

      posts = items.map((item) => ({
        url: item.url,
        text: item.text,
        postedAt: item.postedAt,
        authorUid: target.handle,
        authorName: snapshot?.name ?? null,
        authorProfileUrl: target.url,
      }));

      if (includeComments) {
        skipped.push({
          stage: 'comments',
          target: target.url,
          reason: 'comments_require_video_target',
        });
      }

      progress(ctx, 65, `found ${items.length} video(s)`);
    } else {
      progress(ctx, 25, 'opening video');
      const video = await readVideo(page, ctx, {
        url: target.url,
        includeComments,
        maxComments,
        deadline,
        sdk,
        accountRef,
        headless,
      });

      if (video?.unavailable) {
        skipped.push({ stage: 'video', target: target.url, reason: 'video_unavailable' });
      } else if (video?.commentsDisabled && includeComments) {
        skipped.push({ stage: 'comments', target: target.url, reason: 'comments_disabled' });
      } else if (!video?.title && !video?.authorProfileUrl && !video?.postedAt) {
        skipped.push({ stage: 'video', target: target.url, reason: 'empty_video' });
      } else {
        const authorProfileUrl = video.authorProfileUrl ?? null;
        posts = [{
          url: target.url,
          text: video.title,
          postedAt: video.postedAt,
          authorUid: authorProfileUrl ? channelKeyFromUrl(authorProfileUrl) : null,
          authorName: video.authorName,
          authorProfileUrl,
          comments: video.comments,
        }];
        profileHint = (authorProfileUrl || video.authorName)
          ? {
            uid: authorProfileUrl ? channelKeyFromUrl(authorProfileUrl) : null,
            profileUrl: authorProfileUrl,
            name: video.authorName ?? null,
            bio: null,
          }
          : null;
      }
      progress(ctx, 85, 'video read');
    }

    const result = finalizeCollect({
      site: SITE,
      accountRef,
      target,
      profileHint,
      posts,
      limit,
      xDays,
      includeComments: includeComments && target.kind === 'video',
      maxComments,
      now,
    });
    for (const entry of skipped) result.skipped.push(entry);
    result.skipped.sort((a, b) => `${a.stage}|${a.target ?? ''}|${a.reason}`
      .localeCompare(`${b.stage}|${b.target ?? ''}|${b.reason}`));
    result.skipped = result.skipped.slice(0, 200);
    result.tookMs = Date.now() - startedAt;

    log(ctx, 'info', `youtube collect done videos=${result.count} people=${result.peopleCount}`);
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
