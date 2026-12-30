// carlots.listing_collect 的纯函数：
//   - 站点配置（carlots.ng；www.carlots.ng 与已并入的 carmart.ng 统一到 carlots.ng）
//   - parseCarlotsUrl / normalizeParams / buildPageUrl
//   - parsePriceText / parsePostedAt / parseVehicleFields / inferRelationType
//   - parseListingHtml：SSR 卡片（li.listing）+ JSON-LD ItemList 兜底
//   - parseDetailHtml：详情页 JSON-LD Vehicle + DOM attributes 兜底
//   - toCarlotsItem / buildCarlotsResult：统一市场信号 items[]（site="carlots"）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'carlots.listing_collect';
export const SIGNAL_SITE_ROOT = 'carlots';

export const MAX_URLS = 20;
export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 200;
export const MAX_ITEMS_DEFAULT = 20;
export const MAX_PAGES_MIN = 1;
export const MAX_PAGES_MAX = 20;
export const MAX_PAGES_DEFAULT = 1;
export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 120000;

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

export const SITE = Object.freeze({
  siteId: SIGNAL_SITE_ROOT,
  key: 'carlots',
  domain: 'carlots.ng',
  origin: 'https://carlots.ng',
  hostnames: Object.freeze(['carlots.ng', 'www.carlots.ng', 'carmart.ng', 'www.carmart.ng']),
  countryCode: 'NG',
  lang: 'en',
  currency: 'NGN',
  defaultUrl: 'https://carlots.ng/cars',
});

export const ALLOWED_HOSTS = SITE.hostnames;

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export function isAllowedCarlotsHost(hostname) {
  if (typeof hostname !== 'string') return false;
  return SITE.hostnames.includes(hostname.toLowerCase());
}

/**
 * 校验 carlots.ng 网址：允许 carlots.ng / www.carlots.ng / carmart.ng（301 并入），
 * http(s)，无凭据/端口；统一为 https://carlots.ng/...。
 * kind='detail' 表示 /cars/{slug}_i{id} 详情页，其余按列表页处理。
 */
export function parseCarlotsUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ParamError('url_not_allowed', 'url must be a non-empty string');
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ParamError('url_not_allowed', `not a valid absolute URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ParamError('url_not_allowed', `unsupported protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new ParamError('url_not_allowed', 'url must not contain credentials');
  }
  if (url.port !== '') {
    throw new ParamError('url_not_allowed', `non-default port not allowed: ${url.port}`);
  }
  if (!isAllowedCarlotsHost(url.hostname)) {
    throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`);
  }
  const pathname = url.pathname === '' ? '/' : url.pathname;
  const canonical = `https://${SITE.domain}${pathname}${url.search}`;
  const kind = /^\/cars\/[^/]+_i\d+\/?$/i.test(pathname) ? 'detail' : 'listing';
  return { url: canonical, kind };
}

/**
 * 参数归一：
 *   urls       可选：覆盖默认列表页的 URL 列表（最多 20 个），默认 [https://carlots.ng/cars]
 *   maxItems   最多采集条数，默认 20，1..200
 *   maxPages   最多翻页数，默认 1，1..20（/cars → /cars/2 → /cars/3 ...）
 *   headless   保留兼容参数，默认 true（纯 HTTP SSR 抓取，不启动浏览器）
 *   timeoutMs  执行预算，默认 120000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  let urls = [{ url: SITE.defaultUrl, kind: 'listing' }];
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) {
      throw new ParamError('invalid_params', 'urls must be an array of URLs');
    }
    if (input.urls.length > MAX_URLS) {
      throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    }
    if (input.urls.length > 0) {
      const out = [];
      const seen = new Set();
      for (const rawUrl of input.urls) {
        const parsed = parseCarlotsUrl(rawUrl);
        if (seen.has(parsed.url)) continue;
        seen.add(parsed.url);
        out.push(parsed);
      }
      urls = out;
    }
  }
  return {
    urls,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
  };
}

/**
 * 列表页翻页 URL：/cars → /cars/2；/cars/2 → /cars/3；带 query 的 URL 退回 ?page=N。
 */
export function buildPageUrl(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  if (pageNumber <= 1) return url.href;
  const m = /^(.*\/cars)(?:\/\d+)?\/?$/i.exec(url.pathname);
  if (m) {
    url.pathname = `${m[1]}/${pageNumber}`;
    return url.href;
  }
  url.searchParams.set('page', String(pageNumber));
  return url.href;
}

