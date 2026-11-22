// facebook.friend_review 的纯函数层：
//   - normalizeParams / normalizeAccept / normalizeUnfriend   参数与安全门禁
//   - buildReviewQuota / reviewQuotaAvailable / consumeReviewQuota
//   - botAddedIndex / planFriendCleanup                        只清理 bot_added 好友
//   - planRequestAccepts                                       只同意符合条件的请求
//   - matchRiskControlNotice                                   风控提示识别
//   - buildReviewResult / ledgerEntry                          输出与台账整形
//
// 不 import 浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import path from 'node:path';

import {
  LEAD_TYPES,
  X_DAYS_DEFAULT,
  classifyPerson,
  cleanInline,
  matchesCriteria,
  parseFacebookTime,
} from './criteria.mjs';

export const SKILL_ID = 'facebook.friend_review';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const REQUEST_LIMIT = 200;
export const FRIEND_LIMIT = 500;
export const SKIPPED_LIMIT = 300;
export const LEDGER_LIMIT = 2000;
export const KEYWORD_LIMIT = 20;

// 方案 §4：处理好友请求 / 解除好友 20/小时、100/天；10–30 秒随机间隔。
export const REVIEW_HOURLY_DEFAULT = 20;
export const REVIEW_HOURLY_MAX = 20;
export const REVIEW_DAILY_DEFAULT = 100;
export const REVIEW_DAILY_MAX = 100;
export const REVIEW_INTERVAL_MIN_MS = 10000;
export const REVIEW_INTERVAL_MAX_MS = 30000;

export const MIN_AGE_DAYS_DEFAULT = 30;
export const MIN_AGE_DAYS_MIN = 1;
export const MIN_AGE_DAYS_MAX = 365;

export const TIMEOUT_DEFAULT = 900000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 1800000;

export const FRIEND_REQUEST_URL = 'https://www.facebook.com/friends/requests';
export const FRIENDS_URL = 'https://www.facebook.com/me/friends';

const DAY_MS = 24 * 60 * 60 * 1000;
const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);

const RESERVED_PROFILE_PATHS = new Set([
  'me', 'home.php', 'profile.php', 'people', 'groups', 'pages', 'photo', 'photo.php',
  'reel', 'reels', 'watch', 'story', 'story.php', 'permalink.php', 'video', 'videos',
  'marketplace', 'hashtag', 'events', 'share', 'login', 'checkpoint', 'recover',
  'two_step_verification', 'help', 'policies', 'privacy', 'settings', 'notifications',
  'messages', 'bookmarks', 'gaming', 'fundraisers', 'live', 'memories', 'saved',
  'friends', 'followers', 'following', 'photos', 'albums', 'about', 'reviews',
  'services', 'shop', 'ads', 'business', 'developer', 'l.php', 'dialogs', 'plugins',
  'search', 'find-friends', 'notes', 'places', 'weather', 'offers', 'jobs',
  'blooddonations', 'crisis', 'covid', 'public', 'watchparty', 'music', 'podcast',
  'professional_dashboard', 'meta', 'terms', 'cookie', 'legal', 'payments', 'feed',
  'email', 'pokes', 'lists', 'n', 'media', 'community', 'login.php', 'logout.php',
  'home', 'comet', 'stories',
]);

