// facebook.post 的纯函数层：目标解析、参数归一、配额/去重状态、台账与结果整形。
//
// 这里不 import 浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import { createHash } from 'node:crypto';
import path from 'node:path';

export const SKILL_ID = 'facebook.post';
export const VERSION = '0.1.0';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const TEXT_MIN = 1;
export const TEXT_MAX = 63206;
export const IMAGE_MAX = 10;

/** 发帖每天最多 100 条。这是硬上限，调用方只能调低。 */
export const POST_DAILY_QUOTA = 100;
export const POST_DAILY_QUOTA_MIN = 1;

export const INTERVAL_MIN_DEFAULT = 30000;
export const INTERVAL_MAX_DEFAULT = 90000;
export const INTERVAL_ABS_MAX = 30 * 60 * 1000;
// Write pacing floor: two real submissions are never closer than 10s.
export const WRITE_INTERVAL_FLOOR_MS = 10000;

export const TIMEOUT_DEFAULT = 600000;
export const TIMEOUT_MIN = 30000;
export const TIMEOUT_MAX = 1800000;

export const MAX_TARGETS_DEFAULT = 20;
export const MAX_TARGETS_MAX = 50;

export const STATE_VERSION = 1;
export const STATE_RETAIN_DAYS = 14;
export const POSTED_RETAIN_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const FB_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
// A page id is either a numeric id or a slug. `.`/`..` and dot-only strings are
// rejected so `page:<id>` can never become a path-traversal segment.
const PAGE_ID_PATTERN = /^(?:\d{3,}|[A-Za-z0-9_-][A-Za-z0-9._-]{0,119})$/;

// 这些单段路径是 Facebook 功能页，不是自有公共主页。
const RESERVED_PAGE_SEGMENTS = new Set([
  'me', 'home', 'home.php', 'profile.php', 'people', 'groups', 'pages', 'page',
  'photo', 'photo.php', 'photos', 'reel', 'reels', 'watch', 'story', 'story.php',
  'permalink', 'permalink.php', 'video', 'videos', 'marketplace', 'hashtag',
  'events', 'share', 'login', 'checkpoint', 'recover', 'two_step_verification',
  'help', 'policies', 'privacy', 'settings', 'notifications', 'messages',
  'bookmarks', 'gaming', 'fundraisers', 'live', 'memories', 'saved', 'friends',
  'followers', 'following', 'albums', 'about', 'reviews', 'services', 'shop',
  'ads', 'business', 'developer', 'search', 'find-friends', 'notes', 'places',
  'weather', 'offers', 'jobs', 'public', 'watchparty', 'music', 'podcast',
  'professional_dashboard', 'meta', 'terms', 'cookie', 'legal', 'payments',
  'feed', 'email', 'pokes', 'lists', 'media', 'community', 'comet', 'stories',
]);

// 主页列表里的操作按钮（创建帖子、消息、推广…）也带 page_id 链接；名字是
// 这些标签的候选不是公共主页本身，不能当成发帖目标。
const PAGE_LINK_UI_LABELS = new Set([
  '创建帖子', '创建公共主页', '新建公共主页', '消息', '推广', '通知', '收件箱',
  '成效分析', '发现', '邀请', '查看', '查看更多', 'Meta Business Suite',
  '管理公共主页', '你的公共主页', 'Followed Pages', 'Create post', 'Messages',
  'Promote', 'Notifications', 'Inbox', 'Insights', 'Discover', 'Invite',
  'View', 'See all', 'Manage Page', 'Your Pages',
]);

/** 参数/URL 校验失败；execute 会把它转换成 ctx.sdk.SkillError。 */
export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

function invalid(message) {
  return new InputError('invalid_params', message);
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
}

