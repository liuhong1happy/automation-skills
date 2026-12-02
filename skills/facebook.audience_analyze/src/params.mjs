// facebook.audience_analyze 的纯函数层：
//   - normalizeParams                 参数默认值与边界
//   - parseFacebookTime / isWithinWindow  时间窗过滤
//   - classifyPerson                  词典加权画像（dealer / importer / procurement / buyer_intent）
//   - parseProfileLink / parsePostPermalink / filterProfileLinks  链接归一
//   - buildListUrl                    关注/好友列表地址
//   - buildAnalysisResult             输出形状固定化（确定性、限量）
//
// 这里不 import 浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import path from 'node:path';

export const SKILL_ID = 'facebook.audience_analyze';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const X_DAYS_DEFAULT = 30;
export const X_DAYS_MIN = 1;
export const X_DAYS_MAX = 180;

export const MAX_PEOPLE_DEFAULT = 200;
// §2.9.3: the suggested list is algorithmically generated and usually short, so
// its default cap is smaller than following/friends.
export const MAX_PEOPLE_SUGGESTED_DEFAULT = 100;
export const MAX_PEOPLE_MIN = 1;
export const MAX_PEOPLE_MAX = 500;

export const MIN_CONFIDENCE_DEFAULT = 0.6;
export const MIN_CONFIDENCE_MIN = 0;
export const MIN_CONFIDENCE_MAX = 1;

export const TIMEOUT_DEFAULT = 900000;
export const TIMEOUT_MIN = 60000;
// Must not exceed the sidecar's outer execution cap (runs.mjs MAX_TIMEOUT_MS
// = 1,800,000 ms). A larger manifest value would be silently clamped.
export const TIMEOUT_MAX = 1800000;

/** 单次输出最多保留的条目，避免异常页面把结果撑爆。 */
export const PEOPLE_LIMIT = 500;
export const SIGNALS_PER_PERSON = 5;
export const POSTS_PER_PERSON = 30;
export const SKIPPED_LIMIT = 200;
export const ACTIONS_PER_PERSON = 10;
/** no_signal 候选人交给服务端 AI 复核的数量上限；每人只带 3 条帖子。 */
export const REVIEW_LIMIT = 50;
/** 任务下发的黑名单入口上限；服务端按公司维护，单次注入不会超过这个量级。 */
export const BLACKLIST_LIMIT = 500;

export const SOURCES = Object.freeze(['following', 'friends', 'both', 'suggested']);
// dealer = 车商/经销商；exporter = 中国二手车出口商（供货方）；
// procurement = 明确以采购/寻源身份出现的 B 端（sourcing / procurement / buyer for…）。
export const LEAD_TYPES = Object.freeze(['dealer', 'exporter', 'importer', 'procurement', 'buyer_intent']);

/** 推荐人员：共同好友数阈值，0 表示不过滤。 */
export const MIN_MUTUAL_FRIENDS_DEFAULT = 0;
export const MIN_MUTUAL_FRIENDS_MIN = 0;
export const MIN_MUTUAL_FRIENDS_MAX = 100;
/** excludeExisting 收集关注/好友名单时的上限，避免为去重把全量名单滚完。 */
export const EXISTING_AUDIENCE_LIMIT = 2000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** 允许少量时钟偏差 / 时区误差的未来时间。 */
const FUTURE_TOLERANCE_MS = 60 * 60 * 1000;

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

export function cleanInline(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/​/g, '').replace(/\s+/g, ' ').trim();
}

const CHINESE_SCRIPT = /[\u4e00-\u9fff]/;
const CHINA_MARKERS = /\b(?:china|prc|guangzhou|shenzhen|qingdao|shanghai|tianjin|ningbo|xiamen|zhengzhou|chengdu|yiwu)\b|中国|广州|深圳|青岛|上海|天津|宁波|厦门|郑州|成都|义乌/i;
const EXPORT_MARKERS = /\b(?:export(?:er|ers|ing|s)?|used\s*cars?|second[-\s]?hand\s*cars?)\b|出口|二手车/i;

/**
 * 中国二手车出口车商（主页/公司）识别，用于**豁免黑名单**：
 * 这些主页是挖评论客户的重要入口，即使本轮没判成画像也不能被拉黑。
 * 判定宽松一点（中文内容、中国城市 + 出口/二手车词、国家 CN 任一命中），
 * 宁可少拉黑，也不要把出口商入口清掉。
 */
export function looksLikeChinaExporter({ countryCode = '', texts = [] } = {}) {
  if (String(countryCode || '').trim().toUpperCase() === 'CN') return true;
  const body = (Array.isArray(texts) ? texts : [texts]).filter(Boolean).join('\n');
  if (!body) return false;
  if (CHINESE_SCRIPT.test(body)) return true;
  return CHINA_MARKERS.test(body) && EXPORT_MARKERS.test(body);
}

/* ------------------------------------------------------------------ */
/* 推荐人员卡片（source=suggested）                                     */
/* ------------------------------------------------------------------ */

// 「People you may know」/「Suggested for you」卡片上的共同好友文案。
// 多语言都要认，且只取卡片里明确写出的数字；没有数字就当 0（不猜）。
const MUTUAL_FRIENDS_PATTERNS = Object.freeze([
  /\b(\d{1,4})\s+(?:other\s+)?mutual\s+friends?\b/i,
  /\b(\d{1,4})\s+friends?\s+in\s+common\b/i,
  /\b(\d{1,4})\s+(?:amis?|amies?)\s+en\s+commun\b/i,
  /\b(\d{1,4})\s+amigos?\s+en\s+com[uú]n\b/i,
  /\b(\d{1,4})\s+общих\s+друзей\b/i,
  /(\d{1,4})\s*(?:个|位|名)?\s*共同好友/,
  /(?:共同好友|好友推荐)\s*(\d{1,4})/,
]);

/** 从推荐卡片文本解析共同好友数；解析不到返回 0。 */
export function parseMutualFriends(rawText) {
  const text = cleanInline(rawText);
  if (!text) return 0;
  for (const pattern of MUTUAL_FRIENDS_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const count = Number(match[1]);
    if (Number.isFinite(count) && count >= 0) return Math.min(9999, Math.round(count));
  }
  return 0;
}

