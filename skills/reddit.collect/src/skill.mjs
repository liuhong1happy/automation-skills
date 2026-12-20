// skill: reddit.collect@0.1.0
//
// 只读采集 Reddit 公开帖子与评论：
//   - 用持久 Chrome profile（默认 reddit-main）打开 www.reddit.com，在页面上下文用
//     fetch 读取公开 JSON（new.json / search.json / comments/<id>.json），保留正常
//     浏览器会话；JSON 不可用时回退 old.reddit DOM 解析。
//   - 只做导航 / 滚动 / 读取可见 DOM 或公开 JSON：不发帖、不评论、不回复、不投票、
//     不私信、不加入任何版块，代码里没有任何点击提交/评论/回复/投票按钮的逻辑。
//   - 请求间隔 1–2 秒；429/503 退避重试最多 2 次后抛 rate_limited；登录墙 / 验证码 /
//     访问拦截等待后仍存在抛 need_human，不绕过。
//   - 0 条结果返回 count=0（不是错误）；失败一律 throw。
//
// 错误码：invalid_params / url_not_allowed / page_load_timeout / rate_limited /
//         need_human / browser_launch_failed / selector_timeout。

import {
  MAX_LISTING_PAGES,
  ParamError,
  SKIPPED_LIMIT,
  SITE,
  SITE_ORIGIN,
  blockedMessage,
  buildCollectResult,
  buildCommentsUrl,
  buildNewListingUrl,
  buildOldListingUrl,
  buildOldPostUrl,
  buildSearchUrl,
  detectBlockedContent,
  extractPostFromCommentsPayload,
  isCreatedWithinWindow,
  mapRedditPost,
  normalizeDomComment,
  normalizeDomPost,
  normalizeParams,
  parseCommentsPayload,
  parseListingPayload,
} from './lib.mjs';

// 解析函数同时从入口导出，便于单测在不启动 Chrome 的情况下覆盖。
export {
  buildCommentsUrl,
  buildNewListingUrl,
  buildOldListingUrl,
  buildOldPostUrl,
  buildSearchUrl,
  detectBlockedContent,
  filterPostsByWindow,
  flattenCommentTree,
  isCreatedWithinWindow,
  mapRedditComment,
  mapRedditPost,
  matchKeywords,
  normalizeAuthor,
  normalizeParams,
  normalizeSubredditName,
  parseCommentsPayload,
  parseListingPayload,
  parseRedditUrl,
  selectPostsFromRaw,
} from './lib.mjs';

export const id = 'reddit.collect';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const REQUEST_DELAY_MIN_MS = 1000;
const REQUEST_DELAY_MAX_MS = 2000;
const BLOCK_WAIT_MS = 2000;
const NETWORK_RETRY_WAIT_MS = 2000;
const RATE_BACKOFF_MS = Object.freeze([3000, 6000]);
const DEADLINE_RESERVE_MS = 2000;
const IN_PAGE_FETCH_TIMEOUT_MS = 30000;

/** 预算用尽：由外层循环捕获并转成 truncated=true 的部分结果。 */
class BudgetExhausted extends Error {
  constructor() {
    super('budget exhausted');
    this.name = 'BudgetExhausted';
  }
}

function isAbortError(sdk, error) {
  return (typeof sdk.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function asSkillError(sdk, error) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  if (isAbortError(sdk, error)) return error;
  if (error?.name === 'SkillError' || error instanceof sdk.SkillError) return error;
  if (error instanceof BudgetExhausted) return new sdk.SkillError('page_load_timeout', 'run timed out');
  return new sdk.SkillError('page_load_timeout', error?.message ?? String(error));
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响采集。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress(pct, note);
  } catch {
    // 进度上报失败不影响采集。
  }
}

function remainingMs(deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new BudgetExhausted();
  return left;
}

function hasBudget(deadline) {
  return Date.now() < deadline - DEADLINE_RESERVE_MS;
}

async function sleepAbortable(runtime, ms) {
  await runtime.sdk.abortable(runtime.sdk.sleep(ms), runtime.signal);
}

/* ------------------------------------------------------------------ */
/* 页面上下文执行的自包含函数（不能引用模块变量）                        */
/* ------------------------------------------------------------------ */

