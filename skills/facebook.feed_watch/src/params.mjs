// facebook.feed_watch 的纯函数层：来源/关键词/时间窗、帖子证据、点赞计划、
// 配额/去重状态、台账与结果整形。
//
// 不 import 浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。

import path from 'node:path';

export const SKILL_ID = 'facebook.feed_watch';
export const VERSION = '0.1.0';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const X_DAYS_DEFAULT = 7;
export const X_DAYS_MIN = 1;
export const X_DAYS_MAX = 30;

export const MAX_POSTS_DEFAULT = 50;
export const MAX_POSTS_MIN = 1;
export const MAX_POSTS_MAX = 200;

export const MAX_SOURCES_DEFAULT = 10;
export const MAX_SOURCES_MIN = 1;
export const MAX_SOURCES_MAX = 50;

export const KEYWORDS_MAX = 50;
export const KEYWORD_MAX_LENGTH = 64;

/** 点赞每天最多 80 次（方案 §4）。硬上限，只能调低。 */
export const LIKE_DAILY_QUOTA = 80;
export const LIKE_DAILY_QUOTA_MIN = 1;
export const MAX_LIKES_PER_RUN_DEFAULT = 20;
export const MAX_LIKES_PER_RUN_MAX = 20;
export const AUTHOR_COOLDOWN_DAYS = 7;

export const INTERVAL_MIN_DEFAULT = 10000;
export const INTERVAL_MAX_DEFAULT = 20000;
export const INTERVAL_ABS_MAX = 5 * 60 * 1000;
// Write pacing floor: two real likes are never closer than 10s.
export const WRITE_INTERVAL_FLOOR_MS = 10000;

/** Likes per hour. A daily burst is also rate-limited. */
export const LIKE_HOURLY_QUOTA = 20;
export const LIKE_HOURLY_MIN = 1;

export const TIMEOUT_DEFAULT = 600000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 1800000;