/** signals[] 里的共同好友证据（需求 §2.9.3）。 */
export function mutualFriendsSignal(count) {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= 0) return null;
  return { type: 'mutual_friends', text: `${Math.round(n)} mutual friends`, url: null, postedAt: null };
}

const SUGGESTED_PAGE_MARKERS = /\b(?:public\s+page|page|business|company|dealership|showroom|car\s+lot|auto\s+yard|agency|store|shop)\b|公共主页|主页|公司|商家|门店|车行/i;
const SUGGESTED_PAGE_ACTION = /(?:^|[\s|·])(?:like|follow)(?:$|[\s|·])/i;
const SUGGESTED_PERSON_ACTION = /\b(?:add friend|add friends)\b|加好友/i;

/**
 * 推荐卡片是个人还是公共主页：有「加好友」按钮一律按个人；
 * 有 Like/Follow 按钮且带 Page/公司/车行等类别词时按主页。
 * Facebook 的 URL 无法可靠区分两者，这里只做卡片文本的 best-effort 判断。
 */
export function suggestedProfileType(rawText) {
  const text = cleanInline(rawText);
  if (!text) return 'person';
  if (SUGGESTED_PERSON_ACTION.test(text)) return 'person';
  if (SUGGESTED_PAGE_MARKERS.test(text) && SUGGESTED_PAGE_ACTION.test(text)) return 'page';
  if (/\bpublic\s+page\b|公共主页/i.test(text)) return 'page';
  return 'person';
}

export function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/​/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stringOrNull(value) {
  const text = cleanInline(typeof value === 'number' ? String(value) : value);
  return text === '' ? null : text;
}

function asInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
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

/**
 * 参数归一：
 *   source                following / friends / both / suggested，默认 following
 *   xDays                 默认 30，1..180
 *   maxPeople             默认 200（source=suggested 时默认 100），1..500
 *   minConfidence         默认 0.6，0..1（服务端还会再按 0.6 过滤入线索）
 *   minMutualFriends      suggested 专用：共同好友数下限，默认 0，0..100
 *   includeSuggestedPages suggested 专用：是否分析推荐主页，默认 false
 *   excludeExisting       suggested 专用：跳过已在关注/好友名单中的 uid，默认 true
 *   dryRun                默认 true（P0 只出报告，不建线索）
 *   accountRef            默认 facebook-main
 *   headless              默认 false（Facebook 有头更稳定）
 *   timeoutMs             默认 900000，60000..1800000（sidecar 外层上限）
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let accountRef = DEFAULT_ACCOUNT_REF;
  if (input.accountRef !== undefined && input.accountRef !== null) {
    if (typeof input.accountRef !== 'string' || input.accountRef.trim() === '') {
      throw invalid('accountRef must be a non-empty string');
    }
    accountRef = input.accountRef.trim();
    if (!/^(?=.*[A-Za-z0-9])[A-Za-z0-9._-]{1,64}$/.test(accountRef)) {
      throw invalid('accountRef must match [A-Za-z0-9._-]{1,64} and contain a letter or digit');
    }
  }

  let source = 'following';
  if (input.source !== undefined && input.source !== null) {
    source = String(input.source).trim().toLowerCase();
    if (!SOURCES.includes(source)) {
      throw invalid('source must be one of following / friends / both / suggested');
    }
  }

  const xDays = asBoundedInteger(input.xDays, X_DAYS_DEFAULT, X_DAYS_MIN, X_DAYS_MAX, 'xDays');
  const maxPeopleDefault = source === 'suggested' ? MAX_PEOPLE_SUGGESTED_DEFAULT : MAX_PEOPLE_DEFAULT;
  const maxPeople = asBoundedInteger(
    input.maxPeople, maxPeopleDefault, MAX_PEOPLE_MIN, MAX_PEOPLE_MAX, 'maxPeople',
  );
  const minConfidence = asBoundedNumber(
    input.minConfidence,
    MIN_CONFIDENCE_DEFAULT,
    MIN_CONFIDENCE_MIN,
    MIN_CONFIDENCE_MAX,
    'minConfidence',
  );
  const minMutualFriends = asBoundedInteger(
    input.minMutualFriends,
    MIN_MUTUAL_FRIENDS_DEFAULT,
    MIN_MUTUAL_FRIENDS_MIN,
    MIN_MUTUAL_FRIENDS_MAX,
    'minMutualFriends',
  );
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );
  const blacklistUrls = normalizeBlacklistUrls(input.blacklistUrls);

  return {
    accountRef,
    source,
    xDays,
    maxPeople,
    minConfidence,
    minMutualFriends,
    blacklistUrls,
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    resetLocalCache: asBoolean(input.resetLocalCache, false, 'resetLocalCache'),
    headless: asBoolean(input.headless, false, 'headless'),
    includeSuggestedPages: asBoolean(input.includeSuggestedPages, false, 'includeSuggestedPages'),
    excludeExisting: asBoolean(input.excludeExisting, true, 'excludeExisting'),
    timeoutMs,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

/**
 * 黑名单入口：只接受 facebook.com 个人主页 URL，归一成 profile link 后去重。
 * 群组/公共主页等无法匹配的条目直接忽略（市场扫描的黑名单也会一并注入）。
 */
export function normalizeBlacklistUrls(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw invalid('blacklistUrls must be an array of facebook.com profile URLs');
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const parsed = parseProfileLink(item);
    if (parsed && !out.includes(parsed.profileUrl)) out.push(parsed.profileUrl);
    if (out.length >= BLACKLIST_LIMIT) break;
  }
  return out;
}

/** 留给浏览器关闭、结果序列化与 sidecar 上报的时间。 */
export const DEADLINE_RESERVE_MS = 20000;

/**
 * 计算真正可用的工作截止时间：
 *   min(任务参数 timeoutMs, runner 注入的 ctx.timeoutMs) - 清理预留。
 * 外部预算很小时压缩预留，保证至少 1s 工作窗口，同时不超过外部预算。
 */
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
  const work = Math.max(0, budget - effectiveReserve);
  return (Number.isFinite(start) ? start : Date.now()) + work;
}

