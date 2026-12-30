// carxus.listing_collect 的纯函数：
//   - 站点配置（www.carxus.com，NG/GH 二手车/进口车门户；ASP.NET SSR）
//   - parseCarxusUrl / normalizeParams / buildPageUrl
//   - parsePriceFields / parsePriceText / parsePostedAt / parseVehicleFields / inferRelationType
//   - parseListingHtml：div.c_SearchCar 卡片（标题/详情链接/地区/里程/三币种价格/卖家主页）
//   - parseDetailHtml：/en/Inventory/Vehicle/{Year-Make-Model-id} 详情页
//   - toCarxusItem / buildCarxusResult：统一市场信号 items[]（site="carxus"）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'carxus.listing_collect';
export const SIGNAL_SITE_ROOT = 'carxus';

export const MAX_URLS = 20;
export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 200;
export const MAX_ITEMS_DEFAULT = 20;
export const MAX_PAGES_MIN = 1;
export const MAX_PAGES_MAX = 50;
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
  key: 'carxus',
  domain: 'www.carxus.com',
  origin: 'https://www.carxus.com',
  hostnames: Object.freeze(['www.carxus.com', 'carxus.com']),
  countryCode: 'NG',
  lang: 'en',
  currency: 'NGN',
  searchPath: '/en/Inventory/Search',
  defaultUrl: 'https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20',
});

export const ALLOWED_HOSTS = SITE.hostnames;

export const COUNTRY_FILTERS = Object.freeze({
  all: Object.freeze({ key: 'all', param: null, countryCode: null, currency: null }),
  ng: Object.freeze({ key: 'ng', param: '151', countryCode: 'NG', currency: 'NGN', name: 'Nigeria' }),
  gh: Object.freeze({ key: 'gh', param: '78', countryCode: 'GH', currency: 'GHS', name: 'Ghana' }),
});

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

export function isAllowedCarxusHost(hostname) {
  if (typeof hostname !== 'string') return false;
  return SITE.hostnames.includes(hostname.toLowerCase());
}

/**
 * 校验 carxus 网址：仅 www.carxus.com / carxus.com，http(s)，无凭据/端口，
 * 统一为 https://www.carxus.com/...。kind='detail' 表示详情页。
 */