/** 在页面上下文 fetch 公开 JSON（同源 www.reddit.com，携带正常浏览器会话）。 */
async function fetchJsonInPage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: {
        accept: 'application/json, text/html;q=0.9, */*;q=0.8',
      },
      signal: controller.signal,
    });
    const text = await response.text();
    return {
      status: response.status,
      ok: response.ok,
      url: response.url || url,
      contentType: response.headers.get('content-type') || '',
      text,
    };
  } catch (error) {
    const aborted = error && error.name === 'AbortError';
    return {
      status: 0,
      ok: false,
      url,
      contentType: '',
      text: '',
      timedOut: aborted,
      networkError: String(error?.message ?? error),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 检测当前页面是否停在登录墙/验证码/访问拦截页。 */
function checkPageAccessInPage() {
  const path = location.pathname || '';
  const text = (document.body?.innerText || '').slice(0, 6000).toLowerCase();
  if (/^\/(?:login|account\/login|register)/.test(path)) return { blocked: true, kind: 'login' };
  if (/whoa there, pardner|you have been blocked|request blocked|blocked by reddit|access denied|your request has been blocked/.test(text)) {
    return { blocked: true, kind: 'blocked' };
  }
  if (/verify you are human|are you a robot|i am not a robot|recaptcha|hcaptcha|enter the characters you see|captcha/.test(text)) {
    return { blocked: true, kind: 'captcha' };
  }
  if (/please log in to continue|log in to continue|sign in to continue|you must be logged in|login required|sign in to reddit/.test(text)) {
    return { blocked: true, kind: 'login' };
  }
  return { blocked: false, kind: null };
}

/**
 * 读取 old.reddit / new reddit 列表页 DOM（只读查询，不点击任何按钮）。
 * 返回 { posts:[{name,id,subreddit,title,selftext,author,created_utc,score,num_comments,permalink}],
 *        hasListingDom, emptyHint, blocked, blockKind }。
 */
function extractListingDom() {
  const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
  const textOf = (el) => clean(el ? (el.innerText || el.textContent || '') : '');
  const bodyText = (document.body?.innerText || '').slice(0, 6000).toLowerCase();
  const path = location.pathname || '';
  let blockKind = null;
  if (/^\/(?:login|account\/login|register)/.test(path)) blockKind = 'login';
  else if (/whoa there, pardner|you have been blocked|request blocked|blocked by reddit|access denied|your request has been blocked/.test(bodyText)) blockKind = 'blocked';
  else if (/verify you are human|are you a robot|i am not a robot|recaptcha|hcaptcha|enter the characters you see|captcha/.test(bodyText)) blockKind = 'captcha';
  else if (/please log in to continue|log in to continue|sign in to continue|you must be logged in|login required|sign in to reddit/.test(bodyText)) blockKind = 'login';

  const emptyHint = /there doesn't seem to be anything here|no posts \(yet\)|be the first to post|no results|nothing here/.test(bodyText);
  const parseTime = (raw) => {
    if (raw === null || raw === undefined || raw === '') return null;
    const text = String(raw).trim();
    if (/^\d+$/.test(text)) {
      const n = Number(text);
      return n > 1e12 ? Math.floor(n / 1000) : n;
    }
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  };
  const toNumberOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(String(value).replace(/[^\d.-]/g, ''));
    return Number.isFinite(n) ? n : null;
  };

  const posts = [];
  const seen = new Set();
  const pushPost = (post) => {
    if (!post) return;
    const key = post.name || post.permalink || post.id;
    if (!key || seen.has(key)) return;
    if (!post.id && !post.name && !post.permalink) return;
    seen.add(key);
    posts.push(post);
  };

  // 1) old.reddit：div.thing[data-fullname^="t3_"]
  for (const el of document.querySelectorAll('.thing[data-fullname^="t3_" i]')) {
    const fullname = el.getAttribute('data-fullname');
    if (!fullname || !/^t3_/i.test(fullname)) continue;
    const titleEl = el.querySelector('a.title, .title a, a[data-event-action="title"]');
    const selftextEl = el.querySelector('.expando .md, .usertext-body .md, .selftext');
    const timeEl = el.querySelector('time[datetime]');
    const bestEl = el.querySelector('.score.unvoted, .score.likes, .score.dislikes');
    const rawTime = el.getAttribute('data-timestamp')
      ?? timeEl?.getAttribute('datetime')
      ?? null;
    const scoreAttr = el.getAttribute('data-score');
    const commentAttr = el.getAttribute('data-comments-count');
    pushPost({
      name: fullname,
      id: fullname.replace(/^t3_/i, ''),
      subreddit: el.getAttribute('data-subreddit') || null,
      title: textOf(titleEl),
      selftext: selftextEl ? (selftextEl.innerText || selftextEl.textContent || '') : '',
      author: el.getAttribute('data-author') || null,
      created_utc: parseTime(rawTime),
      score: toNumberOrNull(scoreAttr ?? bestEl?.getAttribute('title')),
      num_comments: toNumberOrNull(commentAttr),
      permalink: el.getAttribute('data-permalink') || titleEl?.getAttribute('href') || null,
    });
  }

  // 2) new reddit：shreddit-post / article[data-testid="post-container"]
  if (posts.length === 0) {
    for (const el of document.querySelectorAll('shreddit-post, article[data-testid="post-container"]')) {
      const permalink = el.getAttribute('permalink')
        || el.querySelector('a[slot="full-post-link"], a[href*="/comments/"]')?.getAttribute('href')
        || null;
      const linkMatch = typeof permalink === 'string' ? permalink.match(/\/comments\/([A-Za-z0-9]+)/) : null;
      const attrId = el.getAttribute('fullname')
        || (el.getAttribute('id') && /^t3_/i.test(el.getAttribute('id')) ? el.getAttribute('id') : null);
      const fullname = attrId && /^t3_/i.test(attrId)
        ? attrId
        : (linkMatch ? `t3_${linkMatch[1]}` : null);
      if (!fullname) continue;
      const titleEl = el.querySelector('[slot="title"], h1, h2, h3');
      const bodyEl = el.querySelector('[slot="text-body"], [data-testid="post-content"], .md');
      const timeEl = el.querySelector('time[datetime]');
      const sub = el.getAttribute('subreddit-prefixed-name') || el.getAttribute('subreddit');
      const author = el.getAttribute('author')
        || (el.querySelector('a[href^="/user/"]')?.textContent || '').replace(/^u\//i, '')
        || null;
      const createdRaw = el.getAttribute('created-timestamp')
        ?? el.getAttribute('created')
        ?? timeEl?.getAttribute('datetime')
        ?? null;
      pushPost({
        name: fullname,
        id: fullname.replace(/^t3_/i, ''),
        subreddit: sub ? sub.replace(/^r\//i, '') : null,
        title: el.getAttribute('post-title') || textOf(titleEl),
        selftext: bodyEl ? (bodyEl.innerText || bodyEl.textContent || '') : '',
        author,
        created_utc: parseTime(createdRaw),
        score: toNumberOrNull(el.getAttribute('score')),
        num_comments: toNumberOrNull(el.getAttribute('comment-count')),
        permalink,
      });
    }
  }

  const hasListingDom = Boolean(document.querySelector(
    '.thing[data-fullname^="t3_" i], shreddit-post, article[data-testid="post-container"], '
    + '#siteTable, .listing-page, .search-result-listing, shreddit-feed, [data-testid="search-results"]',
  ));
  return { posts, hasListingDom, emptyHint, blocked: Boolean(blockKind), blockKind };
}

/**
 * 读取 old.reddit / new reddit 帖子页评论区 DOM（只读查询）。
 * depth：0 为一级评论，回复逐层 +1。
 */
function extractCommentsDom() {
  const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
  const textOf = (el) => clean(el ? (el.innerText || el.textContent || '') : '');
  const bodyText = (document.body?.innerText || '').slice(0, 6000).toLowerCase();
  const path = location.pathname || '';
  let blockKind = null;
  if (/^\/(?:login|account\/login|register)/.test(path)) blockKind = 'login';
  else if (/whoa there, pardner|you have been blocked|request blocked|blocked by reddit|access denied|your request has been blocked/.test(bodyText)) blockKind = 'blocked';
  else if (/verify you are human|are you a robot|i am not a robot|recaptcha|hcaptcha|enter the characters you see|captcha/.test(bodyText)) blockKind = 'captcha';
  else if (/please log in to continue|log in to continue|sign in to continue|you must be logged in|login required|sign in to reddit/.test(bodyText)) blockKind = 'login';

  const emptyHint = /no comments yet|be the first to share what you think|there are no comments|no comments/.test(bodyText);
  const parseTime = (raw) => {
    if (raw === null || raw === undefined || raw === '') return null;
    const text = String(raw).trim();
    if (/^\d+$/.test(text)) {
      const n = Number(text);
      return n > 1e12 ? Math.floor(n / 1000) : n;
    }
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  };
  const toNumberOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(String(value).replace(/[^\d.-]/g, ''));
    return Number.isFinite(n) ? n : null;
  };

  const postEl = document.querySelector('.thing[data-fullname^="t3_" i]');
  const postFullname = postEl?.getAttribute('data-fullname') || null;
  const comments = [];
  const seen = new Set();
  const pushComment = (comment) => {
    if (!comment || !comment.id) return;
    if (seen.has(comment.id)) return;
    seen.add(comment.id);
    comments.push(comment);
  };

  // 1) old.reddit：.commentarea .thing.comment[data-fullname^="t1_"]
  for (const el of document.querySelectorAll('.commentarea .thing.comment[data-fullname^="t1_" i], .thing.comment[data-fullname^="t1_" i]')) {
    const fullname = el.getAttribute('data-fullname');
    if (!fullname || !/^t1_/i.test(fullname)) continue;
    let depth = 0;
    let ancestor = el.parentElement;
    while (ancestor) {
      if (ancestor.matches && ancestor.matches('.thing.comment[data-fullname^="t1_" i]')) depth += 1;
      ancestor = ancestor.parentElement;
    }
    let parentId = el.getAttribute('data-parentid') || null;
    if (!parentId) {
      let parentAncestor = el.parentElement;
      while (parentAncestor) {
        if (parentAncestor.matches && parentAncestor.matches('.thing.comment[data-fullname^="t1_" i]')) {
          parentId = parentAncestor.getAttribute('data-fullname');
          break;
        }
        parentAncestor = parentAncestor.parentElement;
      }
      if (!parentId) parentId = postFullname;
    }
    const bodyEl = el.querySelector('.usertext-body .md, .usertext-body, .md');
    const timeEl = el.querySelector('time[datetime]');
    const scoreEl = el.querySelector('.score.unvoted, .score.likes, .score.dislikes');
    const rawTime = timeEl?.getAttribute('datetime') ?? el.getAttribute('data-timestamp') ?? null;
    pushComment({
      id: fullname,
      author: el.getAttribute('data-author') || null,
      body: bodyEl ? textOf(bodyEl) : '',
      created_utc: parseTime(rawTime),
      score: toNumberOrNull(el.getAttribute('data-score') ?? scoreEl?.getAttribute('title') ?? textOf(scoreEl)),
      permalink: el.getAttribute('data-permalink') || null,
      parentId,
      depth,
    });
  }

  // 2) new reddit：shreddit-comment
  if (comments.length === 0) {
    for (const el of document.querySelectorAll('shreddit-comment')) {
      const thingId = el.getAttribute('thing-id') || el.getAttribute('id');
      if (!thingId) continue;
      const id = /^t1_/i.test(thingId) ? thingId : `t1_${thingId}`;
      const bodyEl = el.querySelector('[slot="comment"], [data-testid="comment"]');
      const timeEl = el.querySelector('time[datetime]');
      const depthAttr = Number(el.getAttribute('depth'));
      pushComment({
        id,
        author: el.getAttribute('author') || null,
        body: bodyEl ? textOf(bodyEl) : '',
        created_utc: parseTime(el.getAttribute('created') ?? timeEl?.getAttribute('datetime') ?? null),
        score: toNumberOrNull(el.getAttribute('score')),
        permalink: el.getAttribute('permalink') || null,
        parentId: el.getAttribute('parent-id') || postFullname,
        depth: Number.isFinite(depthAttr) ? Math.max(0, depthAttr) : 0,
      });
    }
  }

  const hasCommentDom = Boolean(document.querySelector(
    '.commentarea, .thing.comment[data-fullname^="t1_" i], shreddit-comment, #comment-tree, [data-testid="comment"]',
  ));
  return { comments, hasCommentDom, emptyHint, blocked: Boolean(blockKind), blockKind };
}

/* ------------------------------------------------------------------ */
/* 浏览器请求与错误处理                                                 */
/* ------------------------------------------------------------------ */

async function assertPageAccess(page, runtime) {
  const access = await runtime.sdk.abortable(page.evaluate(checkPageAccessInPage), runtime.signal);
  if (access && access.blocked) {
    throw new runtime.sdk.SkillError('need_human', blockedMessage(access.kind));
  }
}

async function gotoPage(page, url, runtime, label = 'page') {
  let response;
  try {
    response = await runtime.sdk.abortable(
      page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remainingMs(runtime.deadline), NAV_TIMEOUT_MAX),
      }),
      runtime.signal,
    );
  } catch (error) {
    if (isAbortError(runtime.sdk, error)) throw error;
    if (error instanceof BudgetExhausted || error?.name === 'SkillError') throw error;
    throw new runtime.sdk.SkillError('page_load_timeout', `failed to open ${label}: ${error?.message ?? error}`);
  }
  if (response && typeof response.status === 'function') {
    const status = response.status();
    if (status === 404) return { status, notFound: true };
    if (status === 429 || status === 503) {
      throw new runtime.sdk.SkillError('rate_limited', `Reddit 返回 HTTP ${status}（${label}）`);
    }
    if (status === 401 || status === 403) {
      throw new runtime.sdk.SkillError('need_human', blockedMessage(status === 401 ? 'login' : 'blocked'));
    }
    if (status >= 400) {
      throw new runtime.sdk.SkillError('page_load_timeout', `page returned HTTP ${status}: ${label}`);
    }
  }
  await assertPageAccess(page, runtime);
  return { status: response?.status?.() ?? 0, notFound: false };
}