export const STATE_VERSION = 1;
export const STATE_RETAIN_DAYS = 14;
export const POSTED_RETAIN_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const FB_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
const SLUG_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
// Never navigate to link-shortener/share-dialog/plugin/auth paths: they are
// classic open-redirect and SSRF pivots.
const FORBIDDEN_SOURCE_PATH = /^\/(?:l\.php|sharer|dialog|plugins|login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i;
// Query params that identify a post/photo; everything else is tracking noise.
const POST_ID_PARAMS = Object.freeze(['story_fbid', 'fbid', 'id', 'set', 'v']);
const RESERVED_PROFILE_SEGMENTS = new Set([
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

export function cleanInline(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/​/g, '').replace(/\s+/g, ' ').trim();
}

function stringOrNull(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/* ------------------------------------------------------------------ */
/* 来源                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 解析关注源：
 *   - "following"：当前账号的关注列表（执行层再展开成多个主页）
 *   - 任意 facebook.com 的 https 主页/公共主页/群组地址
 * 返回 { kind:'following'|'url', source, url }；source 是台账/展示用的原值。
 */
export function parseSource(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalid('sources items must be non-empty strings');
  }
  const value = raw.trim();
  if (value.toLowerCase() === 'following') {
    return { kind: 'following', source: 'following', url: null };
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new InputError('url_not_allowed', `source is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new InputError('url_not_allowed', 'sources must use https');
  }
  if (url.username || url.password) {
    throw new InputError('url_not_allowed', 'sources must not contain credentials');
  }
  if (!FB_HOSTS.has(url.hostname.toLowerCase())) {
    throw new InputError('url_not_allowed', `source host not allowed: ${url.hostname}`);
  }
  if (url.port && url.port !== '443') {
    throw new InputError('url_not_allowed', `source port not allowed: ${url.port}`);
  }
  if (FORBIDDEN_SOURCE_PATH.test(url.pathname)) {
    throw new InputError(
      'url_not_allowed',
      `source path is not allowed (link shortener/share dialog/login): ${url.pathname}`,
    );
  }

  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  return {
    kind: 'url',
    source: `${url.origin}${pathname}${url.search}`,
    url: `${url.origin}${pathname}${url.search}`,
  };
}

export function normalizeSources(value) {
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0 || list.every((item) => item === undefined || item === null)) {
    throw invalid('sources is required');
  }
  if (list.length > MAX_SOURCES_MAX) {
    throw invalid(`sources must contain at most ${MAX_SOURCES_MAX} items`);
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (item === undefined || item === null || item === '') continue;
    const parsed = parseSource(item);
    if (seen.has(parsed.source)) continue;
    seen.add(parsed.source);
    out.push(parsed);
  }
  if (out.length === 0) throw invalid('sources is required');
  return out;
}

/* ------------------------------------------------------------------ */
/* 关键词                                                               */
/* ------------------------------------------------------------------ */

export function normalizeKeywords(value) {
  let list;
  if (typeof value === 'string') {
    list = value.split(',');
  } else if (Array.isArray(value)) {
    list = value;
  } else {
    throw invalid('keywords is required');
  }
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') throw invalid('keywords items must be strings');
    const keyword = raw.trim();
    if (keyword === '') continue;
    if (keyword.length > KEYWORD_MAX_LENGTH) {
      throw invalid(`keyword must be at most ${KEYWORD_MAX_LENGTH} characters: ${keyword}`);
    }
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(keyword);
    if (out.length > KEYWORDS_MAX) {
      throw invalid(`keywords must contain at most ${KEYWORDS_MAX} items`);
    }
  }
  if (out.length === 0) throw invalid('keywords must contain at least one non-empty keyword');
  return out;
}

const TERM_PATTERNS = new Map();

function latinTermPattern(term) {
  let pattern = TERM_PATTERNS.get(term);
  if (!pattern) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`(^|[^a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    TERM_PATTERNS.set(term, pattern);
  }
  return pattern;
}

/** 大小写不敏感的整词匹配；中文按子串匹配。返回首次出现的下标或 -1。 */
export function findTerm(haystack, term) {
  if (typeof haystack !== 'string' || typeof term !== 'string' || term === '') return -1;
  if (/[㐀-鿿]/.test(term)) return haystack.indexOf(term);
  const match = latinTermPattern(term).exec(haystack);
  if (!match) return -1;
  return match.index + match[1].length;
}

export function matchKeywords(text, keywords) {
  const haystack = cleanInline(text);
  if (haystack === '') return [];
  const matched = [];
  for (const keyword of Array.isArray(keywords) ? keywords : []) {
    if (findTerm(haystack, keyword) !== -1 && !matched.includes(keyword)) matched.push(keyword);
  }
  return matched;
}

/** 命中关键词的原句证据：截取关键词前后各 60 字符。 */
export function keywordEvidence(text, keywords, limit = 3) {
  const haystack = cleanInline(text);
  if (haystack === '') return [];
  const out = [];
  for (const keyword of Array.isArray(keywords) ? keywords : []) {
    const index = findTerm(haystack, keyword);
    if (index === -1) continue;
    const start = Math.max(0, index - 60);
    const end = Math.min(haystack.length, index + keyword.length + 60);
    out.push({
      keyword,
      excerpt: `${start > 0 ? '…' : ''}${haystack.slice(start, end)}${end < haystack.length ? '…' : ''}`,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 参数归一：
 *   sources          required，1–50，'following' 或 facebook.com https 地址
 *   keywords         required，字符串数组或逗号分隔字符串
 *   xDays=7         1–30
 *   maxPosts=50     1–200
 *   like=false      只有 like=true 且 dryRun=false 才真正点赞
 *   dailyQuota=80   只能调低（1–80）
 *   dryRun=true     默认只读/预览
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.statePath !== undefined && input.statePath !== null && input.statePath !== '') {
    throw invalid(
      'statePath is not accepted; quota/dedup state is persisted under the runner artifact dir',
    );
  }
  const actionsInput = input.actions && typeof input.actions === 'object' && !Array.isArray(input.actions)
    ? input.actions
    : {};
  const like = actionsInput.like !== undefined
    ? asBoolean(actionsInput.like, false, 'actions.like')
    : asBoolean(input.like, false, 'like');
  // 本版本只做点赞；follow 属于 facebook.grow，传 true 时明确拒绝而不是静默忽略。
  if (actionsInput.follow === true) {
    throw invalid('actions.follow is not supported by facebook.feed_watch@0.1.0; use facebook.grow');
  }

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  const rawMin = asInteger(input.intervalMinMs, INTERVAL_MIN_DEFAULT, 'intervalMinMs');
  const rawMax = asInteger(input.intervalMaxMs, INTERVAL_MAX_DEFAULT, 'intervalMaxMs');
  if (rawMin < 0 || rawMax < rawMin || rawMax > INTERVAL_ABS_MAX) {
    throw invalid(`interval must satisfy 0 <= intervalMinMs <= intervalMaxMs <= ${INTERVAL_ABS_MAX}`);
  }
  const intervalMinMs = Math.max(WRITE_INTERVAL_FLOOR_MS, rawMin);
  const intervalMaxMs = Math.max(intervalMinMs, rawMax);

  const maxPosts = asBoundedInteger(
    input.maxPosts, MAX_POSTS_DEFAULT, MAX_POSTS_MIN, MAX_POSTS_MAX, 'maxPosts',
  );
  const maxSources = asBoundedInteger(
    input.maxSources, MAX_SOURCES_DEFAULT, MAX_SOURCES_MIN, MAX_SOURCES_MAX, 'maxSources',
  );

  return {
    sources: normalizeSources(input.sources),
    keywords: normalizeKeywords(input.keywords),
    xDays: asBoundedInteger(input.xDays, X_DAYS_DEFAULT, X_DAYS_MIN, X_DAYS_MAX, 'xDays'),
    maxPosts,
    maxSources,
    // Raw scan budget is larger than the matched-output budget so later
    // sources are not starved by maxPosts.
    scanLimit: Math.min(1000, Math.max(maxPosts * 4, maxSources * 20, 200)),
    like,
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    dailyQuota: Math.min(
      asBoundedInteger(input.dailyQuota, LIKE_DAILY_QUOTA, LIKE_DAILY_QUOTA_MIN, LIKE_DAILY_QUOTA, 'dailyQuota'),
      LIKE_DAILY_QUOTA,
    ),
    hourlyQuota: Math.min(
      asBoundedInteger(input.hourlyQuota, LIKE_HOURLY_QUOTA, LIKE_HOURLY_MIN, LIKE_HOURLY_QUOTA, 'hourlyQuota'),
      LIKE_HOURLY_QUOTA,
    ),
    maxLikesPerRun: asBoundedInteger(
      input.maxLikesPerRun,
      MAX_LIKES_PER_RUN_DEFAULT,
      LIKE_DAILY_QUOTA_MIN,
      MAX_LIKES_PER_RUN_MAX,
      'maxLikesPerRun',
    ),
    intervalMinMs,
    intervalMaxMs,
    accountRef: asAccountRef(input.accountRef),
    headless: asBoolean(input.headless, false, 'headless'),
    timeoutMs,
    state: normalizeState(input.state),
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: asOptionalAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

/* ------------------------------------------------------------------ */
/* 时间窗                                                               */
/* ------------------------------------------------------------------ */

const UNIT_MS = Object.freeze({
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, 秒: 1000,
  m: 60 * 1000, min: 60 * 1000, mins: 60 * 1000, minute: 60 * 1000, minutes: 60 * 1000,
  分钟: 60 * 1000, 分: 60 * 1000,
  h: 3600 * 1000, hr: 3600 * 1000, hrs: 3600 * 1000, hour: 3600 * 1000, hours: 3600 * 1000,
  小时: 3600 * 1000,
  d: DAY_MS, day: DAY_MS, days: DAY_MS, 天: DAY_MS, 日: DAY_MS,
  w: 7 * DAY_MS, week: 7 * DAY_MS, weeks: 7 * DAY_MS, 周: 7 * DAY_MS, 星期: 7 * DAY_MS,
});

const WEEKDAYS = Object.freeze({
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
});

const MONTHS = Object.freeze({
  january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2, april: 3, apr: 3,
  may: 4, june: 5, jun: 5, july: 6, jul: 6, august: 7, aug: 7,
  september: 8, sep: 8, sept: 8, october: 9, oct: 9, november: 10, nov: 10,
  december: 11, dec: 11,
});

/**
 * 解析 Facebook 时间文本（ISO、相对时间、中文相对时间、Yesterday/Monday）。
 * 解析不了返回 null，调用方不得把未知时间当作「最近」。
 */
export function parseFacebookTime(raw, now = new Date()) {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw !== 'string') return null;
  const text = cleanInline(raw);
  if (text === '') return null;
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) return null;

  if (/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(text) || /^\d{1,2}\/\d{1,2}\/\d{4}/.test(text)) {
    const absolute = new Date(text);
    if (!Number.isNaN(absolute.getTime())) return absolute;
  }

  const lower = text.toLowerCase();
  if (/^(?:just now|now|刚刚|刚刚发布|片刻前)$/.test(lower)) return new Date(base.getTime());
  if (/^(?:yesterday|昨天)(?:\s|$)/.test(lower)) return new Date(base.getTime() - DAY_MS);

  const cjk = lower.match(/(\d+)\s*(秒|分钟|分|小时|天|日|周|星期)\s*前/);
  if (cjk) {
    const ms = UNIT_MS[cjk[2]];
    if (ms) return new Date(base.getTime() - Number(cjk[1]) * ms);
  }

  const english = lower.match(
    /^(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)\s*(?:ago)?$/,
  );
  if (english) {
    const ms = UNIT_MS[english[2]];
    if (ms) return new Date(base.getTime() - Number(english[1]) * ms);
  }

  const embedded = lower.match(/(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)\s+ago/);
  if (embedded) {
    const ms = UNIT_MS[embedded[2]];
    if (ms) return new Date(base.getTime() - Number(embedded[1]) * ms);
  }

  const monthPattern = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
  const dayFirst = lower.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthPattern})\\b(?:,?\\s*(\\d{4}))?`));
  const monthFirst = dayFirst ? null : lower.match(new RegExp(`^(${monthPattern})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?`));
  if (dayFirst || monthFirst) {
    const monthKey = dayFirst ? dayFirst[2] : monthFirst[1];
    const day = Number(dayFirst ? dayFirst[1] : monthFirst[2]);
    const yearText = dayFirst ? dayFirst[3] : monthFirst[3];
    const month = MONTHS[monthKey];
    if (Number.isInteger(month) && day >= 1 && day <= 31) {
      let date = new Date(Date.UTC(yearText ? Number(yearText) : base.getUTCFullYear(), month, day, 12));
      if (!Number.isNaN(date.getTime())) {
        if (!yearText && date.getTime() > base.getTime() + DAY_MS) {
          date = new Date(Date.UTC(date.getUTCFullYear() - 1, month, day, 12));
        }
        return date;
      }
    }
  }

  const cjkDate = lower.match(/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/);
  if (cjkDate) {
    const month = Number(cjkDate[2]) - 1;
    const day = Number(cjkDate[3]);
    let date = new Date(Date.UTC(cjkDate[1] ? Number(cjkDate[1]) : base.getUTCFullYear(), month, day, 12));
    if (!Number.isNaN(date.getTime())) {
      if (!cjkDate[1] && date.getTime() > base.getTime() + DAY_MS) {
        date = new Date(Date.UTC(date.getUTCFullYear() - 1, month, day, 12));
      }
      return date;
    }
  }

  const weekday = lower.match(/^(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (weekday) {
    let diff = (base.getDay() - WEEKDAYS[weekday[1]] + 7) % 7;
    if (diff === 0) diff = 7;
    return new Date(base.getTime() - diff * DAY_MS);
  }

  return null;
}

export function isWithinWindow(rawPostedAt, xDays = X_DAYS_DEFAULT, now = new Date()) {
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) return false;
  const days = Number(xDays);
  if (!Number.isFinite(days) || days <= 0) return false;
  const date = rawPostedAt instanceof Date ? rawPostedAt : parseFacebookTime(rawPostedAt, base);
  if (!date || Number.isNaN(date.getTime())) return false;
  const lower = base.getTime() - days * DAY_MS;
  return date.getTime() >= lower && date.getTime() <= base.getTime() + 60 * 60 * 1000;
}

/* ------------------------------------------------------------------ */
/* Facebook URL                                                         */
/* ------------------------------------------------------------------ */

function canonicalSearch(url) {
  const params = [];
  for (const name of POST_ID_PARAMS) {
    const value = url.searchParams.get(name);
    if (value !== null && value !== '') params.push(`${name}=${encodeURIComponent(value)}`);
  }
  return params.length > 0 ? `?${params.join('&')}` : '';
}

export function parsePostPermalink(raw, baseUrl = 'https://www.facebook.com/') {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let url;
  try {
    url = new URL(raw.trim(), baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!FB_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.username || url.password) return null;
  if (FORBIDDEN_SOURCE_PATH.test(url.pathname)) return null;

  const search = canonicalSearch(url);
  if (url.pathname === '/story.php' || url.pathname === '/permalink.php') {
    return search ? `https://www.facebook.com${url.pathname}${search}` : null;
  }

  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (/^\/[^/]+\/posts\/[^/]+/.test(pathname)
    || /^\/posts\/[^/]+/.test(pathname)
    || /^\/permalink\/[^/]+/.test(pathname)
    || /^\/share\/p\/[^/]+/.test(pathname)
    || /^\/[^/]+\/photos\/[^/]+(?:\/[^/]+)?/.test(pathname)
    || /^\/(?:photo|photo\.php)$/.test(pathname)) {
    return pathname === '/photo' || pathname === '/photo.php'
      ? `https://www.facebook.com${pathname}${search}`
      : `https://www.facebook.com${pathname}`;
  }
  return null;
}

export function parseProfileLink(raw, baseUrl = 'https://www.facebook.com/') {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let url;
  try {
    url = new URL(raw.trim(), baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!FB_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.username || url.password) return null;

  if (url.pathname === '/profile.php') {
    const id = url.searchParams.get('id');
    if (id && /^\d{3,}$/.test(id)) {
      return `https://www.facebook.com/profile.php?id=${id}`;
    }
    return null;
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  if (segments[0] === 'people') {
    if (segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
      return `https://www.facebook.com/profile.php?id=${segments[2]}`;
    }
    return null;
  }
  if (segments.length !== 1) return null;
  const slug = decodeSegment(segments[0]);
  if (!SLUG_PATTERN.test(slug)) return null;
  if (RESERVED_PROFILE_SEGMENTS.has(slug.toLowerCase())) return null;
  if (/\.(?:php|html?)$/i.test(slug)) return null;
  return `https://www.facebook.com/${slug}`;
}

export function normalizeFeedPost(raw, sourceUrl = null) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    url: parsePostPermalink(input.url),
    author: stringOrNull(cleanInline(input.author)),
    authorUrl: parseProfileLink(input.authorUrl),
    text: stringOrNull(cleanInline(input.text?.length > 20000 ? input.text.slice(0, 20000) : input.text)),
    postedAt: stringOrNull(input.postedAt),
    sourceUrl: stringOrNull(sourceUrl ?? input.sourceUrl),
  };
}

/**
 * 时间窗 + 关键词筛选。返回 { posts, scanned, skipped }。
 * 时间不可解析的帖子记 posted_at_unknown，不会被当成「最近」；
 * 0 条结果时调用方还会结合 sources 状态区分「空」与「失败」。
 */
export function selectFeedPosts({ posts = [], keywords = [], xDays = X_DAYS_DEFAULT, now = new Date(), maxPosts = MAX_POSTS_DEFAULT } = {}) {
  const list = Array.isArray(posts) ? posts : [];
  const matched = [];
  const skipped = [];
  const seen = new Set();
  let scanned = 0;

  for (const raw of list) {
    const sourceUrl = raw?.sourceUrl ?? null;
    const post = normalizeFeedPost(raw, sourceUrl);
    if (!post.text && !post.url) {
      skipped.push({ stage: 'post', target: post.url ?? sourceUrl, reason: 'no_text' });
      continue;
    }
    scanned += 1;
    const key = post.url ?? `${post.author ?? ''}|${post.text ?? ''}|${post.postedAt ?? ''}`;
    if (seen.has(key)) {
      skipped.push({ stage: 'post', target: post.url, reason: 'duplicate' });
      continue;
    }
    seen.add(key);

    if (!post.postedAt) {
      skipped.push({ stage: 'post', target: post.url ?? sourceUrl, reason: 'posted_at_unknown' });
      continue;
    }
    const date = parseFacebookTime(post.postedAt, now);
    if (!date) {
      skipped.push({ stage: 'post', target: post.url ?? sourceUrl, reason: 'posted_at_unknown' });
      continue;
    }
    if (!isWithinWindow(date, xDays, now)) {
      skipped.push({ stage: 'post', target: post.url ?? sourceUrl, reason: 'outside_window' });
      continue;
    }

    const matchedKeywords = matchKeywords(post.text ?? '', keywords);
    if (matchedKeywords.length === 0) {
      skipped.push({ stage: 'post', target: post.url ?? sourceUrl, reason: 'no_keyword' });
      continue;
    }

    if (matched.length >= maxPosts) {
      skipped.push({ stage: 'post', target: post.url ?? sourceUrl, reason: 'max_posts_reached' });
      continue;
    }

    matched.push({
      ...post,
      matchedKeywords,
      evidence: keywordEvidence(post.text ?? '', matchedKeywords),
    });
  }

  return { posts: matched, scanned, skipped };
}

/* ------------------------------------------------------------------ */
/* 状态 / 配额 / 点赞计划                                               */
/* ------------------------------------------------------------------ */

export function dayKey(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 10);
  return date.toISOString().slice(0, 10);
}

export function hourKey(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 13);
  return date.toISOString().slice(0, 13);
}

function dateValue(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function nonNegativeInt(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.round(number));
}

export function emptyState(now = new Date()) {
  return {
    version: STATE_VERSION,
    days: { [dayKey(now)]: { likes: 0, reads: 0 } },
    hours: {},
    liked: {},
    likedAuthors: {},
  };
}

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
        likes: nonNegativeInt(item.likes),
        reads: nonNegativeInt(item.reads),
      };
    }
  }
  days[today] ??= { likes: 0, reads: 0 };

  const hours = {};
  if (input.hours && typeof input.hours === 'object' && !Array.isArray(input.hours)) {
    for (const [key, counts] of Object.entries(input.hours)) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key)) continue;
      if (key.slice(0, 10) < today) continue;
      const item = counts && typeof counts === 'object' ? counts : {};
      hours[key] = {
        likes: nonNegativeInt(item.likes),
        reads: nonNegativeInt(item.reads),
      };
    }
  }

  const minTime = dateValue(now).getTime() - POSTED_RETAIN_DAYS * DAY_MS;
  const liked = {};
  if (input.liked && typeof input.liked === 'object' && !Array.isArray(input.liked)) {
    for (const [rawUrl, atRaw] of Object.entries(input.liked)) {
      const at = dateValue(atRaw);
      const url = parsePostPermalink(rawUrl);
      if (at && at.getTime() >= minTime && url) liked[url] = at.toISOString();
    }
  }

  const likedAuthors = {};
  if (input.likedAuthors && typeof input.likedAuthors === 'object' && !Array.isArray(input.likedAuthors)) {
    for (const [rawUrl, atRaw] of Object.entries(input.likedAuthors)) {
      const at = dateValue(atRaw);
      const url = parseProfileLink(rawUrl);
      if (at && at.getTime() >= minTime && url) likedAuthors[url] = at.toISOString();
    }
  }

  return { version: STATE_VERSION, days, hours, liked, likedAuthors };
}