// ---------------------------------------------------------------------------
// 文本 / HTML 工具
// ---------------------------------------------------------------------------

function decodeEntities(value) {
  return String(value ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      const code = parseInt(n, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function stripTags(value) {
  return decodeEntities(String(value ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

const titleTag = (html) => {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? stripTags(m[1]) : '';
};

const BLOCKED_RE = /just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard|captcha|access denied/i;
const RATE_LIMIT_RE = /too many requests|rate limit|slow down/i;
const EMPTY_RE = /no (?:cars|listings|vehicles|ads|results) (?:found|match)|0 (?:results|cars|listings|vehicles)|nothing found|no matching|did not match any/i;

export function detectBlocked(html) {
  const title = titleTag(html);
  if (BLOCKED_RE.test(title)) return true;
  return BLOCKED_RE.test(stripTags(String(html).slice(0, 6000)));
}

export function detectRateLimited(html) {
  return RATE_LIMIT_RE.test(titleTag(html)) || RATE_LIMIT_RE.test(stripTags(String(html).slice(0, 6000)));
}

// ---------------------------------------------------------------------------
// 价格 / 车型 / 时间解析
// ---------------------------------------------------------------------------

const BRAND_TABLE = [
  ['Toyota', ['toyota']],
  ['Lexus', ['lexus']],
  ['Honda', ['honda']],
  ['Mercedes-Benz', ['mercedes-benz', 'mercedes benz', 'mercedes', 'benz', 'merc']],
  ['BMW', ['bmw']],
  ['Audi', ['audi']],
  ['Volkswagen', ['volkswagen', 'vw']],
  ['Ford', ['ford']],
  ['Nissan', ['nissan']],
  ['Hyundai', ['hyundai']],
  ['Kia', ['kia']],
  ['Peugeot', ['peugeot']],
  ['Mitsubishi', ['mitsubishi']],
  ['Chevrolet', ['chevrolet', 'chevy']],
  ['Land Rover', ['land rover', 'landrover', 'range rover', 'rangerover']],
  ['Jeep', ['jeep']],
  ['Mazda', ['mazda']],
  ['Subaru', ['subaru']],
  ['Isuzu', ['isuzu']],
  ['Suzuki', ['suzuki']],
  ['Renault', ['renault']],
  ['Dacia', ['dacia']],
  ['Citroen', ['citroen', 'citroën']],
  ['Opel', ['opel', 'vauxhall']],
  ['Volvo', ['volvo']],
  ['Tesla', ['tesla']],
  ['Chery', ['chery']],
  ['Geely', ['geely']],
  ['BYD', ['byd']],
  ['MG', ['mg']],
  ['Haval', ['haval']],
  ['Great Wall', ['great wall', 'gwm']],
  ['Changan', ['changan']],
  ['DFSK', ['dfsk']],
  ['Jetour', ['jetour']],
  ['Omoda', ['omoda']],
  ['Jaecoo', ['jaecoo']],
  ['GAC', ['gac']],
  ['Dongfeng', ['dongfeng']],
  ['JAC', ['jac']],
  ['Foton', ['foton']],
  ['Sinotruk', ['sinotruk', 'howo']],
  ['Shacman', ['shacman']],
  ['FAW', ['faw']],
  ['Maxus', ['maxus']],
  ['Lifan', ['lifan']],
  ['Hongqi', ['hongqi']],
  ['Tank', ['tank']],
  ['Zeekr', ['zeekr']],
  ['Hino', ['hino']],
  ['Fiat', ['fiat']],
  ['Seat', ['seat']],
  ['Skoda', ['skoda']],
  ['Porsche', ['porsche']],
  ['Mini', ['mini']],
  ['Infiniti', ['infiniti']],
  ['Acura', ['acura']],
  ['Cadillac', ['cadillac']],
  ['Chrysler', ['chrysler']],
  ['Dodge', ['dodge']],
  ['Buick', ['buick']],
  ['Pontiac', ['pontiac']],
  ['Rolls-Royce', ['rolls-royce', 'rolls royce']],
  ['Avatr', ['avatr']],
  ['Bestune', ['bestune']],
];

const MODEL_STOP_WORDS = new Set([
  'for', 'sale', 'selling', 'sell', 'buy', 'buying', 'wanted', 'want', 'need', 'needed',
  'urgent', 'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap',
  'clean', 'neat', 'registered', 'tokunbo', 'foreign', 'accident', 'free', 'direct',
  'owner', 'firstbody', 'first', 'body', 'with', 'and', 'in', 'at', 'on', 'to', 'from', 'of',
  'the', 'a', 'an', 'only', 'full', 'low', 'mileage', 'automatic', 'manual', 'petrol', 'diesel',
  'leather', 'papers', 'custom', 'duty', 'cleared', 'car', 'cars', 'vehicle', 'vehicles',
  'suv', 'sedan', 'available', 'now', 'new', 'used', 'black', 'white', 'silver', 'grey', 'gray',
  'red', 'blue', 'green', 'yellow', 'brown', 'gold', 'golden', 'orange', 'beige', 'ash', 'wine',
  'like', 'brand', 'very', 'hot', 'fresh', 'occasion', 'neuve', 'neuf', 'usado', 'usada',
  'nigerian', 'ex', 'belgium', 'canadian', 'american', 'blue', 'plate', 'painted', 'customs',
]);

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findAliasIndex(lowerText, alias) {
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(alias)}(?![a-z0-9])`, 'i');
  const match = re.exec(lowerText);
  if (!match) return -1;
  return match.index + match[1].length;
}

export function parseVehicleFields(text) {
  const out = { brand: null, model: null, year: null };
  if (typeof text !== 'string' || text.trim() === '') return out;
  const clean = text.replace(/\s+/g, ' ').trim();
  const yearRe = /\b(19[7-9]\d|20[0-2]\d)\b/g;
  let ym;
  while ((ym = yearRe.exec(clean)) !== null) {
    const after = clean.slice(ym.index + ym[0].length, ym.index + ym[0].length + 8).toLowerCase();
    if (/^\s*(cc|km|kms|miles?|mi|hp|kw|litres?|liters?|l\b|m\b)\b/.test(after)) continue;
    const year = Number(ym[0]);
    if (year <= 2027) {
      out.year = year;
      break;
    }
  }
  const lower = clean.toLowerCase();
  let best = null;
  for (const [brand, aliases] of BRAND_TABLE) {
    for (const alias of aliases) {
      const index = findAliasIndex(lower, alias);
      if (index < 0) continue;
      if (!best || index < best.index || (index === best.index && alias.length > best.alias.length)) {
        best = { brand, index, alias };
      }
    }
  }
  if (!best) return out;
  out.brand = best.brand;
  let rest = clean.slice(best.index + best.alias.length);
  rest = rest.replace(/^[\s\-–—:.,]+/, '');
  rest = rest.split(/\s+[|–—]\s+|[|,;()[\]{}!?\n]/)[0] || '';
  const tokens = rest.split(/\s+/).filter(Boolean);
  const modelTokens = [];
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^[-–—:]+|[-–—:]+$/g, '');
    if (token === '') continue;
    const lowered = token.toLowerCase().replace(/[.]+$/, '');
    if (MODEL_STOP_WORDS.has(lowered)) break;
    if (/^(19[7-9]\d|20[0-2]\d)$/.test(token)) continue;
    if (/^\d+(?:\.\d+)?(?:k|m)$/i.test(token)) break;
    if (!/[a-z0-9]/i.test(token)) break;
    modelTokens.push(token);
    if (modelTokens.length >= 3) break;
  }
  if (modelTokens.length > 0) {
    out.model = modelTokens.join(' ').replace(/^[-–—:]+|[-–—:]+$/g, '') || null;
  }
  return out;
}

const MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, b: 1e9 });

const PRICE_CURRENCY_TOKENS = [
  ['NGN', /₦|\bngn\b|\bnaira\b/i],
  ['GHS', /gh[₵c]|₵|\bghs\b|\bcedis?\b/i],
  ['USD', /\busd\b|\bus\s?\$|\$|\bdollars?\b/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
];

function detectPriceCurrency(text, defaultCurrency) {
  const lower = String(text).toLowerCase();
  for (const [currency, re] of PRICE_CURRENCY_TOKENS) {
    if (re.test(lower)) return currency;
  }
  return defaultCurrency ?? null;
}

/**
 * 解析价格文本为 { amount, currency }："₦2,800,000.00" / "NGN 1,800,000" /
 * "₦
 * 5,500,000"（带空格/换行）/ "Price on request"（无数字 → null）。
 */
export function parsePriceText(raw, options = {}) {
  const defaultCurrency = options.defaultCurrency ?? null;
  if (raw === null || raw === undefined) return { amount: null, currency: null };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { amount: null, currency: null };
    return { amount: Math.round(raw), currency: defaultCurrency };
  }
  if (typeof raw !== 'string') return { amount: null, currency: null };
  const text = raw.replace(/[\u00a0\u202f]/g, ' ').trim();
  if (text === '') return { amount: null, currency: null };
  if (!/\d/.test(text)) return { amount: null, currency: null };

  const currency = detectPriceCurrency(text, defaultCurrency);
  const cleaned = text
    .toLowerCase()
    .replace(/₦|ngn|naira|gh[₵c]|₵|ghs|cedis?|usd|\bus\s?\$|\$|dollars?|€|\beur\b|euros?/g, ' ')
    .replace(/\bthousand\b/g, 'k')
    .replace(/\bmillion\b|\bmillions?\b/g, 'm')
    .replace(/\bbillion\b|\bbillions?\b/g, 'b');

  const numMatch = cleaned.match(/\d[\d\s.,]*\s*(?:[kmb]\b)?/);
  if (!numMatch) return { amount: null, currency };
  let token = numMatch[0].trim();
  let multiplier = 1;
  const multMatch = token.match(/([kmb])\s*$/);
  if (multMatch) {
    multiplier = MULTIPLIERS[multMatch[1]];
    token = token.slice(0, multMatch.index).trim();
  }
  token = token.replace(/\s+/g, '').replace(/[.,]+$/, '');
  if (token === '' || !/\d/.test(token)) return { amount: null, currency };

  const hasComma = token.includes(',');
  const hasDot = token.includes('.');
  let normalized;
  if (hasComma && hasDot) {
    if (token.lastIndexOf(',') > token.lastIndexOf('.')) {
      normalized = token.replace(/\./g, '').replace(/,/g, '.');
    } else {
      normalized = token.replace(/,/g, '');
    }
  } else if (hasComma) {
    if (/^\d{1,3}(,\d{3})+$/.test(token)) normalized = token.replace(/,/g, '');
    else if (/^\d+,\d{1,2}$/.test(token)) normalized = token.replace(',', '.');
    else normalized = token.replace(/,/g, '');
  } else if (hasDot) {
    if (/^\d{1,3}(\.\d{3})+$/.test(token)) normalized = token.replace(/\./g, '');
    else normalized = token;
  } else {
    normalized = token;
  }

  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return { amount: null, currency };
  const amount = value * multiplier;
  if (!Number.isFinite(amount)) return { amount: null, currency };
  return { amount: Math.round(amount), currency };
}

const MONTHS = Object.freeze({
  jan: 0, january: 0, janvier: 0, janv: 0,
  feb: 1, february: 1, fevrier: 1, février: 1, fevr: 1, fev: 1,
  mar: 2, march: 2, mars: 2,
  apr: 3, april: 3, avril: 3, avr: 3,
  may: 4, mai: 4,
  jun: 5, june: 5, juin: 5,
  jul: 6, july: 6, juillet: 6, juil: 6,
  aug: 7, august: 7, aout: 7, août: 7,
  sep: 8, sept: 8, september: 8, septembre: 8,
  oct: 9, october: 9, octobre: 9,
  nov: 10, november: 10, novembre: 10,
  dec: 11, december: 11, decembre: 11, décembre: 11, déc: 11,
});

const UNIT_MS = Object.freeze({
  second: 1000, seconds: 1000, sec: 1000, secs: 1000,
  minute: 60000, minutes: 60000, min: 60000, mins: 60000,
  hour: 3600000, hours: 3600000, hr: 3600000, hrs: 3600000,
  day: 86400000, days: 86400000,
  week: 604800000, weeks: 604800000,
  month: 2592000000, months: 2592000000,
  year: 31536000000, years: 31536000000,
});

function unitMsOf(unit) {
  if (!unit) return null;
  return UNIT_MS[unit] ?? UNIT_MS[unit.replace(/s$/, '')] ?? null;
}

function isoOrNull(date) {
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * 把 Carlots 时间文本归一成 ISO：
 *   "just now" / "1 day, 6 hours ago" / "3 days, 3 hours ago" / "2 hours ago" /
 *   "yesterday" / "14 Dec 2026" / "2026-12-29" / "29/12/2026"
 */
export function parsePostedAt(value, options = {}) {
  const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return isoOrNull(new Date(value));
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const lower = text.toLowerCase();

  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const parsed = Date.parse(text.includes('T') ? text : `${text}T12:00:00Z`);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const dmy = lower.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const parsed = Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]), 12, 0, 0);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (/^(just now|now|today|moments? ago)$/i.test(text)) return new Date(nowMs).toISOString();
  if (/^(yesterday|yesterday,?\s*\d)/i.test(text)) return new Date(nowMs - 86400000).toISOString();

  if (/ago\s*$/i.test(lower)) {
    const rel = lower.match(/^(?:(\d+)\s*(year|month|week|day|hour|minute|second)s?)?[\s,]*(?:(\d+)\s*(year|month|week|day|hour|minute|second)s?)?\s*ago$/);
    if (rel && (rel[1] || rel[3])) {
      let delta = 0;
      if (rel[1]) delta += Number(rel[1]) * (unitMsOf(rel[2]) ?? 0);
      if (rel[3]) delta += Number(rel[3]) * (unitMsOf(rel[4]) ?? 0);
      if (delta > 0) return new Date(nowMs - delta).toISOString();
    }
    const single = lower.match(/^(\d+)\s*([a-z]+)\s*ago$/);
    if (single) {
      const unitMs = unitMsOf(single[2]);
      if (unitMs) return new Date(nowMs - Number(single[1]) * unitMs).toISOString();
    }
  }

  const dayFirst = lower.match(/\b(\d{1,2})\s+([a-zà-ÿ]{3,9})\.?\s+(\d{4})\b/);
  if (dayFirst && MONTHS[dayFirst[2]] !== undefined) {
    const day = Number(dayFirst[1]);
    const month = MONTHS[dayFirst[2]];
    const year = Number(dayFirst[3]);
    if (day >= 1 && day <= 31) return new Date(Date.UTC(year, month, day, 12, 0, 0)).toISOString();
  }
  const monthFirst = lower.match(/\b([a-zà-ÿ]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
  if (monthFirst && MONTHS[monthFirst[1]] !== undefined) {
    const month = MONTHS[monthFirst[1]];
    const day = Number(monthFirst[2]);
    const year = Number(monthFirst[3]);
    if (day >= 1 && day <= 31) return new Date(Date.UTC(year, month, day, 12, 0, 0)).toISOString();
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

// ---------------------------------------------------------------------------
// 列表页 / 详情页解析
// ---------------------------------------------------------------------------

const DETAIL_SLUG_RE = /_i(\d+)\/?$/i;

function normalizeDetailUrl(raw, origin) {
  if (typeof raw !== 'string' || raw.trim() === '') return { url: null, adId: null };
  let url;
  try {
    url = new URL(raw.trim(), origin);
  } catch {
    return { url: null, adId: null };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { url: null, adId: null };
  if (!isAllowedCarlotsHost(url.hostname)) return { url: null, adId: null };
  if (!/^\/cars\/[^/]+_i\d+\/?$/i.test(url.pathname)) return { url: null, adId: null };
  const m = DETAIL_SLUG_RE.exec(url.pathname);
  return { url: `https://${SITE.domain}${url.pathname}`, adId: m ? m[1] : null };
}

export function mapConditionText(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\b(brand[\s-]?new|new)\b/i.test(text) && !/\b(nigerian|foreign|tokunbo)\s+used\b/i.test(text)) return 'new';
  if (/\b(tokunbo|nigerian[\s-]?used|foreign[\s-]?used|used|registered|second[\s-]?hand)\b/i.test(text)) return 'used';
  return null;
}

export function detectCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\bbrand[\s-]?new\b/i.test(text)) return 'new';
  if (/\b(tokunbo|nigerian[\s-]?used|foreign[\s-]?used|used|second[\s-]?hand|pre[\s-]?owned)\b/i.test(text)) return 'used';
  return null;
}

export function inferRelationType(text) {
  if (typeof text === 'string' && text.trim() !== '') {
    if (/\b(procurement|wholesale|bulk|fleet\s+order|container\s+order)\b/i.test(text)) {
      return { relationType: 'procurement', confidence: 0.7 };
    }
    if (/\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|seeking)\b/i.test(text)) {
      return { relationType: 'buy', confidence: 0.7 };
    }
  }
  return { relationType: 'sell', confidence: 0.75 };
}

function locationFromTitle(title) {
  if (typeof title !== 'string') return null;
  const m = /\bfor sale in\s+(.+)$/i.exec(title.trim());
  return m ? cleanText(m[1]) : null;
}

function parseJsonLdBlocks(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const body = m[1].trim();
    if (!body) continue;
    try {
      out.push(JSON.parse(body));
    } catch {
      // 忽略非法 JSON-LD 块。
    }
  }
  return out;
}

