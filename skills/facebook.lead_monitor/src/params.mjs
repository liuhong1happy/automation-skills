// facebook.lead_monitor 的纯函数层：
//   - normalizeParams          参数默认值与边界
//   - parseFacebookTime / isWithinWindow   时间窗过滤
//   - classifyCarSale          汽车销售帖识别
//   - extractCarFields         车型 / 价格 / 位置启发式抽取
//   - classifyIntent           回复购买意向分类
//   - parseProfileLink / filterProfileLinks  Facebook 用户主页链接过滤
//   - parseCommentsFromHtml    从夹具 HTML 抽评论作者与正文（复用 dom.mjs）
//   - buildLeadResult          输出形状固定化
//
// 这里不 import 浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import path from 'node:path';

import { attr, closest, findAll, parseHtml, textContent } from './dom.mjs';

export const SKILL_ID = 'facebook.lead_monitor';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const WINDOW_DAYS_DEFAULT = 3;
export const WINDOW_DAYS_MIN = 1;
export const WINDOW_DAYS_MAX = 7;

export const MAX_USERS_DEFAULT = 20;
export const MAX_USERS_MIN = 1;
export const MAX_USERS_MAX = 100;

export const MAX_POSTS_PER_USER_DEFAULT = 10;
export const MAX_POSTS_PER_USER_MIN = 1;
export const MAX_POSTS_PER_USER_MAX = 50;

export const TIMEOUT_DEFAULT = 600000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 1800000;

/** skipped 数组最多保留的条数，避免异常页面把结果撑爆。 */
export const SKIPPED_LIMIT = 200;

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

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

/**
 * 参数归一：
 *   accountRef        默认 facebook-main
 *   windowDays        默认 3，1..7
 *   maxUsers          默认 20，1..100
 *   maxPostsPerUser   默认 10，1..50
 *   includeRepliers   默认 true
 *   headless          默认 false（Facebook 有头更稳定）
 *   timeoutMs         默认 600000，60000..1800000（越界按边界截断）
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let accountRef = DEFAULT_ACCOUNT_REF;
  if (input.accountRef !== undefined && input.accountRef !== null) {
    if (typeof input.accountRef !== 'string' || input.accountRef.trim() === '') {
      throw invalid('accountRef must be a non-empty string');
    }
    accountRef = input.accountRef.trim();
    // 直接把 accountRef 拼进 profile 目录名，先在参数层拦掉路径字符；
    // 同时要求至少一个字母/数字，避免 "." / ".." 这类目录穿越。
    if (!/^(?=.*[A-Za-z0-9])[A-Za-z0-9._-]{1,64}$/.test(accountRef)) {
      throw invalid('accountRef must match [A-Za-z0-9._-]{1,64} and contain a letter or digit');
    }
  }

  const windowDays = asBoundedInteger(
    input.windowDays, WINDOW_DAYS_DEFAULT, WINDOW_DAYS_MIN, WINDOW_DAYS_MAX, 'windowDays',
  );
  const maxUsers = asBoundedInteger(
    input.maxUsers, MAX_USERS_DEFAULT, MAX_USERS_MIN, MAX_USERS_MAX, 'maxUsers',
  );
  const maxPostsPerUser = asBoundedInteger(
    input.maxPostsPerUser,
    MAX_POSTS_PER_USER_DEFAULT,
    MAX_POSTS_PER_USER_MIN,
    MAX_POSTS_PER_USER_MAX,
    'maxPostsPerUser',
  );

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  return {
    accountRef,
    windowDays,
    maxUsers,
    maxPostsPerUser,
    includeRepliers: asBoolean(input.includeRepliers, true, 'includeRepliers'),
    headless: asBoolean(input.headless, false, 'headless'),
    timeoutMs,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

/** 留给浏览器关闭、结果序列化与 sidecar 上报的时间。 */
export const DEADLINE_RESERVE_MS = 15000;

/**
 * 计算真正可用的工作截止时间：
 *   min(任务参数 timeoutMs, runner 注入的 ctx.timeoutMs) - 清理预留。
 * runner 的 timeoutMs 可能小于 manifest 预算（旧版 runner 甚至硬编码 120s），
 * 必须取更小值，否则会被 watchdog 直接杀掉、拿不到部分结果。
 * 外部预算本身很小时，预留会压缩到最多 80%，保证至少留 1s 工作窗口，
 * 同时绝不把截止时间推到外部预算之后。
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
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
});

const MONTHS = Object.freeze({
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11,
});

function monthDayDate(base, monthIndex, day, year = null) {
  if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const resolvedYear = year ?? base.getUTCFullYear();
  let date = new Date(Date.UTC(resolvedYear, monthIndex, day, 12));
  if (Number.isNaN(date.getTime()) || date.getUTCMonth() !== monthIndex) return null;
  // 不带年份的 "12 November" 指已经过去的那一次；未来日期回退一年。
  if (year === null && date.getTime() > base.getTime() + DAY_MS) {
    date = new Date(Date.UTC(resolvedYear - 1, monthIndex, day, 12));
  }
  return date;
}

function unitMs(unit) {
  return UNIT_MS[String(unit || '').toLowerCase()] ?? null;
}

/**
 * 解析 Facebook 的时间文本：
 *   - `<time datetime>` 的 ISO 字符串
 *   - 相对时间：3 hrs ago / 2h / 1 d / 5 mins
 *   - 中文相对时间：3小时前 / 2天前 / 刚刚
 *   - Yesterday / 昨天 / Monday 这类标签
 * 解析不了返回 null，调用方不得据此臆测时间。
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

  // "12 November" / "November 12" / "12 Nov 2025" / "11月12日"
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
    // Facebook 用星期几指更早的那一天，当天会直接显示时刻。
    if (diff === 0) diff = 7;
    return new Date(base.getTime() - diff * DAY_MS);
  }

  return null;
}

/**
 * 是否落在最近 windowDays 天内（含边界）；时间缺失或解析失败一律 false，
 * 不把未知时间的帖子当成「最近」。
 */
export function isWithinWindow(rawPostedAt, windowDays = WINDOW_DAYS_DEFAULT, now = new Date()) {
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) return false;
  const days = Number(windowDays);
  if (!Number.isFinite(days) || days <= 0) return false;

  const date = rawPostedAt instanceof Date ? rawPostedAt : parseFacebookTime(rawPostedAt, base);
  if (!date || Number.isNaN(date.getTime())) return false;

  const time = date.getTime();
  const lowerBound = base.getTime() - days * DAY_MS;
  return time >= lowerBound && time <= base.getTime() + FUTURE_TOLERANCE_MS;
}