/** Caller state may only add usage; persisted counters always win. */
export function mergeStates(persisted, caller, now = new Date()) {
  const left = normalizeState(persisted, now);
  const right = normalizeState(caller, now);
  const days = {};
  for (const key of new Set([...Object.keys(left.days), ...Object.keys(right.days)])) {
    const a = left.days[key] ?? { likes: 0, reads: 0 };
    const b = right.days[key] ?? { likes: 0, reads: 0 };
    days[key] = {
      likes: Math.max(a.likes ?? 0, b.likes ?? 0),
      reads: Math.max(a.reads ?? 0, b.reads ?? 0),
    };
  }
  const hours = {};
  for (const key of new Set([...Object.keys(left.hours ?? {}), ...Object.keys(right.hours ?? {})])) {
    const a = left.hours?.[key] ?? { likes: 0, reads: 0 };
    const b = right.hours?.[key] ?? { likes: 0, reads: 0 };
    hours[key] = {
      likes: Math.max(a.likes ?? 0, b.likes ?? 0),
      reads: Math.max(a.reads ?? 0, b.reads ?? 0),
    };
  }
  return {
    version: STATE_VERSION,
    days,
    hours,
    liked: { ...right.liked, ...left.liked },
    likedAuthors: { ...right.likedAuthors, ...left.likedAuthors },
  };
}

