// skill: facebook.lead_monitor@0.1.0
//
// 只读监控：读取已登录账号关注的用户 → 打开每个用户的主页 → 找最近 windowDays 天
// 的汽车销售帖 → 抽取车型/价格/位置 → 打开帖子永久链接读取回复用户并识别购买意向。
//
// 登录态来自 runner 注入的持久 Chrome profile，不实现任何登录流程：
// 登录墙/检查点一律 need_human，不自动登录、不绕过验证。
//
// 选择器策略：Facebook 的 class 名是混淆且频繁改版的，只依赖较稳定的结构：
//   - 帖子容器  div[role="article"]
//   - 正文      div[data-ad-preview="message"]，回退到最长的 div[dir="auto"]
//   - 时间      <time datetime>，回退到永久链接的 aria-label
//   - 主页链接  a[href]，统一交给纯函数 parseProfileLink 过滤
//   - 帖子链接  统一交给纯函数 parsePostPermalink 过滤
//   - 评论展开  "View more comments" / "查看更多评论" 等文案按钮，最多点 4 次
// 抽不到的字段返回 null / []，不因此判定整次失败。
//
// 只读：不点赞、不评论、不关注、不加好友、不发消息、不点提交类按钮。

import {
  InputError,
  buildFollowingTabUrl,
  buildLeadResult,
  classifyCarSale,
  classifyIntent,
  cleanInline,
  computeDeadline,
  extractCarFields,
  filterProfileLinks,
  isWithinWindow,
  mergeRepliers,
  normalizeParams,
  parseCommentAuthorName,
  parseFacebookTime,
  parsePostPermalink,
  parseProfileLink,
  shouldReportCommentsUnavailable,
} from './params.mjs';

export const id = 'facebook.lead_monitor';
export const version = '0.1.0';

const FOLLOWING_URL = 'https://www.facebook.com/me/following';
const NAV_TIMEOUT_MAX = 45000;
const WAIT_FIRST_ARTICLE_MS = 15000;
const SCROLL_WAIT_MS = 1200;
const MAX_SCROLL_ROUNDS = 60;
const IDLE_ROUNDS = 3;
const MAX_RAW_POSTS_PER_USER = 60;
const MAX_COMMENT_EXPAND_CLICKS = 4;
const COMMENT_EXPAND_WAIT_MS = 1800;
const MAX_COMMENTS_PER_POST = 100;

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

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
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

/* ------------------------------------------------------------------ */
/* 页面内执行的抽取函数（由 page.evaluate 序列化执行，必须自包含）       */
/* ------------------------------------------------------------------ */

/** 关注列表页的所有候选锚点；主页链接的判定统一放在 Node 侧纯函数里。 */
function extractFollowingCandidates() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();

  // 粗略判断锚点是否像用户主页，只用于挑选容器；最终过滤仍由 Node 侧
  // parseProfileLink 完成。这里排除 tab 链接（带 sk=）和功能页。
  const looksLikeProfileHref = (href) => {
    if (!href) return false;
    if (/^\/profile\.php\?id=\d+/.test(href)) return !/[?&]sk=/.test(href);
    if (!/^\/[A-Za-z0-9._-]{2,120}\/?$/.test(href)) return false;
    return !/^\/(?:groups|pages|photo|reel|reels|watch|story|stories|share|marketplace|hashtag|events|home|comet|me|friends|followers|following|search|notifications|messages|bookmarks|saved|settings|help|live|gaming|fundraisers|memories|photos|albums|about|reviews|services|shop|ads|business|developer|notes|places|weather|offers|jobs|public|watchparty|music|podcast|meta|terms|cookie|legal|payments|feed|email|pokes|lists|media|community)\/?$/i.test(href);
  };

  // 尽量把范围收在 Following 容器里；容器里没有足够的用户链接（例如只是
  // tab 条）就退回 role=main。
  let scope = null;
  for (const selector of [
    '[aria-label="Following"]',
    '[aria-label*="Following" i]',
    '[aria-label*="关注"]',
  ]) {
    const candidate = document.querySelector(selector);
    if (!candidate) continue;
    const count = Array.from(candidate.querySelectorAll('a[href]'))
      .filter((anchor) => looksLikeProfileHref(anchor.getAttribute('href')))
      .length;
    if (count >= 3) {
      scope = candidate;
      break;
    }
  }
  if (!scope) scope = document.querySelector('div[role="main"]') || document.body;

  const out = [];
  const seen = new Set();

  for (const anchor of scope.querySelectorAll('a[href]')) {
    if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"]')) {
      continue;
    }
    const href = anchor.getAttribute('href');
    if (!href || seen.has(href)) continue;
    seen.add(href);

    const text = clean(anchor.innerText || anchor.textContent)
      || clean(anchor.getAttribute('aria-label'))
      || clean(anchor.querySelector('img')?.getAttribute('alt'));

    out.push({ href, text: text.slice(0, 120) });
    if (out.length >= 1200) break;
  }

  return out;
}

