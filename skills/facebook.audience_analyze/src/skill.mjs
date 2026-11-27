// skill: facebook.audience_analyze@0.1.0
//
// 只读画像分析：读取已登录账号的关注/好友名单 → 逐个打开主页 →
// 抽取姓名、简介/类别、公共主页链接与近 xDays 天帖子 → 用词典加权判定
// dealer / importer / buyer_intent，输出确定性 JSON 报告。
//
// 登录态来自 runner 注入的持久 Chrome profile，不实现任何登录流程：
// 登录墙/检查点一律 need_human，不自动登录、不绕过验证码。
//
// 只读：不点赞、不评论、不关注、不加好友、不发消息、不点提交类按钮。

import { createHash } from 'node:crypto';

import { loadBlacklistCache, mergeBlacklistCache } from './local-cache.mjs';

import {
  InputError,
  actionHintsFor,
  buildAnalysisResult,
  buildListUrl,
  classifyPerson,
  cleanInline,
  computeDeadline,
  defaultListUrl,
  filterProfileLinks,
  isWithinWindow,
  looksLikeChinaExporter,
  normalizeParams,
  parseFacebookTime,
  parsePostPermalink,
  parseProfileLink,
} from './params.mjs';
import { inferCountry } from './country.mjs';

export const id = 'facebook.audience_analyze';
export const version = '0.2.8';

const NAV_TIMEOUT_MAX = 45000;
const WAIT_FIRST_ARTICLE_MS = 15000;
const SCROLL_WAIT_MS = 1200;
const MAX_SCROLL_ROUNDS = 60;
const IDLE_ROUNDS = 3;
const MAX_RAW_POSTS_PER_PERSON = 60;
const PROFILE_DELAY_MIN_MS = 3000;
const PROFILE_DELAY_MAX_MS = 6000;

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

/**
 * Scrub URLs from any message that can reach progress/logs or a SkillError.
 * Playwright errors embed the page URL, and the page is often someone's
 * profile, so the raw text must never be forwarded.
 */
function scrubMessage(value) {
  const text = typeof value === 'string' ? value : String(value?.message ?? value ?? '');
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, '[url]').slice(0, 400);
}

