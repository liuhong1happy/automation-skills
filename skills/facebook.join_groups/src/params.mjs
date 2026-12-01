// facebook.join_groups 的纯函数层：
//   - normalizeParams / parseGroupUrl / normalizeCandidate     参数与群候选
//   - matchKeywords / parsePrivacy                              命中词与公开/私密判定
//   - buildQuota / quotaAvailable / consumeQuota                加群配额（3/小时、10/天）
//   - planJoinGroups                                            自动加入规则与台账去重
//   - matchRiskControlNotice / nextJoinDelayMs                  风控与随机间隔
//   - buildJoinResult / ledgerEntry                             输出与 social_action 台账
//
// 这里不 import 浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import path from 'node:path';

export const SKILL_ID = 'facebook.join_groups';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const TARGET_TYPE = 'group';
export const JOIN_ACTION = 'join_group';

/** 加入结果，固定枚举（§2.10.4）。 */
export const JOIN_RESULTS = Object.freeze([
  'joined',
  'pending_approval',
  'requires_questions',
  'private',
  'already_member',
  'blocked',
  'not_joined',
]);

/** 未加入/被拒的原因，写 facebook_group.status_reason。 */
export const STATUS_REASONS = Object.freeze([
  'auto_join_disabled',
  'keyword_miss',
  'private_group',
  'quota_exceeded',
  'max_joins_reached',
  'already_member',
  'requires_questions',
  'terms_required',
  'blocked',
  'blacklisted',
  'recent_ledger_action',
  'join_button_not_found',
  'join_unconfirmed',
  'page_load_timeout',
  'deadline_reached',
  'dry_run',
]);

// 需求 §2.10.4：加入群组 3/小时、10/天，参数只能调低。
export const JOIN_GROUP_DAILY_DEFAULT = 10;
export const JOIN_GROUP_DAILY_MAX = 10;
export const JOIN_GROUP_HOURLY_DEFAULT = 3;
export const JOIN_GROUP_HOURLY_MAX = 3;
export const JOIN_INTERVAL_MIN_MS = 30000;
export const JOIN_INTERVAL_MAX_MS = 90000;

export const MAX_JOINS_DEFAULT = 10;
export const MAX_JOINS_MIN = 1;
export const MAX_JOINS_MAX = 10;
export const MAX_GROUP_URLS = 50;
export const MAX_KEYWORDS = 20;
export const MAX_TERM_LENGTH = 80;
export const MAX_GROUPS = 100;
export const MAX_GROUPS_DEFAULT = 50;

export const DEDUP_LOOKBACK_DAYS_DEFAULT = 30;
export const DEDUP_LOOKBACK_DAYS_MIN = 1;
export const DEDUP_LOOKBACK_DAYS_MAX = 180;

export const TIMEOUT_DEFAULT = 900000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 1800000;

export const LEDGER_LIMIT = 2000;
export const MEMBER_COUNT_MAX = 1000000000;
const DAY_MS = 24 * 60 * 60 * 1000;