/* ------------------------------------------------------------------ */
/* 关键词与车型目录                                                     */
/* ------------------------------------------------------------------ */

// 关键词目录是固定表，正则只编译一次；一次扫描会重复匹配上百个词。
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

const VEHICLE_KEYWORDS = Object.freeze([
  'car', 'cars', 'suv', 'suvs', 'sedan', 'saloon', 'pickup', 'pick-up', 'truck', 'van',
  'bus', 'vehicle', 'automobile', 'auto', 'jeep',
  'toyota', 'honda', 'lexus', 'benz', 'mercedes', 'bmw', 'nissan', 'kia', 'hyundai',
  'mazda', 'ford', 'mitsubishi', 'peugeot', 'volkswagen', 'vw', 'range rover',
  'land rover', 'chevrolet', 'audi', 'suzuki', 'isuzu', 'infiniti', 'acura', 'chery',
  'geely', 'gac', 'byd', 'haval', 'changan', 'jac', 'foton', 'wuling', 'dongfeng',
  '车', '汽车', '轿车', '越野车', '越野', '皮卡', '丰田', '本田', '日产', '奔驰', '宝马',
  '大众', '奥迪', '现代', '起亚', '福特', '马自达', '三菱', '标致', '路虎', '雪佛兰',
  '比亚迪', '奇瑞', '吉利', '长安', '长城', '五菱', '东风', '日产',
]);

// 只有明确的交易动词才算强信号；available / clean / new / used 太容易误伤
// （"auto repair services available"、"just washed my car, very clean"）。
const SALE_KEYWORDS = Object.freeze([
  'for sale', 'sale', 'selling', 'sell', 'sold', 'tokunbo', 'foreign used',
  '出售', '售车', '出售车辆', '转让', '出车', '售卖', '卖车', '可售', '现货',
]);

const PRICE_KEYWORDS = Object.freeze([
  '₦', 'naira', 'ngn', 'price', 'usd', 'dollar', 'dollars', '$', '€', '£', '¥',
  'cny', 'rmb', '价格', '价钱', '售价', '万', '元', '人民币', '美元', '首付',
]);

const CONDITION_KEYWORDS = Object.freeze([
  'tokunbo', 'foreign used', 'brand new', 'brandnew', 'second hand', 'secondhand',
  'used', 'new', '二手', '全新', '新车', '一手车', '准新车', '原装',
]);

const YEAR_PATTERN = /\b(?:19[5-9]\d|20[0-2]\d)\b/;
const MILEAGE_PATTERN = /\b\d[\d,]*\s*(?:km|kms|kilometers?|kilometres?|miles?)\b/i;