/* ------------------------------------------------------------------ */
/* 时间窗                                                              */
/* ------------------------------------------------------------------ */

const UNIT_MS = Object.freeze({
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  秒: 1000,
  m: 60 * 1000,
  min: 60 * 1000,
  mins: 60 * 1000,
  minute: 60 * 1000,
  minutes: 60 * 1000,
  分钟: 60 * 1000,
  分: 60 * 1000,
  h: 60 * 60 * 1000,
  hr: 60 * 60 * 1000,
  hrs: 60 * 60 * 1000,
  hour: 60 * 60 * 1000,
  hours: 60 * 60 * 1000,
  小时: 60 * 60 * 1000,
  d: DAY_MS,
  day: DAY_MS,
  days: DAY_MS,
  天: DAY_MS,
  日: DAY_MS,
  w: 7 * DAY_MS,
  week: 7 * DAY_MS,
  weeks: 7 * DAY_MS,
  周: 7 * DAY_MS,
  星期: 7 * DAY_MS,
  mo: 30 * DAY_MS,
  mos: 30 * DAY_MS,
  month: 30 * DAY_MS,
  months: 30 * DAY_MS,
  个月: 30 * DAY_MS,
  y: 365 * DAY_MS,
  yr: 365 * DAY_MS,
  yrs: 365 * DAY_MS,
  year: 365 * DAY_MS,
  years: 365 * DAY_MS,
  年: 365 * DAY_MS,
});

const WEEKDAYS = Object.freeze({
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
  thursday: 4, friday: 5, saturday: 6,
});

const MONTHS = Object.freeze({
  january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2,
  april: 3, apr: 3, may: 4, june: 5, jun: 5, july: 6, jul: 6,
  august: 7, aug: 7, september: 8, sep: 8, sept: 8, october: 9, oct: 9,
  november: 10, nov: 10, december: 11, dec: 11,
});

function unitMs(unit) {
  return UNIT_MS[String(unit || '').toLowerCase()] ?? null;
}

function monthDayDate(base, monthIndex, day, year = null) {
  if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const resolvedYear = year ?? base.getUTCFullYear();
  let date = new Date(Date.UTC(resolvedYear, monthIndex, day, 12));
  if (Number.isNaN(date.getTime()) || date.getUTCMonth() !== monthIndex) return null;
  if (year === null && date.getTime() > base.getTime() + DAY_MS) {
    date = new Date(Date.UTC(resolvedYear - 1, monthIndex, day, 12));
  }
  return date;
}

/**
 * 解析 Facebook 时间文本：ISO、相对时间（3 hrs ago / 2天前）、Yesterday、
 * 星期几、D Month / Month D。解析不了返回 null，调用方不得据此臆测时间。
 */