function asBoundedInteger(value, fallback, min, max, name) {
  const parsed = asInteger(value, fallback, name);
  if (parsed < min || parsed > max) {
    throw invalid(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

function asAccountRef(value) {
  if (value === undefined || value === null) return DEFAULT_ACCOUNT_REF;
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid('accountRef must be a non-empty string');
  }
  const ref = value.trim();
  if (!/^(?=.*[A-Za-z0-9])[A-Za-z0-9._-]{1,64}$/.test(ref)) {
    throw invalid('accountRef must match [A-Za-z0-9._-]{1,64} and contain a letter or digit');
  }
  return ref;
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

function stringOrNull(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
}

/* ------------------------------------------------------------------ */
/* 目标解析                                                             */
/* ------------------------------------------------------------------ */

export function parseTarget(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalid('target must be a non-empty string');
  }
  const value = raw.trim().toLowerCase();
  if (value === 'personal' || value === 'profile' || value === 'me') {
    return { kind: 'personal', target: 'personal', pageId: null };
  }
  if (value === 'all_pages' || value === 'all-pages' || value === 'pages') {
    return { kind: 'all_pages', target: 'all_pages', pageId: null };
  }
  if (value === 'all' || value === 'everywhere') {
    return { kind: 'all', target: 'all', pageId: null };
  }
  // page:<slug> 或 page:<主页显示名>（新版 FB 只能用显示名切换身份，名字可能带空格）。
  const pageMatch = /^page:(.+)$/i.exec(raw.trim());
  if (pageMatch) {
    const id = pageMatch[1].trim().replace(/\s+/g, ' ');
    const slugLike = !id.includes(' ');
    const digitOrSlug = PAGE_ID_PATTERN.test(id) && !RESERVED_PAGE_SEGMENTS.has(id.toLowerCase());
    const displayName = id.length <= 120 && !/[\u0000-\u001f/?#]/.test(id)
      && !(slugLike && RESERVED_PAGE_SEGMENTS.has(id.toLowerCase()));
    if (id === '.' || id === '..' || /^\.+$/.test(id) || !(digitOrSlug || displayName)) {
      throw invalid(`target page id is not allowed: ${id}`);
    }
    return { kind: 'page', target: `page:${id}`, pageId: id };
  }
  throw invalid(
    `target must be personal, all_pages, all, or page:<id>: ${raw}`,
  );
}

/**
 * 归一 target / targets：
 *   - 缺省 personal
 *   - all 展开成 personal + all_pages
 *   - page:<id> 直接作为目标，不做枚举
 * 返回 { selectors, includePersonal, includeAllPages, directPages }。
 */
export function parseTargets(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const list = [];
  if (input.target !== undefined && input.target !== null) list.push(input.target);
  if (input.targets !== undefined && input.targets !== null) {
    if (!Array.isArray(input.targets)) throw invalid('targets must be an array');
    list.push(...input.targets);
  }
  if (list.length === 0) list.push('personal');

  let includePersonal = false;
  let includeAllPages = false;
  const directPages = [];
  const seen = new Set();

  for (const rawTarget of list) {
    if (typeof rawTarget !== 'string') throw invalid('target items must be strings');
    const parsed = parseTarget(rawTarget);
    if (parsed.kind === 'personal') {
      includePersonal = true;
      seen.add('personal');
      continue;
    }
    if (parsed.kind === 'all_pages') {
      includeAllPages = true;
      seen.add('all_pages');
      continue;
    }
    if (parsed.kind === 'all') {
      includePersonal = true;
      includeAllPages = true;
      seen.add('personal');
      seen.add('all_pages');
      continue;
    }
    if (!seen.has(parsed.target)) {
      seen.add(parsed.target);
      directPages.push({ target: parsed.target, pageId: parsed.pageId });
    }
  }

  return {
    selectors: [...seen],
    includePersonal,
    includeAllPages,
    directPages,
  };
}

/* ------------------------------------------------------------------ */
/* 参数归一                                                             */
/* ------------------------------------------------------------------ */

function validateText(value) {
  if (typeof value !== 'string') throw invalid('text is required');
  if (value.length < TEXT_MIN || value.length > TEXT_MAX) {
    throw invalid(`text must be ${TEXT_MIN}-${TEXT_MAX} characters`);
  }
  if (value.trim() === '') throw invalid('text must not be blank');
  return value;
}

/** 图片只接受 https 绝对地址；主机与 SSRF 校验在 execute 里做。 */
export function validateImageUrls(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid('images must be an array');
  if (value.length > IMAGE_MAX) throw invalid(`images must contain at most ${IMAGE_MAX} items`);
  const urls = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw invalid('images items must be non-empty strings');
    }
    let url;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new InputError('url_not_allowed', `images item is not a valid URL: ${raw}`);
    }
    if (url.protocol !== 'https:') {
      throw new InputError('url_not_allowed', `images item must use https: ${raw}`);
    }
    if (url.username || url.password) {
      throw new InputError('url_not_allowed', 'images item must not contain credentials');
    }
    urls.push(url.href);
  }
  return urls;
}

