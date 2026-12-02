// skill: facebook.vehicle_scan@0.1.0
//
// 一次会话完成 Facebook 车源帖子扫描：
//   关注/好友名单、群组、公共主页、首页信息流 → 逐帖打开永久链接
//   → 每个打开过的帖子都写入 posts[]（无车型/图片帖也上报）
//   → 一级评论里的询价回复写入 inquiries[] → 服务端 ingest 报告。
//
// 硬约束：
//   - 单线程：一个浏览器上下文、一个页面，所有采集串行 await；不并发打开主页/帖子；
//   - 节奏：列表滚动、主页、时间线、评论、帖子之间都有随机间隔；每 N 个主页长停；
//   - 术语表本地判定（data/vehicle_terms.json、data/buyer_terms.json），不调 LLM、不联网补判；
//   - 只做车源帖子扫描：不输出 customers[]，不建客户/线索；
//   - 登录墙 / checkpoint / 验证码 / 限流 → need_human，立即停止，不重试、不绕过；
//   - 只读：不点赞、不评论、不关注、不加好友、不私信、不发帖。

import { createHash } from 'node:crypto';

import {
  InputError,
  buildListUrl,
  cleanInline,
  computeDeadline,
  defaultListUrl,
  extractVehiclesFromText,
  filterProfileLinks,
  inferCountry,
  isWithinWindow,
  maskVehicleOriginMentions,
  normalizeParams,
  parseCommentAuthorName,
  parseCommentPermalink,
  parseFacebookTime,
  parseFeedPostPermalink,
  parsePostPermalink,
  parseProfileLink,
  refHash,
  sanitizeFacebookUrl,
  shouldReportCommentsUnavailable,
  throttleDelayFor,
} from './params.mjs';
import { classifyInquiryText, classifyPostText, loadTermSets } from './terms.mjs';

export const id = 'facebook.vehicle_scan';
export const version = '0.1.7';

/** 未指定群组地址时，source=group 遍历账号自己的群组信息流。 */
const GROUP_FEED_URL = 'https://www.facebook.com/groups/feed/';
/** source=feed：首页「为你推荐 / Suggested for you」信息流。 */
const HOME_FEED_URL = 'https://www.facebook.com/';

const NAV_TIMEOUT_MAX = 45000;
const WAIT_FIRST_ARTICLE_MS = 15000;
const MAX_SCROLL_ROUNDS = 40;
const IDLE_ROUNDS = 3;
const MAX_RAW_POSTS_PER_PROFILE = 60;
const MAX_COMMENT_SCROLL = 4;
const COMMENT_EXPAND_WAIT_MS = 1800;
const MAX_COMMENTERS_PER_POST = 30;
const MAX_FEED_COMMENT_POSTS = 10;

/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

/**
 * Playwright 在浏览器/页面被关闭或进程崩溃后抛出的错误。
 * 出现这类错误后后续所有 profile 都不可能成功，必须让整次 run 失败，
 * 而不是把每个人记成 analyze_failed 后仍返回“成功”的空批次。
 */
export function isBrowserClosedError(error) {
  const text = typeof error === 'string' ? error : String(error?.message ?? error ?? '');
  return /has been closed|has disconnected|browser process (?:exited|closed)|connection closed/i.test(text);
}

/** 日志中只出现不可逆短哈希，绝不打印昵称或完整主页 URL。 */
function hashRef(value) {
  try {
    return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 10);
  } catch {
    return 'unknown';
  }
}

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
  if (!Number.isFinite(ms) || ms <= 0) return;
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

function jitter(base, ratio = 0.4) {
  const delta = Math.floor(base * ratio * Math.random());
  return base + delta;
}

/** 卡片可见评论数：非负数取整，缺失/非法返回 null（不当作 0）。 */
function normalizeCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.round(number);
}

async function navigate(page, url, ctx, deadline, label = 'page') {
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

/** 关注/好友列表页的主页锚点候选；最终过滤在 Node 侧 filterProfileLinks。 */
function extractListCandidates() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();

  const looksLikeProfileHref = (href) => {
    if (!href) return false;
    // 关注/好友页现在返回绝对地址 https://www.facebook.com/profile.php?id=…，
    // 旧逻辑只认以 / 开头的相对地址，导致列表永远 0 人。
    const pathOnly = href.replace(/^https?:\/\/(?:www\.|m\.)?facebook\.com/i, '');
    if (/^\/profile\.php\?id=\d+/.test(pathOnly)) return !/[?&]sk=/.test(pathOnly);
    if (!/^\/[A-Za-z0-9._-]{2,120}\/?$/.test(pathOnly)) return false;
    return !/^\/(?:groups|pages|photo|reel|reels|watch|story|stories|share|marketplace|hashtag|events|home|comet|me|friends|followers|following|search|notifications|messages|bookmarks|saved|settings|help|live|gaming|fundraisers|memories|photos|albums|about|reviews|services|shop|ads|business|developer|notes|places|weather|offers|jobs|public|watchparty|music|podcast|meta|terms|cookie|legal|payments|feed|email|pokes|lists|media|community)\/?$/i.test(pathOnly);
  };

  const scope = document.querySelector('div[role="main"]') || document.body;
  const out = [];
  const seen = new Set();

  for (const anchor of scope.querySelectorAll('a[href]')) {
    if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"]')) {
      continue;
    }
    const href = anchor.getAttribute('href');
    if (!looksLikeProfileHref(href) || seen.has(href)) continue;
    seen.add(href);

    const text = clean(anchor.innerText || anchor.textContent)
      || clean(anchor.getAttribute('aria-label'))
      || clean(anchor.querySelector('img')?.getAttribute('alt'));

    out.push({ href, text: text.slice(0, 120) });
    if (out.length >= 1500) break;
  }

  return out;
}

/** 主页头部：姓名、简介/类别文本行、锚点候选。 */
function extractProfileHeader() {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
  const uiLabels = /^(like|comment|share|reply|see more|view more|follow|following|message|more|add friend|friends|about|photos|videos|reels|check in|点赞|评论|分享|回复|查看更多|关注|发消息|更多|加好友|好友|关于|照片|视频)$/i;

  const main = document.querySelector('div[role="main"]') || document.body;
  const name = clean(document.querySelector('h1')?.innerText || document.querySelector('h1')?.textContent) || null;

  const lines = [];
  const seen = new Set();
  for (const node of main.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
    if (node.closest('nav, [role="navigation"], [role="banner"]')) continue;
    const value = clean(node.innerText);
    if (!value || value.length < 2 || value.length > 300 || uiLabels.test(value)) continue;
    if (value === name || seen.has(value)) continue;
    seen.add(value);
    lines.push(value);
    if (lines.length >= 12) break;
  }

  const links = [];
  for (const anchor of main.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href');
    if (!href) continue;
    links.push({
      href,
      text: clean(anchor.innerText || anchor.textContent).slice(0, 160),
      label: clean(anchor.getAttribute('aria-label')).slice(0, 160),
    });
    if (links.length >= 200) break;
  }

  return { name, headline: lines.slice(0, 4).join(' · '), links };
}