export function parseFacebookTime(raw, now = new Date()) {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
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
  if (/^(?:just now|now|刚刚|刚刚发布|片刻前)$/.test(lower)) {
    return new Date(base.getTime());
  }
  if (/^(?:yesterday|昨天)(?:\s|$)/.test(lower)) {
    return new Date(base.getTime() - DAY_MS);
  }

  const cjk = lower.match(/(\d+)\s*(秒|分钟|分|小时|天|日|周|星期|个月|年)\s*前/);
  if (cjk) {
    const ms = unitMs(cjk[2]);
    if (ms !== null) return new Date(base.getTime() - Number(cjk[1]) * ms);
  }
  // 新版时间线给的 aria-label 常常是「2天」「21分钟」而不是「2天前」；
  // 只接受整串就是相对时间的情况，避免把「2026年…」当成 2026 年前。
  const cjkBare = lower.match(/^(\d+)\s*(秒|分钟|分|小时|天|日|周|星期|个月)$/);
  if (cjkBare) {
    const ms = unitMs(cjkBare[2]);
    if (ms !== null) return new Date(base.getTime() - Number(cjkBare[1]) * ms);
  }

  const english = lower.match(
    /^(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|months?|mos?|years?|yrs?|y)\s*(?:ago)?$/,
  );
  if (english) {
    const ms = unitMs(english[2]);
    if (ms !== null) return new Date(base.getTime() - Number(english[1]) * ms);
  }

  const embedded = lower.match(
    /(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago/,
  );
  if (embedded) {
    const ms = unitMs(embedded[2]);
    if (ms !== null) return new Date(base.getTime() - Number(embedded[1]) * ms);
  }

  const monthPattern = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
  const dayFirst = lower.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthPattern})\\b(?:,?\\s*(\\d{4}))?`));
  const monthFirst = dayFirst ? null : lower.match(new RegExp(`^(${monthPattern})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?`));
  if (dayFirst || monthFirst) {
    const monthKey = dayFirst ? dayFirst[2] : monthFirst[1];
    const day = Number(dayFirst ? dayFirst[1] : monthFirst[2]);
    const yearText = dayFirst ? dayFirst[3] : monthFirst[3];
    const date = monthDayDate(base, MONTHS[monthKey], day, yearText ? Number(yearText) : null);
    if (date) return date;
  }

  const cjkDate = lower.match(/^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/);
  if (cjkDate) {
    const date = monthDayDate(
      base,
      Number(cjkDate[2]) - 1,
      Number(cjkDate[3]),
      cjkDate[1] ? Number(cjkDate[1]) : null,
    );
    if (date) return date;
  }

  const weekday = lower.match(
    /^(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/,
  );
  if (weekday) {
    const target = WEEKDAYS[weekday[1]];
    const current = base.getDay();
    let diff = (current - target + 7) % 7;
    if (diff === 0) diff = 7;
    return new Date(base.getTime() - diff * DAY_MS);
  }

  return null;
}

/** 是否落在最近 xDays 天内（含边界）；时间缺失或解析失败一律 false。 */
export function isWithinWindow(rawPostedAt, xDays = X_DAYS_DEFAULT, now = new Date()) {
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) return false;
  const days = Number(xDays);
  if (!Number.isFinite(days) || days <= 0) return false;

  const date = rawPostedAt instanceof Date ? rawPostedAt : parseFacebookTime(rawPostedAt, base);
  if (!date || Number.isNaN(date.getTime())) return false;

  const time = date.getTime();
  const lowerBound = base.getTime() - days * DAY_MS;
  return time >= lowerBound && time <= base.getTime() + FUTURE_TOLERANCE_MS;
}

/* ------------------------------------------------------------------ */
/* 关键词词典                                                          */
/* ------------------------------------------------------------------ */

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

/** 大小写不敏感的「整词」匹配；中文按子串匹配。返回首次出现的下标或 -1。 */
export function findTerm(haystack, term) {
  if (typeof haystack !== 'string' || typeof term !== 'string' || term === '') return -1;
  if (/[㐀-鿿]/.test(term)) return haystack.indexOf(term);
  const match = latinTermPattern(term).exec(haystack);
  if (!match) return -1;
  return match.index + match[1].length;
}

const DEALER_BIO_TERMS = Object.freeze([
  'car dealer', 'auto dealer', 'automobile dealer', 'vehicle dealer', 'car sales',
  'auto sales', 'automobile sales', 'vehicle sales', 'car lot', 'auto lot', 'car mart',
  'car showroom', 'auto showroom', 'showroom', 'car yard', 'auto yard', 'car stand',
  'autos', 'automobiles', 'motors', 'motor company', 'motors ltd', 'dealership',
  'car trading', 'auto trading', 'car business', 'auto business', 'car merchant',
  'tokunbo', 'foreign used', 'cars for sale', 'vehicles for sale', 'cars available',
  'dealer', '车商', '汽车经销商', '二手车商', '车行', '汽车销售', '卖车', '车源',
]);

const DEALER_POST_TERMS = Object.freeze([
  'for sale', 'selling', 'tokunbo', 'foreign used', 'brand new', 'cars available',
  'car available', 'available for sale', 'price', 'asking', 'stock', 'showroom',
  'test drive', 'trade in', 'finance available', 'car lot', 'dealer', '出售', '售车',
  '现货', '价格', '车源', '看车', '可分期',
]);

const IMPORTER_BIO_TERMS = Object.freeze([
  'importer', 'vehicle importer', 'car importer', 'auto importer', 'import business',
  'vehicle import', 'car import', 'auto import', 'importing cars', 'import cars',
  'clearing agent', 'clearing and forwarding', 'customs broker', 'customs clearance',
  'customs agent', 'shipping agent', 'shipping line', 'freight forwarder',
  'port clearance', 'container', 'roro', 'ro-ro', 'ro/ro', 'c&f', 'cnf',
  'import', '进口商', '进口', '清关', '报关', '货代', '海运',
]);

const IMPORTER_POST_TERMS = Object.freeze([
  'import', 'imported', 'container', 'roro', 'ro-ro', 'ro/ro', 'clearing', 'customs',
  'duty', 'port', 'shipping', 'freight', 'c&f', 'cnf', 'arriving', 'shipment',
  '进口', '清关', '报关', '到港', '集装箱',
]);

// procurement 只收「明确以采购/寻源身份出现」的强词。刻意不含 import /
// importer：进口商有自己的类别，不能因为简介里有 import 就改判 procurement。
const PROCUREMENT_BIO_TERMS = Object.freeze([
  'sourcing', 'procurement', 'purchasing', 'buyer for', 'procurement manager',
  'purchasing manager', 'sourcing manager', '采购', '采购经理', '进口采购',
]);

// 与简介同源，只认明确的采购/寻源强词；不把一般的「we buy」当成采购身份。
const PROCUREMENT_POST_TERMS = Object.freeze([
  'sourcing', 'procurement', 'purchasing', 'buyer for', '采购', '采购经理', '进口采购',
]);

const INTENT_TERMS = Object.freeze([
  'looking for', 'look for', 'want to buy', 'wanna buy', 'want a car', 'need a car',
  'need cars', 'searching for', 'seeking', 'anyone selling', 'who is selling',
  'recommend a car', 'recommend', 'my budget', 'budget of', 'ready to buy',
  'interested in buying', 'interested in a car', 'planning to buy', 'in need of a car',
  'buy a car', 'purchase a car', 'dm me if', 'send me price', 'best price',
  'how much for', 'any car for sale', 'help me find',
  '想买', '求购', '找车', '谁有', '求推荐', '预算', '想入手', '打算买', '需要一台',
]);

const NEGATIVE_TERMS = Object.freeze([
  'job', 'hiring', 'vacancy', 'recruiting', 'mechanic', 'repair', 'repairs', 'panel beater',
  'car wash', 'wash', 'rent', 'rental', 'driver wanted', 'looking for driver',
  '招聘', '求职', '维修', '修理', '洗车', '出租', '司机',
]);

const NEGATION_PATTERNS = Object.freeze([
  /\b(?:not|never|no longer|isn'?t|aren'?t|don'?t|doesn'?t|didn'?t)\s+(?:really\s+|actually\s+)?(?:looking|buying|interested|want(?:ing)?|need)\b/i,
  /(?:不买|不想买|不感兴趣|没兴趣|不想要|不需要|买不起|不考虑|不找|暂不购买)/,
]);

function matchTerms(text, terms) {
  const matched = [];
  for (const term of terms) {
    if (findTerm(text, term) !== -1 && !matched.includes(term)) matched.push(term);
  }
  return matched;
}

function isNegated(text) {
  return NEGATION_PATTERNS.some((pattern) => pattern.test(text));
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round4(value) {
  return Math.round(clamp01(value) * 10000) / 10000;
}

function truncate(value, max) {
  const text = cleanInline(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** 与国家标签相关的枚举与归一（需求 21 §4）。 */
export const COUNTRY_SOURCES = Object.freeze([
  'profile_location', 'page_address', 'phone_prefix', 'city_mention',
  'currency', 'language', 'group', 'manual', 'unknown',
]);

function normalizeCountryCodeField(value) {
  const text = String(value ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(text) ? text : null;
}

/**
 * 对一个人做词典加权画像。
 *
 * 输入：
 *   headline   个人简介 / 公共主页简介 / 类别文本（可为空）
 *   posts      近期帖子 [{ url, text, postedAt }]，调用方应已按 xDays 过滤
 *   xDays      时间窗（仅用于证据说明）
 *   now        当前时间（测试注入）
 *
 * 输出：
 *   { leadType, confidence, signals, lastPostAt, postCount, categoryScores }
 *   leadType 为空字符串表示没有足够信号。
 *
 * 规则：
 *   - dealer / importer / procurement / buyer_intent 四套词典分别加权；
 *   - 强简介词给基础分，近期帖子每命中一条加 0.12（最多 3 条）；
 *   - 否定词（job/mechanic/repair/出租…）扣分；
 *   - procurement 只认 sourcing / procurement / purchasing / buyer for / 采购 等
 *     明确强词，且分数不弱于 dealer/importer 才成立（不把 importer 一律改判）；
 *   - buyer_intent 只在没有更强的 B 端信号时生效，避免把车商
 *     自己的售车帖误判成 C 端意向。
 */
export function classifyPerson({ headline = '', posts = [], xDays = X_DAYS_DEFAULT, now = new Date() } = {}) {
  const bio = cleanInline(headline);
  const bioLower = bio.toLowerCase();
  const list = (Array.isArray(posts) ? posts : [])
    .map((post) => {
      const item = post && typeof post === 'object' && !Array.isArray(post) ? post : {};
      return { url: stringOrNull(item.url), text: cleanText(item.text), postedAt: item.postedAt ?? null };
    })
    .filter((post) => post.text !== '');

  const recent = [];
  for (const post of list) {
    const date = post.postedAt instanceof Date ? post.postedAt : parseFacebookTime(post.postedAt, now);
    if (!date || !isWithinWindow(date, xDays, now)) continue;
    recent.push({ ...post, at: date });
  }
  recent.sort((a, b) => b.at.getTime() - a.at.getTime() || String(b.url).localeCompare(String(a.url)));

  const signals = [];
  const addSignal = (type, text, url, postedAt = null) => {
    const t = truncate(text, 200);
    if (!t) return;
    signals.push({ type, text: t, url: url ?? null, postedAt: postedAt ? postedAt.toISOString() : null });
  };

  const negatives = matchTerms(bioLower, NEGATIVE_TERMS);
  const penalty = Math.min(0.2, negatives.length * 0.1);

  const dealerBio = matchTerms(bioLower, DEALER_BIO_TERMS);
  const importerBio = matchTerms(bioLower, IMPORTER_BIO_TERMS);
  const procurementBio = matchTerms(bioLower, PROCUREMENT_BIO_TERMS);
  const intentBio = isNegated(bioLower) ? [] : matchTerms(bioLower, INTENT_TERMS);

  const dealerPosts = [];
  const importerPosts = [];
  const procurementPosts = [];
  const intentPosts = [];
  for (const post of recent) {
    const textLower = post.text.toLowerCase();
    const d = matchTerms(textLower, DEALER_POST_TERMS);
    const i = matchTerms(textLower, IMPORTER_POST_TERMS);
    const p = matchTerms(textLower, PROCUREMENT_POST_TERMS);
    const n = isNegated(textLower) ? [] : matchTerms(textLower, INTENT_TERMS);
    if (d.length) dealerPosts.push({ post, terms: d });
    if (i.length) importerPosts.push({ post, terms: i });
    if (p.length) procurementPosts.push({ post, terms: p });
    if (n.length) intentPosts.push({ post, terms: n });
  }

  const dealerScore = clamp01(
    (dealerBio.length ? 0.55 + Math.min(0.15, (dealerBio.length - 1) * 0.05) : 0)
    + Math.min(0.36, dealerPosts.length * 0.12)
    - penalty,
  );
  const importerScore = clamp01(
    (importerBio.length ? 0.55 + Math.min(0.15, (importerBio.length - 1) * 0.05) : 0)
    + Math.min(0.36, importerPosts.length * 0.12)
    - penalty,
  );
  const procurementScore = clamp01(
    (procurementBio.length ? 0.55 + Math.min(0.15, (procurementBio.length - 1) * 0.05) : 0)
    + Math.min(0.36, procurementPosts.length * 0.12)
    - penalty,
  );
  const intentScore = clamp01(
    (intentBio.length ? 0.5 : 0)
    + (intentPosts.length ? 0.6 + Math.min(0.3, (intentPosts.length - 1) * 0.08) : 0)
    - penalty,
  );

  const scores = {
    dealer: dealerScore,
    importer: importerScore,
    procurement: procurementScore,
    buyer_intent: intentScore,
  };
  let leadType = '';
  let confidence = 0;
  // procurement 只在有明确强词、且分数**不弱于** dealer/importer 时才成立。
  // 这样普通 importer/dealer 不会被「import / car sales」顺带改判。
  if (procurementScore >= 0.35
    && procurementScore >= dealerScore - 1e-9
    && procurementScore >= importerScore - 1e-9) {
    leadType = 'procurement';
    confidence = procurementScore;
  }
  // dealer > importer > buyer_intent 的优先级用于同分；分数明显更高者胜出。
  for (const type of ['dealer', 'importer', 'buyer_intent']) {
    if (scores[type] > confidence + 1e-9) {
      confidence = scores[type];
      leadType = type;
    }
  }
  // 车商/进口商/采购方的强信号存在时，不让 C 端意向抢走判定。
  if (leadType === 'buyer_intent') {
    const b2b = [
      ['dealer', dealerScore],
      ['importer', importerScore],
      ['procurement', procurementScore],
    ].filter(([, score]) => score >= 0.55).sort((a, b) => b[1] - a[1])[0];
    if (b2b) {
      leadType = b2b[0];
      confidence = b2b[1];
    }
  }
  if (confidence < 0.35) {
    return {
      leadType: '',
      confidence: round4(confidence),
      signals: [],
      lastPostAt: recent[0]?.at?.toISOString() ?? null,
      postCount: recent.length,
      categoryScores: {
        dealer: round4(dealerScore),
        importer: round4(importerScore),
        procurement: round4(procurementScore),
        buyer_intent: round4(intentScore),
      },
    };
  }

  // 证据：简介优先，然后按时间从新到旧取帖子；最多 SIGNALS_PER_PERSON 条。
  if (leadType === 'dealer' && dealerBio.length) {
    addSignal('bio', bio, null);
  } else if (leadType === 'importer' && importerBio.length) {
    addSignal('bio', bio, null);
  } else if (leadType === 'procurement' && procurementBio.length) {
    addSignal('bio', bio, null);
  } else if (leadType === 'buyer_intent' && intentBio.length) {
    addSignal('bio', bio, null);
  }
  const evidencePosts = leadType === 'dealer'
    ? dealerPosts
    : leadType === 'importer'
      ? importerPosts
      : leadType === 'procurement'
        ? procurementPosts
        : intentPosts;
  for (const { post } of evidencePosts) {
    addSignal('post', post.text, post.url, post.at);
    if (signals.length >= SIGNALS_PER_PERSON) break;
  }

  return {
    leadType,
    confidence: round4(confidence),
    signals: signals.slice(0, SIGNALS_PER_PERSON),
    lastPostAt: recent[0]?.at?.toISOString() ?? null,
    postCount: recent.length,
    categoryScores: {
      dealer: round4(dealerScore),
      importer: round4(importerScore),
      procurement: round4(procurementScore),
      buyer_intent: round4(intentScore),
    },
  };
}

/* ------------------------------------------------------------------ */
/* 链接归一                                                             */
/* ------------------------------------------------------------------ */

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

const NON_PROFILE_FIRST_SEGMENTS = new Set([
  'groups', 'pages', 'photo', 'photo.php', 'reel', 'reels', 'watch', 'story',
  'story.php', 'permalink.php', 'video', 'videos', 'marketplace', 'hashtag', 'events',
  'share', 'login', 'checkpoint', 'recover', 'two_step_verification', 'help',
  'policies', 'privacy', 'settings', 'notifications', 'messages', 'bookmarks',
  'gaming', 'fundraisers', 'live', 'memories', 'saved', 'friends', 'followers',
  'following', 'photos', 'albums', 'about', 'reviews', 'services', 'shop', 'ads',
  'business', 'developer', 'l.php', 'dialogs', 'plugins', 'search', 'find-friends',
  'notes', 'places', 'weather', 'offers', 'jobs', 'public', 'watchparty', 'music',
  'podcast', 'professional_dashboard', 'meta', 'terms', 'cookie', 'legal', 'payments',
  'home', 'comet', 'stories',
]);

function decodePathSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * 解析 Facebook 用户/公共主页链接。接受 /<username>、/profile.php?id=<数字>、
 * /people/<name>/<数字>；/people 统一归一到 /profile.php?id=<id>。
 * 单段 vanity 路径无法可靠区分用户与 Page，按用户处理是 best-effort。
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

  if (NON_PROFILE_FIRST_SEGMENTS.has(segments[0].toLowerCase())) return null;
  if (segments.length !== 1) return null;

  const slug = decodePathSegment(segments[0]);
  const lower = slug.toLowerCase();
  if (RESERVED_PROFILE_PATHS.has(lower)) return null;
  if (/\.(?:php|html?)$/i.test(lower)) return null;
  if (!/^[A-Za-z0-9._-]{2,120}$/.test(slug)) return null;

  return { profileUrl: `https://www.facebook.com/${slug}`, userId: slug };
}

