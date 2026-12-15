// facebook.market_scan 的纯函数层：
//   - normalizeParams                 参数默认值、边界与节奏参数
//   - computeDeadline                 执行预算
//   - parseFacebookTime / isWithinWindow  时间窗
//   - URL 归一/过滤                    只保留 facebook.com 家族 https
//   - extractContact                  电话/WhatsApp/邮箱
//   - extractVehiclesFromText         多车拆分与车型/价格/货币/里程/车况
//   - classifyPostText / classifyInquiryText  见 terms.mjs（本地术语表硬判定）
//   - buildMarketReport               契约 §3 输出整形（上限、排序、截断）
//
// 这里不 import 浏览器、网络或 sidecar 内部模块；`node --test` 直接覆盖。
// 术语表由调用方加载 JSON 后传入（buildTermSets），分类函数本身不读文件、不联网。

import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  COUNTRY_TABLE,
  countryInfo,
  countryNameOf,
  detectCity,
  detectCountryName,
  detectCurrency,
  detectLanguage,
  detectLocation,
  detectLocationLoose,
  detectPhoneCountry,
  detectVietnameseScript,
  findTerm,
  inferCountry,
  matchesCountryFilters,
  normalizeForMatch,
  regionOf,
} from './country.mjs';
import {
  buildTermSets,
  classifyInquiryText,
  classifyPersonTerms,
  classifyPostText,
  hasMeaningfulText,
  isNegated,
  matchBuyerTerms,
  matchSaleTerms,
  matchTermList,
  matchVehicleTerms,
} from './terms.mjs';
// Reels 采集面的 URL 归一纯函数（reels.mjs 再 import 本文件的 parseProfileLink）。
import { normalizeReelUrl, normalizeReelsUrl } from './reels.mjs';

export {
  COUNTRY_TABLE,
  buildTermSets,
  classifyInquiryText,
  classifyPersonTerms,
  classifyPostText,
  countryInfo,
  countryNameOf,
  detectCity,
  detectCountryName,
  detectCurrency,
  detectLanguage,
  detectLocation,
  detectLocationLoose,
  detectPhoneCountry,
  detectVietnameseScript,
  findTerm,
  hasMeaningfulText,
  inferCountry,
  isNegated,
  matchBuyerTerms,
  matchesCountryFilters,
  matchSaleTerms,
  matchTermList,
  matchVehicleTerms,
  normalizeForMatch,
  regionOf,
};

export const SKILL_ID = 'facebook.market_scan';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const X_DAYS_DEFAULT = 30;
export const X_DAYS_MIN = 1;
export const X_DAYS_MAX = 30;
/** 单次扫描最多读取的帖子数（所有主页/群组合计）。 */
export const MAX_POSTS_PER_SCAN = 30;

/** source=feed：单次最多分析的推荐帖数。 */
export const MAX_POSTS_DEFAULT = 50;
export const MAX_POSTS_MIN = 1;
export const MAX_POSTS_MAX = 200;

export const FEED_KINDS = Object.freeze(['home', 'related']);
/** 信息流噪音大，评论数不足的推荐帖不展开；feed 模式下 minComments 的默认值。 */
export const FEED_MIN_COMMENTS_DEFAULT = 3;

export const MAX_PEOPLE_DEFAULT = 200;
export const MAX_PEOPLE_MIN = 1;
export const MAX_PEOPLE_MAX = 500;

export const MAX_DEALERS_DEFAULT = 50;
export const MAX_DEALERS_MIN = 1;
export const MAX_DEALERS_MAX = 100;

export const MAX_POSTS_PER_DEALER_DEFAULT = 15;
export const MAX_POSTS_PER_DEALER_MIN = 1;
export const MAX_POSTS_PER_DEALER_MAX = 30;

export const MAX_COMMENTS_PER_POST_DEFAULT = 15;
export const MAX_COMMENTS_PER_POST_MIN = 1;
export const MAX_COMMENTS_PER_POST_MAX = 30;

// 帖子卡片可见评论数达到阈值时，即使没解析出具体车型也打开评论区挖询价客户。
// 0 = 沿用旧规则（只挖「在售且有车型」的帖子）。
export const MIN_COMMENTS_DEFAULT = 0;
export const MIN_COMMENTS_MIN = 0;
export const MIN_COMMENTS_MAX = 10000;

export const PROFILE_URLS_MAX = 200;

// Reels 采集面：默认从 /reels/ 信息流取，也可直接给 0–50 条 reel 直链；
// maxReels 限制单次实际打开的条数。
export const REELS_URL_DEFAULT = 'https://www.facebook.com/reels/';
export const REEL_URLS_MAX = 50;
export const MAX_REELS_DEFAULT = 30;
export const MAX_REELS_MIN = 1;
export const MAX_REELS_MAX = 100;

// 帖子搜索采集面：用关键词搜 Facebook 帖子，稳定命中「I need RAV4 / I buy Sienna」
// 这类求购帖（首页推荐流不稳定）。postSearchKeywords 必填，每个关键词最多打开
// maxPostsPerKeyword 张结果卡片。
export const POST_SEARCH_KEYWORDS_MAX = 20;
export const POST_SEARCH_KEYWORD_MAX_LENGTH = 80;
export const MAX_POSTS_PER_KEYWORD_DEFAULT = 10;
export const MAX_POSTS_PER_KEYWORD_MIN = 1;
export const MAX_POSTS_PER_KEYWORD_MAX = 30;
// search_posts 的时间过滤器：只看最近 N 天，默认跟随 xDays；Facebook 搜索默认
// 按相关性返回旧帖，实测 23 条候选里 14 条超过 30 天。
export const POST_SEARCH_SINCE_DAYS_MIN = 1;
export const POST_SEARCH_SINCE_DAYS_MAX = 90;

/**
 * 内置近似汇率：rates[X] = 1 USD 折合多少 X（与 vehicle.normalize 的 exchangeRates 同语义）。
 * 数值为 approximate（2025 年量级，仅用于同一批次内的价格比较），可由入参 exchangeRates 整体覆盖；
 * 汇率缺失或非法时 priceUsd 记 null，不臆造。
 */
export const DEFAULT_EXCHANGE_RATES = Object.freeze({
  base: 'USD',
  rates: Object.freeze({
    USD: 1,
    NGN: 1500,
    GHS: 15.5,
    KES: 129,
    TZS: 2700,
    UGX: 3700,
    ZAR: 18,
    EGP: 49,
    MAD: 9.8,
    XOF: 600,
    XAF: 600,
    ETB: 155,
    VND: 25400,
    IDR: 16000,
    THB: 34.5,
    MYR: 4.4,
    PHP: 58,
    KZT: 520,
    UZS: 12800,
    KGS: 87,
    RUB: 80,
    CNY: 7.2,
    AED: 3.6725,
    SAR: 3.75,
  }),
});

export const TIMEOUT_DEFAULT = 1800000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 1800000;

// 采集节奏（契约 §8）。单线程 + 随机间隔，所有等待都必须可被 signal 中断。
export const RHYTHM_DEFAULTS = Object.freeze({
  minDelayMs: 1200,
  maxDelayMs: 2500,
  profilePauseMs: 8000,
  postPauseMs: 2000,
  commentPauseMs: 2000,
  longPauseEvery: 10,
  longPauseMs: 45000,
  maxProfilesPerHour: 60,
});

export const RHYTHM_LIMITS = Object.freeze({
  minDelayMs: [200, 10000],
  maxDelayMs: [200, 30000],
  profilePauseMs: [3000, 30000],
  postPauseMs: [1000, 15000],
  commentPauseMs: [1000, 15000],
  longPauseEvery: [1, 50],
  longPauseMs: [15000, 120000],
  maxProfilesPerHour: [1, 240],
});

// 契约 §3 硬上限：300 customers、每 customer 30 vehicles、skipped 200、
// 结果 < 4 MiB。
export const CUSTOMER_LIMIT = 300;
export const VEHICLES_PER_CUSTOMER = 30;
export const SKIPPED_LIMIT = 200;
export const MAX_REPORT_BYTES = 4 * 1024 * 1024;
export const REPORT_BYTE_RESERVE = 64 * 1024;
export const EVIDENCE_TEXT_MAX = 500;
export const CUSTOMER_EVIDENCE_MAX = 5;
export const CUSTOMER_EVIDENCE_TEXT_MAX = 200;
export const POST_TEXT_MAX = 2000;
export const COMMENT_TEXT_MAX = 1000;

// group 只遍历 groupUrls，不再展开关注/好友名单；仍与 following/friends/both
// 并列，方便运营直接按入口类型创建任务并在报告里区分 sourceMode。
// search = 指定主页直扫（pageUrls / profileUrls），不读关注/好友名单。
// feed = 首页推荐信息流 / 相关帖子，只保留命中车辆术语的帖子，不读名单。
// reels = Reels 信息流 / 直链，按正文判在售与求购。
// search_posts = Facebook 帖子搜索（关键词），直接找求购帖，不读名单。
export const SOURCE_MODES = Object.freeze([
  'following', 'friends', 'both', 'group', 'search', 'feed', 'reels', 'search_posts', 'post',
]);
// dealer = 车商/经销商；exporter = 中国二手车出口商（供货方，单独筛选）。
export const CUSTOMER_TYPES = Object.freeze(['dealer', 'exporter', 'importer', 'procurement', 'buyer']);
export const RELATION_TYPES = Object.freeze(['sell', 'buy_intent', 'procure_intent']);
export const CUSTOMER_SOURCES = Object.freeze([
  'following', 'friends', 'group', 'search', 'comment', 'feed', 'reels', 'search_posts', 'post',
]);
// 报告顶层 sourceMode：单面用该面，多面用 mixed。
export const REPORT_SOURCE_MODES = Object.freeze([...SOURCE_MODES, 'mixed']);

const DAY_MS = 24 * 60 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 60 * 60 * 1000;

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
    .replace(/ /g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stringOrNull(value) {
  const text = cleanInline(typeof value === 'number' ? String(value) : value);
  return text === '' ? null : text;
}

function truncate(value, max) {
  const text = cleanInline(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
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
  if (parsed < min || parsed > max) throw invalid(`${name} must be between ${min} and ${max}`);
  return parsed;
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

function parseStringList(value, name, maxItems) {
  if (value === undefined || value === null || value === '') return [];
  let items;
  if (Array.isArray(value)) {
    items = value;
  } else if (typeof value === 'string') {
    items = value.split(/[,，\n]/);
  } else {
    throw invalid(`${name} must be an array of strings`);
  }
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string') throw invalid(`${name} must contain only strings`);
    const text = item.trim();
    if (!text) continue;
    if (text.length > 120) throw invalid(`${name} item is too long`);
    if (seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
    if (out.length > maxItems) throw invalid(`${name} supports at most ${maxItems} items`);
  }
  return out;
}

const KNOWN_REGIONS = new Set(
  Object.values(COUNTRY_TABLE).map((info) => info.region.toLowerCase()),
);

/** 区域名按 COUNTRY_TABLE 归一（大小写不敏感）；未知值原样保留。 */
export function canonicalRegion(value) {
  const text = cleanInline(typeof value === 'string' ? value : '');
  if (!text) return '';
  const lower = text.toLowerCase();
  for (const info of Object.values(COUNTRY_TABLE)) {
    if (info.region.toLowerCase() === lower) return info.region;
  }
  return text;
}

export function normalizeCountries(value) {
  // 出口目标国家配置默认就有 52 个，上限必须高于它，否则服务端注入即失败。
  return parseStringList(value, 'countries', 100).map((item) => {
    if (!/^[A-Za-z]{2}$/.test(item)) throw invalid(`countries must be ISO-2 codes (got ${item})`);
    return item.toUpperCase();
  });
}

/** 出口商来源国家：与目标国家 countries 分开配置；缺省 CN（中国出口商）。 */
export function normalizeExporterCountries(value) {
  if (value === undefined || value === null || value === '') return ['CN'];
  return parseStringList(value, 'exporterCountries', 100).map((item) => {
    if (!/^[A-Za-z]{2}$/.test(item)) throw invalid(`exporterCountries must be ISO-2 codes (got ${item})`);
    return item.toUpperCase();
  });
}

export function normalizeRegions(value) {
  return parseStringList(value, 'regions', 20).map(canonicalRegion).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* URL 过滤                                                             */
/* ------------------------------------------------------------------ */

const FACEBOOK_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
]);

export function isFacebookHttpsUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' && FACEBOOK_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 证据/输出 URL 统一成 https。非 facebook.com 家族返回 null。 */
export function sanitizeFacebookUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!FACEBOOK_HOSTS.has(host)) return null;
  return `https://www.facebook.com${url.pathname}${url.search}${url.hash}`;
}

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