const BRAND_CATALOG = Object.freeze([
  {
    name: 'Toyota',
    aliases: ['toyota', '丰田'],
    models: [
      ['Camry', ['camry', '凯美瑞']],
      ['Corolla', ['corolla', '卡罗拉']],
      ['RAV4', ['rav4', 'rav 4']],
      ['Highlander', ['highlander']],
      ['Prado', ['prado', '普拉多']],
      ['Land Cruiser', ['land cruiser', 'landcruiser', '兰德酷路泽']],
      ['Hilux', ['hilux']],
      ['Sienna', ['sienna']],
      ['Yaris', ['yaris']],
      ['Avalon', ['avalon']],
      ['4Runner', ['4runner', '4 runner']],
      ['Sequoia', ['sequoia']],
      ['FJ Cruiser', ['fj cruiser']],
    ],
  },
  {
    name: 'Honda',
    aliases: ['honda', '本田'],
    models: [
      ['Accord', ['accord']],
      ['Civic', ['civic']],
      ['CR-V', ['cr-v', 'crv']],
      ['Pilot', ['pilot']],
      ['Odyssey', ['odyssey']],
      ['HR-V', ['hr-v', 'hrv']],
      ['City', ['city']],
      ['Fit', ['fit']],
    ],
  },
  {
    name: 'Lexus',
    aliases: ['lexus', '雷克萨斯'],
    models: [
      ['RX 350', ['rx 350', 'rx350']],
      ['ES 350', ['es 350', 'es350']],
      ['GX 460', ['gx 460', 'gx460']],
      ['LX 570', ['lx 570', 'lx570']],
      ['NX 300', ['nx 300', 'nx300']],
      ['IS 250', ['is 250', 'is250']],
    ],
  },
  {
    name: 'Mercedes-Benz',
    aliases: ['mercedes-benz', 'mercedes benz', 'mercedes', 'benz', '奔驰', '梅赛德斯'],
    models: [
      ['C300', ['c300', 'c 300']],
      ['E350', ['e350', 'e 350']],
      ['GLE', ['gle']],
      ['GLC', ['glc']],
      ['ML 350', ['ml 350', 'ml350']],
      ['S 550', ['s 550', 's550']],
      ['Sprinter', ['sprinter']],
    ],
  },
  {
    name: 'BMW',
    aliases: ['bmw', '宝马'],
    models: [
      ['X5', ['x5']],
      ['X6', ['x6']],
      ['X3', ['x3']],
      ['320i', ['320i']],
      ['528i', ['528i']],
      ['740i', ['740i']],
      ['3 Series', ['3 series']],
      ['5 Series', ['5 series']],
    ],
  },
  {
    name: 'Nissan',
    aliases: ['nissan', '日产'],
    models: [
      ['Altima', ['altima']],
      ['Maxima', ['maxima']],
      ['Rogue', ['rogue']],
      ['Pathfinder', ['pathfinder']],
      ['Murano', ['murano']],
      ['Sentra', ['sentra']],
      ['X-Trail', ['x-trail', 'xtrail']],
      ['Patrol', ['patrol']],
      ['Frontier', ['frontier']],
    ],
  },
  {
    name: 'Hyundai',
    aliases: ['hyundai', '现代'],
    models: [
      ['Elantra', ['elantra']],
      ['Sonata', ['sonata']],
      ['Tucson', ['tucson']],
      ['Santa Fe', ['santa fe']],
      ['Accent', ['accent']],
      ['Genesis', ['genesis']],
      ['Creta', ['creta']],
    ],
  },
  {
    name: 'Kia',
    aliases: ['kia', '起亚'],
    models: [
      ['Sportage', ['sportage']],
      ['Sorento', ['sorento']],
      ['Optima', ['optima']],
      ['Rio', ['rio']],
      ['K5', ['k5']],
      ['Picanto', ['picanto']],
      ['Cerato', ['cerato']],
      ['Seltos', ['seltos']],
    ],
  },
  {
    name: 'Ford',
    aliases: ['ford', '福特'],
    models: [
      ['Explorer', ['explorer']],
      ['Escape', ['escape']],
      ['Edge', ['edge']],
      ['F-150', ['f-150', 'f150']],
      ['Ranger', ['ranger']],
      ['Expedition', ['expedition']],
      ['Focus', ['focus']],
      ['Fusion', ['fusion']],
    ],
  },
  {
    name: 'Mazda',
    aliases: ['mazda', '马自达'],
    models: [
      ['CX-5', ['cx-5', 'cx5']],
      ['CX-9', ['cx-9', 'cx9']],
      ['Mazda3', ['mazda3', 'mazda 3']],
      ['Mazda6', ['mazda6', 'mazda 6']],
      ['BT-50', ['bt-50', 'bt50']],
    ],
  },
  {
    name: 'Mitsubishi',
    aliases: ['mitsubishi', '三菱'],
    models: [
      ['Pajero', ['pajero']],
      ['Outlander', ['outlander']],
      ['Lancer', ['lancer']],
      ['L200', ['l200']],
      ['Montero', ['montero']],
    ],
  },
  {
    name: 'Volkswagen',
    aliases: ['volkswagen', 'vw', '大众'],
    models: [
      ['Golf', ['golf']],
      ['Passat', ['passat']],
      ['Jetta', ['jetta']],
      ['Tiguan', ['tiguan']],
      ['Touareg', ['touareg']],
    ],
  },
  {
    name: 'Peugeot',
    aliases: ['peugeot', '标致'],
    models: [
      ['406', ['406']],
      ['407', ['407']],
      ['504', ['504']],
      ['508', ['508']],
      ['3008', ['3008']],
      ['206', ['206']],
    ],
  },
  {
    name: 'Land Rover',
    aliases: ['land rover', 'range rover', '路虎'],
    models: [
      ['Range Rover Sport', ['range rover sport', 'rr sport']],
      ['Range Rover Evoque', ['range rover evoque', 'evoque']],
      ['Discovery', ['discovery']],
      ['Defender', ['defender']],
      ['Vogue', ['vogue']],
    ],
  },
  {
    name: 'Jeep',
    aliases: ['jeep', '吉普'],
    models: [
      ['Grand Cherokee', ['grand cherokee']],
      ['Wrangler', ['wrangler']],
      ['Cherokee', ['cherokee']],
      ['Compass', ['compass']],
    ],
  },
  {
    name: 'Chevrolet',
    aliases: ['chevrolet', 'chevy', '雪佛兰'],
    models: [
      ['Cruze', ['cruze']],
      ['Malibu', ['malibu']],
      ['Captiva', ['captiva']],
      ['Silverado', ['silverado']],
      ['Equinox', ['equinox']],
    ],
  },
  {
    name: 'Audi',
    aliases: ['audi', '奥迪'],
    models: [
      ['A4', ['a4']],
      ['A6', ['a6']],
      ['Q5', ['q5']],
      ['Q7', ['q7']],
      ['Q3', ['q3']],
    ],
  },
  {
    name: 'Suzuki',
    aliases: ['suzuki', '铃木'],
    models: [
      ['Swift', ['swift']],
      ['Vitara', ['vitara']],
      ['Alto', ['alto']],
      ['Every', ['every']],
    ],
  },
  {
    name: 'Isuzu',
    aliases: ['isuzu', '五十铃'],
    models: [
      ['D-Max', ['d-max', 'dmax']],
      ['MU-X', ['mu-x', 'mux']],
      ['Trooper', ['trooper']],
    ],
  },
  {
    name: 'Infiniti',
    aliases: ['infiniti', '英菲尼迪'],
    models: [
      ['QX56', ['qx56']],
      ['QX80', ['qx80']],
      ['FX35', ['fx35']],
      ['G35', ['g35']],
    ],
  },
  {
    name: 'Acura',
    aliases: ['acura', '讴歌'],
    models: [
      ['MDX', ['mdx']],
      ['RDX', ['rdx']],
      ['TLX', ['tlx']],
    ],
  },
  {
    name: 'GAC',
    aliases: ['gac', '传祺', '广汽'],
    models: [
      ['GS3', ['gs3']],
      ['GS4', ['gs4']],
      ['GS8', ['gs8']],
      ['GN8', ['gn8']],
    ],
  },
  {
    name: 'BYD',
    aliases: ['byd', '比亚迪'],
    models: [
      ['F3', ['f3']],
      ['Song', ['song']],
      ['Tang', ['tang']],
      ['Han', ['han']],
      ['Qin', ['qin']],
      ['Atto 3', ['atto 3', 'atto3']],
    ],
  },
  {
    name: 'Geely',
    aliases: ['geely', '吉利'],
    models: [
      ['Emgrand', ['emgrand']],
      ['Coolray', ['coolray']],
      ['Tugella', ['tugella']],
      ['Okavango', ['okavango']],
    ],
  },
  {
    name: 'Chery',
    aliases: ['chery', '奇瑞'],
    models: [
      ['Tiggo 3', ['tiggo 3', 'tiggo3']],
      ['Tiggo 4', ['tiggo 4', 'tiggo4']],
      ['Tiggo 7', ['tiggo 7', 'tiggo7']],
      ['Tiggo 8', ['tiggo 8', 'tiggo8']],
    ],
  },
  {
    name: 'Haval',
    aliases: ['haval', '哈弗'],
    models: [
      ['H2', ['h2']],
      ['H6', ['h6']],
      ['Jolion', ['jolion']],
      ['H9', ['h9']],
    ],
  },
  {
    name: 'Changan',
    aliases: ['changan', '长安'],
    models: [
      ['CS35', ['cs35']],
      ['CS55', ['cs55']],
      ['CS75', ['cs75']],
      ['Eado', ['eado']],
    ],
  },
  {
    name: 'Great Wall',
    aliases: ['great wall', '长城'],
    models: [
      ['Wingle', ['wingle']],
      ['Steed', ['steed']],
      ['Poer', ['poer']],
    ],
  },
  {
    name: 'Dongfeng',
    aliases: ['dongfeng', '东风'],
    models: [
      ['AX7', ['ax7']],
      ['Rich', ['rich']],
      ['DF6', ['df6']],
    ],
  },
  {
    name: 'Wuling',
    aliases: ['wuling', '五菱'],
    models: [
      ['Hongguang', ['hongguang']],
      ['Mini EV', ['mini ev', 'miniev']],
      ['Rongguang', ['rongguang']],
    ],
  },
]);