export function quotaFor(state, key, limit, now = new Date(), hourlyLimit = null) {
  const normalized = state && typeof state === 'object' ? state : emptyState(now);
  const used = nonNegativeInt(normalized.days?.[dayKey(now)]?.[key]);
  const hourlyUsed = nonNegativeInt(normalized.hours?.[hourKey(now)]?.[key]);
  return {
    dailyLimit: nonNegativeInt(limit),
    usedToday: used,
    remaining: Math.max(0, nonNegativeInt(limit) - used),
    hourlyLimit: hourlyLimit === null ? null : nonNegativeInt(hourlyLimit),
    usedThisHour: hourlyUsed,
    hourlyRemaining: hourlyLimit === null
      ? null
      : Math.max(0, nonNegativeInt(hourlyLimit) - hourlyUsed),
  };
}

export function bumpDailyCounter(state, key, now = new Date()) {
  const target = state && typeof state === 'object' ? state : emptyState(now);
  const day = dayKey(now);
  target.days ??= {};
  target.days[day] ??= { likes: 0, reads: 0 };
  target.days[day][key] = nonNegativeInt(target.days[day][key]) + 1;
  const hour = hourKey(now);
  target.hours ??= {};
  target.hours[hour] ??= { likes: 0, reads: 0 };
  target.hours[hour][key] = nonNegativeInt(target.hours[hour][key]) + 1;
  return target.days[day][key];
}