/** 解析 Facebook 用户/公共主页链接，返回 { profileUrl, userId } 或 null。 */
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
    // 以前看到 sk 参数就拒绝，结果 Reels 作者链接
    // /profile.php?id=N&sk=reels_tab 全部被当成非主页，整条 Reel 丢弃。
    // sk 只是当前标签页（following/friends/reels_tab 等），归一成带 id 的主页即可。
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

  // 群组内的“作者/评论人”链接是 /groups/<gid>/user/<uid>/，不是单段 slug。
  // 不识别它会让群组车帖的作者全部落到 author_unavailable，帖子白打开。
  if (segments[0] === 'groups' && segments[2] === 'user'
    && segments.length >= 4 && /^\d{3,}$/.test(segments[3])) {
    const id = segments[3];
    return { profileUrl: `https://www.facebook.com/profile.php?id=${id}`, userId: id };
  }

  // 新版卡片/评论里的个人主页常渲染成 /marketplace/profile/<id>/。
  if (segments[0] === 'marketplace' && segments[1] === 'profile'
    && segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
    const id = segments[2];
    return { profileUrl: `https://www.facebook.com/profile.php?id=${id}`, userId: id };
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

/**
 * 首页推荐流/信息流帖子的作者择优：
 *   1) 卡片头部作者能解析成个人主页时优先用它（结构化，最贴近发帖人）；
 *   2) 否则用帖子详情页作者（群组帖常是 /groups/<gid>/user/<uid>/，parseProfileLink 已支持）；
 *   3) 两者都是群/Page/不可解析链接时返回 null，由调用方记 author_unavailable。
 * 群组卡片作者常被解析成群链接，不能因为卡片有链接就丢掉整帖。
 */
export function pickFeedAuthorHref(cardHref, pageHref) {
  const card = parseProfileLink(cardHref)?.profileUrl ?? null;
  if (card) return card;
  return parseProfileLink(pageHref)?.profileUrl ?? null;
}

const POST_PATH_PATTERNS = Object.freeze([
  /^\/[^/]+\/posts\/[^/]+$/,
  /^\/posts\/[^/]+$/,
  /^\/permalink\/[^/]+$/,
  /^\/share\/[pvr]\/[^/]+$/,
  /^\/[^/]+\/photos\/[^/]+(?:\/[^/]+)?$/,
  // 视频 / 短视频帖：主页视频列表和 reel 卡片的锚点大多长这样，
  // 之前漏掉导致这些帖子证据没有永久链接。
  /^\/[^/]+\/videos\/[^/]+$/,
  /^\/videos\/[^/]+$/,
  /^\/reel\/[^/]+$/,
  /^\/reels\/[^/]+$/,
  /^\/[^/]+\/reels\/[^/]+$/,
]);

/** 从帖子卡片锚点里挑出永久链接；其余返回 null。 */
export function parsePostPermalink(rawHref, baseUrl = 'https://www.facebook.com/') {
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

  if (url.pathname === '/story.php' || url.pathname === '/permalink.php') {
    return url.search ? `https://www.facebook.com${url.pathname}${url.search}` : null;
  }

  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  // 首页/群组信息流的卡片常用 /groups/<gid>/?multi_permalinks=<postId>
  // 指向单帖；不认这个参数会把整张卡片当成「没有永久链接」丢掉。
  if (pathname.startsWith('/groups/')) {
    const segments = pathname.split('/').filter(Boolean);
    if (segments.length === 2 && segments[0] === 'groups') {
      const permalinkId = url.searchParams.get('multi_permalinks');
      if (permalinkId && /^[A-Za-z0-9._-]{2,120}$/.test(permalinkId)) {
        return `https://www.facebook.com/groups/${segments[1]}/posts/${permalinkId}`;
      }
    }
  }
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
 * 评论永久链接：帖子地址 + comment_id（回复再带 reply_comment_id）。
 * Facebook 的评论时间戳指向 `...?comment_id=123`，去掉 __cft__/__tn__ 等追踪参数。
 * 没有 comment_id 返回 null，调用方回退到帖子链接。
 */
export function parseCommentPermalink(rawHref, baseUrl = 'https://www.facebook.com/') {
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
  const commentId = url.searchParams.get('comment_id');
  if (!commentId) return null;

  const params = new URLSearchParams({ comment_id: commentId });
  const replyId = url.searchParams.get('reply_comment_id');
  if (replyId) params.set('reply_comment_id', replyId);

  if (url.pathname === '/story.php' || url.pathname === '/permalink.php') {
    const storyFbid = url.searchParams.get('story_fbid');
    const ownerId = url.searchParams.get('id');
    if (!storyFbid || !ownerId) return null;
    const ordered = new URLSearchParams({ story_fbid: storyFbid, id: ownerId, comment_id: commentId });
    if (replyId) ordered.set('reply_comment_id', replyId);
    return `https://www.facebook.com${url.pathname}?${ordered.toString()}`;
  }

  const pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname || pathname === '/') return null;
  return `https://www.facebook.com${pathname}?${params.toString()}`;
}

const GROUP_POST_PATTERN = /^\/groups\/[A-Za-z0-9._-]{2,120}\/(?:posts|permalink)\/[A-Za-z0-9._-]{2,120}$/;

/** 群组帖子永久链接（/groups/<id>/posts/<post> 或 /groups/<id>/permalink/<post>）。 */
export function parseGroupPostPermalink(rawHref, baseUrl = 'https://www.facebook.com/') {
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
  const pathname = url.pathname.replace(/\/+$/, '');
  if (!GROUP_POST_PATTERN.test(pathname)) return null;
  return `https://www.facebook.com${pathname}`;
}

/** 信息流（主页/群组）帖子链接：先按个人/Page 帖解析，再退回群组帖。 */
export function parseFeedPostPermalink(rawHref, baseUrl = 'https://www.facebook.com/') {
  return parsePostPermalink(rawHref, baseUrl) ?? parseGroupPostPermalink(rawHref, baseUrl);
}

/** 显式 pageUrls：只接受 https 的 facebook 用户/公共主页地址。 */
export function normalizePageUrl(value) {
  if (typeof value !== 'string' || !isFacebookHttpsUrl(value)) return null;
  return parseProfileLink(value)?.profileUrl ?? null;
}

/** 显式 groupUrls：只接受 https 的 /groups/<id> 或 /share/g/<id>。 */
export function normalizeGroupUrl(value) {
  if (typeof value !== 'string' || !isFacebookHttpsUrl(value)) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 2 && segments[0].toLowerCase() === 'groups'
    && /^[A-Za-z0-9._-]{2,120}$/.test(segments[1])) {
    return `https://www.facebook.com/groups/${segments[1]}`;
  }
  if (segments.length === 3 && segments[0].toLowerCase() === 'share'
    && segments[1].toLowerCase() === 'g' && /^[A-Za-z0-9._-]{2,120}$/.test(segments[2])) {
    return `https://www.facebook.com/share/g/${segments[2]}`;
  }
  return null;
}

/** 默认名单入口。 */
export function defaultListUrl(kind) {
  const listKind = String(kind || '').toLowerCase();
  if (listKind !== 'following' && listKind !== 'friends') return null;
  return `https://www.facebook.com/me/${listKind}`;
}

/** 由主页地址构造 following/friends 标签地址。 */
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

const POST_SEARCH_URL_BASE = 'https://www.facebook.com/search/posts/';

function pad2(value) {
  return String(value).padStart(2, '0');
}