function validateVin(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid('vin must be a string');
  const trimmed = value.trim().toUpperCase();
  if (trimmed === '') throw invalid('vin must not be blank when provided');
  if (trimmed.length > 64) throw invalid('vin must be at most 64 characters');
  return trimmed;
}

function validateSourceUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw invalid('sourceUrl must be a string');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid('sourceUrl must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalid(`sourceUrl must be http(s): ${value}`);
  }
  if (url.username || url.password) {
    throw invalid('sourceUrl must not contain credentials');
  }
  return url.href;
}

function asInterval(value, fallback, name) {
  const parsed = asInteger(value, fallback, name);
  if (parsed < 0 || parsed > INTERVAL_ABS_MAX) {
    throw invalid(`${name} must be between 0 and ${INTERVAL_ABS_MAX}`);
  }
  return parsed;
}

/**
 * 参数归一：
 *   target/targets  默认 personal；all = personal + all_pages
 *   text            1..63206，非空
 *   images          最多 10 张 https 图片（兼容 imageUrls）
 *   dryRun          默认 true，只有显式 false 才提交
 *   state           上一次运行回传的状态（配额/去重），可选；只作为已用次数的下界
 *   statePath       已移除：状态只写入 runner 注入的 artifactDir 派生目录
 *   dailyQuota      默认 100，只能调低（1..100）
 *   interval        两次实际提交之间的随机间隔，默认 30–90s，实际写操作不小于 10s
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.statePath !== undefined && input.statePath !== null && input.statePath !== '') {
    throw invalid(
      'statePath is not accepted; quota/dedup state is persisted under the runner artifact dir',
    );
  }
  const targetPlan = parseTargets(input);
  const rawImages = input.images ?? input.imageUrls;

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  const rawMin = asInterval(input.intervalMinMs, INTERVAL_MIN_DEFAULT, 'intervalMinMs');
  const rawMax = asInterval(input.intervalMaxMs, INTERVAL_MAX_DEFAULT, 'intervalMaxMs');
  if (rawMax < rawMin) {
    throw invalid('intervalMaxMs must be greater than or equal to intervalMinMs');
  }
  // Floor applies to real writes only; engine never waits in dryRun.
  const intervalMinMs = Math.max(WRITE_INTERVAL_FLOOR_MS, rawMin);
  const intervalMaxMs = Math.max(intervalMinMs, rawMax);

  return {
    target: input.target === undefined ? null : String(input.target),
    targets: targetPlan.selectors,
    targetPlan,
    text: validateText(input.text),
    imageUrls: validateImageUrls(rawImages),
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    vin: validateVin(input.vin),
    sourceUrl: validateSourceUrl(input.sourceUrl),
    accountRef: asAccountRef(input.accountRef),
    headless: asBoolean(input.headless, false, 'headless'),
    timeoutMs,
    dailyQuota: Math.min(
      asBoundedInteger(input.dailyQuota, POST_DAILY_QUOTA, POST_DAILY_QUOTA_MIN, POST_DAILY_QUOTA, 'dailyQuota'),
      POST_DAILY_QUOTA,
    ),
    intervalMinMs,
    intervalMaxMs,
    maxTargets: asBoundedInteger(
      input.maxTargets, MAX_TARGETS_DEFAULT, 1, MAX_TARGETS_MAX, 'maxTargets',
    ),
    state: normalizeState(input.state),
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: asOptionalAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

/* ------------------------------------------------------------------ */
/* 状态 / 配额 / 去重                                                   */
/* ------------------------------------------------------------------ */

export function dayKey(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 10);
  return date.toISOString().slice(0, 10);
}

function dateValue(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function emptyState(now = new Date()) {
  return {
    version: STATE_VERSION,
    days: { [dayKey(now)]: { posts: 0, likes: 0 } },
    hours: {},
    lastPostAt: null,
    posted: {},
    liked: {},
    likedAuthors: {},
  };
}

function nonNegativeInt(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.round(number));
}

/**
 * 状态归一。只保留最近 STATE_RETAIN_DAYS 天的计数、POSTED_RETAIN_DAYS 天内的
 * 发帖去重记录；格式不对的条目丢弃，不因旧状态损坏而阻断本次运行。
 */