// 这些车型词在英文里太常见，单独出现时不参与「汽车销售帖」判定。
const GENERIC_MODEL_WORDS = new Set([
  'accord', 'city', 'fit', 'focus', 'escape', 'edge', 'pilot', 'song', 'tang', 'han',
  'qin', 'rio', 'genesis', 'compass', 'ranger', 'explorer', 'discovery', 'defender',
  'every', 'rich',
  // 这些车型词也是常见英文名词，单独出现不足以证明是汽车帖。
  'swift', 'odyssey', 'wrangler', 'patrol', 'vogue',
]);

const MODEL_KEYWORDS = Object.freeze(
  [...new Set(
    BRAND_CATALOG.flatMap((brand) => brand.models.flatMap(([, aliases]) => aliases)),
  )]
    .filter((alias) => /^[a-z][a-z0-9-]*$/.test(alias))
    .filter((alias) => alias.length >= 4 && !GENERIC_MODEL_WORDS.has(alias)),
);

/* ------------------------------------------------------------------ */
/* 汽车销售帖识别                                                       */
/* ------------------------------------------------------------------ */

/**
 * 判断一段正文是不是汽车销售帖。
 * 规则：出现车辆/品牌/车型信号，且再出现强交易信号之一：
 * 价格/币种、19xx-20xx 年款、里程、或明确的出售/for sale/selling/tokunbo。
 * 车况词（new/used/clean/brand new）和 available 本身不算交易信号，
 * 避免 "Got my new car today"、"auto repair services available" 这类误判。
 * 返回 { isCarSale, matchedKeywords, categories }。
 */
export function classifyCarSale(rawText) {
  const original = cleanInline(rawText);
  const text = original.toLowerCase();
  const matched = [];
  const categories = new Set();

  if (text === '') {
    return { isCarSale: false, matchedKeywords: [], categories: [] };
  }

  const push = (term, category) => {
    categories.add(category);
    const value = stringOrNull(term);
    if (value && !matched.includes(value)) matched.push(value);
  };

  for (const term of VEHICLE_KEYWORDS) {
    if (findTerm(text, term) !== -1) push(term, 'vehicle');
  }
  for (const term of MODEL_KEYWORDS) {
    if (findTerm(text, term) !== -1) push(term, 'model');
  }
  for (const term of SALE_KEYWORDS) {
    if (findTerm(text, term) !== -1) push(term, 'sale');
  }
  for (const term of PRICE_KEYWORDS) {
    if (findTerm(text, term) !== -1) push(term, 'price');
  }

  const price = extractPrice(original);
  if (price) push(price, 'price');

  const year = text.match(YEAR_PATTERN);
  if (year) push(year[0], 'year');

  const mileage = text.match(MILEAGE_PATTERN);
  if (mileage) push(mileage[0].replace(/\s+/g, ' ').trim(), 'mileage');

  for (const term of CONDITION_KEYWORDS) {
    if (findTerm(text, term) !== -1) push(term, 'condition');
  }

  const hasVehicle = categories.has('vehicle') || categories.has('model');
  // 注意：condition 不参与判定，new/used/clean 单独出现不足以证明在卖车。
  const hasTradeSignal = ['sale', 'price', 'year', 'mileage']
    .some((category) => categories.has(category));

  return {
    isCarSale: hasVehicle && hasTradeSignal,
    matchedKeywords: matched,
    categories: ['vehicle', 'model', 'sale', 'price', 'year', 'mileage', 'condition']
      .filter((category) => categories.has(category)),
  };
}

/* ------------------------------------------------------------------ */
/* 车型 / 价格 / 位置                                                   */
/* ------------------------------------------------------------------ */

const PRICE_PATTERNS = Object.freeze([
  // ₦2,500,000 / N2.5m / NGN 2,500,000 / Naira 2.5 million
  /(?:₦|\bngn\b|\bnaira\b|\bN(?=\s?\d))\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|bn|b|million|billion|thousand)?/i,
  // $12,800 / USD 12,800 / US$ 12.8k
  /(?:us\$|\$|\busd\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million|thousand)?/i,
  // ¥120,000 / CNY 120,000
  /(?:¥|\bcny\b|\brmb\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:万|k|m)?/i,
  // 12,800 USD / 2.5m naira / 120,000 naira
  /\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million|thousand)?\s*(?:naira|ngn|usd|dollars?)/i,
  // 18万 / 12万元 / 8千
  /\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:万|千)\s*(?:元|人民币)?/,
  // 6.5m / 2.5M（尼日利亚常见的百万缩写；排除 km / miles）
  /\b\d+(?:\.\d+)?\s*m\b(?!\s*(?:km|kms|miles?|kilometers?|kilometres?))/i,
  // 纯千分位数字：2,500,000；排除 45,000km 这类里程
  /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![0-9])(?!\s*(?:km|kms|miles?|kilometers?|kilometres?)\b)/,
]);

/** 从正文里抽第一个像价格的片段；抽不到返回 null，不做单位换算。 */
export function extractPrice(rawText) {
  const text = cleanInline(rawText);
  if (text === '') return null;
  for (const pattern of PRICE_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      const value = cleanInline(match[0]);
      if (value !== '') return value;
    }
  }
  return null;
}

/**
 * 车型：优先「品牌 + 车型」，只有品牌时返回品牌名，都没有返回 null。
 * 例如 "Toyota Camry" / "Mercedes-Benz C300" / "Honda CR-V"。
 */
export function extractModel(rawText) {
  const text = ` ${cleanInline(rawText).toLowerCase()} `;
  if (text.trim() === '') return null;

  const brandMatches = [];
  for (const brand of BRAND_CATALOG) {
    for (const alias of brand.aliases) {
      const index = findTerm(text, alias);
      if (index !== -1) brandMatches.push({ brand, alias, index });
    }
  }
  brandMatches.sort((a, b) => a.index - b.index || b.alias.length - a.alias.length);
  const primary = brandMatches[0] ?? null;

  const modelMatches = [];
  for (const brand of BRAND_CATALOG) {
    for (const [modelName, aliases] of brand.models) {
      let best = null;
      for (const alias of aliases) {
        const index = findTerm(text, alias);
        if (index === -1) continue;
        if (!best || index < best.index || (index === best.index && alias.length > best.alias.length)) {
          best = { index, alias, modelName };
        }
      }
      if (best) modelMatches.push({ brand, ...best });
    }
  }
  modelMatches.sort((a, b) => a.index - b.index || b.alias.length - a.alias.length);

  const sameBrand = primary ? modelMatches.find((match) => match.brand === primary.brand) : null;
  const chosen = sameBrand ?? modelMatches[0] ?? null;
  if (chosen) return `${chosen.brand.name} ${chosen.modelName}`;
  if (primary) return primary.brand.name;
  return null;
}