export function markPostLiked(state, url, at = new Date()) {
  if (!stringOrNull(url)) return state;
  const target = state && typeof state === 'object' ? state : emptyState(at);
  target.liked ??= {};
  target.liked[url] = dateValue(at)?.toISOString() ?? new Date().toISOString();
  return target;
}

export function markAuthorLiked(state, authorUrl, at = new Date()) {
  if (!stringOrNull(authorUrl)) return state;
  const target = state && typeof state === 'object' ? state : emptyState(at);
  target.likedAuthors ??= {};
  target.likedAuthors[authorUrl] = dateValue(at)?.toISOString() ?? new Date().toISOString();
  return target;
}

export function authorRecentlyLiked(state, authorUrl, now = new Date(), days = AUTHOR_COOLDOWN_DAYS) {
  if (!stringOrNull(authorUrl)) return false;
  const at = dateValue(state?.likedAuthors?.[authorUrl]);
  if (!at) return false;
  return at.getTime() >= dateValue(now).getTime() - days * DAY_MS;
}

/**
 * 生成点赞计划：
 *   - like=false → 不产生任何点赞条目（纯只读）
 *   - 已点赞过的 post / 7 天内点过同一作者 → skipped
 *   - 超过每日 80 或单次 20 → skipped
 * 返回 { entries, planned, skipped }；entries 覆盖每一条匹配帖子，便于台账。
 */