function localDayStamp(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localMonthStamp(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

/**
 * Facebook 搜索结果的时间过滤器（URL 里的 filters=Base64(JSON)）。
 * Facebook 帖子搜索默认按「最相关」返回旧帖，加上 rp_creation_time 后只返回
 * [now - sinceDays, now] 区间内的帖子。日期按本地时区补零写成 `YYYY-MM-DD` / `YYYY-MM`
 * （例如 2026-12-03 / 2026-12）。
 * sinceDays 缺失/非正整数或 now 非法时返回 null（不生成过滤器）。
 */
export function buildPostSearchFilters({ sinceDays, now = new Date() } = {}) {
  const days = Number(sinceDays);
  if (!Number.isFinite(days) || !Number.isInteger(days) || days <= 0) return null;
  const end = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(end.getTime())) return null;
  const start = new Date(end.getTime() - days * DAY_MS);

  const args = {
    start_day: localDayStamp(start),
    end_day: localDayStamp(end),
    start_year: String(start.getFullYear()),
    start_month: localMonthStamp(start),
    end_year: String(end.getFullYear()),
    end_month: localMonthStamp(end),
  };
  const payload = {
    rp_creation_time: JSON.stringify({
      name: 'creation_time',
      args: JSON.stringify(args),
    }),
  };
  // 末尾的 `=` 填充可以去掉，URL 里看起来更短。
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64').replace(/=+$/, '');
}

/**
 * 由关键词构造 Facebook 帖子搜索结果页地址：
 *   https://www.facebook.com/search/posts/?q=<encodeURIComponent(keyword)>
 * 传 sinceDays 时追加 epa=FILTERS&filters=<Base64>，把结果限制在最近 N 天；
 * 不传时保持旧 URL（不带 filters），向后兼容。
 * 空字符串、纯空白或非字符串返回 null。
 */
export function buildPostSearchUrl(keyword, options = {}) {
  if (typeof keyword !== 'string') return null;
  const text = keyword.trim();
  if (!text) return null;
  const base = `${POST_SEARCH_URL_BASE}?q=${encodeURIComponent(text)}`;
  const filters = buildPostSearchFilters(options);
  if (!filters) return base;
  return `${base}&epa=FILTERS&filters=${encodeURIComponent(filters)}`;
}

const PROFILE_UI_LABELS = /^(?:follow|following|unfollow|add friend|friends|message|more|see all|see more|like|comment|share|reply|关注|已关注|加好友|发消息|更多|全部|点赞|评论|分享|回复)$/i;
const PROFILE_UI_SUFFIX = /\s*(?:follow|following|unfollow|add friend|message|关注|已关注|加好友|发消息)$/i;

/** 批量过滤主页链接，按 profileUrl 去重；排除当前登录账号自己。 */
export function filterProfileLinks(rawLinks, baseUrl = 'https://www.facebook.com/', { excludeProfileUrls = [] } = {}) {
  const links = Array.isArray(rawLinks) ? rawLinks : [];
  const excluded = new Set((Array.isArray(excludeProfileUrls) ? excludeProfileUrls : []).filter(Boolean));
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

/** 从评论 aria-label（"Comment by John Doe 2 hrs ago"）里取作者名。 */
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

/** 页面明确显示有评论、但一条都没抽出来时，必须记 comments_unavailable。 */
export function shouldReportCommentsUnavailable(visibleCount, extractedCount) {
  const visible = Number(visibleCount);
  const extracted = Number(extractedCount);
  return Number.isFinite(visible) && visible > 0 && Number.isFinite(extracted) && extracted === 0;
}

// 求购卡片的精简判定：不依赖 terms.mjs / data/*.json，只认明确的求购口吻。
// 首页推荐流里正文很短、没写车型的「send what you have」类卡片也要打开读全文。
const BUYER_CARD_PATTERNS = Object.freeze([
  /\bi\s+buy\b/i,
  /\bi\s+will\s+buy\b/i,
  /\bwe\s+buy\b/i,
  /\burgent(?:ly)?\s+need\b/i,
  /\bin\s+need\s+of\b/i,
  /\banybody\s+with\b/i,
  /\banyone\s+with\b/i,
  /\bwho\s+has\b/i,
  /\bwho\s+get\b/i,
  /\bi\s+dey\s+find\b/i,
  /\blooking\s+for\b/i,
  /\bsearching\s+for\b/i,
  /\bmy\s+client\s+needs?\b/i,
  /\bsend\s+(?:me\s+)?what\s+you\s+have\b/i,
]);

/** 卡片正文是否像求购/采购需求（只做线索筛选，不替代正式术语判定）。 */
export function looksLikeBuyerCard(text) {
  const value = cleanText(text);
  if (!value) return false;
  return BUYER_CARD_PATTERNS.some((pattern) => pattern.test(value));
}

/** 日志/跳过项用的稳定短哈希，绝不输出姓名或主页 URL。 */
export function refHash(value) {
  try {
    return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 10);
  } catch {
    return 'unknown';
  }
}

/* ------------------------------------------------------------------ */
/* 汇率与 priceUsd                                                      */
/* ------------------------------------------------------------------ */

function cloneRates(rates) {
  const out = {};
  for (const [code, rate] of Object.entries(rates ?? {})) out[code] = rate;
  return out;
}

/**
 * 归一 exchangeRates：{base:"USD", rates:{NGN:1500,...}}，rates[X] = 1 base 折合多少 X。
 * 未提供时使用包内 DEFAULT_EXCHANGE_RATES；非法/非正数汇率条目直接忽略（不抛错），
 * 结构非法（不是对象、rates 不是对象）抛 invalid_params。
 */
export function normalizeExchangeRates(value) {
  if (value === undefined || value === null || value === '') {
    return { base: DEFAULT_EXCHANGE_RATES.base, rates: cloneRates(DEFAULT_EXCHANGE_RATES.rates) };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('exchangeRates must be an object like {base:"USD",rates:{NGN:1500}}');
  }

  const baseText = value.base === undefined || value.base === null || value.base === ''
    ? DEFAULT_EXCHANGE_RATES.base
    : value.base;
  if (typeof baseText !== 'string' || !/^[A-Za-z]{3,5}$/.test(baseText.trim())) {
    throw invalid('exchangeRates.base must be a currency code like USD');
  }
  const base = baseText.trim().toUpperCase();

  if (value.rates === undefined || value.rates === null) {
    throw invalid('exchangeRates.rates must be an object of currency -> rate');
  }
  if (typeof value.rates !== 'object' || Array.isArray(value.rates)) {
    throw invalid('exchangeRates.rates must be an object of currency -> rate');
  }

  const rates = {};
  for (const [rawCode, rawRate] of Object.entries(value.rates)) {
    const code = String(rawCode ?? '').trim().toUpperCase();
    if (!/^[A-Z]{3,5}$/.test(code)) continue;
    const rate = Number(rawRate);
    if (!Number.isFinite(rate) || rate <= 0) continue;
    rates[code] = rate;
  }
  if (!(rates[base] > 0)) rates[base] = 1;
  return { base, rates };
}

function roundMoney2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * price + currency → USD，保留 2 位小数；无法折算返回 null。
 * base=USD 时 priceUsd = price / rates[currency]；base 非 USD 时再乘 rates.USD。
 */
export function convertPriceToUsd(price, currency, exchangeRates = DEFAULT_EXCHANGE_RATES) {
  const amount = Number(price);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3,5}$/.test(code)) return null;
  if (code === 'USD') return roundMoney2(amount);

  const exchange = exchangeRates && typeof exchangeRates === 'object'
    ? exchangeRates
    : DEFAULT_EXCHANGE_RATES;
  const base = String(exchange.base ?? 'USD').trim().toUpperCase();
  const rates = exchange.rates && typeof exchange.rates === 'object' ? exchange.rates : {};
  const rate = code === base ? 1 : Number(rates[code]);
  if (!Number.isFinite(rate) || rate <= 0) return null;

  const amountInBase = amount / rate;
  if (base === 'USD') return roundMoney2(amountInBase);
  const usdRate = Number(rates.USD);
  if (!Number.isFinite(usdRate) || usdRate <= 0) return null;
  return roundMoney2(amountInBase * usdRate);
}

/* ------------------------------------------------------------------ */
/* 参数归一                                                             */
/* ------------------------------------------------------------------ */

/**
 * 参数默认值：
 *   source=both, xDays=30(1..90), maxPeople=200(1..500), maxDealers=50(1..100),
 *   maxPostsPerDealer=15(1..30), maxPosts=50(1..200), feedKind=home(home/related),
 *   includeComments=true, maxCommentsPerPost=15(1..30),
 *   minComments=0(0..10000)，source=feed 时默认 3；
 *   includeOwnPages=false, pageUrls=[], groupUrls=[],
 *   postSearchKeywords=[], maxPostsPerKeyword=10(1..30)，
 *   dryRun=true, headless=false,
 *   timeoutMs=1800000（60000..1800000）。
 * 节奏参数见 RHYTHM_DEFAULTS / RHYTHM_LIMITS。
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

  let source = 'both';
  if (input.source !== undefined && input.source !== null) {
    source = String(input.source).trim().toLowerCase();
    if (!SOURCE_MODES.includes(source)) {
      throw invalid('source must be following / friends / both / group / search / feed / reels / search_posts / post');
    }
  }

  // 多采集面：sources 可同时给出 1–6 个面，去重后 surfaces 决定实际执行哪几段。
  // 不传（或空数组）时回退到旧的单面 source，保持向后兼容。
  const sources = [];
  for (const item of parseStringList(input.sources, 'sources', 6)) {
    const surface = item.toLowerCase();
    if (!SOURCE_MODES.includes(surface)) {
      throw invalid('sources entries must be following / friends / both / group / search / feed / reels / search_posts / post');
    }
    if (!sources.includes(surface)) sources.push(surface);
  }
  const surfaces = sources.length > 0 ? sources : [source];
  const hasListSurface = surfaces.some((surface) => (
    surface === 'following' || surface === 'friends' || surface === 'both'
  ));

  let feedKind = 'home';
  if (input.feedKind !== undefined && input.feedKind !== null) {
    feedKind = String(input.feedKind).trim().toLowerCase();
    if (!FEED_KINDS.includes(feedKind)) throw invalid('feedKind must be home / related');
  }

  const regions = normalizeRegions(input.regions);
  const countries = normalizeCountries(input.countries);
  const exporterCountries = normalizeExporterCountries(input.exporterCountries);

  const xDays = asBoundedInteger(input.xDays, X_DAYS_DEFAULT, X_DAYS_MIN, X_DAYS_MAX, 'xDays');
  const maxPeople = asBoundedInteger(input.maxPeople, MAX_PEOPLE_DEFAULT, MAX_PEOPLE_MIN, MAX_PEOPLE_MAX, 'maxPeople');
  const maxDealers = asBoundedInteger(input.maxDealers, MAX_DEALERS_DEFAULT, MAX_DEALERS_MIN, MAX_DEALERS_MAX, 'maxDealers');
  const maxPostsPerDealer = asBoundedInteger(
    input.maxPostsPerDealer,
    MAX_POSTS_PER_DEALER_DEFAULT,
    MAX_POSTS_PER_DEALER_MIN,
    MAX_POSTS_PER_DEALER_MAX,
    'maxPostsPerDealer',
  );
  const maxPosts = asBoundedInteger(
    input.maxPosts,
    MAX_POSTS_DEFAULT,
    MAX_POSTS_MIN,
    MAX_POSTS_MAX,
    'maxPosts',
  );
  const maxCommentsPerPost = asBoundedInteger(
    input.maxCommentsPerPost,
    MAX_COMMENTS_PER_POST_DEFAULT,
    MAX_COMMENTS_PER_POST_MIN,
    MAX_COMMENTS_PER_POST_MAX,
    'maxCommentsPerPost',
  );
  const minComments = asBoundedInteger(
    input.minComments,
    // 首页推荐流噪音大：含 feed 面时默认只展开评论数 >= 3 的在售帖。
    surfaces.includes('feed') ? FEED_MIN_COMMENTS_DEFAULT : MIN_COMMENTS_DEFAULT,
    MIN_COMMENTS_MIN,
    MIN_COMMENTS_MAX,
    'minComments',
  );

  const pageUrls = [];
  for (const item of parseStringList(input.pageUrls, 'pageUrls', 50)) {
    const normalized = normalizePageUrl(item);
    if (!normalized) throw invalid('pageUrls must be https facebook.com profile/page URLs');
    if (!pageUrls.includes(normalized)) pageUrls.push(normalized);
  }
  const blacklistUrls = [];
  for (const item of parseStringList(input.blacklistUrls, 'blacklistUrls', 500)) {
    const text = String(item).trim();
    if (!text) continue;
    const canonical = normalizeGroupUrl(text) || parseProfileLink(text)?.profileUrl || null;
    if (canonical && !blacklistUrls.includes(canonical)) blacklistUrls.push(canonical);
  }
  const groupUrls = [];
  for (const item of parseStringList(input.groupUrls, 'groupUrls', 20)) {
    const normalized = normalizeGroupUrl(item);
    if (!normalized) throw invalid('groupUrls must be https://www.facebook.com/groups/<id> or /share/g/<id>');
    if (!groupUrls.includes(normalized)) groupUrls.push(normalized);
  }
  // source=group 不带 groupUrls 时，由 skill 遍历账号自己的群组信息流
  // （https://www.facebook.com/groups/feed/），不再要求运营粘贴地址。
  // 直接扫描指定帖子（求购帖/经销商帖子）：只接受 facebook 帖子永久链接。
  const postUrls = [];
  for (const item of parseStringList(input.postUrls, 'postUrls', 50)) {
    const normalized = sanitizeFacebookUrl(item);
    if (!normalized || !(normalized.includes('/posts/') || normalized.includes('/permalink') || normalized.includes('story_fbid='))) {
      throw invalid('postUrls must be https facebook.com post/permalink URLs');
    }
    if (!postUrls.includes(normalized)) postUrls.push(normalized);
  }
  if (surfaces.includes('post') && postUrls.length === 0) {
    throw invalid('sources 包含 post 时必须提供 postUrls');
  }

  // 直接扫描的主页/个人主页：与 following/friends 合并去重，数量计入 maxPeople。
  const profileUrls = [];
  for (const item of parseStringList(input.profileUrls, 'profileUrls', PROFILE_URLS_MAX)) {
    const normalized = normalizePageUrl(item);
    if (!normalized) throw invalid('profileUrls must be https://facebook.com profile/page URLs');
    if (!profileUrls.includes(normalized)) profileUrls.push(normalized);
  }

  // Reels：信息流入口默认 /reels/，也可直接给 0–50 条 reel 直链（优先于信息流）。
  let reelsUrl = REELS_URL_DEFAULT;
  if (input.reelsUrl !== undefined && input.reelsUrl !== null && input.reelsUrl !== '') {
    const normalized = normalizeReelsUrl(String(input.reelsUrl));
    if (!normalized) throw invalid('reelsUrl must be https://www.facebook.com/reels/ or a /reel/<id> URL');
    reelsUrl = normalized;
  }
  const reelUrls = [];
  for (const item of parseStringList(input.reelUrls, 'reelUrls', REEL_URLS_MAX)) {
    const normalized = normalizeReelUrl(item);
    if (!normalized) throw invalid('reelUrls must be https://www.facebook.com/reel/<id> URLs');
    if (!reelUrls.includes(normalized)) reelUrls.push(normalized);
  }
  const maxReels = asBoundedInteger(input.maxReels, MAX_REELS_DEFAULT, MAX_REELS_MIN, MAX_REELS_MAX, 'maxReels');

  // 帖子搜索：1–20 个关键词，每个 ≤80 字符；sources 含 search_posts 时必填。
  const postSearchKeywords = parseStringList(
    input.postSearchKeywords,
    'postSearchKeywords',
    POST_SEARCH_KEYWORDS_MAX,
  );
  for (const keyword of postSearchKeywords) {
    if (keyword.length > POST_SEARCH_KEYWORD_MAX_LENGTH) {
      throw invalid(`postSearchKeywords item must be at most ${POST_SEARCH_KEYWORD_MAX_LENGTH} characters`);
    }
  }
  if (postSearchKeywords.length === 0 && surfaces.includes('search_posts')) {
    throw invalid('postSearchKeywords is required (1–20 keywords) when sources includes search_posts');
  }
  const maxPostsPerKeyword = asBoundedInteger(
    input.maxPostsPerKeyword,
    MAX_POSTS_PER_KEYWORD_DEFAULT,
    MAX_POSTS_PER_KEYWORD_MIN,
    MAX_POSTS_PER_KEYWORD_MAX,
    'maxPostsPerKeyword',
  );
  // 搜索结果只看最近 N 天；默认跟随 xDays，仅在 search_posts 面生效（其它面忽略）。
  const postSearchSinceDays = asBoundedInteger(
    input.postSearchSinceDays,
    xDays,
    POST_SEARCH_SINCE_DAYS_MIN,
    POST_SEARCH_SINCE_DAYS_MAX,
    'postSearchSinceDays',
  );

  const exchangeRates = normalizeExchangeRates(input.exchangeRates);

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  const rhythm = {};
  for (const [name, fallback] of Object.entries(RHYTHM_DEFAULTS)) {
    const [min, max] = RHYTHM_LIMITS[name];
    rhythm[name] = asBoundedInteger(input[name], fallback, min, max, name);
  }
  if (rhythm.maxDelayMs < rhythm.minDelayMs) {
    throw invalid('maxDelayMs must be greater than or equal to minDelayMs');
  }

  return {
    accountRef,
    source,
    // sources 为去重后的原始多面列表（可能为空）；surfaces 是真正执行的面。
    sources,
    surfaces,
    regions,
    countries,
    exporterCountries,
    // 社群调研是否保留出口商（供货方）客户；false 时 exporter 类型直接跳过。
    includeExporters: asBoolean(input.includeExporters, true, 'includeExporters'),
    xDays,
    maxPeople,
    maxDealers,
    maxPostsPerDealer,
    // source=feed 专用：单次最多分析的推荐帖数与入口类型（home/related）。
    maxPosts,
    feedKind,
    // Reels：信息流入口 / 直链 / 单次最多打开条数。
    reelsUrl,
    reelUrls,
    maxReels,
    // 帖子搜索：关键词列表 / 每个关键词最多分析的结果卡片数 / 时间过滤器天数。
    postSearchKeywords,
    maxPostsPerKeyword,
    postSearchSinceDays,
    includeComments: asBoolean(input.includeComments, true, 'includeComments'),
    // 服务端配置了大模型时注入：评论不再用词典硬过滤，交给服务端 AI 读原帖+回复判定。
    aiClassify: asBoolean(input.aiClassify, false, 'aiClassify'),
    maxCommentsPerPost,
    minComments,
    includeOwnPages: asBoolean(input.includeOwnPages, false, 'includeOwnPages'),
    // 只扫 groupUrls / pageUrls / profileUrls 时跳过关注/好友名单，避免新版 DOM
    // 下空名单白等一整轮滚动。含 following/friends/both 面时才默认读名单。
    skipLists: hasListSurface ? asBoolean(input.skipLists, false, 'skipLists') : true,
    pageUrls,
    groupUrls,
    postUrls,
    blacklistUrls,
    profileUrls,
    exchangeRates,
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    resetLocalCache: asBoolean(input.resetLocalCache, false, 'resetLocalCache'),
    headless: asBoolean(input.headless, false, 'headless'),
    timeoutMs,
    ...rhythm,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

/** 留给浏览器关闭、结果序列化与 sidecar 上报的时间。 */
export const DEADLINE_RESERVE_MS = 20000;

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
  const work = Math.max(0, budget - effectiveReserve);
  return (Number.isFinite(start) ? start : Date.now()) + work;
}