const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
const GROUP_PATH = /^\/groups\/([^/]+)\/?$/;
const SLUG_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
const RESERVED_GROUP_IDS = new Set([
  'feed', 'joins', 'discover', 'create', 'browse', 'search', 'your_groups',
  'notifications', 'members', 'requests', 'posts', 'media', 'files', 'admin',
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

function urlNotAllowed(message) {
  return new InputError('url_not_allowed', message);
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

function asStringList(value, name, { max = MAX_KEYWORDS, maxLength = MAX_TERM_LENGTH } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid(`${name} must be an array of strings`);
  if (value.length > max) throw invalid(`${name} must contain at most ${max} items`);
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw invalid(`${name} must contain only strings`);
    const text = cleanInline(raw);
    if (text === '') throw invalid(`${name} must not contain empty strings`);
    if (text.length > maxLength) {
      throw invalid(`${name} entries must be at most ${maxLength} characters`);
    }
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 群 URL                                                               */
/* ------------------------------------------------------------------ */

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw urlNotAllowed(`contains invalid URL escaping: ${raw}`);
  }
}

function assertFacebookUrl(raw, name) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalid(`${name} is required`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw urlNotAllowed(`${name} is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') throw urlNotAllowed(`${name} must use https`);
  if (url.username || url.password) throw urlNotAllowed(`${name} must not contain credentials`);
  const host = url.hostname.toLowerCase();
  if (!FACEBOOK_HOSTS.has(host)) throw urlNotAllowed(`${name} host not allowed: ${url.hostname}`);
  if (url.port && url.port !== '443') throw urlNotAllowed(`${name} port not allowed: ${url.port}`);
  return url;
}

/** 解析群地址：只接受 https://www.facebook.com/groups/<id>。 */
export function parseGroupUrl(raw) {
  const url = assertFacebookUrl(raw, 'groupUrls[]');
  const match = url.pathname.match(GROUP_PATH);
  if (!match) {
    throw urlNotAllowed(
      'groupUrls[] entries must look like https://www.facebook.com/groups/<id>',
    );
  }
  const groupId = decodeSegment(match[1]);
  if (!SLUG_PATTERN.test(groupId) || RESERVED_GROUP_IDS.has(groupId.toLowerCase())) {
    throw urlNotAllowed(`groupUrls[] entry is not a group URL: ${raw}`);
  }
  return { groupId, groupUrl: `https://www.facebook.com/groups/${groupId}` };
}

/** 黑名单条目可以是群 URL，也可以是裸 groupId。 */
function parseBlacklistEntry(raw) {
  const text = cleanInline(raw);
  if (text === '') throw invalid('blacklist must not contain empty entries');
  if (/^https?:\/\//i.test(text)) {
    const parsed = parseGroupUrl(text.replace(/^http:/i, 'https:'));
    return parsed;
  }
  if (!SLUG_PATTERN.test(text) || RESERVED_GROUP_IDS.has(text.toLowerCase())) {
    throw urlNotAllowed(`blacklist entry is not a group URL or group id: ${raw}`);
  }
  return { groupId: text, groupUrl: `https://www.facebook.com/groups/${text}` };
}

/* ------------------------------------------------------------------ */
/* 候选 / 命中词 / 隐私                                                  */
/* ------------------------------------------------------------------ */

function asCountryCode(value) {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z]{2}$/.test(text) ? text : null;
}

function normalizeMemberCount(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) return null;
  return Math.min(MEMBER_COUNT_MAX, number);
}

/** 从卡片文本解析成员数（1.2K members / 1.5万成员 / 1 234 membres）；不猜。 */
export function parseMemberCount(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const pattern = /(\d[\d\s.,]*?)\s*(k|m|b|mil|thousand|тыс\.?|千|万)?\s*(?:members?|membres?|miembros?|mitglieder|участник\w*|成员)/i;
  const match = pattern.exec(text);
  if (!match) return null;

  let raw = match[1].replace(/\s+/g, '');
  if (!raw) return null;
  const comma = raw.lastIndexOf(',');
  const dot = raw.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) {
    const decimal = comma > dot ? ',' : '.';
    const thousands = decimal === ',' ? '.' : ',';
    raw = raw.split(thousands).join('').replace(decimal, '.');
  } else if (comma >= 0 || dot >= 0) {
    const separator = comma >= 0 ? ',' : '.';
    const parts = raw.split(separator);
    if (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3) {
      raw = parts.join('');
    } else {
      raw = parts.join('.');
    }
  }

  const base = Number(raw);
  if (!Number.isFinite(base) || base < 0) return null;
  const unit = (match[2] || '').toLowerCase();
  let multiplier = 1;
  if (unit === 'k' || unit === 'thousand' || unit === 'тыс' || unit === 'тыс.' || unit === '千') multiplier = 1e3;
  else if (unit === 'm') multiplier = 1e6;
  else if (unit === 'b') multiplier = 1e9;
  else if (unit === 'mil') multiplier = 1e3;
  else if (unit === '万') multiplier = 1e4;

  const count = Math.round(base * multiplier);
  if (!Number.isFinite(count) || count < 0) return null;
  return Math.min(MEMBER_COUNT_MAX, count);
}

const KEYWORD_STOPWORDS = new Set([
  'for', 'in', 'of', 'the', 'and', 'a', 'an', 'to', 'de', 'la', 'el', 'en', 'y', 'e',
  'o', 'du', 'des', 'le', 'les', 'un', 'une', 'na', 'ya',
]);

function keywordTokens(keyword) {
  return cleanInline(keyword)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 2 && !KEYWORD_STOPWORDS.has(token));
}

function tokenPresent(haystack, token) {
  if (haystack.includes(token)) return true;
  if (token.endsWith('s') && haystack.includes(token.slice(0, -1))) return true;
  return haystack.includes(`${token}s`);
}

/**
 * 单个关键词是否命中文本：整句出现，或关键词 token 覆盖 ≥60%（至少 1 个）。
 * 只做可见文本匹配，不做翻译或扩展。
 */
export function keywordMatches(keyword, haystack) {
  const text = typeof haystack === 'string' ? haystack.toLowerCase() : '';
  const phrase = cleanInline(keyword).toLowerCase();
  if (!text || !phrase) return false;
  if (text.includes(phrase)) return true;
  const tokens = keywordTokens(keyword);
  if (tokens.length === 0) return false;
  const hits = tokens.filter((token) => tokenPresent(text, token)).length;
  return hits >= Math.max(1, Math.ceil(tokens.length * 0.6));
}