const LOCATIONS = Object.freeze([
  { name: 'Lagos', aliases: ['lagos', '拉各斯'] },
  { name: 'Ikeja', aliases: ['ikeja'] },
  { name: 'Lekki', aliases: ['lekki'] },
  { name: 'Ajah', aliases: ['ajah'] },
  { name: 'Yaba', aliases: ['yaba'] },
  { name: 'Surulere', aliases: ['surulere'] },
  { name: 'Festac', aliases: ['festac'] },
  { name: 'Victoria Island', aliases: ['victoria island'] },
  { name: 'Abuja', aliases: ['abuja', '阿布贾'] },
  { name: 'Wuse', aliases: ['wuse'] },
  { name: 'Gwarinpa', aliases: ['gwarinpa'] },
  { name: 'Kubwa', aliases: ['kubwa'] },
  { name: 'Kano', aliases: ['kano'] },
  { name: 'Kaduna', aliases: ['kaduna'] },
  { name: 'Zaria', aliases: ['zaria'] },
  { name: 'Ibadan', aliases: ['ibadan'] },
  { name: 'Abeokuta', aliases: ['abeokuta'] },
  { name: 'Ilorin', aliases: ['ilorin'] },
  { name: 'Jos', aliases: ['jos'] },
  { name: 'Enugu', aliases: ['enugu'] },
  { name: 'Onitsha', aliases: ['onitsha'] },
  { name: 'Nnewi', aliases: ['nnewi'] },
  { name: 'Aba', aliases: ['aba'] },
  { name: 'Uyo', aliases: ['uyo'] },
  { name: 'Calabar', aliases: ['calabar'] },
  { name: 'Port Harcourt', aliases: ['port harcourt', 'portharcourt'] },
  { name: 'Warri', aliases: ['warri'] },
  { name: 'Asaba', aliases: ['asaba'] },
  { name: 'Benin City', aliases: ['benin city'] },
  { name: 'Owerri', aliases: ['owerri'] },
  { name: 'Akure', aliases: ['akure'] },
  { name: 'Makurdi', aliases: ['makurdi'] },
  { name: 'Maiduguri', aliases: ['maiduguri'] },
  { name: 'Sokoto', aliases: ['sokoto'] },
  { name: 'Katsina', aliases: ['katsina'] },
  { name: 'Bauchi', aliases: ['bauchi'] },
  { name: 'Yola', aliases: ['yola'] },
  { name: 'Minna', aliases: ['minna'] },
  { name: 'Lokoja', aliases: ['lokoja'] },
  { name: 'Osogbo', aliases: ['osogbo'] },
  { name: 'Ado Ekiti', aliases: ['ado ekiti'] },
  { name: 'Ilesa', aliases: ['ilesa'] },
  { name: 'Ogbomoso', aliases: ['ogbomoso'] },
  { name: 'Ijebu Ode', aliases: ['ijebu ode'] },
  { name: 'Sagamu', aliases: ['sagamu'] },
  { name: '北京', aliases: ['北京'] },
  { name: '上海', aliases: ['上海'] },
  { name: '广州', aliases: ['广州'] },
  { name: '深圳', aliases: ['深圳'] },
  { name: '成都', aliases: ['成都'] },
  { name: '重庆', aliases: ['重庆'] },
  { name: '杭州', aliases: ['杭州'] },
  { name: '武汉', aliases: ['武汉'] },
  { name: '西安', aliases: ['西安'] },
  { name: '天津', aliases: ['天津'] },
  { name: '南京', aliases: ['南京'] },
  { name: '苏州', aliases: ['苏州'] },
  { name: '郑州', aliases: ['郑州'] },
  { name: '长沙', aliases: ['长沙'] },
  { name: '青岛', aliases: ['青岛'] },
  { name: '东莞', aliases: ['东莞'] },
  { name: '佛山', aliases: ['佛山'] },
  { name: '宁波', aliases: ['宁波'] },
  { name: '厦门', aliases: ['厦门'] },
  { name: '济南', aliases: ['济南'] },
  { name: '沈阳', aliases: ['沈阳'] },
  { name: '昆明', aliases: ['昆明'] },
  { name: '合肥', aliases: ['合肥'] },
  { name: '福州', aliases: ['福州'] },
  { name: '无锡', aliases: ['无锡'] },
  { name: '石家庄', aliases: ['石家庄'] },
  { name: '太原', aliases: ['太原'] },
  { name: '南昌', aliases: ['南昌'] },
  { name: '贵阳', aliases: ['贵阳'] },
  { name: '南宁', aliases: ['南宁'] },
  { name: '海口', aliases: ['海口'] },
  { name: '兰州', aliases: ['兰州'] },
  { name: '银川', aliases: ['银川'] },
  { name: '西宁', aliases: ['西宁'] },
  { name: '乌鲁木齐', aliases: ['乌鲁木齐'] },
  { name: '拉萨', aliases: ['拉萨'] },
  { name: '呼和浩特', aliases: ['呼和浩特'] },
  { name: '哈尔滨', aliases: ['哈尔滨'] },
  { name: '长春', aliases: ['长春'] },
  { name: '泉州', aliases: ['泉州'] },
  { name: '温州', aliases: ['温州'] },
  { name: '珠海', aliases: ['珠海'] },
  { name: '中山', aliases: ['中山'] },
  { name: '惠州', aliases: ['惠州'] },
  { name: '常州', aliases: ['常州'] },
  { name: '南通', aliases: ['南通'] },
  { name: '徐州', aliases: ['徐州'] },
  { name: '洛阳', aliases: ['洛阳'] },
  { name: '烟台', aliases: ['烟台'] },
  { name: '潍坊', aliases: ['潍坊'] },
  { name: '临沂', aliases: ['临沂'] },
  { name: '唐山', aliases: ['唐山'] },
  { name: '保定', aliases: ['保定'] },
]);

