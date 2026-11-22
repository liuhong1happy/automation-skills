// facebook.grow 的纯函数层：
//   - normalizeParams / normalizeCriteria / normalizeCandidates  参数与画像条件
//   - buildQuota / quotaAvailable / consumeQuota                 每日/每小时配额
//   - planGrow                                                  按条件过滤、去重、生成计划
//   - matchRiskControlNotice                                    风控提示识别
//   - buildGrowResult / ledgerEntry                             输出与台账整形
//
// 这里不 import 浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import path from 'node:path';

export const SKILL_ID = 'facebook.grow';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const LEAD_TYPES = Object.freeze(['dealer', 'importer', 'buyer_intent']);
export const SOURCES = Object.freeze(['following', 'friends']);
export const CANDIDATE_STATES = Object.freeze(['following', 'friend', 'request_pending']);

export const CANDIDATE_LIMIT = 500;
export const LEDGER_LIMIT = 2000;
export const SKIPPED_LIMIT = 300;
export const KEYWORD_LIMIT = 20;

export const DEDUP_LOOKBACK_DAYS_DEFAULT = 30;
export const DEDUP_LOOKBACK_DAYS_MIN = 1;
export const DEDUP_LOOKBACK_DAYS_MAX = 180;

// 需求 13 的配额建议：关注 40/天、加好友 20/天；每小时为更保守的节奏。
// 参数可以调低，但不能超过这些上限。
export const FOLLOW_DAILY_DEFAULT = 40;
export const FOLLOW_DAILY_MAX = 40;
export const FOLLOW_HOURLY_DEFAULT = 10;
export const FOLLOW_HOURLY_MAX = 10;
export const ADDFRIEND_DAILY_DEFAULT = 20;
export const ADDFRIEND_DAILY_MAX = 20;
export const ADDFRIEND_HOURLY_DEFAULT = 5;
export const ADDFRIEND_HOURLY_MAX = 5;

export const FOLLOW_INTERVAL_MIN_MS = 15000;
export const FOLLOW_INTERVAL_MAX_MS = 40000;
export const ADDFRIEND_INTERVAL_MIN_MS = 30000;
export const ADDFRIEND_INTERVAL_MAX_MS = 90000;

export const TIMEOUT_DEFAULT = 900000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 1800000;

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

export function cleanInline(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/​/g, '').replace(/\s+/g, ' ').trim();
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

/**
 * 解析 Facebook 用户主页链接。只接受 http(s) + Facebook host 白名单：
 *   /<username>、/profile.php?id=<数字>、/people/<name>/<数字>
 * /people 统一归一到 /profile.php?id=<id>，避免同一用户因 name 段不同去重失败。
 * 返回 { profileUrl, userId } 或 null。
 */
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
/* 画像条件                                                             */
/* ------------------------------------------------------------------ */

/**
 * 归一 criteria。grow 必须显式给出条件（至少一项），避免对任意名单批量操作：
 *   types          ["dealer","importer","buyer_intent"]，默认全部
 *   minConfidence  0..1，默认 0.6
 *   sources        ["following","friends"]，空 = 不限
 *   keywords       匹配 name / headline / candidate.keywords，至少命中一个
 */
export function normalizeCriteria(raw, { required = true, name = 'criteria' } = {}) {
  if (raw === undefined || raw === null) {
    if (!required) {
      return { types: [...LEAD_TYPES], minConfidence: 0.6, sources: [], keywords: [] };
    }
    throw invalid(`${name} is required; refuse to operate on an arbitrary list without criteria`);
  }
  if (!isPlainObject(raw)) throw invalid(`${name} must be an object`);
  if (Object.prototype.hasOwnProperty.call(raw, 'minConfidence') && raw.minConfidence === null) {
    throw invalid(`${name}.minConfidence must be a number, not null`);
  }

  const keys = Object.keys(raw);
  if (required && !keys.some((key) => ['types', 'minConfidence', 'sources', 'keywords'].includes(key))) {
    throw invalid(
      `${name} must define at least one of types / minConfidence / sources / keywords`,
    );
  }

  const types = raw.types === undefined
    ? [...LEAD_TYPES]
    : asStringList(raw.types, `${name}.types`, { allowed: LEAD_TYPES, max: LEAD_TYPES.length });
  if (types.length === 0) throw invalid(`${name}.types must not be empty`);

  const sources = asStringList(raw.sources, `${name}.sources`, {
    allowed: SOURCES,
    max: SOURCES.length,
  });
  const keywords = asStringList(raw.keywords, `${name}.keywords`, { max: KEYWORD_LIMIT });
  const minConfidence = asBoundedNumber(raw.minConfidence, 0.6, 0, 1, `${name}.minConfidence`);

  // At least one positive condition must constrain the candidate set. An
  // empty/zero-only criteria block would act on the whole supplied list.
  const hasPositive = (
    (raw.types !== undefined && types.length > 0)
    || keywords.length > 0
    || sources.length > 0
    || (raw.minConfidence !== undefined && minConfidence > 0)
  );
  if (required && !hasPositive) {
    throw invalid(
      `${name} must include at least one positive condition (types/keywords/sources or minConfidence>0)`,
    );
  }

  return { types, minConfidence, sources, keywords };
}