/** 用户主页帖子：正文、时间、锚点候选（permalink 由 Node 侧纯函数挑选）。 */
function extractProfilePosts({ limit }) {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|comment|share|reply|see more|view more|follow|following|message|more|点赞|评论|分享|回复|查看更多|关注|发消息|更多)$/i;

  const topLevel = [];
  for (const article of document.querySelectorAll('div[role="article"], [role="article"]')) {
    const parent = article.parentElement;
    if (parent && parent.closest('[role="article"]')) continue;
    topLevel.push(article);
  }

  const posts = [];
  for (const article of topLevel) {
    if (posts.length >= limit) break;

    const message = article.querySelector(
      'div[data-ad-preview="message"], div[data-testid="post_message"]',
    );
    let text = clean(message?.innerText);
    if (text) {
      text = text.replace(/\s*(?:see more|查看更多|voir plus)$/i, '').trim() || null;
    }
    if (!text) {
      let best = null;
      for (const element of article.querySelectorAll('div[dir="auto"]')) {
        // 只看直属于这条帖子的文本，不要误取嵌套评论。
        if (element.closest('[role="article"]') !== article) continue;
        const value = clean(element.innerText);
        if (!value || value.length < 2 || uiLabels.test(value)) continue;
        if (!best || value.length > best.length) best = value;
      }
      text = best;
    }

    const hrefs = [];
    for (const anchor of article.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href');
      if (!href) continue;
      hrefs.push(href);
      if (hrefs.length >= 40) break;
    }

    let postedAt = null;
    const time = article.querySelector('time');
    if (time) {
      postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;
    }
    if (!postedAt) {
      for (const anchor of article.querySelectorAll('a[href][aria-label]')) {
        // 只信永久链接上的 aria-label，避免把「12 people like this」当成时间。
        const href = anchor.getAttribute('href') || '';
        if (!/(?:\/posts\/|\/permalink\/|story\.php|permalink\.php)/.test(href)) continue;
        const label = clean(anchor.getAttribute('aria-label'));
        if (label) {
          postedAt = label;
          break;
        }
      }
    }

    if (!text && hrefs.length === 0) continue;
    posts.push({ hrefs, text: text ?? null, postedAt });
  }

  return posts;
}