/** 位置：从已知的尼日利亚州/城市与中文城市里取最早出现的一个；抽不到给 null。 */
export function extractLocation(rawText) {
  const text = ` ${cleanInline(rawText).toLowerCase()} `;
  if (text.trim() === '') return null;

  let best = null;
  for (const location of LOCATIONS) {
    for (const alias of location.aliases) {
      const index = findTerm(text, alias);
      if (index === -1) continue;
      if (!best || index < best.index || (index === best.index && alias.length > best.alias.length)) {
        best = { name: location.name, index, alias };
      }
    }
  }
  return best?.name ?? null;
}

/** 车型、价格、位置三件套；任一抽不到就是 null，不臆造。 */
export function extractCarFields(rawText) {
  return {
    model: extractModel(rawText),
    price: extractPrice(rawText),
    location: extractLocation(rawText),
  };
}

/* ------------------------------------------------------------------ */
/* 回复购买意向                                                         */
/* ------------------------------------------------------------------ */

const BUY_TERMS = Object.freeze([
  '购买', '想买', '我要买', '要买', '想要', '有意', '感兴趣', '有兴趣', '诚心买',
  '准备买', '买下', '订车', '预订',
  'interested', 'i want to buy', 'want to buy', 'willing to buy', 'ready to buy',
  'buying', 'buy', 'serious buyer', 'buyer here', 'i need this', 'i want this',
  'i will take', 'book it', 'reserve it', 'i am interested', "i'm interested",
  'im interested', 'i am ready',
]);

// 强询问信号：本身就和价格/可售状态直接相关，单独出现即可判 ask。
const STRONG_ASK_TERMS = Object.freeze([
  '怎么卖', '多少钱', '什么价', '价格', '价钱', '售价', '多少', '还有吗',
  'how much', 'price', 'what price', 'available', 'still available',
  'is this available', 'last price', 'negotiable', '最低价',
]);

// 弱询问信号：pm/dm/contact/details/where/condition/location 之类单独出现太泛，
// 只有当同一句里同时出现车/车型/价格上下文时才判 ask。
const GENERIC_ASK_TERMS = Object.freeze([
  '联系', '联系方式', '电话', '微信', '在吗', '可看车', '看车', '分期', '公里数',
  '车况', '车在哪', '地址',
  'pm', 'dm', 'pm me', 'dm me', 'ask', 'asking', 'details', 'info', 'more info',
  'contact', 'whatsapp', 'phone', 'mileage', 'location', 'where', 'condition',
  'can i see', 'test drive',
]);

const NEGATION_PATTERNS = Object.freeze([
  /\b(?:not|never|no longer|isn'?t|aren'?t|ain'?t|wasn'?t|weren'?t|don'?t|doesn'?t|didn'?t)\s+(?:really\s+|actually\s+)?(?:interested|buying|a buyer|ready to buy|want(?:ing)? (?:to buy|it)|need it)\b/i,
  /(?:不买|不想买|不感兴趣|没兴趣|不想要|不需要|买不起|不考虑|不打算买|暂不购买)/,
]);

const VALID_INTENTS = new Set(['buy', 'ask', 'other']);

function matchTerms(text, terms) {
  const matched = [];
  for (const term of terms) {
    if (findTerm(text, term) !== -1 && !matched.includes(term)) matched.push(term);
  }
  return matched;
}

/** 评论里是否出现了车/车型/价格上下文，用于给弱询问词放行。 */
function hasCarContext(text) {
  if (extractPrice(text)) return true;
  return VEHICLE_KEYWORDS.some((term) => findTerm(text, term) !== -1)
    || MODEL_KEYWORDS.some((term) => findTerm(text, term) !== -1)
    || PRICE_KEYWORDS.some((term) => findTerm(text, term) !== -1);
}

function isNegated(text) {
  return NEGATION_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 回复意向分类：buy > ask > other。
 * - 否定句（not interested / not buying / 我不买）不判 buy；
 * - 弱询问词（pm/dm/details/where/condition/location）必须与车/价格同现才判 ask。
 * 同时命中时 matchedKeywords 只保留胜出类别的关键词。
 */
export function classifyIntent(rawComment) {
  const text = cleanInline(rawComment).toLowerCase();
  if (text === '') return { intent: 'other', matchedKeywords: [] };

  const buy = isNegated(text) ? [] : matchTerms(text, BUY_TERMS);
  if (buy.length > 0) return { intent: 'buy', matchedKeywords: buy };

  const strongAsk = matchTerms(text, STRONG_ASK_TERMS);
  if (strongAsk.length > 0) return { intent: 'ask', matchedKeywords: strongAsk };

  const genericAsk = matchTerms(text, GENERIC_ASK_TERMS);
  if (genericAsk.length > 0 && hasCarContext(text)) {
    return { intent: 'ask', matchedKeywords: genericAsk };
  }

  return { intent: 'other', matchedKeywords: [] };
}

/* ------------------------------------------------------------------ */
/* Facebook 主页链接                                                    */
/* ------------------------------------------------------------------ */

const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);

// 单段路径里这些是 Facebook 功能页，不是用户主页。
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
 * 解析 Facebook 用户主页链接。接受：
 *   /<username>、/profile.php?id=<数字>、/people/<name>/<数字>
 * /people/<name>/<id> 统一归一到 /profile.php?id=<id>，避免同一用户因 name
 * 段不同被去重失败。拒绝群组、公共主页功能页、/photo、/reel、/watch、
 * /home、/comet、/stories 等明显非用户链接。
 * 返回 { profileUrl, userId }；userId 优先数字 ID，否则退回 vanity 用户名。
 *
 * 说明：Facebook 的 URL 无法可靠区分用户主页与公共主页（Page），
 * 单段 vanity 路径按用户处理是 best-effort，manifest 里已注明。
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

  // Facebook 外链跳转包装：/l.php?u=<encoded>
  if (url.pathname === '/l.php') {
    const target = url.searchParams.get('u');
    return target ? parseProfileLink(target, baseUrl) : null;
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  if (segments[0] === 'profile.php') {
    // sk=followers/following/... 是主页的某个标签，不作为「一个用户主页」收集。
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
 * 返回 [{ name, profileUrl, userId }]，name 取锚文本，UI 文案或过长文本给 null。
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
    // 关注卡片里的锚文本常带一个 "Follow" 后缀，去掉；纯 UI 文案一律当无名。
    const name = cleanInline(rawName).replace(PROFILE_UI_SUFFIX, '').trim();
    out.push({
      name: name && name.length <= 80 && !PROFILE_UI_LABELS.test(name) ? name : null,
      profileUrl: profile.profileUrl,
      userId: profile.userId,
    });
  }

  return out;
}