/** 主页时间线帖子：正文、时间、锚点候选。 */
function extractProfilePosts({ limit }) {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|comment|share|reply|see more|view more|follow|following|message|more|点赞|评论|分享|回复|查看更多|关注|发消息|更多)$/i;
  // 卡片底部「12 comments / 查看全部 12 条评论」；读不到返回 null。
  const readCommentCount = (text) => {
    const patterns = [
      /(?:view all|see all|查看全部|查看所有)\s*([\d][\d.,]*\s*[kKmM万]?)\s*(?:comments?|commentaires|comentarios|комментари\w*|条评论|条留言|則留言)/i,
      /([\d][\d.,]*\s*[kKmM万]?)\s*(?:comments?|commentaires|comentarios|комментари\w*|条评论|条留言|則留言)/i,
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(String(text || ''));
      if (!match) continue;
      const raw = String(match[1]).replace(/[,\s]/g, '');
      const suffix = raw.slice(-1).toLowerCase();
      const number = Number.parseFloat(raw);
      if (!Number.isFinite(number) || number < 0) continue;
      const scale = suffix === 'k' ? 1000 : suffix === 'm' ? 1000000 : suffix === '万' ? 10000 : 1;
      return Math.round(number * scale);
    }
    return null;
  };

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
    if (text) text = text.replace(/\s*(?:see more|查看更多|voir plus)$/i, '').trim() || null;
    if (!text) {
      let best = null;
      for (const element of article.querySelectorAll('div[dir="auto"]')) {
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
    if (time) postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;
    if (!postedAt) {
      for (const anchor of article.querySelectorAll('a[href][aria-label]')) {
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
    let commentCount = readCommentCount(article.innerText);
    if (commentCount === null) {
      for (const node of article.querySelectorAll('[aria-label]')) {
        const value = readCommentCount(node.getAttribute('aria-label'));
        if (value !== null) {
          commentCount = value;
          break;
        }
      }
    }
    posts.push({ hrefs, text: text ?? null, postedAt, commentCount });
  }

  return posts;
}

/** 群组 / 主页信息流：作者主页链接 + 帖子正文 + 时间。 */
function extractFeedPosts({ limit }) {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|comment|share|reply|see more|view more|follow|following|message|more|join|joined|点赞|评论|分享|回复|查看更多|关注|发消息|更多|加入)$/i;
  // 卡片底部「12 comments / 查看全部 12 条评论」；读不到返回 null。
  const readCommentCount = (text) => {
    const patterns = [
      /(?:view all|see all|查看全部|查看所有)\s*([\d][\d.,]*\s*[kKmM万]?)\s*(?:comments?|commentaires|comentarios|комментари\w*|条评论|条留言|則留言)/i,
      /([\d][\d.,]*\s*[kKmM万]?)\s*(?:comments?|commentaires|comentarios|комментари\w*|条评论|条留言|則留言)/i,
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(String(text || ''));
      if (!match) continue;
      const raw = String(match[1]).replace(/[,\s]/g, '');
      const suffix = raw.slice(-1).toLowerCase();
      const number = Number.parseFloat(raw);
      if (!Number.isFinite(number) || number < 0) continue;
      const scale = suffix === 'k' ? 1000 : suffix === 'm' ? 1000000 : suffix === '万' ? 10000 : 1;
      return Math.round(number * scale);
    }
    return null;
  };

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
    if (!text) {
      let best = null;
      for (const element of article.querySelectorAll('div[dir="auto"]')) {
        if (element.closest('[role="article"]') !== article) continue;
        const value = clean(element.innerText);
        if (!value || value.length < 2 || uiLabels.test(value)) continue;
        if (!best || value.length > best.length) best = value;
      }
      text = best;
    }

    const hrefs = [];
    for (const anchor of article.querySelectorAll('a[href]')) {
      hrefs.push(anchor.getAttribute('href'));
      if (hrefs.length >= 60) break;
    }

    // 作者必须是卡片头部（profile_name / h2-h4 / strong 里的主页链接），
    // 不能拿卡片里第一个主页锚点：它可能是浏览者、评论者或推荐人。
    const pathOf = (href) => String(href || '').replace(/^https?:\/\/(?:www\.|m\.)?facebook\.com/i, '');
    const isProfilePath = (href) => {
      const path = pathOf(href);
      if (/^\/profile\.php\?id=\d+/.test(path)) return true;
      if (/^\/groups\/\d+\/user\/\d+/.test(path)) return true;
      if (/^\/marketplace\/profile\/\d+/.test(path)) return true;
      return /^\/[A-Za-z0-9._-]{2,120}\/?$/.test(path)
        && !/^\/(?:groups|pages|photo|reel|watch|story|marketplace|hashtag|events|share|login|help|settings|notifications|messages|friends|followers|following|search|videos|photos)\/?$/i.test(path);
    };
    let authorHref = null;
    let authorName = null;
    const headerSelectors = [
      '[data-ad-rendering-role="profile_name"] a[href]',
      'h2 a[href]',
      'h3 a[href]',
      'h4 a[href]',
      'strong a[href]',
    ];
    for (const selector of headerSelectors) {
      for (const anchor of article.querySelectorAll(selector)) {
        const href = anchor.getAttribute('href');
        if (!isProfilePath(href)) continue;
        const label = clean(anchor.innerText || anchor.textContent);
        if (!label || label.length > 100 || uiLabels.test(label)) continue;
        if (/(?:在线状态|online status|指示标|active now)/i.test(label)) continue;
        authorHref = href;
        authorName = label;
        break;
      }
      if (authorHref) break;
    }
    // 兜底：aria-label 明确写 Post by / 作者，或锚点直接位于标题容器内。
    if (!authorHref) {
      for (const anchor of article.querySelectorAll('a[href]')) {
        const href = anchor.getAttribute('href');
        if (!isProfilePath(href)) continue;
        const label = clean(anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent);
        const inHeading = anchor.closest('h2, h3, h4');
        if (!inHeading && !/(?:post by|posted by|author|作者|发帖)/i.test(label)) continue;
        if (!label || label.length > 100 || uiLabels.test(label)) continue;
        authorHref = href;
        authorName = label.replace(/^(?:post by|posted by|author|作者|发帖)[:：\s]*/i, '');
        break;
      }
    }

    let postedAt = null;
    const time = article.querySelector('time');
    if (time) postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;
    // 群组卡片常不带 <time>，把 "2小时前 / 3天前 / 2026年11月24日" 这类可见时间
    // 一并返回，交给 Node 侧的 parseFacebookTime 解析。
    let timeText = null;
    if (!postedAt) {
      const line = clean(article.innerText).split('\n').map((item) => item.trim())
        .find((item) => /(?:\d+\s*(?:分钟|小时|天|周|个月|年)前|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\b\d+\s*(?:m|h|d|w)\b)/.test(item));
      const token = line && line.match(/(?:\d+\s*(?:分钟|小时|天|周|个月|年)前|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\d+\s*(?:m|h|d|w)\b)/i);
      if (token) timeText = token[0];
    }

    if (!text && !authorHref) continue;
    let commentCount = readCommentCount(article.innerText);
    if (commentCount === null) {
      for (const node of article.querySelectorAll('[aria-label]')) {
        const value = readCommentCount(node.getAttribute('aria-label'));
        if (value !== null) {
          commentCount = value;
          break;
        }
      }
    }
    posts.push({ text: text || null, hrefs, authorHref, authorName, postedAt, timeText, commentCount });
  }

  return posts;
}

/** 点开正文的「… 展开 / See more」，只展开文本，不点赞/评论/分享。 */
function expandSeeMore() {
  const pattern = /^(?:…\s*)?(?:see more|展开|voir plus|ver más|mehr anzeigen|المزيد|查看全部\s*\d*\s*条?评论|查看\d+条回复)$/i;
  const candidates = document.querySelectorAll('div[role="button"], span[role="button"], div[tabindex], a[role="button"]');
  let clicked = 0;
  for (const element of candidates) {
    const label = String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
    if (!pattern.test(label)) continue;
    try {
      element.click();
      clicked += 1;
    } catch {
      // 展开失败不影响后续文本抽取。
    }
    if (clicked >= 15) break;
  }
  return clicked;
}