/** 参数校验失败；execute 会把它转换成 ctx.sdk.SkillError。 */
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

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringOrNull(value, max = 500) {
  if (value === undefined || value === null) return null;
  const text = cleanInline(String(value));
  if (text === '') return null;
  return text.length > max ? text.slice(0, max) : text;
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

function asNonNegativeInteger(value, fallback, name) {
  const parsed = asInteger(value, fallback, name);
  if (parsed < 0) throw invalid(`${name} must be a non-negative integer`);
  return parsed;
}

function asBoundedInteger(value, fallback, min, max, name) {
  const parsed = asInteger(value, fallback, name);
  if (parsed < min || parsed > max) {
    throw invalid(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

function asBoundedNumber(value, fallback, min, max, name) {
  if (value === undefined || value === null) return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw invalid(`${name} must be a number between ${min} and ${max}`);
  }
  return parsed;
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

function asAccountRef(value) {
  if (value === undefined || value === null) return DEFAULT_ACCOUNT_REF;
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid('accountRef must be a non-empty string');
  }
  const accountRef = value.trim();
  if (!/^(?=.*[A-Za-z0-9])[A-Za-z0-9._-]{1,64}$/.test(accountRef)) {
    throw invalid('accountRef must match [A-Za-z0-9._-]{1,64} and contain a letter or digit');
  }
  return accountRef;
}

function asStringList(value, name, { allowed = null, max = KEYWORD_LIMIT } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  if (value.length > max) throw invalid(`${name} must contain at most ${max} items`);
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw invalid(`${name} items must be non-empty strings`);
    }
    const item = raw.trim();
    if (allowed && !allowed.includes(item)) {
      throw invalid(`${name} item not allowed: ${item}`);
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** 解析 Facebook 用户主页链接（与 grow / audience_analyze 相同的白名单规则）。 */
export function parseProfileLink(rawHref, baseUrl = 'https://www.facebook.com/') {
  if (typeof rawHref !== 'string' || rawHref.trim() === '') return null;

  let url;
  try {
    url = new URL(rawHref.trim(), baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!FACEBOOK_HOSTS.has(url.hostname.toLowerCase())) return null;

  if (url.pathname === '/l.php') {
    const target = url.searchParams.get('u');
    return target ? parseProfileLink(target, baseUrl) : null;
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  if (segments[0] === 'profile.php') {
    if (url.searchParams.get('sk')) return null;
    const id = url.searchParams.get('id');
    if (id && /^\d{3,}$/.test(id)) {
      return { profileUrl: `https://www.facebook.com/profile.php?id=${id}`, userId: id };
    }
    return null;
  }

  if (segments[0] === 'people') {
    if (segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
      const id = segments[2];
      return { profileUrl: `https://www.facebook.com/profile.php?id=${id}`, userId: id };
    }
    return null;
  }

  if (segments.length !== 1) return null;

  let slug;
  try {
    slug = decodeURIComponent(segments[0]);
  } catch {
    return null;
  }
  const lower = slug.toLowerCase();
  if (RESERVED_PROFILE_PATHS.has(lower)) return null;
  if (/\.(?:php|html?)$/i.test(lower)) return null;
  if (!/^[A-Za-z0-9._-]{2,120}$/.test(slug)) return null;

  return { profileUrl: `https://www.facebook.com/${slug}`, userId: slug };
}

/* ------------------------------------------------------------------ */
/* 条件                                                                 */
/* ------------------------------------------------------------------ */

/** types / minConfidence / keywords；accept 与 unfriend 各用一份。 */
export function normalizeCriteriaInput(raw, { name = 'criteria', required = false } = {}) {
  if (raw === undefined || raw === null) {
    if (!required) {
      return { types: [...LEAD_TYPES], minConfidence: 0.6, keywords: [] };
    }
    throw invalid(`${name} is required`);
  }
  if (!isPlainObject(raw)) throw invalid(`${name} must be an object`);

  const types = raw.types === undefined
    ? [...LEAD_TYPES]
    : asStringList(raw.types, `${name}.types`, { allowed: LEAD_TYPES, max: LEAD_TYPES.length });
  if (types.length === 0) throw invalid(`${name}.types must not be empty`);

  return {
    types,
    minConfidence: asBoundedNumber(raw.minConfidence, 0.6, 0, 1, `${name}.minConfidence`),
    keywords: asStringList(raw.keywords, `${name}.keywords`, { max: KEYWORD_LIMIT }),
  };
}

export function normalizeAccept(raw) {
  if (raw === undefined || raw === null) {
    return { enabled: true, criteria: normalizeCriteriaInput(null) };
  }
  if (!isPlainObject(raw)) throw invalid('accept must be an object');
  return {
    enabled: asBoolean(raw.enabled, true, 'accept.enabled'),
    criteria: normalizeCriteriaInput(raw, { name: 'accept' }),
  };
}

/**
 * unfriend 只接受 scope=bot_added。传入 'all' 等其它值直接拒绝：
 * 需求明确要求「只清理台账中自己加上的好友」，不做全量好友清理。
 */
export function normalizeUnfriend(raw) {
  if (raw === undefined || raw === null) {
    return {
      enabled: false,
      scope: 'bot_added',
      minAgeDays: MIN_AGE_DAYS_DEFAULT,
      keepIfInteracted: true,
      criteria: normalizeCriteriaInput(null, { name: 'unfriend' }),
    };
  }
  if (!isPlainObject(raw)) throw invalid('unfriend must be an object');

  const scope = raw.scope === undefined || raw.scope === null ? 'bot_added' : raw.scope;
  if (scope !== 'bot_added') {
    throw invalid(
      'unfriend.scope must be "bot_added"; refusing to remove friends that were not added by this skill',
    );
  }

  return {
    enabled: asBoolean(raw.enabled, false, 'unfriend.enabled'),
    scope: 'bot_added',
    minAgeDays: asBoundedInteger(
      raw.minAgeDays,
      MIN_AGE_DAYS_DEFAULT,
      MIN_AGE_DAYS_MIN,
      MIN_AGE_DAYS_MAX,
      'unfriend.minAgeDays',
    ),
    keepIfInteracted: asBoolean(raw.keepIfInteracted, true, 'unfriend.keepIfInteracted'),
    criteria: normalizeCriteriaInput(raw, { name: 'unfriend' }),
  };
}

/* ------------------------------------------------------------------ */
/* 配额                                                                 */
/* ------------------------------------------------------------------ */

export function buildReviewQuota({ quotaUsed = {}, hourlyQuota, dailyQuota } = {}) {
  const used = isPlainObject(quotaUsed) ? quotaUsed : {};
  const hourly = Math.min(
    REVIEW_HOURLY_MAX,
    Math.max(1, asInteger(hourlyQuota, REVIEW_HOURLY_DEFAULT, 'hourlyQuota')),
  );
  const daily = Math.min(
    REVIEW_DAILY_MAX,
    Math.max(1, asInteger(dailyQuota, REVIEW_DAILY_DEFAULT, 'dailyQuota')),
  );
  return {
    hourlyUsed: asNonNegativeInteger(used.reviewHourly, 0, 'quotaUsed.reviewHourly'),
    hourlyLimit: hourly,
    dailyUsed: asNonNegativeInteger(used.reviewDaily, 0, 'quotaUsed.reviewDaily'),
    dailyLimit: daily,
  };
}

export function reviewQuotaAvailable(quota) {
  if (!quota) return false;
  return quota.dailyUsed < quota.dailyLimit && quota.hourlyUsed < quota.hourlyLimit;
}

/** 同意请求 / 解除好友共用同一个审核配额。 */
export function consumeReviewQuota(quota) {
  if (!reviewQuotaAvailable(quota)) return false;
  quota.dailyUsed += 1;
  quota.hourlyUsed += 1;
  return true;
}

export function serializeQuota(quota) {
  const slot = quota ?? {};
  return {
    dailyUsed: slot.dailyUsed ?? 0,
    dailyLimit: slot.dailyLimit ?? 0,
    hourlyUsed: slot.hourlyUsed ?? 0,
    hourlyLimit: slot.hourlyLimit ?? 0,
    dailyRemaining: Math.max(0, (slot.dailyLimit ?? 0) - (slot.dailyUsed ?? 0)),
    hourlyRemaining: Math.max(0, (slot.hourlyLimit ?? 0) - (slot.hourlyUsed ?? 0)),
  };
}

/* ------------------------------------------------------------------ */
/* 可信配额状态                                                         */
/* ------------------------------------------------------------------ */

export const REVIEW_STATE_VERSION = 1;
export const REVIEW_STATE_RETAIN_DAYS = 14;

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

export function emptyReviewState(now = new Date()) {
  return {
    version: REVIEW_STATE_VERSION,
    days: { [dayKey(now)]: { review: 0 } },
    hours: {},
  };
}

export function normalizeReviewState(raw, now = new Date()) {
  const input = isPlainObject(raw) ? raw : {};
  const base = now instanceof Date ? now : new Date(now);
  const today = dayKey(base);
  const minDay = dayKey(new Date(base.getTime() - REVIEW_STATE_RETAIN_DAYS * DAY_MS));
  const days = {};
  if (isPlainObject(input.days)) {
    for (const [key, counts] of Object.entries(input.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key < minDay) continue;
      const item = isPlainObject(counts) ? counts : {};
      days[key] = { review: asNonNegativeInteger(item.review, 0, 'state.review') };
    }
  }
  days[today] ??= { review: 0 };
  const hours = {};
  if (isPlainObject(input.hours)) {
    for (const [key, counts] of Object.entries(input.hours)) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key)) continue;
      if (key.slice(0, 10) < minDay) continue;
      const item = isPlainObject(counts) ? counts : {};
      hours[key] = { review: asNonNegativeInteger(item.review, 0, 'state.hourly.review') };
    }
  }
  return { version: REVIEW_STATE_VERSION, days, hours };
}

/** Persisted counters always win; caller state may only add usage. */
export function mergeReviewStates(persisted, caller, now = new Date()) {
  const left = normalizeReviewState(persisted, now);
  const right = normalizeReviewState(caller, now);
  const days = {};
  for (const key of new Set([...Object.keys(left.days), ...Object.keys(right.days)])) {
    days[key] = {
      review: Math.max(left.days[key]?.review ?? 0, right.days[key]?.review ?? 0),
    };
  }
  const hours = {};
  for (const key of new Set([...Object.keys(left.hours), ...Object.keys(right.hours)])) {
    hours[key] = {
      review: Math.max(left.hours[key]?.review ?? 0, right.hours[key]?.review ?? 0),
    };
  }
  return { version: REVIEW_STATE_VERSION, days, hours };
}

export function quotaUsedFromState(state, now = new Date()) {
  const normalized = normalizeReviewState(state, now);
  return {
    reviewDaily: normalized.days[dayKey(now)]?.review ?? 0,
    reviewHourly: normalized.hours[hourKey(now)]?.review ?? 0,
  };
}

export function bumpReviewState(state, now = new Date()) {
  const target = normalizeReviewState(state, now);
  const day = dayKey(now);
  const hour = hourKey(now);
  target.days[day] ??= { review: 0 };
  target.hours[hour] ??= { review: 0 };
  target.days[day].review += 1;
  target.hours[hour].review += 1;
  return target;
}

/* ------------------------------------------------------------------ */
/* 台账 / bot_added 识别                                                */
/* ------------------------------------------------------------------ */

export function normalizeLedger(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid('ledger must be an array');
  if (raw.length > LEDGER_LIMIT) throw invalid(`ledger must contain at most ${LEDGER_LIMIT} items`);
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const action = stringOrNull(item.action, 40);
    const scope = stringOrNull(item.scope, 40);
    const status = stringOrNull(item.status, 40);
    const target = stringOrNull(item.target, 200);
    const url = stringOrNull(item.url, 500);
    const at = stringOrNull(item.at, 40);
    if (!action && !target && !url) continue;
    out.push({ action, scope, status, target, url, at });
  }
  return out;
}

function keysFor({ uid = null, url = null, target = null } = {}) {
  const keys = new Set();
  for (const value of [uid, url, target]) {
    if (!value) continue;
    keys.add(value);
    const parsed = parseProfileLink(value);
    if (parsed?.userId) keys.add(parsed.userId);
    if (parsed?.profileUrl) keys.add(parsed.profileUrl);
  }
  return keys;
}

function findIndexEntry(index, keys) {
  for (const key of keys) {
    if (index.has(key)) return index.get(key);
  }
  return null;
}

/**
 * 只把「本 skill 加上的好友」放进索引：
 *   action=add_friend|friend_request，scope=bot_added，status=performed。
 * 其余台账（他人加的、只读观察、planned/unknown）一律不算。
 */
export function botAddedIndex(ledger) {
  const index = new Map();
  for (const entry of Array.isArray(ledger) ? ledger : []) {
    if (!['add_friend', 'friend_request'].includes(entry.action)) continue;
    if (entry.scope !== 'bot_added') continue;
    // Accept both the legacy `performed` and the server enum `done`.
    if (!['performed', 'done'].includes(entry.status)) continue;
    for (const key of keysFor({ url: entry.url, target: entry.target })) {
      if (!index.has(key)) index.set(key, entry);
    }
  }
  return index;
}

/* ------------------------------------------------------------------ */
/* 实体归一                                                             */
/* ------------------------------------------------------------------ */

function normalizePosts(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((post) => {
      if (!isPlainObject(post)) return null;
      const text = stringOrNull(post.text, 2000);
      const url = stringOrNull(post.url, 500);
      const postedAt = stringOrNull(post.postedAt, 60);
      if (!text && !url) return null;
      return { text: text ?? '', url, postedAt };
    })
    .filter(Boolean)
    .slice(0, 30);
}

function normalizeProfile(raw, index, label, now) {
  if (!isPlainObject(raw)) throw invalid(`${label}[${index}] must be an object`);
  const profile = parseProfileLink(raw.profileUrl);
  if (!profile) {
    throw new InputError(
      'url_not_allowed',
      `${label}[${index}].profileUrl must be a Facebook profile URL`,
    );
  }
  const item = {
    uid: stringOrNull(raw.uid, 120) ?? profile.userId,
    profileUrl: profile.profileUrl,
    name: stringOrNull(raw.name, 120),
    headline: stringOrNull(raw.headline, 500),
    posts: normalizePosts(raw.posts),
  };

  if (label === 'friends') {
    let friendSinceDays = null;
    if (raw.friendSinceDays !== undefined && raw.friendSinceDays !== null) {
      const value = Number(raw.friendSinceDays);
      if (Number.isFinite(value) && value >= 0) friendSinceDays = Math.floor(value);
    } else if (raw.friendSinceAt !== undefined && raw.friendSinceAt !== null) {
      const at = parseFacebookTime(String(raw.friendSinceAt), now);
      if (at) friendSinceDays = Math.max(0, Math.floor((now.getTime() - at.getTime()) / DAY_MS));
    }
    item.friendSinceDays = friendSinceDays;
    // Tri-state: true/false only when the page says so; missing means unknown.
    item.interacted = raw.interacted === true
      ? true
      : (raw.interacted === false ? false : null);
  }

  return item;
}

export function normalizeRequest(raw, index = 0, now = new Date()) {
  return normalizeProfile(raw, index, 'requests', now);
}

export function normalizeFriend(raw, index = 0, now = new Date()) {
  return normalizeProfile(raw, index, 'friends', now);
}

/* ------------------------------------------------------------------ */
/* 计划                                                                 */
/* ------------------------------------------------------------------ */

function skip(target, url, action, reason, errorCode = null) {
  return {
    target: target ?? null,
    url: url ?? null,
    action: action ?? null,
    reason,
    errorCode,
  };
}

/** uid + profileUrl + parsed userId all participate in dedup. */
function profileDedupeKeys(item) {
  const keys = new Set();
  for (const value of [item.uid, item.profileUrl]) {
    if (!value) continue;
    keys.add(value);
    const parsed = parseProfileLink(value);
    if (parsed?.userId) keys.add(parsed.userId);
    if (parsed?.profileUrl) keys.add(parsed.profileUrl);
  }
  return keys;
}

function alreadySeen(seen, keys) {
  for (const key of keys) {
    if (seen.has(key)) return true;
  }
  return false;
}

/** 好友请求：只同意满足 accept.criteria 的人；其余保持未处理（不拒绝）。 */
export function planRequestAccepts({
  requests = [],
  accept,
  now = new Date(),
  xDays = X_DAYS_DEFAULT,
} = {}) {
  const planned = [];
  const skipped = [];
  const seen = new Set();

  for (const request of requests) {
    const keys = profileDedupeKeys(request);
    if (alreadySeen(seen, keys)) {
      skipped.push(skip(request.uid, request.profileUrl, 'accept', 'duplicate_request', 'duplicate_request'));
      continue;
    }
    for (const key of keys) seen.add(key);

    if (!accept.enabled) {
      skipped.push(skip(request.uid, request.profileUrl, 'accept', 'accept_disabled'));
      continue;
    }

    const classification = classifyPerson({
      headline: request.headline ?? '',
      posts: request.posts,
      xDays,
      now,
    });
    if (!classification.leadType) {
      skipped.push(skip(request.uid, request.profileUrl, 'accept', 'no_signal'));
      continue;
    }
    if (!matchesCriteria(classification, accept.criteria, {
      name: request.name ?? '',
      headline: request.headline ?? '',
    })) {
      skipped.push(skip(request.uid, request.profileUrl, 'accept', 'criteria_not_met'));
      continue;
    }

    planned.push({
      action: 'accept',
      target: request.uid,
      uid: request.uid,
      url: request.profileUrl,
      name: request.name,
      leadType: classification.leadType,
      confidence: classification.confidence,
      signals: classification.signals,
      reason: 'meets_criteria',
    });
  }

  return { planned, skipped };
}

/**
 * 好友清理：只考虑 bot_added 索引里的好友；不满足条件、年龄够、且没有互动
 * 的才进入 removalList。无法归类的人记 no_signal 并保留（不可逆操作宁可不做）。
 */
export function planFriendCleanup({
  friends = [],
  botAdded = new Map(),
  unfriend,
  now = new Date(),
  xDays = X_DAYS_DEFAULT,
} = {}) {
  const removalList = [];
  const skipped = [];
  const seen = new Set();

  for (const friend of friends) {
    const keys = profileDedupeKeys(friend);
    if (alreadySeen(seen, keys)) {
      skipped.push(skip(friend.uid, friend.profileUrl, 'unfriend', 'duplicate_friend', 'duplicate_friend'));
      continue;
    }
    for (const key of keys) seen.add(key);

    if (!unfriend.enabled) {
      skipped.push(skip(friend.uid, friend.profileUrl, 'unfriend', 'unfriend_disabled'));
      continue;
    }

    const botEntry = findIndexEntry(botAdded, keysFor({
      uid: friend.uid,
      url: friend.profileUrl,
    }));
    if (!botEntry) {
      // 关键安全边界：绝不清理不是本 skill 加上的好友。
      skipped.push(skip(friend.uid, friend.profileUrl, 'unfriend', 'not_bot_added'));
      continue;
    }

    // 页面不一定显示「成为好友多久」，退回台账里机器人加好友的时间。
    let friendSinceDays = friend.friendSinceDays;
    if (friendSinceDays === null || friendSinceDays === undefined) {
      if (botEntry.at) {
        const addedAt = parseFacebookTime(String(botEntry.at), now);
        if (addedAt) {
          friendSinceDays = Math.max(0, Math.floor((now.getTime() - addedAt.getTime()) / DAY_MS));
        }
      }
    }
    if (friendSinceDays === null || friendSinceDays === undefined) {
      skipped.push(skip(friend.uid, friend.profileUrl, 'unfriend', 'friend_since_unknown'));
      continue;
    }
    if (friendSinceDays < unfriend.minAgeDays) {
      skipped.push(skip(friend.uid, friend.profileUrl, 'unfriend', 'too_new'));
      continue;
    }
    // Fail closed: if interaction is unknown, treat it as interacted and keep
    // the friend (never remove on missing evidence).
    if (unfriend.keepIfInteracted && friend.interacted !== false) {
      skipped.push(skip(friend.uid, friend.profileUrl, 'unfriend', 'interacted'));
      continue;
    }

    const classification = classifyPerson({
      headline: friend.headline ?? '',
      posts: friend.posts,
      xDays,
      now,
    });
    if (!classification.leadType) {
      skipped.push(skip(friend.uid, friend.profileUrl, 'unfriend', 'no_signal'));
      continue;
    }
    if (matchesCriteria(classification, unfriend.criteria, {
      name: friend.name ?? '',
      headline: friend.headline ?? '',
    })) {
      skipped.push(skip(friend.uid, friend.profileUrl, 'unfriend', 'still_matches'));
      continue;
    }

    removalList.push({
      action: 'unfriend',
      target: friend.uid,
      uid: friend.uid,
      url: friend.profileUrl,
      name: friend.name,
      leadType: classification.leadType,
      confidence: classification.confidence,
      friendSinceDays,
      signals: classification.signals,
      reason: 'no_longer_matches',
    });
  }

  return { removalList, skipped };
}

/* ------------------------------------------------------------------ */
/* 风控                                                                 */
/* ------------------------------------------------------------------ */

const RISK_CONTROL_PATTERNS = Object.freeze([
  /you(?:'| a)re temporarily (?:blocked|restricted|limited)/i,
  /you(?:'| a)re (?:sending|accepting) (?:friend requests )?too (?:fast|frequently|often)/i,
  /we limit how often you can (?:send friend requests|add friends|remove friends|accept requests)/i,
  /you(?:'| a)re (?:unable|not able) to (?:send friend requests|add friends|remove friends) (?:right now|at this time)/i,
  /this action (?:was )?blocked/i,
  /something went wrong\. please try again later/i,
  /you(?:'| a)ve reached (?:the|your) limit/i,
  /你的账号?暂时被限制/,
  /你(?:暂时|已被)?被?限制(?:加好友|发送好友请求|删除好友)/,
  /(?:加好友|发送好友请求|删除好友|处理好友请求)(?:过于|太)频繁/,
  /操作过于频繁/,
  /暂时无法(?:加好友|发送好友请求|删除好友)/,
  /vous êtes temporairement (?:bloqué|limité|restreint)/i,
  /vous (?:envoyez|ajoutez|supprimez) (?:des )?(?:invitations|amis)? ?trop (?:rapidement|souvent)/i,
  /nous limitons la fréquence/i,
  /(?:has sido|estás) (?:temporalmente )?(?:bloqueado|limitado|restringido)/i,
  /estás (?:enviando|agregando|eliminando) (?:solicitudes|amigos)? ?demasiado (?:rápido|seguido)/i,
  /limitamos la frecuencia/i,
  /вы временно (?:заблокированы|ограничены)/i,
  /вы (?:отправляете|добавляете|удаляете) (?:запросы|друзей) слишком часто/i,
  /мы ограничиваем частоту/i,
]);

export function matchRiskControlNotice(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RISK_CONTROL_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

export function selectRiskNoticeText({ alertText = '', bodyText = '', hasFeed = true } = {}) {
  const alerts = typeof alertText === 'string' ? alertText.trim() : '';
  if (alerts !== '') return alerts.slice(0, 4000);
  if (hasFeed) return '';
  return typeof bodyText === 'string' ? bodyText.slice(0, 4000) : '';
}

export function nextDelayMs(random = Math.random) {
  const raw = Number(random());
  const ratio = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0.5;
  return REVIEW_INTERVAL_MIN_MS
    + Math.floor(ratio * (REVIEW_INTERVAL_MAX_MS - REVIEW_INTERVAL_MIN_MS + 1));
}

/* ------------------------------------------------------------------ */
/* 参数归一                                                             */
/* ------------------------------------------------------------------ */

export function normalizeParams(raw) {
  const input = isPlainObject(raw) ? raw : {};
  if (input.statePath !== undefined && input.statePath !== null && input.statePath !== '') {
    throw invalid(
      'statePath is not accepted; quota state is persisted under the runner artifact dir',
    );
  }

  const accept = normalizeAccept(input.accept);
  const unfriend = normalizeUnfriend(input.unfriend);
  const quota = buildReviewQuota({
    quotaUsed: input.quotaUsed,
    hourlyQuota: input.hourlyQuota,
    dailyQuota: input.dailyQuota,
  });

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  return {
    accept,
    unfriend,
    confirmRemove: asBoolean(input.confirmRemove, false, 'confirmRemove'),
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    // Only a dryRun preview may use caller-supplied ledger entries. Destructive
    // decisions use the runner-injected ctx.trustedLedger instead.
    ledger: normalizeLedger(input.ledger),
    quota,
    maxRequests: asBoundedInteger(input.maxRequests, 100, 1, REQUEST_LIMIT, 'maxRequests'),
    maxFriends: asBoundedInteger(input.maxFriends, 200, 1, FRIEND_LIMIT, 'maxFriends'),
    accountRef: asAccountRef(input.accountRef),
    headless: asBoolean(input.headless, false, 'headless'),
    timeoutMs,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: asOptionalAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

export const DEADLINE_RESERVE_MS = 15000;

export function computeDeadline(
  startedAt,
  requestedMs,
  ctxTimeoutMs = null,
  reserveMs = DEADLINE_RESERVE_MS,
) {
  const start = Number(startedAt);
  const requested = Number(requestedMs);
  const outer = Number(ctxTimeoutMs);
  const budget = Math.min(
    Number.isFinite(requested) && requested > 0 ? requested : TIMEOUT_DEFAULT,
    Number.isFinite(outer) && outer > 0 ? outer : Number.POSITIVE_INFINITY,
  );
  const reserve = Math.max(0, Number(reserveMs) || 0);
  const effectiveReserve = Math.min(reserve, Math.max(0, budget - 1000));
  return (Number.isFinite(start) ? start : Date.now()) + Math.max(0, budget - effectiveReserve);
}

/* ------------------------------------------------------------------ */
/* 结果 / 台账                                                          */
/* ------------------------------------------------------------------ */

// ops.social_action.status only accepts these five values.
const LEDGER_STATUS = Object.freeze({
  observed: 'observed',
  planned: 'planned',
  done: 'done',
  failed: 'failed',
  skipped: 'skipped',
  dry_run: 'planned',
  performed: 'done',
  posted: 'done',
  liked: 'done',
  unknown: 'failed',
  blocked: 'failed',
  post_unknown: 'failed',
});

export function normalizeLedgerStatus(status) {
  const value = stringOrNull(status)?.toLowerCase();
  return LEDGER_STATUS[value] ?? 'failed';
}

/**
 * 服务端可消费的台账条目，固定为 {action, scope, status, target, url, at}。
 * status 统一映射到 ops.social_action 允许值（performed→done，unknown/blocked→failed）。
 */
export function ledgerEntry({
  action,
  scope,
  status,
  target,
  url = null,
  at = null,
} = {}) {
  return {
    action: action ?? null,
    scope: scope ?? null,
    status: normalizeLedgerStatus(status),
    target: target ?? null,
    url: url ?? null,
    at: at ?? new Date().toISOString(),
  };
}

export function ledgerScopeFor(action) {
  return action === 'unfriend' ? 'bot_added' : 'friend_request';
}

function normalizeReceipt(raw) {
  const item = isPlainObject(raw) ? raw : {};
  return {
    target: stringOrNull(item.target, 200),
    action: item.action === 'unfriend' ? 'unfriend' : 'accept',
    url: stringOrNull(item.url, 500),
    status: stringOrNull(item.status, 40) ?? 'unknown',
    errorCode: stringOrNull(item.errorCode, 80),
    at: stringOrNull(item.at, 40) ?? new Date().toISOString(),
  };
}

function normalizeSkip(raw) {
  const item = isPlainObject(raw) ? raw : {};
  return {
    target: stringOrNull(item.target, 200),
    url: stringOrNull(item.url, 500),
    action: item.action === 'accept' || item.action === 'unfriend' ? item.action : null,
    reason: stringOrNull(item.reason, 120),
    errorCode: stringOrNull(item.errorCode, 80),
  };
}

function normalizeRemoval(raw) {
  const item = isPlainObject(raw) ? raw : {};
  return {
    target: stringOrNull(item.target, 200),
    uid: stringOrNull(item.uid, 120),
    url: stringOrNull(item.url, 500),
    name: stringOrNull(item.name, 120),
    status: stringOrNull(item.status, 40) ?? 'planned',
    reason: stringOrNull(item.reason, 120) ?? 'no_longer_matches',
    leadType: LEAD_TYPES.includes(item.leadType) ? item.leadType : null,
    confidence: Number.isFinite(Number(item.confidence)) ? Number(item.confidence) : null,
    friendSinceDays: Number.isFinite(Number(item.friendSinceDays))
      ? Math.max(0, Math.round(Number(item.friendSinceDays)))
      : null,
    signals: (Array.isArray(item.signals) ? item.signals : []).slice(0, 5).map((signal) => ({
      type: stringOrNull(signal?.type, 40),
      text: stringOrNull(signal?.text, 200),
      url: stringOrNull(signal?.url, 500),
      postedAt: stringOrNull(signal?.postedAt, 60),
    })),
    errorCode: stringOrNull(item.errorCode, 80),
  };
}

function dedupeSkips(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const entry = normalizeSkip(raw);
    const key = `${entry.action ?? ''}|${entry.target ?? ''}|${entry.url ?? ''}|${entry.reason ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= SKIPPED_LIMIT) break;
  }
  return out;
}

/**
 * 输出固定形状：
 *   { site, dryRun, accountRef, confirmRemove, confirmRequired,
 *     accept, unfriend, quota, counts, removalList[], performed[], skipped[],
 *     actions[], tookMs }
 *
 * removalList 始终显式给出：dryRun 时 status=planned；
 * 未确认时 status=blocked_confirm_required；真正删除后 status=performed/unknown。
 */
export function buildReviewResult({
  dryRun = true,
  accountRef = DEFAULT_ACCOUNT_REF,
  confirmRemove = false,
  confirmRequired = false,
  accept,
  unfriend,
  quota,
  counts = {},
  removalList = [],
  performed = [],
  skipped = [],
  actions = [],
  ledgerTrust = 'untrusted',
  quotaScope = 'per_run',
  warnings = [],
  tookMs = 0,
} = {}) {
  const receipts = (Array.isArray(performed) ? performed : []).map(normalizeReceipt);
  const removals = (Array.isArray(removalList) ? removalList : []).map(normalizeRemoval);
  const skips = dedupeSkips(skipped);

  return {
    site: SITE,
    dryRun: Boolean(dryRun),
    accountRef,
    confirmRemove: Boolean(confirmRemove),
    confirmRequired: Boolean(confirmRequired),
    accept: accept ?? null,
    unfriend: unfriend ?? null,
    quota: serializeQuota(quota),
    ledgerTrust: ledgerTrust === 'runner' || ledgerTrust === 'caller_preview'
      ? ledgerTrust
      : 'untrusted',
    quotaScope: quotaScope === 'server' ? 'server' : 'per_run',
    warnings: (Array.isArray(warnings) ? warnings : []).map((item) => stringOrNull(item)).filter(Boolean),
    counts: {
      requestsSeen: Math.max(0, Math.round(Number(counts.requestsSeen) || 0)),
      requestsPlanned: receipts.filter(
        (item) => item.action === 'accept' && item.status === 'planned',
      ).length,
      requestsAccepted: receipts.filter(
        (item) => item.action === 'accept' && item.status === 'performed',
      ).length,
      requestsUnknown: receipts.filter(
        (item) => item.action === 'accept' && item.status === 'unknown',
      ).length,
      removalsPlanned: removals.filter((item) => item.status === 'planned').length,
      removalsPerformed: removals.filter((item) => item.status === 'performed').length,
      removalsBlocked: removals.filter(
        (item) => item.status === 'blocked_confirm_required'
          || item.status === 'blocked_ledger_untrusted',
      ).length,
      removalsUnknown: removals.filter((item) => item.status === 'unknown').length,
      skipped: skips.length,
    },
    removalList: removals,
    performed: receipts,
    skipped: skips,
    actions: (Array.isArray(actions) ? actions : []).map((entry) => ledgerEntry(entry)),
    stateSaveError: null,
    tookMs: Number.isFinite(Number(tookMs)) ? Math.max(0, Math.round(Number(tookMs))) : 0,
  };
}