/** 返回实际命中的原始关键词（去重、保持顺序、最多 10 条）。 */
export function matchKeywords(text, keywords) {
  const out = [];
  for (const keyword of Array.isArray(keywords) ? keywords : []) {
    if (typeof keyword !== 'string' || out.length >= 10) continue;
    if (keywordMatches(keyword, text) && !out.includes(keyword)) out.push(keyword);
  }
  return out;
}

// 「Private group」只在作为独立标签出现时才算真正的隐私标记：
// 行首或紧跟在 ·/•/|/, 分隔符之后，且后面是分隔符或结尾。这样侧边栏/帮助文案里的
// "What is a private group?" 之类疑问句不会把公开群误判为私密群。
const PRIVATE_LABEL = /(?:^|[·•|,]\s*)private group(?=\s*(?:[·•|,]|$))|this group is private|私密群组|私有群组|groupe privé|grupo privado|закрытая группа/i;
const PUBLIC_LABEL = /public group|公开群组|公開群組|公开群|groupe public|grupo público|открытая группа/i;

/** 卡片/页面隐私：private / public / unknown。 */
export function parsePrivacy(text) {
  const value = typeof text === 'string' ? text : '';
  if (!value) return 'unknown';
  const isPrivate = PRIVATE_LABEL.test(value);
  const isPublic = PUBLIC_LABEL.test(value);
  if (isPrivate && !isPublic) return 'private';
  if (isPublic && !isPrivate) return 'public';
  if (isPrivate && isPublic) {
    // 同时出现时以最先出现的标签为准。
    const privateIndex = value.search(PRIVATE_LABEL);
    const publicIndex = value.search(PUBLIC_LABEL);
    return privateIndex >= 0 && (publicIndex < 0 || privateIndex < publicIndex)
      ? 'private'
      : 'public';
  }
  return 'unknown';
}

/**
 * 单个群候选归一。groupUrl 必须合法；字段抽不到为 null / []。
 * keywords 用于重新计算 matchedKeywords（不信任调用方传入的命中词）。
 */
export function normalizeCandidate(raw, { keywords = [], index = 0 } = {}) {
  if (!isPlainObject(raw)) throw invalid(`candidates[${index}] must be an object`);
  const source = raw.groupUrl ?? raw.targetUrl ?? raw.url;
  let parsed;
  try {
    parsed = parseGroupUrl(source);
  } catch (error) {
    if (error instanceof InputError && error.code === 'url_not_allowed') {
      throw new InputError('url_not_allowed', `candidates[${index}] is not a Facebook group URL: ${source}`);
    }
    throw error;
  }

  const name = stringOrNull(raw.name ?? raw.groupName, 120);
  const cardText = stringOrNull(raw.text ?? raw.cardText ?? raw.headline, 400) ?? '';
  const haystack = [name, cardText].filter(Boolean).join(' · ');
  const matched = matchKeywords(haystack, keywords);
  const privacy = parsePrivacy(
    [raw.privacy, cardText, raw.text, raw.cardText].filter(Boolean).join(' '),
  );
  const memberCount = normalizeMemberCount(raw.memberCount ?? raw.members ?? null)
    ?? parseMemberCount(haystack);
  const countryCode = asCountryCode(raw.countryCode);

  return {
    targetType: TARGET_TYPE,
    groupId: parsed.groupId,
    groupUrl: parsed.groupUrl,
    name,
    countryCode,
    memberCount,
    privacy,
    matchedKeywords: matched,
    source: raw.source === 'explicit' ? 'explicit' : 'search',
    cardText,
  };
}

/* ------------------------------------------------------------------ */
/* 配额                                                                 */
/* ------------------------------------------------------------------ */

function quotaSettings(raw, defaults, maxes, name) {
  const input = isPlainObject(raw) ? raw : {};
  // 硬上限是安全阀：可调低到 0（完全停用），超过上限按上限截断。
  return {
    dailyLimit: Math.min(maxes.daily, Math.max(0, asInteger(input.daily, defaults.daily, `${name}.daily`))),
    hourlyLimit: Math.min(maxes.hourly, Math.max(0, asInteger(input.hourly, defaults.hourly, `${name}.hourly`))),
  };
}