function isWwwRedditUrl(currentUrl) {
  return typeof currentUrl === 'string' && /^https:\/\/www\.reddit\.com(?::\d+)?\//i.test(currentUrl);
}

async function ensureRedditOrigin(page, runtime) {
  const current = typeof page.url === 'function' ? page.url() : '';
  if (isWwwRedditUrl(current)) return;
  await gotoPage(page, `${SITE_ORIGIN}/`, runtime, 'reddit home');
}

async function politeDelay(runtime) {
  const ms = REQUEST_DELAY_MIN_MS
    + Math.floor(Math.random() * (REQUEST_DELAY_MAX_MS - REQUEST_DELAY_MIN_MS + 1));
  if (Date.now() + ms > runtime.deadline - DEADLINE_RESERVE_MS) throw new BudgetExhausted();
  await sleepAbortable(runtime, ms);
}

/**
 * 请求一个 Reddit 公开 JSON URL（带节流与退避）。
 * 返回 { status, json, text, url, notFound?, forbidden?, html? }。
 * 429/503 退避重试最多 2 次后抛 rate_limited；登录墙/验证码/拦截等待后抛 need_human。
 */
async function fetchReddit(page, url, runtime) {
  const { sdk, signal } = runtime;
  let rateRetries = 0;
  let blockRetried = false;
  let networkRetried = false;

  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (runtime.state.requests > 0) await politeDelay(runtime);
    if (!hasBudget(runtime.deadline)) throw new BudgetExhausted();
    await ensureRedditOrigin(page, runtime);
    runtime.state.requests += 1;

    let res;
    try {
      res = await sdk.abortable(page.evaluate(fetchJsonInPage, url), signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      throw new sdk.SkillError('page_load_timeout', `reddit fetch failed: ${error?.message ?? error}`);
    }
    if (!res || typeof res !== 'object') {
      res = { status: 0, text: '', networkError: 'empty response' };
    }
    if (res.timedOut) {
      throw new sdk.SkillError('page_load_timeout', 'reddit request timed out');
    }
    if (res.networkError) {
      if (!networkRetried) {
        networkRetried = true;
        await sleepAbortable(runtime, NETWORK_RETRY_WAIT_MS);
        continue;
      }
      throw new sdk.SkillError('need_human', 'Reddit 网络访问不可达或被拦截，请人工检查网络/出口后重试');
    }

    const status = Number(res.status) || 0;
    const text = typeof res.text === 'string' ? res.text : '';
    const finalUrl = typeof res.url === 'string' && res.url ? res.url : url;
    const trimmed = text.trim();
    const looksJson = trimmed.startsWith('{') || trimmed.startsWith('[');

    if (!looksJson || status === 401 || status === 403) {
      const kind = detectBlockedContent(text, finalUrl);
      if (kind) {
        if (!blockRetried) {
          blockRetried = true;
          await sleepAbortable(runtime, BLOCK_WAIT_MS);
          continue;
        }
        throw new sdk.SkillError('need_human', blockedMessage(kind));
      }
      if (status === 401) {
        if (!blockRetried) {
          blockRetried = true;
          await sleepAbortable(runtime, BLOCK_WAIT_MS);
          continue;
        }
        throw new sdk.SkillError('need_human', blockedMessage('login'));
      }
    }

    if (status === 429 || status === 503) {
      if (rateRetries < 2) {
        await sleepAbortable(runtime, RATE_BACKOFF_MS[rateRetries]);
        rateRetries += 1;
        continue;
      }
      throw new sdk.SkillError('rate_limited', `Reddit 返回 HTTP ${status}，退避重试后仍被限流，请稍后重试`);
    }

    let json = null;
    let parsed = false;
    if (looksJson) {
      try {
        json = JSON.parse(text);
        parsed = true;
      } catch {
        parsed = false;
      }
    }

    if (status === 404) return { status, json, text, url: finalUrl, notFound: true };
    if (parsed) {
      if (status >= 400) {
        const errCode = Number(json?.error ?? json?.status ?? 0) || status;
        if (errCode === 403) return { status, json, text, url: finalUrl, forbidden: true };
        if (errCode === 404) return { status, json, text, url: finalUrl, notFound: true };
        if (errCode === 429 || errCode === 503) {
          if (rateRetries < 2) {
            await sleepAbortable(runtime, RATE_BACKOFF_MS[rateRetries]);
            rateRetries += 1;
            continue;
          }
          throw new sdk.SkillError('rate_limited', `Reddit 返回限流错误 ${errCode}，退避重试后仍失败`);
        }
        throw new sdk.SkillError('page_load_timeout', `Reddit 返回 HTTP ${status}`);
      }
      return { status, json, text, url: finalUrl };
    }

    if (status === 403) {
      throw new sdk.SkillError('need_human', blockedMessage('blocked'));
    }
    if (status >= 500) {
      throw new sdk.SkillError('page_load_timeout', `Reddit 返回 HTTP ${status}`);
    }
    if (status >= 400) {
      throw new sdk.SkillError('page_load_timeout', `Reddit 返回 HTTP ${status}`);
    }
    // 2xx 但响应不是 JSON：交给调用方决定是否回退 DOM。
    return { status, json: null, text, url: finalUrl, html: true };
  }
  throw new sdk.SkillError('rate_limited', 'Reddit 请求重试次数用尽');
}