export function buildLikePlan({
  posts = [],
  state = null,
  like = false,
  dryRun = true,
  quota = null,
  now = new Date(),
  maxLikesPerRun = MAX_LIKES_PER_RUN_DEFAULT,
} = {}) {
  if (!like) return { entries: [], planned: 0, skipped: 0 };

  const limit = nonNegativeInt(quota?.dailyLimit ?? LIKE_DAILY_QUOTA);
  const hourlyLimit = quota?.hourlyLimit === undefined || quota?.hourlyLimit === null
    ? LIKE_HOURLY_QUOTA
    : nonNegativeInt(quota.hourlyLimit);
  let used = nonNegativeInt(quota?.usedToday);
  let usedThisHour = nonNegativeInt(quota?.usedThisHour);
  let planned = 0;
  let skipped = 0;
  const entries = [];
  // 同一次运行里同一作者只点一次；不能只依赖已落库的 state。
  const plannedAuthors = new Set();

  for (const post of Array.isArray(posts) ? posts : []) {
    const postUrl = stringOrNull(post?.url);
    const authorUrl = stringOrNull(post?.authorUrl);
    const entry = { postUrl, authorUrl, status: 'planned', reason: null };

    if (!postUrl) {
      entry.status = 'skipped';
      entry.reason = 'no_permalink';
    } else if (state?.liked?.[postUrl]) {
      entry.status = 'skipped';
      entry.reason = 'already_liked';
    } else if (authorRecentlyLiked(state, authorUrl, now)) {
      entry.status = 'skipped';
      entry.reason = 'author_cooldown';
    } else if (authorUrl && plannedAuthors.has(authorUrl)) {
      entry.status = 'skipped';
      entry.reason = 'author_cooldown';
    } else if (used >= limit || usedThisHour >= hourlyLimit) {
      entry.status = 'skipped';
      entry.reason = 'quota_exceeded';
    } else if (planned >= maxLikesPerRun) {
      entry.status = 'skipped';
      entry.reason = 'run_limit';
    } else {
      planned += 1;
      used += 1;
      usedThisHour += 1;
      if (authorUrl) plannedAuthors.add(authorUrl);
    }

    if (entry.status === 'skipped') skipped += 1;
    entries.push(entry);
  }

  return { entries, planned, skipped, dryRun: Boolean(dryRun) };
}