export function normalizeState(raw, now = new Date()) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const today = dayKey(now);
  const minDay = dayKey(new Date(dateValue(now).getTime() - STATE_RETAIN_DAYS * DAY_MS));

  const days = {};
  if (input.days && typeof input.days === 'object' && !Array.isArray(input.days)) {
    for (const [key, counts] of Object.entries(input.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key < minDay || key > today) continue;
      const item = counts && typeof counts === 'object' ? counts : {};
      days[key] = {
        posts: nonNegativeInt(item.posts),
        likes: nonNegativeInt(item.likes),
      };
    }
  }
  days[today] ??= { posts: 0, likes: 0 };

  // Hourly counters are retained so persisted state can enforce hourly caps.
  const hours = {};
  if (input.hours && typeof input.hours === 'object' && !Array.isArray(input.hours)) {
    const minHour = today;
    for (const [key, counts] of Object.entries(input.hours)) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key)) continue;
      if (key.slice(0, 10) < minHour) continue;
      const item = counts && typeof counts === 'object' ? counts : {};
      hours[key] = {
        posts: nonNegativeInt(item.posts),
        likes: nonNegativeInt(item.likes),
      };
    }
  }

  const posted = {};
  if (input.posted && typeof input.posted === 'object' && !Array.isArray(input.posted)) {
    const minTime = dateValue(now).getTime() - POSTED_RETAIN_DAYS * DAY_MS;
    for (const [key, targets] of Object.entries(input.posted)) {
      if (!targets || typeof targets !== 'object' || Array.isArray(targets)) continue;
      const kept = {};
      for (const [target, record] of Object.entries(targets)) {
        const at = dateValue(record?.at);
        if (!at || at.getTime() < minTime) continue;
        // Never echo a caller-supplied URL that is not a Facebook post URL.
        const rawUrl = stringOrNull(record?.url);
        kept[target] = {
          url: isFacebookPostUrl(rawUrl) ? cleanPostUrl(rawUrl) : null,
          at: at.toISOString(),
          unknown: Boolean(record?.unknown),
        };
      }
      if (Object.keys(kept).length > 0) posted[key] = kept;
    }
  }

  const liked = {};
  if (input.liked && typeof input.liked === 'object' && !Array.isArray(input.liked)) {
    const minTime = dateValue(now).getTime() - POSTED_RETAIN_DAYS * DAY_MS;
    for (const [url, atRaw] of Object.entries(input.liked)) {
      const at = dateValue(atRaw);
      if (at && at.getTime() >= minTime && isFacebookPostUrl(url)) {
        liked[cleanPostUrl(url)] = at.toISOString();
      }
    }
  }

  const likedAuthors = {};
  if (input.likedAuthors && typeof input.likedAuthors === 'object' && !Array.isArray(input.likedAuthors)) {
    const minTime = dateValue(now).getTime() - POSTED_RETAIN_DAYS * DAY_MS;
    for (const [url, atRaw] of Object.entries(input.likedAuthors)) {
      const at = dateValue(atRaw);
      const parsed = parseProfileLink(url);
      if (at && at.getTime() >= minTime && parsed) {
        likedAuthors[parsed.profileUrl] = at.toISOString();
      }
    }
  }

  return {
    version: STATE_VERSION,
    days,
    hours,
    // An explicit null must stay null; do not manufacture the 1970 epoch.
    lastPostAt: input.lastPostAt === null || input.lastPostAt === undefined
      ? null
      : (dateValue(input.lastPostAt)?.toISOString() ?? null),
    posted,
    liked,
    likedAuthors,
  };
}

/**
 * Merge caller-supplied state with the trusted persisted state. Caller state may
 * only add to observed usage/dedup; it can never lower a persisted counter.
 */