export function buildQuota({ quotaUsed = {}, dailyQuota = {}, hourlyQuota = {} } = {}) {
  const used = isPlainObject(quotaUsed) ? quotaUsed : {};
  const daily = isPlainObject(dailyQuota) ? dailyQuota : {};
  const hourly = isPlainObject(hourlyQuota) ? hourlyQuota : {};

  const joinGroup = quotaSettings(
    { daily: daily.joinGroup, hourly: hourly.joinGroup },
    { daily: JOIN_GROUP_DAILY_DEFAULT, hourly: JOIN_GROUP_HOURLY_DEFAULT },
    { daily: JOIN_GROUP_DAILY_MAX, hourly: JOIN_GROUP_HOURLY_MAX },
    'quota.joinGroup',
  );

  return {
    joinGroup: {
      dailyLimit: joinGroup.dailyLimit,
      hourlyLimit: joinGroup.hourlyLimit,
      dailyUsed: asNonNegativeInteger(
        used.joinGroupDaily ?? used.joinGroupDailyUsed, 0, 'quotaUsed.joinGroupDaily',
      ),
      hourlyUsed: asNonNegativeInteger(
        used.joinGroupHourly ?? used.joinGroupHourlyUsed, 0, 'quotaUsed.joinGroupHourly',
      ),
    },
  };
}

export function quotaKeyFor() {
  return 'joinGroup';
}

export function quotaAvailable(quota) {
  const slot = quota?.joinGroup;
  if (!slot) return false;
  return slot.dailyUsed < slot.dailyLimit && slot.hourlyUsed < slot.hourlyLimit;
}

/** 真正执行（或 dryRun 预演）一次加群前调用；返回 false 表示配额已满。 */
export function consumeQuota(quota) {
  if (!quotaAvailable(quota)) return false;
  const slot = quota.joinGroup;
  slot.dailyUsed += 1;
  slot.hourlyUsed += 1;
  return true;
}

export function serializeQuota(quota) {
  const slot = quota?.joinGroup ?? {};
  return {
    joinGroup: {
      dailyUsed: slot.dailyUsed ?? 0,
      dailyLimit: slot.dailyLimit ?? 0,
      hourlyUsed: slot.hourlyUsed ?? 0,
      hourlyLimit: slot.hourlyLimit ?? 0,
      dailyRemaining: Math.max(0, (slot.dailyLimit ?? 0) - (slot.dailyUsed ?? 0)),
      hourlyRemaining: Math.max(0, (slot.hourlyLimit ?? 0) - (slot.hourlyUsed ?? 0)),
    },
  };
}

/* ------------------------------------------------------------------ */
/* 可信配额状态                                                         */
/* ------------------------------------------------------------------ */

export const JOIN_STATE_VERSION = 1;
export const JOIN_STATE_RETAIN_DAYS = 14;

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

export function emptyJoinState(now = new Date()) {
  return {
    version: JOIN_STATE_VERSION,
    days: { [dayKey(now)]: { joinGroup: 0 } },
    hours: {},
  };
}

export function normalizeJoinState(raw, now = new Date()) {
  const input = isPlainObject(raw) ? raw : {};
  const base = now instanceof Date ? now : new Date(now);
  const today = dayKey(base);
  const minDay = dayKey(new Date(base.getTime() - JOIN_STATE_RETAIN_DAYS * DAY_MS));
  const days = {};
  if (isPlainObject(input.days)) {
    for (const [key, counts] of Object.entries(input.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || key < minDay) continue;
      const item = isPlainObject(counts) ? counts : {};
      days[key] = {
        joinGroup: asNonNegativeInteger(item.joinGroup, 0, 'state.joinGroup'),
      };
    }
  }
  days[today] ??= { joinGroup: 0 };
  const hours = {};
  if (isPlainObject(input.hours)) {
    for (const [key, counts] of Object.entries(input.hours)) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key) || key.slice(0, 10) < minDay) continue;
      const item = isPlainObject(counts) ? counts : {};
      hours[key] = {
        joinGroup: asNonNegativeInteger(item.joinGroup, 0, 'state.hourly.joinGroup'),
      };
    }
  }
  return { version: JOIN_STATE_VERSION, days, hours };
}

/** 持久化计数永远压过调用方带入的 quotaUsed（取 max）。 */
export function mergeJoinStates(persisted, caller, now = new Date()) {
  const left = normalizeJoinState(persisted, now);
  const right = normalizeJoinState(caller, now);
  const days = {};
  for (const key of new Set([...Object.keys(left.days), ...Object.keys(right.days)])) {
    const a = left.days[key]?.joinGroup ?? 0;
    const b = right.days[key]?.joinGroup ?? 0;
    days[key] = { joinGroup: Math.max(a, b) };
  }
  const hours = {};
  for (const key of new Set([...Object.keys(left.hours), ...Object.keys(right.hours)])) {
    const a = left.hours[key]?.joinGroup ?? 0;
    const b = right.hours[key]?.joinGroup ?? 0;
    hours[key] = { joinGroup: Math.max(a, b) };
  }
  return { version: JOIN_STATE_VERSION, days, hours };
}