export function pickInterval(minMs, maxMs, random = Math.random) {
  const min = Math.max(0, Number(minMs) || 0);
  const max = Math.max(min, Number(maxMs) || 0);
  if (max === min) return min;
  const value = Math.min(1, Math.max(0, Number(random()) || 0));
  return Math.round(min + (max - min) * value);
}

/* ------------------------------------------------------------------ */
/* 结果整形                                                             */
/* ------------------------------------------------------------------ */

// ops.social_action.status 只接受这五个值（见 0022_v012_social.sql）。
// 结果里的 like/actions 细粒度状态由调用方在 receipts/posts 里查看，台账用服务端值。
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

export function normalizeFeedSourceSummary(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    source: stringOrNull(input.source) ?? 'unknown',
    status: stringOrNull(input.status) ?? 'failed',
    count: nonNegativeInt(input.count),
    errorCode: stringOrNull(input.errorCode),
  };
}

export function aggregatePeople(posts) {
  const map = new Map();
  for (const post of Array.isArray(posts) ? posts : []) {
    const key = post.authorUrl ?? post.author ?? post.url;
    if (!key) continue;
    let person = map.get(key);
    if (!person) {
      person = {
        name: stringOrNull(post.author),
        profileUrl: stringOrNull(post.authorUrl),
        postCount: 0,
        matchedKeywords: [],
        posts: [],
      };
      map.set(key, person);
    }
    person.postCount += 1;
    if (post.url) person.posts.push(post.url);
    for (const keyword of post.matchedKeywords ?? []) {
      if (!person.matchedKeywords.includes(keyword)) person.matchedKeywords.push(keyword);
    }
  }
  return [...map.values()];
}