/* ------------------------------------------------------------------ */
/* 采集流程                                                             */
/* ------------------------------------------------------------------ */

function addSubreddit(state, raw) {
  const name = typeof raw === 'string' ? raw.trim().replace(/^\/?r\//i, '') : '';
  if (!name) return;
  const key = name.toLowerCase();
  if (state.subredditKeys.has(key)) return;
  state.subredditKeys.add(key);
  state.subreddits.push(name);
}

function addSkipped(state, stage, target, reason) {
  if (state.skipped.length >= SKIPPED_LIMIT) return;
  const key = `${stage}|${target ?? ''}|${reason}`;
  if (state.skipKeys.has(key)) return;
  state.skipKeys.add(key);
  state.skipped.push({ stage, target: target ?? null, reason });
}

function appendComments(state, comments, postId) {
  for (const comment of comments) {
    if (!comment) continue;
    if (state.seenComments.has(comment.id)) continue;
    state.seenComments.add(comment.id);
    state.comments.push({ ...comment, postId: comment.postId ?? postId });
  }
}

function matchesPostFilters(post, params) {
  if (params.keywords.length > 0 && post.matchedKeywords.length === 0) return false;
  return true;
}

function addSelectedPost(state, post, params) {
  if (!post) return false;
  if (state.seenPosts.has(post.id)) return false;
  if (state.posts.length >= params.maxPosts) {
    state.truncated = true;
    return false;
  }
  state.seenPosts.add(post.id);
  state.posts.push(post);
  addSubreddit(state, post.subreddit);
  return true;
}

function rawPostCrudFilters(rawNode, params, runtime) {
  const data = rawNode?.data && typeof rawNode.data === 'object' ? rawNode.data : rawNode;
  if (!isCreatedWithinWindow(data?.created_utc, params.xDays, runtime.nowMs)) {
    return { ok: false, reason: 'outside_window' };
  }
  const post = mapRedditPost(rawNode, { keywords: params.keywords });
  if (!post) return { ok: false, reason: 'malformed' };
  if (!matchesPostFilters(post, params)) {
    addSkipped(runtime.state, 'post', post.id, 'keyword_mismatch');
    return { ok: false, reason: 'keyword_mismatch' };
  }
  return { ok: true, post };
}

async function collectSubredditViaDom(page, subreddit, params, runtime) {
  const url = buildOldListingUrl(subreddit, {
    keywords: params.keywords,
    sort: params.sort,
    xDays: params.xDays,
  });
  const nav = await gotoPage(page, url, runtime, 'old.reddit listing');
  if (nav.notFound) {
    addSkipped(runtime.state, 'subreddit', subreddit, 'not_found');
    return;
  }
  const snap = await runtime.sdk.abortable(page.evaluate(extractListingDom), runtime.signal);
  if (snap?.blocked) throw new runtime.sdk.SkillError('need_human', blockedMessage(snap.blockKind));
  if (!snap || !Array.isArray(snap.posts)) {
    throw new runtime.sdk.SkillError('selector_timeout', 'old.reddit 列表页读取失败');
  }
  if (snap.posts.length === 0) {
    if (snap.emptyHint || snap.hasListingDom) return;
    throw new runtime.sdk.SkillError('selector_timeout', 'old.reddit 列表页找不到帖子容器，可能页面结构变化');
  }
  for (const raw of snap.posts) {
    if (runtime.state.posts.length >= params.maxPosts) {
      runtime.state.truncated = true;
      break;
    }
    if (!isCreatedWithinWindow(raw.created_utc, params.xDays, runtime.nowMs)) continue;
    const post = normalizeDomPost(raw, { keywords: params.keywords });
    if (!post) continue;
    if (runtime.state.seenPosts.has(post.id)) continue;
    if (!matchesPostFilters(post, params)) {
      addSkipped(runtime.state, 'post', post.id, 'keyword_mismatch');
      continue;
    }
    addSelectedPost(runtime.state, post, params);
  }
}

async function collectSubreddit(page, subreddit, params, runtime) {
  const useSearch = params.keywords.length > 0 || params.sort === 'relevance';
  let after = null;
  let pages = 0;
  let stop = false;

  while (!stop && pages < MAX_LISTING_PAGES) {
    if (runtime.state.posts.length >= params.maxPosts) {
      runtime.state.truncated = true;
      break;
    }
    if (!hasBudget(runtime.deadline)) throw new BudgetExhausted();
    const url = useSearch
      ? buildSearchUrl(subreddit, {
        keywords: params.keywords,
        sort: params.sort,
        xDays: params.xDays,
        limit: 100,
        after,
      })
      : buildNewListingUrl(subreddit, { limit: 100, after });

    const res = await fetchReddit(page, url, runtime);
    pages += 1;
    if (res.notFound) {
      addSkipped(runtime.state, 'subreddit', subreddit, 'not_found');
      return;
    }
    if (res.forbidden) {
      addSkipped(runtime.state, 'subreddit', subreddit, 'forbidden_or_private');
      return;
    }
    if (!res.json) {
      // JSON 不可用（返回 HTML 等）：回退 old.reddit DOM 列表页。
      log(runtime.ctx, 'info', `reddit listing json unavailable for r/${subreddit}, falling back to old.reddit DOM`);
      await collectSubredditViaDom(page, subreddit, params, runtime);
      return;
    }

    const listing = parseListingPayload(res.json);
    if (listing.error) {
      addSkipped(runtime.state, 'subreddit', subreddit, 'listing_error');
      return;
    }

    let sawOlder = false;
    for (const rawNode of listing.rawPosts) {
      const data = rawNode?.data && typeof rawNode.data === 'object' ? rawNode.data : rawNode;
      const fullname = typeof data?.name === 'string' && /^t3_/i.test(data.name)
        ? `t3_${data.name.slice(3)}`
        : (typeof data?.id === 'string' ? `t3_${data.id}` : null);
      if (!fullname || runtime.state.seenPosts.has(fullname)) continue;
      if (!isCreatedWithinWindow(data?.created_utc, params.xDays, runtime.nowMs)) {
        sawOlder = true;
        continue;
      }
      if (runtime.state.posts.length >= params.maxPosts) {
        runtime.state.truncated = true;
        stop = true;
        break;
      }
      const post = mapRedditPost(rawNode, { keywords: params.keywords });
      if (!post) continue;
      if (!matchesPostFilters(post, params)) {
        addSkipped(runtime.state, 'post', post.id, 'keyword_mismatch');
        continue;
      }
      runtime.state.seenPosts.add(post.id);
      runtime.state.posts.push(post);
      addSubreddit(runtime.state, post.subreddit);
    }

    if (runtime.state.posts.length >= params.maxPosts) {
      if (listing.after || listing.rawCount >= 100) runtime.state.truncated = true;
      break;
    }
    if (!listing.after) {
      stop = true;
      break;
    }
    // 按时间倒序的列表（new / 搜索 sort=new）翻到时间窗外就停止。
    if (sawOlder && (!useSearch || params.sort === 'new')) {
      stop = true;
      break;
    }
    after = listing.after;
    if (pages >= MAX_LISTING_PAGES) {
      runtime.state.truncated = true;
      stop = true;
      break;
    }
    const pct = 20 + Math.min(60, Math.round((runtime.state.posts.length / params.maxPosts) * 60));
    progress(runtime.ctx, pct, `已采集 ${runtime.state.posts.length} 帖`);
  }
}

async function fetchPostPageViaDom(page, target, runtime) {
  const postId = String(target.postId ?? target.fullname ?? '').replace(/^t3_/i, '');
  const url = buildOldPostUrl(postId, target.subreddit);
  const nav = await gotoPage(page, url, runtime, 'old.reddit post');
  if (nav.notFound) return { notFound: true };
  const postSnap = await runtime.sdk.abortable(page.evaluate(extractListingDom), runtime.signal);
  if (postSnap?.blocked) throw new runtime.sdk.SkillError('need_human', blockedMessage(postSnap.blockKind));
  const fullname = `t3_${postId}`;
  const postRaw = (postSnap?.posts ?? []).find((p) => p.name === fullname || p.id === postId)
    ?? (postSnap?.posts ?? [])[0]
    ?? null;
  const commentSnap = await runtime.sdk.abortable(page.evaluate(extractCommentsDom), runtime.signal);
  if (commentSnap?.blocked) throw new runtime.sdk.SkillError('need_human', blockedMessage(commentSnap.blockKind));
  return {
    notFound: false,
    postRaw,
    commentRaws: Array.isArray(commentSnap?.comments) ? commentSnap.comments : [],
  };
}

async function processExplicitPost(page, target, params, runtime) {
  const fullname = target.fullname ?? `t3_${target.postId}`;
  const limit = params.includeComments ? params.maxCommentsPerPost : 1;
  const url = buildCommentsUrl(fullname, { limit });
  const res = await fetchReddit(page, url, runtime);
  if (res.notFound) {
    addSkipped(runtime.state, 'post', fullname, 'not_found');
    return;
  }
  if (res.forbidden) {
    addSkipped(runtime.state, 'post', fullname, 'forbidden');
    return;
  }

  if (res.json) {
    const rawPostNode = extractPostFromCommentsPayload(res.json);
    if (!rawPostNode) {
      addSkipped(runtime.state, 'post', fullname, 'post_not_found');
      return;
    }
    const filtered = rawPostCrudFilters(rawPostNode, params, runtime);
    if (!filtered.ok) {
      if (filtered.reason !== 'keyword_mismatch') {
        addSkipped(runtime.state, 'post', fullname, filtered.reason);
      }
      return;
    }
    if (!addSelectedPost(runtime.state, filtered.post, params)) return;
    if (params.includeComments) {
      const comments = parseCommentsPayload(res.json, {
        postId: filtered.post.id,
        maxComments: params.maxCommentsPerPost,
      });
      appendComments(runtime.state, comments, filtered.post.id);
      runtime.state.commentsFetched.add(filtered.post.id);
    }
    return;
  }

  // JSON 不可用：回退 old.reddit 帖子页 DOM。
  const dom = await fetchPostPageViaDom(page, target, runtime);
  if (dom.notFound || !dom.postRaw) {
    addSkipped(runtime.state, 'post', fullname, 'post_not_found');
    return;
  }
  if (!isCreatedWithinWindow(dom.postRaw.created_utc, params.xDays, runtime.nowMs)) {
    addSkipped(runtime.state, 'post', fullname, 'outside_window');
    return;
  }
  const post = normalizeDomPost(dom.postRaw, { keywords: params.keywords });
  if (!post) {
    addSkipped(runtime.state, 'post', fullname, 'malformed');
    return;
  }
  if (!matchesPostFilters(post, params)) {
    addSkipped(runtime.state, 'post', post.id, 'keyword_mismatch');
    return;
  }
  if (!addSelectedPost(runtime.state, post, params)) return;
  if (params.includeComments) {
    const comments = dom.commentRaws
      .map((raw) => normalizeDomComment(raw, { postId: post.id }))
      .filter(Boolean)
      .slice(0, params.maxCommentsPerPost);
    appendComments(runtime.state, comments, post.id);
    runtime.state.commentsFetched.add(post.id);
  }
}

async function collectCommentsViaDom(page, post, params, runtime) {
  const postId = post.id.replace(/^t3_/i, '');
  const url = buildOldPostUrl(postId, post.subreddit);
  const nav = await gotoPage(page, url, runtime, 'old.reddit post');
  if (nav.notFound) {
    addSkipped(runtime.state, 'comments', post.id, 'not_found');
    return [];
  }
  const snap = await runtime.sdk.abortable(page.evaluate(extractCommentsDom), runtime.signal);
  if (snap?.blocked) throw new runtime.sdk.SkillError('need_human', blockedMessage(snap.blockKind));
  if (!snap || !Array.isArray(snap.comments)) {
    throw new runtime.sdk.SkillError('selector_timeout', 'old.reddit 帖子页读取评论失败');
  }
  if (snap.comments.length === 0) {
    if (snap.emptyHint || snap.hasCommentDom) return [];
    throw new runtime.sdk.SkillError('selector_timeout', 'old.reddit 帖子页找不到评论区容器，可能页面结构变化');
  }
  return snap.comments
    .map((raw) => normalizeDomComment(raw, { postId: post.id }))
    .filter(Boolean)
    .slice(0, params.maxCommentsPerPost);
}

async function collectCommentsForPost(page, post, params, runtime) {
  const url = buildCommentsUrl(post.id, { limit: params.maxCommentsPerPost });
  const res = await fetchReddit(page, url, runtime);
  if (res.notFound) {
    addSkipped(runtime.state, 'comments', post.id, 'not_found');
    runtime.state.commentsFetched.add(post.id);
    return;
  }
  if (res.forbidden) {
    addSkipped(runtime.state, 'comments', post.id, 'forbidden');
    runtime.state.commentsFetched.add(post.id);
    return;
  }
  if (res.json) {
    const comments = parseCommentsPayload(res.json, {
      postId: post.id,
      maxComments: params.maxCommentsPerPost,
    });
    appendComments(runtime.state, comments, post.id);
    runtime.state.commentsFetched.add(post.id);
    return;
  }
  // JSON 不可用：回退 old.reddit 帖子页 DOM。
  let comments;
  try {
    comments = await collectCommentsViaDom(page, post, params, runtime);
  } catch (error) {
    if (error?.code === 'need_human' || error?.code === 'rate_limited') throw error;
    if (error instanceof BudgetExhausted || isAbortError(runtime.sdk, error)) throw error;
    // 单帖评论 DOM 结构异常不中断整批，显式记录 skipped。
    addSkipped(runtime.state, 'comments', post.id, error?.code ?? 'comments_unavailable');
    runtime.state.commentsFetched.add(post.id);
    return;
  }
  appendComments(runtime.state, comments, post.id);
  runtime.state.commentsFetched.add(post.id);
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
      subreddits,
      urls,
      keywords,
      sort,
      xDays,
      maxPosts,
      includeComments,
      maxCommentsPerPost,
      headless,
      timeoutMs,
      accountRef,
      profileDir: requestedProfileDir,
    } = normalized;

    try {
      await sdk.abortable(sdk.assertPublicHttpUrl(SITE_ORIGIN), signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
    }

    const profileDir = requestedProfileDir ?? sdk.ensureProfileDir(accountRef);
    const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
      ? Math.min(timeoutMs, ctx.timeoutMs)
      : timeoutMs;
    const deadline = Date.now() + budget;

    log(ctx, 'info', `reddit collect start subreddits=${subreddits.length} urls=${urls.length} keywords=${keywords.length} sort=${sort} xDays=${xDays} maxPosts=${maxPosts} includeComments=${includeComments} headless=${headless}`);
    progress(ctx, 5, '启动浏览器');

    launchPromise = sdk.launchChrome({ profileDir, headless });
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
      ?? launcher.context?.pages?.()?.[0]
      ?? (await sdk.abortable(launcher.context.newPage(), signal));

    const state = {
      posts: [],
      comments: [],
      skipped: [],
      skipKeys: new Set(),
      seenPosts: new Set(),
      seenComments: new Set(),
      commentsFetched: new Set(),
      subreddits: [],
      subredditKeys: new Set(),
      requests: 0,
      truncated: false,
    };
    const runtime = {
      sdk,
      signal,
      ctx,
      deadline,
      nowMs: Date.now(),
      state,
    };

    for (const sub of subreddits) addSubreddit(state, sub);
    for (const url of urls) {
      if (url.subreddit) addSubreddit(state, url.subreddit);
    }

    progress(ctx, 12, '打开 Reddit');
    await gotoPage(page, `${SITE_ORIGIN}/`, runtime, 'reddit home');
    progress(ctx, 18, '会话就绪');

    // 1) 显式帖子 URL 优先（包含时间窗/关键词过滤；评论直接复用同一响应）。
    for (const target of urls.filter((item) => item.kind === 'post')) {
      if (state.posts.length >= maxPosts) {
        state.truncated = true;
        break;
      }
      if (!hasBudget(deadline)) {
        state.truncated = true;
        addSkipped(state, 'run', null, 'deadline_reached');
        break;
      }
      try {
        await processExplicitPost(page, target, normalized, runtime);
      } catch (error) {
        if (error instanceof BudgetExhausted) {
          state.truncated = true;
          addSkipped(state, 'run', null, 'deadline_reached');
          break;
        }
        throw error;
      }
    }

    // 2) 子版块列表/搜索（显式 /r/<sub> URL + subreddits 参数，去重）。
    const subTargets = [];
    const targetKeys = new Set();
    for (const item of urls.filter((entry) => entry.kind === 'subreddit')) {
      const key = item.subreddit.toLowerCase();
      if (targetKeys.has(key)) continue;
      targetKeys.add(key);
      subTargets.push(item.subreddit);
    }
    for (const sub of subreddits) {
      const key = sub.toLowerCase();
      if (targetKeys.has(key)) continue;
      targetKeys.add(key);
      subTargets.push(sub);
    }

    for (const subreddit of subTargets) {
      if (state.posts.length >= maxPosts) {
        state.truncated = true;
        break;
      }
      if (!hasBudget(deadline)) {
        state.truncated = true;
        addSkipped(state, 'run', null, 'deadline_reached');
        break;
      }
      try {
        await collectSubreddit(page, subreddit, normalized, runtime);
      } catch (error) {
        if (error instanceof BudgetExhausted) {
          state.truncated = true;
          addSkipped(state, 'run', null, 'deadline_reached');
          break;
        }
        throw error;
      }
    }

    progress(ctx, 80, `帖子 ${state.posts.length} 条，读取评论`);

    // 3) 为已选中的帖子读取评论（一次一帖，串行节流）。
    if (includeComments) {
      const selected = [...state.posts];
      for (const post of selected) {
        if (state.commentsFetched.has(post.id)) continue;
        if (!hasBudget(deadline)) {
          state.truncated = true;
          addSkipped(state, 'comments', post.id, 'deadline_reached');
          continue;
        }
        try {
          await collectCommentsForPost(page, post, normalized, runtime);
        } catch (error) {
          if (error instanceof BudgetExhausted) {
            state.truncated = true;
            addSkipped(state, 'comments', post.id, 'deadline_reached');
            continue;
          }
          throw error;
        }
      }
    }

    // 避免未使用变量告警：xDays/maxPosts 等已通过 normalized 对象传入。
    void keywords;
    void sort;
    void xDays;
    void maxPosts;
    void maxCommentsPerPost;

    progress(ctx, 100, '完成');
    log(ctx, 'info', `reddit collect done posts=${state.posts.length} comments=${state.comments.length} skipped=${state.skipped.length} truncated=${state.truncated} requests=${state.requests}`);
    return buildCollectResult({
      subreddits: state.subreddits,
      posts: state.posts,
      comments: state.comments,
      truncated: state.truncated,
      skipped: state.skipped,
    });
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