/**
 * 由主页地址构造 Following 标签地址。
 *   /username            -> /username/following
 *   /profile.php?id=N    -> /profile.php?id=N&sk=following
 *   /people/<name>/<N>   -> /profile.php?id=N&sk=following（people 已归一）
 * 注意不能简单拼 `${profileUrl}/following`，数字主页会得到无效地址。
 */
export function buildFollowingTabUrl(profileUrl) {
  const profile = parseProfileLink(profileUrl);
  if (!profile) return null;
  if (profile.profileUrl.startsWith('https://www.facebook.com/profile.php?id=')) {
    return `${profile.profileUrl}&sk=following`;
  }
  return `${profile.profileUrl}/following`;
}

const POST_PATH_PATTERNS = Object.freeze([
  /^\/[^/]+\/posts\/[^/]+$/,
  /^\/posts\/[^/]+$/,
  /^\/permalink\/[^/]+$/,
  /^\/share\/p\/[^/]+$/,
  /^\/[^/]+\/photos\/[^/]+(?:\/[^/]+)?$/,
]);

/**
 * 解析帖子永久链接（从帖子卡片里的一堆锚点中挑出真正的 permalink）。
 * 接受 /<user>/posts/<id>、/posts/<id>、/permalink/<id>、/share/p/<id>、
 * /story.php?story_fbid=…&id=…、/permalink.php?…，以及
 * /photo/?fbid=…、/photo.php?fbid=…、/<user>/photos/a…（图片型车源帖）。
 * 其余返回 null。
 */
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
  if (pathname === '/photo' || pathname === '/photo.php') {
    const fbid = url.searchParams.get('fbid');
    if (!fbid) return null;
    const params = new URLSearchParams({ fbid });
    for (const key of ['set', 'id']) {
      const value = url.searchParams.get(key);
      if (value) params.set(key, value);
    }
    // 保留 Facebook 实际的 /photo/?fbid=… 形式。
    const photoPath = pathname === '/photo' ? '/photo/' : pathname;
    return `https://www.facebook.com${photoPath}?${params.toString()}`;
  }

  if (POST_PATH_PATTERNS.some((pattern) => pattern.test(pathname))) {
    return `https://www.facebook.com${pathname}`;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 评论 HTML 解析（夹具 / 单测）                                        */
/* ------------------------------------------------------------------ */

function isArticleNode(node) {
  return node?.tag !== '#text' && String(attr(node, 'role') || '').toLowerCase() === 'article';
}

function articleDepth(node) {
  let depth = 0;
  let cursor = closest(node, isArticleNode);
  while (cursor) {
    depth += 1;
    cursor = closest(cursor, isArticleNode);
  }
  return depth;
}

/**
 * 从评论 aria-label（"Comment by John Doe 2 hrs ago"）里取作者名。
 * 定位不到 "Comment by" 前缀时返回 null，由调用方退回锚文本。
 */
export function parseCommentAuthorName(label) {
  const text = cleanInline(label);
  const match = /^comment by\s+(.+)$/i.exec(text);
  if (!match) return null;
  return cleanInline(
    match[1]
      .replace(/\s+\d+\s*(?:s|m|h|d|w|y|min|mins|hr|hrs|day|days|week|weeks|month|months|year|years)(?:\s+ago)?$/i, '')
      .replace(/\s+(?:yesterday|today|just now)$/i, ''),
  ) || null;
}

const COMMENT_UI_LABELS = /^(?:like|reply|share|comment|see more|view more|follow|following|message|more|edited|点赞|回复|分享|评论|查看更多|关注|发消息|更多|已编辑)$/i;

function parseCommentArticle(article, baseUrl) {
  const anchors = findAll(article, (node) => node.tag === 'a' && (attr(node, 'href') || '').trim() !== '')
    .filter((node) => closest(node, isArticleNode) === article);

  let profile = null;
  let anchorName = null;
  for (const anchor of anchors) {
    const parsed = parseProfileLink(attr(anchor, 'href'), baseUrl);
    if (!parsed) continue;
    profile = parsed;
    anchorName = cleanInline(textContent(anchor)) || null;
    break;
  }

  const name = parseCommentAuthorName(attr(article, 'aria-label')) ?? anchorName;

  let comment = null;
  const textNodes = findAll(article, (node) => {
    if (node.tag !== 'div') return false;
    const dir = String(attr(node, 'dir') || '').toLowerCase();
    const message = String(attr(node, 'data-ad-preview') || '').toLowerCase();
    return dir === 'auto' || message === 'message';
  }).filter((node) => closest(node, isArticleNode) === article)
    .filter((node) => closest(node, (parent) => parent.tag === 'a') === null);

  for (const node of textNodes) {
    const value = cleanInline(textContent(node));
    if (value === '' || COMMENT_UI_LABELS.test(value)) continue;
    if (!comment || value.length > comment.length) comment = value;
  }

  let postedAt = null;
  const time = findAll(article, (node) => node.tag === 'time')
    .find((node) => closest(node, isArticleNode) === article);
  if (time) {
    postedAt = stringOrNull(attr(time, 'datetime')) ?? stringOrNull(textContent(time));
  }

  if (!name && !comment) return null;
  return {
    name: name ?? null,
    profileUrl: profile?.profileUrl ?? null,
    comment,
    postedAt,
  };
}

/**
 * 从夹具 HTML 抽评论：
 *   - 只有一层 article 时（评论区域），取顶层 article
 *   - 有帖子 article 包裹评论时，取 depth === 1 的 article
 *   - depth >= 2 的回复的回复忽略
 * 返回 [{ name, profileUrl, comment, postedAt }]。
 */
export function parseCommentsFromHtml(html, baseUrl = 'https://www.facebook.com/') {
  const root = parseHtml(html);
  const articles = findAll(root, isArticleNode).map((node) => ({ node, depth: articleDepth(node) }));
  if (articles.length === 0) return [];

  const hasNested = articles.some((entry) => entry.depth === 1);
  const candidates = hasNested
    ? articles.filter((entry) => entry.depth === 1)
    : articles.filter((entry) => entry.depth === 0);

  const comments = [];
  for (const { node } of candidates) {
    const parsed = parseCommentArticle(node, baseUrl);
    if (parsed) comments.push(parsed);
  }
  return comments;
}

/* ------------------------------------------------------------------ */
/* 结果整形                                                             */
/* ------------------------------------------------------------------ */

function normalizeCarObject(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    model: stringOrNull(item.model),
    price: stringOrNull(item.price),
    location: stringOrNull(item.location),
  };
}