/**
 * 令牌桶式节流：返回需要等待的毫秒数（0 表示可以立即打开下一个主页）。
 * profileStarts 是本次 run 已打开主页的时间戳数组；只保留最近 1 小时。
 */
export function throttleDelayFor(profileStarts, now, maxProfilesPerHour) {
  const limit = Math.max(1, Math.round(Number(maxProfilesPerHour) || 1));
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const starts = (Array.isArray(profileStarts) ? profileStarts : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value <= current && value > current - 60 * 60 * 1000)
    .sort((a, b) => a - b);
  if (starts.length < limit) return 0;
  const oldest = starts[starts.length - limit];
  return Math.max(0, oldest + 60 * 60 * 1000 - current);
}

/* ------------------------------------------------------------------ */
/* 时间窗                                                              */
/* ------------------------------------------------------------------ */

const UNIT_MS = Object.freeze({
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, 秒: 1000,
  m: 60 * 1000, min: 60 * 1000, mins: 60 * 1000, minute: 60 * 1000, minutes: 60 * 1000, 分钟: 60 * 1000, 分: 60 * 1000,
  h: 60 * 60 * 1000, hr: 60 * 60 * 1000, hrs: 60 * 60 * 1000, hour: 60 * 60 * 1000, hours: 60 * 60 * 1000, 小时: 60 * 60 * 1000,
  d: DAY_MS, day: DAY_MS, days: DAY_MS, 天: DAY_MS, 日: DAY_MS,
  w: 7 * DAY_MS, week: 7 * DAY_MS, weeks: 7 * DAY_MS, 周: 7 * DAY_MS, 星期: 7 * DAY_MS,
  mo: 30 * DAY_MS, mos: 30 * DAY_MS, month: 30 * DAY_MS, months: 30 * DAY_MS, 个月: 30 * DAY_MS,
  y: 365 * DAY_MS, yr: 365 * DAY_MS, yrs: 365 * DAY_MS, year: 365 * DAY_MS, years: 365 * DAY_MS, 年: 365 * DAY_MS,
});

const WEEKDAYS = Object.freeze({
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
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

export function parseFacebookTime(raw, now = new Date()) {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw !== 'string') return null;
  const text = cleanInline(raw).replace(/\s*[·•|,-]\s*(?:edited|已编辑|modifié|editado)\s*$/i, '');
  if (text === '') return null;
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) return null;

  if (/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(text) || /^\d{1,2}\/\d{1,2}\/\d{4}/.test(text)) {
    const absolute = new Date(text);
    if (!Number.isNaN(absolute.getTime())) return absolute;
  }

  const lower = text.toLowerCase();
  if (/^(?:just now|now|刚刚|刚刚发布|片刻前)$/.test(lower)) return new Date(base.getTime());
  if (/^(?:today|今天)(?:\s|$|\d)/.test(lower)) return new Date(base.getTime());
  if (/^(?:yesterday|昨天)(?:\s|$)/.test(lower)) return new Date(base.getTime() - DAY_MS);

  const cjk = lower.match(/(\d+)\s*(秒|分钟|分|小时|天|日|周|星期|个月|年)\s*前/);
  if (cjk) {
    const ms = unitMs(cjk[2]);
    if (ms !== null) return new Date(base.getTime() - Number(cjk[1]) * ms);
  }

  const english = lower.match(
    /^(\d+)\s*(seconds?|secs?|sec|s|minutes?|mins?|min|m|hours?|hrs?|hr|h|days?|d|weeks?|w|months?|mos?|mo|years?|yrs?|yr|y)\s*(?:ago)?$/,
  );
  if (english) {
    const ms = unitMs(english[2]);
    if (ms !== null) return new Date(base.getTime() - Number(english[1]) * ms);
  }

  const embedded = lower.match(
    /(\d+)\s*(seconds?|secs?|sec|minutes?|mins?|min|hours?|hrs?|hr|days?|weeks?|months?|years?)\s+ago/,
  );
  if (embedded) {
    const ms = unitMs(embedded[2]);
    if (ms !== null) return new Date(base.getTime() - Number(embedded[1]) * ms);
  }

  // Compact Facebook labels like "1d", "2h", "30m", "5w".
  const compact = lower.match(/^(\d+)\s*(s|m|h|d|w|y)$/);
  if (compact) {
    const ms = unitMs(compact[2]);
    if (ms !== null) return new Date(base.getTime() - Number(compact[1]) * ms);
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
    const date = monthDayDate(base, Number(cjkDate[2]) - 1, Number(cjkDate[3]), cjkDate[1] ? Number(cjkDate[1]) : null);
    if (date) return date;
  }

  const weekday = lower.match(/^(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (weekday) {
    const target = WEEKDAYS[weekday[1]];
    const current = base.getDay();
    let diff = (current - target + 7) % 7;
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
  const time = date.getTime();
  return time >= base.getTime() - days * DAY_MS && time <= base.getTime() + FUTURE_TOLERANCE_MS;
}

/* ------------------------------------------------------------------ */
/* 联系方式                                                             */
/* ------------------------------------------------------------------ */

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const GENERIC_PHONE = /(?:\+|00)?\d(?:[\d\s().-]{6,18}\d)/g;
// 裸数字兜底只在文本明确带「电话/WhatsApp/联系」等标签时启用，
// 避免把 "N12,000,000" 这类价格当成电话。
const CONTACT_LABEL = /\b(?:phone|call|whatsapp|tel|mobile|contact|hotline)\b|wa\.me|电话|手机|联系|微信/i;

/**
 * 从简介/帖子文本抽取 phone / whatsapp / email。抽不到给 null，不臆造。
 * 电话只来自 detectPhoneCountry（国际区号 +xxx / 00xxx、wa.me、带标签的本地号码）；
 * 没有标签时不再对 8–15 位裸数字做兜底，价格/里程不会被误收。
 */
export function extractContact(texts, { detectPhone = detectPhoneCountry } = {}) {
  const list = Array.isArray(texts) ? texts : [texts];
  const joined = list.filter((item) => typeof item === 'string').join('\n');
  if (joined.trim() === '') return { phone: null, whatsapp: null, email: null };

  let phone = null;
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const found = detectPhone(item);
    if (found?.phone) {
      phone = found.phone;
      break;
    }
  }
  if (!phone && CONTACT_LABEL.test(joined)) {
    for (const token of joined.match(GENERIC_PHONE) ?? []) {
      const digits = token.replace(/\D/g, '');
      if (digits.length >= 8 && digits.length <= 15) {
        phone = token.trim();
        break;
      }
    }
  }

  const emailMatch = EMAIL_PATTERN.exec(joined);
  const email = emailMatch ? emailMatch[0].toLowerCase() : null;

  let whatsapp = null;
  const waLink = /wa\.me\/(\d{7,15})/i.exec(joined);
  if (waLink) whatsapp = `+${waLink[1]}`;
  else if (phone && /whats\s?app|wa\.me|واتساب|whatsapp/i.test(joined)) whatsapp = phone;

  return { phone, whatsapp, email };
}

/* ------------------------------------------------------------------ */
/* 车辆多车抽取                                                         */
/* ------------------------------------------------------------------ */

const YEAR_PATTERN = /\b(19[5-9]\d|20[0-2]\d)\b/;
const MILEAGE_PATTERN = /\b(\d[\d,]*)\s*(km|kms|kilometers?|kilometres?|miles?)\b/i;

const PRICE_PATTERNS = Object.freeze([
  /(?:₦|\bngn\b|\bnaira\b|\bN(?=\s?\d))\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|bn|b|million|billion|thousand)?/i,
  /(?:₵|\bghs\b|\bcedis?\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million|thousand)?/i,
  /(?:us\$|\$|\busd\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million|thousand)?/i,
  /(?:¥|\bcny\b|\brmb\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:万|k|m)?/i,
  /(?:฿|\bthb\b|\bbaht\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million)?/i,
  /(?:₫|\bvnd\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million|billion|tỷ)?/i,
  /(?:₸|\bkzt\b|\btenge\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million)?/i,
  /(?:₱|\bphp\b|\bpesos?\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million)?/i,
  /(?:₸|\buzs\b)\s*\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million)?/i,
  /\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:k|m|million|thousand)?\s*(?:naira|ngn|cedis|ghs|shillings?|ksh|kes|tsh|tzs|ugx|rand|zar|egp|dirhams?|mad|fcfa|xof|vnd|idr|rupiah|thb|myr|php|pesos?|kzt|tenge|uzs|som|kgs|tjs|somoni|usd|dollars?|eur|euros?|gbp|pounds?)/i,
  /\d(?:[\d,]*\d)?(?:\.\d+)?\s*(?:万|千)\s*(?:元|人民币)?/,
  /\b\d+(?:\.\d+)?\s*(?:m|bn)\b(?!\s*(?:km|kms|miles?|kilometers?|kilometres?))/i,
  /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![0-9])(?!\s*(?:km|kms|miles?|kilometers?|kilometres?)\b)/,
]);

