// skill: facebook.group_collect@0.1.0
//
// 只读采集 Facebook 群组的帖子流。登录态来自 runner 注入的持久 Chrome profile，
// 不实现任何登录流程：遇到登录墙/检查点直接 need_human。
//
// 选择器策略：Facebook 的 class 名是混淆且频繁改版的，因此只依赖较稳定的结构：
//   - 帖子容器  div[role="article"]（顶层 article 与评论里的嵌套 article 区分开）
//   - 正文      div[data-ad-preview="message"]，回退到最长的 div[dir="auto"]
//   - 永久链接  /groups/<id>/posts/<postId>、/permalink/<postId>、/share/p/<id>
//   - 作者      h3/h4/strong 里的 a[role="link"]
//   - 时间      <time datetime>，回退到永久链接的 aria-label
// 任何一项抽不到就给 null / []，不因此判定整次失败。
//
// 只读：不点赞、不关注、不加好友、不发消息、不点提交类按钮。

import {
  InputError,
  buildCollectResult,
  normalizeParams,
  normalizePost,
} from './params.mjs';

export const id = 'facebook.group_collect';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const WAIT_FIRST_POST_MS = 15000;
const SCROLL_WAIT_MS = 1200;
const MAX_SCROLL_ROUNDS = 80;
const IDLE_ROUNDS = 3;

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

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

function checkDeadline(deadline, sdk) {
  if (Date.now() >= deadline) {
    throw new sdk.SkillError('page_load_timeout', 'run timed out');
  }
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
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
}

/**
 * 登录墙/检查点检测。登录态必须由持久 profile 提供，skill 自己不登录。
 * 命中就 need_human，绝不尝试自动登录或绕过验证。
 */
async function assertGroupAccess(page, ctx, accountRef, headless) {
  let urlPath = '';
  try {
    urlPath = new URL(page.url()).pathname;
  } catch {
    urlPath = '';
  }
  if (/^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(urlPath)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in (landed on ${page.url()}); `
        + `sign in once in the persistent profile${headless ? ' (rerun with headless=false)' : ''}`,
    );
  }

  const state = await ctx.sdk.abortable(
    page.evaluate(() => {
      const body = (document.body?.innerText || '').toLowerCase();
      const hasFeed = Boolean(document.querySelector('div[role="feed"], div[role="main"]'));
      const checkpoint = Boolean(
        document.querySelector(
          'form[action*="checkpoint"], input[name="approvals_code"], #checkpoint, [data-testid="checkpoint"]',
        ),
      );
      const loginForm = Boolean(
        document.querySelector('input[name="email"][type="text"], input[name="pass"]'),
      );
      const loginText = /log in to facebook|you must log in|登录 facebook|登录以继续|iniciar sesión|войти в facebook|connectez-vous à facebook/.test(body);
      const unavailable = /this content isn't available|content not available|该内容暂时无法显示|内容暂时无法显示/.test(body);
      return { hasFeed, checkpoint, loginForm, loginText, unavailable };
    }),
    ctx.signal,
  );

  if (state.checkpoint || (state.loginForm && !state.hasFeed) || (state.loginText && !state.hasFeed)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook requires login or human verification for account ${accountRef}; `
        + `complete it in the persistent profile${headless ? ' (rerun with headless=false)' : ''}`,
    );
  }
  if (state.unavailable) {
    throw new ctx.sdk.SkillError(
      'need_human',
      'group content is unavailable to this account; it may need joining or a checkpoint check',
    );
  }
}

/**
 * 在页面上下文里抽取群组名与帖子。这个函数会被 Playwright 序列化执行，
 * 不能引用模块作用域里的任何变量。
 */