function walkJsonLd(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkJsonLd(item, visit);
    return;
  }
  visit(node);
  if (Array.isArray(node['@graph'])) {
    for (const item of node['@graph']) walkJsonLd(item, visit);
  }
}

function typeIncludes(node, type) {
  const t = node?.['@type'];
  if (Array.isArray(t)) return t.includes(type);
  return t === type;
}

function extractJsonLdCards(html) {
  const cards = [];
  for (const block of parseJsonLdBlocks(html)) {
    walkJsonLd(block, (node) => {
      if (!typeIncludes(node, 'ItemList') || !Array.isArray(node.itemListElement)) return;
      for (const element of node.itemListElement) {
        const item = element?.item && typeof element.item === 'object' ? element.item : element;
        const rawUrl = item?.url ?? element?.url;
        const { url, adId } = normalizeDetailUrl(rawUrl, SITE.origin);
        if (!url) continue;
        const title = cleanText(item?.name ?? element?.name);
        const offers = item?.offers ?? element?.offers;
        const price = offers && typeof offers === 'object' ? offers.price : null;
        const priceCurrency = offers && typeof offers === 'object' ? offers.priceCurrency : null;
        cards.push({
          url,
          adId,
          title,
          brandCat: null,
          priceText: null,
          priceAmount: price !== null && price !== undefined && Number.isFinite(Number(price)) ? Number(price) : null,
          priceCurrency: cleanText(priceCurrency),
          conditionText: null,
          postedAtText: null,
          locationText: locationFromTitle(title),
          imageUrl: cleanText(Array.isArray(item?.image) ? item.image[0] : item?.image ?? element?.image),
          source: 'jsonld',
        });
      }
    });
  }
  return cards;
}