/** 从正文里抽第一个像价格的片段；抽不到返回 null。 */
export function extractPriceText(rawText) {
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

/** 价格文本 → 整数金额；无法确定返回 null，不做臆测汇率换算。 */
export function parsePriceNumber(priceText) {
  if (typeof priceText !== 'string' || priceText.trim() === '') return null;
  let text = priceText.toLowerCase()
    .replace(/us\$|₦|₵|₱|₸|₫|฿|€|£|¥|\$/g, ' ')
    .replace(/,/g, '')
    .replace(/，/g, '')
    .replace(/\b(?:ngn|ghs|kes|kshs?|tsh|tzs|ugx|zar|egp|mad|fcfa|xof|xaf|vnd|idr|thb|myr|php|kzt|uzs|kgs|tjs|cny|rmb|usd|eur|gbp|naira|cedis?|shillings?|rand|dirhams?|dong|rupiah|baht|ringgit|pesos?|tenge|somoni|som|yuan|dollars?|euros?|pounds?)\b/g, ' ')
    .replace(/\b[nN](?=\s?\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return null;
  const match = /(\d+(?:\.\d+)?)\s*(k|m|b|bn|million|billion|thousand|万|千)?/i.exec(text);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const suffix = (match[2] ?? '').toLowerCase();
  const multiplier = suffix === 'k' || suffix === 'thousand' || suffix === '千'
    ? 1000
    : suffix === 'm' || suffix === 'million' || suffix === '万'
      ? 1000000
      : suffix === 'b' || suffix === 'bn' || suffix === 'billion'
        ? 1000000000
        : 1;
  // 中文「万」是 1e4，不是 1e6。
  const adjusted = suffix === '万' ? amount * 10000 : amount * multiplier;
  return Math.round(adjusted);
}

function currencyFromPrice(priceText) {
  if (!priceText) return null;
  const detected = detectCurrency(priceText);
  if (detected) return detected.currency;
  if (/^\s*N\s?\d/.test(priceText)) return 'NGN';
  return null;
}

/** 里程统一成 km（英里按 1.60934 换算），抽不到 null。 */
export function extractMileageKm(rawText) {
  const match = MILEAGE_PATTERN.exec(cleanInline(rawText));
  if (!match) return null;
  const value = Number(match[1].replace(/,/g, ''));
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2].toLowerCase();
  const km = unit.startsWith('mile') ? Math.round(value * 1.60934) : Math.round(value);
  return km > 0 && km <= 2000000 ? km : null;
}

/** 车况只从明确的英文/中文词组映射；命中其他语言术语时保持 unknown。 */
export function extractCondition(rawText) {
  const text = normalizeForMatch(rawText);
  if (/\bbrand new\b|\bbrandnew\b|全新|新车未上牌/.test(text)) return 'new';
  if (/\btokunbo\b|托昆博/.test(text)) return 'tokunbo';
  if (/\bforeign used\b|\bimported used\b|进口二手/.test(text)) return 'foreign_used';
  if (/\blocal used\b|\bnigerian used\b|本地二手/.test(text)) return 'local_used';
  if (/\b(?:used|second hand|secondhand)\b|二手/.test(text)) return 'used';
  return 'unknown';
}

function extractVehicleStatus(rawText) {
  const text = normalizeForMatch(rawText);
  if (/\b(?:sold|sold out|already sold|sale agreed)\b|已售|卖掉了/.test(text)) return 'sold';
  if (/\b(?:reserved|booked|booking)\b|已预订|已定/.test(text)) return 'reserved';
  return 'for_sale';
}

function extractQuantity(rawText) {
  const text = normalizeForMatch(rawText);
  const match = /(?:x|×|qty|quantity|units?|pcs?)\s*(\d{1,3})\b|(\d{1,3})\s*(?:units?|台|辆)/i.exec(text);
  if (!match) return 1;
  const value = Number(match[1] ?? match[2]);
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(99, Math.round(value));
}

function findBrandOccurrences(rawText, terms) {
  if (!terms || !Array.isArray(terms.brands)) return [];
  const text = normalizeForMatch(rawText);
  const matches = [];
  for (const brand of terms.brands) {
    for (const alias of brand.aliases) {
      const index = findTerm(text, alias.norm);
      if (index === -1) continue;
      matches.push({
        brand: brand.name,
        alias: alias.raw,
        index,
        end: index + alias.norm.length,
      });
    }
  }
  matches.sort((a, b) => a.index - b.index || b.end - a.end);
  const out = [];
  let lastEnd = -1;
  for (const match of matches) {
    if (match.index < lastEnd) continue;
    out.push(match);
    lastEnd = match.end;
  }
  return out;
}

function findModelOccurrences(rawText, terms) {
  if (!terms || !Array.isArray(terms.models)) return [];
  const text = normalizeForMatch(rawText);
  const matches = [];
  for (const model of terms.models) {
    let best = null;
    for (const alias of model.aliases) {
      const index = findTerm(text, alias.norm);
      if (index === -1) continue;
      if (!best || index < best.index || (index === best.index && alias.norm.length > best.alias.length)) {
        best = { index, alias: alias.raw, norm: alias.norm };
      }
    }
    if (best) {
      matches.push({
        brand: model.brand,
        name: model.name,
        alias: best.alias,
        index: best.index,
        end: best.index + best.norm.length,
      });
    }
  }
  matches.sort((a, b) => a.index - b.index || b.end - a.end);
  const out = [];
  let lastEnd = -1;
  for (const match of matches) {
    if (match.index < lastEnd) continue;
    out.push(match);
    lastEnd = match.end;
  }
  return out;
}

/**
 * 把一条帖子拆成多车片段：换行、项目符号、分号、|；
 * 同一行多个品牌出现（中间带年款/价格）时按品牌切开；
 * 同一品牌多个车型用逗号分隔时也切开。
 */
export function splitCarSegments(rawText, terms = null) {
  const text = cleanText(rawText);
  if (text === '') return [];
  const lines = text.split(/\r?\n|[•●▪◦]|\s+\|\s+/);
  const out = [];

  const splitAtBrands = (line) => {
    if (!terms || !Array.isArray(terms.brands)) return [line];
    const occurrences = findBrandOccurrences(line, terms);
    if (occurrences.length < 2) return [line];
    const cuts = [];
    let previous = 0;
    for (let i = 1; i < occurrences.length; i += 1) {
      const between = line.slice(previous, occurrences[i].index);
      const hasYear = YEAR_PATTERN.test(between);
      const hasPrice = Boolean(extractPriceText(between));
      const modelHits = findModelOccurrences(between, terms).length;
      if (hasYear || hasPrice || modelHits >= 2) {
        cuts.push(occurrences[i].index);
        previous = occurrences[i].index;
      }
    }
    if (cuts.length === 0) return [line];
    const parts = [];
    let start = 0;
    for (const cut of cuts) {
      parts.push(line.slice(start, cut));
      start = cut;
    }
    parts.push(line.slice(start));
    return parts;
  };

  for (const rawLine of lines) {
    const line = cleanInline(String(rawLine).replace(/^\s*\d{1,2}[.)、]\s+/, ''));
    if (!line) continue;

    let pieces = /[;；]/.test(line) ? line.split(/[;；]/) : [line];
    pieces = pieces.flatMap((piece) => splitAtBrands(piece));

    // 同一行有多个车型且用逗号分隔（排除价格千分位）。
    const commaPieces = (line.includes(',') || line.includes('，'))
      ? pieces.flatMap((piece) => splitCommaModels(piece))
      : pieces;
    for (const piece of commaPieces) {
      const cleaned = cleanInline(piece);
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function splitCommaModels(line) {
  if (!line.includes(',') && !line.includes('，')) return [line];
  const pieces = line.split(/[,，]/);
  if (pieces.length < 2) return [line];
  // 只有至少两个片段里含车型样式（字母+数字/中文车型）时才认为是在列多车；
  // 否则保留原行，避免把 "N8,500,000" 拆坏。
  const modelLike = pieces.filter((piece) => /[A-Za-z]{2,}\s*\d{2,4}|[一-鿿]{2,}/.test(piece));
  if (modelLike.length < 2) return [line];
  return pieces;
}

function pickBrandModel(text, terms, inheritedBrand) {
  const brandMatches = findBrandOccurrences(text, terms);
  const modelMatches = findModelOccurrences(text, terms);
  let brand = brandMatches[0]?.brand ?? inheritedBrand ?? null;
  let modelMatch = null;

  if (brand) {
    modelMatch = modelMatches.find((match) => match.brand === brand) ?? null;
  }
  if (!modelMatch) modelMatch = modelMatches[0] ?? null;
  if (!brand && modelMatch) {
    const candidates = new Set(
      terms.models.filter((model) => model.name === modelMatch.name).map((model) => model.brand),
    );
    if (candidates.size === 1) brand = modelMatch.brand;
  }
  if (brand && !modelMatch) {
    modelMatch = modelMatches.find((match) => match.brand === brand) ?? null;
  }

  return { brand, model: modelMatch?.name ?? null, brandTerm: brandMatches[0]?.alias ?? null, modelTerm: modelMatch?.alias ?? null };
}

function parseVehicleChunk(chunk, terms, inheritedBrand) {
  const text = cleanInline(chunk);
  if (text === '') return null;
  const { brand, model, brandTerm, modelTerm } = pickBrandModel(text, terms, inheritedBrand);
  const yearMatch = YEAR_PATTERN.exec(text);
  const priceText = extractPriceText(text);
  const price = parsePriceNumber(priceText);
  const currency = currencyFromPrice(priceText) ?? (detectCurrency(text)?.currency ?? null);
  const mileageKm = extractMileageKm(text);
  const condition = extractCondition(text);
  const vehicleStatus = extractVehicleStatus(text);
  const quantity = extractQuantity(text);

  const identity = Boolean(brand || model);
  const fields = Boolean(yearMatch || priceText || mileageKm || condition !== 'unknown'
    || vehicleStatus !== 'for_sale' || quantity > 1);
  return {
    text,
    brand,
    model,
    brandTerm,
    modelTerm,
    year: yearMatch ? Number(yearMatch[1]) : null,
    priceText,
    price,
    currency,
    mileageKm,
    condition,
    vehicleStatus,
    quantity,
    identity,
    fields,
    brandOnly: Boolean(brand && !model && !yearMatch && !priceText && !mileageKm
      && condition === 'unknown' && vehicleStatus === 'for_sale' && quantity === 1),
  };
}

/**
 * 从一条帖子正文抽取多台车。
 * 只输出能落到品牌/车型的车；抽不到身份的片段直接丢弃（不输出 vehicle）。
 */
export function extractVehiclesFromText(rawText, {
  terms,
  relationType = 'sell',
  sourcePostUrl = null,
  targetPostUrl = null,
  postedAt = null,
  exchangeRates = DEFAULT_EXCHANGE_RATES,
} = {}) {
  if (!terms || !Array.isArray(terms.brands)) return [];
  const relation = RELATION_TYPES.includes(relationType) ? relationType : 'sell';
  const text = cleanText(rawText);
  if (!text || !hasMeaningfulText(text)) return [];

  const chunks = splitCarSegments(text, terms);
  const vehicles = [];
  let pendingBrand = null;
  let current = null;

  const mergeChunk = (vehicle, parsed) => {
    if (!vehicle) return;
    if (vehicle.year == null && parsed.year != null) vehicle.year = parsed.year;
    if (vehicle.price == null && parsed.price != null) {
      vehicle.price = parsed.price;
      vehicle.priceText = parsed.priceText;
    }
    if (!vehicle.currency && parsed.currency) vehicle.currency = parsed.currency;
    if (vehicle.mileageKm == null && parsed.mileageKm != null) vehicle.mileageKm = parsed.mileageKm;
    if (vehicle.condition === 'unknown' && parsed.condition !== 'unknown') vehicle.condition = parsed.condition;
    if (relation === 'sell' && vehicle.vehicleStatus === 'for_sale' && parsed.vehicleStatus !== 'for_sale') {
      vehicle.vehicleStatus = parsed.vehicleStatus;
    }
    if (vehicle.quantity === 1 && parsed.quantity > 1) vehicle.quantity = parsed.quantity;
    if (parsed.text && !vehicle.evidenceChunks.includes(parsed.text)) vehicle.evidenceChunks.push(parsed.text);
  };

  for (const chunk of chunks) {
    const parsed = parseVehicleChunk(chunk, terms, pendingBrand);
    if (!parsed) continue;

    if (parsed.brandOnly) {
      pendingBrand = parsed.brand;
      current = null;
      continue;
    }
    if (parsed.identity) {
      const vehicle = {
        brand: parsed.brand,
        model: parsed.model,
        year: parsed.year,
        price: parsed.price,
        priceText: parsed.priceText,
        currency: parsed.currency,
        mileageKm: parsed.mileageKm,
        condition: parsed.condition,
        vehicleStatus: relation === 'sell' ? parsed.vehicleStatus : 'unknown',
        quantity: parsed.quantity,
        evidenceChunks: [parsed.text],
        matchedTerms: [
          parsed.brandTerm, parsed.modelTerm,
          ...matchVehicleTerms(parsed.text, terms),
          ...matchSaleTerms(parsed.text, terms),
        ].filter(Boolean),
      };
      vehicles.push(vehicle);
      current = vehicle;
      pendingBrand = null;
      continue;
    }
    if (current) {
      mergeChunk(current, parsed);
    }
  }

  const fingerprints = new Set();
  const out = [];
  for (const vehicle of vehicles) {
    const fingerprint = [
      relation, vehicle.brand, vehicle.model, vehicle.year,
      vehicle.price, vehicle.currency, sourcePostUrl,
    ].join('|').toLowerCase();
    if (fingerprints.has(fingerprint)) continue;
    fingerprints.add(fingerprint);

    const confidence = roundConfidence(
      0.45
      + (vehicle.brand ? 0.15 : 0)
      + (vehicle.model ? 0.15 : 0)
      + (vehicle.year ? 0.1 : 0)
      + (vehicle.price != null ? 0.1 : 0)
      + (vehicle.mileageKm != null ? 0.05 : 0)
      + (out.length === 0 ? 0.05 : 0),
    );
    const evidenceText = vehicle.evidenceChunks.join(' | ');
    const matchedTerms = [...new Set(vehicle.matchedTerms.map((term) => cleanInline(term)).filter(Boolean))].slice(0, 10);
    const evidencePrefix = matchedTerms.length ? `[hit: ${matchedTerms.join(', ')}] ` : '';
    const evidence = truncate(`${evidencePrefix}${evidenceText}`, EVIDENCE_TEXT_MAX);

    out.push({
      relationType: relation,
      vehicleStatus: vehicle.vehicleStatus,
      brand: vehicle.brand ? cleanInline(vehicle.brand) : null,
      brandNormalized: vehicle.brand ? cleanInline(vehicle.brand) : null,
      model: vehicle.model ? cleanInline(vehicle.model) : null,
      modelNormalized: vehicle.model ? cleanInline(vehicle.model) : null,
      year: vehicle.year,
      price: vehicle.price,
      currency: vehicle.currency ? vehicle.currency.toUpperCase() : null,
      priceUsd: convertPriceToUsd(vehicle.price, vehicle.currency, exchangeRates),
      mileageKm: vehicle.mileageKm,
      condition: vehicle.condition,
      quantity: vehicle.quantity,
      sourcePostUrl: sanitizeFacebookUrl(sourcePostUrl),
      targetPostUrl: sanitizeFacebookUrl(targetPostUrl),
      postedAt: isoOrNull(postedAt),
      confidence,
      evidence,
    });
    if (out.length >= VEHICLES_PER_CUSTOMER) break;
  }
  return out;
}

function roundConfidence(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(Math.min(1, Math.max(0, number)) * 10000) / 10000;
}

function isoOrNull(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/* ------------------------------------------------------------------ */
/* 客户类型与评分                                                       */
/* ------------------------------------------------------------------ */

/**
 * 用本地术语表判定客户类型：
 *   importer    简介/帖子命中进口/清关/货代术语；
 *   dealer      有 sell 车辆或简介命中车商术语；
 *   procurement 有 procure_intent 或简介命中采购术语；
 *   buyer       只有 buy_intent；
 *   其他返回空字符串（调用方按 ignore 处理，不输出 customer）。
 * 规则基于术语表命中计数，不做概率猜测。
 */
export function classifyCustomerByTerms({
  headline = '',
  texts = [],
  vehicles = [],
  terms,
} = {}) {
  const empty = { customerType: '', confidence: 0, segment: null, language: null };
  if (!terms) return empty;

  const list = Array.isArray(texts) ? texts.filter((item) => typeof item === 'string' && item.trim()) : [];
  const vehicleList = Array.isArray(vehicles) ? vehicles : [];
  const sellCount = vehicleList.filter((vehicle) => vehicle?.relationType === 'sell').length;
  const buyCount = vehicleList.filter((vehicle) => vehicle?.relationType === 'buy_intent').length;
  const procureCount = vehicleList.filter((vehicle) => vehicle?.relationType === 'procure_intent').length;

  const dealerBio = matchTermList(headline, terms.dealerRoles);
  const importerBio = matchTermList(headline, terms.importerRoles);
  const dealerPostHits = list.some((text) => matchTermList(text, terms.dealerRoles).length > 0);
  const importerPostHits = list.some((text) => matchTermList(text, terms.importerRoles).length > 0);
  const procureBio = matchTermList(headline, terms.buyer.strong.procurement);
  const buyPostHits = list.some((text) => classifyPostText(text, terms).kind === 'buy_intent');

  let customerType = '';
  let confidence = 0;
  if (importerBio.length > 0 || importerPostHits) {
    customerType = 'importer';
    confidence = importerBio.length >= 2 ? 0.88 : 0.78;
  } else if (sellCount > 0 || dealerBio.length > 0 || dealerPostHits) {
    customerType = 'dealer';
    confidence = sellCount >= 2 ? 0.88 : 0.78;
  } else if (procureCount > 0 || procureBio.length > 0) {
    customerType = 'procurement';
    confidence = procureCount >= 1 ? 0.82 : 0.7;
  } else if (buyCount > 0 || buyPostHits) {
    customerType = 'buyer';
    confidence = 0.72;
  }
  if (!customerType) return empty;

  const languageText = [headline, ...list].join(' ');
  const language = detectLanguage(languageText)?.language ?? null;
  return {
    customerType,
    confidence: roundConfidence(confidence),
    segment: customerType === 'buyer' ? 'b2c' : 'b2b',
    language,
  };
}

/**
 * 非中国作者 + 正文出现「从中国订货/发货/进口」时，按进口商处理：
 * 这类人即使写「nous proposons des véhicules」（转售口吻），对我们的出口
 * 业务也是买家（进口商），不是本地车商。
 */
export function isChinaImportingBuyer({ text = '', countryCode = '' } = {}) {
  const code = String(countryCode || '').trim().toUpperCase();
  if (!code || code === 'CN') return false;
  const source = String(text || '');
  if (!/(?:\bchina\b|\bchine\b|中国)/i.test(source)) return false;
  return /(?:from china|depuis la chine|en chine|de chine|desde china|import|importation|sourcing|commande|livraison|delivery|shipping|order)/i.test(source);
}

const CHINESE_SCRIPT = /[\u4e00-\u9fff]/;
const CHINA_MARKERS = /\b(?:china|prc|guangzhou|shenzhen|qingdao|shanghai|tianjin|ningbo|xiamen|zhengzhou|chengdu|yiwu)\b|中国|广州|深圳|青岛|上海|天津|宁波|厦门|郑州|成都|义乌/i;
const EXPORT_MARKERS = /\b(?:export(?:er|ers|ing|s)?|used\s*cars?|second[-\s]?hand\s*cars?)\b|出口|二手车/i;

/**
 * 中国二手车出口车商（主页/公司）识别，用于**豁免黑名单**：
 * 这些主页是挖评论客户的重要入口，即使本轮没判成客户也不能被拉黑。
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

const TYPE_RANK = Object.freeze({ exporter: 0, importer: 1, dealer: 2, procurement: 3, buyer: 4 });
const SOURCE_RANK = Object.freeze({
  following: 0, friends: 1, group: 2, search: 3, comment: 4, search_posts: 5, feed: 6, reels: 7,
});

/** 潜客评分与 A/B/C 分级（确定性；无随机、无模型）。 */
export function scoreCustomer({ customerType, vehicles = [], recentPosts = 0, contact = null } = {}) {
  const list = Array.isArray(vehicles) ? vehicles : [];
  const sell = list.filter((vehicle) => vehicle?.relationType === 'sell').length;
  const procure = list.filter((vehicle) => vehicle?.relationType === 'procure_intent').length;
  const buy = list.filter((vehicle) => vehicle?.relationType === 'buy_intent').length;
  const posts = Number.isFinite(Number(recentPosts)) ? Math.max(0, Number(recentPosts)) : 0;
  const hasContact = Boolean(contact?.phone || contact?.email || contact?.whatsapp);

  let score = 0.12;
  if (customerType === 'dealer' || customerType === 'exporter') score += 0.25;
  else if (customerType === 'importer') score += 0.3;
  else if (customerType === 'procurement') score += 0.25;
  else if (customerType === 'buyer') score += 0.2;
  score += Math.min(0.32, sell * 0.08);
  score += Math.min(0.24, procure * 0.12);
  score += Math.min(0.18, buy * 0.06);
  score += Math.min(0.1, posts * 0.01);
  if (hasContact) score += 0.05;
  const rounded = roundConfidence(score);
  const grade = rounded >= 0.8 ? 'A' : rounded >= 0.6 ? 'B' : 'C';
  return { score: rounded, grade };
}

/* ------------------------------------------------------------------ */
/* 输出整形                                                             */
/* ------------------------------------------------------------------ */

function normalizeProfileUrlValue(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return parseProfileLink(value)?.profileUrl ?? null;
}

function normalizeRelationType(value) {
  return RELATION_TYPES.includes(String(value)) ? String(value) : null;
}

function normalizeVehicleStatus(value, relationType) {
  if (relationType !== 'sell') return 'unknown';
  const status = String(value ?? '').trim().toLowerCase();
  if (status === 'sold' || status === 'reserved' || status === 'for_sale') return status;
  return 'for_sale';
}

function toNullableNumber(value, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return integer ? Math.round(number) : Math.round(number * 10000) / 10000;
}

/** 单台车输出固定形状；relationType 非法时返回 null。 */
export function normalizeVehicle(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const relationType = normalizeRelationType(item.relationType);
  if (!relationType) return null;

  const year = toNullableNumber(item.year, { min: 1900, max: 2100, integer: true });
  const price = toNullableNumber(item.price, { min: 0, max: 1e12 });
  const mileageKm = toNullableNumber(item.mileageKm, { min: 0, max: 2000000, integer: true });
  const quantity = toNullableNumber(item.quantity, { min: 1, max: 999, integer: true }) ?? 1;
  const currencyText = stringOrNull(item.currency);
  const currency = currencyText && /^[A-Za-z]{2,5}$/.test(currencyText)
    ? currencyText.toUpperCase()
    : null;
  const condition = ['new', 'used', 'tokunbo', 'foreign_used', 'local_used', 'unknown']
    .includes(String(item.condition)) ? String(item.condition) : 'unknown';

  return {
    relationType,
    vehicleStatus: normalizeVehicleStatus(item.vehicleStatus, relationType),
    brand: stringOrNull(item.brand),
    brandNormalized: stringOrNull(item.brandNormalized) ?? stringOrNull(item.brand),
    model: stringOrNull(item.model),
    modelNormalized: stringOrNull(item.modelNormalized) ?? stringOrNull(item.model),
    year,
    price,
    currency,
    priceUsd: toNullableNumber(item.priceUsd, { min: 0, max: 1e12 }),
    mileageKm,
    condition,
    quantity,
    sourcePostUrl: sanitizeFacebookUrl(item.sourcePostUrl),
    targetPostUrl: sanitizeFacebookUrl(item.targetPostUrl),
    postedAt: isoOrNull(item.postedAt),
    confidence: roundConfidence(item.confidence),
    evidence: truncate(cleanText(item.evidence), EVIDENCE_TEXT_MAX) || '',
    // 原文留档：帖子全文、评论全文与抓到的评论数。
    postText: truncate(cleanText(item.postText), POST_TEXT_MAX) || '',
    commentText: truncate(cleanText(item.commentText), COMMENT_TEXT_MAX) || '',
    commentCount: toNullableNumber(item.commentCount, { min: 0, max: 1000000, integer: true }),
  };
}

function vehicleFingerprint(vehicle) {
  return [
    vehicle.relationType, vehicle.brandNormalized, vehicle.modelNormalized,
    vehicle.year, vehicle.price, vehicle.currency, vehicle.sourcePostUrl,
    vehicle.targetPostUrl,
  ].join('|').toLowerCase();
}

function sortVehicles(vehicles) {
  const relationOrder = { sell: 0, procure_intent: 1, buy_intent: 2 };
  return [...vehicles].sort((a, b) => (
    (relationOrder[a.relationType] ?? 9) - (relationOrder[b.relationType] ?? 9)
    || String(b.postedAt ?? '').localeCompare(String(a.postedAt ?? ''))
    || String(a.brandNormalized ?? '').localeCompare(String(b.brandNormalized ?? ''))
    || String(a.modelNormalized ?? '').localeCompare(String(b.modelNormalized ?? ''))
    || (b.year ?? 0) - (a.year ?? 0)
    || (b.price ?? 0) - (a.price ?? 0)
    || String(a.evidence).localeCompare(String(b.evidence))
  ));
}

function normalizeEvidence(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const type = stringOrNull(item.type);
  const text = truncate(cleanText(item.text), CUSTOMER_EVIDENCE_TEXT_MAX);
  if (!text && !item.url) return null;
  return {
    type: type && type.length <= 20 ? type : 'post',
    text,
    url: sanitizeFacebookUrl(item.url),
    matchedTerms: (Array.isArray(item.matchedTerms) ? item.matchedTerms : [])
      .map((term) => truncate(term, 40))
      .filter(Boolean)
      .slice(0, 10),
  };
}

function normalizeSocialAccount(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const profileUrl = normalizeProfileUrlValue(item.url);
  const parsed = profileUrl ? parseProfileLink(profileUrl) : null;
  const uid = stringOrNull(item.uid) ?? parsed?.userId ?? null;
  if (!profileUrl || !uid) return null;
  const role = ['profile', 'page', 'group'].includes(String(item.role)) ? String(item.role) : 'profile';
  return {
    platform: 'facebook',
    uid,
    url: profileUrl,
    role,
    isPrimary: Boolean(item.isPrimary),
    source: item.source === 'manual' ? 'manual' : 'auto',
  };
}

function normalizeContact(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    phone: stringOrNull(item.phone),
    whatsapp: stringOrNull(item.whatsapp),
    email: stringOrNull(item.email),
  };
}

function normalizeCountryFields(item) {
  const rawCode = stringOrNull(item.countryCode);
  const countryCode = rawCode && /^[A-Za-z]{2}$/.test(rawCode) ? rawCode.toUpperCase() : null;
  const info = countryCode ? countryInfo(countryCode) : null;
  const source = String(item.countrySource ?? 'unknown');
  const allowedSources = new Set([
    'profile_location', 'page_address', 'phone_prefix', 'city_mention',
    'currency', 'language', 'group', 'manual', 'unknown',
  ]);
  return {
    countryCode,
    countryName: countryCode
      ? (stringOrNull(item.countryName) ?? info?.name ?? null)
      : null,
    region: countryCode
      ? (stringOrNull(item.region) ?? info?.region ?? null)
      : null,
    city: countryCode ? stringOrNull(item.city) : null,
    countrySource: allowedSources.has(source) ? source : 'unknown',
    countryConfidence: countryCode ? roundConfidence(item.countryConfidence) : 0,
  };
}

/** 单个客户输出固定形状；没有 uid 或 customerType 时返回 null。 */
/** 服务端 AI 复核用的候选帖：只保留判定需要的字段，文本截断到 800 字。 */
function normalizeReviewPost(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const countryCode = String(item.countryCode ?? '').trim().toUpperCase();
  return {
    uid: stringOrNull(item.uid),
    name: stringOrNull(item.name),
    authorProfileUrl: normalizeProfileUrlValue(item.authorProfileUrl),
    source: stringOrNull(item.source),
    groupId: stringOrNull(item.groupId),
    groupUrl: stringOrNull(item.groupUrl),
    groupName: stringOrNull(item.groupName),
    countryCode: /^[A-Z]{2}$/.test(countryCode) ? countryCode : null,
    countryName: stringOrNull(item.countryName),
    region: stringOrNull(item.region),
    city: stringOrNull(item.city),
    countrySource: stringOrNull(item.countrySource),
    countryConfidence: Number.isFinite(Number(item.countryConfidence))
      ? Math.max(0, Math.min(1, Number(item.countryConfidence)))
      : 0,
    url: stringOrNull(item.url),
    text: cleanText(item.text).slice(0, 800),
    postedAt: stringOrNull(item.postedAt),
  };
}

/**
 * 客户级评论聚合（W1-06 契约）：
 *   postCount     窗口内采集到的该客户帖子数；
 *   totalComments 这些帖子的评论数合计；
 *   avgComments   平均每帖评论数，保留 1 位小数（0 帖为 0）；
 *   maxComments   单帖最高评论数。
 * commentCount 缺失/非法按 0 计，帖子本身仍计入 postCount。
 */
export function aggregateCommentStats(posts) {
  const list = Array.isArray(posts) ? posts : [];
  let postCount = 0;
  let totalComments = 0;
  let maxComments = 0;
  for (const raw of list) {
    postCount += 1;
    const value = Number(raw?.commentCount);
    const count = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
    totalComments += count;
    if (count > maxComments) maxComments = count;
  }
  const avgComments = postCount > 0
    ? Math.round((totalComments / postCount) * 10) / 10
    : 0;
  return {
    postCount, totalComments, avgComments, maxComments,
  };
}

export function normalizeCustomer(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const customerType = CUSTOMER_TYPES.includes(String(item.customerType))
    ? String(item.customerType)
    : '';
  if (!customerType) return null;

  const profileUrl = normalizeProfileUrlValue(item.profileUrl);
  const parsed = profileUrl ? parseProfileLink(profileUrl) : null;
  const uid = stringOrNull(item.uid) ?? parsed?.userId ?? null;
  if (!uid) return null;

  const pageUrl = normalizeProfileUrlValue(item.pageUrl);
  const country = normalizeCountryFields(item);
  const vehicles = sortVehicles(
    (Array.isArray(item.vehicles) ? item.vehicles : [])
      .map(normalizeVehicle)
      .filter(Boolean),
  );
  const uniqueVehicles = [];
  const seenVehicles = new Set();
  for (const vehicle of vehicles) {
    const fingerprint = vehicleFingerprint(vehicle);
    if (seenVehicles.has(fingerprint)) continue;
    seenVehicles.add(fingerprint);
    uniqueVehicles.push(vehicle);
    if (uniqueVehicles.length >= VEHICLES_PER_CUSTOMER) break;
  }

  const contact = normalizeContact(item.contact);
  const recentPosts = toNullableNumber(item.recentPosts, { min: 0, max: 100000, integer: true }) ?? 0;
  // 客户级评论聚合：postCount/totalComments/maxComments 由上游按窗口内帖子传入，
  // avgComments 始终按当前合计重算，保证 totalComments >= maxComments 且自洽。
  const postCount = toNullableNumber(item.postCount, { min: 0, max: 1000000, integer: true }) ?? 0;
  const totalComments = toNullableNumber(item.totalComments, { min: 0, max: 1000000, integer: true }) ?? 0;
  const maxComments = Math.min(
    toNullableNumber(item.maxComments, { min: 0, max: 1000000, integer: true }) ?? 0,
    totalComments,
  );
  const avgComments = postCount > 0
    ? Math.round((totalComments / postCount) * 10) / 10
    : 0;
  const derived = scoreCustomer({ customerType, vehicles: uniqueVehicles, recentPosts, contact });
  const confidence = roundConfidence(item.confidence ?? 0);
  const score = toNullableNumber(item.score, { min: 0, max: 1 }) ?? derived.score;
  const grade = ['A', 'B', 'C'].includes(String(item.grade)) ? String(item.grade) : derived.grade;

  const evidence = [];
  for (const entry of Array.isArray(item.evidence) ? item.evidence : []) {
    const normalized = normalizeEvidence(entry);
    if (normalized && (normalized.text || normalized.url)) evidence.push(normalized);
    if (evidence.length >= CUSTOMER_EVIDENCE_MAX) break;
  }

  const socialAccounts = [];
  for (const entry of Array.isArray(item.socialAccounts) ? item.socialAccounts : []) {
    const normalized = normalizeSocialAccount(entry);
    if (normalized) socialAccounts.push(normalized);
    if (socialAccounts.length >= 10) break;
  }
  if (profileUrl && !socialAccounts.some((account) => account.url === profileUrl)) {
    socialAccounts.unshift({
      platform: 'facebook',
      uid: parsed?.userId ?? uid,
      url: profileUrl,
      role: 'profile',
      isPrimary: true,
      source: 'auto',
    });
  }
  if (pageUrl && !socialAccounts.some((account) => account.url === pageUrl)) {
    socialAccounts.push({
      platform: 'facebook',
      uid: parseProfileLink(pageUrl)?.userId ?? pageUrl.split('/').filter(Boolean).pop() ?? null,
      url: pageUrl,
      role: 'page',
      isPrimary: false,
      source: 'auto',
    });
  }

  const source = CUSTOMER_SOURCES.includes(String(item.source)) ? String(item.source) : 'following';
  const tags = (Array.isArray(item.tags) ? item.tags : [])
    .map((tag) => truncate(tag, 40))
    .filter(Boolean)
    .slice(0, 20);
  // 群组来源：链接只保留可复用的 /groups/<id>，id 以链接为准，名称截断。
  const groupUrl = normalizeGroupUrl(item.groupUrl);
  const groupIdFromUrl = groupUrl?.match(/\/groups\/([^/?#]+)$/)?.[1] ?? null;
  const rawGroupId = stringOrNull(item.groupId);
  const groupId = groupIdFromUrl
    ?? (rawGroupId && /^[A-Za-z0-9._-]{2,120}$/.test(rawGroupId) ? rawGroupId : null);

  return {
    uid,
    name: stringOrNull(item.name),
    profileUrl,
    pageUrl,
    // 帖子级去重键（source=feed）：服务端按 profileUrl + postUrl 判断
    // 该帖是否已在最近批次出现过；其他来源可能为 null。
    postUrl: sanitizeFacebookUrl(item.postUrl),
    customerType,
    segment: customerType === 'buyer' ? 'b2c' : 'b2b',
    countryCode: country.countryCode,
    countryName: country.countryName,
    region: country.region,
    city: country.city,
    countrySource: country.countrySource,
    countryConfidence: country.countryConfidence,
    groupId,
    groupUrl,
    groupName: stringOrNull(item.groupName) ? truncate(String(item.groupName), 200) : null,
    language: stringOrNull(item.language) && /^[a-z]{2,3}$/i.test(String(item.language))
      ? String(item.language).toLowerCase()
      : null,
    confidence,
    score,
    grade,
    source,
    isNew: Boolean(item.isNew),
    socialAccounts,
    contact,
    notes: truncate(cleanText(item.notes), 500),
    tags,
    evidence,
    recentPosts,
    postCount,
    totalComments,
    avgComments,
    maxComments,
    lastPostAt: isoOrNull(item.lastPostAt),
    vehicles: uniqueVehicles,
  };
}

/**
 * 按 profileUrl（退回 uid）合并同一个人：
 *   - 车商/进口商/采购商类型优先于 buyer；
 *   - 车辆按指纹去重；
 *   - 国家取置信度更高的已知信号；来源取更接近名单的（following > friends > group > search > comment）。
 */
export function mergeCustomerRecords(customers) {
  const rows = [];
  const index = new Map();
  for (const raw of Array.isArray(customers) ? customers : []) {
    const customer = normalizeCustomer(raw);
    if (!customer) continue;
    const key = customer.profileUrl ?? `uid:${customer.uid}`;
    const existing = index.get(key);
    if (!existing) {
      index.set(key, customer);
      rows.push(customer);
      continue;
    }

    if ((TYPE_RANK[customer.customerType] ?? 9) < (TYPE_RANK[existing.customerType] ?? 9)) {
      existing.customerType = customer.customerType;
      existing.segment = customer.customerType === 'buyer' ? 'b2c' : 'b2b';
    }
    existing.confidence = Math.max(existing.confidence, customer.confidence);
    existing.recentPosts = Math.max(existing.recentPosts, customer.recentPosts);
    // 同一人可能由主页帖与信息流作者两条记录合并：帖数与评论合计累加，
    // 单帖最高取较大者，平均按合并后的合计重算。
    existing.postCount += customer.postCount;
    existing.totalComments += customer.totalComments;
    existing.maxComments = Math.min(
      Math.max(existing.maxComments, customer.maxComments),
      existing.totalComments,
    );
    existing.avgComments = existing.postCount > 0
      ? Math.round((existing.totalComments / existing.postCount) * 10) / 10
      : 0;
    if (!existing.name && customer.name) existing.name = customer.name;
    if (!existing.profileUrl && customer.profileUrl) existing.profileUrl = customer.profileUrl;
    if (!existing.pageUrl && customer.pageUrl) existing.pageUrl = customer.pageUrl;
    // 同一人可能有多条帖子记录：postUrl 取最新一帖，供服务端跨批次去重。
    if (customer.postUrl && (
      !existing.postUrl
      || (customer.lastPostAt && (!existing.lastPostAt || customer.lastPostAt > existing.lastPostAt))
    )) {
      existing.postUrl = customer.postUrl;
    }
    if ((SOURCE_RANK[customer.source] ?? 9) < (SOURCE_RANK[existing.source] ?? 9)) {
      existing.source = customer.source;
    }
    if (customer.countryCode && (
      !existing.countryCode
      || customer.countryConfidence > existing.countryConfidence
    )) {
      existing.countryCode = customer.countryCode;
      existing.countryName = customer.countryName;
      existing.region = customer.region;
      existing.city = customer.city;
      existing.countrySource = customer.countrySource;
      existing.countryConfidence = customer.countryConfidence;
    }
    if (!existing.language && customer.language) existing.language = customer.language;
    if (!existing.groupId && customer.groupId) {
      existing.groupId = customer.groupId;
      existing.groupUrl = customer.groupUrl;
      existing.groupName = customer.groupName;
    }

    existing.contact = {
      phone: existing.contact.phone ?? customer.contact.phone,
      whatsapp: existing.contact.whatsapp ?? customer.contact.whatsapp,
      email: existing.contact.email ?? customer.contact.email,
    };

    const vehicleSeen = new Set(existing.vehicles.map(vehicleFingerprint));
    for (const vehicle of customer.vehicles) {
      const fingerprint = vehicleFingerprint(vehicle);
      if (vehicleSeen.has(fingerprint)) continue;
      vehicleSeen.add(fingerprint);
      existing.vehicles.push(vehicle);
      if (existing.vehicles.length >= VEHICLES_PER_CUSTOMER) break;
    }
    existing.vehicles = sortVehicles(existing.vehicles).slice(0, VEHICLES_PER_CUSTOMER);

    const evidenceSeen = new Set(existing.evidence.map((entry) => `${entry.type}|${entry.text}|${entry.url}`));
    for (const entry of customer.evidence) {
      const fingerprint = `${entry.type}|${entry.text}|${entry.url}`;
      if (evidenceSeen.has(fingerprint)) continue;
      evidenceSeen.add(fingerprint);
      existing.evidence.push(entry);
      if (existing.evidence.length >= CUSTOMER_EVIDENCE_MAX) break;
    }

    for (const account of customer.socialAccounts) {
      if (!existing.socialAccounts.some((item) => item.url === account.url)) {
        existing.socialAccounts.push(account);
      }
    }
    existing.tags = [...new Set([...existing.tags, ...customer.tags])].slice(0, 20);
    existing.notes = truncate(`${existing.notes} ${customer.notes}`.trim(), 500);
    if (customer.lastPostAt && (!existing.lastPostAt || customer.lastPostAt > existing.lastPostAt)) {
      existing.lastPostAt = customer.lastPostAt;
    }
    if (!existing.countryCode && customer.countryCode) {
      existing.countryCode = customer.countryCode;
      existing.countryName = customer.countryName;
      existing.region = customer.region;
      existing.city = customer.city;
      existing.countrySource = customer.countrySource;
      existing.countryConfidence = customer.countryConfidence;
    }
  }

  for (const customer of rows) {
    const derived = scoreCustomer({
      customerType: customer.customerType,
      vehicles: customer.vehicles,
      recentPosts: customer.recentPosts,
      contact: customer.contact,
    });
    customer.score = derived.score;
    customer.grade = derived.grade;
  }
  return rows;
}

function normalizeSkipped(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const stage = stringOrNull(item.stage);
  const reason = stringOrNull(item.reason);
  if (!reason) return null;
  return {
    stage: truncate(stage ?? 'unknown', 40),
    target: item.target ? refHash(item.target) : null,
    reason: truncate(reason, 60),
  };
}

function dedupeSkipped(skipped) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(skipped) ? skipped : []) {
    const entry = normalizeSkipped(raw);
    if (!entry) continue;
    const key = `${entry.stage}|${entry.target}|${entry.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  out.sort((a, b) => (
    `${a.stage}|${a.target}|${a.reason}`.localeCompare(`${b.stage}|${b.target}|${b.reason}`)
  ));
  return out;
}

function byteLength(value) {
  const text = JSON.stringify(value);
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return Buffer.byteLength(text, 'utf8');
}

function sortCustomers(customers) {
  return [...customers].sort((a, b) => (
    b.score - a.score
    || b.confidence - a.confidence
    || (TYPE_RANK[a.customerType] ?? 9) - (TYPE_RANK[b.customerType] ?? 9)
    || String(a.uid).localeCompare(String(b.uid))
  ));
}

/**
 * 契约 §3 报告整形：
 *   - customers 按 score/confidence 确定性排序，最多 300；
 *   - 每客户 vehicles 最多 30；
 *   - skipped 去重排序，最多 200；
 *   - 结果严格 < 4 MiB（超出时从最低分客户开始丢弃并记 report_truncated）；
 *   - ignoredCount 只统计术语表判为 ignore 的帖子/回复，不进 skipped。
 */
export function buildMarketReport({
  sourceMode = 'both',
  xDays = X_DAYS_DEFAULT,
  regions = [],
  countries = [],
  scanned = 0,
  customers = [],
  review = [],
  skipped = [],
  blacklist = [],
  ignoredCount = 0,
  maxDealers = MAX_DEALERS_DEFAULT,
  tookMs = 0,
} = {}) {
  const merged = sortCustomers(mergeCustomerRecords(customers));
  const skippedList = dedupeSkipped(skipped).slice(0, SKIPPED_LIMIT);

  const dealerLimit = Math.max(1, Math.min(MAX_DEALERS_MAX, Number(maxDealers) || MAX_DEALERS_DEFAULT));
  const retained = [];
  let dealerCount = 0;
  for (const customer of merged) {
    if (customer.customerType === 'dealer') {
      if (dealerCount >= dealerLimit) {
        skippedList.push({ stage: 'customer', target: refHash(customer.uid), reason: 'dealer_limit' });
        continue;
      }
      dealerCount += 1;
    }
    if (retained.length >= CUSTOMER_LIMIT) {
      skippedList.push({ stage: 'customer', target: refHash(customer.uid), reason: 'customer_limit' });
      continue;
    }
    retained.push(customer);
  }

  const report = {
    site: SITE,
    sourceMode: REPORT_SOURCE_MODES.includes(sourceMode) ? sourceMode : 'both',
    xDays: Math.max(0, Math.round(Number(xDays) || X_DAYS_DEFAULT)),
    regions: [...new Set((Array.isArray(regions) ? regions : []).map(canonicalRegion).filter(Boolean))],
    countries: [...new Set((Array.isArray(countries) ? countries : [])
      .map((item) => String(item).trim().toUpperCase())
      .filter((item) => /^[A-Z]{2}$/.test(item)))],
    scanned: Math.max(0, Math.round(Number(scanned) || 0)),
    counts: {
      people: 0, dealers: 0, importers: 0, procurement: 0, buyers: 0,
      listings: 0, inquiries: 0, skipped: 0,
    },
    customers: retained,
    // 词典判成 ignore 但含车辆术语的帖子，交服务端模型复核（最多 50 条）。
    review: (Array.isArray(review) ? review : [])
      .map(normalizeReviewPost)
      .filter((item) => item.url && item.authorProfileUrl)
      .slice(0, 50),
    blacklist: Array.isArray(blacklist) ? blacklist.slice(0, 500) : [],
    skipped: [],
    ignoredCount: Math.max(0, Math.round(Number(ignoredCount) || 0)),
    tookMs: Math.max(0, Math.round(Number(tookMs) || 0)),
  };

  const recomputeCounts = () => {
    const counts = {
      people: report.scanned,
      dealers: 0, importers: 0, procurement: 0, buyers: 0,
      listings: 0, inquiries: 0, skipped: report.skipped.length,
    };
    for (const customer of report.customers) {
      if (customer.customerType === 'dealer') counts.dealers += 1;
      else if (customer.customerType === 'importer') counts.importers += 1;
      else if (customer.customerType === 'procurement') counts.procurement += 1;
      else if (customer.customerType === 'buyer') counts.buyers += 1;
      for (const vehicle of customer.vehicles) {
        if (vehicle.relationType === 'sell') counts.listings += 1;
        else counts.inquiries += 1;
      }
    }
    report.counts = counts;
  };

  // 先按上限截断 skipped，再按字节预算丢客户；每次丢客户都保留一个固定 skipped 记录。
  let finalSkipped = dedupeSkipped(skippedList).slice(0, SKIPPED_LIMIT);
  report.skipped = finalSkipped;
  recomputeCounts();

  const budget = MAX_REPORT_BYTES - REPORT_BYTE_RESERVE;
  while (report.customers.length > 0 && byteLength(report) > budget) {
    report.customers.pop();
    finalSkipped = dedupeSkipped([
      ...finalSkipped,
      { stage: 'batch', target: 'report', reason: 'report_truncated' },
    ]).slice(0, SKIPPED_LIMIT);
    report.skipped = finalSkipped;
    recomputeCounts();
  }
  while (byteLength(report) > budget && report.skipped.length > 0) {
    report.skipped = report.skipped.slice(0, -1);
    recomputeCounts();
  }

  return report;
}