export function mergeStates(persisted, caller, now = new Date()) {
  const left = normalizeState(persisted, now);
  const right = normalizeState(caller, now);
  const days = {};
  for (const key of new Set([...Object.keys(left.days), ...Object.keys(right.days)])) {
    const a = left.days[key] ?? { posts: 0, likes: 0 };
    const b = right.days[key] ?? { posts: 0, likes: 0 };
    days[key] = {
      posts: Math.max(a.posts ?? 0, b.posts ?? 0),
      likes: Math.max(a.likes ?? 0, b.likes ?? 0),
    };
  }
  const hours = {};
  for (const key of new Set([...Object.keys(left.hours ?? {}), ...Object.keys(right.hours ?? {})])) {
    const a = left.hours?.[key] ?? { posts: 0, likes: 0 };
    const b = right.hours?.[key] ?? { posts: 0, likes: 0 };
    hours[key] = {
      posts: Math.max(a.posts ?? 0, b.posts ?? 0),
      likes: Math.max(a.likes ?? 0, b.likes ?? 0),
    };
  }
  return {
    version: STATE_VERSION,
    days,
    hours,
    lastPostAt: left.lastPostAt ?? right.lastPostAt ?? null,
    posted: { ...right.posted, ...left.posted },
    liked: { ...right.liked, ...left.liked },
    likedAuthors: { ...right.likedAuthors, ...left.likedAuthors },
  };
}

export function quotaFor(state, key, limit, now = new Date()) {
  const normalized = state && typeof state === 'object' ? state : emptyState(now);
  const used = nonNegativeInt(normalized.days?.[dayKey(now)]?.[key]);
  return {
    dailyLimit: nonNegativeInt(limit),
    usedToday: used,
    remaining: Math.max(0, nonNegativeInt(limit) - used),
  };
}

/** 当天计数 +1。点击提交后调用（包括结果未确认的 post_unknown），避免自动重试。 */
export function bumpDailyCounter(state, key, now = new Date()) {
  const target = state && typeof state === 'object' ? state : emptyState(now);
  const day = dayKey(now);
  target.days ??= {};
  target.days[day] ??= { posts: 0, likes: 0 };
  target.days[day][key] = nonNegativeInt(target.days[day][key]) + 1;
  return target.days[day][key];
}

/**
 * 幂等键：优先 VIN；否则用正文 + 图片 URL 的 SHA-256。
 * 只用于 state 去重（服务端仍有 (company, skill, accountRef, vin) 唯一索引兜底）。
 */
export function contentKey({ vin, text, imageUrls } = {}) {
  const normalizedVin = stringOrNull(vin)?.toUpperCase();
  if (normalizedVin) return `vin:${normalizedVin}`;
  const images = Array.isArray(imageUrls) ? imageUrls : [];
  const hash = createHash('sha256')
    .update(`${text ?? ''}\n${images.join('\n')}`)
    .digest('hex')
    .slice(0, 32);
  return `content:${hash}`;
}

export function isDuplicatePost(state, key, target, now = new Date()) {
  const record = state?.posted?.[key]?.[target];
  if (!record) return false;
  const at = dateValue(record.at);
  return Boolean(at) && at.getTime() >= dateValue(now).getTime() - POSTED_RETAIN_DAYS * DAY_MS;
}

/** 记录一次已提交（或结果未知）的发帖；同一内容在同一目标上不再重发。 */
export function recordPost(state, { key, target, url = null, at = new Date(), unknown = false }) {
  const targetState = state && typeof state === 'object' ? state : emptyState(at);
  targetState.posted ??= {};
  targetState.posted[key] ??= {};
  targetState.posted[key][target] = {
    url: stringOrNull(url),
    at: dateValue(at)?.toISOString() ?? new Date().toISOString(),
    unknown: Boolean(unknown),
  };
  return targetState;
}

export function markLastPost(state, at = new Date()) {
  const target = state && typeof state === 'object' ? state : emptyState(at);
  target.lastPostAt = dateValue(at)?.toISOString() ?? new Date().toISOString();
  return target;
}

/** 两次提交之间取一个随机间隔；random 可注入以便单测。 */
export function pickInterval(minMs, maxMs, random = Math.random) {
  const min = Math.max(0, Number(minMs) || 0);
  const max = Math.max(min, Number(maxMs) || 0);
  if (max === min) return min;
  const value = Math.min(1, Math.max(0, Number(random()) || 0));
  return Math.round(min + (max - min) * value);
}

/* ------------------------------------------------------------------ */
/* 页面提示 / URL                                                       */
/* ------------------------------------------------------------------ */