function parseDomCard(block, attrs, origin) {
  const hrefMatch = /<a[^>]+class="listing-link"[^>]+href="([^"]+)"|<a[^>]+href="([^"]+)"[^>]+class="listing-link"/i.exec(block);
  const href = hrefMatch ? decodeEntities(hrefMatch[1] ?? hrefMatch[2]) : null;
  const { url, adId: slugId } = normalizeDetailUrl(href, origin);
  if (!url) return null;

  const titleMatch = /<span class="title">([\s\S]*?)<\/span>/i.exec(block);
  const catMatch = /<span class="cat">([\s\S]*?)<\/span>/i.exec(block);
  const priceMatch = /<span class="price">([\s\S]*?)<\/span>/i.exec(block);
  const condMatch = /<span class="badge badge-condition">([\s\S]*?)<\/span>/i.exec(block);
  const postedMatch = /<span class="dat">([\s\S]*?)<\/span>/i.exec(block);
  const imgMatch = /<img[^>]+src="([^"]+)"/i.exec(block);
  const title = cleanText(titleMatch ? stripTags(titleMatch[1]) : null);

  return {
    url,
    adId: attrs?.id ?? slugId,
    title,
    brandCat: cleanText(catMatch ? stripTags(catMatch[1]) : null),
    priceText: cleanText(priceMatch ? stripTags(priceMatch[1]) : null),
    priceAmount: null,
    priceCurrency: null,
    conditionText: cleanText(condMatch ? stripTags(condMatch[1]) : null),
    postedAtText: cleanText(postedMatch ? stripTags(postedMatch[1]) : null),
    locationText: locationFromTitle(title),
    imageUrl: cleanText(imgMatch ? decodeEntities(imgMatch[1]) : null),
    source: 'listing',
  };
}