/** 点开 "View more comments" / "查看更多评论"，只点评论展开，不点赞/回复/分享。 */
function expandMoreComments() {
  const pattern = /^(?:view more comments|view previous comments|view \d+ more comments|see more comments|查看更多评论|查看以前的评论|查看更多|ver más comentarios|afficher plus de commentaires|показать больше комментариев)$/i;
  const candidates = document.querySelectorAll(
    'div[role="button"], button, span[role="button"], div[tabindex]',
  );

  for (const element of candidates) {
    const label = String(element.innerText || element.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!pattern.test(label)) continue;
    const lower = label.toLowerCase();
    if (lower.includes('reply') || lower.includes('回复')) continue;
    try {
      element.click();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 帖子详情页的一级评论：作者锚点候选、aria-label、正文、时间。
 * 同时返回页面上可见的评论总数，用于区分「没人回复」和「抽不到」。
 */
function extractCommentThread() {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|reply|share|comment|see more|view more|follow|following|message|more|edited|点赞|回复|分享|评论|查看更多|关注|发消息|更多|已编辑)$/i;

  const commentCountOf = (text) => {
    const patterns = [
      /(\d[\d,]*)\s+comments?\b/i,
      /comments?\s*[:·]?\s*(\d[\d,]*)/i,
      /(?:view|see|show)\s+(?:all\s+)?(\d[\d,]*)\s+comments?/i,
      /查看(?:全部)?\s*(\d[\d,]*)\s*条?\s*评论/,
      /(\d[\d,]*)\s*条评论/,
      /(\d[\d,]*)\s+commentaires?\b/i,
      /(\d[\d,]*)\s+comentarios?\b/i,
      /(\d[\d,]*)\s+коммент/i,
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(text);
      if (match) {
        const value = Number(match[1].replace(/,/g, ''));
        if (Number.isFinite(value)) return value;
      }
    }
    return null;
  };

  const articles = Array.from(document.querySelectorAll('div[role="article"], [role="article"]'));
  const topLevel = articles.filter((article) => {
    const parent = article.parentElement;
    return !parent || !parent.closest('[role="article"]');
  });
  const post = topLevel[0] ?? null;
  if (!post) return { comments: [], visibleCount: null };

  const visibleCount = commentCountOf((document.body?.innerText || '').slice(0, 6000));

  const readComment = (element) => {
    const ariaLabel = clean(element.getAttribute('aria-label')) || null;

    const anchors = [];
    for (const anchor of element.querySelectorAll('a[href]')) {
      const nearest = anchor.parentElement?.closest('[role="article"]');
      if (nearest !== element) continue;
      const href = anchor.getAttribute('href');
      if (!href) continue;
      anchors.push({
        href,
        text: clean(anchor.innerText || anchor.textContent).slice(0, 120),
      });
      if (anchors.length >= 10) break;
    }

    let comment = null;
    for (const node of element.querySelectorAll('div[dir="auto"], div[data-ad-preview="message"]')) {
      const nearest = node.parentElement?.closest('[role="article"]');
      if (nearest !== element) continue;
      if (node.closest('a')) continue; // 作者名通常包在 <a> 里
      const value = clean(node.innerText);
      if (!value || uiLabels.test(value)) continue;
      if (!comment || value.length > comment.length) comment = value;
    }

    let postedAt = null;
    const time = element.querySelector('time');
    if (time) {
      postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;
    }

    if (!ariaLabel && !comment && anchors.length === 0) return null;
    return { ariaLabel, anchors, comment, postedAt };
  };

  const comments = [];
  for (const element of post.querySelectorAll('[role="article"]')) {
    const owner = element.parentElement?.closest('[role="article"]');
    if (owner !== post) continue; // 只取一级评论，跳过回复的回复
    const parsed = readComment(element);
    if (parsed) comments.push(parsed);
    if (comments.length >= 100) break;
  }

  // 新式布局可能把评论渲染在帖子 article 之外；只接受 aria-label 明确写着
  // comment 的顶层节点，避免把推荐帖子当成评论。
  if (comments.length === 0) {
    for (const element of topLevel.slice(1)) {
      const label = clean(element.getAttribute('aria-label')).toLowerCase();
      const containerLabel = clean(
        element.closest('[aria-label]')?.getAttribute('aria-label'),
      ).toLowerCase();
      if (!/(?:comment|评论|commentaire|comentario|коммент)/i.test(`${label} ${containerLabel}`)) {
        continue;
      }
      const parsed = readComment(element);
      if (parsed) comments.push(parsed);
      if (comments.length >= 100) break;
    }
  }

  return { comments, visibleCount };
}

/* ------------------------------------------------------------------ */
/* 会话状态与滚动采集                                                   */
/* ------------------------------------------------------------------ */

async function readSessionState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => {
      const body = (document.body?.innerText || '').toLowerCase();
      return {
        hasFeed: Boolean(document.querySelector('div[role="feed"], div[role="main"]')),
        checkpoint: Boolean(document.querySelector(
          'form[action*="checkpoint"], input[name="approvals_code"], #checkpoint, [data-testid="checkpoint"]',
        )),
        loginForm: Boolean(document.querySelector(
          'input[name="email"][type="text"], input[name="pass"]',
        )),
        loginText: /log in to facebook|you must log in|登录 facebook|登录以继续|iniciar sesión|войти в facebook|connectez-vous à facebook/.test(body),
        unavailable: /this content isn't available|content not available|该内容暂时无法显示|内容暂时无法显示|you don't have permission|无权查看/.test(body),
        emptyFollowing: /not following anyone|aren't following anyone|no one to show|还没有关注|未关注任何人/.test(body),
      };
    }),
    ctx.signal,
  );
}