export function quotaUsedFromState(state, now = new Date()) {
  const normalized = normalizeJoinState(state, now);
  const day = normalized.days[dayKey(now)]?.joinGroup ?? 0;
  const hour = normalized.hours[hourKey(now)]?.joinGroup ?? 0;
  return { joinGroupDaily: day, joinGroupHourly: hour };
}

export function bumpJoinState(state, now = new Date()) {
  const target = normalizeJoinState(state, now);
  const day = dayKey(now);
  const hour = hourKey(now);
  target.days[day] ??= { joinGroup: 0 };
  target.hours[hour] ??= { joinGroup: 0 };
  target.days[day].joinGroup = asNonNegativeInteger(target.days[day].joinGroup, 0, 'state.day') + 1;
  target.hours[hour].joinGroup = asNonNegativeInteger(target.hours[hour].joinGroup, 0, 'state.hour') + 1;
  return target;
}

/* ------------------------------------------------------------------ */
/* 台账                                                                 */
/* ------------------------------------------------------------------ */

// ops.social_action.status 只接受这五个值。
const LEDGER_STATUS = Object.freeze({
  observed: 'observed',
  planned: 'planned',
  done: 'done',
  failed: 'failed',
  skipped: 'skipped',
  joined: 'done',
  pending_approval: 'done',
  requires_questions: 'skipped',
  private: 'skipped',
  already_member: 'skipped',
  blocked: 'failed',
  not_joined: 'skipped',
  performed: 'done',
  unknown: 'failed',
  dry_run: 'planned',
});

export function normalizeLedgerStatus(status) {
  const value = stringOrNull(status)?.toLowerCase();
  return LEDGER_STATUS[value] ?? 'failed';
}

export function normalizeLedger(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid('ledger must be an array');
  if (raw.length > LEDGER_LIMIT) throw invalid(`ledger must contain at most ${LEDGER_LIMIT} items`);
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const ledger = isPlainObject(item.ledger) ? item.ledger : {};
    const action = stringOrNull(item.action, 40);
    const target = stringOrNull(item.target ?? ledger.groupId, 200);
    const url = stringOrNull(item.url ?? ledger.targetUrl, 500);
    if (!target && !url) continue;
    out.push({
      action,
      status: stringOrNull(item.status, 40),
      target,
      url,
      groupId: stringOrNull(ledger.groupId ?? item.groupId, 200),
      groupUrl: stringOrNull(ledger.targetUrl ?? item.groupUrl, 500),
      at: stringOrNull(item.at, 40),
    });
  }
  return out;
}

function ledgerKeys(entry) {
  const keys = new Set();
  for (const value of [entry.target, entry.url, entry.groupId, entry.groupUrl]) {
    if (!value) continue;
    keys.add(value);
    if (/^https?:\/\//i.test(value)) {
      try {
        const parsed = parseGroupUrl(value);
        keys.add(parsed.groupId);
        keys.add(parsed.groupUrl);
      } catch {
        // 非法历史 URL 直接忽略。
      }
    } else if (SLUG_PATTERN.test(value)) {
      keys.add(value);
      keys.add(`https://www.facebook.com/groups/${value}`);
    }
  }
  return keys;
}

function candidateKeys(candidate) {
  const keys = new Set([candidate.groupId, candidate.groupUrl]);
  return keys;
}

function recentLedgerMatch(entry, keys, now, lookbackDays) {
  if (entry.action && entry.action !== JOIN_ACTION && entry.action !== 'friend_request') return false;
  // planned/skipped 不阻止本次；done/failed/unknown 都可能已经产生副作用。
  if (!['performed', 'done', 'unknown', 'failed', 'joined', 'pending_approval'].includes(entry.status)) {
    return false;
  }
  if (entry.at) {
    const at = new Date(entry.at);
    if (!Number.isNaN(at.getTime())) {
      if (now.getTime() - at.getTime() > lookbackDays * DAY_MS) return false;
      if (at.getTime() > now.getTime() + DAY_MS) return false;
    }
  }
  const entryKeys = ledgerKeys(entry);
  for (const key of entryKeys) {
    if (keys.has(key)) return true;
  }
  return false;
}

export function findRecentLedger(
  ledger,
  { candidate, now = new Date(), lookbackDays = DEDUP_LOOKBACK_DAYS_DEFAULT },
) {
  const keys = candidateKeys(candidate);
  for (const entry of Array.isArray(ledger) ? ledger : []) {
    if (recentLedgerMatch(entry, keys, now, lookbackDays)) return entry;
  }
  return null;
}

