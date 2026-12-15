// skill: facebook.market_scan@0.1.53
//
// 一次会话完成 Facebook 车商调研：
//   关注/好友名单 → 逐人主页（简介 + 近 xDays 帖）→ 车辆术语判定
//   → 在售车型 / 采购意愿 / 购买意向 → 帖子评论询价 → 契约 §3 报告。
//
// 硬约束（需求 21 §8 / §12）：
//   - 单线程：一个浏览器上下文、一个页面，所有采集串行 await；不并发打开主页/帖子；
//   - 节奏：列表滚动、主页、时间线、评论、车商之间都有随机间隔；每 N 个车商长停；
//   - 术语表本地判定（data/vehicle_terms.json、data/buyer_terms.json），不调 LLM、不联网补判；
//   - 判不了的人/帖直接 ignore，不输出 customer/vehicle，只累计 ignoredCount；
//   - 登录墙 / checkpoint / 验证码 / 限流 → need_human，立即停止，不重试、不绕过；
//   - 只读：不点赞、不评论、不关注、不加好友、不私信、不发帖。

import { createHash } from 'node:crypto';

import { loadBlacklistCache, mergeBlacklistCache } from './local-cache.mjs';
import {
  InputError,
  aggregateCommentStats,
  buildListUrl,
  buildMarketReport,
  buildPostSearchUrl,
  classifyCustomerByTerms,
  cleanInline,
  computeDeadline,
  defaultListUrl,
  detectLanguage,
  extractContact,
  extractVehiclesFromText,
  filterProfileLinks,
  inferCountry,
  isChinaImportingBuyer,
  isWithinWindow,
  looksLikeBuyerCard,
  looksLikeChinaExporter,
  matchVehicleTerms,
  matchesCountryFilters,
  MAX_POSTS_PER_SCAN,
  normalizeGroupUrl,
  normalizeParams,
  parseCommentAuthorName,
  parseCommentPermalink,
  parseFacebookTime,
  parseFeedPostPermalink,
  parsePostPermalink,
  parseProfileLink,
  pickFeedAuthorHref,
  refHash,
  sanitizeFacebookUrl,
  scoreCustomer,
  shouldReportCommentsUnavailable,
  throttleDelayFor,
} from './params.mjs';
import { classifyInquiryText, classifyPostText, loadTermSets } from './terms.mjs';
import { normalizeReelUrl, pickReelAuthorHref } from './reels.mjs';

export const id = 'facebook.market_scan';
export const version = '0.2.32';

/** 未指定群组地址时，source=group 遍历账号自己的群组信息流。 */
const GROUP_FEED_URL = 'https://www.facebook.com/groups/feed/';
/** source=feed：首页「为你推荐 / Suggested for you」信息流。 */
const HOME_FEED_URL = 'https://www.facebook.com/';

/** source=reels：Reels 信息流入口（可用 reelsUrl 覆盖）。 */
const REELS_FEED_URL = 'https://www.facebook.com/reels/';

const NAV_TIMEOUT_MAX = 45000;
const WAIT_FIRST_ARTICLE_MS = 15000;
const MAX_SCROLL_ROUNDS = 40;
const IDLE_ROUNDS = 3;
const MAX_RAW_POSTS_PER_PROFILE = 60;
// 评论深度：滚更多轮、抽更多评论人、在推荐流里打开更多帖子。
const MAX_COMMENT_SCROLL = 12;
const COMMENT_EXPAND_WAIT_MS = 1800;
const MAX_COMMENTERS_PER_POST = 80;
const MAX_FEED_COMMENT_POSTS = 20;
const MAX_REEL_SCROLL_ROUNDS = 12;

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

/**
 * exporter（中国出口商/供货方）是否保留：受 includeExporters 开关与
 * exporterCountries 来源国家名单约束；国家未知时不过度过滤。
 */