function personLabel(index, person) {
  return `profile #${index + 1} (${refHash(person?.profileUrl ?? person?.uid)})`;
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

async function navigate(page, url, ctx, deadline, label = 'page') {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    // Log/raise the non-PII label rather than the raw profile URL.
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
    // 关注/好友页现在返回绝对地址 https://www.facebook.com/profile.php?id=…；
    // 只认相对路径时列表会永远 0 人。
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

/** 主页头部：姓名、简介/类别文本行、锚点候选（Page 链接由 Node 侧判断）。 */
function extractProfileHeader() {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
  const uiLabels = /^(like|comment|share|reply|see more|view more|follow|following|message|more|add friend|friends|about|photos|videos|reels|check in|点赞|评论|分享|回复|查看更多|关注|发消息|更多|加好友|好友|关于|照片|视频)$/i;

  const visible = (el) => !!el && el.getClientRects().length > 0;
  const main = document.querySelector('div[role="main"]') || document.body;
  // 姓名：优先页面 h1；公共主页 / 新版个人主页偶尔没有可见 h1，
  // 退回 og:title 和 document.title（去掉「| Facebook」后缀与未读数前缀）。
  const h1Name = [...document.querySelectorAll('h1')]
    .filter((node) => visible(node) && !node.closest('[role="dialog"]'))
    .map((node) => clean(node.innerText))
    .find((value) => value && !uiLabels.test(value)) || null;
  const metaTitle = clean(
    document.querySelector('meta[property="og:title"]')?.getAttribute('content')
    || document.querySelector('meta[name="twitter:title"]')?.getAttribute('content')
    || '',
  );
  const docTitle = clean(document.title)
    .replace(/^\(\d+\+?\)\s*/, '')
    .replace(/\s*[|\-–]\s*Facebook\s*$/i, '')
    .trim();
  const metaName = [metaTitle, docTitle]
    .find((value) => value && value.length <= 120 && !uiLabels.test(value) && !/^facebook$/i.test(value)) || null;
  const name = h1Name || metaName;

  const lines = [];
  const seen = new Set();
  for (const node of main.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
    if (node.closest('nav, [role="navigation"], [role="banner"], [role="dialog"]')) continue;
    if (!visible(node)) continue;
    const value = clean(node.innerText);
    if (!value || value.length < 2 || value.length > 300 || uiLabels.test(value)) continue;
    if (/^(?:未读|unread)\b/i.test(value)) continue;
    if (value === name) continue;
    if (seen.has(value)) continue;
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

  const visible = (el) => !!el && el.getClientRects().length > 0;
  const topLevel = [];
  for (const article of document.querySelectorAll('div[role="article"], [role="article"]')) {
    const parent = article.parentElement;
    if (parent && parent.closest('[role="article"]')) continue;
    if (!visible(article) || article.closest('[role="dialog"]')) continue;
    if (/^\s*(?:未读|unread)\b/i.test(article.innerText || '')) continue;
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
      // Newer timelines put the age in an aria-label (「2天」「21分钟」) on an
      // anchor that is not necessarily a permalink. Accept any anchor label
      // that looks like a relative/absolute timestamp.
      const timeLike = /^(?:\d+\s*(?:秒|分钟|分|小时|天|日|周|星期|个月)(?:前)?|just now|yesterday|昨天|\d{4}年\d{1,2}月\d{1,2}日)/i;
      for (const anchor of article.querySelectorAll('a[href][aria-label]')) {
        const label = clean(anchor.getAttribute('aria-label'));
        if (label && timeLike.test(label)) {
          postedAt = label;
          break;
        }
      }
    }
    if (!postedAt) {
      const head = clean(article.innerText).slice(0, 240);
      const found = head.match(/\d+\s*(?:秒|分钟|分|小时|天|日|周|星期|个月)(?:前)?/);
      if (found) postedAt = found[0];
    }

    if (!text && hrefs.length === 0) continue;
    posts.push({ hrefs, text: text ?? null, postedAt });
  }

  return posts;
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

/** 登录墙/检查点检测；命中 need_human，绝不自动登录或绕过验证。 */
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
        `failed to read page: ${scrubMessage(error)}`,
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

async function collectList(page, ctx, deadline, {
  kind, accountRef, headless, maxPeople, selfProfileUrl, blacklist,
}) {
  const users = [];
  const seen = new Set();
  const blacklisted = [];
  const seenBlacklisted = new Set();

  const mergeCandidates = (candidates) => {
    const filtered = filterProfileLinks(candidates, undefined, {
      excludeProfileUrls: selfProfileUrl ? [selfProfileUrl] : [],
    });
    let added = 0;
    for (const user of filtered) {
      if (seen.has(user.profileUrl)) continue;
      // 黑名单入口不打开、不占用 maxPeople 名额；仍记入 skipped 便于运营核对。
      if (blacklist?.has(user.profileUrl)) {
        if (!seenBlacklisted.has(user.profileUrl)) {
          seenBlacklisted.add(user.profileUrl);
          blacklisted.push(user.profileUrl);
        }
        continue;
      }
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
    });
    if (outcome.deadlineReached) log(ctx, 'warn', `scroll stopped by deadline while reading ${label}`);
    return { state, deadlineReached: outcome.deadlineReached, stoppedBy: outcome.stoppedBy };
  };

  let result = await attempt(defaultListUrl(kind), `${kind} list`);
  log(ctx, 'info', `opened ${defaultListUrl(kind)}, ${users.length} profile link(s) so far`);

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

  return {
    users,
    blacklisted,
    state: result?.state ?? null,
    deadlineReached: result?.deadlineReached ?? false,
  };
}

/* ------------------------------------------------------------------ */
/* 单人主页分析                                                         */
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

function pickPageUrl(links, profileUrl) {
  for (const link of Array.isArray(links) ? links : []) {
    const parsed = parseProfileLink(link?.href);
    if (!parsed || parsed.profileUrl === profileUrl) continue;
    const context = `${link.text || ''} ${link.label || ''}`.toLowerCase();
    if (/page|主页|公共主页/.test(context)) return parsed.profileUrl;
  }
  return null;
}

async function analyzeProfile(page, ctx, deadline, person, options) {
  const { accountRef, headless, xDays, now, label } = options;
  const skipped = [];

  await navigate(page, person.profileUrl, ctx, deadline, label);
  const state = await assertSession(page, ctx, accountRef, headless, label);
  if (state.unavailable) {
    skipped.push({ stage: 'person', target: person.profileUrl, reason: 'profile_unavailable' });
    return { person: null, skipped };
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
      rawPosts.push({ url, text: text || null, postedAt });
      added += 1;
      if (rawPosts.length >= MAX_RAW_POSTS_PER_PERSON) break;
    }
    return added;
  };

  let outcome;
  try {
    outcome = await scrollCollect(page, ctx, deadline, {
      extract: extractProfilePosts,
      args: { limit: MAX_RAW_POSTS_PER_PERSON },
      merge: mergePosts,
      done: () => rawPosts.length >= MAX_RAW_POSTS_PER_PERSON,
    });
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
    skipped.push({ stage: 'person', target: person.profileUrl, reason: 'feed_read_failed' });
    return { person: null, skipped };
  }
  if (outcome.deadlineReached) {
    skipped.push({ stage: 'person', target: person.profileUrl, reason: 'deadline_reached' });
  }

  const posts = [];
  for (const raw of rawPosts) {
    const date = parseFacebookTime(raw.postedAt, now);
    if (!date) continue;
    if (!isWithinWindow(date, xDays, now)) continue;
    posts.push({ url: raw.url, text: raw.text ?? '', postedAt: date.toISOString() });
    if (posts.length >= 30) break;
  }

  const name = cleanInline(header?.name) || person.name || null;
  const headline = cleanInline(header?.headline) || '';
  const pageUrl = pickPageUrl(header?.links, person.profileUrl);
  // 需求 21 §4：关注/好友名单的国家标签；判不出时 unknown，不猜。
  // 放在分类之前，no_signal 候选人也能带上国家线索交给服务端 AI 复核。
  const country = inferCountry({
    profileUrl: person.profileUrl,
    pageUrl: pageUrl ?? '',
    nameText: person.name || '',
    bioText: headline,
    postsText: posts.map((post) => post.text).filter(Boolean),
  });
  const classification = classifyPerson({ headline, posts, xDays, now });
  // 中国作者在售/批发帖：对出口业务是出口商（供货方），单独成类。
  if (classification.leadType === 'dealer'
    && String(country.countryCode || '').toUpperCase() === 'CN') {
    classification.leadType = 'exporter';
  }
  if (!classification.leadType) {
    skipped.push({ stage: 'person', target: person.profileUrl, reason: 'no_signal' });
    // 窗口内至少 3 条有正文的帖子仍然读不到任何车商/买家信号，才建议拉黑；
    // 只有 0–2 条帖子时证据不足，保留到下一轮再看。
    const irrelevantCount = posts.filter((post) => (post.text ?? '').trim().length > 0).length;
    // 中国二手车出口车商主页是挖评论客户的重要入口，即使词典判不出也不能拉黑。
    const chinaExporter = looksLikeChinaExporter({
      countryCode: country.countryCode,
      texts: [name, headline, ...posts.map((post) => post.text)],
    });
    const blacklistEntry = irrelevantCount >= 3 && !chinaExporter
      ? { entryType: 'profile', entryUrl: person.profileUrl, entryName: name, count: irrelevantCount }
      : null;
    // 词典判不出来不等于不是车商：正文与简介交给服务端模型复核。
    const review = {
      uid: person.userId || person.profileUrl,
      name,
      profileUrl: person.profileUrl,
      source: person.source,
      headline: headline || null,
      countryCode: country.countryCode,
      countryName: country.countryName ?? '',
      region: country.region ?? '',
      city: country.city ?? '',
      countrySource: country.countrySource,
      countryConfidence: country.countryConfidence,
      posts: posts.slice(0, 3).map((post) => ({
        url: post.url,
        text: (post.text ?? '').slice(0, 800),
        postedAt: post.postedAt,
      })),
      lastPostAt: posts[0]?.postedAt ?? null,
    };
    return { person: null, skipped, blacklist: blacklistEntry, review };
  }

  const intentPostUrls = new Set(
    classification.signals.filter((signal) => signal.type === 'post' && signal.url).map((signal) => signal.url),
  );

  const out = {
    uid: person.userId || person.profileUrl,
    name,
    profileUrl: person.profileUrl,
    pageUrl,
    profileType: 'person',
    headline: headline || null,
    source: person.source,
    leadType: classification.leadType,
    confidence: classification.confidence,
    countryCode: country.countryCode,
    countryName: country.countryName ?? '',
    region: country.region ?? '',
    city: country.city ?? '',
    countrySource: country.countrySource,
    countryConfidence: country.countryConfidence,
    signals: classification.signals,
    posts: posts.map((post) => ({
      url: post.url,
      text: post.text,
      postedAt: post.postedAt,
      isIntent: Boolean(post.url && intentPostUrls.has(post.url)),
    })),
    lastPostAt: classification.lastPostAt,
    postCount: classification.postCount,
    actions: actionHintsFor(person.source),
  };
  return { person: out, skipped };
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

  const {
    accountRef,
    source,
    xDays,
    maxPeople,
    minConfidence,
    blacklistUrls,
    dryRun,
    headless,
    timeoutMs,
  } = options;
  const blacklist = new Set(blacklistUrls ?? []);

  const startedAt = Date.now();
  const now = new Date();
  const deadline = computeDeadline(startedAt, timeoutMs, ctx.timeoutMs);
  const skipped = [];

  let profileDir;
  try {
    profileDir = options.profileDir ?? sdk.ensureProfileDir(accountRef);
    // 本地黑名单缓存：服务端注入缺失时仍然跳过已确认无信号的入口。
    if (!options.resetLocalCache) {
      for (const url of loadBlacklistCache(profileDir, id).keys()) blacklist.add(url);
    }
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${scrubMessage(error)}`,
    );
  }

  let handle = null;
  try {
    progress(ctx, 3, 'launching browser');
    const launchPromise = sdk.launchChrome({ profileDir, headless }).then((late) => {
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

    const selfProfileUrl = await resolveSelfProfile(page, ctx, deadline, { accountRef, headless });
    if (!selfProfileUrl) log(ctx, 'warn', 'could not resolve the logged-in profile URL');

    /* -------------------- 1) 名单 -------------------- */

    const people = [];
    const seenProfiles = new Set();
    const kinds = source === 'both' ? ['following', 'friends'] : [source];
    let listState = null;
    let listFailure = null;

    for (const kind of kinds) {
      if (Date.now() >= deadline) {
        skipped.push({ stage: 'list', target: kind, reason: 'deadline_reached' });
        break;
      }
      progress(ctx, 8, `opening ${kind} list`);
      let collected;
      try {
        collected = await collectList(page, ctx, deadline, {
          kind,
          accountRef,
          headless,
          maxPeople: maxPeople - people.length,
          selfProfileUrl,
          blacklist,
        });
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') {
          // source=both: one list requiring a human must not be masked by a
          // successful sibling list. Record the failed list and continue so
          // the other list can still contribute skipped/invalid data.
          skipped.push({ stage: 'list', target: kind, reason: 'need_human' });
          listFailure = listFailure ?? { kind, reason: 'need_human', message: error.message };
          log(ctx, 'warn', `${kind} list requires human intervention`);
          continue;
        }
        throw error;
      }
      listState = collected.state ?? listState;
      for (const url of collected.blacklisted ?? []) {
        skipped.push({ stage: 'person', target: url, reason: 'blacklisted' });
      }
      if (collected.users.length === 0 && collected.state?.unavailable) {
        skipped.push({ stage: 'list', target: kind, reason: 'unavailable' });
        listFailure = listFailure ?? { kind, reason: 'unavailable' };
        log(ctx, 'warn', `${kind} list is unavailable (permission/visibility)`);
        continue;
      }
      for (const person of collected.users) {
        if (seenProfiles.has(person.profileUrl)) continue;
        seenProfiles.add(person.profileUrl);
        people.push(person);
        if (people.length >= maxPeople) break;
      }
      log(ctx, 'info', `${kind} list: ${collected.users.length} user(s)`);
      if (people.length >= maxPeople) break;
    }

    // Any unavailable list wins over a successful sibling list: the report
    // would silently understate coverage otherwise.
    if (listFailure) {
      throw new sdk.SkillError(
        'need_human',
        `the ${listFailure.kind} audience list of account ${accountRef} is not accessible `
          + `(${listFailure.reason}); check the login state and list privacy. `
          + (listFailure.message ? `${listFailure.message} ` : '')
          + `The other list(s) were still scanned: ${people.length} profile(s) read before aborting.`,
      );
    }

    // 名单里所有人都在黑名单内是正常的“本轮无需再分析”，不是空名单错误。
    if (people.length === 0 && !skipped.some((entry) => entry.reason === 'blacklisted')) {
      if (Date.now() >= deadline) {
        throw new sdk.SkillError('page_load_timeout', 'run timed out while reading the audience list');
      }
      throw new sdk.SkillError(
        'no_data_found',
        `no people could be read from the ${source} list of account ${accountRef}; `
          + (listState?.emptyList
            ? 'the account has no following/friends yet'
            : 'the page layout may have changed'),
      );
    }

    /* -------------------- 2) 逐人分析 -------------------- */

    const analyzed = [];
    const blacklistReport = [];
    const reviewReport = [];
    let scanned = 0;
    let deadlineReached = false;

    for (const person of people) {
      if (Date.now() >= deadline) {
        deadlineReached = true;
        skipped.push({ stage: 'person', target: person.profileUrl, reason: 'deadline_reached' });
        break;
      }

      const personIndex = scanned;
      scanned += 1;
      const label = personLabel(personIndex, person);
      progress(
        ctx,
        Math.min(95, 20 + Math.round((72 * (scanned - 1)) / people.length)),
        `analyzing ${label}`,
      );

      try {
        const result = await analyzeProfile(page, ctx, deadline, person, {
          accountRef, headless, xDays, now, label,
        });
        skipped.push(...result.skipped);
        if (result.person) analyzed.push(result.person);
        if (result.blacklist) blacklistReport.push(result.blacklist);
        if (result.review) reviewReport.push(result.review);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
        skipped.push({ stage: 'person', target: person.profileUrl, reason: 'analyze_failed' });
        log(ctx, 'warn', `could not analyze ${label}: ${scrubMessage(error)}`);
      }

      // 每人 3–6 秒随机间隔，降低触发风控的概率。
      if (scanned < people.length && Date.now() < deadline) {
        const delay = PROFILE_DELAY_MIN_MS
          + Math.floor(Math.random() * (PROFILE_DELAY_MAX_MS - PROFILE_DELAY_MIN_MS));
        await sleepAbortable(ctx, delay);
      }
    }

    if (analyzed.length === 0 && deadlineReached) {
      throw new sdk.SkillError(
        'page_load_timeout',
        `run timed out before any profile could be analyzed (${scanned} scanned)`,
      );
    }

    mergeBlacklistCache(profileDir, id, blacklistReport);
    const result = buildAnalysisResult({
      source,
      xDays,
      dryRun,
      accountRef,
      scanned,
      minConfidence,
      maxPeople,
      people: analyzed,
      review: reviewReport,
      skipped,
      blacklist: blacklistReport,
      tookMs: Date.now() - startedAt,
    });

    log(
      ctx,
      'info',
      `done: ${result.scanned} scanned, ${result.people.length} classified, `
        + `${result.skipped.length} skipped in ${result.tookMs}ms`,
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