const PROFILE_UI_LABELS = /^(?:follow|following|unfollow|add friend|friends|message|more|see all|see more|like|comment|share|reply|关注|已关注|加好友|发消息|更多|全部|点赞|评论|分享|回复)$/i;
const PROFILE_UI_SUFFIX = /\s*(?:follow|following|unfollow|add friend|message|关注|已关注|加好友|发消息)$/i;

/**
 * 批量过滤主页链接，按 profileUrl 去重。输入可以是字符串或 { href, text }。
 * excludeProfileUrls 用于排除当前登录账号自己的主页。
 */
export function filterProfileLinks(
  rawLinks,
  baseUrl = 'https://www.facebook.com/',
  { excludeProfileUrls = [] } = {},
) {
  const links = Array.isArray(rawLinks) ? rawLinks : [];
  const excluded = new Set(
    (Array.isArray(excludeProfileUrls) ? excludeProfileUrls : []).filter(Boolean),
  );
  const out = [];
  const seen = new Set();

  for (const raw of links) {
    const href = typeof raw === 'string' ? raw : (raw?.href ?? raw?.url);
    const profile = parseProfileLink(href, baseUrl);
    if (!profile || seen.has(profile.profileUrl) || excluded.has(profile.profileUrl)) continue;
    seen.add(profile.profileUrl);

    const rawName = typeof raw === 'string' ? '' : (raw?.text ?? raw?.name ?? '');
    const name = cleanInline(rawName).replace(PROFILE_UI_SUFFIX, '').trim();
    out.push({
      name: name && name.length <= 80 && !PROFILE_UI_LABELS.test(name) ? name : null,
      profileUrl: profile.profileUrl,
      userId: profile.userId,
    });
  }

  return out;
}