/** 群组页：群 id、规范链接、群名称（h1 优先，退回 document.title）。 */
function extractGroupInfo() {
  const clean = (value) => String(value || '').replace(/​/g, '').replace(/\s+/g, ' ').trim();
  const match = location.pathname.match(/^\/groups\/([^/?#]+)/);
  const id = match ? decodeURIComponent(match[1]) : null;
  const h1 = [...document.querySelectorAll('h1')]
    .map((node) => clean(node.innerText || node.textContent))
    .find((value) => value && !/^(facebook|meta)$/i.test(value)) ?? null;
  const name = h1 || clean(document.title.replace(/\s*\|\s*Facebook\s*$/i, '')) || null;
  return {
    id,
    name,
    url: id ? `https://www.facebook.com/groups/${id}` : `https://www.facebook.com${location.pathname}`,
  };
}

/** 帖子永久链接页：正文、作者、时间（比信息流卡片更干净）。 */
function extractPostPage({ targetId = null } = {}) {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|comment|share|reply|see more|view more|follow|following|message|more|join|joined|点赞|评论|分享|回复|查看更多|关注|发消息|更多|加入)$/i;

  const top = [...document.querySelectorAll('div[role="article"], [role="article"]')]
    .filter((article) => !article.parentElement?.closest('[role="article"]'));
  // 帖子永久链接页可能是“对话框 + 推荐帖子”；必须选包含目标 post id 的那条
  // article，不能拿页面第一条（推荐的别人帖子）。
  let post = top[0] ?? null;
  if (targetId) {
    const hasTarget = (article) => [...article.querySelectorAll('a[href]')]
      .some((a) => String(a.getAttribute('href') || '').includes(targetId));
    const matched = top.find(hasTarget);
    if (matched) {
      post = matched;
    } else {
      const dialog = document.querySelector('div[role="dialog"]');
      const dialogArticles = dialog
        ? [...dialog.querySelectorAll('div[role="article"], [role="article"]')]
          .filter((article) => !article.parentElement?.closest('[role="article"]'))
        : [];
      post = dialogArticles.find(hasTarget) ?? null;
      if (!post) return null;
    }
  }
  if (!post) return null;

  const message = post.querySelector(
    'div[data-ad-preview="message"], div[data-ad-comet-preview="message"], div[data-testid="post_message"]',
  );
  let text = clean(message?.innerText).replace(/\s*(?:see more|查看更多|voir plus)$/i, '').trim();
  if (!text) {
    let best = null;
    for (const element of post.querySelectorAll('div[dir="auto"]')) {
      if (element.closest('[role="article"]') !== post) continue;
      if (element.closest('a')) continue;
      const value = clean(element.innerText);
      if (!value || value.length < 2 || uiLabels.test(value)) continue;
      if (!best || value.length > best.length) best = value;
    }
    text = best ?? '';
  }

  // 作者锚点只认个人主页/群组作者链接。群组帖子页也常见
  // permalink.php?story_fbid=...&id=<uid>（Page 作者），id 就是作者主页 id。
  const authorFromHref = (href) => {
    if (!href) return null;
    try {
      const u = new URL(href, 'https://www.facebook.com');
      if (!/(^|\.)facebook\.com$/i.test(u.hostname)) return null;
      if (u.pathname === '/profile.php') {
        const id = u.searchParams.get('id');
        return id && /^\d+$/.test(id) ? `https://www.facebook.com/profile.php?id=${id}` : null;
      }
      if (u.pathname === '/permalink.php') {
        const id = u.searchParams.get('id');
        return id && /^\d+$/.test(id) ? `https://www.facebook.com/profile.php?id=${id}` : null;
      }
      const groupUser = u.pathname.match(/^\/groups\/\d+\/user\/(\d+)\/?$/);
      if (groupUser) return `https://www.facebook.com/profile.php?id=${groupUser[1]}`;
      if (/^\/[A-Za-z0-9._-]{2,80}\/?$/.test(u.pathname)) {
        const slug = u.pathname.replace(/\/+$/, '');
        if (/^\/(?:groups|pages|photo|reel|watch|story|marketplace|hashtag|events|share|login|help|settings|notifications|messages|friends|followers|following|search|videos|photos)$/i.test(slug)) return null;
        return `https://www.facebook.com${slug}`;
      }
      return null;
    } catch {
      return null;
    }
  };

  let authorHref = null;
  let authorName = null;
  for (const anchor of post.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href');
    if (!href) continue;
    // 评论也是嵌套的 role=article；作者锚点必须属于本帖本身。
    const owner = anchor.parentElement?.closest('[role="article"]');
    if (owner && owner !== post) continue;
    const resolved = authorFromHref(href);
    if (!resolved) continue;
    const label = clean(anchor.innerText || anchor.textContent);
    // 群组页作者锚点同样可能带「在线状态指示标」；保留链接但不当名字。
    if (/(?:在线状态|online status|指示标|active now)/i.test(label)) {
      if (!authorHref) authorHref = resolved;
      continue;
    }
    if (!label || label.length > 100 || uiLabels.test(label) || /^\d+\s*(?:分钟|小时|天|周|个月|年)前$/.test(label)) {
      if (!authorHref) authorHref = resolved;
      continue;
    }
    authorHref = resolved;
    authorName = label;
    break;
  }
  // 作者链接存在但锚点文字是时间/空（Page 以 permalink.php 呈现）时，从
  // 帖子头部标题取名字；标题在群名之后的第一行。
  if (authorHref && !authorName) {
    for (const heading of post.querySelectorAll('h2, h3')) {
      const value = clean(heading.innerText);
      if (value && value.length <= 100 && !uiLabels.test(value)) {
        authorName = value;
        break;
      }
    }
  }

  let postedAt = null;
  const time = post.querySelector('time');
  if (time) postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;  if (!postedAt) {
    const line = clean(post.innerText).split('\n').map((item) => item.trim())
      .find((item) => /(?:\d+\s*(?:分钟|小时|天|周|个月|年)前|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日)/.test(item));
    const token = line && line.match(/(?:\d+\s*(?:分钟|小时|天|周|个月|年)前|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日)/);
    if (token) postedAt = token[0];
  }

  // 帖子自己的永久链接（时间戳/分享链接）。页面被重定向到群信息流时，
  // 首条 article 属于别的帖子，用它对不上目标帖就应跳过。
  let permalink = null;
  for (const anchor of post.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href');
    if (!href) continue;
    if (targetId && !String(href).includes(targetId)) continue;
    if (/\/(?:posts|permalink)\/[A-Za-z0-9._-]+/.test(href) || /(?:story\.php|permalink\.php)\?/.test(href)) {
      permalink = href;
      break;
    }
  }

  // 帖子图片 / 视频封面：纯图片帖没有文字可抽，交给服务端视觉模型判车型。
  // 只收 fbcdn 上的大图（≥300×200），排除头像、表情和界面图标。
  const media = [];
  const seenMedia = new Set();
  const pushMedia = (rawUrl, type, width, height) => {
    const url = String(rawUrl || '').trim();
    if (!url || seenMedia.has(url) || media.length >= 3) return;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return;
    const host = parsed.hostname.toLowerCase();
    if (!(host === 'facebook.com' || host.endsWith('.facebook.com') || host.endsWith('.fbcdn.net'))) return;
    if (!['image', 'video_thumbnail'].includes(type)) return;
    if (!(Number(width) >= 300 && Number(height) >= 200)) return;
    seenMedia.add(url);
    media.push({ url, type, width: Math.round(Number(width)), height: Math.round(Number(height)) });
  };
  for (const image of post.querySelectorAll('img[src], img[srcset]')) {
    // 评论也是嵌套 article；只收本帖自己的图片。
    if (image.closest('[role="article"]') !== post) continue;
    const source = image.currentSrc || image.src
      || String(image.getAttribute('srcset') || '').split(/\s+/)[0] || '';
    pushMedia(source, 'image', image.naturalWidth || image.width, image.naturalHeight || image.height);
    if (media.length >= 3) break;
  }
  for (const video of post.querySelectorAll('video[poster]')) {
    if (video.closest('[role="article"]') !== post) continue;
    pushMedia(video.getAttribute('poster'), 'video_thumbnail', video.videoWidth || 640, video.videoHeight || 360);
    if (media.length >= 3) break;
  }
  if (media.length < 3) {
    for (const element of post.querySelectorAll('div[style*="background-image"]')) {
      if (element.closest('[role="article"]') !== post) continue;
      const match = /url\(["']?(https:[^"')]+)["']?\)/.exec(element.getAttribute('style') || '');
      if (!match) continue;
      pushMedia(match[1], 'image', element.clientWidth, element.clientHeight);
      if (media.length >= 3) break;
    }
  }

  return { text: text || null, authorHref, authorName, postedAt, permalink, media };
}

/** 点开 "View more comments" / "查看更多评论"，只点展开，不点赞/回复/分享。 */
function expandMoreComments() {
  const pattern = /^(?:(?:view|see) (?:all )?\d* ?(?:more )?comments?|view previous comments|view more comments|see more comments|view \d+ more replies?|查看更多评论|查看以前的评论|查看全部\s*\d*\s*条评论|查看\s*\d+\s*条(?:评论|回复)|查看更多|ver más comentarios|afficher plus de commentaires|показать больше комментариев)$/i;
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

/** 帖子详情页一级评论：作者锚点候选、aria-label、正文、时间。 */
function extractCommentThread() {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|reply|share|comment|see more|view more|follow|following|message|more|edited|点赞|回复|分享|评论|查看更多|关注|发消息|更多|已编辑)$/i;

  const articles = Array.from(document.querySelectorAll('div[role="article"], [role="article"]'));
  const topLevel = articles.filter((article) => {
    const parent = article.parentElement;
    return !parent || !parent.closest('[role="article"]');
  });
  const post = topLevel[0] ?? null;
  if (!post) return { comments: [], visibleCount: null };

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
    // Facebook no longer always marks the comment body with dir="auto" or
    // data-ad-preview="message": recent group layouts render it as a plain
    // div/span. Scan all descendants and keep the longest non-action text.
    const textNodes = element.querySelectorAll(
      '[data-ad-preview="message"], div[dir="auto"], span[dir="auto"], div:not([role]), span:not([role])',
    );
    for (const node of textNodes) {
      const value = clean(node.innerText);
      if (!value || uiLabels.test(value)) continue;
      if (/^\d+(?:[.,]\d+)?\s*[kKmMsmhdw]?$/i.test(value)) continue;
      // The action row ("Reply · Share") and wrappers that include it are not
      // the comment body.
      if (/(?:^|\s)(?:reply|share|like|回复|分享|点赞)(?:\s|$)/i.test(value) && value.length < 120) continue;
      if (node.closest('a')) continue;
      if (!comment || value.length > comment.length) comment = value;
      if (comment.length > 2000) break;
    }

    let postedAt = null;
    const time = element.querySelector('time');
    if (time) postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;

    // 评论时间戳链接带 ?comment_id=…，就是这条回复的详情地址。
    let commentHref = null;
    for (const anchor of anchors) {
      if (/[?&]comment_id=/.test(anchor.href)) {
        commentHref = anchor.href;
        break;
      }
    }

    if (!ariaLabel && !comment && anchors.length === 0) return null;
    return { ariaLabel, anchors, comment, postedAt, commentHref };
  };

  const comments = [];
  for (const element of post.querySelectorAll('[role="article"]')) {
    const owner = element.parentElement?.closest('[role="article"]');
    if (owner !== post) continue;
    const parsed = readComment(element);
    // A comment without text cannot produce an inquiry; keeping it would also
    // suppress the text-recovery fallbacks below.
    if (parsed?.comment) comments.push(parsed);
    if (comments.length >= 100) break;
  }

  // 新版帖子页的一级评论有时不是帖子的嵌套 article，而是顶层兄弟节点。
  // 用 Facebook 的 “Comment by …” aria-label 兜底定位，避免明明有评论却抽到 0。
  if (comments.length === 0) {
    const seenArticles = new Set();
    for (const node of document.querySelectorAll('[aria-label]')) {
      const label = clean(node.getAttribute('aria-label'));
      if (!/^comment by\s+/i.test(label)) continue;
      const article = node.closest('[role="article"]') ?? node.parentElement;
      if (!article || article === post || seenArticles.has(article)) continue;
      seenArticles.add(article);
      const parsed = readComment(article);
      if (parsed?.comment) {
        comments.push({ ...parsed, ariaLabel: parsed.ariaLabel || label });
      }
      if (comments.length >= 100) break;
    }
  }
  // 仍没有正文时，扫描页面上所有非帖子 article（评论可能是顶层兄弟而非帖子的
  // 子节点）。评论的显著特征是带 Reply/回复 操作行；用它过滤掉推荐帖子。
  if (!comments.some((item) => item.comment)) {
    const seenText = new Set(comments.map((item) => item.comment).filter(Boolean));
    for (const article of articles) {
      if (article === post || article.contains(post)) continue;
      if (!/(?:^|\s)(?:reply|回复)(?:\s|$)/i.test(clean(article.innerText))) continue;
      const parsed = readComment(article);
      if (!parsed?.comment) continue;
      const key = parsed.comment.slice(0, 120);
      if (seenText.has(key)) continue;
      seenText.add(key);
      comments.push(parsed);
      if (comments.length >= 100) break;
    }
  }

  // 页面上「12 comments / 查看全部 12 条评论」等可见计数。抽不到给 null，
  // 由 readInquiriesForPost 用 shouldReportCommentsUnavailable 判断
  // “显示有评论但一条都没抽到”。
  const readVisibleCount = () => {
    const pattern = /([\d][\d.,]*\s*[kKmM]?)\s*(?:comments?|commentaires|comentarios|комментари\w*|条评论|条留言|則留言)/i;
    let max = null;
    const nodes = document.querySelectorAll('[aria-label], [role="button"], span, a[href]');
    let inspected = 0;
    for (const node of nodes) {
      if (inspected >= 600) break;
      inspected += 1;
      const label = `${node.getAttribute?.('aria-label') || ''} ${node.innerText || node.textContent || ''}`;
      const match = pattern.exec(label);
      if (!match) continue;
      const raw = match[1].trim();
      const suffix = /([kKmM])$/.exec(raw);
      const numberPart = raw.replace(/[kKmM]$/i, '').replace(/,/g, '');
      const base = Number(suffix ? numberPart : numberPart.replace(/\.(?=\d{3}$)/, ''));
      if (!Number.isFinite(base)) continue;
      const value = Math.round(base * (suffix ? (suffix[1].toLowerCase() === 'k' ? 1000 : 1000000) : 1));
      if (max === null || value > max) max = value;
    }
    return max;
  };

  return { comments, visibleCount: readVisibleCount() ?? comments.length };
}

/* ------------------------------------------------------------------ */
/* 会话状态 / 登录墙                                                    */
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
        blocked: /temporarily blocked|we limit how often|unusual activity|account has been (?:locked|disabled|suspended)|temporarily restricted|操作过于频繁|账号已被限制|账号已被锁定|确认你是真人|安全检查/.test(body),
        emptyList: /not following anyone|aren't following anyone|no friends to show|no one to show|还没有关注|未关注任何人|还没有好友|暂无好友/.test(body),
      };
    }),
    ctx.signal,
  );
}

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
  if (state.checkpoint || (state.loginForm && !state.hasFeed) || (state.loginText && !state.hasFeed)) {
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
/* 滚动采集                                                             */
/* ------------------------------------------------------------------ */

async function scrollCollect(page, ctx, deadline, { extract, args, merge, done, scrollWaitMs, beforeExtract = null }) {
  let idle = 0;
  let rounds = 0;

  while (rounds < MAX_SCROLL_ROUNDS && idle < IDLE_ROUNDS) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (Date.now() >= deadline) return { deadlineReached: true, stoppedBy: 'deadline' };

    if (beforeExtract) {
      try {
        const clicked = await ctx.sdk.abortable(page.evaluate(beforeExtract), ctx.signal);
        if (Number(clicked) > 0) log(ctx, 'info', `expanded ${clicked} collapsed block(s)`);
        // 展开是 React 状态更新，等一帧再读正文。
        await sleepAbortable(ctx, 500);
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
      }
    }

    let data;
    try {
      data = await ctx.sdk.abortable(page.evaluate(extract, args), ctx.signal);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      throw new ctx.sdk.SkillError('page_load_timeout', `failed to read page: ${scrubMessage(error)}`);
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
    await sleepAbortable(ctx, scrollWaitMs);
    const heightAfter = await ctx.sdk.abortable(
      page.evaluate(() => document.body?.scrollHeight || 0),
      ctx.signal,
    );

    if (added > 0) idle = 0;
    else if (heightAfter === heightBefore) idle += 1;

    rounds += 1;
  }

  const deadlineReached = Date.now() >= deadline;
  return {
    deadlineReached,
    stoppedBy: deadlineReached ? 'deadline' : (idle >= IDLE_ROUNDS ? 'idle' : 'max_rounds'),
  };
}

/* ------------------------------------------------------------------ */
/* 名单采集                                                             */
/* ------------------------------------------------------------------ */

async function resolveSelfProfile(page, ctx, deadline, { accountRef, headless }) {
  try {
    await navigate(page, 'https://www.facebook.com/me', ctx, deadline, 'self profile');
    await assertSession(page, ctx, accountRef, headless, 'self profile');
    const profile = parseProfileLink(page.url());
    if (profile) return profile.profileUrl;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
    log(ctx, 'warn', `could not resolve current account: ${scrubMessage(error)}`);
  }
  return null;
}

/**
 * source=group 且没有显式 groupUrls 时，从「我的群组」列表发现已加入的群。
 * 返回规范化群链接；失败返回空数组，由调用方回退到 /groups/feed。
 */
async function discoverJoinedGroups(page, ctx, deadline, { accountRef, headless, limit = 20 }) {
  const url = 'https://www.facebook.com/groups/joins/';
  try {
    await navigate(page, url, ctx, deadline, 'joined groups');
    await assertSession(page, ctx, accountRef, headless, 'joined groups');
    const skip = new Set(['feed', 'joins', 'discover', 'categories', 'search', 'create', 'your_groups']);
    const groups = [];
    const seen = new Set();
    let idleRounds = 0;
    for (let round = 0; round < 12 && groups.length < limit && Date.now() < deadline; round += 1) {
      const hrefs = await ctx.sdk.abortable(page.evaluate(() => {
        const out = [];
        for (const anchor of document.querySelectorAll('a[href*="/groups/"]')) {
          const href = anchor.href || '';
          if (href) out.push(href);
        }
        return out;
      }), ctx.signal);
      let added = 0;
      for (const href of Array.isArray(hrefs) ? hrefs : []) {
        const match = String(href).match(/\/groups\/([^/?#]+)/i);
        if (!match || skip.has(match[1].toLowerCase())) continue;
        const normalized = `https://www.facebook.com/groups/${match[1]}`;
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        groups.push(normalized);
        added += 1;
        if (groups.length >= limit) break;
      }
      idleRounds = added === 0 ? idleRounds + 1 : 0;
      if (groups.length >= limit || idleRounds >= 2) break;
      await ctx.sdk.abortable(page.evaluate(() => window.scrollBy(0, window.innerHeight * 2)), ctx.signal)
        .catch(() => {});
      await sleepAbortable(ctx, 1200 + Math.floor(Math.random() * 600));
    }
    log(ctx, 'info', `discovered ${groups.length} joined group(s)`);
    return groups;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `group discovery failed: ${scrubMessage(error)}`);
    return [];
  }
}
async function collectList(page, ctx, deadline, options) {
  const { kind, accountRef, headless, maxPeople, selfProfileUrl, scrollWaitMs, minDelayMs, maxDelayMs } = options;
  const users = [];
  const seen = new Set();

  const mergeCandidates = (candidates) => {
    const filtered = filterProfileLinks(candidates, undefined, {
      excludeProfileUrls: selfProfileUrl ? [selfProfileUrl] : [],
    });
    let added = 0;
    for (const user of filtered) {
      if (seen.has(user.profileUrl)) continue;
      seen.add(user.profileUrl);
      users.push({ name: user.name, profileUrl: user.profileUrl, userId: user.userId, source: kind });
      added += 1;
      if (users.length >= maxPeople) break;
    }
    return added;
  };

  const attempt = async (url, label) => {
    await navigate(page, url, ctx, deadline, label);
    const state = await assertSession(page, ctx, accountRef, headless, label);
    if (state.unavailable) return { state, deadlineReached: false };
    const outcome = await scrollCollect(page, ctx, deadline, {
      extract: extractListCandidates,
      args: undefined,
      merge: mergeCandidates,
      done: () => users.length >= maxPeople,
      scrollWaitMs: jitter(Math.round((minDelayMs + maxDelayMs) / 2)),
    });
    if (outcome.deadlineReached) log(ctx, 'warn', `scroll stopped by deadline while reading ${label}`);
    return { state, deadlineReached: outcome.deadlineReached, stoppedBy: outcome.stoppedBy };
  };

  let result = await attempt(defaultListUrl(kind), `${kind} list`);
  log(ctx, 'info', `opened ${kind} list, ${users.length} profile link(s) so far`);

  if (users.length === 0 && Date.now() < deadline && selfProfileUrl) {
    const fallback = buildListUrl(selfProfileUrl, kind);
    if (fallback) {
      progress(ctx, 12, `trying profile ${kind} tab`);
      try {
        result = await attempt(fallback, `profile ${kind} tab`);
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
        log(ctx, 'warn', `profile ${kind} tab fallback failed: ${scrubMessage(error)}`);
      }
    }
  }

  return { users, state: result?.state ?? null, deadlineReached: result?.deadlineReached ?? false };
}

/* ------------------------------------------------------------------ */
/* 帖子 → 车型                                                          */
/* ------------------------------------------------------------------ */

function pickPermalink(hrefs) {
  const list = Array.isArray(hrefs) ? hrefs : [];
  const isPhotoHref = (href) => /\/photo(?:\.php)?(?:\/|\?|$)|\/[^/]+\/photos\//i.test(href);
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

/** 信息流帖子的永久链接：个人/Page 帖或群组帖（/groups/<id>/posts/<post>）。 */
function pickFeedPermalink(hrefs) {
  const list = Array.isArray(hrefs) ? hrefs : [];
  const isPhotoHref = (href) => /\/photo(?:\.php)?(?:\/|\?|$)|\/[^/]+\/photos\//i.test(href);
  for (const href of list) {
    if (isPhotoHref(href)) continue;
    const permalink = parseFeedPostPermalink(href);
    if (permalink) return permalink;
  }
  for (const href of list) {
    const permalink = parseFeedPostPermalink(href);
    if (permalink) return permalink;
  }
  return null;
}

/** 帖子页是否仍停在目标帖子：被重定向到群首页/登录页时不能拿首条帖子顶替。 */
function postPermalinkMatches(currentUrl, targetUrl) {
  const idOf = (value) => {
    try {
      const u = new URL(value, 'https://www.facebook.com');
      if (!/(^|\.)facebook\.com$/i.test(u.hostname)) return null;
      const byPath = u.pathname.match(/\/(?:posts|permalink)\/([^/?#]+)/);
      if (byPath) return byPath[1];
      return u.searchParams.get('story_fbid');
    } catch {
      return null;
    }
  };
  const target = idOf(targetUrl);
  if (!target) return true;
  return idOf(currentUrl) === target;
}

/**
 * 用本地术语表把一条帖子变成车辆关联。
 * 返回 { kind, vehicles, analysis }；kind=ignore 时 vehicles 为空。
 */
function vehiclesFromPost(post, terms, exchangeRates) {
  const text = post?.text;
  const analysis = classifyPostText(text, terms);
  if (analysis.kind === 'ignore') return { kind: 'ignore', analysis, vehicles: [] };

  const relationType = analysis.kind === 'sell'
    ? 'sell'
    : analysis.kind === 'procure_intent'
      ? 'procure_intent'
      : 'buy_intent';
  const vehicles = extractVehiclesFromText(text, {
    terms,
    relationType,
    sourcePostUrl: post.url ?? null,
    targetPostUrl: null,
    postedAt: post.postedAt ?? null,
    exchangeRates,
  }).map((vehicle) => ({ ...vehicle, postText: text }));
  return { kind: analysis.kind, analysis, vehicles };
}

/* ------------------------------------------------------------------ */
/* 单人主页分析                                                         */
/* ------------------------------------------------------------------ */

function pickPageUrl(links, profileUrl) {
  for (const link of Array.isArray(links) ? links : []) {
    const parsed = parseProfileLink(link?.href);
    if (!parsed || parsed.profileUrl === profileUrl) continue;
    const context = `${link.text || ''} ${link.label || ''}`.toLowerCase();
    if (/page|主页|公共主页/.test(context)) return parsed.profileUrl;
  }
  return null;
}

/** 主页 tel: 链接里的电话（结构化联系方式，未必出现在 headline 文本里）。 */
/* ------------------------------------------------------------------ */
/* 车源帖子报告                                                         */
/* ------------------------------------------------------------------ */

const POST_TEXT_MAX = 1000;
const INQUIRY_TEXT_MAX = 1000;
const SKIPPED_LIMIT = 200;

function emptyGroup() {
  return { id: '', url: '', name: '' };
}

function emptyDict() {
  return {
    brand: '',
    brandNormalized: '',
    model: '',
    modelNormalized: '',
    year: null,
    priceText: '',
    price: null,
    currency: '',
    condition: 'unknown',
  };
}

function nullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function dictFromVehicle(vehicle) {
  if (!vehicle) return emptyDict();
  return {
    brand: cleanInline(vehicle.brand) || '',
    brandNormalized: cleanInline(vehicle.brandNormalized ?? vehicle.brand) || '',
    model: cleanInline(vehicle.model) || '',
    modelNormalized: cleanInline(vehicle.modelNormalized ?? vehicle.model) || '',
    year: nullableNumber(vehicle.year),
    priceText: cleanInline(vehicle.priceText) || '',
    price: nullableNumber(vehicle.price),
    currency: cleanInline(vehicle.currency) || '',
    condition: cleanInline(vehicle.condition) || 'unknown',
  };
}

function authorRecord(profile, name) {
  return {
    uid: profile?.userId ? String(profile.userId) : '',
    name: cleanInline(name) || '',
    profileUrl: sanitizeFacebookUrl(profile?.profileUrl) || '',
  };
}

function groupRecord(group) {
  if (!group) return emptyGroup();
  return {
    id: group.id ? String(group.id) : '',
    url: sanitizeFacebookUrl(group.url) || '',
    name: cleanInline(group.name) || '',
  };
}

function rfc3339(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function dealerTypeFromAnalysis(analysis, countryCode) {
  const kind = analysis?.kind;
  if (kind === 'sell') {
    return String(countryCode || '').toUpperCase() === 'CN' ? 'exporter' : 'dealer';
  }
  if (kind === 'buy_intent') return 'buyer';
  if (kind === 'procure_intent') return 'procurement';
  return '';
}

function vehicleLocation(text, groupText, fallbackCountry) {
  // 车辆所在地 ≠ 卖家所在地：电话区号只说明联系方式（跨境 WhatsApp 号很常见），
  // "Belgium standard / Direct Japan" 只说明进口来源，都要先剔除。
  const location = inferCountry({
    postsText: text ? [maskVehicleOriginMentions(text)] : [],
    groupText: groupText ? maskVehicleOriginMentions(groupText) : '',
    ignorePhone: true,
  });
  if (location?.countryCode) return location;
  return fallbackCountry ?? { countryCode: '', countryName: '', region: '', city: '', countrySource: 'unknown', countryConfidence: 0 };
}

function makePostRecord({
  url, text, postedAt, group, author, commentCount, dealerType, dealerCountryCode,
  country, dict, media,
}) {
  const location = country ?? {};
  return {
    url: sanitizeFacebookUrl(url) || '',
    text: cleanInline(text).slice(0, POST_TEXT_MAX),
    postedAt: rfc3339(postedAt),
    group: groupRecord(group),
    author: author && typeof author === 'object' ? author : authorRecord(null, ''),
    commentCount: normalizeCount(commentCount) ?? 0,
    dealerType: dealerType || '',
    dealerCountryCode: String(dealerCountryCode || '').toUpperCase(),
    // Vehicle location, not the author's country: post text first, group second.
    countryCode: String(location.countryCode || '').toUpperCase(),
    countryName: location.countryName ?? '',
    region: location.region ?? '',
    city: location.city ?? '',
    countrySource: location.countrySource ?? 'unknown',
    countryConfidence: Number.isFinite(location.countryConfidence) ? location.countryConfidence : 0,
    media: sanitizePostMedia(media),
    dict: dict ?? emptyDict(),
  };
}

/** 帖子图片/视频封面，最多 3 条；只保留 fbcdn/https 大图，服务端再决定是否送视觉模型。 */
function sanitizePostMedia(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const url = String(item.url || '').trim();
    if (!url || seen.has(url)) continue;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue;
    const host = parsed.hostname.toLowerCase();
    if (!(host === 'facebook.com' || host.endsWith('.facebook.com') || host.endsWith('.fbcdn.net'))) continue;
    const type = String(item.type || '');
    if (!['image', 'video_thumbnail'].includes(type)) continue;
    const width = Number(item.width);
    const height = Number(item.height);
    if (!(width >= 300 && height >= 200)) continue;
    seen.add(url);
    out.push({ url, type, width: Math.round(width), height: Math.round(height) });
    if (out.length >= 3) break;
  }
  return out;
}

function normalizeSkipped(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const stage = cleanInline(entry?.stage) || '';
    const reason = cleanInline(entry?.reason) || '';
    const target = String(entry?.target ?? '');
    const key = `${stage}|${target}|${reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ stage, target, reason });
    if (out.length >= SKIPPED_LIMIT) break;
  }
  return out;
}

/** 车源帖子报告：字段名与 POST /api/admin/v1/social/vehicle-posts/ingest 完全一致。 */
export function buildVehicleReport({
  sourceMode, batchKey = null, posts = [], inquiries = [], skipped = [], tookMs = 0,
}) {
  const safePosts = Array.isArray(posts) ? posts : [];
  const safeInquiries = Array.isArray(inquiries) ? inquiries : [];
  const safeSkipped = normalizeSkipped(skipped);
  const report = {
    site: 'facebook.com',
    sourceMode,
  };
  if (batchKey) report.batchKey = batchKey;
  report.posts = safePosts;
  report.inquiries = safeInquiries;
  report.counts = {
    posts: safePosts.length,
    inquiries: safeInquiries.length,
    skipped: safeSkipped.length,
  };
  report.skipped = safeSkipped;
  report.tookMs = Math.max(0, Math.round(Number(tookMs) || 0));
  return report;
}

/* ------------------------------------------------------------------ */
/* 评论区询价                                                           */
/* ------------------------------------------------------------------ */

/**
 * 打开帖子永久链接，展开并读取一级评论；只写命中询价的回复，不要求作者是 dealer。
 * 页面显示有评论却一条都抽不到时记 comments_unavailable，绝不伪造。
 */
async function readInquiriesForPost(page, ctx, deadline, {
  postUrl, terms, maxCommentsPerPost, commentPauseMs, seenInquiries,
}) {
  const result = { inquiries: [], skipped: [], commentCount: 0 };
  await navigate(page, postUrl, ctx, deadline, 'post permalink');
  if (!postPermalinkMatches(page.url(), postUrl)) {
    result.skipped.push({ stage: 'comments', target: postUrl, reason: 'post_redirected' });
    return result;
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
    log(ctx, 'warn', 'post permalink showed no article; comments may be unavailable');
  }

  let deadlineHit = false;
  for (let round = 0; round < MAX_COMMENT_SCROLL; round += 1) {
    if (Date.now() >= deadline) {
      deadlineHit = true;
      result.skipped.push({ stage: 'comments', target: postUrl, reason: 'deadline_reached' });
      break;
    }
    let clicked = false;
    try {
      clicked = await ctx.sdk.abortable(page.evaluate(expandMoreComments), ctx.signal);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      break;
    }
    if (!clicked) break;
    await sleepAbortable(ctx, COMMENT_EXPAND_WAIT_MS + Math.floor(Math.random() * 900));
  }
  if (deadlineHit) return result;

  // 评论在首屏下方，先滚动触发懒加载，再抽取。
  for (let round = 0; round < 3; round += 1) {
    try {
      await ctx.sdk.abortable(page.evaluate(() => window.scrollBy(0, 1400)), ctx.signal);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      break;
    }
    await sleepAbortable(ctx, 700);
  }
  try {
    await ctx.sdk.abortable(page.evaluate(expandMoreComments), ctx.signal);
  } catch {
    // 展开失败不影响已渲染评论的抽取。
  }

  let thread;
  try {
    thread = await ctx.sdk.abortable(page.evaluate(extractCommentThread), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    result.skipped.push({ stage: 'comments', target: postUrl, reason: 'comments_unavailable' });
    return result;
  }

  const comments = Array.isArray(thread?.comments) ? thread.comments : [];
  result.commentCount = comments.length;
  if (comments.length === 0) {
    if (shouldReportCommentsUnavailable(thread?.visibleCount, comments.length)) {
      result.skipped.push({ stage: 'comments', target: postUrl, reason: 'comments_unavailable' });
    }
    return result;
  }

  for (const comment of comments) {
    if (result.inquiries.length >= maxCommentsPerPost) break;
    const text = cleanInline(comment?.comment);
    if (!text) continue;
    const verdict = classifyInquiryText(text, terms);
    if (!verdict.valid) continue;

    const candidates = filterProfileLinks(
      (Array.isArray(comment?.anchors) ? comment.anchors : []).map((anchor) => ({
        href: anchor.href,
        text: anchor.text,
      })),
    );
    const profile = candidates[0] ?? null;
    const commentUrl = sanitizeFacebookUrl(parseCommentPermalink(comment?.commentHref))
      || sanitizeFacebookUrl(postUrl)
      || '';
    const author = authorRecord(
      profile,
      cleanInline(parseCommentAuthorName(comment?.ariaLabel)) || profile?.name || '',
    );
    const matchedTerms = [...new Set(
      (Array.isArray(verdict.matchedTerms) ? verdict.matchedTerms : [])
        .map((term) => cleanInline(term))
        .filter(Boolean),
    )].slice(0, 10);
    const confidence = Math.round(
      Math.min(0.9, 0.6 + Math.min(0.3, matchedTerms.length * 0.05)) * 10000,
    ) / 10000;

    const authorKey = author.uid || author.profileUrl || author.name;
    const key = `${commentUrl}|${authorKey}|${rfc3339(comment?.postedAt)}|${text.slice(0, 120)}`;
    if (seenInquiries.has(key)) continue;
    seenInquiries.add(key);

    result.inquiries.push({
      postUrl: sanitizeFacebookUrl(postUrl) || '',
      commentUrl,
      text: text.slice(0, INQUIRY_TEXT_MAX),
      postedAt: rfc3339(comment?.postedAt),
      author,
      matchedTerms,
      confidence,
    });
  }

  if (result.inquiries.length > 0 && commentPauseMs > 0 && Date.now() < deadline) {
    await sleepAbortable(ctx, jitter(commentPauseMs));
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 主页 / 信息流采集                                                    */
/* ------------------------------------------------------------------ */

async function collectProfileTimeline(page, ctx, deadline, person, options, now) {
  const skipped = [];
  await navigate(page, person.profileUrl, ctx, deadline, 'profile');
  const state = await assertSession(page, ctx, options.accountRef, options.headless, 'profile');
  if (state.unavailable) {
    skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'profile_unavailable' });
    return { header: null, posts: [], skipped };
  }

  try {
    await ctx.sdk.abortable(
      page.waitForSelector('div[role="article"], [role="article"], h1', {
        state: 'attached',
        timeout: timeoutFor(deadline, WAIT_FIRST_ARTICLE_MS),
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', 'no profile header appeared');
  }

  let header;
  try {
    header = await ctx.sdk.abortable(page.evaluate(extractProfileHeader), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    header = { name: null, headline: '', links: [] };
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
      rawPosts.push({
        url,
        text: text || '',
        postedAt,
        commentCount: normalizeCount(raw?.commentCount),
      });
      added += 1;
      if (rawPosts.length >= MAX_RAW_POSTS_PER_PROFILE) break;
    }
    return added;
  };

  let outcome;
  try {
    outcome = await scrollCollect(page, ctx, deadline, {
      extract: extractProfilePosts,
      args: { limit: MAX_RAW_POSTS_PER_PROFILE },
      merge: mergePosts,
      done: () => rawPosts.length >= MAX_RAW_POSTS_PER_PROFILE,
      scrollWaitMs: jitter(options.postPauseMs),
    });
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
    skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'feed_read_failed' });
    return { header, posts: [], skipped };
  }
  if (outcome.deadlineReached) {
    skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'deadline_reached' });
  }

  const posts = [];
  for (const raw of rawPosts) {
    const date = parseFacebookTime(raw.postedAt, now);
    if (!date || !isWithinWindow(date, options.xDays, now)) continue;
    posts.push({
      url: raw.url ?? null,
      text: raw.text ?? '',
      postedAt: date,
      commentCount: normalizeCount(raw.commentCount),
    });
    if (posts.length >= options.maxPostsPerDealer) break;
  }

  return { header, posts, skipped };
}

/* ------------------------------------------------------------------ */
/* 入口                                                                 */
/* ------------------------------------------------------------------ */

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const startedAt = Date.now();
  const now = new Date();
  const deadline = computeDeadline(startedAt, options.timeoutMs, ctx.timeoutMs);

  let terms;
  try {
    terms = await loadTermSets(import.meta.url);
  } catch (error) {
    throw new sdk.SkillError('invalid_params', `failed to load local term lists: ${scrubMessage(error)}`);
  }

  const posts = [];
  const inquiries = [];
  const skipped = [];
  const seenPostKeys = new Set();
  const seenInquiries = new Set();
  let scanned = 0;
  let feedCardsSeen = 0;
  let deadlineReached = false;

  const addSkipped = (stage, target, reason) => {
    if (skipped.length >= SKIPPED_LIMIT) return;
    skipped.push({ stage, target: String(target ?? ''), reason });
  };

  const pushPost = (record) => {
    if (posts.length >= options.maxPosts) return false;
    const key = record.url || `text:${record.text}|${record.postedAt}`;
    if (seenPostKeys.has(key)) return false;
    seenPostKeys.add(key);
    posts.push(record);
    return true;
  };

  const handleComments = async (record) => {
    if (!options.includeComments || !record.url) return;
    try {
      const result = await readInquiriesForPost(page, ctx, deadline, {
        postUrl: record.url,
        terms,
        maxCommentsPerPost: options.maxCommentsPerPost,
        commentPauseMs: options.commentPauseMs,
        seenInquiries,
      });
      inquiries.push(...result.inquiries);
      for (const item of result.skipped) addSkipped(item.stage, item.target, item.reason);
      if (result.commentCount > 0) {
        record.commentCount = Math.max(record.commentCount, result.commentCount);
      }
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
      addSkipped('comments', record.url, 'comments_unavailable');
      log(ctx, 'warn', `could not read comments: ${scrubMessage(error)}`);
    }
  };

  let page;
  let handle = null;
  try {
    let profileDir;
    try {
      profileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
    } catch (error) {
      throw new sdk.SkillError(
        'browser_launch_failed',
        `failed to prepare profile dir for ${options.accountRef}: ${scrubMessage(error)}`,
      );
    }

    progress(ctx, 3, 'launching browser');
    const launchPromise = sdk.launchChrome({ profileDir, headless: options.headless }).then((late) => {
      handle = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });

    try {
      handle = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${scrubMessage(error)}`);
    }

    page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    const selfProfileUrl = await resolveSelfProfile(page, ctx, deadline, {
      accountRef: options.accountRef,
      headless: options.headless,
    });

    /* -------------------- 1) 名单 -------------------- */

    const people = [];
    const seenProfiles = new Set();

    for (const profileUrl of options.source === 'feed' ? [] : options.profileUrls) {
      if (people.length >= options.maxPeople) break;
      const parsed = parseProfileLink(profileUrl);
      if (!parsed || seenProfiles.has(parsed.profileUrl)) continue;
      if (selfProfileUrl && parsed.profileUrl === selfProfileUrl) continue;
      seenProfiles.add(parsed.profileUrl);
      people.push({
        name: null,
        profileUrl: parsed.profileUrl,
        userId: parsed.userId,
        source: 'search',
      });
    }

    const kinds = options.skipLists
      ? []
      : (options.source === 'both' ? ['following', 'friends'] : [options.source]);

    for (const kind of kinds) {
      if (people.length >= options.maxPeople) break;
      if (Date.now() >= deadline) {
        deadlineReached = true;
        addSkipped('list', kind, 'deadline_reached');
        break;
      }
      progress(ctx, 8, `opening ${kind} list`);
      let collected;
      try {
        collected = await collectList(page, ctx, deadline, {
          kind,
          accountRef: options.accountRef,
          headless: options.headless,
          maxPeople: options.maxPeople - people.length,
          selfProfileUrl,
          scrollWaitMs: jitter(Math.round((options.minDelayMs + options.maxDelayMs) / 2)),
          minDelayMs: options.minDelayMs,
          maxDelayMs: options.maxDelayMs,
        });
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        if (isBrowserClosedError(error)) {
          throw new sdk.SkillError(
            'browser_launch_failed',
            `browser closed while reading ${kind} list: ${scrubMessage(error)}`,
          );
        }
        addSkipped('list', kind, 'list_read_failed');
        log(ctx, 'warn', `${kind} list failed: ${scrubMessage(error)}`);
        continue;
      }
      if (collected.users.length === 0 && collected.state?.unavailable) {
        addSkipped('list', kind, 'unavailable');
      }
      for (const person of collected.users) {
        if (seenProfiles.has(person.profileUrl)) continue;
        seenProfiles.add(person.profileUrl);
        people.push(person);
        if (people.length >= options.maxPeople) break;
      }
      log(ctx, 'info', `${kind} list: ${people.length} profile(s) queued`);
      if (people.length >= options.maxPeople) break;
    }

    // 自有公共主页：includeOwnPages 时从本人主页链接里找出 Page。
    if (options.source !== 'feed'
      && options.includeOwnPages && options.pageUrls.length === 0 && selfProfileUrl && Date.now() < deadline) {
      try {
        await navigate(page, selfProfileUrl, ctx, deadline, 'self profile');
        const header = await sdk.abortable(page.evaluate(extractProfileHeader), signal);
        const pageUrl = pickPageUrl(header?.links, selfProfileUrl);
        if (pageUrl) options.pageUrls.push(pageUrl);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        log(ctx, 'warn', `could not resolve own pages: ${scrubMessage(error)}`);
      }
    }

    /* -------------------- 2) 主页时间线 -------------------- */

    const profileStarts = [];
    for (const person of people) {
      if (posts.length >= options.maxPosts) {
        addSkipped('profile', person.profileUrl, 'post_limit_reached');
        break;
      }
      if (Date.now() >= deadline) {
        deadlineReached = true;
        addSkipped('profile', person.profileUrl, 'deadline_reached');
        break;
      }

      const throttle = throttleDelayFor(profileStarts, Date.now(), options.maxProfilesPerHour);
      if (throttle > 0) {
        if (Date.now() + throttle >= deadline) {
          deadlineReached = true;
          addSkipped('profile', person.profileUrl, 'hourly_limit');
          break;
        }
        await sleepAbortable(ctx, throttle);
      }

      scanned += 1;
      profileStarts.push(Date.now());
      progress(ctx, Math.min(90, 20 + Math.round((60 * scanned) / Math.max(1, people.length))), 'reading profile');

      let collected;
      try {
        collected = await collectProfileTimeline(page, ctx, deadline, person, options, now);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        if (isBrowserClosedError(error)) {
          throw new sdk.SkillError(
            'browser_launch_failed',
            `browser closed during profile analysis: ${scrubMessage(error)}`,
          );
        }
        addSkipped('profile', person.profileUrl, 'analyze_failed');
        log(ctx, 'warn', `could not analyze profile: ${scrubMessage(error)}`);
        continue;
      }
      for (const item of collected.skipped) addSkipped(item.stage, item.target, item.reason);

      const header = collected.header ?? { name: null, headline: '', links: [] };
      for (const post of collected.posts) {
        if (posts.length >= options.maxPosts) {
          addSkipped('posts', person.profileUrl, 'post_limit_reached');
          break;
        }
        const parsed = vehiclesFromPost(
          { text: post.text, url: post.url, postedAt: post.postedAt?.toISOString?.() ?? null },
          terms,
          options.exchangeRates,
        );
        const country = inferCountry({
          profileUrl: person.profileUrl,
          nameText: cleanInline(header.name) || person.name || '',
          bioText: header.headline ?? '',
          postsText: post.text ? [post.text] : [],
        });
        const record = makePostRecord({
          url: post.url,
          text: post.text,
          postedAt: post.postedAt,
          group: null,
          author: authorRecord(
            { userId: person.userId, profileUrl: person.profileUrl },
            cleanInline(header.name) || person.name || '',
          ),
          commentCount: post.commentCount,
          dealerType: dealerTypeFromAnalysis(parsed.analysis, country.countryCode),
          dealerCountryCode: country.countryCode,
          country: vehicleLocation(post.text, '', country),
          media: post.media ?? [],
          dict: dictFromVehicle(parsed.vehicles[0]),
        });
        if (!pushPost(record)) {
          addSkipped('posts', person.profileUrl, 'post_limit_reached');
          break;
        }
        await handleComments(record);
        if (options.postPauseMs > 0 && Date.now() < deadline) {
          await sleepAbortable(ctx, jitter(options.postPauseMs));
        }
      }

      if (scanned < people.length && posts.length < options.maxPosts && Date.now() < deadline) {
        if (options.longPauseEvery > 0 && scanned % options.longPauseEvery === 0) {
          await sleepAbortable(ctx, jitter(options.longPauseMs, 0.2));
        } else {
          await sleepAbortable(ctx, jitter(options.profilePauseMs));
        }
      }
    }

    /* -------------------- 3) 群组 / 主页 / 信息流 -------------------- */

    let discoveredGroups = [];
    if (options.source === 'group' && options.groupUrls.length === 0) {
      discoveredGroups = await discoverJoinedGroups(page, ctx, deadline, {
        accountRef: options.accountRef,
        headless: options.headless,
        limit: options.groupLimit,
      });
    }
    const feedOnly = options.source === 'feed';
    const groupTargets = feedOnly
      ? []
      : (options.groupUrls.length > 0
        ? options.groupUrls.map((url) => ({ url, kind: 'group' }))
        : (discoveredGroups.length > 0
          ? discoveredGroups.map((url) => ({ url, kind: 'group' }))
          : (options.source === 'group'
            ? [{ url: GROUP_FEED_URL, kind: 'group' }]
            : [])));
    const feedTargets = [
      ...(feedOnly ? [] : options.pageUrls.map((url) => ({ url, kind: 'page' }))),
      ...groupTargets,
      ...(feedOnly ? [{ url: HOME_FEED_URL, kind: 'feed' }] : []),
    ];

    for (const target of feedTargets) {
      if (posts.length >= options.maxPosts) {
        addSkipped(target.kind, target.url, 'post_limit_reached');
        break;
      }
      if (Date.now() >= deadline) {
        deadlineReached = true;
        addSkipped(target.kind, target.url, 'deadline_reached');
        break;
      }
      progress(ctx, 92, `reading ${target.kind} feed`);
      try {
        await navigate(page, target.url, ctx, deadline, `${target.kind} feed`);
        const state = await assertSession(page, ctx, options.accountRef, options.headless, `${target.kind} feed`);

        const isGroupPageUrl = /\/groups\/(?!feed|joins|discover|categories)[^/?#]+/i.test(target.url);
        let group = null;
        if (target.kind === 'group' && isGroupPageUrl) {
          try {
            group = await ctx.sdk.abortable(page.evaluate(extractGroupInfo), ctx.signal);
          } catch (error) {
            if (isAbort(error, sdk)) throw error;
            group = null;
          }
          if (!group?.id) {
            const parsedId = target.url.match(/\/groups\/([^/?#]+)/)?.[1] ?? null;
            group = {
              id: parsedId,
              name: group?.name ?? null,
              url: parsedId ? `https://www.facebook.com/groups/${parsedId}` : target.url,
            };
          }
        } else if (target.kind === 'group') {
          group = { id: '', name: null, url: target.url };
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
          if (isAbort(error, sdk)) throw error;
          log(ctx, 'warn', `no article appeared on ${target.kind} feed`);
        }
        if (state.unavailable) {
          addSkipped(target.kind, target.url, 'unavailable');
          continue;
        }

        const rawPosts = [];
        const perGroup = options.maxPostsPerGroup > 0 ? options.maxPostsPerGroup : options.maxPosts;
        const rawLimit = Math.max(1, Math.min(options.maxPosts - posts.length, perGroup));
        const scrollOutcome = await scrollCollect(page, ctx, deadline, {
          extract: extractFeedPosts,
          args: { limit: rawLimit },
          merge: (incoming) => {
            let added = 0;
            for (const raw of Array.isArray(incoming) ? incoming : []) {
              const url = pickFeedPermalink(raw?.hrefs);
              const key = url ?? `text:${raw?.text ?? ''}|${raw?.timeText ?? ''}`;
              if (rawPosts.some((post) => (post.url ?? `t:${post.text}|${post.timeText}`) === key)) continue;
              rawPosts.push({
                url,
                text: cleanInline(raw?.text) || '',
                timeText: raw?.timeText ?? null,
                postedAt: raw?.postedAt ?? null,
                authorHref: raw?.authorHref ?? null,
                authorName: cleanInline(raw?.authorName) || '',
                commentCount: normalizeCount(raw?.commentCount),
              });
              added += 1;
            }
            return added;
          },
          done: () => rawPosts.length >= rawLimit,
          scrollWaitMs: jitter(options.postPauseMs),
          beforeExtract: expandSeeMore,
        });
        if (scrollOutcome.deadlineReached) {
          deadlineReached = true;
          addSkipped(target.kind, target.url, 'deadline_reached');
        }

        for (const raw of rawPosts) {
          if (posts.length >= options.maxPosts) {
            addSkipped(target.kind, raw.url ?? target.url, 'post_limit_reached');
            break;
          }
          if (Date.now() >= deadline) {
            deadlineReached = true;
            addSkipped(target.kind, raw.url ?? target.url, 'deadline_reached');
            break;
          }
          if (!raw.url) {
            addSkipped(target.kind, refHash(raw.text || target.url), 'no_permalink');
            continue;
          }
          feedCardsSeen += 1;
          try {
            await navigate(page, raw.url, ctx, deadline, `${target.kind} post`);
            if (!postPermalinkMatches(page.url(), raw.url)) {
              addSkipped(target.kind, raw.url, 'post_redirected');
              continue;
            }
            await assertSession(page, ctx, options.accountRef, options.headless, `${target.kind} post`);
            await ctx.sdk.abortable(page.evaluate(expandSeeMore), ctx.signal).catch(() => {});
            await sleepAbortable(ctx, 700);
            const targetPostId = String(raw.url).match(/\/(?:posts|permalink)\/([^/?#]+)/)?.[1]
              ?? new URL(raw.url).searchParams.get('story_fbid');
            const pageInfo = (await ctx.sdk.abortable(
              page.evaluate(extractPostPage, { targetId: targetPostId }),
              ctx.signal,
            )) ?? null;
            if (!pageInfo && target.kind === 'group') {
              addSkipped(target.kind, raw.url, 'post_target_not_found');
              continue;
            }
            if (pageInfo?.permalink && !postPermalinkMatches(pageInfo.permalink, raw.url)) {
              addSkipped(target.kind, raw.url, 'post_redirected');
              continue;
            }
            const postedAtRaw = pageInfo?.postedAt ?? raw.postedAt ?? raw.timeText;
            const date = parseFacebookTime(postedAtRaw, now);
            if (!date || !isWithinWindow(date, options.xDays, now)) {
              addSkipped(target.kind, raw.url, 'outside_window');
              continue;
            }
            const text = cleanInline(pageInfo?.text) || raw.text || '';

            const authorHref = target.kind === 'group' || target.kind === 'feed'
              ? (raw.authorHref ?? pageInfo?.authorHref ?? null)
              : (pageInfo?.authorHref ?? raw.authorHref ?? null);
            const authorProfile = authorHref ? parseProfileLink(authorHref) : null;
            const authorName = cleanInline(pageInfo?.authorName) || raw.authorName || '';

            const country = inferCountry({
              profileUrl: authorProfile?.profileUrl ?? '',
              nameText: authorName,
              bioText: '',
              postsText: text ? [text] : [],
              groupText: target.kind === 'group' ? target.url : '',
            });
            const parsed = vehiclesFromPost(
              { text, url: raw.url, postedAt: date.toISOString() },
              terms,
              options.exchangeRates,
            );
            const record = makePostRecord({
              url: raw.url,
              text,
              postedAt: date,
              group: target.kind === 'group' ? group : null,
              author: authorRecord(authorProfile, authorName),
              commentCount: raw.commentCount,
              dealerType: dealerTypeFromAnalysis(parsed.analysis, country.countryCode),
              dealerCountryCode: country.countryCode,
              country: vehicleLocation(text, target.kind === 'group' ? `${group?.name ?? ''} ${group?.url ?? ''}` : '', country),
              media: pageInfo?.media ?? [],
              dict: dictFromVehicle(parsed.vehicles[0]),
            });
            if (!pushPost(record)) {
              addSkipped(target.kind, raw.url, 'post_limit_reached');
              break;
            }
            await handleComments(record);
          } catch (error) {
            if (isAbort(error, sdk)) throw error;
            if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
            if (isBrowserClosedError(error)) {
              throw new sdk.SkillError(
                'browser_launch_failed',
                `browser closed while reading ${target.kind} post: ${scrubMessage(error)}`,
              );
            }
            addSkipped(target.kind, raw.url, 'post_read_failed');
            log(ctx, 'warn', `${target.kind} post failed: ${scrubMessage(error)}`);
          }
          await sleepAbortable(ctx, jitter(options.postPauseMs));
        }
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        if (isBrowserClosedError(error)) {
          throw new sdk.SkillError(
            'browser_launch_failed',
            `browser closed while reading ${target.kind} feed: ${scrubMessage(error)}`,
          );
        }
        addSkipped(target.kind, target.url, 'feed_read_failed');
        log(ctx, 'warn', `${target.kind} feed failed: ${scrubMessage(error)}`);
      }
    }

    /* -------------------- 4) 报告 -------------------- */

    if (posts.length === 0 && scanned === 0 && feedCardsSeen === 0) {
      if (deadlineReached || Date.now() >= deadline) {
        throw new sdk.SkillError('page_load_timeout', 'run timed out before any post could be read');
      }
      throw new sdk.SkillError(
        'no_data_found',
        options.source === 'feed'
          ? 'no posts could be read from the home feed; check the login state and feed visibility'
          : `no posts could be read from ${options.source} of account ${options.accountRef}; `
            + 'check the login state and the xDays window',
      );
    }

    const report = buildVehicleReport({
      sourceMode: options.source,
      batchKey: options.batchKey,
      posts,
      inquiries,
      skipped,
      tookMs: Date.now() - startedAt,
    });

    log(
      ctx,
      'info',
      `done: ${report.counts.posts} post(s), ${report.counts.inquiries} inquir(ies), `
        + `${report.counts.skipped} skipped`,
    );
    progress(ctx, 100, 'done');
    return report;
  } catch (error) {
    throw toSkillError(error, sdk);
  } finally {
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响结果。
      }
    }
  }
}

// 端到端校验脚本用：复用与 skill 完全相同的页面抽取函数。
export { extractFeedPosts, extractGroupInfo, extractPostPage };