/** 单条回复用户：intent 缺省时按 comment 现算；matchedKeywords 只保留胜出类别。 */
export function normalizeReplier(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const comment = stringOrNull(item.comment);

  let intent = typeof item.intent === 'string' ? item.intent.toLowerCase() : null;
  let matchedKeywords;
  if (VALID_INTENTS.has(intent)) {
    matchedKeywords = Array.isArray(item.matchedKeywords)
      ? item.matchedKeywords.map((keyword) => stringOrNull(keyword)).filter(Boolean)
      : [];
  } else {
    const classified = classifyIntent(comment ?? '');
    intent = classified.intent;
    matchedKeywords = classified.matchedKeywords;
  }

  return {
    userId: stringOrNull(item.userId),
    profileUrl: stringOrNull(item.profileUrl),
    name: stringOrNull(item.name),
    comment,
    intent,
    matchedKeywords,
    // 回复归属哪条帖子、那篇帖子的车源字段，便于下游按帖子聚合。
    sourcePostUrl: stringOrNull(item.sourcePostUrl),
    car: item.car && typeof item.car === 'object' && !Array.isArray(item.car)
      ? normalizeCarObject(item.car)
      : null,
  };
}

const REPLIER_RANK = Object.freeze({ buy: 3, ask: 2, other: 1 });

/**
 * 把一条帖子的回复合并进用户级 Map：
 *   - 排除卖家自己的主页（卖家常在帖子下回复买家）；
 *   - 同一回复用户在不同帖子下出现时按主页去重，保留意向最强的一条；
 *   - 每条回复带上 sourcePostUrl / car，注明来自哪条帖子。
 * 返回同一个 Map（便于在循环里累积）。纯函数，可直接单测。
 */
export function mergeRepliers(
  target,
  rawRepliers,
  { sellerProfileUrl = null, postUrl = null, car = null } = {},
) {
  const map = target instanceof Map ? target : new Map();
  const seller = stringOrNull(sellerProfileUrl);
  const postCar = car && typeof car === 'object' && !Array.isArray(car)
    ? normalizeCarObject(car)
    : null;

  for (const raw of Array.isArray(rawRepliers) ? rawRepliers : []) {
    const replier = normalizeReplier({
      ...(raw && typeof raw === 'object' ? raw : {}),
      sourcePostUrl: raw?.sourcePostUrl ?? postUrl,
      car: raw?.car ?? postCar,
    });
    if (seller && replier.profileUrl === seller) continue;

    const key = replier.profileUrl || replier.name;
    if (!key) continue;

    const existing = map.get(key);
    if (!existing) {
      map.set(key, replier);
    } else if ((REPLIER_RANK[replier.intent] ?? 0) > (REPLIER_RANK[existing.intent] ?? 0)) {
      map.set(key, replier);
    }
  }

  return map;
}

/** 单条帖子：car 缺省时从 text 现抽，抽不到给 null。 */
export function normalizeLeadPost(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const text = stringOrNull(item.text);

  const car = item.car && typeof item.car === 'object' && !Array.isArray(item.car)
    ? normalizeCarObject(item.car)
    : extractCarFields(text ?? '');

  return {
    url: stringOrNull(item.url),
    text,
    postedAt: stringOrNull(item.postedAt),
    car,
  };
}

/** 单个被关注用户：posts / repliers 统一整形，数组缺失按空数组处理。 */
export function normalizeUser(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    name: stringOrNull(item.name),
    profileUrl: stringOrNull(item.profileUrl),
    posts: Array.isArray(item.posts) ? item.posts.map(normalizeLeadPost) : [],
    repliers: Array.isArray(item.repliers) ? item.repliers.map(normalizeReplier) : [],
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

function nonNegativeInt(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.round(number));
}

/**
 * 页面明确显示有评论、但一条都没抽出来时，必须记为 comments_unavailable，
 * 不能把「抽不到」伪装成「这条帖子没人回复」。
 */
export function shouldReportCommentsUnavailable(visibleCount, extractedCount) {
  const visible = Number(visibleCount);
  const extracted = Number(extractedCount);
  return Number.isFinite(visible) && visible > 0 && Number.isFinite(extracted) && extracted === 0;
}

// 常规原因（帖子不在时间窗/时间不可读）可以大量出现；
// 非例行原因优先保留，避免被 buildLeadResult 的 200 条上限挤掉。
const ROUTINE_SKIP_REASONS = new Set(['outside_window', 'posted_at_unknown']);

/**
 * 输出固定形状：
 *   { users, scannedUsers, scannedPosts, totalLeads, skipped, tookMs }
 * totalLeads = intent 为 buy 或 ask 的回复用户数（同一用户在同一帖子下已去重）。
 */
export function buildLeadResult({
  users = [],
  scannedUsers,
  scannedPosts,
  skipped = [],
  tookMs = 0,
} = {}) {
  const list = (Array.isArray(users) ? users : []).map(normalizeUser);
  const totalLeads = list.reduce(
    (sum, user) => sum + user.repliers.filter((replier) => replier.intent === 'buy' || replier.intent === 'ask').length,
    0,
  );
  const derivedPosts = list.reduce((sum, user) => sum + user.posts.length, 0);

  // 先去重，再让非例行原因排在前面，最后截断到 SKIPPED_LIMIT。
  const seenSkipped = new Set();
  const dedupedSkipped = [];
  for (const raw of Array.isArray(skipped) ? skipped : []) {
    const entry = normalizeSkipped(raw);
    const key = `${entry.stage}|${entry.target}|${entry.reason}`;
    if (seenSkipped.has(key)) continue;
    seenSkipped.add(key);
    dedupedSkipped.push(entry);
  }
  const skippedList = dedupedSkipped
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (
      Number(ROUTINE_SKIP_REASONS.has(a.entry.reason))
      - Number(ROUTINE_SKIP_REASONS.has(b.entry.reason))
      || a.index - b.index
    ))
    .slice(0, SKIPPED_LIMIT)
    .map(({ entry }) => entry);

  return {
    users: list,
    scannedUsers: nonNegativeInt(scannedUsers, list.length),
    scannedPosts: nonNegativeInt(scannedPosts, derivedPosts),
    totalLeads,
    skipped: skippedList,
    tookMs: nonNegativeInt(tookMs, 0),
  };
}