/**
 * 服务端可消费的台账条目：
 *   {action:"join_group", scope:"group", status, target, url, at,
 *    ledger:{targetType:"group", targetUrl, groupId, groupName, result}}
 * status 映射到 ops.social_action 允许值（joined/pending→done，其余未执行→skipped）。
 */
export function ledgerEntry({
  action = JOIN_ACTION,
  groupId = null,
  groupUrl = null,
  groupName = null,
  result = null,
  status = null,
  at = null,
} = {}) {
  return {
    action,
    scope: TARGET_TYPE,
    status: normalizeLedgerStatus(status ?? result),
    target: groupId ?? null,
    url: groupUrl ?? null,
    at: at ?? new Date().toISOString(),
    ledger: {
      targetType: TARGET_TYPE,
      targetUrl: groupUrl ?? null,
      groupId: groupId ?? null,
      groupName: groupName ?? null,
      result: result ?? null,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 计划                                                                 */
/* ------------------------------------------------------------------ */

function decision(candidate, result, statusReason) {
  return { candidate, result, statusReason };
}

/**
 * 自动加入规则（§2.10.4，纯函数，不访问浏览器）：
 *   1. 去重（groupId / groupUrl）；
 *   2. 黑名单 -> not_joined + blacklisted；
 *   3. autoJoin=false -> not_joined + auto_join_disabled；
 *   4. 关键词未命中 -> not_joined + keyword_miss（只对 keywords 发现的群生效；
 *      显式 groupUrls 视为运营已选定，不做关键词门槛）；
 *   5. 真正私密群 -> private + private_group；
 *   6. 近 lookbackDays 已有加入台账 -> not_joined + recent_ledger_action；
 *   7. 超过 maxJoins -> not_joined + max_joins_reached；
 *   8. 其余进入 planned（执行时再按页面结果落 joined/pending/…）。
 *
 * 配额不在这里消耗；dryRun 预演与实际执行都在 execute 里按顺序扣减。
 */
export function planJoinGroups({
  candidates = [],
  keywords = [],
  autoJoin = true,
  maxJoins = MAX_JOINS_DEFAULT,
  blacklist = [],
  ledger = [],
  now = new Date(),
  lookbackDays = DEDUP_LOOKBACK_DAYS_DEFAULT,
} = {}) {
  const decisions = [];
  const planned = [];
  const blacklistIds = new Set(
    (Array.isArray(blacklist) ? blacklist : []).flatMap((entry) => [
      entry.groupId, entry.groupUrl,
    ]),
  );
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
    if (duplicate) continue;
    for (const key of keys) seen.add(key);

    if (blacklistIds.has(candidate.groupId) || blacklistIds.has(candidate.groupUrl)) {
      decisions.push(decision(candidate, 'not_joined', 'blacklisted'));
      continue;
    }
    if (!autoJoin) {
      decisions.push(decision(candidate, 'not_joined', 'auto_join_disabled'));
      continue;
    }
    if (
      keywords.length > 0
      && candidate.source === 'search'
      && candidate.matchedKeywords.length === 0
    ) {
      decisions.push(decision(candidate, 'not_joined', 'keyword_miss'));
      continue;
    }
    if (candidate.privacy === 'private') {
      decisions.push(decision(candidate, 'private', 'private_group'));
      continue;
    }
    if (findRecentLedger(ledger, { candidate, now, lookbackDays })) {
      decisions.push(decision(candidate, 'not_joined', 'recent_ledger_action'));
      continue;
    }
    if (planned.length >= maxJoins) {
      decisions.push(decision(candidate, 'not_joined', 'max_joins_reached'));
      continue;
    }
    planned.push(candidate);
    decisions.push(decision(candidate, null, null));
  }

  return { planned, decisions };
}

/* ------------------------------------------------------------------ */
/* 风控 / 间隔                                                          */
/* ------------------------------------------------------------------ */

const RISK_CONTROL_PATTERNS = Object.freeze([
  /you(?:'| a)re temporarily (?:blocked|restricted|limited)/i,
  /you(?:'| a)re (?:joining|requesting to join) (?:groups? )?too (?:fast|frequently|often)/i,
  /we limit how often you can (?:join groups|request to join|join)/i,
  /you(?:'| a)re (?:unable|not able) to (?:join|request to join) (?:this group )?(?:right now|at this time)/i,
  /this action (?:was )?blocked/i,
  /something went wrong\. please try again later/i,
  /you(?:'| a)ve reached (?:the|your) limit/i,
  /你的账号?暂时被限制/,
  /你(?:暂时|已被)?被?限制(?:加入群组|加群)/,
  /(?:加入群组|加群|申请加入)(?:过于|太)频繁/,
  /操作过于频繁/,
  /暂时无法(?:加入群组|加群|申请加入)/,
  /vous êtes temporairement (?:bloqué|limité|restreint)/i,
  /vous (?:rejoignez|demandez à rejoindre) (?:des )?groupes? trop (?:rapidement|souvent)/i,
  /nous limitons la fréquence/i,
  /(?:has sido|estás) (?:temporalmente )?(?:bloqueado|limitado|restringido)/i,
  /estás (?:uniéndote|solicitando unirte) (?:a )?grupos? demasiado (?:rápido|seguido)/i,
  /limitamos la frecuencia/i,
  /вы временно (?:заблокированы|ограничены)/i,
  /вы (?:вступаете|присоединяетесь) (?:в группы )?слишком часто/i,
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

export function selectRiskNoticeText({ alertText = '', bodyText = '', hasMain = true } = {}) {
  const alerts = typeof alertText === 'string' ? alertText.trim() : '';
  if (alerts !== '') return alerts.slice(0, 4000);
  if (hasMain) return '';
  return typeof bodyText === 'string' ? bodyText.slice(0, 4000) : '';
}

/** 随机间隔 30–90 秒（含两端）。测试可注入 random。 */
export function nextJoinDelayMs(random = Math.random) {
  const [min, max] = [JOIN_INTERVAL_MIN_MS, JOIN_INTERVAL_MAX_MS];
  const raw = Number(random());
  const ratio = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0.5;
  return min + Math.floor(ratio * (max - min + 1));
}

/* ------------------------------------------------------------------ */
/* 参数归一                                                             */
/* ------------------------------------------------------------------ */

/**
 * 入参：
 *   groupUrls     显式群 URL（https://www.facebook.com/groups/<id>），最多 50
 *   keywords      搜索关键词（先发现再加），最多 20；显式 groupUrls 与 keywords 可同时给
 *   maxJoins      本轮最多尝试加入多少个，1..10，默认 10
 *   autoJoin      全局开关，默认 true；false 时全部记 not_joined + auto_join_disabled
 *   dryRun        默认 true，只做计划不点按钮
 *   maxGroups     关键词发现时最多保留多少个群候选，默认 50
 *   blacklist     运营黑名单（群 URL 或 groupId），命中不加入
 *   ledger        近期 social_action 台账，用于 lookbackDays 去重
 *   quotaUsed / dailyQuota / hourlyQuota  配额（只能调低）
 * groupUrls / keywords 至少给一个。
 */
export function normalizeParams(raw) {
  const input = isPlainObject(raw) ? raw : {};
  if (input.statePath !== undefined && input.statePath !== null && input.statePath !== '') {
    throw invalid('statePath is not accepted; quota state is persisted under the runner artifact dir');
  }

  const groupUrls = [];
  if (input.groupUrls !== undefined && input.groupUrls !== null && !Array.isArray(input.groupUrls)) {
    throw invalid('groupUrls must be an array of Facebook group URLs');
  }
  const rawUrls = Array.isArray(input.groupUrls) ? input.groupUrls : [];
  if (rawUrls.length > MAX_GROUP_URLS) {
    throw invalid(`groupUrls must contain at most ${MAX_GROUP_URLS} entries`);
  }
  const seenUrls = new Set();
  for (const entry of rawUrls) {
    const parsed = parseGroupUrl(entry);
    if (seenUrls.has(parsed.groupUrl)) continue;
    seenUrls.add(parsed.groupUrl);
    groupUrls.push(parsed.groupUrl);
  }

  const keywords = asStringList(input.keywords, 'keywords', { max: MAX_KEYWORDS });
  if (groupUrls.length === 0 && keywords.length === 0) {
    throw invalid('at least one of groupUrls / keywords is required');
  }

  const blacklist = [];
  if (input.blacklist !== undefined && input.blacklist !== null) {
    if (!Array.isArray(input.blacklist)) throw invalid('blacklist must be an array');
    for (const entry of input.blacklist) {
      if (typeof entry !== 'string') throw invalid('blacklist must contain only strings');
      blacklist.push(parseBlacklistEntry(entry));
    }
  }

  const maxJoins = asBoundedInteger(
    input.maxJoins, MAX_JOINS_DEFAULT, MAX_JOINS_MIN, MAX_JOINS_MAX, 'maxJoins',
  );
  const maxGroups = asBoundedInteger(
    input.maxGroups, MAX_GROUPS_DEFAULT, 1, MAX_GROUPS, 'maxGroups',
  );
  const lookbackDays = asBoundedInteger(
    input.lookbackDays, DEDUP_LOOKBACK_DAYS_DEFAULT,
    DEDUP_LOOKBACK_DAYS_MIN, DEDUP_LOOKBACK_DAYS_MAX, 'lookbackDays',
  );
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  return {
    groupUrls,
    keywords,
    blacklist,
    maxJoins,
    maxGroups,
    lookbackDays,
    quota: buildQuota({
      quotaUsed: input.quotaUsed,
      dailyQuota: input.dailyQuota,
      hourlyQuota: input.hourlyQuota,
    }),
    ledger: normalizeLedger(input.ledger),
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    autoJoin: asBoolean(input.autoJoin, true, 'autoJoin'),
    accountRef: asAccountRef(input.accountRef),
    headless: asBoolean(input.headless, false, 'headless'),
    timeoutMs,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: asOptionalAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

/** 留给浏览器关闭与结果序列化的时间。 */
export const DEADLINE_RESERVE_MS = 15000;

export function computeDeadline(startedAt, requestedMs, ctxTimeoutMs = null, reserveMs = DEADLINE_RESERVE_MS) {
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
/* 结果                                                                 */
/* ------------------------------------------------------------------ */

function normalizeGroupRecord(raw) {
  const item = isPlainObject(raw) ? raw : {};
  const candidate = isPlainObject(item.candidate) ? item.candidate : item;
  const result = JOIN_RESULTS.includes(item.result) ? item.result : null;
  return {
    targetType: TARGET_TYPE,
    groupId: stringOrNull(candidate.groupId, 200),
    groupUrl: stringOrNull(candidate.groupUrl, 500),
    name: stringOrNull(candidate.name, 120),
    countryCode: asCountryCode(candidate.countryCode),
    memberCount: normalizeMemberCount(candidate.memberCount),
    privacy: ['public', 'private', 'unknown'].includes(candidate.privacy)
      ? candidate.privacy
      : 'unknown',
    matchedKeywords: Array.isArray(candidate.matchedKeywords)
      ? candidate.matchedKeywords.slice(0, 10)
      : [],
    result,
    statusReason: stringOrNull(item.statusReason, 80),
    joinedAt: result === 'joined' ? stringOrNull(item.joinedAt, 40) : null,
  };
}

function normalizePlanned(raw) {
  const item = isPlainObject(raw) ? raw : {};
  return {
    groupId: stringOrNull(item.groupId, 200),
    groupUrl: stringOrNull(item.groupUrl, 500),
    name: stringOrNull(item.name, 120),
    memberCount: normalizeMemberCount(item.memberCount),
    matchedKeywords: Array.isArray(item.matchedKeywords) ? item.matchedKeywords.slice(0, 10) : [],
    privacy: ['public', 'private', 'unknown'].includes(item.privacy) ? item.privacy : 'unknown',
  };
}

/**
 * 输出固定形状：
 *   {site, dryRun, autoJoin, accountRef, quota, counts, planned, groups,
 *    actions, state, quotaScope, warnings, stateSaveError, tookMs}
 * groups 为所有被发现/显式给出的群记录（发现即记录），result 为最终结果或计划态。
 * actions 为 social_action 台账，action=join_group，ledger 带群目标与结果。
 */
export function buildJoinResult({
  dryRun = true,
  autoJoin = true,
  accountRef = DEFAULT_ACCOUNT_REF,
  quota,
  state = null,
  quotaScope = 'per_run',
  warnings = [],
  planned = [],
  groups = [],
  actions = [],
  tookMs = 0,
} = {}) {
  const records = (Array.isArray(groups) ? groups : []).map(normalizeGroupRecord);
  const counts = {
    joined: 0,
    pending_approval: 0,
    requires_questions: 0,
    private: 0,
    already_member: 0,
    blocked: 0,
    not_joined: 0,
    planned: 0,
  };
  for (const record of records) {
    if (record.result && record.result in counts) counts[record.result] += 1;
  }
  counts.planned = Array.isArray(planned) ? planned.length : 0;

  return {
    site: SITE,
    dryRun: Boolean(dryRun),
    autoJoin: Boolean(autoJoin),
    accountRef,
    quota: serializeQuota(quota),
    counts,
    planned: (Array.isArray(planned) ? planned : []).map(normalizePlanned),
    groups: records,
    actions: (Array.isArray(actions) ? actions : []).map((entry) => ledgerEntry(entry)),
    state: state && typeof state === 'object' ? state : emptyJoinState(),
    quotaScope: quotaScope === 'server' ? 'server' : 'per_run',
    warnings: (Array.isArray(warnings) ? warnings : []).map((item) => stringOrNull(item)).filter(Boolean),
    stateSaveError: null,
    tookMs: Number.isFinite(Number(tookMs)) ? Math.max(0, Math.round(Number(tookMs))) : 0,
  };
}