/**
 * 输出固定形状：
 *   status    dry_run / ok / empty / partial
 *   posts[]   关键词命中的帖子与证据
 *   people[]  按作者聚合的人员证据
 *   actions[] 台账 {action,scope,status,target,url,at}
 *   sources[] 每个来源的读取状态，区分空与失败
 */
export function buildFeedResult({
  status = 'ok',
  dryRun = false,
  accountRef = DEFAULT_ACCOUNT_REF,
  xDays = X_DAYS_DEFAULT,
  keywords = [],
  like = false,
  sources = [],
  posts = [],
  actions = [],
  skipped = [],
  quota = null,
  state = null,
  scanned = null,
  emptyReason = null,
  errorCode = null,
  needHuman = false,
  tookMs = 0,
  quotaScope = 'per_run',
  warnings = [],
} = {}) {
  const list = (Array.isArray(posts) ? posts : []).map((post) => ({
    url: stringOrNull(post?.url),
    author: stringOrNull(post?.author),
    authorUrl: stringOrNull(post?.authorUrl),
    text: stringOrNull(post?.text),
    postedAt: stringOrNull(post?.postedAt),
    sourceUrl: stringOrNull(post?.sourceUrl),
    matchedKeywords: Array.isArray(post?.matchedKeywords) ? post.matchedKeywords : [],
    evidence: Array.isArray(post?.evidence) ? post.evidence : [],
  }));

  const sourceList = (Array.isArray(sources) ? sources : []).map(normalizeFeedSourceSummary);
  const sourceFailures = sourceList.filter((source) => source.status === 'failed').length;
  const likeActions = (Array.isArray(actions) ? actions : []).filter((action) => action?.action === 'like');

  return {
    site: SITE,
    status,
    dryRun: Boolean(dryRun),
    accountRef,
    xDays: nonNegativeInt(xDays),
    keywords: Array.isArray(keywords) ? keywords.map((keyword) => String(keyword)) : [],
    like: Boolean(like),
    sources: sourceList,
    posts: list,
    people: aggregatePeople(list),
    actions: (Array.isArray(actions) ? actions : []).map((action) => buildAction(action)),
    skipped: (Array.isArray(skipped) ? skipped : []).map((item) => ({
      stage: stringOrNull(item?.stage),
      target: stringOrNull(item?.target),
      reason: stringOrNull(item?.reason),
    })),
    quota: quota && typeof quota === 'object'
      ? {
        dailyLimit: nonNegativeInt(quota.dailyLimit),
        usedToday: nonNegativeInt(quota.usedToday),
        remaining: nonNegativeInt(quota.remaining),
        hourlyLimit: quota.hourlyLimit === null || quota.hourlyLimit === undefined
          ? LIKE_HOURLY_QUOTA
          : nonNegativeInt(quota.hourlyLimit),
        usedThisHour: nonNegativeInt(quota.usedThisHour),
      }
      : {
        dailyLimit: LIKE_DAILY_QUOTA,
        usedToday: 0,
        remaining: LIKE_DAILY_QUOTA,
        hourlyLimit: LIKE_HOURLY_QUOTA,
        usedThisHour: 0,
      },
    counts: {
      sources: sourceList.length,
      sourceFailures,
      scannedPosts: nonNegativeInt(scanned, list.length),
      matchedPosts: list.length,
      likesPlanned: likeActions.filter((action) => action.status === 'planned' || action.status === 'done').length,
      likesSkipped: likeActions.filter((action) => action.status === 'skipped').length,
      likesFailed: likeActions.filter((action) => action.status === 'failed').length,
    },
    state: state && typeof state === 'object' ? state : emptyState(),
    quotaScope: quotaScope === 'server' ? 'server' : 'per_run',
    warnings: (Array.isArray(warnings) ? warnings : []).map((item) => stringOrNull(item)).filter(Boolean),
    emptyReason: stringOrNull(emptyReason),
    errorCode: stringOrNull(errorCode),
    needHuman: Boolean(needHuman),
    stateSaveError: null,
    tookMs: nonNegativeInt(tookMs),
  };
}