/** 单个候选人：必须带 leadType 与 confidence，避免把未分析的人当目标。 */
export function normalizeCandidate(raw, index = 0) {
  if (!isPlainObject(raw)) throw invalid(`candidates[${index}] must be an object`);

  const profile = parseProfileLink(raw.profileUrl);
  if (!profile) {
    throw new InputError(
      'url_not_allowed',
      `candidates[${index}].profileUrl must be a Facebook profile URL`,
    );
  }

  const leadType = raw.leadType;
  if (!LEAD_TYPES.includes(leadType)) {
    throw invalid(`candidates[${index}].leadType must be one of ${LEAD_TYPES.join(' / ')}`);
  }
  if (raw.confidence === undefined || raw.confidence === null) {
    throw invalid(`candidates[${index}].confidence is required when leadType is set`);
  }
  const confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw invalid(`candidates[${index}].confidence must be a number between 0 and 1`);
  }

  let source = null;
  if (raw.source !== undefined && raw.source !== null) {
    if (!SOURCES.includes(raw.source)) {
      throw invalid(`candidates[${index}].source must be following or friends`);
    }
    source = raw.source;
  }

  let state = null;
  if (raw.state !== undefined && raw.state !== null) {
    if (!CANDIDATE_STATES.includes(raw.state)) {
      throw invalid(
        `candidates[${index}].state must be one of ${CANDIDATE_STATES.join(' / ')}`,
      );
    }
    state = raw.state;
  }

  return {
    uid: stringOrNull(raw.uid, 120) ?? profile.userId,
    profileUrl: profile.profileUrl,
    name: stringOrNull(raw.name, 120),
    headline: stringOrNull(raw.headline, 500),
    leadType,
    confidence: Math.round(confidence * 10000) / 10000,
    source,
    state,
    keywords: asStringList(raw.keywords, `candidates[${index}].keywords`, { max: KEYWORD_LIMIT }),
  };
}