const POST_PATH_PATTERNS = Object.freeze([
  /^\/[^/]+\/posts\/[^/]+$/,
  /^\/posts\/[^/]+$/,
  /^\/permalink\/[^/]+$/,
  /^\/share\/[pvr]\/[^/]+$/,
  /^\/[^/]+\/photos\/[^/]+(?:\/[^/]+)?$/,
  // 视频 / 短视频帖：主页视频列表和 reel 卡片的锚点大多长这样，
  // 之前漏掉导致这些帖子（也是车商最常发的）证据没有永久链接。
  /^\/[^/]+\/videos\/[^/]+$/,
  /^\/videos\/[^/]+$/,
  /^\/reel\/[^/]+$/,
  /^\/reels\/[^/]+$/,
  /^\/[^/]+\/reels\/[^/]+$/,
]);

/** 从帖子卡片的一堆锚点里挑出真正的永久链接；其余返回 null。 */
export function parsePostPermalink(rawHref, baseUrl = 'https://www.facebook.com/') {
  if (typeof rawHref !== 'string' || rawHref.trim() === '') return null;
  let url;
  try {
    url = new URL(rawHref.trim(), baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!FACEBOOK_HOSTS.has(url.hostname.toLowerCase())) return null;

  if (url.pathname === '/story.php' || url.pathname === '/permalink.php') {
    return url.search ? `https://www.facebook.com${url.pathname}${url.search}` : null;
  }

  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  // /watch/?v=<id> 与 /video.php?v=<id> 都归一成 watch 永久链接。
  if (pathname === '/watch' || pathname === '/video.php') {
    const v = url.searchParams.get('v');
    return v ? `https://www.facebook.com/watch/?v=${encodeURIComponent(v)}` : null;
  }
  if (pathname === '/photo' || pathname === '/photo.php') {
    const fbid = url.searchParams.get('fbid');
    if (!fbid) return null;
    const params = new URLSearchParams({ fbid });
    for (const key of ['set', 'id']) {
      const value = url.searchParams.get(key);
      if (value) params.set(key, value);
    }
    const photoPath = pathname === '/photo' ? '/photo/' : pathname;
    return `https://www.facebook.com${photoPath}?${params.toString()}`;
  }

  if (POST_PATH_PATTERNS.some((pattern) => pattern.test(pathname))) {
    return `https://www.facebook.com${pathname}`;
  }
  return null;
}

/**
 * 由主页地址构造关注/好友标签地址。
 *   /username          -> /username/following | /username/friends
 *   /profile.php?id=N  -> /profile.php?id=N&sk=following | ...&sk=friends
 */
export function buildListUrl(profileUrl, kind) {
  const listKind = String(kind || '').toLowerCase();
  if (listKind !== 'following' && listKind !== 'friends') return null;
  const profile = parseProfileLink(profileUrl);
  if (!profile) return null;
  if (profile.profileUrl.startsWith('https://www.facebook.com/profile.php?id=')) {
    return `${profile.profileUrl}&sk=${listKind}`;
  }
  return `${profile.profileUrl}/${listKind}`;
}

/** 直接入口：/me/following 或 /me/friends。 */
export function defaultListUrl(kind) {
  const listKind = String(kind || '').toLowerCase();
  if (listKind !== 'following' && listKind !== 'friends') return null;
  return `https://www.facebook.com/me/${listKind}`;
}

/* ------------------------------------------------------------------ */
/* 结果整形                                                             */
/* ------------------------------------------------------------------ */

const VALID_SIGNAL_TYPES = new Set(['bio', 'post', 'page', 'page_category', 'headline', 'mutual_friends']);

function normalizeSignal(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const type = stringOrNull(item.type);
  return {
    type: type && VALID_SIGNAL_TYPES.has(type) ? type : 'post',
    text: truncate(item.text, 200),
    url: stringOrNull(item.url),
    postedAt: stringOrNull(item.postedAt),
  };
}

function normalizePost(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    url: stringOrNull(item.url),
    text: truncate(item.text, 2000),
    postedAt: stringOrNull(item.postedAt),
    isIntent: Boolean(item.isIntent),
  };
}