export function parseCarxusUrl(raw) {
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
  if (!isAllowedCarxusHost(url.hostname)) {
    throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`);
  }
  const pathname = url.pathname === '' ? '/' : url.pathname;
  const canonical = `https://${SITE.domain}${pathname}${url.search}`;
  const kind = /^\/en\/Inventory\/Vehicle\/[^/]+\/?$/i.test(pathname) ? 'detail' : 'listing';
  return { url: canonical, kind };
}

function defaultUrlsFor(country) {
  const filter = COUNTRY_FILTERS[country];
  if (!filter.param) {
    return [{ url: SITE.defaultUrl, kind: 'listing' }];
  }
  const url = new URL(SITE.defaultUrl);
  url.searchParams.set('country', filter.param);
  return [{ url: url.href, kind: 'listing' }];
}

/**
 * 参数归一：
 *   urls       可选：覆盖默认搜索页的 URL 列表（最多 20 个），可含列表页或详情页
 *   country    可选：all | ng | gh，默认 all；仅在未提供 urls 时用于默认搜索页（country=151/78）
 *   maxItems   最多采集条数，默认 20，1..200
 *   maxPages   最多翻页数，默认 1，1..50（page=N&pageSize=20）
 *   headless   保留兼容参数，默认 true（纯 HTTP SSR 抓取，不启动浏览器）
 *   timeoutMs  执行预算，默认 120000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  let country = 'all';
  if (input.country !== undefined && input.country !== null && input.country !== '') {
    if (typeof input.country !== 'string') throw new ParamError('invalid_params', 'country must be a string');
    country = input.country.trim().toLowerCase();
    if (!COUNTRY_FILTERS[country]) {
      throw new ParamError('invalid_params', `unknown country: ${input.country}（可选：${Object.keys(COUNTRY_FILTERS).join(', ')}）`);
    }
  }

  let urls = defaultUrlsFor(country);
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
        const parsed = parseCarxusUrl(rawUrl);
        if (seen.has(parsed.url)) continue;
        seen.add(parsed.url);
        out.push(parsed);
      }
      urls = out;
    }
  }
  return {
    country,
    urls,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
  };
}

/** 搜索页翻页 URL：设置 page=N，缺省补齐 pageSize=20。 */
export function buildPageUrl(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  url.searchParams.set('page', String(pageNumber));
  if (!url.searchParams.get('pageSize')) url.searchParams.set('pageSize', '20');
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
  const text = String(value).replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

const titleTag = (html) => {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? stripTags(m[1]) : '';
};

const BLOCKED_RE = /just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard|captcha|access denied/i;
const RATE_LIMIT_RE = /too many requests|rate limit|slow down/i;
const EMPTY_RE = /no (?:vehicles?|cars?|records?|results?|listings?) (?:found|match)|0 (?:vehicles?|records?|results?|cars?)|no matching|did not match any/i;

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
  ['GMC', ['gmc']],
  ['Scion', ['scion']],
  ['Genesis', ['genesis']],
  ['Ram', ['ram']],
  ['Lincoln', ['lincoln']],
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
  '4wd', '4x4', 'truck', 'pickup', 'crew', 'cab', 'ext', 'std', 'base', 'lx', 'ex', 'se',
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

/** 解析文本价格："2,250 USD" / "NGN 448,987" / "₦5,500,000"；非数字 → null。 */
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
    .replace(/\bmillion\b|\bmillions?\b/g, 'm');

  const numMatch = cleaned.match(/\d[\d\s.,]*\s*(?:[km]\b)?/);
  if (!numMatch) return { amount: null, currency };
  let token = numMatch[0].trim();
  let multiplier = 1;
  const multMatch = token.match(/([km])\s*$/);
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

function parseCardAmount(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const value = Number(raw.replace(/[\s,]/g, ''));
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

/** 卡片三币种价格：c_Currency_US_DOLLARS / c_Currency_NAIRA / c_Currency_GHS。 */
export function parsePriceFields(cardHtml) {
  const source = typeof cardHtml === 'string' ? cardHtml : '';
  const pick = (cls) => {
    const m = new RegExp(`class="c_Currency_${cls}[^"]*"[^>]*>\\s*([\\d,\\.]+)`, 'i').exec(source);
    return m ? parseCardAmount(m[1]) : null;
  };
  return { USD: pick('US_DOLLARS'), NGN: pick('NAIRA'), GHS: pick('GHS') };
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

/** 把 CarXus 时间文本（c_DatePosted，常见 "12/29/2026" 或 "1 day ago"）归一成 ISO。 */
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
  const mdy = lower.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (mdy) {
    const parsed = Date.UTC(Number(mdy[3]), Number(mdy[1]) - 1, Number(mdy[2]), 12, 0, 0);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (/^(just now|now|today)$/i.test(text)) return new Date(nowMs).toISOString();
  if (/^yesterday\b/i.test(text)) return new Date(nowMs - 86400000).toISOString();
  if (/ago\s*$/i.test(lower)) {
    const rel = lower.match(/^(?:(\d+)\s*(year|month|week|day|hour|minute|second)s?)?[\s,]*\s*ago$/);
    if (rel && rel[1]) {
      const unitMs = unitMsOf(rel[2]);
      if (unitMs) return new Date(nowMs - Number(rel[1]) * unitMs).toISOString();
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

export function countryForLocation(location) {
  if (typeof location !== 'string' || location.trim() === '') return null;
  const l = location.toLowerCase();
  if (/\bnigeria\b/.test(l)) return 'NG';
  if (/\bghana\b/.test(l)) return 'GH';
  if (/\bunited states\b|\busa\b|\bu\.s\.a?\.?\b/.test(l)) return 'US';
  if (/\bunited kingdom\b|\buk\b/.test(l)) return 'GB';
  if (/\bcanada\b/.test(l)) return 'CA';
  return null;
}

function currencyForCountry(countryCode) {
  if (countryCode === 'NG') return 'NGN';
  if (countryCode === 'GH') return 'GHS';
  if (countryCode === 'US') return 'USD';
  return null;
}

function normalizeVehicleUrl(raw, origin) {
  if (typeof raw !== 'string' || raw.trim() === '') return { url: null, vehicleId: null, slug: null };
  let url;
  try {
    url = new URL(raw.trim().split('#')[0], origin);
  } catch {
    return { url: null, vehicleId: null, slug: null };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { url: null, vehicleId: null, slug: null };
  if (!isAllowedCarxusHost(url.hostname)) return { url: null, vehicleId: null, slug: null };
  const m = /^\/en\/Inventory\/Vehicle\/([^/]+?)-(\d+)\/?$/i.exec(url.pathname);
  if (!m) return { url: null, vehicleId: null, slug: null };
  const slug = m[1];
  return { url: `https://${SITE.domain}/en/Inventory/Vehicle/${slug}-${m[2]}`, vehicleId: m[2], slug };
}

function titleFromSlug(slug) {
  if (typeof slug !== 'string' || slug === '') return null;
  const text = slug.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

function parseCarxusCard(block, origin) {
  const onclickMatch = /fn_GoToVehiclePage\(\s*event\s*,\s*'([^']+)'\s*\)/i.exec(block);
  const hrefMatch = /href="(\/en\/Inventory\/Vehicle\/[^"#]+)"/i.exec(block);
  const rawPath = onclickMatch?.[1] ?? hrefMatch?.[1] ?? null;
  const { url, vehicleId, slug } = normalizeVehicleUrl(rawPath, origin);
  if (!url) return null;

  const titleMatch = /fn_GoToVehiclePage\([^)]*\)\s*>\s*([\s\S]*?)<\/div>/i.exec(block);
  const title = cleanText(titleMatch ? stripTags(titleMatch[1]) : null) ?? titleFromSlug(slug);

  const locMatch = /img_location\.png[^>]*\/?>\s*<span[^>]*>([\s\S]*?)<\/span>/i.exec(block);
  const location = cleanText(locMatch ? stripTags(locMatch[1]) : null);

  const mileageMatch = /<div style="width:\s*107px[^>]*>\s*([\s\S]*?)\s*<\/div>/i.exec(block);
  const mileage = cleanText(mileageMatch ? stripTags(mileageMatch[1]) : null);

  const dateMatch = /class="c_DatePosted">\s*([\s\S]*?)<\/div>/i.exec(block);
  const postedAtText = cleanText(dateMatch ? stripTags(dateMatch[1]) : null);

  const dealerMatch = /href=['"]\/en\/Profile\/DealerPage\/([^'"]+)['"]/i.exec(block);
  const dealerSlug = cleanText(dealerMatch ? decodeEntities(dealerMatch[1]) : null);

  const prices = parsePriceFields(block);
  const yearMatch = /\b((?:19|20)\d{2})\b/.exec(title ?? slug?.replace(/-/g, ' ') ?? '');

  return {
    url,
    vehicleId,
    slug,
    title,
    year: yearMatch ? Number(yearMatch[1]) : null,
    location,
    mileage,
    postedAtText,
    dealerSlug,
    priceUsd: prices.USD,
    priceNgn: prices.NGN,
    priceGhs: prices.GHS,
    source: 'listing',
  };
}

/**
 * 解析 CarXus 搜索页 HTML（div.c_SearchCar 卡片，20 条/页）。
 * 返回 { cards, blocked, rateLimited, emptyHint, hasListingDom, totalCount }。
 */
export function parseListingHtml(html) {
  const source = typeof html === 'string' ? html : '';
  const blocked = detectBlocked(source);
  const rateLimited = detectRateLimited(source);

  let totalCount = null;
  const totalInput = /ID_Pager_HID_TotalRecords"\s+value="(\d+)"/i.exec(source);
  const totalText = /Total records:\s*([\d,]+)/i.exec(source);
  const rawTotal = totalInput ? totalInput[1] : totalText ? totalText[1] : null;
  if (rawTotal !== null) {
    const n = Number(String(rawTotal).replace(/[^\d]/g, ''));
    if (Number.isFinite(n) && n >= 0) totalCount = n;
  }

  const hasListingDom = /class="c_SearchCar\b/.test(source) || /id_FoundVehiclesList/.test(source);
  const textPreview = stripTags(source.slice(0, 80000));
  const emptyHint = EMPTY_RE.test(textPreview) || totalCount === 0;

  const cards = [];
  const seen = new Set();
  const parts = source.split(/<div class="c_SearchCar\b/);
  for (let i = 1; i < parts.length; i += 1) {
    const card = parseCarxusCard(parts[i], SITE.origin);
    if (!card || seen.has(card.url)) continue;
    seen.add(card.url);
    cards.push(card);
  }
  return { cards, blocked, rateLimited, emptyHint, hasListingDom, totalCount };
}

/**
 * 解析 CarXus 详情页 HTML（/en/Inventory/Vehicle/{Year-Make-Model-id}）。
 * 返回 { card, blocked, rateLimited, hasDetailDom }。
 */
export function parseDetailHtml(html, options = {}) {
  const source = typeof html === 'string' ? html : '';
  const origin = options.origin ?? SITE.origin;
  const blocked = detectBlocked(source);
  const rateLimited = detectRateLimited(source);
  const { url, vehicleId, slug } = normalizeVehicleUrl(options.url ?? '', origin);
  const hasDetailDom = /veh-details-title|veh-main-header|class="veh-details-container/.test(source);

  const fields = {};
  // 只匹配「标题 + 直连 value」的普通字段；vin/电话等包在 c_dcd 里的加密字段不解析。
  const pairRe = /<span class="veh-details-title">([^<]*)<\/span>\s*<span class="veh-details-value">([^<]*)<\/span>/gi;
  let pm;
  while ((pm = pairRe.exec(source)) !== null) {
    const label = stripTags(pm[1]).toLowerCase().replace(/[:#]+$/g, '').trim();
    const value = cleanText(stripTags(pm[2]));
    if (label && value) fields[label] = value;
  }

  const headerMatch = /<div class="veh-main-header"[^>]*>([\s\S]*?)<\/div>/i.exec(source);
  const headerSpans = [];
  if (headerMatch) {
    const spanRe = /<span[^>]*>([\s\S]*?)<\/span>/gi;
    let sm;
    while ((sm = spanRe.exec(headerMatch[1])) !== null) {
      const text = cleanText(stripTags(sm[1]));
      if (text) headerSpans.push(text);
    }
  }
  const headerTitle = headerSpans[0] ? headerSpans[0].replace(/[\s\-–—]+$/, '') : null;
  const headerPrice = headerSpans[1] ?? null;

  if (!hasDetailDom) return { card: null, blocked, rateLimited, hasDetailDom: false };

  const title = cleanText(headerTitle) ?? titleFromSlug(slug);
  const price = headerPrice ? parsePriceText(headerPrice, { defaultCurrency: 'USD' }) : { amount: null, currency: null };
  const location = cleanText(fields.location);
  const yearMatch = /\b((?:19|20)\d{2})\b/.exec(title ?? '');

  const card = {
    url,
    vehicleId: vehicleId ?? null,
    slug: slug ?? null,
    title,
    year: yearMatch ? Number(yearMatch[1]) : null,
    location,
    mileage: cleanText(fields.mileage),
    bodyType: cleanText(fields['body style'] ?? fields['body type']),
    transmission: cleanText(fields.transmission),
    fuel: cleanText(fields.fuel),
    engine: cleanText(fields.engine),
    color: cleanText(fields['exterior color'] ?? fields['ext. color'] ?? fields['other ext. color'] ?? fields.color),
    priceText: cleanText(headerPrice),
    priceUsd: price.currency === 'USD' ? price.amount : null,
    priceNgn: price.currency === 'NGN' ? price.amount : null,
    priceGhs: price.currency === 'GHS' ? price.amount : null,
    postedAtText: null,
    dealerSlug: null,
    source: 'detail',
  };
  return { card, blocked, rateLimited, hasDetailDom: true };
}

// ---------------------------------------------------------------------------
// 统一 item / 结果
// ---------------------------------------------------------------------------

export function detectCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\bbrand[\s-]?new\b/i.test(text)) return 'new';
  if (/\b(used|pre[\s-]?owned|second[\s-]?hand|tokunbo)\b/i.test(text)) return 'used';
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

function pickPrice(card, countryCode) {
  const byCurrency = {
    USD: Number.isFinite(Number(card.priceUsd)) && card.priceUsd !== null ? Math.round(Number(card.priceUsd)) : null,
    NGN: Number.isFinite(Number(card.priceNgn)) && card.priceNgn !== null ? Math.round(Number(card.priceNgn)) : null,
    GHS: Number.isFinite(Number(card.priceGhs)) && card.priceGhs !== null ? Math.round(Number(card.priceGhs)) : null,
  };
  const preferred = currencyForCountry(countryCode);
  if (preferred && byCurrency[preferred] !== null) return { amount: byCurrency[preferred], currency: preferred };
  for (const currency of ['USD', 'NGN', 'GHS']) {
    if (byCurrency[currency] !== null) return { amount: byCurrency[currency], currency };
  }
  if (card.priceText) return parsePriceText(card.priceText, { defaultCurrency: preferred ?? undefined });
  return { amount: null, currency: null };
}

export function toCarxusItem(card, config = SITE) {
  const raw = card && typeof card === 'object' ? card : {};
  const origin = config?.origin ?? SITE.origin;
  const normalized = normalizeVehicleUrl(raw.url ?? '', origin);
  const url = normalized.url;
  const title = cleanText(raw.title);
  const parsed = parseVehicleFields(title ?? '');
  const location = cleanText(raw.location);
  const countryCode = countryForLocation(location);
  const price = pickPrice(raw, countryCode);
  const relation = inferRelationType(title ?? '');

  return {
    site: SIGNAL_SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(raw.postedAtText),
    authorName: null,
    authorUrl: null,
    countryCode,
    language: config?.lang ?? SITE.lang,
    text: title,
    title,
    brand: parsed.brand,
    model: parsed.model,
    year: Number.isFinite(Number(raw.year)) && Number(raw.year) >= 1970 && Number(raw.year) <= 2027 ? Math.trunc(Number(raw.year)) : parsed.year,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition: detectCondition(title ?? ''),
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url,
    raw: {
      site: SITE.key,
      domain: SITE.domain,
      vehicleId: raw.vehicleId ?? normalized.vehicleId,
      slug: raw.slug ?? normalized.slug,
      location,
      mileage: cleanText(raw.mileage),
      bodyType: cleanText(raw.bodyType),
      transmission: cleanText(raw.transmission),
      fuel: cleanText(raw.fuel),
      engine: cleanText(raw.engine),
      color: cleanText(raw.color),
      priceText: cleanText(raw.priceText),
      priceUsd: raw.priceUsd ?? null,
      priceNgn: raw.priceNgn ?? null,
      priceGhs: raw.priceGhs ?? null,
      postedAtText: cleanText(raw.postedAtText),
      dealerSlug: cleanText(raw.dealerSlug),
      detailFetched: raw.source === 'detail',
    },
  };
}

/** 输出形状：{ site:'carxus', url, urls, items, count, totalCount }。 */
export function buildCarxusResult(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const urls = Array.isArray(input.urls) ? input.urls : [];
  return {
    site: SIGNAL_SITE_ROOT,
    url: input.url ?? urls[0] ?? SITE.defaultUrl,
    urls,
    items,
    count: items.length,
    totalCount: Number.isFinite(Number(input.totalCount)) ? Math.trunc(Number(input.totalCount)) : null,
  };
}