export function matchesGrowCriteria(candidate, criteria) {
  if (!criteria.types.includes(candidate.leadType)) return false;
  if (candidate.confidence < criteria.minConfidence) return false;
  if (criteria.sources.length > 0
    && (candidate.source === null || !criteria.sources.includes(candidate.source))) {
    return false;
  }
  if (criteria.keywords.length > 0) {
    const haystack = [
      candidate.name,
      candidate.headline,
      ...(Array.isArray(candidate.keywords) ? candidate.keywords : []),
    ].filter(Boolean).join(' ').toLowerCase();
    if (!criteria.keywords.some((keyword) => haystack.includes(keyword.toLowerCase()))) {
      return false;
    }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* 配额                                                                 */
/* ------------------------------------------------------------------ */

function quotaSettings(raw, defaults, maxes, name) {
  const input = isPlainObject(raw) ? raw : {};
  // 配额的硬上限是安全阀：调用方可以调低到 0（完全停用），超过上限按上限截断。
  return {
    dailyLimit: Math.min(maxes.daily, Math.max(0, asInteger(
      input.daily, defaults.daily, `${name}.daily`,
    ))),
    hourlyLimit: Math.min(maxes.hourly, Math.max(0, asInteger(
      input.hourly, defaults.hourly, `${name}.hourly`,
    ))),
  };
}

/**
 * 构造配额计数器。quotaUsed 由服务端台账带入本次运行前的已用次数；
 * daily/hourly 只能调低，不能超过需求建议上限。
 */
export function buildQuota({
  quotaUsed = {},
  dailyQuota = {},
  hourlyQuota = {},
} = {}) {
  const used = isPlainObject(quotaUsed) ? quotaUsed : {};
  const daily = isPlainObject(dailyQuota) ? dailyQuota : {};
  const hourly = isPlainObject(hourlyQuota) ? hourlyQuota : {};

  const follow = quotaSettings(
    { daily: daily.follow, hourly: hourly.follow },
    { daily: FOLLOW_DAILY_DEFAULT, hourly: FOLLOW_HOURLY_DEFAULT },
    { daily: FOLLOW_DAILY_MAX, hourly: FOLLOW_HOURLY_MAX },
    'quota.follow',
  );
  const addFriend = quotaSettings(
    { daily: daily.addFriend, hourly: hourly.addFriend },
    { daily: ADDFRIEND_DAILY_DEFAULT, hourly: ADDFRIEND_HOURLY_DEFAULT },
    { daily: ADDFRIEND_DAILY_MAX, hourly: ADDFRIEND_HOURLY_MAX },
    'quota.addFriend',
  );

  return {
    follow: {
      dailyLimit: follow.dailyLimit,
      hourlyLimit: follow.hourlyLimit,
      dailyUsed: asNonNegativeInteger(used.followDaily, 0, 'quotaUsed.followDaily'),
      hourlyUsed: asNonNegativeInteger(used.followHourly, 0, 'quotaUsed.followHourly'),
    },
    addFriend: {
      dailyLimit: addFriend.dailyLimit,
      hourlyLimit: addFriend.hourlyLimit,
      dailyUsed: asNonNegativeInteger(used.addFriendDaily, 0, 'quotaUsed.addFriendDaily'),
      hourlyUsed: asNonNegativeInteger(used.addFriendHourly, 0, 'quotaUsed.addFriendHourly'),
    },
  };
}

/** planned action -> quota key。 */
export function quotaKeyFor(action) {
  return action === 'add_friend' ? 'addFriend' : 'follow';
}

export function quotaAvailable(quota, action) {
  const key = quotaKeyFor(action);
  const slot = quota?.[key];
  if (!slot) return false;
  return slot.dailyUsed < slot.dailyLimit && slot.hourlyUsed < slot.hourlyLimit;
}

/** 真正执行（或 dryRun 预演）一次动作前调用；返回 false 表示配额已满。 */
export function consumeQuota(quota, action) {
  if (!quotaAvailable(quota, action)) return false;
  const slot = quota[quotaKeyFor(action)];
  slot.dailyUsed += 1;
  slot.hourlyUsed += 1;
  return true;
}

export function serializeQuota(quota) {
  const out = {};
  for (const key of ['follow', 'addFriend']) {
    const slot = quota?.[key] ?? {};
    out[key] = {
      dailyUsed: slot.dailyUsed ?? 0,
      dailyLimit: slot.dailyLimit ?? 0,
      hourlyUsed: slot.hourlyUsed ?? 0,
      hourlyLimit: slot.hourlyLimit ?? 0,
      dailyRemaining: Math.max(0, (slot.dailyLimit ?? 0) - (slot.dailyUsed ?? 0)),
      hourlyRemaining: Math.max(0, (slot.hourlyLimit ?? 0) - (slot.hourlyUsed ?? 0)),
    };
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 可信配额状态                                                         */
/* ------------------------------------------------------------------ */

export const GROW_STATE_VERSION = 1;
export const GROW_STATE_RETAIN_DAYS = 14;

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

export function emptyGrowState(now = new Date()) {
  return {
    version: GROW_STATE_VERSION,
    days: { [dayKey(now)]: { follow: 0, addFriend: 0 } },
    hours: {},
  };
}

export function normalizeGrowState(raw, now = new Date()) {
  const input = isPlainObject(raw) ? raw : {};
  const base = now instanceof Date ? now : new Date(now);
  const today = dayKey(base);
  const minDay = dayKey(new Date(base.getTime() - GROW_STATE_RETAIN_DAYS * DAY_MS));
  const days = {};
  if (isPlainObject(input.days)) {
    for (const [key, counts] of Object.entries(input.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key < minDay) continue;
      const item = isPlainObject(counts) ? counts : {};
      days[key] = {
        follow: asNonNegativeInteger(item.follow, 0, 'state.follow'),
        addFriend: asNonNegativeInteger(item.addFriend, 0, 'state.addFriend'),
      };
    }
  }
  days[today] ??= { follow: 0, addFriend: 0 };
  const hours = {};
  if (isPlainObject(input.hours)) {
    for (const [key, counts] of Object.entries(input.hours)) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key)) continue;
      if (key.slice(0, 10) < minDay) continue;
      const item = isPlainObject(counts) ? counts : {};
      hours[key] = {
        follow: asNonNegativeInteger(item.follow, 0, 'state.hourly.follow'),
        addFriend: asNonNegativeInteger(item.addFriend, 0, 'state.hourly.addFriend'),
      };
    }
  }
  return { version: GROW_STATE_VERSION, days, hours };
}

/** Persisted counters always win over caller-supplied usage. */
export function mergeGrowStates(persisted, caller, now = new Date()) {
  const left = normalizeGrowState(persisted, now);
  const right = normalizeGrowState(caller, now);
  const days = {};
  for (const key of new Set([...Object.keys(left.days), ...Object.keys(right.days)])) {
    const a = left.days[key] ?? { follow: 0, addFriend: 0 };
    const b = right.days[key] ?? { follow: 0, addFriend: 0 };
    days[key] = {
      follow: Math.max(a.follow ?? 0, b.follow ?? 0),
      addFriend: Math.max(a.addFriend ?? 0, b.addFriend ?? 0),
    };
  }
  const hours = {};
  for (const key of new Set([...Object.keys(left.hours), ...Object.keys(right.hours)])) {
    const a = left.hours[key] ?? { follow: 0, addFriend: 0 };
    const b = right.hours[key] ?? { follow: 0, addFriend: 0 };
    hours[key] = {
      follow: Math.max(a.follow ?? 0, b.follow ?? 0),
      addFriend: Math.max(a.addFriend ?? 0, b.addFriend ?? 0),
    };
  }
  return { version: GROW_STATE_VERSION, days, hours };
}

export function quotaUsedFromState(state, now = new Date()) {
  const normalized = normalizeGrowState(state, now);
  const day = normalized.days[dayKey(now)] ?? { follow: 0, addFriend: 0 };
  const hour = normalized.hours[hourKey(now)] ?? { follow: 0, addFriend: 0 };
  return {
    followDaily: day.follow,
    followHourly: hour.follow,
    addFriendDaily: day.addFriend,
    addFriendHourly: hour.addFriend,
  };
}

export function bumpGrowState(state, action, now = new Date()) {
  const target = normalizeGrowState(state, now);
  const key = quotaKeyFor(action);
  const day = dayKey(now);
  const hour = hourKey(now);
  target.days[day] ??= { follow: 0, addFriend: 0 };
  target.hours[hour] ??= { follow: 0, addFriend: 0 };
  target.days[day][key] = asNonNegativeInteger(target.days[day][key], 0, 'state.day') + 1;
  target.hours[hour][key] = asNonNegativeInteger(target.hours[hour][key], 0, 'state.hour') + 1;
  return target;
}

/* ------------------------------------------------------------------ */
/* 台账去重                                                             */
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

function candidateKeys(candidate) {
  const keys = new Set();
  for (const value of [candidate.uid, candidate.profileUrl]) {
    if (!value) continue;
    keys.add(value);
    const parsed = parseProfileLink(value);
    if (parsed?.userId) keys.add(parsed.userId);
    if (parsed?.profileUrl) keys.add(parsed.profileUrl);
  }
  return keys;
}

function ledgerKeys(entry) {
  const keys = new Set();
  for (const value of [entry.target, entry.url]) {
    if (!value) continue;
    keys.add(value);
    const parsed = parseProfileLink(value);
    if (parsed?.userId) keys.add(parsed.userId);
    if (parsed?.profileUrl) keys.add(parsed.profileUrl);
  }
  return keys;
}

function recentLedgerMatch(entry, actions, keys, now, lookbackDays) {
  if (!actions.includes(entry.action)) return false;
  // planned/未执行的动作不阻止本次；performed/done/unknown/failed 都可能已经产生副作用。
  // Accept both the legacy statuses and the server social_action enum.
  if (!['performed', 'done', 'unknown', 'failed'].includes(entry.status)) return false;
  if (entry.at) {
    const at = new Date(entry.at);
    if (!Number.isNaN(at.getTime())) {
      if (now.getTime() - at.getTime() > lookbackDays * DAY_MS) return false;
      if (at.getTime() > now.getTime() + DAY_MS) return false;
    }
    // 时间无法解析时按「最近」处理，宁可少做一次也不重复加好友。
  }
  const entryKeys = ledgerKeys(entry);
  for (const key of entryKeys) {
    if (keys.has(key)) return true;
  }
  return false;
}

export function findRecentLedger(
  ledger,
  { actions, candidate, now = new Date(), lookbackDays = DEDUP_LOOKBACK_DAYS_DEFAULT },
) {
  const keys = candidateKeys(candidate);
  for (const entry of Array.isArray(ledger) ? ledger : []) {
    if (recentLedgerMatch(entry, actions, keys, now, lookbackDays)) return entry;
  }
  return null;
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

/**
 * 生成关注 / 加好友计划。纯函数，不访问浏览器。
 *
 * 规则：
 *   - 先按 criteria 过滤；不满足的人整条跳过（criteria_not_met）；
 *   - candidate 重复（uid / profileUrl）只取第一条；
 *   - 已在关注/好友/待处理请求中的关系不重复操作；
 *   - 与 ledger 中近 lookbackDays 天的同类动作去重；
 *   - 好友请求只发给 dealer / importer；buyer_intent 只关注不打扰。
 *
 * 配额在这里不消耗，由 execute 按计划顺序执行/预演时扣减。
 */
export function planGrow({
  candidates = [],
  criteria,
  actions = { follow: true, addFriend: false },
  ledger = [],
  now = new Date(),
  lookbackDays = DEDUP_LOOKBACK_DAYS_DEFAULT,
} = {}) {
  const planned = [];
  const skipped = [];
  const seen = new Set();

  for (const candidate of candidates) {
    const keys = candidateKeys(candidate);
    let duplicate = false;
    for (const key of keys) {
      if (seen.has(key)) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) {
      skipped.push(skip(candidate.uid, candidate.profileUrl, null, 'duplicate_candidate', 'duplicate_candidate'));
      continue;
    }
    for (const key of keys) seen.add(key);

    if (!matchesGrowCriteria(candidate, criteria)) {
      skipped.push(skip(candidate.uid, candidate.profileUrl, null, 'criteria_not_met'));
      continue;
    }

    if (actions.follow) {
      if (['following', 'friend', 'request_pending'].includes(candidate.state)) {
        skipped.push(skip(candidate.uid, candidate.profileUrl, 'follow', 'already_connected'));
      } else if (findRecentLedger(ledger, {
        actions: ['follow'],
        candidate,
        now,
        lookbackDays,
      })) {
        skipped.push(skip(candidate.uid, candidate.profileUrl, 'follow', 'recent_ledger_action'));
      } else {
        planned.push({
          action: 'follow',
          target: candidate.uid,
          uid: candidate.uid,
          url: candidate.profileUrl,
          name: candidate.name,
          leadType: candidate.leadType,
          confidence: candidate.confidence,
          source: candidate.source,
          reason: 'meets_criteria',
        });
      }
    }

    if (actions.addFriend) {
      if (candidate.leadType === 'buyer_intent') {
        skipped.push(skip(
          candidate.uid,
          candidate.profileUrl,
          'add_friend',
          'buyer_intent_follow_only',
        ));
      } else if (['friend', 'request_pending'].includes(candidate.state)) {
        skipped.push(skip(candidate.uid, candidate.profileUrl, 'add_friend', 'already_connected'));
      } else if (findRecentLedger(ledger, {
        actions: ['add_friend', 'friend_request'],
        candidate,
        now,
        lookbackDays,
      })) {
        skipped.push(skip(candidate.uid, candidate.profileUrl, 'add_friend', 'recent_ledger_action'));
      } else {
        planned.push({
          action: 'add_friend',
          target: candidate.uid,
          uid: candidate.uid,
          url: candidate.profileUrl,
          name: candidate.name,
          leadType: candidate.leadType,
          confidence: candidate.confidence,
          source: candidate.source,
          reason: 'meets_criteria',
        });
      }
    }
  }

  return { planned, skipped };
}

/* ------------------------------------------------------------------ */
/* 风控                                                                 */
/* ------------------------------------------------------------------ */

const RISK_CONTROL_PATTERNS = Object.freeze([
  /you(?:'| a)re temporarily (?:blocked|restricted|limited)/i,
  /you(?:'| a)re (?:sending|adding) (?:friend requests )?too (?:fast|frequently|often)/i,
  /we limit how often you can (?:follow|add friends|send friend requests|send requests)/i,
  /you(?:'| a)re (?:unable|not able) to (?:follow|send friend requests|add friends) (?:right now|at this time)/i,
  /this action (?:was )?blocked/i,
  /something went wrong\. please try again later/i,
  /you(?:'| a)ve reached (?:the|your) limit/i,
  /你的账号?暂时被限制/,
  /你(?:暂时|已被)?被?限制(?:关注|加好友|发送好友请求)/,
  /(?:关注|加好友|发送好友请求)(?:过于|太)频繁/,
  /操作过于频繁/,
  /暂时无法(?:关注|加好友|发送好友请求)/,
  /vous êtes temporairement (?:bloqué|limité|restreint)/i,
  /vous (?:envoyez|ajoutez) (?:des )?(?:invitations|amis)? ?trop (?:rapidement|souvent)/i,
  /nous limitons la fréquence/i,
  /(?:has sido|estás) (?:temporalmente )?(?:bloqueado|limitado|restringido)/i,
  /estás (?:enviando|agregando) (?:solicitudes|amigos)? ?demasiado (?:rápido|seguido)/i,
  /limitamos la frecuencia/i,
  /вы временно (?:заблокированы|ограничены)/i,
  /вы (?:отправляете|добавляете) (?:запросы|друзей) слишком часто/i,
  /мы ограничиваем частоту/i,
]);

/**
 * 从页面错误/提示容器文字里识别风控提示，命中返回那一行（截断 200 字符）。
 * 普通 UGC 正文不应传进来；调用方只传 alert 容器，或整页没有 feed 时的 body。
 */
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

/** 只在错误容器里找风控；有 feed 时不把页面正文当风控。 */
export function selectRiskNoticeText({ alertText = '', bodyText = '', hasFeed = true } = {}) {
  const alerts = typeof alertText === 'string' ? alertText.trim() : '';
  if (alerts !== '') return alerts.slice(0, 4000);
  if (hasFeed) return '';
  return typeof bodyText === 'string' ? bodyText.slice(0, 4000) : '';
}

/** 随机间隔（含两端）。测试可注入 random。 */
export function nextDelayMs(action, random = Math.random) {
  const [min, max] = action === 'add_friend'
    ? [ADDFRIEND_INTERVAL_MIN_MS, ADDFRIEND_INTERVAL_MAX_MS]
    : [FOLLOW_INTERVAL_MIN_MS, FOLLOW_INTERVAL_MAX_MS];
  const raw = Number(random());
  const ratio = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0.5;
  return min + Math.floor(ratio * (max - min + 1));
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

  if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
    throw invalid('candidates is required and must contain at least one analyzed profile');
  }
  if (input.candidates.length > CANDIDATE_LIMIT) {
    throw invalid(`candidates must contain at most ${CANDIDATE_LIMIT} items`);
  }

  const criteria = normalizeCriteria(input.criteria, { required: true });

  let actions = { follow: true, addFriend: false };
  if (input.actions !== undefined && input.actions !== null) {
    if (!isPlainObject(input.actions)) throw invalid('actions must be an object');
    actions = {
      follow: asBoolean(input.actions.follow, true, 'actions.follow'),
      addFriend: asBoolean(input.actions.addFriend, false, 'actions.addFriend'),
    };
  }
  if (!actions.follow && !actions.addFriend) {
    throw invalid('actions must enable follow or addFriend (or both)');
  }

  const quota = buildQuota({
    quotaUsed: input.quotaUsed,
    dailyQuota: input.dailyQuota,
    hourlyQuota: input.hourlyQuota,
  });

  const lookbackDays = asBoundedInteger(
    input.lookbackDays,
    DEDUP_LOOKBACK_DAYS_DEFAULT,
    DEDUP_LOOKBACK_DAYS_MIN,
    DEDUP_LOOKBACK_DAYS_MAX,
    'lookbackDays',
  );

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  return {
    candidates: input.candidates.map(normalizeCandidate),
    criteria,
    actions,
    quota,
    ledger: normalizeLedger(input.ledger),
    lookbackDays,
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    accountRef: asAccountRef(input.accountRef),
    headless: asBoolean(input.headless, false, 'headless'),
    timeoutMs,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: asOptionalAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

/** 留给浏览器关闭与结果序列化的时间。 */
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
 * scope: follow -> following；add_friend -> bot_added（供 friend_review 清理时识别）。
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

export function actionScope(action) {
  return action === 'add_friend' ? 'bot_added' : 'following';
}

function normalizePlanned(raw) {
  const item = isPlainObject(raw) ? raw : {};
  return {
    action: item.action === 'add_friend' ? 'add_friend' : 'follow',
    target: stringOrNull(item.target, 200),
    uid: stringOrNull(item.uid, 120),
    url: stringOrNull(item.url, 500),
    name: stringOrNull(item.name, 120),
    leadType: LEAD_TYPES.includes(item.leadType) ? item.leadType : null,
    confidence: Number.isFinite(Number(item.confidence)) ? Number(item.confidence) : null,
    source: SOURCES.includes(item.source) ? item.source : null,
    reason: stringOrNull(item.reason, 120) ?? 'meets_criteria',
  };
}

function normalizeReceipt(raw) {
  const item = isPlainObject(raw) ? raw : {};
  return {
    target: stringOrNull(item.target, 200),
    action: item.action === 'add_friend' ? 'add_friend' : 'follow',
    url: stringOrNull(item.url, 500),
    status: stringOrNull(item.status, 40) ?? 'unknown',
    errorCode: stringOrNull(item.errorCode, 80),
    at: stringOrNull(item.at, 40) ?? new Date().toISOString(),
  };
}

function normalizeSkipped(raw) {
  const item = isPlainObject(raw) ? raw : {};
  return {
    target: stringOrNull(item.target, 200),
    url: stringOrNull(item.url, 500),
    action: item.action === 'add_friend' || item.action === 'follow' ? item.action : null,
    reason: stringOrNull(item.reason, 120),
    errorCode: stringOrNull(item.errorCode, 80),
  };
}

function dedupeSkipped(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const entry = normalizeSkipped(raw);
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
 *   { site, dryRun, accountRef, criteria, requestedActions, quota,
 *     counts, planned[], performed[], skipped[], actions[], tookMs }
 * performed[] 是每个尝试过的目标回执（status: performed / unknown / failed）。
 * actions[] 是服务端台账，dryRun 时 status=planned。
 */
export function buildGrowResult({
  dryRun = true,
  accountRef = DEFAULT_ACCOUNT_REF,
  criteria,
  requestedActions,
  quota,
  state = null,
  quotaScope = 'per_run',
  warnings = [],
  planned = [],
  performed = [],
  skipped = [],
  actions = [],
  tookMs = 0,
} = {}) {
  const receipts = (Array.isArray(performed) ? performed : []).map(normalizeReceipt);
  const counts = {
    planned: Array.isArray(planned) ? planned.length : 0,
    performed: receipts.filter((item) => item.status === 'performed').length,
    unknown: receipts.filter((item) => item.status === 'unknown').length,
    failed: receipts.filter((item) => item.status === 'failed').length,
    skipped: dedupeSkipped(skipped).length,
  };

  return {
    site: SITE,
    dryRun: Boolean(dryRun),
    accountRef,
    criteria: criteria ?? null,
    requestedActions: requestedActions ?? null,
    quota: serializeQuota(quota),
    counts,
    planned: (Array.isArray(planned) ? planned : []).map(normalizePlanned),
    performed: receipts,
    skipped: dedupeSkipped(skipped),
    actions: (Array.isArray(actions) ? actions : []).map((entry) => ledgerEntry(entry)),
    state: state && typeof state === 'object' ? state : emptyGrowState(),
    quotaScope: quotaScope === 'server' ? 'server' : 'per_run',
    warnings: (Array.isArray(warnings) ? warnings : []).map((item) => stringOrNull(item)).filter(Boolean),
    stateSaveError: null,
    tookMs: Number.isFinite(Number(tookMs)) ? Math.max(0, Math.round(Number(tookMs))) : 0,
  };
}