/**
 * 解析 Carlots 列表页 HTML：
 *   1) 首选 SSR 卡片 li.listing（含发布时间/成色徽章/品牌）；
 *   2) 卡片缺失或字段不全时用 JSON-LD ItemList 兜底（offers.price/priceCurrency）。
 * 返回 { cards, blocked, rateLimited, emptyHint, hasListingDom, jsonLdCount }。
 */
export function parseListingHtml(html) {
  const source = typeof html === 'string' ? html : '';
  const blocked = detectBlocked(source);
  const rateLimited = detectRateLimited(source);
  const textPreview = stripTags(source.slice(0, 60000));
  const emptyHint = EMPTY_RE.test(textPreview);
  const hasListingDom = /<li class="listing"/.test(source) || /class="listing-link"/.test(source);

  const domCards = [];
  const seen = new Set();
  const liRe = /<li class="listing"[^>]*data-id="(\d+)"[^>]*>([\s\S]*?)<\/li>|<li class="listing"[^>]*>([\s\S]*?)<\/li>/gi;
  let lm;
  while ((lm = liRe.exec(source)) !== null) {
    const dataId = lm[1] ?? null;
    const block = lm[2] ?? lm[3] ?? '';
    const card = parseDomCard(block, { id: dataId }, SITE.origin);
    if (!card || seen.has(card.url)) continue;
    seen.add(card.url);
    domCards.push(card);
  }

  const jsonLdCards = extractJsonLdCards(source);
  let cards = domCards;
  if (domCards.length === 0 && jsonLdCards.length > 0) {
    cards = jsonLdCards;
  } else if (domCards.length > 0 && jsonLdCards.length > 0) {
    const byUrl = new Map(jsonLdCards.map((card) => [card.url, card]));
    cards = domCards.map((card) => {
      const extra = byUrl.get(card.url);
      if (!extra) return card;
      return {
        ...card,
        priceAmount: card.priceAmount ?? extra.priceAmount,
        priceCurrency: card.priceCurrency ?? extra.priceCurrency,
        imageUrl: card.imageUrl ?? extra.imageUrl,
      };
    });
  }

  return { cards, blocked, rateLimited, emptyHint, hasListingDom, jsonLdCount: jsonLdCards.length };
}