function extractPageData({ includeComments }) {
  const clean = (value) => {
    const text = String(value || '')
      .replace(/​/g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return text || null;
  };
  const uiLabels = /^(like|comment|share|reply|see more|view more|点赞|评论|分享|回复|查看更多|voir plus|me gusta|comentar|compartir|нравится|комментировать|поделиться)$/i;

  const isFacebookHref = (href) => {
    try {
      const url = new URL(href, window.location.href);
      return /(^|\.)facebook\.com$/i.test(url.hostname);
    } catch {
      return false;
    }
  };

  const permalinkOf = (article) => {
    for (const anchor of article.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href');
      if (!href || !isFacebookHref(href)) continue;
      let url;
      try {
        url = new URL(href, window.location.href);
      } catch {
        continue;
      }
      const pathname = url.pathname.replace(/\/+$/, '');
      if (/^\/groups\/[^/]+\/(?:posts|permalink)\/[^/]+/.test(pathname)) {
        return `${url.origin}${pathname}`;
      }
      if (/^\/share\/p\/[^/]+/.test(pathname)) {
        return `${url.origin}${pathname}`;
      }
      if (/^\/(?:permalink|story)\.php$/.test(pathname)) {
        return `${url.origin}${pathname}${url.search}`;
      }
    }
    return null;
  };

  const authorOf = (article) => {
    const pick = (anchors, requireProfileHref) => {
      for (const anchor of anchors) {
        const text = clean(anchor.innerText || anchor.textContent);
        if (!text || text.length > 80 || uiLabels.test(text)) continue;
        let pathname = anchor.getAttribute('href') || '';
        try {
          pathname = new URL(pathname, window.location.href).pathname;
        } catch {
          // 保持原始 href 继续判断。
        }
        // 群名链接和帖子永久链接都不是作者。
        if (/^\/groups\/[^/]+\/?$/.test(pathname)) continue;
        if (/^\/groups\/[^/]+\/(?:posts|permalink)\//.test(pathname)) continue;
        if (/^\/(?:permalink|story)\.php$/.test(pathname)) continue;
        if (requireProfileHref
          && !(/^\/profile\.php$/.test(pathname)
            || /^\/people\//.test(pathname)
            || /^\/groups\/[^/]+\/user\//.test(pathname)
            || /^\/[A-Za-z0-9._-]+\/?$/.test(pathname))) {
          continue;
        }
        return text;
      }
      return null;
    };

    const preferred = article.querySelectorAll(
      'h3 a[role="link"], h4 a[role="link"], h3 a, h4 a, strong a[role="link"], strong a',
    );
    const fromPreferred = pick(preferred, false);
    if (fromPreferred) return fromPreferred;
    return pick(article.querySelectorAll('a[role="link"]'), true);
  };

  const textOf = (article) => {
    const message = article.querySelector(
      'div[data-ad-preview="message"], div[data-testid="post_message"]',
    );
    const direct = clean(message?.innerText);
    if (direct) {
      return direct.replace(/\s*(?:see more|查看更多|voir plus)$/i, '').trim() || null;
    }
    let best = null;
    for (const element of article.querySelectorAll('div[dir="auto"]')) {
      // 只看直属于这条帖子的文本，不要误取嵌套评论。
      if (element.closest('div[role="article"]') !== article) continue;
      const value = clean(element.innerText);
      if (!value || value.length < 2 || uiLabels.test(value)) continue;
      if (!best || value.length > best.length) best = value;
    }
    return best;
  };

  const timeOf = (article) => {
    const time = article.querySelector('time');
    if (time) {
      const datetime = clean(time.getAttribute('datetime'));
      const label = clean(time.innerText);
      if (datetime || label) return datetime || label;
    }
    for (const anchor of article.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href') || '';
      if (!/\/(?:posts|permalink)\//.test(href)) continue;
      const label = clean(anchor.getAttribute('aria-label'));
      if (label) return label;
    }
    return null;
  };

  const commentsOf = (article) => {
    const nested = [];
    for (const element of article.querySelectorAll('div[role="article"]')) {
      if (element === article) continue;
      const owner = element.parentElement
        ? element.parentElement.closest('div[role="article"]')
        : null;
      if (owner !== article) continue; // 只取一级评论，不取回复的回复
      nested.push(element);
      if (nested.length >= 5) break;
    }
    return nested.map((comment) => ({
      author: authorOf(comment),
      text: textOf(comment),
      postedAt: timeOf(comment),
    }));
  };

  const topLevelArticles = [];
  for (const article of document.querySelectorAll('div[role="article"]')) {
    const parent = article.parentElement;
    if (parent && parent.closest('div[role="article"]')) continue;
    topLevelArticles.push(article);
  }

  const posts = [];
  for (const article of topLevelArticles) {
    const url = permalinkOf(article);
    const text = textOf(article);
    if (!url && !text) continue;
    const post = {
      url,
      author: authorOf(article),
      text,
      postedAt: timeOf(article),
    };
    if (includeComments) post.comments = commentsOf(article);
    posts.push(post);
  }

  let groupName = null;
  const heading = document.querySelector('div[role="main"] h1, h1');
  if (heading) {
    groupName = clean((heading.innerText || '').split('\n')[0]);
  }
  if (!groupName) {
    const title = clean(document.title);
    if (title) {
      groupName = clean(title.replace(/\s*[|–-]\s*Facebook\s*$/i, ''));
    }
  }

  return { groupName, posts };
}

function mergePosts(target, incoming, includeComments) {
  const seen = new Set(
    target.map((post) => post.url || `${post.author ?? ''}|${post.text ?? ''}`),
  );
  let added = 0;
  for (const raw of incoming) {
    const post = normalizePost(raw, includeComments);
    const key = post.url || `${post.author ?? ''}|${post.text ?? ''}`;
    if (!post.url && !post.text) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(post);
    added += 1;
  }
  return added;
}

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, timeoutMs: number, log: Function,
 *   progress: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const {
    groupUrl,
    maxPosts,
    includeComments,
    headless,
    timeoutMs,
    accountRef,
  } = options;

  const deadline = Date.now() + timeoutMs;
  let profileDir;
  try {
    profileDir = options.profileDir ?? sdk.ensureProfileDir(accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${error?.message ?? error}`,
    );
  }

  const posts = [];
  let groupName = null;
  let handle = null;

  try {
    progress(ctx, 5, 'launching browser');
    log(ctx, 'info', `launching chrome (headless=${headless}) for account ${accountRef}`);

    let launchPromise = null;
    launchPromise = sdk.launchChrome({ profileDir, headless }).then((late) => {
      handle = late;
      // 启动过程中被取消时，迟到的浏览器也要关掉。
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });

    try {
      handle = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'browser_launch_failed',
        `failed to launch Chrome: ${error?.message ?? error}`,
      );
    }

    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    progress(ctx, 15, 'opening group');
    await navigate(page, groupUrl, ctx, deadline);
    await assertGroupAccess(page, ctx, accountRef, headless);

    log(ctx, 'info', `opened ${groupUrl}`);
    progress(ctx, 25, 'loading posts');

    // 首屏帖子可能晚于 domcontentloaded 出现；等不到也继续，后面滚动再试。
    try {
      await sdk.abortable(
        page.waitForSelector('div[role="article"]', {
          state: 'attached',
          timeout: timeoutFor(deadline, WAIT_FIRST_POST_MS),
        }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      log(ctx, 'warn', 'no post article appeared on first paint; will retry while scrolling');
    }

    let idleRounds = 0;
    let rounds = 0;

    while (posts.length < maxPosts && idleRounds < IDLE_ROUNDS && rounds < MAX_SCROLL_ROUNDS) {
      if (signal?.aborted) throw new sdk.AbortError();
      checkDeadline(deadline, sdk);

      let extracted;
      try {
        extracted = await sdk.abortable(
          page.evaluate(extractPageData, { includeComments }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError(
          'page_load_timeout',
          `failed to read group feed: ${error?.message ?? error}`,
        );
      }

      if (!groupName && extracted?.groupName) groupName = extracted.groupName;
      const added = mergePosts(posts, extracted?.posts ?? [], includeComments);

      if (posts.length >= maxPosts) break;

      if (added === 0) idleRounds += 1;
      else idleRounds = 0;

      const heightBefore = await sdk.abortable(
        page.evaluate(() => document.body?.scrollHeight || 0),
        signal,
      );
      await sdk.abortable(
        page.evaluate(() => {
          window.scrollBy(0, Math.max(window.innerHeight * 1.5, 1200));
        }),
        signal,
      );
      await sleepAbortable(ctx, SCROLL_WAIT_MS);

      const heightAfter = await sdk.abortable(
        page.evaluate(() => document.body?.scrollHeight || 0),
        signal,
      );
      if (heightAfter === heightBefore && added === 0) idleRounds += 1;

      rounds += 1;
      progress(ctx, Math.min(90, 25 + Math.round((posts.length / maxPosts) * 60)), 'collecting posts');
    }

    if (signal?.aborted) throw new sdk.AbortError();

    if (posts.length === 0) {
      throw new sdk.SkillError(
        'no_posts_found',
        `no posts could be extracted from ${groupUrl}; `
          + 'the group may be empty, or the feed markup changed (not treated as success)',
      );
    }

    const sliced = posts.slice(0, maxPosts);
    if (!groupName) {
      groupName = await sdk.abortable(
        page.evaluate(() => {
          const heading = document.querySelector('div[role="main"] h1, h1');
          const value = (heading?.innerText || '').split('\n')[0].trim();
          if (value) return value;
          const title = (document.title || '').trim();
          return title || null;
        }),
        signal,
      );
    }

    const result = buildCollectResult({
      groupUrl,
      groupName: groupName || null,
      posts: sliced,
    });
    log(ctx, 'info', `collected ${result.count} post(s) from ${groupName ?? groupUrl}`);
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