function normalizeAction(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const action = stringOrNull(item.action);
  if (!action) return null;
  return {
    action: truncate(action, 40),
    scope: truncate(item.scope ?? '', 40) || null,
    status: truncate(item.status ?? '', 40) || null,
    note: truncate(item.note ?? '', 200) || null,
  };
}

const LANGUAGE_CODE_RE = /^[a-z]{2,3}$/;
const E164ISH_RE = /^\+\d{7,15}$/;
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

function normalizeLanguageField(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return LANGUAGE_CODE_RE.test(value) ? value : null;
}

function normalizePhoneValue(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return E164ISH_RE.test(value) ? value : null;
}

function normalizeEmailValue(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value.length > 254 || !EMAIL_RE.test(value)) return null;
  return value;
}

/**
 * 可选 contact 字段：只保留合法的 phone / whatsapp / email；全空返回 null，
 * 让 normalizePerson 省略整个 contact（不输出空对象）。
 */
function normalizeContactField(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const phone = normalizePhoneValue(item.phone);
  const whatsapp = normalizePhoneValue(item.whatsapp);
  const email = normalizeEmailValue(item.email);
  if (!phone && !whatsapp && !email) return null;
  const contact = {};
  if (phone) contact.phone = phone;
  if (whatsapp) contact.whatsapp = whatsapp;
  if (email) contact.email = email;
  return contact;
}

/** 单人输出固定形状；leadType 与 confidence 再校验一次。 */
export function normalizePerson(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const leadType = LEAD_TYPES.includes(String(item.leadType))
    ? String(item.leadType)
    : '';
  const confidenceRaw = Number(item.confidence);
  const confidence = Number.isFinite(confidenceRaw) ? round4(confidenceRaw) : 0;

  const signals = (Array.isArray(item.signals) ? item.signals : [])
    .map(normalizeSignal)
    .filter((signal) => signal.text !== '')
    .slice(0, SIGNALS_PER_PERSON);
  const posts = (Array.isArray(item.posts) ? item.posts : [])
    .map(normalizePost)
    .filter((post) => post.text !== '' || post.url)
    .slice(0, POSTS_PER_PERSON);
  const actions = (Array.isArray(item.actions) ? item.actions : [])
    .map(normalizeAction)
    .filter(Boolean)
    .slice(0, ACTIONS_PER_PERSON);
  // R-06 可选字段：判不出时省略键（而不是输出 null/空对象）。
  const language = normalizeLanguageField(item.language);
  const contact = normalizeContactField(item.contact);

  return {
    uid: stringOrNull(item.uid),
    name: stringOrNull(item.name),
    profileUrl: stringOrNull(item.profileUrl),
    pageUrl: stringOrNull(item.pageUrl),
    profileType: item.profileType === 'page' ? 'page' : 'person',
    headline: truncate(item.headline, 500) || null,
    source: item.source === 'friends'
      ? 'friends'
      : (item.source === 'suggested' ? 'suggested' : 'following'),
    leadType,
    confidence,
    // 需求 21 §4：关注/好友名单的国家标签。旧报告缺这些字段时给
    // null/空串/unknown，服务端按「未判定」存储。
    countryCode: normalizeCountryCodeField(item.countryCode),
    countryName: truncate(item.countryName, 100) || '',
    region: truncate(item.region, 100) || '',
    city: truncate(item.city, 100) || '',
    countrySource: COUNTRY_SOURCES.includes(String(item.countrySource))
      ? String(item.countrySource)
      : 'unknown',
    countryConfidence: Number.isFinite(Number(item.countryConfidence))
      ? round4(Number(item.countryConfidence))
      : 0,
    signals,
    posts,
    lastPostAt: stringOrNull(item.lastPostAt),
    postCount: Number.isFinite(Number(item.postCount)) ? Math.max(0, Math.round(Number(item.postCount))) : posts.length,
    actions,
    ...(language ? { language } : {}),
    ...(contact ? { contact } : {}),
  };
}