/**
 * 解析 Carlots 详情页 HTML（/cars/{slug}_i{id}）：
 *   优先 JSON-LD Vehicle，字段不全时用 DOM（div.field[data-spec] / .ds-text）兜底。
 * 返回 { card, blocked, rateLimited, hasDetailDom }。
 */
export function parseDetailHtml(html, options = {}) {
  const source = typeof html === 'string' ? html : '';
  const origin = options.origin ?? SITE.origin;
  const blocked = detectBlocked(source);
  const rateLimited = detectRateLimited(source);
  const { url, adId } = normalizeDetailUrl(options.url ?? '', origin);

  let vehicle = null;
  for (const block of parseJsonLdBlocks(source)) {
    walkJsonLd(block, (node) => {
      if (!vehicle && typeIncludes(node, 'Vehicle')) vehicle = node;
    });
  }

  const domSpecs = {};
  const specRe = /<div class="field" data-spec="([^"]+)">[\s\S]*?<span class="name">[\s\S]*?<\/span>\s*<span class="value">([\s\S]*?)<\/span>/gi;
  let sm;
  while ((sm = specRe.exec(source)) !== null) {
    domSpecs[sm[1].toLowerCase()] = cleanText(stripTags(sm[2]));
  }
  const descMatch = /<div class="row ds-text">([\s\S]*?)<\/div>/i.exec(source);
  const domDescription = cleanText(descMatch ? stripTags(descMatch[1]) : null);

  const hasDetailDom = Boolean(vehicle) || source.includes('data-spec=') || /class="props ibox/.test(source);
  if (!hasDetailDom) {
    return { card: null, blocked, rateLimited, hasDetailDom: false };
  }

  const offers = vehicle?.offers && typeof vehicle.offers === 'object' ? vehicle.offers : {};
  const price = offers.price ?? null;
  const mileageValue = vehicle?.mileageFromOdometer?.value ?? vehicle?.mileageFromOdometer ?? null;
  const brandName = typeof vehicle?.brand === 'object' ? vehicle.brand?.name : vehicle?.brand;
  const title = cleanText(
    [brandName ?? domSpecs.make, vehicle?.model ?? domSpecs.model, vehicle?.vehicleModelDate ?? domSpecs.year]
      .filter(Boolean)
      .join(' ') || vehicle?.name,
  );
  const conditionUrl = cleanText(vehicle?.itemCondition ?? offers.itemCondition);
  const conditionText = conditionUrl
    ? (/new/i.test(conditionUrl) ? 'new' : /used/i.test(conditionUrl) ? 'used' : domSpecs['car-history'] ?? null)
    : domSpecs['car-history'] ?? null;

  const card = {
    url,
    adId: adId ?? null,
    title,
    brand: cleanText(brandName) ?? cleanText(domSpecs.make),
    model: cleanText(typeof vehicle?.model === 'string' ? vehicle.model : domSpecs.model),
    year: Number.isFinite(Number(vehicle?.vehicleModelDate ?? domSpecs.year)) ? Number(vehicle?.vehicleModelDate ?? domSpecs.year) : null,
    description: cleanText(typeof vehicle?.description === 'string' ? vehicle.description : null) ?? domDescription,
    priceText: null,
    priceAmount: price !== null && price !== undefined && Number.isFinite(Number(price)) ? Number(price) : null,
    priceCurrency: cleanText(offers.priceCurrency),
    conditionText,
    postedAtText: cleanText(offers.validFrom),
    locationText: null,
    imageUrl: cleanText(Array.isArray(vehicle?.image) ? vehicle.image[0] : vehicle?.image),
    mileage: cleanText(mileageValue !== null && mileageValue !== undefined ? String(mileageValue) : domSpecs.mileage),
    transmission: cleanText(vehicle?.vehicleTransmission ?? domSpecs.transmission),
    fuel: cleanText(vehicle?.fuelType ?? domSpecs['fuel-type']),
    bodyType: cleanText(vehicle?.bodyType ?? domSpecs['body-type']),
    color: cleanText(vehicle?.color ?? domSpecs.color),
    name: cleanText(vehicle?.name),
    source: 'detail',
  };
  if (!card.title) card.title = card.name ?? null;
  return { card, blocked, rateLimited, hasDetailDom: true };
}