export function exporterAllowed(options, country) {
  if (!options?.includeExporters) return false;
  const list = Array.isArray(options?.exporterCountries) ? options.exporterCountries : [];
  if (list.length === 0) return true;
  const code = String(country?.countryCode || '').trim().toUpperCase();
  if (!code) return true;
  return list.includes(code);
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

/** Facebook 是 SPA，goto 期间经常再发一次重定向；这不算失败。 */
function isNavigationRace(error) {
  const text = String(error?.message ?? error ?? '');
  return /interrupted by another navigation|Execution context was destroyed|frame was detached/i.test(text);
}

async function navigate(page, url, ctx, deadline, label = 'page') {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    // /groups/feed 等入口会被 FB 二次重定向（例如跳到 /groups/joins），
    // goto 因此报 interrupted by another navigation。等新页面落稳后继续，
    // 真正的失败（登录墙/网络）交给后面的 assertSession 判定。
    if (isNavigationRace(error)) {
      try {
        await ctx.sdk.abortable(
          page.waitForLoadState('domcontentloaded', { timeout: timeoutFor(deadline, 15000) }),
          ctx.signal,
        );
      } catch (waitError) {
        if (isAbort(waitError, ctx.sdk)) throw waitError;
      }
      await sleepAbortable(ctx, 600);
      return;
    }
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
  // Newer Facebook group layouts render post cards as direct children of
  // [role="feed"] with empty role="article" wrappers (or no article at all).
  // Fall back to feed children when articles carry no readable text.
  const articlesHaveText = topLevel.some((element) => clean(element.innerText).length > 0);
  let cards = topLevel;
  if (!articlesHaveText) {
    const feedCards = [];
    for (const feed of document.querySelectorAll('[role="feed"]')) {
      for (const child of feed.children) {
        const text = clean(child.innerText);
        if (text.length < 20) continue;
        if (/^sort group feed by/i.test(text)) continue;
        feedCards.push(child);
      }
    }
    if (feedCards.length > 0) cards = feedCards;
  }

  const posts = [];
  for (const article of cards) {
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
  // Newer Facebook group layouts render post cards as direct children of
  // [role="feed"] with empty role="article" wrappers (or no article at all).
  // Fall back to feed children when articles carry no readable text.
  const articlesHaveText = topLevel.some((element) => clean(element.innerText).length > 0);
  let cards = topLevel;
  if (!articlesHaveText) {
    const feedCards = [];
    for (const feed of document.querySelectorAll('[role="feed"]')) {
      for (const child of feed.children) {
        const text = clean(child.innerText);
        if (text.length < 20) continue;
        if (/^sort group feed by/i.test(text)) continue;
        feedCards.push(child);
      }
    }
    if (feedCards.length > 0) cards = feedCards;
  }

  const posts = [];
  for (const article of cards) {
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
    if (!authorHref) {
      for (const href of hrefs) {
        if (!isProfilePath(href)) continue;
        const label = clean(String(href));
        if (/\/user\/\d+/.test(label) || /profile\.php\?id=\d+/.test(label) || /^\/[A-Za-z0-9._-]{2,120}\/?$/.test(label)) {
          authorHref = href;
          break;
        }
      }
    }

    let postedAt = null;
    const time = article.querySelector('time');
    if (time) postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;
    // 群组卡片常不带 <time>，把 "2小时前 / 3天前 / 2026年11月24日" 这类可见时间
    // 一并返回，交给 Node 侧的 parseFacebookTime 解析。
    let timeText = null;
    if (!postedAt) {
      const timePattern = /(?:\d+\s*(?:秒|分钟|分|小时|天|日|周|个月|年)\s*前|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\b\d+\s*(?:seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago\b|\b(?:just now|yesterday)\b|\b\d+\s*(?:m|h|d|w)\b)/i;
      const line = clean(article.innerText).split('\n').map((item) => item.trim())
        .find((item) => timePattern.test(item));
      const token = line && line.match(timePattern);
      if (token) timeText = token[0];
    }

    if (!text) {
      const lines = clean(article.innerText).split('\n')
        .map((line) => line.trim())
        .filter((line) => line
          && line.toLowerCase() !== 'facebook'
          && !uiLabels.test(line)
          && !/^(?:like|comment|share|reply|follow|join|joined|see more|view more|more|点赞|评论|分享|回复|关注|加入|查看更多|更多)$/i.test(line)
          && !/^\d+\s*(?:seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago$/i.test(line));
      const joined = lines.join(' ').slice(0, 1500).trim();
      if (joined.length >= 2) text = joined;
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
  const feedCards = [];
  for (const feed of document.querySelectorAll('[role="feed"]')) {
    for (const child of feed.children) {
      const value = clean(child.innerText);
      if (value.length < 20 || /^(?:sort group feed by|sort feed by|排序)/i.test(value)) continue;
      feedCards.push(child);
    }
  }
  const dialogChildren = [];
  for (const dialog of document.querySelectorAll('div[role="dialog"]')) {
    for (const child of dialog.children) {
      if (clean(child.innerText).length >= 20) dialogChildren.push(child);
    }
  }
  const hasText = (el) => clean(el?.innerText).length > 0;
  let cards = top.filter(hasText);
  if (cards.length === 0) cards = feedCards;
  if (cards.length === 0) cards = dialogChildren;
  if (cards.length === 0) cards = top;
  // 帖子永久链接页可能是“对话框 + 推荐帖子”；优先选包含目标 post id 的卡片，
  // 千万别直接拿页面第一条推荐帖。新版群组页可能没有 role=article，
  // 此时在 feed 直接子节点里找，找不到目标 id 才退回第一张有正文的卡片。
  let post = cards[0] ?? null;
  if (targetId) {
    const hasTarget = (card) => {
      const links = [...card.querySelectorAll('a[href]')]
        .some((a) => String(a.getAttribute('href') || '').includes(targetId));
      if (links) return true;
      try { return String(card.innerHTML || '').includes(targetId); } catch { return false; }
    };
    const matched = cards.find(hasTarget);
    if (matched) {
      post = matched;
    } else {
      const dialog = document.querySelector('div[role="dialog"]');
      const dialogCards = dialog
        ? [...dialog.querySelectorAll('div[role="article"], [role="article"]')]
          .filter((article) => !article.parentElement?.closest('[role="article"]'))
        : [];
      post = dialogCards.find(hasTarget) ?? cards.find(hasText) ?? null;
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
      const owner = element.closest('[role="article"]');
      if (owner && owner !== post && clean(owner.innerText).length > 20) continue;
      if (element.closest('a')) continue;
      const value = clean(element.innerText);
      if (!value || value.length < 2 || uiLabels.test(value)) continue;
      if (!best || value.length > best.length) best = value;
    }
    text = best ?? '';
  }
  if (!text) {
    const lines = clean(post.innerText).split('\n').map((line) => line.trim()).filter(Boolean);
    const filtered = lines.filter((line) => !uiLabels.test(line) && !/^\d+\s*(?:分钟|小时|天|周|个月|年)前$/i.test(line));
    text = filtered.join(' ').slice(0, 2000);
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
    // 评论也是嵌套的 role=article；作者锚点必须属于本帖本身（空 wrapper 不算）。
    const owner = anchor.parentElement?.closest('[role="article"]');
    if (owner && owner !== post && clean(owner.innerText).length > 20) continue;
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
  if (time) postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;
  if (!postedAt) {
    const timePattern = /(?:\d+\s*(?:秒|分钟|分|小时|天|日|周|个月|年)\s*前|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|\b\d+\s*(?:seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago\b|\b(?:just now|yesterday)\b|\b\d+\s*(?:m|h|d|w)\b)/i;
    const line = clean(post.innerText).split('\n').map((item) => item.trim())
      .find((item) => timePattern.test(item));
    const token = line && line.match(timePattern);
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

  return { text: text || null, authorHref, authorName, postedAt, permalink };
}

/** Reels 信息流：收集锚点里的 /reel/<id> 链接（未归一，交给 Node 侧处理）。 */
function extractReelLinks() {
  const out = [];
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href');
    if (!href || !/\/reels?\//i.test(href)) continue;
    out.push(href);
    if (out.length >= 200) break;
  }
  return out;
}

/**
 * 单条 Reel 页：作者、正文、时间、评论数。选择器 best-effort：
 * 作者优先卡片头部 profile 链接；正文取最长 [dir=auto]；时间取 <time datetime>。
 */
function extractReelPost() {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|comment|share|reply|see more|view more|follow|following|message|more|send|点赞|评论|分享|回复|查看更多|关注|发消息|更多|发送)$/i;
  const readCommentCount = (text) => {
    const match = /([\d][\d.,]*\s*[kKmM万]?)\s*(?:comments?|commentaires|comentarios|комментари\w*|条评论|条留言|則留言)/i.exec(String(text || ''));
    if (!match) return null;
    const raw = String(match[1]).replace(/[,\s]/g, '');
    const suffix = raw.slice(-1).toLowerCase();
    const number = Number.parseFloat(raw);
    if (!Number.isFinite(number) || number < 0) return null;
    const scale = suffix === 'k' ? 1000 : suffix === 'm' ? 1000000 : suffix === '万' ? 10000 : 1;
    return Math.round(number * scale);
  };

  const dialog = document.querySelector('div[role="dialog"]');
  const root = dialog
    ?? document.querySelector('div[role="article"], article[role="article"]')
    ?? document.querySelector('main')
    ?? document.body;

  const pathOf = (href) => String(href || '').replace(/^https?:\/\/(?:www\.|m\.)?facebook\.com/i, '');
  const isProfilePath = (href) => {
    const path = pathOf(href);
    if (/^\/profile\.php\?id=\d+/.test(path)) return true;
    if (/^\/groups\/\d+\/user\/\d+/.test(path)) return true;
    return /^\/[A-Za-z0-9._-]{2,120}\/?$/.test(path)
      && !/^\/(?:groups|pages|photo|reel|reels|watch|story|marketplace|hashtag|events|share|login|help|settings|notifications|messages|friends|followers|following|search|videos|photos)\/?$/i.test(path);
  };
  const authorFrom = (scope) => {
    const selectors = [
      '[data-ad-rendering-role="profile_name"] a[href]',
      'h2 a[href]',
      'h3 a[href]',
      'h4 a[href]',
      'strong a[href]',
    ];
    for (const selector of selectors) {
      for (const anchor of scope.querySelectorAll(selector)) {
        const href = anchor.getAttribute('href');
        if (!isProfilePath(href)) continue;
        const label = clean(anchor.innerText || anchor.textContent);
        if (!label || label.length > 100 || uiLabels.test(label)) continue;
        return { href, name: label };
      }
    }
    // 兜底 1：aria-label 明确写 Post by / 作者。
    for (const anchor of scope.querySelectorAll('a[href]')) {
      if (!isProfilePath(anchor.getAttribute('href'))) continue;
      const label = clean(anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent);
      if (!/(?:post by|posted by|author|作者|发帖)/i.test(label)) continue;
      return {
        href: anchor.getAttribute('href'),
        name: label.replace(/^(?:post by|posted by|author|作者|发帖)[:：\s]*/i, ''),
      };
    }
    // 兜底 2：Reels 播放页的作者入口经常没有 h2/strong 包裹，只是 header 里
    // 第一个指向个人主页的链接；评论未展开时页面上的第一个个人主页链接
    // 基本就是作者。候选链接文本取 aria-label / 文本 / 头像 alt。
    for (const anchor of scope.querySelectorAll('a[href]')) {
      if (!isProfilePath(anchor.getAttribute('href'))) continue;
      if (anchor.closest('nav, [role="navigation"], [role="banner"]')) continue;
      const label = clean(
        anchor.getAttribute('aria-label')
        || anchor.innerText
        || anchor.textContent
        || anchor.querySelector('img')?.getAttribute('alt'),
      );
      if (!label || label.length > 100 || uiLabels.test(label)) continue;
      if (/^\d+(?:[.,]\d+)?\s*[kKmMsmhdw]?$/i.test(label)) continue;
      return { href: anchor.getAttribute('href'), name: label };
    }
    return { href: null, name: null };
  };
  let author = authorFrom(root);
  if (!author.href && root !== document.body) author = authorFrom(document);

  let caption = '';
  const message = root.querySelector('[data-ad-preview="message"]');
  if (message) caption = clean(message.innerText);
  if (!caption) {
    let best = null;
    for (const element of root.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
      if (element.closest('a')) continue;
      const value = clean(element.innerText);
      if (!value || value.length < 2 || uiLabels.test(value)) continue;
      if (/^\d+(?:[.,]\d+)?\s*[kKmMsmhdw]?$/i.test(value)) continue;
      if (!best || value.length > best.length) best = value;
    }
    caption = best ?? '';
  }

  let postedAt = null;
  const time = root.querySelector('time');
  if (time) postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;

  let commentCount = readCommentCount(root.innerText);
  if (commentCount === null) {
    for (const node of root.querySelectorAll('[aria-label]')) {
      const value = readCommentCount(node.getAttribute('aria-label'));
      if (value !== null) {
        commentCount = value;
        break;
      }
    }
  }

  return {
    authorHref: author.href,
    authorName: author.name,
    caption: caption || null,
    postedAt,
    commentCount,
  };
}

/** Reels 页打开评论：点击 aria-label 含 Comment/评论 的按钮（只读，不写内容）。 */
function openReelComments() {
  for (const element of document.querySelectorAll('[aria-label], [role="button"], button')) {
    const label = String(
      element.getAttribute?.('aria-label') || element.innerText || element.textContent || '',
    ).replace(/\s+/g, ' ').trim();
    if (!/comment|评论/i.test(label)) continue;
    if (/^comment by\s+/i.test(label)) continue;
    try {
      element.click();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Reels 评论弹窗内的评论（含二级回复）：限定 [role="dialog"]，避开 Reel 主体。 */
function extractReelCommentThread() {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const uiLabels = /^(like|reply|share|comment|see more|view more|follow|following|message|more|edited|点赞|回复|分享|评论|查看更多|关注|发消息|更多|已编辑)$/i;
  const MAX_COMMENTS = 150;

  const dialog = document.querySelector('div[role="dialog"]');
  const root = dialog ?? document;
  const articles = Array.from(root.querySelectorAll('[role="article"]'));

  const readComment = (element) => {
    const ariaLabel = clean(element.getAttribute('aria-label')) || null;
    const anchors = [];
    for (const anchor of element.querySelectorAll('a[href]')) {
      const nearest = anchor.parentElement?.closest('[role="article"]');
      if (nearest !== element) continue;
      const href = anchor.getAttribute('href');
      if (!href) continue;
      anchors.push({ href, text: clean(anchor.innerText || anchor.textContent).slice(0, 120) });
      if (anchors.length >= 10) break;
    }
    let comment = null;
    for (const node of element.querySelectorAll(
      '[data-ad-preview="message"], div[dir="auto"], span[dir="auto"]',
    )) {
      const value = clean(node.innerText);
      if (!value || uiLabels.test(value)) continue;
      // 跳过嵌套回复的正文，避免父评论与回复重复。
      const owner = node.closest('[role="article"]');
      if (owner && owner !== element) continue;
      if (/^\d+(?:[.,]\d+)?\s*[kKmMsmhdw]?$/i.test(value)) continue;
      if (/(?:^|\s)(?:reply|share|like|回复|分享|点赞)(?:\s|$)/i.test(value) && value.length < 120) continue;
      if (node.closest('a')) continue;
      if (!comment || value.length > comment.length) comment = value;
      if (comment.length > 2000) break;
    }
    let postedAt = null;
    const time = element.querySelector('time');
    if (time) postedAt = clean(time.getAttribute('datetime')) || clean(time.innerText) || null;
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

  const profileKey = (anchors) => {
    for (const anchor of Array.isArray(anchors) ? anchors : []) {
      try {
        const u = new URL(anchor.href, location.origin);
        if (!/(^|\.)facebook\.com$/i.test(u.hostname)) continue;
        if (u.pathname === '/profile.php') {
          const id = u.searchParams.get('id');
          if (id) return `profile.php?id=${id}`;
        }
        if (/^\/groups\/\d+\/user\/\d+\/?$/.test(u.pathname)) return u.pathname.replace(/\/+$/, '');
        if (/^\/[A-Za-z0-9._-]{2,120}\/?$/.test(u.pathname)) return u.pathname.replace(/\/+$/, '');
      } catch {
        // 非法 href 跳过。
      }
    }
    return '';
  };

  const comments = [];
  const seen = new Set();
  const pushComment = (parsed, fallbackLabel = null) => {
    if (!parsed?.comment) return;
    const key = `${profileKey(parsed.anchors)}|${parsed.comment}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (fallbackLabel && !parsed.ariaLabel) parsed.ariaLabel = fallbackLabel;
    comments.push(parsed);
  };

  for (const article of articles) {
    // Reel 主体那条 article 通常含 <video> 且没有 Reply 操作行，跳过。
    if (article.querySelector('video')
      && !/(?:^|\s)(?:reply|回复)(?:\s|$)/i.test(clean(article.innerText))) continue;
    pushComment(readComment(article));
    if (comments.length >= MAX_COMMENTS) break;
  }
  if (comments.length === 0) {
    for (const node of root.querySelectorAll('[aria-label]')) {
      const label = clean(node.getAttribute('aria-label'));
      if (!/^comment by\s+/i.test(label)) continue;
      const article = node.closest('[role="article"]') ?? node.parentElement;
      if (!article) continue;
      pushComment(readComment(article), label);
      if (comments.length >= MAX_COMMENTS) break;
    }
  }

  const readVisibleCount = () => {
    const pattern = /([\d][\d.,]*\s*[kKmM]?)\s*(?:comments?|commentaires|comentarios|комментари\w*|条评论|条留言|則留言)/i;
    let max = null;
    for (const node of root.querySelectorAll('[aria-label], [role="button"], span, a[href]')) {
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
  // 浏览器上下文拿不到 Node 常量，这里单独定义单帖最多抽取条数。
  const MAX_COMMENTS = 150;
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
      // 父评论的 querySelectorAll 会包含二级回复；跳过属于嵌套 article 的文本，
      // 否则父评论会错误吞掉回复正文，且与回复重复计数。
      const owner = node.closest('[role="article"]');
      if (owner && owner !== element) continue;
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

  // 评论去重键：作者主页链接 + 评论文本。二级回复的作者链接同样来自 anchors。
  const profileKey = (anchors) => {
    for (const anchor of Array.isArray(anchors) ? anchors : []) {
      try {
        const u = new URL(anchor.href, location.origin);
        if (!/(^|\.)facebook\.com$/i.test(u.hostname)) continue;
        if (u.pathname === '/profile.php') {
          const id = u.searchParams.get('id');
          if (id) return `profile.php?id=${id}`;
        }
        if (/^\/groups\/\d+\/user\/\d+\/?$/.test(u.pathname)) return u.pathname.replace(/\/+$/, '');
        if (/^\/[A-Za-z0-9._-]{2,120}\/?$/.test(u.pathname)) return u.pathname.replace(/\/+$/, '');
      } catch {
        // 非法 href 跳过。
      }
    }
    return '';
  };

  const comments = [];
  const seen = new Set();
  const pushComment = (parsed, fallbackLabel = null) => {
    if (!parsed?.comment) return false;
    const key = `${profileKey(parsed.anchors)}|${parsed.comment}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (fallbackLabel && !parsed.ariaLabel) parsed.ariaLabel = fallbackLabel;
    comments.push(parsed);
    return true;
  };

  // 帖子下所有 [role="article"]（含二级回复）都是候选评论；帖子正文是 post
  // 容器本身，不在 querySelectorAll 结果里，不会被当成评论。
  for (const element of post.querySelectorAll('[role="article"]')) {
    pushComment(readComment(element));
    if (comments.length >= MAX_COMMENTS) break;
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
      pushComment(readComment(article), label);
      if (comments.length >= MAX_COMMENTS) break;
    }
  }
  // 仍没有正文时，扫描页面上所有非帖子 article（评论可能是顶层兄弟而非帖子的
  // 子节点）。评论的显著特征是带 Reply/回复 操作行；用它过滤掉推荐帖子。
  if (!comments.some((item) => item.comment)) {
    for (const article of articles) {
      if (article === post || article.contains(post)) continue;
      if (!/(?:^|\s)(?:reply|回复)(?:\s|$)/i.test(clean(article.innerText))) continue;
      pushComment(readComment(article));
      if (comments.length >= MAX_COMMENTS) break;
    }
  }

  // 页面上「12 comments / 查看全部 12 条评论」等可见计数。抽不到给 null，
  // 由 collectCommenters 用 shouldReportCommentsUnavailable 判断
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

/**
 * 首页/群组信息流的可滚动容器高度。2026 版首页是虚拟化滚动容器，
 * document.body 高度不变时 window.scrollBy 不会加载新卡片；取最大的
 * overflowY=auto/scroll 元素，找不到再退回 body。
 */
function feedScrollHeight() {
  let best = null;
  for (const element of document.querySelectorAll('div')) {
    if (element.scrollHeight <= element.clientHeight + 200) continue;
    const style = getComputedStyle(element);
    if (!/(auto|scroll)/.test(style.overflowY)) continue;
    if (!best || element.scrollHeight > best.scrollHeight) best = element;
  }
  return (best ?? document.body)?.scrollHeight || 0;
}

/** 滚动信息流容器；body 也滚一点，兼容非虚拟化布局。 */
function feedScrollStep() {
  let best = null;
  for (const element of document.querySelectorAll('div')) {
    if (element.scrollHeight <= element.clientHeight + 200) continue;
    const style = getComputedStyle(element);
    if (!/(auto|scroll)/.test(style.overflowY)) continue;
    if (!best || element.scrollHeight > best.scrollHeight) best = element;
  }
  if (best) best.scrollBy(0, Math.max(window.innerHeight * 1.2, 900));
  window.scrollBy(0, Math.max(window.innerHeight * 0.8, 600));
}

async function scrollCollect(page, ctx, deadline, {
  extract, args, merge, done, scrollWaitMs, beforeExtract = null, scroll = null,
}) {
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
      // 重定向刚好发生在抽取时：执行上下文被销毁，等新页面渲染后再试一次。
      if (isNavigationRace(error)) {
        await sleepAbortable(ctx, 800);
        try {
          data = await ctx.sdk.abortable(page.evaluate(extract, args), ctx.signal);
        } catch (retryError) {
          if (isAbort(retryError, ctx.sdk)) throw retryError;
          throw new ctx.sdk.SkillError('page_load_timeout', `failed to read page: ${scrubMessage(retryError)}`);
        }
      } else {
        throw new ctx.sdk.SkillError('page_load_timeout', `failed to read page: ${scrubMessage(error)}`);
      }
    }

    const added = merge(data);
    if (done()) return { deadlineReached: Date.now() >= deadline, stoppedBy: 'done' };

    const heightBefore = await ctx.sdk.abortable(
      page.evaluate(
        scroll === 'feed' ? feedScrollHeight : () => document.body?.scrollHeight || 0,
      ),
      ctx.signal,
    );
    if (Date.now() >= deadline) return { deadlineReached: true, stoppedBy: 'deadline' };

    await ctx.sdk.abortable(
      page.evaluate(
        scroll === 'feed'
          ? feedScrollStep
          : () => {
            window.scrollBy(0, Math.max(window.innerHeight * 1.5, 1200));
          },
      ),
      ctx.signal,
    );
    await sleepAbortable(ctx, scrollWaitMs);
    const heightAfter = await ctx.sdk.abortable(
      page.evaluate(
        scroll === 'feed' ? feedScrollHeight : () => document.body?.scrollHeight || 0,
      ),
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
async function discoverJoinedGroups(page, ctx, deadline, { accountRef, headless, limit = 5 }) {
  const url = 'https://www.facebook.com/groups/joins/';
  try {
    await navigate(page, url, ctx, deadline, 'joined groups');
    await assertSession(page, ctx, accountRef, headless, 'joined groups');
    try {
      await ctx.sdk.abortable(
        page.waitForSelector('a[href*="/groups/"]', { state: 'attached', timeout: timeoutFor(deadline, 10000) }),
        ctx.signal,
      );
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      log(ctx, 'warn', 'joined groups links did not appear before timeout; continuing');
    }
    await ctx.sdk.abortable(page.evaluate(() => window.scrollBy(0, window.innerHeight)), ctx.signal).catch(() => {});
    await sleepAbortable(ctx, 800);
    const skip = new Set(['feed', 'joins', 'discover', 'categories', 'search', 'create', 'your_groups']);
    let groups = [];
    for (let attempt = 0; attempt < 5 && groups.length === 0; attempt += 1) {
      const hrefs = await ctx.sdk.abortable(page.evaluate(() => {
        const out = [];
        for (const anchor of document.querySelectorAll('a[href*="/groups/"]')) {
          const href = anchor.href || '';
          if (href) out.push(href);
        }
        return out;
      }), ctx.signal);
      for (const href of Array.isArray(hrefs) ? hrefs : []) {
        const match = String(href).match(/\/groups\/([^/?#]+)/i);
        if (!match || skip.has(match[1].toLowerCase())) continue;
        const normalized = `https://www.facebook.com/groups/${match[1]}`;
        if (!groups.includes(normalized)) groups.push(normalized);
        if (groups.length >= limit) break;
      }
      if (groups.length === 0) await sleepAbortable(ctx, 700);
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

/**
 * 卡片正文出线索：首页推荐流 / 帖子搜索结果里没有单帖永久链接的求购卡片。
 * 正文像求购（looksLikeBuyerCard）且作者/时间可解析时，直接用卡片正文产出客户。
 * feed 与 search_posts 共用，避免两处各复制一段客户构建逻辑。
 * 返回客户对象；不满足条件返回 null。
 */
function customerFromCardLead({ raw, terms, exchangeRates, filters, now, xDays, source }) {
  if (!raw?.text || !looksLikeBuyerCard(raw.text) || !raw.authorHref) return null;
  const cardAuthor = parseProfileLink(raw.authorHref);
  const cardDate = parseFacebookTime(raw.postedAt ?? raw.timeText, now);
  if (!cardAuthor || !cardDate || !isWithinWindow(cardDate, xDays, now)) return null;

  const parsedCard = vehiclesFromPost(
    { text: raw.text, url: null, postedAt: cardDate.toISOString() },
    terms,
    exchangeRates,
  );
  if (parsedCard.kind === 'ignore') return null;

  const cardCountry = inferCountry({
    profileUrl: cardAuthor.profileUrl,
    nameText: raw.authorName ?? '',
    bioText: '',
    postsText: [raw.text],
    groupText: '',
  });
  if (!matchesCountryFilters(cardCountry, filters)) return null;

  let classified = classifyCustomerByTerms({
    headline: '',
    texts: [raw.text],
    vehicles: parsedCard.vehicles,
    terms,
  });
  if (!classified.customerType) {
    classified = parsedCard.kind === 'sell'
      ? { customerType: 'dealer', confidence: 0.66, segment: 'b2b', language: null }
      : { customerType: 'procurement', confidence: 0.68, segment: 'b2b', language: null };
  }
  const scoredCard = scoreCustomer({
    customerType: classified.customerType,
    vehicles: parsedCard.vehicles,
    recentPosts: 1,
  });
  return {
    uid: cardAuthor.userId || cardAuthor.profileUrl,
    name: cleanInline(raw.authorName) || null,
    profileUrl: cardAuthor.profileUrl,
    pageUrl: null,
    // 没有单帖链接：不写 postUrl，避免把主页地址当成帖子做跨批次去重。
    postUrl: null,
    customerType: classified.customerType,
    segment: classified.segment,
    countryCode: cardCountry.countryCode,
    countryName: cardCountry.countryName,
    region: cardCountry.region,
    city: cardCountry.city,
    countrySource: cardCountry.countrySource,
    countryConfidence: cardCountry.countryConfidence,
    language: classified.language,
    confidence: classified.confidence,
    score: scoredCard.score,
    grade: scoredCard.grade,
    source,
    socialAccounts: [{
      platform: 'facebook',
      uid: cardAuthor.userId || cardAuthor.profileUrl,
      url: cardAuthor.profileUrl,
      role: 'profile',
      isPrimary: true,
      source: 'auto',
    }],
    contact: extractContact([raw.text]),
    notes: '',
    tags: [],
    evidence: [{
      type: 'post',
      text: `[card] ${raw.text.slice(0, 200)}`,
      url: null,
      postedAt: cardDate.toISOString(),
    }],
    recentPosts: 1,
    ...aggregateCommentStats([{ commentCount: raw.commentCount }]),
    lastPostAt: cardDate.toISOString(),
    vehicles: parsedCard.vehicles,
  };
}

/**
 * Group card fallback for layouts where post cards expose no per-post permalink:
 * analyze the card text directly (author + time + vehicles already on the card).
 */
function customerFromGroupCard({ raw, groupFields, terms, options, filters, now, groupText }) {
  if (!raw?.text || !raw.authorHref) return { customer: null, reason: 'missing_text_or_author' };
  const cardAuthor = parseProfileLink(raw.authorHref);
  let cardDate = parseFacebookTime(raw.postedAt ?? raw.timeText, now);
  if (!cardAuthor) return { customer: null, reason: 'author_unparsed' };
  // New group feed cards often render relative time only as an icon/aria text
  // that is not readable; treat an unlabeled card as "now" rather than dropping it.
  if (!cardDate && !raw.postedAt && !raw.timeText) cardDate = new Date(now.getTime());
  if (!cardDate) return { customer: null, reason: 'time_unparsed' };
  if (!isWithinWindow(cardDate, options.xDays, now)) return { customer: null, reason: 'outside_window' };
  const parsedCard = vehiclesFromPost(
    { text: raw.text, url: null, postedAt: cardDate.toISOString() },
    terms,
    options.exchangeRates,
  );
  if (parsedCard.kind === 'ignore') {
    return { customer: null, reason: `ignored_post:${parsedCard.analysis?.reason ?? 'unknown'}:v${(parsedCard.analysis?.vehicleTerms || parsedCard.analysis?.matchedTerms || []).length}` };
  }
  const cardCountry = inferCountry({
    profileUrl: cardAuthor.profileUrl,
    nameText: raw.authorName ?? '',
    bioText: '',
    postsText: [raw.text],
    groupText: groupText ?? groupFields.groupUrl ?? '',
  });
  let classified = classifyCustomerByTerms({
    headline: '',
    texts: [raw.text],
    vehicles: parsedCard.vehicles,
    terms,
  });
  if (!classified.customerType) {
    if (parsedCard.kind === 'sell') {
      classified = { customerType: 'dealer', confidence: 0.7, segment: 'b2b', language: null };
    } else if (parsedCard.kind === 'buy_intent') {
      classified = { customerType: 'buyer', confidence: 0.72, segment: 'b2c', language: null };
    } else if (parsedCard.kind === 'procure_intent') {
      classified = { customerType: 'procurement', confidence: 0.7, segment: 'b2b', language: null };
    } else {
      return { customer: null, reason: 'unclassified' };
    }
  }
  if (classified.customerType === 'dealer'
    && String(cardCountry.countryCode || '').toUpperCase() === 'CN') {
    classified = { customerType: 'exporter', confidence: classified.confidence, segment: 'b2b', language: classified.language ?? null };
  }
  if (classified.customerType === 'exporter' && !exporterAllowed(options, cardCountry)) {
    return { customer: null, reason: 'exporter_filtered' };
  }
  const buyerSeeking = parsedCard.kind === 'procure_intent' || parsedCard.kind === 'buy_intent'
    || classified.customerType === 'procurement' || classified.customerType === 'buyer';
  const authorMatches = classified.customerType === 'exporter'
    || matchesCountryFilters(cardCountry, filters)
    || (buyerSeeking && !cardCountry.countryCode);
  if (!authorMatches) return { customer: null, reason: `country_unmatched:${cardCountry.countryCode ?? 'unknown'}` };
  const scoredCard = scoreCustomer({
    customerType: classified.customerType,
    vehicles: parsedCard.vehicles,
    recentPosts: 1,
  });
  return { customer: {
    ...groupFields,
    uid: cardAuthor.userId || cardAuthor.profileUrl,
    name: cleanInline(raw.authorName) || null,
    profileUrl: cardAuthor.profileUrl,
    pageUrl: null,
    postUrl: null,
    customerType: classified.customerType,
    segment: classified.segment,
    countryCode: cardCountry.countryCode,
    countryName: cardCountry.countryName,
    region: cardCountry.region,
    city: cardCountry.city,
    countrySource: cardCountry.countrySource,
    countryConfidence: cardCountry.countryConfidence,
    language: classified.language,
    confidence: classified.confidence,
    score: scoredCard.score,
    grade: scoredCard.grade,
    source: 'group',
    socialAccounts: [{
      platform: 'facebook',
      uid: cardAuthor.userId || cardAuthor.profileUrl,
      url: cardAuthor.profileUrl,
      role: 'profile',
      isPrimary: true,
      source: 'auto',
    }],
    contact: extractContact([raw.text]),
    notes: '',
    tags: [],
    evidence: [{
      type: 'post',
      text: `[card] ${raw.text.slice(0, 200)}`,
      url: null,
      postedAt: cardDate.toISOString(),
    }],
    recentPosts: 1,
    ...aggregateCommentStats([{ commentCount: raw.commentCount }]),
    lastPostAt: cardDate.toISOString(),
    vehicles: parsedCard.vehicles,
  }, reason: null };
}

/**
 * 帖子搜索里一条带永久链接的结果：打开全文，判定在售/求购并产出客户。
 * sell 帖按 includeComments + minComments 读评论；buyer/procure 帖作者记客户。
 * 返回 { customers, skipped, review, ignored }，由调用方并入报告计数；
 * 失败原因（post_redirected / outside_window / author_unavailable / post_read_failed）
 * 明确记录，不伪装成 0。
 */
async function analyzeSearchPost(page, ctx, deadline, raw, { terms, options, filters, now }) {
  const result = { customers: [], skipped: [], review: null, ignored: 0 };
  try {
    await navigate(page, raw.url, ctx, deadline, 'post search result');
    if (!postPermalinkMatches(page.url(), raw.url)) {
      result.skipped.push({ stage: 'search_posts', target: raw.url, reason: 'post_redirected' });
      return result;
    }
    await assertSession(page, ctx, options.accountRef, options.headless, 'post search result');
    // 永久链接页的正文也可能折叠在「… 展开 / See more」后。
    await ctx.sdk.abortable(page.evaluate(expandSeeMore), ctx.signal).catch(() => {});
    await sleepAbortable(ctx, 700);

    const targetPostId = String(raw.url).match(/\/(?:posts|permalink)\/([^/?#]+)/)?.[1]
      ?? new URL(raw.url).searchParams.get('story_fbid');
    const pageInfo = (await ctx.sdk.abortable(
      page.evaluate(extractPostPage, { targetId: targetPostId }),
      ctx.signal,
    )) ?? null;
    if (pageInfo?.permalink && !postPermalinkMatches(pageInfo.permalink, raw.url)) {
      result.skipped.push({ stage: 'search_posts', target: raw.url, reason: 'post_redirected' });
      return result;
    }

    const postedAtRaw = pageInfo?.postedAt ?? raw.postedAt ?? raw.timeText;
    const date = parseFacebookTime(postedAtRaw, now);
    if (!date || !isWithinWindow(date, options.xDays, now)) {
      result.skipped.push({ stage: 'search_posts', target: raw.url, reason: 'outside_window' });
      return result;
    }
    const text = cleanInline(pageInfo?.text) || raw.text;
    if (!text) {
      result.ignored += 1;
      return result;
    }

    const parsed = vehiclesFromPost(
      { text, url: raw.url, postedAt: date.toISOString() },
      terms,
      options.exchangeRates,
    );
    const reviewOnly = parsed.kind === 'ignore' && matchVehicleTerms(text, terms).length > 0;
    if (parsed.kind === 'ignore' && !reviewOnly) {
      result.ignored += 1;
      return result;
    }

    // 搜索结果卡片作者可能是推荐人/浏览者，优先卡片作者，回退帖子页作者。
    const authorHref = pickFeedAuthorHref(raw.authorHref, pageInfo?.authorHref);
    const authorProfile = authorHref ? parseProfileLink(authorHref) : null;
    if (!authorProfile) {
      result.skipped.push({ stage: 'search_posts', target: raw.url, reason: 'author_unavailable' });
      return result;
    }

    const country = inferCountry({
      profileUrl: authorProfile.profileUrl,
      nameText: cleanInline(pageInfo?.authorName) || raw.authorName || '',
      bioText: '',
      postsText: [text],
      groupText: '',
    });
    if (reviewOnly) {
      if (!matchesCountryFilters(country, filters)) {
        result.skipped.push({ stage: 'search_posts', target: raw.url, reason: 'country_unmatched' });
        return result;
      }
      result.ignored += 1;
      result.review = {
        uid: authorProfile.userId || authorProfile.profileUrl,
        name: cleanInline(pageInfo?.authorName) || raw.authorName || null,
        authorProfileUrl: authorProfile.profileUrl,
        source: 'search_posts',
        countryCode: country.countryCode,
        countryName: country.countryName ?? '',
        region: country.region ?? '',
        city: country.city ?? '',
        countrySource: country.countrySource,
        countryConfidence: country.countryConfidence,
        url: raw.url,
        text: text.slice(0, 800),
        postedAt: date.toISOString(),
      };
      return result;
    }

    let classified = classifyCustomerByTerms({
      headline: '',
      texts: [text],
      vehicles: parsed.vehicles,
      terms,
    });
    if (!classified.customerType) {
      if (parsed.kind === 'sell') {
        classified = { customerType: 'dealer', confidence: 0.7, segment: 'b2b', language: null };
      } else if (parsed.kind === 'buy_intent') {
        classified = { customerType: 'buyer', confidence: 0.72, segment: 'b2c', language: null };
      } else if (parsed.kind === 'procure_intent') {
        classified = { customerType: 'procurement', confidence: 0.7, segment: 'b2b', language: null };
      }
    }
    if (!classified.customerType) {
      result.ignored += 1;
      return result;
    }
    if (parsed.kind === 'sell' && isChinaImportingBuyer({ text, countryCode: country.countryCode })) {
      classified = {
        customerType: 'importer',
        confidence: 0.78,
        segment: 'b2b',
        language: classified.language ?? null,
      };
    }
    if (classified.customerType === 'dealer'
      && String(country.countryCode || '').toUpperCase() === 'CN') {
      classified = {
        customerType: 'exporter',
        confidence: classified.confidence,
        segment: 'b2b',
        language: classified.language ?? null,
      };
    }
    if (classified.customerType === 'exporter' && !exporterAllowed(options, country)) {
      result.skipped.push({ stage: 'search_posts', target: raw.url, reason: 'exporter_filtered' });
      return result;
    }
    // 求购帖/采购帖的作者国家常常推不出来；这类帖子本身就是要找的车，
    // 不能因为 countryCode=null 就被目标国家过滤掉（与评论买家同规则）。
    const buyerSeeking = parsed.kind === 'procure_intent' || parsed.kind === 'buy_intent'
      || classified.customerType === 'procurement' || classified.customerType === 'buyer';
    const authorMatches = classified.customerType === 'exporter'
      || matchesCountryFilters(country, filters)
      || (buyerSeeking && !country.countryCode);
    if (!authorMatches) {
      result.skipped.push({ stage: 'search_posts', target: raw.url, reason: 'country_unmatched' });
      return result;
    }

    const scored = scoreCustomer({
      customerType: classified.customerType,
      vehicles: parsed.vehicles,
      recentPosts: 1,
    });
    result.customers.push({
      uid: authorProfile.userId || authorProfile.profileUrl,
      name: cleanInline(pageInfo?.authorName) || raw.authorName || null,
      profileUrl: authorProfile.profileUrl,
      pageUrl: null,
      // 帖子级去重键：服务端按 profileUrl + postUrl 跳过已经入库的帖子。
      postUrl: sanitizeFacebookUrl(raw.url),
      customerType: classified.customerType,
      segment: classified.segment,
      countryCode: country.countryCode,
      countryName: country.countryName,
      region: country.region,
      city: country.city,
      countrySource: country.countrySource,
      countryConfidence: country.countryConfidence,
      language: classified.language,
      confidence: classified.confidence,
      score: scored.score,
      grade: scored.grade,
      source: 'search_posts',
      socialAccounts: [{
        platform: 'facebook',
        uid: authorProfile.userId || authorProfile.profileUrl,
        url: authorProfile.profileUrl,
        role: 'profile',
        isPrimary: true,
        source: 'auto',
      }],
      contact: extractContact([text]),
      notes: '',
      tags: [],
      evidence: [{
        type: 'post',
        text: text.slice(0, 200),
        url: sanitizeFacebookUrl(raw.url),
        postedAt: date.toISOString(),
      }],
      recentPosts: 1,
      ...aggregateCommentStats([{ commentCount: raw.commentCount }]),
      lastPostAt: date.toISOString(),
      vehicles: parsed.vehicles,
    });

    // sell 帖读评论询价；作者本人评论排除。评论多的帖子即使没解析出车型也读。
    const hotComments = options.minComments > 0 && (raw.commentCount ?? 0) >= options.minComments;
    if (options.includeComments && parsed.kind === 'sell'
      && (parsed.vehicles.length > 0 || hotComments)) {
      const commentResult = await collectCommenters(page, ctx, deadline, {
        postUrl: raw.url,
        postText: text,
        postVehicles: parsed.vehicles,
        terms,
        maxCommentsPerPost: options.maxCommentsPerPost,
        commentPauseMs: options.commentPauseMs,
        ownerProfileUrls: [authorProfile.profileUrl],
        aiClassify: options.aiClassify,
      });
      result.ignored += commentResult.ignored ?? 0;
      result.skipped.push(...commentResult.skipped);
      for (const vehicle of parsed.vehicles) {
        vehicle.commentCount = commentResult.commentCount ?? 0;
      }
      result.customers.push(...commentResult.customers.map((customer) => ({
        ...customer,
        postUrl: customer.postUrl ?? sanitizeFacebookUrl(raw.url),
      })));
    }
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
    result.skipped.push({ stage: 'search_posts', target: raw.url, reason: 'post_read_failed' });
    log(ctx, 'warn', `post search result failed: ${scrubMessage(error)}`);
  }
  return result;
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
function pickPhoneText(links) {
  for (const link of Array.isArray(links) ? links : []) {
    const href = String(link?.href ?? '');
    if (!/^tel:/i.test(href)) continue;
    const value = href.slice(4).replace(/^\/\/+/, '').trim();
    if (/\d{6,}/.test(value)) return decodeURIComponent(value);
  }
  return '';
}

/**
 * 新版评论 DOM 的正文常把「作者名 · 日期/时间」一起包进来。入客户前把
 * 这个头部剥掉，只留买家原话，避免线索证据里出现姓名和日期噪音。
 */
const COMMENT_TIME_TOKEN = '(?:\\d{4}年\\d{1,2}月\\d{1,2}日(?:周[一二三四五六日])?(?:\\d{1,2}:\\d{2})?|\\d{1,2}月\\d{1,2}日|\\d+\\s*(?:小时|分钟|天|周|个月)前?|\\d+\\s*(?:h|m|d|w)\\b|\\d{1,2}:\\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+\\d{1,2}(?:,\\s*\\d{4})?(?:\\s+at\\s+\\d{1,2}:\\d{2})?|\\d+\\s*(?:hrs?|hours?|mins?|minutes?|days?|weeks?)\\s+ago)';

/** 从「作者名 · 日期」头部里取出作者名；取不到返回 null。 */
export function commentHeaderName(rawText) {
  const text = cleanInline(rawText);
  const match = new RegExp(`^(.{2,80}?)[·•]\\s*(?=${COMMENT_TIME_TOKEN})`, 'i').exec(text);
  return match ? match[1].trim() || null : null;
}

export function stripCommentHeader(rawText, name) {
  let text = cleanInline(rawText);
  // 不知道作者名时，也把「名字 · 日期」这个头部整段去掉。
  text = text.replace(new RegExp(`^.{2,80}?[·•]\\s*(?=${COMMENT_TIME_TOKEN})`, 'i'), '');
  if (name && text.toLowerCase().startsWith(name.toLowerCase())) {
    text = text.slice(name.length).trim();
  }
  const timeToken = new RegExp(`^${COMMENT_TIME_TOKEN}\\s*`, 'i');
  for (let round = 0; round < 4; round += 1) {
    const next = text.replace(/^[·•\-\s]+/, '').replace(timeToken, '').trim();
    if (next === text) break;
    text = next;
  }
  return text || cleanInline(rawText);
}

/**
 * 一条评论（帖子或 reel）→ buyer 客户。
 * collectCommenters / collectReelComments 共用，避免两处各复制一段客户构建逻辑。
 */
function buildCommentCustomer({
  comment, profile, text, verdict, postVehicles = [], commentCount = 0, postUrl, postText = '',
}) {
  const inquiryConfidence = verdict.valid
    ? Math.min(0.9, 0.6 + Math.min(0.3, verdict.matchedTerms.length * 0.05))
    : 0.45;
  let name = cleanInline(parseCommentAuthorName(comment?.ariaLabel)) || profile.name || null;
  // 新版评论拿不到 aria-label 作者名时，从「作者名 · 日期」头部补一个。
  if (!name) name = commentHeaderName(text);
  const body = stripCommentHeader(text, name);
  const wanted = postVehicles[0] ?? null;
  // 有评论永久链接就指向这条回复本身；没有则回退帖子/reel 链接。
  const commentUrl = sanitizeFacebookUrl(parseCommentPermalink(comment?.commentHref))
    ?? sanitizeFacebookUrl(postUrl);
  const vehicles = [{
    relationType: 'buy_intent',
    vehicleStatus: 'unknown',
    brand: wanted?.brand ?? null,
    brandNormalized: wanted?.brandNormalized ?? null,
    model: wanted?.model ?? null,
    modelNormalized: wanted?.modelNormalized ?? null,
    year: null,
    price: null,
    currency: null,
    priceUsd: null,
    mileageKm: null,
    condition: 'unknown',
    quantity: 1,
    sourcePostUrl: sanitizeFacebookUrl(postUrl),
    targetPostUrl: commentUrl,
    postedAt: comment?.postedAt ?? null,
    confidence: inquiryConfidence,
    evidence: verdict.valid
      ? `[hit: ${verdict.matchedTerms.join(', ')}] ${body.slice(0, 300)}`
      : `[ai] ${body.slice(0, 300)}`,
    commentText: body,
    commentCount,
  }];

  // 评论作者只凭「命中购买术语」入客户表：类型 buyer，b2c，证据为客户原句。
  const scored = scoreCustomer({ customerType: 'buyer', vehicles, recentPosts: 1 });
  const uid = cleanInline(comment?.userId) || profile.userId || profile.profileUrl;
  return {
    uid,
    name,
    profileUrl: profile.profileUrl,
    pageUrl: null,
    customerType: 'buyer',
    segment: 'b2c',
    countryCode: null,
    countryName: null,
    region: null,
    city: null,
    countrySource: 'unknown',
    countryConfidence: 0,
    confidence: vehicles[0].confidence,
    score: scored.score,
    grade: scored.grade,
    source: 'comment',
    headline: '',
    posts: [{ text: body, url: commentUrl ?? postUrl, postedAt: comment?.postedAt ?? null }],
    vehicles,
    contact: null,
    language: null,
    socialAccounts: [{
      platform: 'facebook',
      uid,
      url: profile.profileUrl,
      role: 'profile',
      isPrimary: true,
      source: 'auto',
    }],
    // 证据带两条：回复原文 + 原帖正文，服务端 AI 判角色时两段都要读。
    evidence: [
      {
        type: 'comment',
        text: body.slice(0, 200),
        url: commentUrl ?? sanitizeFacebookUrl(postUrl),
        postedAt: comment?.postedAt ?? null,
      },
      {
        type: 'post',
        text: String(postText || '').slice(0, 200),
        url: sanitizeFacebookUrl(postUrl),
        postedAt: null,
      },
    ].filter((item) => item.text),
    recentPosts: 1,
    lastPostAt: comment?.postedAt ?? null,
  };
}

/**
 * 打开帖子永久链接，读取评论里的询价客户（含帖子下的二级回复）。
 * 只在 includeComments=true 且帖子被判定为 sell 时调用。
 */
async function collectCommenters(page, ctx, deadline, {
  postUrl, postText = '', postVehicles, terms, maxCommentsPerPost, commentPauseMs,
  ownerProfileUrls = [], aiClassify = false,
}) {
  const result = { customers: [], skipped: [], ignored: 0, commentCount: 0 };
  // 帖子作者/主页本人：其一级评论不是买家询价，直接忽略。
  const ownerProfiles = new Set(
    (Array.isArray(ownerProfileUrls) ? ownerProfileUrls : [ownerProfileUrls])
      .map((value) => parseProfileLink(value)?.profileUrl)
      .filter(Boolean),
  );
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

  if (deadlineHit) {
    // 到点不再冒险多做一次页面求值，把已读到的部分留在结果里。
    return result;
  }

  // 评论在首屏下方，先滚动触发懒加载，再抽取；否则页面显示 25 条评论但 DOM 里 0 条。
  for (let round = 0; round < 3; round += 1) {
    try {
      await ctx.sdk.abortable(
        page.evaluate(() => window.scrollBy(0, 1400)),
        ctx.signal,
      );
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
    // 页面明确显示有评论（可见计数 > 0）但抽到 0 条：记 comments_unavailable。
    if (shouldReportCommentsUnavailable(thread?.visibleCount, comments.length)) {
      result.skipped.push({ stage: 'comments', target: postUrl, reason: 'comments_unavailable' });
    }
    return result;
  }

  const seen = new Set();
  // maxCommentsPerPost 是运营入参；MAX_COMMENTERS_PER_POST 是单帖客户硬上限。
  const perPostLimit = Math.min(maxCommentsPerPost, MAX_COMMENTERS_PER_POST);
  for (const comment of comments) {
    if (result.customers.length >= perPostLimit) break;

    const text = cleanInline(comment?.comment);
    if (!text) {
      result.ignored += 1;
      continue;
    }
    // 服务端配置了大模型（aiClassify）时，词典只用来排序，不再直接丢弃评论：
    // 原帖 + 回复一起交给服务端 AI 判定，避免本地语言/口语化的询价被漏掉。
    const verdict = classifyInquiryText(text, terms, { postText, postVehicles });
    if (!verdict.valid && !aiClassify) {
      result.ignored += 1;
      continue;
    }

    const candidates = filterProfileLinks(
      (Array.isArray(comment?.anchors) ? comment.anchors : []).map((anchor) => ({
        href: anchor.href,
        text: anchor.text,
      })),
    );
    const profile = candidates[0];
    if (!profile) {
      result.ignored += 1;
      continue;
    }
    if (ownerProfiles.has(profile.profileUrl)) {
      // 卖家/发帖主页自己的一级评论（补充价格、库存等）不是买家。
      result.ignored += 1;
      continue;
    }
    if (seen.has(profile.profileUrl)) continue;
    seen.add(profile.profileUrl);

    result.customers.push(buildCommentCustomer({
      comment,
      profile,
      text,
      verdict,
      postVehicles,
      commentCount: result.commentCount,
      postUrl,
      postText,
    }));
  }

  if (result.customers.length > 0 && commentPauseMs > 0 && Date.now() < deadline) {
    await sleepAbortable(ctx, jitter(commentPauseMs));
  }
  return result;
}

/**
 * 逐帖串行读取评论区询价：个人主页与群组/Page 信息流共用同一套节奏。
 * 每帖之间 postPauseMs 随机停顿；读完一帖再开下一帖，不并发。
 */
async function readCommentersForSalePosts(page, ctx, deadline, salePosts, {
  terms, maxCommentsPerPost, postPauseMs, commentPauseMs, ownerProfileUrls = [], aiClassify = false,
}) {
  const customers = [];
  const skipped = [];
  let ignored = 0;

  for (const { post, vehicles, ownerProfileUrls: postOwnerUrls } of Array.isArray(salePosts) ? salePosts : []) {
    if (!post?.url) continue;
    if (Date.now() >= deadline) {
      skipped.push({ stage: 'comments', target: post.url, reason: 'deadline_reached' });
      break;
    }
    try {
      const result = await collectCommenters(page, ctx, deadline, {
        postUrl: post.url,
        postText: post.text ?? '',
        postVehicles: vehicles,
        terms,
        maxCommentsPerPost,
        commentPauseMs,
        aiClassify,
        // 信息流路径按每帖作者；个人主页路径用调用方的默认值（本人主页）。
        ownerProfileUrls: postOwnerUrls ?? ownerProfileUrls,
      });
      ignored += result.ignored ?? 0;
      skipped.push(...result.skipped);
      customers.push(...result.customers);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
      skipped.push({ stage: 'comments', target: post.url, reason: 'comments_unavailable' });
      log(ctx, 'warn', `could not read comments: ${scrubMessage(error)}`);
    }
    await sleepAbortable(ctx, jitter(postPauseMs));
  }

  return { customers, skipped, ignored };
}

/**
 * 打开 Reel 的评论弹窗并读取询价客户（含二级回复）。
 * 点击 aria-label 含 Comment/评论 的按钮只展开评论，不写任何内容。
 */
async function collectReelComments(page, ctx, deadline, {
  reelUrl, postText = '', postVehicles, terms, maxCommentsPerPost, commentPauseMs,
  ownerProfileUrls = [], aiClassify = false, expectedCommentCount = 0, postDate = null,
}) {
  const result = { customers: [], skipped: [], ignored: 0, commentCount: 0 };
  const ownerProfiles = new Set(
    (Array.isArray(ownerProfileUrls) ? ownerProfileUrls : [ownerProfileUrls])
      .map((value) => parseProfileLink(value)?.profileUrl)
      .filter(Boolean),
  );

  let opened = false;
  try {
    opened = Boolean(await ctx.sdk.abortable(page.evaluate(openReelComments), ctx.signal));
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
  }
  if (opened) {
    try {
      await ctx.sdk.abortable(
        page.waitForSelector('div[role="dialog"]', {
          state: 'visible',
          timeout: timeoutFor(deadline, WAIT_FIRST_ARTICLE_MS),
        }),
        ctx.signal,
      );
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      // 弹窗没出现：如果页面明确有评论数，记 comments_unavailable，不伪装成 0。
      if (expectedCommentCount > 0) {
        result.skipped.push({ stage: 'comments', target: reelUrl, reason: 'comments_unavailable' });
      }
      return result;
    }
  } else if (expectedCommentCount > 0) {
    // 有评论数却打不开评论区。
    result.skipped.push({ stage: 'comments', target: reelUrl, reason: 'comments_unavailable' });
    return result;
  }

  let deadlineHit = false;
  for (let round = 0; round < MAX_COMMENT_SCROLL; round += 1) {
    if (Date.now() >= deadline) {
      deadlineHit = true;
      result.skipped.push({ stage: 'comments', target: reelUrl, reason: 'deadline_reached' });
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

  // 弹窗内滚动触发懒加载评论。
  for (let round = 0; round < 3; round += 1) {
    try {
      await ctx.sdk.abortable(
        page.evaluate(() => {
          const dialog = document.querySelector('div[role="dialog"]');
          if (dialog && typeof dialog.scrollBy === 'function') dialog.scrollBy(0, 1200);
          else window.scrollBy(0, 1200);
        }),
        ctx.signal,
      );
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      break;
    }
    await sleepAbortable(ctx, 700);
  }

  let thread;
  try {
    thread = await ctx.sdk.abortable(page.evaluate(extractReelCommentThread), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    result.skipped.push({ stage: 'comments', target: reelUrl, reason: 'comments_unavailable' });
    return result;
  }

  const comments = Array.isArray(thread?.comments) ? thread.comments : [];
  result.commentCount = comments.length;
  if (comments.length === 0) {
    if (shouldReportCommentsUnavailable(thread?.visibleCount, comments.length)
      || shouldReportCommentsUnavailable(expectedCommentCount, comments.length)) {
      result.skipped.push({ stage: 'comments', target: reelUrl, reason: 'comments_unavailable' });
    }
    return result;
  }

  const seen = new Set();
  // maxCommentsPerPost 是运营入参；MAX_COMMENTERS_PER_POST 是单帖客户硬上限。
  const perPostLimit = Math.min(maxCommentsPerPost, MAX_COMMENTERS_PER_POST);
  for (const comment of comments) {
    if (result.customers.length >= perPostLimit) break;
    const text = cleanInline(comment?.comment);
    if (!text) {
      result.ignored += 1;
      continue;
    }
    const verdict = classifyInquiryText(text, terms, { postText, postVehicles });
    if (!verdict.valid && !aiClassify) {
      result.ignored += 1;
      continue;
    }
    const profile = filterProfileLinks(
      (Array.isArray(comment?.anchors) ? comment.anchors : []).map((anchor) => ({
        href: anchor.href,
        text: anchor.text,
      })),
    )[0];
    if (!profile) {
      result.ignored += 1;
      continue;
    }
    if (ownerProfiles.has(profile.profileUrl)) {
      result.ignored += 1;
      continue;
    }
    if (seen.has(profile.profileUrl)) continue;
    seen.add(profile.profileUrl);
    const customer = buildCommentCustomer({
      comment,
      profile,
      text,
      verdict,
      postVehicles,
      commentCount: result.commentCount,
      postUrl: reelUrl,
      postText,
    });
    // Reels 的评论时间常常取不到；用本轮观测时间兜底，否则服务端线索闸门
    // （要求 lastPostAt 非空）会把 Reels 评论买家全部挡在 CRM 外。
    if (!customer.lastPostAt && postDate instanceof Date && !Number.isNaN(postDate.getTime())) {
      customer.lastPostAt = postDate.toISOString();
    }
    result.customers.push(customer);
  }

  if (result.customers.length > 0 && commentPauseMs > 0 && Date.now() < deadline) {
    await sleepAbortable(ctx, jitter(commentPauseMs));
  }
  return result;
}

/**
 * Reels 采集面：先取 reelUrls（优先）或滚动 /reels/ 信息流收集 /reel/ 链接，
 * 再逐条打开抽取作者/正文/时间/评论数，按正文判在售/求购并读评论询价。
 * 返回 { customers, skipped, ignored, opened, seen }，由主流程并入报告。
 */
async function scanReels(page, ctx, deadline, {
  reelsUrl, reelUrls = [], maxReels, terms, exchangeRates, xDays, now,
  includeComments, maxCommentsPerPost, commentPauseMs, postPauseMs,
  filters, accountRef, headless, minComments, aiClassify,
  includeExporters, exporterCountries,
}) {
  const customers = [];
  const skipped = [];
  let ignored = 0;
  let opened = 0;
  let seen = 0;
  const feedUrl = reelsUrl || REELS_FEED_URL;

  const targets = [];
  const seenUrls = new Set();
  const addTarget = (value) => {
    const normalized = normalizeReelUrl(value);
    if (!normalized || seenUrls.has(normalized)) return false;
    seenUrls.add(normalized);
    targets.push(normalized);
    return true;
  };

  const explicitUrls = Array.isArray(reelUrls) ? reelUrls : [];
  if (explicitUrls.length > 0) {
    for (const url of explicitUrls) addTarget(url);
  } else {
    try {
      await navigate(page, feedUrl, ctx, deadline, 'reels feed');
      await assertSession(page, ctx, accountRef, headless, 'reels feed');
      seen += 1;
      // 直接落在单条 reel 页时，用当前地址。
      if (addTarget(page.url())) seen += 1;
      let idle = 0;
      for (let round = 0; round < MAX_REEL_SCROLL_ROUNDS && targets.length < maxReels; round += 1) {
        if (Date.now() >= deadline) {
          skipped.push({ stage: 'reels', target: feedUrl, reason: 'deadline_reached' });
          break;
        }
        let hrefs = [];
        try {
          hrefs = await ctx.sdk.abortable(page.evaluate(extractReelLinks), ctx.signal) ?? [];
        } catch (error) {
          if (isAbort(error, ctx.sdk)) throw error;
          break;
        }
        const before = targets.length;
        for (const href of hrefs) addTarget(href);
        if (targets.length >= maxReels) break;
        idle = targets.length === before ? idle + 1 : 0;
        if (idle >= IDLE_ROUNDS) break;
        try {
          // Reels 是整屏 snap 的播放器：window.scrollBy / 滚轮都不换条，
          // 实测 ArrowDown 会推进到下一条并更新地址栏（/reel/<id>）。
          // 这是只读翻页，不输入任何内容。
          if (page.keyboard?.press) {
            await ctx.sdk.abortable(page.keyboard.press('ArrowDown'), ctx.signal);
          }
          await ctx.sdk.abortable(
            page.evaluate(() => window.scrollBy(0, window.innerHeight)),
            ctx.signal,
          );
        } catch (error) {
          if (isAbort(error, ctx.sdk)) throw error;
          break;
        }
        await sleepAbortable(ctx, jitter(postPauseMs));
        const nextReel = normalizeReelUrl(page.url());
        if (nextReel && addTarget(nextReel)) idle = 0;
      }
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
      skipped.push({ stage: 'reels', target: feedUrl, reason: 'reels_unavailable' });
      log(ctx, 'warn', `reels feed failed: ${scrubMessage(error)}`);
      return { customers, skipped, ignored, opened, seen };
    }
  }

  if (targets.length === 0) {
    skipped.push({ stage: 'reels', target: feedUrl, reason: 'reels_unavailable' });
    return { customers, skipped, ignored, opened, seen };
  }

  const limit = Math.min(maxReels, targets.length);
  for (const reelUrl of targets.slice(0, limit)) {
    if (Date.now() >= deadline) {
      skipped.push({ stage: 'reels', target: reelUrl, reason: 'deadline_reached' });
      break;
    }
    opened += 1;
    try {
      await navigate(page, reelUrl, ctx, deadline, 'reel');
      await assertSession(page, ctx, accountRef, headless, 'reel');
      const reel = await ctx.sdk.abortable(page.evaluate(extractReelPost), ctx.signal) ?? null;
      if (!reel) {
        skipped.push({ stage: 'reels', target: reelUrl, reason: 'reel_unavailable' });
        continue;
      }
      const authorProfile = parseProfileLink(
        pickReelAuthorHref([reel.authorHref, page.url()]),
      );
      if (!authorProfile) {
        skipped.push({ stage: 'reels', target: reelUrl, reason: 'author_unavailable' });
        continue;
      }

      const caption = cleanInline(reel.caption) || '';
      if (!caption) {
        skipped.push({ stage: 'reels', target: reelUrl, reason: 'reel_unavailable' });
        continue;
      }

      // Reels 时间常取不到：取不到时用当前时间，并在证据里标 [observed-time]。
      let observed = false;
      let date = parseFacebookTime(reel.postedAt, now);
      if (!date) {
        date = now;
        observed = true;
      }
      if (!observed && !isWithinWindow(date, xDays, now)) {
        skipped.push({ stage: 'reels', target: reelUrl, reason: 'outside_window' });
        continue;
      }

      const parsed = vehiclesFromPost(
        { text: caption, url: reelUrl, postedAt: date.toISOString() },
        terms,
        exchangeRates,
      );
      const hotComments = includeComments && minComments > 0
        && (reel.commentCount ?? 0) >= minComments;

      const collectComments = async () => {
        const commentResult = await collectReelComments(page, ctx, deadline, {
          reelUrl,
          postText: caption,
          postVehicles: parsed.vehicles,
          terms,
          maxCommentsPerPost,
          commentPauseMs,
          ownerProfileUrls: [authorProfile.profileUrl],
          aiClassify,
          expectedCommentCount: reel.commentCount ?? 0,
          postDate: date,
        });
        ignored += commentResult.ignored ?? 0;
        skipped.push(...commentResult.skipped);
        for (const vehicle of parsed.vehicles) vehicle.commentCount = commentResult.commentCount ?? 0;
        customers.push(...commentResult.customers.map((customer) => ({
          ...customer,
          postUrl: customer.postUrl ?? sanitizeFacebookUrl(reelUrl),
        })));
      };

      if (parsed.kind === 'ignore') {
        ignored += 1;
        // 正文判为无关但评论数达到阈值：仍读评论挖询价客户。
        if (hotComments) await collectComments();
        continue;
      }

      const country = inferCountry({
        profileUrl: authorProfile.profileUrl,
        nameText: cleanInline(reel.authorName) || '',
        bioText: '',
        postsText: [caption],
        groupText: '',
      });
      let classified = classifyCustomerByTerms({
        headline: '',
        texts: [caption],
        vehicles: parsed.vehicles,
        terms,
      });
      if (!classified.customerType) {
        if (parsed.kind === 'sell') {
          classified = { customerType: 'dealer', confidence: 0.7, segment: 'b2b', language: null };
        } else if (parsed.kind === 'buy_intent') {
          classified = { customerType: 'buyer', confidence: 0.72, segment: 'b2c', language: null };
        } else if (parsed.kind === 'procure_intent') {
          classified = { customerType: 'procurement', confidence: 0.7, segment: 'b2b', language: null };
        }
      }
      if (!classified.customerType) {
        ignored += 1;
        if (hotComments) await collectComments();
        continue;
      }
      if (parsed.kind === 'sell' && isChinaImportingBuyer({ text: caption, countryCode: country.countryCode })) {
        classified = {
          customerType: 'importer',
          confidence: 0.78,
          segment: 'b2b',
          language: classified.language ?? null,
        };
      }
      if (classified.customerType === 'dealer'
        && String(country.countryCode || '').toUpperCase() === 'CN') {
        classified = {
          customerType: 'exporter',
          confidence: classified.confidence,
          segment: 'b2b',
          language: classified.language ?? null,
        };
      }
      if (classified.customerType === 'exporter'
        && !exporterAllowed({ includeExporters, exporterCountries }, country)) {
        skipped.push({ stage: 'reels', target: reelUrl, reason: 'exporter_filtered' });
        continue;
      }
      const buyerSeeking = parsed.kind === 'procure_intent' || parsed.kind === 'buy_intent'
        || classified.customerType === 'procurement' || classified.customerType === 'buyer';
      const authorMatches = classified.customerType === 'exporter'
        || matchesCountryFilters(country, filters)
        || (buyerSeeking && !country.countryCode);
      if (!authorMatches) {
        skipped.push({ stage: 'reels', target: reelUrl, reason: 'country_unmatched' });
        continue;
      }

      const scored = scoreCustomer({
        customerType: classified.customerType,
        vehicles: parsed.vehicles,
        recentPosts: 1,
      });
      const evidenceText = `${observed ? '[observed-time] ' : ''}${caption}`;
      customers.push({
        uid: authorProfile.userId || authorProfile.profileUrl,
        name: cleanInline(reel.authorName) || null,
        profileUrl: authorProfile.profileUrl,
        pageUrl: null,
        postUrl: sanitizeFacebookUrl(reelUrl),
        customerType: classified.customerType,
        segment: classified.segment,
        countryCode: country.countryCode,
        countryName: country.countryName,
        region: country.region,
        city: country.city,
        countrySource: country.countrySource,
        countryConfidence: country.countryConfidence,
        language: classified.language,
        confidence: classified.confidence,
        score: scored.score,
        grade: scored.grade,
        source: 'reels',
        socialAccounts: [{
          platform: 'facebook',
          uid: authorProfile.userId || authorProfile.profileUrl,
          url: authorProfile.profileUrl,
          role: 'profile',
          isPrimary: true,
          source: 'auto',
        }],
        contact: extractContact([caption]),
        notes: '',
        tags: [],
        evidence: [{
          type: 'post',
          text: evidenceText.slice(0, 200),
          url: sanitizeFacebookUrl(reelUrl),
          postedAt: observed ? null : date.toISOString(),
        }],
        recentPosts: 1,
        ...aggregateCommentStats([{ commentCount: reel.commentCount }]),
        // 时间取不到时 date=观测时间；线索闸门要求 lastPostAt 非空，
        // evidence 仍以 [observed-time] 标明这不是发帖时间。
        lastPostAt: date.toISOString(),
        vehicles: parsed.vehicles,
      });

      if (includeComments && parsed.kind === 'sell' && (parsed.vehicles.length > 0 || hotComments)) {
        await collectComments();
      }
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
      skipped.push({ stage: 'reels', target: reelUrl, reason: 'reel_unavailable' });
      log(ctx, 'warn', `reel failed: ${scrubMessage(error)}`);
    }
    await sleepAbortable(ctx, jitter(postPauseMs));
  }

  return { customers, skipped, ignored, opened, seen };
}

async function analyzeProfile(page, ctx, deadline, person, options) {
  const {
    accountRef, headless, xDays, now, label, terms, includeComments, exchangeRates,
    maxPostsPerDealer, maxCommentsPerPost, minComments, postPauseMs, commentPauseMs, postBudget,
  } = options;
  const skipped = [];
  let ignored = 0;
  let irrelevantPosts = 0;
  let scannedPosts = 0;

  await navigate(page, person.profileUrl, ctx, deadline, label);
  const state = await assertSession(page, ctx, accountRef, headless, label);
  if (state.unavailable) {
    skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'profile_unavailable' });
    return { customer: null, skipped, ignored, irrelevantPosts };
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
    log(ctx, 'warn', `no profile header appeared on ${label}`);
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
      rawPosts.push({ url, text: text || null, postedAt, commentCount: normalizeCount(raw?.commentCount) });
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
      scrollWaitMs: jitter(postPauseMs),
    });
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
    skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'feed_read_failed' });
    return { customer: null, skipped, ignored, irrelevantPosts };
  }
  if (outcome.deadlineReached) {
    skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'deadline_reached' });
  }

  // 只保留窗口内、时间可解析的帖子；时间缺失的不当作「最近」。
  const posts = [];
  for (const raw of rawPosts) {
    const date = parseFacebookTime(raw.postedAt, now);
    if (!date || !isWithinWindow(date, xDays, now)) continue;
    posts.push({
      url: raw.url ?? null,
      text: raw.text ?? '',
      postedAt: date.toISOString(),
      commentCount: normalizeCount(raw.commentCount),
    });
    if (posts.length >= maxPostsPerDealer) break;
  }

  const vehicles = [];
  const salePosts = [];
  for (const post of posts) {
    if (Date.now() >= deadline) {
      skipped.push({ stage: 'posts', target: person.profileUrl, reason: 'deadline_reached' });
      break;
    }
    if (postBudget && postBudget.used >= postBudget.limit) {
      skipped.push({ stage: 'posts', target: person.profileUrl, reason: 'post_limit_reached' });
      break;
    }
    if (!post.text) {
      ignored += 1;
      continue;
    }
    if (postBudget) postBudget.used += 1;
    const parsed = vehiclesFromPost(post, terms, exchangeRates);
    if (parsed.kind === 'ignore') {
      ignored += 1;
      irrelevantPosts += 1;
      continue;
    }
    scannedPosts += 1;
    vehicles.push(...parsed.vehicles);
    // 评论多的在售帖即使没解析出具体车型也值得看评论：出口商主页的帖子经常
    // 只有「car ready / good price」这类泛描述，客户全在评论区问价。
    const hotComments = minComments > 0 && (post.commentCount ?? 0) >= minComments;
    if (parsed.kind === 'sell' && post.url && includeComments && (parsed.vehicles.length > 0 || hotComments)) {
      salePosts.push({ post, vehicles: parsed.vehicles });
    }
  }

  let customerType = '';
  let confidence = 0;
  let language = null;
  let segment = null;
  if (vehicles.length > 0 || header?.headline) {
    const classified = classifyCustomerByTerms({
      headline: header?.headline ?? '',
      texts: posts.map((post) => post.text).filter(Boolean),
      vehicles,
      terms,
    });
    customerType = classified.customerType;
    confidence = classified.confidence;
    language = classified.language;
    segment = classified.segment;
  }

  const profileUrl = person.profileUrl;
  const country = inferCountry({
    profileUrl,
    pageUrl: pickPageUrl(header?.links, profileUrl),
    nameText: header?.name || person.name || '',
    phoneText: pickPhoneText(header?.links),
    bioText: header?.headline ?? '',
    postsText: posts.map((post) => post.text).filter(Boolean),
  });
  // 中国二手车出口车商主页是挖评论客户的重要入口：即使本轮没判成客户，
  // 也不能进黑名单，否则下一轮直接被跳过。
  const chinaExporter = looksLikeChinaExporter({
    countryCode: country.countryCode,
    texts: [header?.name, header?.headline, ...posts.map((post) => post.text)],
  });

  if (!customerType) {
    // 术语表判不了：直接忽略，不输出 customer，也不进 skipped。
    return {
      customer: null, skipped, ignored: ignored + 1, irrelevantPosts, commenters: [], salePosts, chinaExporter,
    };
  }

  // 中国作者在售/批发 → exporter（供货方），单独筛选，不受目标国家过滤影响。
  if (customerType === 'dealer' && String(country.countryCode || '').toUpperCase() === 'CN') {
    customerType = 'exporter';
    segment = 'b2b';
  }
  if (customerType === 'exporter' && !exporterAllowed(options, country)) {
    skipped.push({ stage: 'profile', target: profileUrl, reason: 'exporter_filtered' });
    return {
      customer: null, skipped, ignored, irrelevantPosts, commenters: [], salePosts, chinaExporter,
    };
  }
  if (customerType !== 'exporter' && !matchesCountryFilters(country, options.filters)) {
    skipped.push({ stage: 'profile', target: profileUrl, reason: 'country_unmatched' });
    return {
      customer: null, skipped, ignored, irrelevantPosts, commenters: [], salePosts, chinaExporter,
    };
  }

  const contact = extractContact([
    header?.headline ?? '',
    ...posts.map((post) => post.text),
  ]);
  const scored = scoreCustomer({ customerType, vehicles, recentPosts: posts.length, contact });

  const evidence = [];
  if (header?.headline) {
    evidence.push({
      type: 'bio',
      text: header.headline.slice(0, 200),
      url: sanitizeFacebookUrl(profileUrl),
      postedAt: null,
    });
  }
  for (const post of posts) {
    if (evidence.length >= 5) break;
    if (!post.text) continue;
    evidence.push({
      type: 'post',
      text: post.text.slice(0, 200),
      url: sanitizeFacebookUrl(post.url),
      postedAt: post.postedAt,
    });
  }

  const lastPostAt = posts.reduce((latest, post) => (
    !latest || post.postedAt > latest ? post.postedAt : latest
  ), null);
  // 窗口内帖子的评论聚合（W1-06）：postCount/totalComments/avgComments/maxComments。
  const commentStats = aggregateCommentStats(posts);

  const customer = {
    uid: person.userId || profileUrl,
    name: cleanInline(header?.name) || person.name || null,
    profileUrl,
    pageUrl: pickPageUrl(header?.links, profileUrl),
    customerType,
    segment,
    countryCode: country.countryCode,
    countryName: country.countryName,
    region: country.region,
    city: country.city,
    countrySource: country.countrySource,
    countryConfidence: country.countryConfidence,
    language: language ?? detectLanguage(posts.map((post) => post.text).join(' '))?.language ?? null,
    confidence,
    score: scored.score,
    grade: scored.grade,
    source: person.source,
    socialAccounts: [{
      platform: 'facebook',
      uid: person.userId || profileUrl,
      url: profileUrl,
      role: 'profile',
      isPrimary: true,
      source: 'auto',
    }],
    contact,
    notes: '',
    tags: [],
    evidence,
    recentPosts: posts.length,
    ...commentStats,
    lastPostAt,
    vehicles,
  };

  return {
    customer,
    skipped,
    ignored,
    irrelevantPosts,
    scannedPosts,
    commenters: salePosts,
  };
}

/* ------------------------------------------------------------------ */
/* 群组 / 自有主页信息流                                                */
/* ------------------------------------------------------------------ */

function customersFromFeedPosts(posts, { source, groupText, terms, filters, exchangeRates }) {
  const byAuthor = new Map();
  for (const post of posts) {
    const profile = post.authorHref ? parseProfileLink(post.authorHref) : null;
    if (!profile) continue;
    const key = profile.profileUrl;
    if (!byAuthor.has(key)) {
      byAuthor.set(key, {
        uid: profile.userId || profile.profileUrl,
        name: post.authorName ?? null,
        profileUrl: profile.profileUrl,
        pageUrl: null,
        source,
        headline: '',
        posts: [],
        vehicles: [],
        contact: null,
        language: null,
      });
    }
    const entry = byAuthor.get(key);
    if (post.text) entry.posts.push({
      text: post.text,
      url: post.url ?? null,
      postedAt: post.postedAt ?? null,
      commentCount: post.commentCount ?? null,
    });
    const parsed = vehiclesFromPost({ text: post.text, url: post.url, postedAt: post.postedAt }, terms, exchangeRates);
    entry.vehicles.push(...parsed.vehicles);
  }

  const customers = [];
  for (const entry of byAuthor.values()) {
    const classified = classifyCustomerByTerms({
      headline: entry.headline,
      texts: entry.posts.map((post) => post.text),
      vehicles: entry.vehicles,
      terms,
    });
    if (!classified.customerType) continue;
    const country = inferCountry({
      profileUrl: entry.profileUrl,
      nameText: entry.name ?? '',
      bioText: '',
      postsText: entry.posts.map((post) => post.text),
      groupText,
    });
    if (!matchesCountryFilters(country, filters)) continue;
    const scored = scoreCustomer({
      customerType: classified.customerType,
      vehicles: entry.vehicles,
      recentPosts: entry.posts.length,
    });
    customers.push({
      ...entry,
      ...aggregateCommentStats(entry.posts),
      customerType: classified.customerType,
      segment: classified.segment,
      confidence: classified.confidence,
      language: classified.language,
      countryCode: country.countryCode,
      countryName: country.countryName,
      region: country.region,
      city: country.city,
      countrySource: country.countrySource,
      countryConfidence: country.countryConfidence,
      score: scored.score,
      grade: scored.grade,
      socialAccounts: [{
        platform: 'facebook',
        uid: entry.uid,
        url: entry.profileUrl,
        role: 'profile',
        isPrimary: true,
        source: 'auto',
      }],
      evidence: entry.posts.slice(0, 5).map((post) => ({
        type: 'post',
        text: (post.text || '').slice(0, 200),
        url: sanitizeFacebookUrl(post.url),
        postedAt: post.postedAt,
      })),
      lastPostAt: entry.posts.reduce((latest, post) => (
        !latest || (post.postedAt && post.postedAt > latest) ? post.postedAt : latest
      ), null),
    });
  }
  return customers;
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

  const skipped = [];
  let ignoredCount = 0;
  const customers = [];
  let scanned = 0;
  let targetPostsSeen = 0;
  let redirectedTargets = 0;
  let lastGroupId = null;
  let dealerSeen = 0;
  // 单次扫描最多读 30 帖，所有主页/群组合计，避免一次抓太深。
  const postBudget = { used: 0, limit: MAX_POSTS_PER_SCAN };
  // source=feed 单独计数：maxPosts（1..200）限制实际打开分析的推荐帖数，
  // 不占用主页/群组的 30 帖预算。
  const feedBudget = { used: 0, limit: options.maxPosts };
  // 信息流里出现过卡片（即使全被车辆术语过滤）也算读到数据，不抛 no_data_found。
  let feedCardsSeen = 0;
  // Reels 面读到过入口/链接也算读到数据。
  let reelsSeen = 0;
  // 帖子搜索面出现过结果卡片（即使全被车辆术语过滤）也算读到数据，
  // 不抛 no_data_found；纯导航卡片只累计 ignore。
  let postSearchSeen = 0;
  const blacklist = new Set(options.blacklistUrls ?? []);
  const blacklistReport = [];
  // 词典判成 ignore、但确实在聊车的帖子：交给服务端模型复核，命中则补入客户。
  const REVIEW_LIMIT = 50;
  const reviewReport = [];
  const addReviewPost = (entry) => {
    if (!entry?.url || !entry.authorProfileUrl || reviewReport.length >= REVIEW_LIMIT) return;
    if (reviewReport.some((item) => item.url === entry.url)) return;
    reviewReport.push(entry);
  };
  const addBlacklist = (entryType, entryUrl, entryName, count) => {
    const key = entryType === 'group'
      ? (normalizeGroupUrl(entryUrl) || entryUrl)
      : (parseProfileLink(entryUrl)?.profileUrl || entryUrl);
    if (!key || blacklistReport.some((item) => item.entryUrl === key)) return;
    blacklistReport.push({ entryType, entryUrl: key, entryName: entryName ?? null, count });
  };

  let profileDir;
  try {
    profileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
    // 本地黑名单缓存：服务端注入缺失时仍然跳过已确认无关的入口。
    if (!options.resetLocalCache) {
      for (const url of loadBlacklistCache(profileDir, id).keys()) blacklist.add(url);
    }
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${options.accountRef}: ${scrubMessage(error)}`,
    );
  }

  let handle = null;
  try {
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

    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    const selfProfileUrl = await resolveSelfProfile(page, ctx, deadline, {
      accountRef: options.accountRef,
      headless: options.headless,
    });

    // 多采集面：surfaces 决定实际执行哪几段；单面时报告沿用该面，多面记 mixed。
    // 兼容直接构造 options 的调用方（没有 surfaces 字段时回退到 source）。
    const surfaces = Array.isArray(options.surfaces) && options.surfaces.length > 0
      ? options.surfaces
      : [options.source];
    const wantProfiles = surfaces.some((surface) => (
      surface === 'following' || surface === 'friends' || surface === 'both'
    ));
    const wantSearch = surfaces.includes('search');
    const wantGroup = surfaces.includes('group');
    const wantFeed = surfaces.includes('feed');
    const wantReels = surfaces.includes('reels');
    const wantPostSearch = surfaces.includes('search_posts');
    const wantPosts = surfaces.includes('post') || (Array.isArray(options.postUrls) && options.postUrls.length > 0);
    // 只跑 feed/reels/search_posts 时不叠加显式 pageUrls/groupUrls/profileUrls（沿用旧行为）。
    const onlyPassiveSurfaces = surfaces.every((surface) => (
      surface === 'feed' || surface === 'reels' || surface === 'search_posts' || surface === 'post'
    ));
    const sourceMode = surfaces.length === 1 ? surfaces[0] : 'mixed';

    /* -------------------- 1) 名单 -------------------- */

    const people = [];
    const seenProfiles = new Set();

    // 显式 profileUrls：先入队（search 面），与 following/friends 结果按 profileUrl 去重，
    // 数量计入 maxPeople；与本人主页相同则跳过。只跑 feed/reels 时不扫显式主页。
    const includeExplicitProfiles = wantSearch || wantProfiles
      || (!onlyPassiveSurfaces && options.profileUrls.length > 0);
    for (const profileUrl of includeExplicitProfiles ? options.profileUrls : []) {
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
    if (people.length > 0) log(ctx, 'info', `${people.length} explicit profile(s) queued`);

    const kinds = options.skipLists || !wantProfiles
      ? []
      : [...new Set([
        ...(surfaces.includes('both') ? ['following', 'friends'] : []),
        ...surfaces.filter((surface) => surface === 'following' || surface === 'friends'),
      ])];

    for (const kind of kinds) {
      if (people.length >= options.maxPeople) break;
      if (Date.now() >= deadline) {
        skipped.push({ stage: 'list', target: kind, reason: 'deadline_reached' });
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
        skipped.push({ stage: 'list', target: kind, reason: 'list_read_failed' });
        log(ctx, 'warn', `${kind} list failed: ${scrubMessage(error)}`);
        continue;
      }
      if (collected.users.length === 0 && collected.state?.unavailable) {
        skipped.push({ stage: 'list', target: kind, reason: 'unavailable' });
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

    // 自有公共主页：includeOwnPages 时从本人主页链接里找出 Page（属 search/名单面）。
    if (!onlyPassiveSurfaces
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

    /* -------------------- 2) 逐人分析 -------------------- */

    const profileStarts = [];
    const filters = { regions: options.regions, countries: options.countries };
    let deadlineReached = false;

    for (const person of people) {
      if (Date.now() >= deadline) {
        deadlineReached = true;
        skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'deadline_reached' });
        break;
      }

      // 同一账号每小时最多打开多少人；超出时先等，等到剩余预算不足就停。
      const throttle = throttleDelayFor(profileStarts, Date.now(), options.maxProfilesPerHour);
      if (throttle > 0) {
        if (Date.now() + throttle >= deadline) {
          deadlineReached = true;
          skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'hourly_limit' });
          break;
        }
        progress(ctx, Math.min(95, 20 + Math.round((70 * scanned) / people.length)), 'hourly limit: waiting');
        await sleepAbortable(ctx, throttle);
      }

      scanned += 1;
      profileStarts.push(Date.now());
      const label = `profile #${scanned} (${hashRef(person.profileUrl)})`;
      progress(ctx, Math.min(95, 20 + Math.round((70 * (scanned - 1)) / people.length)), `analyzing ${label}`);

      if (blacklist.has(person.profileUrl)) {
        skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'blacklisted' });
        continue;
      }
      let result;
      try {
        result = await analyzeProfile(page, ctx, deadline, person, {
          accountRef: options.accountRef,
          headless: options.headless,
          xDays: options.xDays,
          now,
          label,
          terms,
          includeComments: options.includeComments,
          exchangeRates: options.exchangeRates,
          maxPostsPerDealer: options.maxPostsPerDealer,
          maxCommentsPerPost: options.maxCommentsPerPost,
          postPauseMs: options.postPauseMs,
          commentPauseMs: options.commentPauseMs,
          filters,
          postBudget,
        });
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        if (isBrowserClosedError(error)) {
          throw new sdk.SkillError(
            'browser_launch_failed',
            `browser closed during profile analysis: ${scrubMessage(error)}`,
          );
        }
        skipped.push({ stage: 'profile', target: person.profileUrl, reason: 'analyze_failed' });
        log(ctx, 'warn', `could not analyze ${label}: ${scrubMessage(error)}`);
        continue;
      }

      skipped.push(...result.skipped);
      ignoredCount += result.ignored ?? 0;
      if ((result.irrelevantPosts ?? 0) >= 3 && !result.chinaExporter) {
        addBlacklist('profile', person.profileUrl, result.customer?.name, result.irrelevantPosts);
      }
      if (result.customer) {
        if (result.customer.customerType === 'dealer') dealerSeen += 1;
        customers.push(result.customer);
      }

      // 帖子评论询价：逐帖串行打开，读完再开下一帖。
      if (Array.isArray(result.commenters) && result.commenters.length > 0) {
        const commentRead = await readCommentersForSalePosts(page, ctx, deadline, result.commenters, {
          terms,
          maxCommentsPerPost: options.maxCommentsPerPost,
          postPauseMs: options.postPauseMs,
          commentPauseMs: options.commentPauseMs,
          ownerProfileUrls: [person.profileUrl],
          aiClassify: options.aiClassify,
        });
        ignoredCount += commentRead.ignored;
        skipped.push(...commentRead.skipped);
        customers.push(...commentRead.customers);
      }

      // 车商之间 8–15 秒；每 N 个车商长停一次。
      if (scanned < people.length && Date.now() < deadline) {
        if (options.longPauseEvery > 0 && scanned % options.longPauseEvery === 0) {
          log(ctx, 'info', `long pause after ${scanned} profiles`);
          await sleepAbortable(ctx, jitter(options.longPauseMs, 0.2));
        } else {
          await sleepAbortable(ctx, jitter(options.profilePauseMs));
        }
      }
    }

    /* -------------------- 3) 自有主页 / 群组信息流 -------------------- */

    let discoveredGroups = [];
    if (wantGroup && options.groupUrls.length === 0) {
      discoveredGroups = await discoverJoinedGroups(page, ctx, deadline, {
        accountRef: options.accountRef,
        headless: options.headless,
        limit: 5,
      });
    }
    // 每一面独立：search 叠加 pageUrls，group 叠加群组/已加入群信息流，feed 读首页信息流。
    // 显式 groupUrls/pageUrls 在非 feed/reels-only 运行里始终生效（向后兼容旧任务）。
    const groupTargets = options.groupUrls.length > 0
      ? options.groupUrls.map((url) => ({ url, source: 'group', kind: 'group' }))
      : (wantGroup
        ? (discoveredGroups.length > 0
          ? discoveredGroups.map((url) => ({ url, source: 'group', kind: 'group' }))
          : [{ url: GROUP_FEED_URL, source: 'group', kind: 'group' }])
        : []);
    const feedTargets = [
      ...(wantSearch || (!onlyPassiveSurfaces && options.pageUrls.length > 0)
        ? options.pageUrls.map((url) => ({ url, source: 'search', kind: 'page' }))
        : []),
      ...groupTargets,
      // 首页信息流；feedKind=related 时还会在打开每个帖子后补充「相关帖子」。
      ...(wantFeed ? [{ url: HOME_FEED_URL, source: 'feed', kind: 'feed' }] : []),
    ];
    for (const target of feedTargets) {
      if (Date.now() >= deadline) {
        skipped.push({ stage: target.kind, target: target.url, reason: 'deadline_reached' });
        break;
      }
      const targetKey = target.kind === 'group' ? (normalizeGroupUrl(target.url) || target.url) : target.url;
      if (blacklist.has(targetKey)) {
        skipped.push({ stage: target.kind, target: target.url, reason: 'blacklisted' });
        continue;
      }
      progress(ctx, 92, `reading ${target.kind} feed`);
      try {
        await navigate(page, target.url, ctx, deadline, `${target.kind} feed`);
        const state = await assertSession(page, ctx, options.accountRef, options.headless, `${target.kind} feed`);
        // 群组来源要带出群 id / 群链接 / 群名称，买家评论也归到同一个群。
        // /groups/feed 是聚合信息流，没有单一群 id，跳过群信息抽取。
        const isGroupPageUrl = /\/groups\/(?!feed|joins|discover|categories)[^/?#]+/i.test(target.url);
        const targetGroupId = isGroupPageUrl ? target.url.match(/\/groups\/([^/?#]+)/i)?.[1] : null;
        if (targetGroupId) {
          lastGroupId = targetGroupId;
          let landedPath = '';
          try { landedPath = new URL(page.url()).pathname; } catch { landedPath = String(page.url() || ''); }
          const onTarget = landedPath.includes(`/groups/${targetGroupId}`);
          if (!onTarget) {
            redirectedTargets += 1;
            skipped.push({ stage: target.kind, target: target.url, reason: 'group_redirected' });
            log(ctx, 'warn', `group #${hashRef(targetGroupId)} redirected to ${landedPath || 'unknown'}; skipped`);
            continue;
          }
        }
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
          log(ctx, 'info', `${target.kind} info: id=${hashRef(group.id ?? '')} name=${group.name ? 'yes' : 'no'}`);
        }
        // 群组首页是异步渲染的；不等首批 article 会出现「滚动 3 次仍为空」直接放弃。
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
          skipped.push({ stage: target.kind, target: target.url, reason: 'unavailable' });
          continue;
        }
        const groupFields = target.kind === 'group'
          ? { groupId: group?.id ?? null, groupUrl: group?.url ?? null, groupName: group?.name ?? null }
          : {};
        // 1) 先收集信息流卡片，只保留 permalink 与可见时间；正文以永久链接页为准。
        const rawPosts = [];
        const rawLimit = target.kind === 'feed'
          ? options.maxPosts
          : options.maxPostsPerDealer * 2;
        const mergeRawPosts = (incoming) => {
          let added = 0;
          for (const raw of Array.isArray(incoming) ? incoming : []) {
            const url = pickFeedPermalink(raw?.hrefs);
            const key = url ?? `text:${raw?.text ?? ''}|${raw?.timeText ?? ''}`;
            if (rawPosts.some((post) => (post.url ?? `t:${post.text}|${post.timeText}`) === key)) continue;
            rawPosts.push({
              url,
              text: cleanInline(raw?.text) || null,
              timeText: raw?.timeText ?? null,
              postedAt: raw?.postedAt ?? null,
              authorHref: raw?.authorHref ?? null,
              authorName: cleanInline(raw?.authorName) || null,
              hrefs: Array.isArray(raw?.hrefs) ? raw.hrefs.slice(0, 20) : [],
              commentCount: normalizeCount(raw?.commentCount),
            });
            added += 1;
          }
          return added;
        };
        const collectTargetPosts = () => scrollCollect(page, ctx, deadline, {
          extract: extractFeedPosts,
          args: { limit: rawLimit },
          merge: mergeRawPosts,
          done: () => rawPosts.length >= rawLimit,
          scrollWaitMs: jitter(options.postPauseMs),
          // 群组卡片正文默认折叠在「… 展开」后，先展开再抽取，否则价格/在售词
          // 读不到，所有帖子都会被误判为无关。
          beforeExtract: expandSeeMore,
          // 首页/群组信息流是虚拟化滚动容器，必须滚容器而不是 window。
          scroll: 'feed',
        });
        let scrollOutcome = await collectTargetPosts();
        if (target.kind === 'group' && rawPosts.length === 0 && Date.now() < deadline) {
          // Group page may still be hydrating or the first navigation landed on a
          // transient shell. Reload once with a longer article wait before giving up.
          log(ctx, 'warn', `no group posts on first load; reloading ${target.kind}`);
          try {
            await navigate(page, target.url, ctx, deadline, `${target.kind} feed (reload)`);
            await assertSession(page, ctx, options.accountRef, options.headless, `${target.kind} feed reload`);
            await ctx.sdk.abortable(
              page.waitForSelector('div[role="article"], [role="article"]', {
                state: 'attached',
                timeout: timeoutFor(deadline, 25000),
              }),
              ctx.signal,
            ).catch(() => {});
            await sleepAbortable(ctx, 1200);
            scrollOutcome = await collectTargetPosts();
          } catch (error) {
            if (isAbort(error, sdk)) throw error;
            if (error?.code === 'need_human') throw error;
            log(ctx, 'warn', `group reload failed: ${scrubMessage(error)}`);
          }
        }
        if (targetGroupId) {
          let landedPath = '';
          try { landedPath = new URL(page.url()).pathname; } catch { landedPath = String(page.url() || ''); }
          if (!landedPath.includes(`/groups/${targetGroupId}`)) {
            redirectedTargets += 1;
            skipped.push({ stage: target.kind, target: target.url, reason: 'group_redirected' });
            log(ctx, 'warn', `group #${hashRef(targetGroupId)} redirected to ${landedPath || 'unknown'} while reading; skipped`);
            continue;
          }
        }
        targetPostsSeen += rawPosts.length;
        log(ctx, 'info', `${target.kind} feed collected ${rawPosts.length} raw post(s)`);
        if (scrollOutcome.deadlineReached) {
          skipped.push({ stage: target.kind, target: target.url, reason: 'deadline_reached' });
        }

        // 2) 逐帖打开永久链接：群组/主页卡片不暴露作者主页链接，帖子页才有。
        let feedCustomers = 0;
        let visited = 0;
        const feedStats = { ignored: 0, noPermalink: 0, noAuthor: 0, outsideWindow: 0, postErrors: 0 };
        for (const raw of rawPosts) {
          if (Date.now() >= deadline) {
            skipped.push({ stage: target.kind, target: raw.url ?? target.url, reason: 'deadline_reached' });
            break;
          }
          const overPostBudget = target.kind === 'feed'
            ? feedBudget.used >= feedBudget.limit
            : postBudget.used >= postBudget.limit;
          if (overPostBudget) {
            skipped.push({ stage: target.kind, target: raw.url ?? target.url, reason: 'post_limit_reached' });
            break;
          }
          if (!raw.url) {
            // 首页推荐流里大量卡片只链到群/主页，没有单帖永久链接。求购帖的
            // 正文本身已经足够成为线索，不能因为缺 permalink 整张丢掉。
            if (target.kind === 'feed') {
              const cardCustomer = customerFromCardLead({
                raw,
                terms,
                exchangeRates: options.exchangeRates,
                filters,
                now,
                xDays: options.xDays,
                source: 'feed',
              });
              if (cardCustomer) {
                customers.push(cardCustomer);
                feedCardsSeen += 1;
                feedCustomers += 1;
                continue;
              }
            }
            let cardSkipReason = 'no_permalink';
            if (target.kind === 'group') {
              if ((!raw.authorHref || !parseProfileLink(raw.authorHref)) && Array.isArray(raw.hrefs)) {
                for (const href of raw.hrefs) {
                  const profile = parseProfileLink(href);
                  if (!profile) continue;
                  const rawHref = String(href || '');
                  if (/^\/groups\/[^/]+\/?$/i.test(rawHref)) continue;
                  if (/\/groups\/[^/]+\/(?:posts|permalink)\//i.test(rawHref)) continue;
                  raw.authorHref = profile.profileUrl;
                  break;
                }
              }
              const groupText = `${groupFields.groupName ?? ''} ${groupFields.groupUrl ?? ''}`;
              const cardResult = customerFromGroupCard({
                raw, groupFields, terms, options, filters, now, groupText,
              });
              if (cardResult?.customer) {
                customers.push(cardResult.customer);
                feedCustomers += 1;
                continue;
              }
              const snippet = String(raw.text || '').replace(/\s+/g, '_').slice(0, 34);
              cardSkipReason = `${cardResult?.reason ?? 'null'}:${snippet}`;
            }
            feedStats.noPermalink += 1;
            skipped.push({ stage: target.kind, target: hashRef(raw.text ?? target.url), reason: cardSkipReason.slice(0, 58) });
            continue;
          }
          if (target.kind === 'feed') feedCardsSeen += 1;
          // 先用卡片正文做一次本地判定：纯晒车/无关帖不打开永久链接，节省预算。
          if (!raw.text) {
            feedStats.ignored += 1;
            ignoredCount += 1;
            continue;
          }
          const preParsed = vehiclesFromPost({ text: raw.text, url: raw.url, postedAt: raw.postedAt }, terms, options.exchangeRates);
          // 卡片正文常被「… 展开」截断，价格/在售词可能还没渲染出来；只要出现
          // 车辆术语就打开永久链接读全文，再按全文判定 sell / buy / ignore。
          // 首页推荐流里正文很短、只写「send what you have」的求购卡片也要打开。
          const truncated = /(?:…|\.\.\.)\s*(?:展开|see more|voir plus|ver más)/i.test(raw.text);
          const buyerCard = target.kind === 'feed' && looksLikeBuyerCard(raw.text);
          if (preParsed.kind === 'ignore'
            && !(truncated && matchVehicleTerms(raw.text, terms).length > 0)
            && !buyerCard) {
            feedStats.ignored += 1;
            ignoredCount += 1;
            continue;
          }
          visited += 1;
          if (target.kind === 'feed') {
            feedBudget.used += 1;
            // feed 的 scanned 表示实际打开分析的推荐帖数。
            scanned += 1;
          } else {
            postBudget.used += 1;
          }
          try {
            await navigate(page, raw.url, ctx, deadline, `${target.kind} post`);
            if (!postPermalinkMatches(page.url(), raw.url)) {
              feedStats.postErrors += 1;
              skipped.push({ stage: target.kind, target: raw.url, reason: 'post_redirected' });
              continue;
            }
            await assertSession(page, ctx, options.accountRef, options.headless, `${target.kind} post`);
            // 永久链接页的正文也可能折叠在「… 展开 / See more」后。
            await ctx.sdk.abortable(
              page.waitForSelector('div[role="article"], [role="article"], [role="feed"], div[role="dialog"]', {
                state: 'attached',
                timeout: timeoutFor(deadline, 10000),
              }),
              ctx.signal,
            ).catch(() => {});
            await ctx.sdk.abortable(page.evaluate(expandSeeMore), ctx.signal).catch(() => {});
            await sleepAbortable(ctx, 800);
            const targetPostId = String(raw.url).match(/\/(?:posts|permalink)\/([^/?#]+)/)?.[1]
              ?? new URL(raw.url).searchParams.get('story_fbid');
            let pageInfo = null;
            const postWaitUntil = Math.min(Date.now() + 10000, Math.max(Date.now() + 500, deadline - 500));
            do {
              pageInfo = (await ctx.sdk.abortable(
                page.evaluate(extractPostPage, { targetId: targetPostId }),
                ctx.signal,
              )) ?? null;
              if (pageInfo) break;
              await sleepAbortable(ctx, 700);
            } while (Date.now() < postWaitUntil);
            if (!pageInfo && target.kind === 'group') {
              feedStats.postErrors += 1;
              skipped.push({ stage: target.kind, target: raw.url, reason: 'post_target_not_found' });
              continue;
            }
            if (pageInfo?.permalink && !postPermalinkMatches(pageInfo.permalink, raw.url)) {
              feedStats.postErrors += 1;
              skipped.push({ stage: target.kind, target: raw.url, reason: 'post_redirected' });
              continue;
            }
            const postedAtRaw = pageInfo?.postedAt ?? raw.postedAt ?? raw.timeText;
            const date = parseFacebookTime(postedAtRaw, now);
            if (!date || !isWithinWindow(date, options.xDays, now)) {
              feedStats.outsideWindow += 1;
              skipped.push({ stage: target.kind, target: raw.url, reason: 'outside_window' });
              continue;
            }
            const text = cleanInline(pageInfo?.text) || raw.text;
            if (!text) {
              ignoredCount += 1;
              continue;
            }

            const parsed = vehiclesFromPost(
              { text, url: raw.url, postedAt: date.toISOString() },
              terms,
              options.exchangeRates,
            );
            const reviewOnly = parsed.kind === 'ignore'
              && matchVehicleTerms(text, terms).length > 0;
            if (parsed.kind === 'ignore' && !reviewOnly) {
              feedStats.ignored += 1;
              ignoredCount += 1;
              continue;
            }

            // 群组/首页推荐流卡片的作者锚点可能是浏览者/推荐人，甚至是群链接；
            // pickFeedAuthorHref 优先用可解析的卡片作者，否则回退到帖子页作者。
            // Page 面反而以帖子页作者为准（卡片可能是浏览者）。
            const authorHrefResolved = target.kind === 'page'
              ? (pageInfo?.authorHref ?? raw.authorHref ?? null)
              : pickFeedAuthorHref(raw.authorHref, pageInfo?.authorHref);
            const authorProfile = authorHrefResolved ? parseProfileLink(authorHrefResolved) : null;
            if (!authorProfile) {
              feedStats.noAuthor += 1;
              skipped.push({ stage: target.kind, target: raw.url, reason: 'author_unavailable' });
              continue;
            }

            const country = inferCountry({
              profileUrl: authorProfile.profileUrl,
              nameText: cleanInline(pageInfo?.authorName) || raw.authorName || '',
              bioText: '',
              postsText: [text],
              groupText: target.kind === 'group' ? `${groupFields.groupName ?? ''} ${target.url}` : '',
            });
            if (reviewOnly) {
              if (!matchesCountryFilters(country, filters)) {
                skipped.push({ stage: target.kind, target: raw.url, reason: 'country_unmatched' });
                continue;
              }
              feedStats.ignored += 1;
              ignoredCount += 1;
              addReviewPost({
                uid: authorProfile.userId || authorProfile.profileUrl,
                name: cleanInline(pageInfo?.authorName) || raw.authorName || null,
                authorProfileUrl: authorProfile.profileUrl,
                source: target.kind === 'group' ? 'group' : target.kind === 'feed' ? 'feed' : 'search',
                ...groupFields,
                countryCode: country.countryCode,
                countryName: country.countryName ?? '',
                region: country.region ?? '',
                city: country.city ?? '',
                countrySource: country.countrySource,
                countryConfidence: country.countryConfidence,
                url: raw.url,
                text: text.slice(0, 800),
                postedAt: date.toISOString(),
              });
              continue;
            }
            let classified = classifyCustomerByTerms({
              headline: '',
              texts: [text],
              vehicles: parsed.vehicles,
              terms,
            });
            // 帖文已判定为在售/求购时，作者本身就是卖家/买家；即使没抽到具体
            // 车型字段（品牌不在词表、图片帖等），也按帖子类型入客户表。
            if (!classified.customerType) {
              if (parsed.kind === 'sell') {
                classified = { customerType: 'dealer', confidence: 0.7, segment: 'b2b', language: null };
              } else if (parsed.kind === 'buy_intent') {
                classified = { customerType: 'buyer', confidence: 0.72, segment: 'b2c', language: null };
              } else if (parsed.kind === 'procure_intent') {
                classified = { customerType: 'procurement', confidence: 0.7, segment: 'b2b', language: null };
              }
            }
            if (!classified.customerType) {
              feedStats.ignored += 1;
              ignoredCount += 1;
              continue;
            }
            // 非中国作者在售帖 + 从中国订货/发货：对我们的出口业务是进口商，
            // 不是本地车商（本地车商与进口商的分界看是否从中国进货）。
            if (parsed.kind === 'sell' && isChinaImportingBuyer({ text, countryCode: country.countryCode })) {
              classified = {
                customerType: 'importer',
                confidence: 0.78,
                segment: 'b2b',
                language: classified.language ?? null,
              };
            }
            // 中国作者在售/批发：对出口业务是出口商（供货方），单独成类，
            // 且不受目标国家过滤影响（运营要单独筛选出口商）。
            if (classified.customerType === 'dealer'
              && String(country.countryCode || '').toUpperCase() === 'CN') {
              classified = {
                customerType: 'exporter',
                confidence: classified.confidence,
                segment: 'b2b',
                language: classified.language ?? null,
              };
            }
            if (classified.customerType === 'exporter' && !exporterAllowed(options, country)) {
              skipped.push({ stage: target.kind, target: raw.url, reason: 'exporter_filtered' });
              continue;
            }
            // 求购/采购帖作者国家未知时保留：这类帖子本身就是需求信号，
            // 与评论买家同一规则，不能被目标国家过滤误杀。
            const buyerSeeking = parsed.kind === 'procure_intent' || parsed.kind === 'buy_intent'
              || classified.customerType === 'procurement' || classified.customerType === 'buyer';
            const authorMatches = classified.customerType === 'exporter'
              || matchesCountryFilters(country, filters)
              || (buyerSeeking && !country.countryCode);
            if (!authorMatches && target.kind !== 'page') {
              skipped.push({ stage: target.kind, target: raw.url, reason: 'country_unmatched' });
              continue;
            }
            const scored = scoreCustomer({
              customerType: classified.customerType,
              vehicles: parsed.vehicles,
              recentPosts: 1,
            });
            const authorCustomer = {
              ...groupFields,
              uid: authorProfile.userId || authorProfile.profileUrl,
              name: cleanInline(pageInfo?.authorName) || raw.authorName || null,
              profileUrl: authorProfile.profileUrl,
              pageUrl: null,
              // 帖子级去重键：服务端按 profileUrl + postUrl 跳过已经入库的帖子。
              postUrl: sanitizeFacebookUrl(raw.url),
              customerType: classified.customerType,
              segment: classified.segment,
              countryCode: country.countryCode,
              countryName: country.countryName,
              region: country.region,
              city: country.city,
              countrySource: country.countrySource,
              countryConfidence: country.countryConfidence,
              language: classified.language,
              confidence: classified.confidence,
              score: scored.score,
              grade: scored.grade,
              source: target.source,
              socialAccounts: [{
                platform: 'facebook',
                uid: authorProfile.userId || authorProfile.profileUrl,
                url: authorProfile.profileUrl,
                role: 'profile',
                isPrimary: true,
                source: 'auto',
              }],
              contact: extractContact([text]),
              notes: '',
              tags: [],
              evidence: [{
                type: 'post',
                text: text.slice(0, 200),
                url: sanitizeFacebookUrl(raw.url),
                postedAt: date.toISOString(),
              }],
              recentPosts: 1,
              ...aggregateCommentStats([{ commentCount: raw.commentCount }]),
              lastPostAt: date.toISOString(),
              vehicles: parsed.vehicles,
            };
            // 页面直扫时作者可能不在目标国家（中国出口商主页），仍继续读评论；
            // 但不要把作者本人当客户写入。
            if (authorMatches) {
              customers.push(authorCustomer);
              feedCustomers += 1;
            }

            // 3) sell 帖读评论询价；作者本人评论排除。评论多的帖子即使没有
            //    解析出车型也读（minComments 阈值）。
            const hotComments = options.minComments > 0 && (raw.commentCount ?? 0) >= options.minComments;
            if (options.includeComments && parsed.kind === 'sell' && (parsed.vehicles.length > 0 || hotComments)) {
              const commentResult = await collectCommenters(page, ctx, deadline, {
                postUrl: raw.url,
                postText: text,
                postVehicles: parsed.vehicles,
                terms,
                maxCommentsPerPost: options.maxCommentsPerPost,
                commentPauseMs: options.commentPauseMs,
                ownerProfileUrls: [authorProfile.profileUrl],
                aiClassify: options.aiClassify,
              });
              ignoredCount += commentResult.ignored ?? 0;
              skipped.push(...commentResult.skipped);
              // 同一帖的卖家车源也记录评论数，便于运营判断热度。
              for (const vehicle of parsed.vehicles) {
                vehicle.commentCount = commentResult.commentCount ?? 0;
              }
              // 评论买家也带上原帖 URL：服务端可按 profileUrl + postUrl 跨批次去重。
              customers.push(...commentResult.customers.map((customer) => ({
                ...groupFields,
                ...customer,
                postUrl: customer.postUrl ?? sanitizeFacebookUrl(raw.url),
              })));
            }

            // 4) feedKind=related：帖子详情页下方的「相关帖子 / Related posts」。
            //    只把命中车辆术语的卡片加入队列；列表页同一个帖子的重复卡片按 URL 去重。
            if (target.kind === 'feed' && options.feedKind === 'related') {
              const relatedSeen = new Set(rawPosts.map((post) => post.url).filter(Boolean));
              let relatedCards = [];
              try {
                relatedCards = await ctx.sdk.abortable(
                  page.evaluate(extractFeedPosts, { limit: options.maxPosts }),
                  ctx.signal,
                ) ?? [];
              } catch (error) {
                if (isAbort(error, sdk)) throw error;
                log(ctx, 'warn', `related posts unavailable: ${scrubMessage(error)}`);
              }
              for (const card of Array.isArray(relatedCards) ? relatedCards : []) {
                if (feedBudget.used >= feedBudget.limit) break;
                const relatedUrl = pickFeedPermalink(card?.hrefs);
                if (!relatedUrl || relatedSeen.has(relatedUrl)) continue;
                relatedSeen.add(relatedUrl);
                const relatedText = cleanInline(card?.text) || null;
                if (!relatedText || matchVehicleTerms(relatedText, terms).length === 0) {
                  feedStats.ignored += 1;
                  ignoredCount += 1;
                  continue;
                }
                rawPosts.push({
                  url: relatedUrl,
                  text: relatedText,
                  timeText: card?.timeText ?? null,
                  postedAt: card?.postedAt ?? null,
                  authorHref: card?.authorHref ?? null,
                  authorName: cleanInline(card?.authorName) || null,
                  commentCount: normalizeCount(card?.commentCount),
                });
              }
            }
          } catch (error) {
            if (isAbort(error, sdk)) throw error;
            if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
            feedStats.postErrors += 1;
            skipped.push({ stage: target.kind, target: raw.url, reason: 'post_read_failed' });
            log(ctx, 'warn', `${target.kind} post failed: ${scrubMessage(error)}`);
          }
          await sleepAbortable(ctx, jitter(options.postPauseMs));
        }
        log(ctx, 'info', `${target.kind} feed: ${rawPosts.length} card(s), ${visited} opened, ${feedCustomers} author customer(s); ignored=${feedStats.ignored} no_permalink=${feedStats.noPermalink} no_author=${feedStats.noAuthor} outside_window=${feedStats.outsideWindow} errors=${feedStats.postErrors}`);
        if (target.kind === 'group' && feedStats.ignored >= 3) {
          addBlacklist('group', target.url, group?.name, feedStats.ignored);
        }
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        skipped.push({ stage: target.kind, target: target.url, reason: 'feed_read_failed' });
        log(ctx, 'warn', `${target.kind} feed failed: ${scrubMessage(error)}`);
      }
    }

    /* -------------------- 3.4) 帖子搜索（求购帖） -------------------- */

    if (wantPostSearch && Date.now() < deadline) {
      progress(ctx, 93, 'searching posts');
      // 同一 postUrl 跨关键词只分析一次。
      const seenPostUrls = new Set();
      const noiseKeys = new Set();
      const searchStats = { cards: 0, opened: 0, ignored: 0, noPermalink: 0, outsideWindow: 0, duplicates: 0, errors: 0 };

      for (const keyword of options.postSearchKeywords) {
        if (Date.now() >= deadline) {
          skipped.push({ stage: 'search_posts', target: hashRef(keyword), reason: 'deadline_reached' });
          break;
        }
        const searchUrl = buildPostSearchUrl(keyword, { sinceDays: options.postSearchSinceDays });
        if (!searchUrl) {
          skipped.push({ stage: 'search_posts', target: hashRef(keyword), reason: 'invalid_keyword' });
          continue;
        }

        const cards = [];
        try {
          await navigate(page, searchUrl, ctx, deadline, 'post search');
          const state = await assertSession(page, ctx, options.accountRef, options.headless, 'post search');
          if (state.unavailable) {
            skipped.push({ stage: 'search_posts', target: hashRef(keyword), reason: 'search_unavailable' });
            continue;
          }
          // 搜索结果异步渲染；等首批 article 失败不致命，交给 scrollCollect 判断。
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
            log(ctx, 'warn', 'no article appeared on post search');
          }

          const outcome = await scrollCollect(page, ctx, deadline, {
            extract: extractFeedPosts,
            args: { limit: options.maxPostsPerKeyword },
            merge: (incoming) => {
              let added = 0;
              for (const raw of Array.isArray(incoming) ? incoming : []) {
                const url = pickFeedPermalink(raw?.hrefs);
                const text = cleanInline(raw?.text) || null;
                if (!url && !text) {
                  // 搜索页的「搜索结果」标题、导航条等纯导航卡片：只累计 ignore。
                  const noiseKey = `${raw?.authorHref ?? ''}|${raw?.timeText ?? ''}|${raw?.postedAt ?? ''}`;
                  if (!noiseKeys.has(noiseKey)) {
                    noiseKeys.add(noiseKey);
                    searchStats.ignored += 1;
                    ignoredCount += 1;
                  }
                  continue;
                }
                const key = url ?? `text:${text ?? ''}|${raw?.timeText ?? ''}`;
                if (cards.some((card) => (card.url ?? `t:${card.text}|${card.timeText}`) === key)) continue;
                cards.push({
                  url,
                  text,
                  timeText: raw?.timeText ?? null,
                  postedAt: raw?.postedAt ?? null,
                  authorHref: raw?.authorHref ?? null,
                  authorName: cleanInline(raw?.authorName) || null,
                  commentCount: normalizeCount(raw?.commentCount),
                });
                added += 1;
                if (cards.length >= options.maxPostsPerKeyword) break;
              }
              return added;
            },
            done: () => cards.length >= options.maxPostsPerKeyword,
            scrollWaitMs: jitter(options.postPauseMs),
            beforeExtract: expandSeeMore,
            scroll: 'feed',
          });
          if (outcome.deadlineReached) {
            skipped.push({ stage: 'search_posts', target: hashRef(keyword), reason: 'deadline_reached' });
          }
        } catch (error) {
          if (isAbort(error, sdk)) throw error;
          if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
          if (isBrowserClosedError(error)) {
            throw new sdk.SkillError(
              'browser_launch_failed',
              `browser closed while searching posts: ${scrubMessage(error)}`,
            );
          }
          skipped.push({ stage: 'search_posts', target: hashRef(keyword), reason: 'search_unavailable' });
          log(ctx, 'warn', `post search failed: ${scrubMessage(error)}`);
          await sleepAbortable(ctx, jitter(options.postPauseMs));
          continue;
        }

        postSearchSeen += cards.length;
        searchStats.cards += cards.length;

        for (const raw of cards) {
          if (Date.now() >= deadline) {
            skipped.push({ stage: 'search_posts', target: raw.url ?? hashRef(keyword), reason: 'deadline_reached' });
            break;
          }
          if (!raw.url) {
            // 结果卡片没有单帖永久链接：正文像求购且作者可解析时，照样出线索。
            const cardCustomer = customerFromCardLead({
              raw,
              terms,
              exchangeRates: options.exchangeRates,
              filters,
              now,
              xDays: options.xDays,
              source: 'search_posts',
            });
            if (cardCustomer) {
              customers.push(cardCustomer);
              continue;
            }
            searchStats.noPermalink += 1;
            skipped.push({ stage: 'search_posts', target: hashRef(raw.text ?? keyword), reason: 'no_permalink' });
            continue;
          }
          if (seenPostUrls.has(raw.url)) {
            searchStats.duplicates += 1;
            continue;
          }
          seenPostUrls.add(raw.url);

          // 先用卡片正文本地判定：纯晒车/无关帖不打开永久链接，节省预算。
          if (!raw.text) {
            searchStats.ignored += 1;
            ignoredCount += 1;
            continue;
          }
          const preParsed = vehiclesFromPost(
            { text: raw.text, url: raw.url, postedAt: raw.postedAt },
            terms,
            options.exchangeRates,
          );
          const truncated = /(?:…|\.\.\.)\s*(?:展开|see more|voir plus|ver más)/i.test(raw.text);
          const buyerCard = looksLikeBuyerCard(raw.text);
          if (preParsed.kind === 'ignore'
            && !(truncated && matchVehicleTerms(raw.text, terms).length > 0)
            && !buyerCard) {
            searchStats.ignored += 1;
            ignoredCount += 1;
            continue;
          }

          searchStats.opened += 1;
          scanned += 1;
          const analysis = await analyzeSearchPost(page, ctx, deadline, raw, {
            terms,
            options,
            filters,
            now,
          });
          customers.push(...analysis.customers);
          skipped.push(...analysis.skipped);
          ignoredCount += analysis.ignored;
          if (analysis.review) addReviewPost(analysis.review);
          if (analysis.skipped.some((entry) => entry.reason === 'outside_window')) {
            searchStats.outsideWindow += 1;
          }
          if (analysis.skipped.some((entry) => entry.reason === 'post_read_failed'
            || entry.reason === 'post_redirected')) {
            searchStats.errors += 1;
          }
          await sleepAbortable(ctx, jitter(options.postPauseMs));
        }

        log(
          ctx,
          'info',
          `post search "${keyword.slice(0, 40)}": ${cards.length} card(s), `
            + `${searchStats.opened} opened total; ignored=${searchStats.ignored} `
            + `no_permalink=${searchStats.noPermalink} outside_window=${searchStats.outsideWindow} `
            + `duplicates=${searchStats.duplicates} errors=${searchStats.errors}`,
        );

        // 关键词之间随机间隔，遵守 deadline。
        if (Date.now() < deadline) {
          await sleepAbortable(ctx, jitter(Math.round((options.minDelayMs + options.maxDelayMs) / 2)));
        }
      }
    }

    /* -------------------- 3.5) Reels -------------------- */

    if (wantReels && Date.now() < deadline) {
      progress(ctx, 94, 'reading reels');
      try {
        const reelResult = await scanReels(page, ctx, deadline, {
          reelsUrl: options.reelsUrl,
          reelUrls: options.reelUrls,
          maxReels: options.maxReels,
          terms,
          exchangeRates: options.exchangeRates,
          xDays: options.xDays,
          now,
          includeComments: options.includeComments,
          maxCommentsPerPost: options.maxCommentsPerPost,
          commentPauseMs: options.commentPauseMs,
          postPauseMs: options.postPauseMs,
          filters,
          accountRef: options.accountRef,
          headless: options.headless,
          minComments: options.minComments,
          aiClassify: options.aiClassify,
          includeExporters: options.includeExporters,
          exporterCountries: options.exporterCountries,
        });
        customers.push(...reelResult.customers);
        skipped.push(...reelResult.skipped);
        ignoredCount += reelResult.ignored ?? 0;
        scanned += reelResult.opened ?? 0;
        reelsSeen += reelResult.seen ?? 0;
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        skipped.push({ stage: 'reels', target: options.reelsUrl, reason: 'feed_read_failed' });
        log(ctx, 'warn', `reels scan failed: ${scrubMessage(error)}`);
      }
    }

    if (wantPosts && Date.now() < deadline) {
      progress(ctx, 96, 'reading direct posts');
      const direct = await scanDirectPosts(page, ctx, deadline, options, { terms, filters, now });
      customers.push(...direct.customers);
      skipped.push(...direct.skipped);
      scanned += direct.scanned;
    }

    /* -------------------- 4) 报告 -------------------- */

    if (scanned === 0 && customers.length === 0 && feedCardsSeen === 0
      && reelsSeen === 0 && postSearchSeen === 0 && targetPostsSeen === 0) {
      if (deadlineReached || Date.now() >= deadline) {
        throw new sdk.SkillError('page_load_timeout', 'run timed out before any profile could be read');
      }
      const singleSource = surfaces.length === 1 ? surfaces[0] : null;
      const pageOnly = wantSearch || options.pageUrls.length > 0;
      log(ctx, 'warn', `no data read: scanned=${scanned} customers=${customers.length} ignored=${ignoredCount} skipped=${skipped.length}`);
      if (redirectedTargets > 0 || (lastGroupId && !page.url().includes(`/groups/${lastGroupId}`))) {
        throw new sdk.SkillError(
          'need_human',
          `group page redirected away from target group (redirected=${redirectedTargets}); `
            + 'Facebook may be rate-limiting group access for this account or the group is restricted',
        );
      }
      let diagnostics = null;
      try {
        diagnostics = await ctx.sdk.abortable(page.evaluate(() => {
          const text = String(document.body?.innerText || '');
          const articles = document.querySelectorAll('div[role="article"], [role="article"]').length;
          const postLinks = document.querySelectorAll('a[href*="/posts/"], a[href*="/permalink/"]').length;
          return {
            finalUrl: String(location.href || '').split('?')[0],
            title: String(document.title || '').slice(0, 120),
            bodyLen: text.length,
            articles,
            postLinks,
            loginForm: Boolean(document.querySelector('input[name="email"], input[name="pass"]')),
            joinVisible: /加入小组|加入群组|^Join group$/im.test(text.slice(0, 1200)),
            memberVisible: /已加入|Joined|Leave group|退出小组/i.test(text.slice(0, 1200)),
            bodyHead: text.replace(/\s+/g, ' ').slice(0, 300),
            bodyTail: text.replace(/\s+/g, ' ').slice(-300),
            articleInfo: [...document.querySelectorAll('div[role="article"], [role="article"]')].slice(0, 6).map((el) => {
              const t = String(el.innerText || '').replace(/\s+/g, ' ').trim();
              return {
                len: t.length,
                head: t.slice(0, 160),
                hrefs: el.querySelectorAll('a[href]').length,
                inFeed: Boolean(el.closest('[role="feed"]')),
                msg: Boolean(el.querySelector('div[data-ad-preview="message"], div[data-testid="post_message"]')),
              };
            }),
            feedInfo: (() => {
              const feeds = [...document.querySelectorAll('[role="feed"]')];
              return feeds.slice(0, 3).map((feed) => {
                const text = String(feed.innerText || '').replace(/\s+/g, ' ').trim();
                const children = [...feed.children];
                return {
                  children: children.length,
                  textLen: text.length,
                  head: text.slice(0, 160),
                  childInfo: children.slice(0, 5).map((child) => {
                    const t = String(child.innerText || '').replace(/\s+/g, ' ').trim();
                    return {
                      tag: child.tagName,
                      role: child.getAttribute('role'),
                      len: t.length,
                      head: t.slice(0, 80),
                      hrefs: child.querySelectorAll('a[href]').length,
                    };
                  }),
                };
              });
            })(),
            posinsetCount: document.querySelectorAll('[aria-posinset]').length,
          };
        }), ctx.signal);
      } catch {}
      const err = new sdk.SkillError(
        'no_data_found',
        singleSource === 'feed'
          ? 'no posts could be read from the home feed; check the login state and feed visibility'
          : singleSource === 'reels'
            ? 'no reels could be read; check reelsUrl/reelUrls, the login state and reel visibility'
            : singleSource === 'search_posts'
              ? 'no posts could be read from Facebook post search; '
                + 'check postSearchKeywords, the login state and search visibility'
              : pageOnly
              ? `no customers were found on ${options.pageUrls.length} page(s); `
                + 'check the page URLs, login state and the xDays window'
              : `no people could be read from the ${singleSource ?? 'requested surfaces'} of account ${options.accountRef}; `
                + 'check the login state and list visibility',
      );
      if (diagnostics) err.result = { diagnostics };
      throw err;
    }

    mergeBlacklistCache(profileDir, id, blacklistReport);
    const report = buildMarketReport({
      sourceMode,
      xDays: options.xDays,
      regions: options.regions,
      countries: options.countries,
      scanned,
      customers,
      review: reviewReport,
      skipped,
      blacklist: blacklistReport,
      ignoredCount,
      maxDealers: options.maxDealers,
      tookMs: Date.now() - startedAt,
    });

    log(
      ctx,
      'info',
      `done: ${report.scanned} scanned, ${report.customers.length} customer(s), `
        + `${report.counts.listings} listing(s), ${report.counts.inquiries} inquir(ies), `
        + `${report.ignoredCount} ignored, ${report.skipped.length} skipped`,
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
        // 关闭失败不影响结果；sidecar 退出前还会兜底清理。
      }
    }
  }
}

// 端到端校验脚本用：复用与 skill 完全相同的页面抽取函数。

/**
 * 直接扫描指定帖子链接（postUrls）：不依赖名单/信息流，按帖子永久链接逐条
 * 打开，判定作者身份并可选读评论区询价。用于运营拿到的单条求购帖/经销商帖。
 */
async function scanDirectPosts(page, ctx, deadline, options, { terms, filters, now }) {
  const out = { customers: [], skipped: [], scanned: 0 };
  const postUrls = Array.isArray(options.postUrls) ? options.postUrls : [];
  for (const postUrl of postUrls) {
    if (Date.now() >= deadline) {
      out.skipped.push({ stage: 'post', target: postUrl, reason: 'deadline_reached' });
      break;
    }
    try {
      await navigate(page, postUrl, ctx, deadline, 'direct post');
      if (!postPermalinkMatches(page.url(), postUrl)) {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'post_redirected' });
        continue;
      }
      await assertSession(page, ctx, options.accountRef, options.headless, 'direct post');
      await ctx.sdk.abortable(page.evaluate(expandSeeMore), ctx.signal).catch(() => {});
      await sleepAbortable(ctx, 700);
      const targetPostId = String(postUrl).match(/\/(?:posts|permalink)\/([^/?#]+)/)?.[1]
        ?? new URL(postUrl).searchParams.get('story_fbid');
      const info = (await ctx.sdk.abortable(
        page.evaluate(extractPostPage, { targetId: targetPostId }),
        ctx.signal,
      )) ?? null;
      if (!info) {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'post_target_not_found' });
        continue;
      }
      const date = parseFacebookTime(info.postedAt, now);
      if (!date || !isWithinWindow(date, options.xDays, now)) {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'outside_window' });
        continue;
      }
      const text = cleanInline(info.text);
      if (!text) {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'no_text' });
        continue;
      }
      const parsed = vehiclesFromPost(
        { text, url: postUrl, postedAt: date.toISOString() },
        terms,
        options.exchangeRates,
      );
      if (parsed.kind === 'ignore') {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'irrelevant' });
        continue;
      }
      const authorProfile = info.authorHref ? parseProfileLink(info.authorHref) : null;
      if (!authorProfile) {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'author_unavailable' });
        continue;
      }
      const isGroupPost = /\/groups\//.test(postUrl);
      const country = inferCountry({
        profileUrl: authorProfile.profileUrl,
        nameText: cleanInline(info.authorName) || '',
        bioText: '',
        postsText: [text],
        groupText: isGroupPost ? postUrl : '',
      });
      let classified = classifyCustomerByTerms({ headline: '', texts: [text], vehicles: parsed.vehicles, terms });
      if (!classified.customerType) {
        if (parsed.kind === 'sell') classified = { customerType: 'dealer', confidence: 0.7, segment: 'b2b', language: null };
        else if (parsed.kind === 'buy_intent') classified = { customerType: 'buyer', confidence: 0.72, segment: 'b2c', language: null };
        else if (parsed.kind === 'procure_intent') classified = { customerType: 'procurement', confidence: 0.7, segment: 'b2b', language: null };
      }
      if (!classified.customerType) {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'irrelevant' });
        continue;
      }
      if (parsed.kind === 'sell' && isChinaImportingBuyer({ text, countryCode: country.countryCode })) {
        classified = { customerType: 'importer', confidence: 0.78, segment: 'b2b', language: classified.language ?? null };
      }
      if (classified.customerType === 'dealer' && String(country.countryCode || '').toUpperCase() === 'CN') {
        classified = { customerType: 'exporter', confidence: classified.confidence, segment: 'b2b', language: classified.language ?? null };
      }
      if (classified.customerType === 'exporter' && !exporterAllowed(options, country)) {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'exporter_filtered' });
        continue;
      }
      const buyerSeeking = parsed.kind === 'procure_intent' || parsed.kind === 'buy_intent'
        || classified.customerType === 'procurement' || classified.customerType === 'buyer';
      const authorMatches = classified.customerType === 'exporter'
        || matchesCountryFilters(country, filters)
        || (buyerSeeking && !country.countryCode);
      if (!authorMatches) {
        out.skipped.push({ stage: 'post', target: postUrl, reason: 'country_unmatched' });
        continue;
      }
      const scored = scoreCustomer({
        customerType: classified.customerType,
        vehicles: parsed.vehicles,
        recentPosts: 1,
      });
      const uid = authorProfile.userId || authorProfile.profileUrl;
      out.customers.push({
        uid,
        name: cleanInline(info.authorName) || null,
        profileUrl: authorProfile.profileUrl,
        pageUrl: null,
        postUrl: sanitizeFacebookUrl(postUrl),
        customerType: classified.customerType,
        segment: classified.segment,
        countryCode: country.countryCode,
        countryName: country.countryName,
        region: country.region,
        city: country.city,
        countrySource: country.countrySource,
        countryConfidence: country.countryConfidence,
        language: classified.language,
        confidence: classified.confidence,
        score: scored.score,
        grade: scored.grade,
        source: 'post',
        isNew: false,
        notes: '',
        tags: [],
        contact: { email: null, phone: null, whatsapp: null },
        socialAccounts: [{ platform: 'facebook', uid, url: authorProfile.profileUrl, role: 'profile', isPrimary: true, source: 'auto' }],
        evidence: [{ type: 'post', text: text.slice(0, 2000), url: sanitizeFacebookUrl(postUrl) }],
        vehicles: parsed.vehicles,
        postCount: 1,
        recentPosts: 1,
        lastPostAt: date.toISOString(),
        judgmentMethod: 'rule',
      });
      out.scanned += 1;
      if (options.includeComments) {
        const comments = await collectCommenters(page, ctx, deadline, {
          postUrl,
          postText: text,
          postVehicles: parsed.vehicles,
          terms,
          maxCommentsPerPost: options.maxCommentsPerPost,
          commentPauseMs: options.commentPauseMs,
          ownerProfileUrls: [authorProfile.profileUrl],
          aiClassify: options.aiClassify,
        });
        out.customers.push(...comments.customers);
        out.skipped.push(...comments.skipped);
      }
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
      out.skipped.push({ stage: 'post', target: postUrl, reason: 'post_error' });
    }
  }
  return out;
}


export { extractFeedPosts, extractGroupInfo, extractPostPage };