function normalizeSkipped(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    stage: stringOrNull(item.stage),
    target: stringOrNull(item.target),
    reason: stringOrNull(item.reason),
  };
}

function normalizeReviewPerson(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const posts = (Array.isArray(item.posts) ? item.posts : [])
    .map((post) => ({
      url: stringOrNull(post?.url),
      text: cleanText(post?.text).slice(0, 800),
      postedAt: stringOrNull(post?.postedAt),
    }))
    .filter((post) => post.text || post.url)
    .slice(0, 3);
  return {
    uid: stringOrNull(item.uid),
    name: stringOrNull(item.name),
    profileUrl: stringOrNull(item.profileUrl),
    source: stringOrNull(item.source),
    headline: stringOrNull(item.headline),
    countryCode: stringOrNull(item.countryCode),
    countryName: stringOrNull(item.countryName),
    region: stringOrNull(item.region),
    city: stringOrNull(item.city),
    countrySource: stringOrNull(item.countrySource),
    countryConfidence: Number.isFinite(Number(item.countryConfidence)) ? round4(Number(item.countryConfidence)) : 0,
    posts,
    lastPostAt: stringOrNull(item.lastPostAt),
  };
}

function nonNegativeInt(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.round(number));
}

/**
 * 输出固定形状（确定性）：
 *   { site, source, xDays, dryRun, accountRef, scanned, minConfidence,
 *     people, skipped, blacklist, tookMs }
 *
 * people 按 confidence 降序、uid 升序排序，最多 PEOPLE_LIMIT / maxPeople 条；
 * skipped 按 stage/target/reason 去重排序，最多 SKIPPED_LIMIT 条；
 * blacklist 按 entryUrl 去重，最多 BLACKLIST_LIMIT 条。
 * 这个函数不做网络/浏览器访问，可直接在夹具上单测。
 */
export function buildAnalysisResult({
  source = 'following',
  xDays = X_DAYS_DEFAULT,
  dryRun = true,
  accountRef = DEFAULT_ACCOUNT_REF,
  scanned = 0,
  minConfidence = MIN_CONFIDENCE_DEFAULT,
  maxPeople = MAX_PEOPLE_DEFAULT,
  people = [],
  review = [],
  skipped = [],
  blacklist = [],
  tookMs = 0,
} = {}) {
  const list = (Array.isArray(people) ? people : [])
    .map(normalizePerson)
    .filter((person) => person.uid && person.leadType && person.confidence > 0)
    .sort((a, b) => b.confidence - a.confidence || String(a.uid).localeCompare(String(b.uid)));

  const personLimit = Math.min(PEOPLE_LIMIT, nonNegativeInt(maxPeople, MAX_PEOPLE_DEFAULT));
  const kept = list.slice(0, personLimit);

  const seenSkipped = new Set();
  const deduped = [];
  for (const raw of Array.isArray(skipped) ? skipped : []) {
    const entry = normalizeSkipped(raw);
    const key = `${entry.stage}|${entry.target}|${entry.reason}`;
    if (seenSkipped.has(key)) continue;
    seenSkipped.add(key);
    deduped.push(entry);
  }
  deduped.sort((a, b) => `${a.stage}|${a.target}|${a.reason}`.localeCompare(`${b.stage}|${b.target}|${b.reason}`));

  // 黑名单候选：连续 3 条以上窗口内帖子都没有车商/买家信号的个人主页。
  // 服务端只有 dryRun=false 时才真正写入 ops.lead_scan_blacklist。
  const seenBlacklist = new Set();
  const blacklistOut = [];
  for (const raw of Array.isArray(blacklist) ? blacklist : []) {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const entryUrl = typeof item.entryUrl === 'string' ? item.entryUrl.trim() : '';
    if (!entryUrl || seenBlacklist.has(entryUrl)) continue;
    seenBlacklist.add(entryUrl);
    blacklistOut.push({
      entryType: 'profile',
      entryUrl,
      entryName: stringOrNull(item.entryName),
      count: nonNegativeInt(item.count, 0),
    });
    if (blacklistOut.length >= BLACKLIST_LIMIT) break;
  }

  // no_signal 候选人：服务端会用平台模型复核，命中则补入 people。
  const reviewOut = [];
  const seenReview = new Set();
  for (const raw of Array.isArray(review) ? review : []) {
    const item = normalizeReviewPerson(raw);
    if (!item.uid || !item.profileUrl || seenReview.has(item.uid)) continue;
    seenReview.add(item.uid);
    reviewOut.push(item);
    if (reviewOut.length >= REVIEW_LIMIT) break;
  }

  return {
    site: SITE,
    source,
    xDays: nonNegativeInt(xDays, X_DAYS_DEFAULT),
    dryRun: Boolean(dryRun),
    accountRef,
    scanned: nonNegativeInt(scanned, list.length),
    minConfidence: round4(Number(minConfidence) || 0),
    people: kept,
    review: reviewOut,
    skipped: deduped.slice(0, SKIPPED_LIMIT),
    blacklist: blacklistOut,
    tookMs: nonNegativeInt(tookMs, 0),
  };
}

/** 由来源生成台账提示：只读观察，不代表执行过写操作。 */
export function actionHintsFor(source) {
  // 推荐人员只做「发现 + 画像」，既没关注也没加好友，不写任何台账提示。
  if (source === 'suggested') return [];
  if (source === 'friends') {
    return [{
      action: 'add_friend',
      scope: 'friends',
      status: 'already_friend',
      note: 'read-only observation from friends list',
    }];
  }
  return [{
    action: 'follow',
    scope: 'following',
    status: 'already_following',
    note: 'read-only observation from following list',
  }];
}