// ---------------------------------------------------------------------------
// 统一 item / 结果
// ---------------------------------------------------------------------------

export function toCarlotsItem(card, config = SITE) {
  const raw = card && typeof card === 'object' ? card : {};
  const origin = config?.origin ?? SITE.origin;
  const url = normalizeDetailUrl(raw.url ?? '', origin).url;
  const title = cleanText(raw.title);
  const description = cleanText(raw.description);
  const explicitBrand = cleanText(raw.brand) ?? cleanText(raw.brandCat);
  const parsedTitle = parseVehicleFields(title ?? '');

  let price;
  if (raw.priceAmount !== null && raw.priceAmount !== undefined && Number.isFinite(Number(raw.priceAmount))) {
    price = { amount: Math.round(Number(raw.priceAmount)), currency: cleanText(raw.priceCurrency) ?? config?.currency ?? 'NGN' };
  } else if (raw.priceText) {
    price = parsePriceText(raw.priceText, { defaultCurrency: config?.currency ?? 'NGN' });
  } else {
    price = { amount: null, currency: null };
  }

  const condition = mapConditionText(raw.conditionText)
    ?? detectCondition([title, raw.conditionText, description].filter(Boolean).join(' '));
  const relation = inferRelationType([title, description].filter(Boolean).join(' '));
  const year = Number.isFinite(Number(raw.year)) && Number(raw.year) >= 1970 && Number(raw.year) <= 2027
    ? Math.trunc(Number(raw.year))
    : parsedTitle.year;

  return {
    site: SIGNAL_SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(raw.postedAtText),
    authorName: null,
    authorUrl: null,
    countryCode: config?.countryCode ?? SITE.countryCode,
    language: config?.lang ?? SITE.lang,
    text: description ?? title,
    title: title ?? cleanText(raw.name),
    brand: explicitBrand ?? parsedTitle.brand,
    model: cleanText(raw.model) ?? parsedTitle.model,
    year: year ?? null,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url,
    raw: {
      site: SITE.key,
      domain: SITE.domain,
      adId: raw.adId ?? null,
      priceText: cleanText(raw.priceText),
      conditionText: cleanText(raw.conditionText),
      postedAtText: cleanText(raw.postedAtText),
      locationText: cleanText(raw.locationText) ?? locationFromTitle(title),
      imageUrl: cleanText(raw.imageUrl),
      mileage: cleanText(raw.mileage),
      transmission: cleanText(raw.transmission),
      fuel: cleanText(raw.fuel),
      bodyType: cleanText(raw.bodyType),
      color: cleanText(raw.color),
      model: cleanText(raw.model),
      detailFetched: raw.source === 'detail',
      source: raw.source ?? null,
    },
  };
}

/** 输出形状：{ site:'carlots', url, urls, items, count }。 */
export function buildCarlotsResult(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const urls = Array.isArray(input.urls) ? input.urls : [];
  return {
    site: SIGNAL_SITE_ROOT,
    url: input.url ?? urls[0] ?? SITE.defaultUrl,
    urls,
    items,
    count: items.length,
  };
}