const RISK_PATTERNS = [
  /temporarily (?:restricted|blocked|suspended)/i,
  /you(?:'| a)re posting too (?:fast|frequently)/i,
  /we limit how often you can (?:post|comment|like)/i,
  /you (?:can(?:'|no)t|are unable to) (?:post|like) (?:right now|at this time)/i,
  /action blocked/i,
  /automated (?:behavior|activity)/i,
  /unusual activity/i,
  /security check/i,
  /confirm your identity/i,
  /captcha/i,
  /checkpoint/i,
  /this group is temporarily unavailable/i,
  /performing maintenance/i,
  /你(?:暂时|已被)?被?限制发帖/,
  /你发帖(?:太|过)频繁/,
  /限制了?你可以发帖的频率/,
  /操作已被阻止/,
  /异常活动/,
  /安全验证/,
  /验证码/,
];

/** 从页面可见文字里识别风控/检查点提示；命中返回那一行（截断 200 字符）。 */
export function matchRiskControl(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RISK_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

/** 错误/提示容器优先；有 feed/编辑器时忽略整页 UGC 文本。 */
export function selectNoticeText({ alertText = '', bodyText = '', hasFormFields = true } = {}) {
  const alerts = typeof alertText === 'string' ? alertText.trim() : '';
  if (alerts !== '') return alerts.slice(0, 4000);
  if (hasFormFields) return '';
  return typeof bodyText === 'string' ? bodyText.slice(0, 4000) : '';
}

export function pageUrlForId(pageId) {
  if (/^\d{3,}$/.test(pageId)) return `https://www.facebook.com/profile.php?id=${pageId}`;
  return `https://www.facebook.com/${pageId}`;
}

/** 主页卡片的锚点文案常带「的头像」「's profile picture」后缀。 */
function pageNameFromAnchor(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean === '') return null;
  const name = clean
    .replace(/\s*(?:的)?头像$/u, '')
    .replace(/\s*'s profile picture$/i, '')
    .replace(/\s*profile picture$/i, '')
    .trim();
  return name && name.length <= 120 ? name : null;
}

/**
 * 把页面上的主页锚点候选过滤成 {target,pageId,url,name}；纯函数。
 *
 * 2026-12 起 FB 主页列表把公共主页暴露成 `/profile.php?id=<pageId>`（不再给
 * `/<slug>`），所以这里必须接受这种链接，否则所有公共主页目标都会被过滤掉，
 * 发帖只剩个人主页。`excludePageIds` 用来剔除当前登录的个人主页 id。
 */
export function filterPageCandidates(rawCandidates, baseUrl = 'https://www.facebook.com/', options = {}) {
  const list = Array.isArray(rawCandidates) ? rawCandidates : [];
  const exclude = new Set(
    (Array.isArray(options?.excludePageIds) ? options.excludePageIds : [])
      .map((value) => String(value ?? '').trim())
      .filter(Boolean),
  );
  const out = [];
  const seen = new Set();

  for (const raw of list) {
    const href = typeof raw === 'string' ? raw : (raw?.href ?? raw?.url);
    if (typeof href !== 'string' || href.trim() === '') continue;
    let url;
    try {
      url = new URL(href.trim(), baseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    if (url.username || url.password) continue;
    if (!FB_HOSTS.has(url.hostname.toLowerCase())) continue;

    let pageId = null;
    // FB's new pages list links pages as /profile.php?id=<digits>; the personal
    // profile is excluded by id instead of by path.
    if (url.pathname === '/profile.php') {
      const id = url.searchParams.get('id') ?? '';
      if (!/^\d{3,}$/.test(id)) continue;
      if (exclude.has(id)) continue;
      pageId = id;
    }
    const segments = url.pathname.split('/').filter(Boolean);
    // 旧式 /pages/<name>/<id> 或 /pages/<id> 链接。
    if (!pageId && segments[0]?.toLowerCase() === 'pages' && segments.length >= 2) {
      const last = segments[segments.length - 1];
      if (/^\d{3,}$/.test(last)) {
        pageId = last;
      } else if (segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
        pageId = segments[2];
      }
    }
    if (!pageId) {
      if (segments.length !== 1) continue;
      let slug;
      try {
        slug = decodeURIComponent(segments[0]);
      } catch {
        continue;
      }
      if (!PAGE_ID_PATTERN.test(slug)) continue;
      if (slug === '.' || slug === '..') continue;
      if (RESERVED_PAGE_SEGMENTS.has(slug.toLowerCase())) continue;
      if (/\.(?:php|html?)$/i.test(slug)) continue;
      pageId = slug;
    }
    if (!pageId) continue;

    const target = `page:${pageId}`;
    if (seen.has(target)) continue;
    seen.add(target);

    const rawName = typeof raw === 'string' ? '' : (raw?.text ?? raw?.name ?? '');
    const name = pageNameFromAnchor(rawName);
    if (name && PAGE_LINK_UI_LABELS.has(name)) continue;
    out.push({
      target,
      pageId,
      url: pageUrlForId(pageId),
      name,
    });
    if (out.length >= MAX_TARGETS_MAX) break;
  }
  return out;
}

/** true 表示页面明确说「还没有公共主页」，区别于枚举失败。 */
export function saysNoPages(bodyText) {
  if (typeof bodyText !== 'string') return false;
  return /(?:don't|do not|haven't|have not) (?:have|created|manage|admin(?:ister)?) any pages|you manage 0 pages|0 pages you manage|no pages(?: yet| to show| found)?|you don't have any pages|你(?:还)?没有(?:任何)?(?:公共)?主页|尚未创建(?:任何)?主页|暂无(?:任何)?(?:公共)?主页|你管理(?:了)?\s*0\s*个?主页/i
    .test(bodyText);
}

/**
 * 2026-12 新版「Pages you manage」空列表页：页面只渲染标题和左侧 Create Page
 * 菜单，没有「还没有主页」文案，但也没有任何主页卡片。仅在没有加载提示时成立，
 * 调用方仍需等足够长的渲染窗口再判定，避免把慢加载误判为空。
 */
export function looksLikeEmptyPagesPage(bodyText) {
  if (typeof bodyText !== 'string') return false;
  const text = bodyText.replace(/\s+/g, ' ').trim();
  if (text === '') return false;
  if (/(?:loading|加载中|正在加载|please wait)/i.test(text)) return false;
  const hasManageHeading = /pages you manage|你管理的(?:公共)?主页|管理的公共主页/i.test(text);
  const hasManageChrome = /create page|create a page|创建公共主页|新建公共主页|新建主页/i.test(text);
  return hasManageHeading && hasManageChrome;
}

export function isFacebookPostUrl(raw) {
  try {
    const url = new URL(raw);
    if (!FB_HOSTS.has(url.hostname.toLowerCase())) return false;
    const pathname = url.pathname.replace(/\/+$/, '');
    return /^\/[^/]+\/posts\/[^/]+/.test(pathname)
      || /^\/posts\/[^/]+/.test(pathname)
      || /^\/permalink\/[^/]+/.test(pathname)
      || /^\/share\/p\/[^/]+/.test(pathname)
      || /^\/(?:permalink|story)\.php$/.test(pathname)
      || /^\/(?:photo|photo\.php)$/.test(pathname);
  } catch {
    return false;
  }
}

// Query parameters that identify the post/photo itself. Everything else
// (__cft__, __tn__, mibextid, rdid, ...) is tracking noise and breaks dedup.
const POST_ID_PARAMS = Object.freeze(['story_fbid', 'fbid', 'id', 'set', 'v']);

function canonicalSearch(url) {
  const params = [];
  for (const name of POST_ID_PARAMS) {
    const value = url.searchParams.get(name);
    if (value !== null && value !== '') params.push(`${name}=${encodeURIComponent(value)}`);
  }
  return params.length > 0 ? `?${params.join('&')}` : '';
}

export function cleanPostUrl(raw) {
  try {
    const url = new URL(raw);
    if (!FB_HOSTS.has(url.hostname.toLowerCase())) return null;
    const pathname = url.pathname.replace(/\/+$/, '');
    if (/^\/(?:permalink|story)\.php$/.test(pathname)
      || /^\/(?:photo|photo\.php)$/.test(pathname)) {
      return `${url.origin}${pathname}${canonicalSearch(url)}`;
    }
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 结果整形                                                             */
/* ------------------------------------------------------------------ */

export function buildReceipt({ target, status, url = null, errorCode = null } = {}) {
  return {
    target: stringOrNull(target) ?? 'unknown',
    status: stringOrNull(status) ?? 'unknown',
    url: stringOrNull(url),
    errorCode: stringOrNull(errorCode),
  };
}

// ops.social_action.status 只接受这五个值（见 0022_v012_social.sql）。
// 结果里的 targets[] 仍保留 posted/post_unknown 等细粒度状态，台账用服务端值。
const LEDGER_STATUS = Object.freeze({
  observed: 'observed',
  planned: 'planned',
  done: 'done',
  failed: 'failed',
  skipped: 'skipped',
  dry_run: 'planned',
  posted: 'done',
  liked: 'done',
  post_unknown: 'failed',
  blocked: 'failed',
});

export function normalizeLedgerStatus(status) {
  const value = stringOrNull(status)?.toLowerCase();
  return LEDGER_STATUS[value] ?? 'failed';
}

/** 服务端台账统一形状：只保留约定的 6 个字段。 */
export function buildAction({ action, scope, status, target, url = null, at = new Date() } = {}) {
  return {
    action: stringOrNull(action) ?? 'unknown',
    scope: stringOrNull(scope) ?? 'unknown',
    status: normalizeLedgerStatus(status),
    target: stringOrNull(target) ?? 'unknown',
    url: stringOrNull(url),
    at: dateValue(at)?.toISOString() ?? new Date().toISOString(),
  };
}

function normalizeEnumeration(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const personalRaw = input.personal && typeof input.personal === 'object' ? input.personal : {};
  const pagesRaw = input.pages && typeof input.pages === 'object' ? input.pages : {};
  const items = Array.isArray(pagesRaw.items) ? pagesRaw.items : [];
  return {
    personal: {
      status: stringOrNull(personalRaw.status) ?? 'not_requested',
      target: 'personal',
      url: stringOrNull(personalRaw.url),
      name: stringOrNull(personalRaw.name),
      errorCode: stringOrNull(personalRaw.errorCode),
    },
    pages: {
      status: stringOrNull(pagesRaw.status) ?? 'not_requested',
      count: items.length,
      errorCode: stringOrNull(pagesRaw.errorCode),
    },
  };
}

/**
 * 输出固定形状：
 *   status    dry_run / ok / empty / partial
 *   targets[] 逐目标回执 {target,status,url,errorCode}
 *   posts[]   成功发布的帖子证据
 *   actions[] 台账 {action,scope,status,target,url,at}
 *   state     更新后的配额/去重状态，调用方负责持久化
 */
export function buildPostResult({
  status = 'ok',
  dryRun = false,
  accountRef = DEFAULT_ACCOUNT_REF,
  enumeration = null,
  targets = [],
  posts = [],
  actions = [],
  quota = null,
  state = null,
  tookMs = 0,
  errorCode = null,
  needHuman = false,
  emptyReason = null,
  quotaScope = 'per_run',
  warnings = [],
  sourceUrl = null,
} = {}) {
  const result = {
    site: SITE,
    status,
    dryRun: Boolean(dryRun),
    sourceUrl: stringOrNull(sourceUrl),
    quotaScope: quotaScope === 'server' ? 'server' : 'per_run',
    warnings: (Array.isArray(warnings) ? warnings : []).map((item) => stringOrNull(item)).filter(Boolean),
    accountRef,
    enumeration: normalizeEnumeration(enumeration),
    targets: (Array.isArray(targets) ? targets : []).map(buildReceipt),
    posts: (Array.isArray(posts) ? posts : []).map((post) => ({
      target: stringOrNull(post?.target),
      url: stringOrNull(post?.url),
      postedAt: dateValue(post?.postedAt)?.toISOString() ?? null,
      textPreview: stringOrNull(post?.textPreview),
    })),
    actions: (Array.isArray(actions) ? actions : []).map((action) => buildAction(action)),
    quota: quota && typeof quota === 'object'
      ? {
        dailyLimit: nonNegativeInt(quota.dailyLimit),
        usedToday: nonNegativeInt(quota.usedToday),
        remaining: nonNegativeInt(quota.remaining),
      }
      : { dailyLimit: POST_DAILY_QUOTA, usedToday: 0, remaining: POST_DAILY_QUOTA },
    state: state && typeof state === 'object' ? state : emptyState(),
    needHuman: Boolean(needHuman),
    emptyReason: stringOrNull(emptyReason),
    errorCode: stringOrNull(errorCode),
    stateSaveError: null,
    tookMs: nonNegativeInt(tookMs),
  };
  return result;
}