/**
 * 登录墙/检查点检测。登录态必须由持久 profile 提供，skill 自己不登录。
 * 命中就 need_human，绝不尝试自动登录或绕过验证。
 */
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
      `account ${accountRef} is not logged in while opening ${label} (landed on ${page.url()}); `
        + 'sign in once in the persistent profile and rerun',
    );
  }

  const state = await readSessionState(page, ctx);
  if (state.checkpoint || (state.loginForm && !state.hasFeed) || (state.loginText && !state.hasFeed)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook requires login or human verification for account ${accountRef} while opening ${label}; `
        + `complete it in the persistent profile${headless ? ' (headless=false is recommended)' : ''}`,
    );
  }
  return state;
}

/**
 * 滚动 + 抽取的通用循环。`extract` 必须在页面上下文自包含；
 * `merge` 返回新增条数，用于判断是否已经滚到底。
 */
async function scrollCollect(page, ctx, deadline, { extract, args, merge, done }) {
  let idle = 0;
  let rounds = 0;

  while (rounds < MAX_SCROLL_ROUNDS && idle < IDLE_ROUNDS) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (Date.now() >= deadline) return { deadlineReached: true, stoppedBy: 'deadline' };

    let data;
    try {
      data = await ctx.sdk.abortable(page.evaluate(extract, args), ctx.signal);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      throw new ctx.sdk.SkillError(
        'page_load_timeout',
        `failed to read page: ${error?.message ?? error}`,
      );
    }

    const added = merge(data);
    if (done()) return { deadlineReached: Date.now() >= deadline, stoppedBy: 'done' };

    const heightBefore = await ctx.sdk.abortable(
      page.evaluate(() => document.body?.scrollHeight || 0),
      ctx.signal,
    );
    if (Date.now() >= deadline) return { deadlineReached: true, stoppedBy: 'deadline' };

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

    // 每轮 idle 最多加一次；新增了条目就重置。
    if (added > 0) idle = 0;
    else if (heightAfter === heightBefore) idle += 1;

    rounds += 1;
  }

  const deadlineReached = Date.now() >= deadline;
  return {
    deadlineReached,
    stoppedBy: deadlineReached
      ? 'deadline'
      : (idle >= IDLE_ROUNDS ? 'idle' : 'max_rounds'),
  };
}

/**
 * 读关注列表：优先 /me/following，读不到再退到当前账号主页的 Following 标签。
 * 主页链接的过滤/去重全部交给 filterProfileLinks。
 */
async function collectFollowingUsers(page, ctx, deadline, { accountRef, headless, maxUsers }) {
  const users = [];
  const seen = new Set();
  let selfProfileUrl = null;

  // 先解析当前登录账号自己的主页，用于从关注列表里排除自己，
  // 也用于构造正确的 Following 标签地址（数字主页是 profile.php?id=N&sk=following）。
  progress(ctx, 7, 'resolving current account');
  try {
    await navigate(page, 'https://www.facebook.com/me', ctx, deadline);
    await assertSession(page, ctx, accountRef, headless, 'self profile');
    selfProfileUrl = parseProfileLink(page.url())?.profileUrl ?? null;
    if (!selfProfileUrl) {
      // /me 没有重定向到主页时，从导航里的「Your profile」链接兜底解析。
      try {
        const href = await ctx.sdk.abortable(
          page.evaluate(() => {
            for (const anchor of document.querySelectorAll('a[href]')) {
              const label = `${anchor.getAttribute('aria-label') || ''} ${anchor.innerText || ''}`.toLowerCase();
              if (/\byour profile\b|\byour timeline\b|个人主页|你的主页/.test(label)) {
                return anchor.getAttribute('href');
              }
            }
            return null;
          }),
          ctx.signal,
        );
        selfProfileUrl = parseProfileLink(href)?.profileUrl ?? null;
      } catch (fallbackError) {
        if (isAbort(fallbackError, ctx.sdk)) throw fallbackError;
        // 解析不到自己的主页不致命：后续只是少一层自我过滤。
      }
    }
    if (!selfProfileUrl) log(ctx, 'warn', 'could not resolve the logged-in profile URL');
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
    log(ctx, 'warn', `could not resolve current account profile: ${error?.message ?? error}`);
  }

  const mergeCandidates = (candidates) => {
    const filtered = filterProfileLinks(candidates, undefined, {
      excludeProfileUrls: selfProfileUrl ? [selfProfileUrl] : [],
    });
    let added = 0;
    for (const user of filtered) {
      const existing = seen.has(user.profileUrl)
        ? users.find((entry) => entry.profileUrl === user.profileUrl)
        : null;
      if (existing) {
        // 同一用户的头像锚点可能没有姓名，后出现的带姓名锚点补上。
        if (!existing.name && user.name) existing.name = user.name;
        continue;
      }
      seen.add(user.profileUrl);
      users.push({ name: user.name, profileUrl: user.profileUrl, userId: user.userId });
      added += 1;
      if (users.length >= maxUsers) break;
    }
    return added;
  };

  const attempt = async (url, label) => {
    await navigate(page, url, ctx, deadline);
    const state = await assertSession(page, ctx, accountRef, headless, label);
    if (state.unavailable) return { state, deadlineReached: false };
    const outcome = await scrollCollect(page, ctx, deadline, {
      extract: extractFollowingCandidates,
      args: undefined,
      merge: mergeCandidates,
      done: () => users.length >= maxUsers,
    });
    if (outcome.deadlineReached) {
      log(ctx, 'warn', `scroll stopped by deadline while reading ${label}`);
    }
    return { state, deadlineReached: outcome.deadlineReached, stoppedBy: outcome.stoppedBy };
  };

  if (Date.now() >= deadline) {
    return { users, state: null, deadlineReached: true, selfProfileUrl };
  }

  progress(ctx, 10, 'opening following list');
  let result = await attempt(FOLLOWING_URL, 'following list');
  log(ctx, 'info', `opened ${FOLLOWING_URL}, ${users.length} profile link(s) so far`);

  if (users.length === 0 && Date.now() < deadline) {
    const fallbackUrl = buildFollowingTabUrl(selfProfileUrl);
    if (fallbackUrl) {
      progress(ctx, 16, 'trying profile following tab');
      try {
        result = await attempt(fallbackUrl, 'profile following tab');
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
        log(ctx, 'warn', `profile following tab fallback failed: ${error?.message ?? error}`);
      }
    }
  }

  return {
    users,
    state: result?.state ?? null,
    deadlineReached: result?.deadlineReached ?? false,
    selfProfileUrl,
  };
}

/**
 * 打开帖子永久链接，展开有限次评论，返回一级评论作者与正文。
 * 返回 { repliers, extractedCount, visibleCount, deadlineReached }：
 * visibleCount 用来区分「没人回复」和「页面有评论但没抽到」。
 */
async function readRepliers(page, postUrl, ctx, deadline, { accountRef, headless }) {
  const empty = (deadlineReached) => ({
    repliers: [],
    extractedCount: 0,
    visibleCount: null,
    deadlineReached,
  });

  if (Date.now() >= deadline) return empty(true);

  try {
    await navigate(page, postUrl, ctx, deadline);
  } catch (error) {
    if (Date.now() >= deadline) return empty(true);
    throw error;
  }
  await assertSession(page, ctx, accountRef, headless, `post ${postUrl}`);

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
    log(ctx, 'warn', `no article appeared on ${postUrl}; will still try to read comments`);
  }

  for (let attempt = 0; attempt < MAX_COMMENT_EXPAND_CLICKS; attempt += 1) {
    // 每次点击前都检查预算，避免展开评论时被 sidecar watchdog 杀掉。
    if (Date.now() >= deadline) return empty(true);

    let clicked = false;
    try {
      clicked = await ctx.sdk.abortable(page.evaluate(expandMoreComments), ctx.signal);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      log(ctx, 'warn', `comment expansion failed on ${postUrl}: ${error?.message ?? error}`);
      break;
    }
    if (!clicked) break;
    await sleepAbortable(ctx, COMMENT_EXPAND_WAIT_MS);
  }

  if (Date.now() >= deadline) return empty(true);

  const extracted = await ctx.sdk.abortable(page.evaluate(extractCommentThread), ctx.signal);
  const rawComments = Array.isArray(extracted)
    ? extracted
    : (Array.isArray(extracted?.comments) ? extracted.comments : []);
  const visibleNumber = Number(extracted?.visibleCount);
  const visibleCount = Number.isFinite(visibleNumber) ? visibleNumber : null;

  const repliers = [];
  const seen = new Set();

  for (const raw of rawComments) {
    const anchors = Array.isArray(raw?.anchors) ? raw.anchors : [];
    let profile = null;
    let profileAnchorText = null;
    for (const anchor of anchors) {
      const parsed = parseProfileLink(anchor?.href);
      if (!parsed) continue;
      profile = parsed;
      profileAnchorText = cleanInline(anchor?.text);
      break;
    }

    const name = parseCommentAuthorName(raw?.ariaLabel) ?? (profileAnchorText || null);
    const comment = cleanInline(raw?.comment) || null;
    const key = profile?.profileUrl ?? name;
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const classification = classifyIntent(comment ?? '');
    repliers.push({
      userId: profile?.userId ?? null,
      profileUrl: profile?.profileUrl ?? null,
      name,
      comment,
      intent: classification.intent,
      matchedKeywords: classification.matchedKeywords,
    });
    if (repliers.length >= MAX_COMMENTS_PER_POST) break;
  }

  return {
    repliers,
    extractedCount: rawComments.length,
    visibleCount,
    deadlineReached: Date.now() >= deadline,
  };
}

function pickPermalink(hrefs) {
  const list = Array.isArray(hrefs) ? hrefs : [];
  const isPhotoHref = (href) => /\/photo(?:\.php)?(?:\/|\?|$)|\/[^/]+\/photos\//i.test(href);

  // 优先真正的帖子永久链接；图片型车源帖才退回 /photo、/photos。
  for (const href of list) {
    if (isPhotoHref(href)) continue;
    const permalink = parsePostPermalink(href);
    if (permalink) return permalink;
  }
  for (const href of list) {
    const permalink = parsePostPermalink(href);
    if (permalink) return permalink;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 入口                                                                 */
/* ------------------------------------------------------------------ */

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
    accountRef,
    windowDays,
    maxUsers,
    maxPostsPerUser,
    includeRepliers,
    headless,
    timeoutMs,
  } = options;

  const startedAt = Date.now();
  // 取任务参数与 runner 注入预算的较小值，并预留清理时间；
  // 不能只信 manifest 的 600s，否则旧 runner 的 120s watchdog 会直接杀掉进程。
  const deadline = computeDeadline(startedAt, timeoutMs, ctx.timeoutMs);
  const workBudgetMs = Math.max(0, deadline - startedAt);
  const skipped = [];

  let profileDir;
  try {
    profileDir = options.profileDir ?? sdk.ensureProfileDir(accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${error?.message ?? error}`,
    );
  }

  let handle = null;
  try {
    progress(ctx, 3, 'launching browser');
    log(
      ctx,
      'info',
      `launching chrome (headless=${headless}) for account ${accountRef}, work budget ${workBudgetMs}ms`,
    );

    const launchPromise = sdk.launchChrome({ profileDir, headless }).then((late) => {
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

    /* -------------------- 1) 关注列表 -------------------- */

    const following = await collectFollowingUsers(page, ctx, deadline, {
      accountRef,
      headless,
      maxUsers,
    });

    if (following.users.length === 0) {
      if (Date.now() >= deadline) {
        throw new sdk.SkillError(
          'page_load_timeout',
          'run timed out while reading the following list',
        );
      }
      if (following.state?.unavailable) {
        throw new sdk.SkillError(
          'need_human',
          `the following list of account ${accountRef} is not accessible `
            + '(Facebook showed an unavailable/permission notice); check the login state and list privacy in the persistent profile',
        );
      }
      throw new sdk.SkillError(
        'no_data_found',
        `no followed users could be read from the following list of account ${accountRef}; `
          + (following.state?.emptyFollowing
            ? 'the account does not follow anyone yet'
            : 'the page layout may have changed'),
      );
    }

    log(ctx, 'info', `following list: ${following.users.length} user(s)`);
    progress(ctx, 20, `scanning ${following.users.length} user(s)`);

    /* -------------------- 2) 逐个用户扫描 -------------------- */

    let scannedUsers = 0;
    let scannedPosts = 0;
    let deadlineReached = false;
    const keptUsers = [];

    const postVerdict = (raw) => {
      if (!raw.text) return { ok: false, reason: 'no_text' };
      if (!classifyCarSale(raw.text).isCarSale) return { ok: false, reason: 'not_car_sale' };
      const date = parseFacebookTime(raw.postedAt);
      if (!date) return { ok: false, reason: 'posted_at_unknown' };
      if (!isWithinWindow(date, windowDays)) return { ok: false, reason: 'outside_window' };
      return { ok: true };
    };

    for (const user of following.users) {
      if (Date.now() >= deadline) {
        deadlineReached = true;
        skipped.push({ stage: 'user', target: user.profileUrl, reason: 'deadline_reached' });
        break;
      }

      scannedUsers += 1;
      progress(
        ctx,
        Math.min(95, 20 + Math.round((72 * (scannedUsers - 1)) / following.users.length)),
        `scanning ${user.name ?? user.profileUrl}`,
      );

      let state;
      try {
        await navigate(page, user.profileUrl, ctx, deadline);
        state = await assertSession(page, ctx, accountRef, headless, `profile ${user.profileUrl}`);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        skipped.push({ stage: 'user', target: user.profileUrl, reason: 'profile_load_failed' });
        log(ctx, 'warn', `skipping ${user.profileUrl}: ${error?.message ?? error}`);
        continue;
      }
      if (state.unavailable) {
        skipped.push({ stage: 'user', target: user.profileUrl, reason: 'profile_unavailable' });
        continue;
      }

      // 首屏帖子可能晚于 domcontentloaded 出现；等不到也继续，后面滚动再试。
      try {
        await ctx.sdk.abortable(
          page.waitForSelector('div[role="article"], [role="article"]', {
            state: 'attached',
            timeout: timeoutFor(deadline, WAIT_FIRST_ARTICLE_MS),
          }),
          ctx.signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        log(ctx, 'warn', `no article appeared on ${user.profileUrl}; will retry while scrolling`);
      }

      const rawPosts = [];
      const seenPosts = new Set();
      const mergePosts = (incoming) => {
        let added = 0;
        for (const raw of Array.isArray(incoming) ? incoming : []) {
          const url = pickPermalink(raw?.hrefs);
          const text = cleanInline(raw?.text);
          const postedAt = typeof raw?.postedAt === 'string' ? raw.postedAt : null;
          if (!url && !text) continue;
          const key = url ?? `text:${text}|${postedAt ?? ''}`;
          if (seenPosts.has(key)) continue;
          seenPosts.add(key);
          rawPosts.push({ url, text: text || null, postedAt });
          added += 1;
          if (rawPosts.length >= MAX_RAW_POSTS_PER_USER) break;
        }
        return added;
      };

      const countQualifying = () => {
        let count = 0;
        for (const raw of rawPosts) {
          if (postVerdict(raw).ok) {
            count += 1;
            if (count >= maxPostsPerUser) return count;
          }
        }
        return count;
      };

      let outcome;
      try {
        outcome = await scrollCollect(page, ctx, deadline, {
          extract: extractProfilePosts,
          args: { limit: MAX_RAW_POSTS_PER_USER },
          merge: mergePosts,
          done: () => countQualifying() >= maxPostsPerUser
            || rawPosts.length >= MAX_RAW_POSTS_PER_USER,
        });
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        skipped.push({ stage: 'user', target: user.profileUrl, reason: 'feed_read_failed' });
        log(ctx, 'warn', `could not read feed of ${user.profileUrl}: ${error?.message ?? error}`);
        continue;
      }
      if (outcome.deadlineReached) {
        deadlineReached = true;
        log(ctx, 'warn', `scroll stopped by deadline on ${user.profileUrl}`);
      }

      const qualifying = [];
      for (const raw of rawPosts) {
        const verdict = postVerdict(raw);
        if (!verdict.ok) {
          if (verdict.reason === 'outside_window' || verdict.reason === 'posted_at_unknown') {
            skipped.push({ stage: 'post', target: raw.url ?? user.profileUrl, reason: verdict.reason });
          }
          continue;
        }
        qualifying.push(raw);
        if (qualifying.length >= maxPostsPerUser) break;
      }

      if (qualifying.length === 0) continue;

      const posts = [];
      const replierIndex = new Map();

      for (const raw of qualifying) {
        if (Date.now() >= deadline) {
          deadlineReached = true;
          skipped.push({ stage: 'post', target: raw.url ?? user.profileUrl, reason: 'deadline_reached' });
          break;
        }

        const car = extractCarFields(raw.text ?? '');
        let shouldStop = false;

        if (includeRepliers) {
          if (!raw.url) {
            skipped.push({ stage: 'repliers', target: user.profileUrl, reason: 'no_permalink' });
          } else if (Date.now() >= deadline) {
            deadlineReached = true;
            shouldStop = true;
            skipped.push({ stage: 'repliers', target: raw.url, reason: 'deadline_reached' });
          } else {
            progress(
              ctx,
              Math.min(96, 20 + Math.round((72 * scannedUsers) / following.users.length)),
              `reading comments on ${raw.url}`,
            );
            try {
              const result = await readRepliers(page, raw.url, ctx, deadline, {
                accountRef,
                headless,
              });

              if (shouldReportCommentsUnavailable(result.visibleCount, result.extractedCount)) {
                skipped.push({ stage: 'repliers', target: raw.url, reason: 'comments_unavailable' });
                log(
                  ctx,
                  'warn',
                  `${raw.url} shows ${result.visibleCount} comment(s) but none could be extracted; `
                    + 'recorded as comments_unavailable',
                );
              }

              if (result.deadlineReached) {
                deadlineReached = true;
                shouldStop = true;
                skipped.push({ stage: 'repliers', target: raw.url, reason: 'deadline_reached' });
              }

              mergeRepliers(replierIndex, result.repliers, {
                sellerProfileUrl: user.profileUrl,
                postUrl: raw.url,
                car,
              });
            } catch (error) {
              if (isAbort(error, sdk)) throw error;
              if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
              skipped.push({ stage: 'repliers', target: raw.url, reason: 'comments_unavailable' });
              log(ctx, 'warn', `could not read comments on ${raw.url}: ${error?.message ?? error}`);
            }
          }
        }

        posts.push({
          url: raw.url,
          text: raw.text,
          postedAt: raw.postedAt,
          car,
        });
        scannedPosts += 1;

        if (shouldStop) break;
      }

      if (posts.length === 0) continue;

      keptUsers.push({
        name: user.name,
        profileUrl: user.profileUrl,
        posts,
        repliers: [...replierIndex.values()],
      });
      log(
        ctx,
        'info',
        `${user.name ?? user.profileUrl}: ${posts.length} car-sale post(s), `
          + `${replierIndex.size} replier(s)`,
      );
    }

    /* -------------------- 3) 结果 -------------------- */

    // 预算耗尽且一条汽车帖都没分析到：没有部分结果可返回，按超时处理。
    // 只要已经分析到帖子，就带着 skipped.deadline_reached 返回部分结果，
    // 不让 runner watchdog 直接杀掉整个 run。
    if (scannedPosts === 0 && deadlineReached) {
      throw new sdk.SkillError(
        'page_load_timeout',
        `run timed out before any car-sale post could be analyzed `
          + `(${scannedUsers} followed user(s) scanned)`,
      );
    }

    if (scannedPosts === 0) {
      throw new sdk.SkillError(
        'no_data_found',
        `no car-sale posts from the last ${windowDays} day(s) were readable across `
          + `${scannedUsers} followed user(s); not treated as a successful empty run`,
      );
    }

    const result = buildLeadResult({
      users: keptUsers,
      scannedUsers,
      scannedPosts,
      skipped,
      tookMs: Date.now() - startedAt,
    });

    log(
      ctx,
      'info',
      `done: ${result.scannedUsers} user(s), ${result.scannedPosts} post(s), `
        + `${result.totalLeads} lead(s) in ${result.tookMs}ms`,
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
