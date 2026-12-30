// cheki.listing_collect 的纯函数：
//   - 站点配置（cheki.com.gh / GH / en / GHS）
//   - parseChekiUrl / buildChekiPageUrl / normalizeParams
//   - parseChekiListHtml：以列表页 JSON-LD ItemList（20 条/页）为主，
//     列表卡片 <li data-listing-id> 仅作价格/车况/城市/车商等补充字段，不访问详情页
//   - parsePriceText / parseVehicleFields / parsePostedAt / inferRelationType
//   - toChekiItem / buildChekiResult（统一市场信号 items[]）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'cheki.listing_collect';
export const SITE_ROOT = 'cheki';
export const SITE_ORIGIN = 'https://cheki.com.gh';
export const DEFAULT_URL = 'https://cheki.com.gh/cars';
export const ALLOWED_HOSTS = Object.freeze(['cheki.com.gh', 'www.cheki.com.gh']);
export const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);
export const COUNTRY_CODE = 'GH';
export const LANGUAGE = 'en';
export const CURRENCY = 'GHS';

export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 200;
export const MAX_ITEMS_DEFAULT = 20;

export const MAX_PAGES_MIN = 1;
export const MAX_PAGES_MAX = 20;
export const MAX_PAGES_DEFAULT = 1;

export const MAX_URLS = 20;

export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 120000;

/** 参数错误：code 与服务端约定的错误码一致。 */
export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

export function isAllowedChekiHost(hostname) {
  return typeof hostname === 'string' && ALLOWED_HOST_SET.has(hostname.toLowerCase());
}

/**
 * 校验 Cheki Ghana 网址：只允许 cheki.com.gh / www.cheki.com.gh 的列表页 /cars
 * 及其子路径（如 /cars/toyota）与 ?page=N 分页。详情页 /vehicle/{slug} 目前 301
 * 异常，不支持（直接拒绝）。
 */
export function parseChekiUrl(raw) {
  if (!nonEmptyString(raw)) {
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
  if (!isAllowedChekiHost(url.hostname)) {
    throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`);
  }
  const pathname = url.pathname;
  if (/^\/vehicle(?:\/|$)/i.test(pathname)) {
    throw new ParamError('url_not_allowed', 'detail pages (/vehicle/...) are not supported (301); use list pages under /cars');
  }
  if (!/^\/cars(?:\/|$)/i.test(pathname)) {
    throw new ParamError('url_not_allowed', `path not allowed: ${url.pathname}（仅 /cars 列表页）`);
  }
  const pageRaw = url.searchParams.get('page');
  const pageNumber = pageRaw && /^\d+$/.test(pageRaw) && Number(pageRaw) >= 1 ? Number(pageRaw) : 1;
  return {
    url: url.href,
    hostname: url.hostname.toLowerCase(),
    pathname,
    pageNumber,
  };
}

/** 列表页第 pageNumber 页地址：在 URL 上设置 ?page=N（保留其它查询参数）。 */
export function buildChekiPageUrl(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  if (pageNumber > 1 || url.searchParams.has('page')) {
    url.searchParams.set('page', String(pageNumber));
  }
  return url.href;
}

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

/**
 * 参数归一：
 *   url      可选，单个 /cars 列表页
 *   urls     可选，最多 20 个，与 url 去重合并（url 排第一）
 *   maxItems 默认 20，1..200
 *   maxPages 默认 1，1..20（列表页 ?page=N，每页 20 条 JSON-LD ItemList）
 *   headless 默认 true（兼容统一调度参数；本 skill 直连 fetch，不启动浏览器）
 *   timeoutMs 默认 120000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }

  const urls = [];
  if (input.url !== undefined && input.url !== null && input.url !== '') {
    if (typeof input.url !== 'string') throw new ParamError('invalid_params', 'url must be a string');
    const parsed = parseChekiUrl(input.url);
    if (!urls.includes(parsed.url)) urls.push(parsed.url);
  }
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) throw new ParamError('invalid_params', 'urls must be an array of URLs');
    if (input.urls.length > MAX_URLS) throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    for (const rawUrl of input.urls) {
      if (typeof rawUrl !== 'string') throw new ParamError('invalid_params', 'urls entries must be strings');
      const parsed = parseChekiUrl(rawUrl);
      if (!urls.includes(parsed.url)) urls.push(parsed.url);
    }
  }
  if (urls.length === 0) urls.push(DEFAULT_URL);

  return {
    urls,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
  };
}

// ---------------------------------------------------------------------------
// HTML 文本处理
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  laquo: '«', raquo: '»', hellip: '…', ndash: '–', mdash: '—',
  eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç', ecirc: 'ê',
  ocirc: 'ô', ugrave: 'ù', ucirc: 'û', icirc: 'î', iuml: 'ï',
  aacute: 'á', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', ordm: 'º', ordf: 'ª',
});

export function decodeHtmlEntities(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const hex = code[1] === 'x' || code[1] === 'X';
      const n = parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(n) && n > 0 && n <= 0x10ffff) {
        try {
          return String.fromCodePoint(n);
        } catch {
          return match;
        }
      }
      return match;
    }
    const value = NAMED_ENTITIES[code.toLowerCase()];
    return value === undefined ? match : value;
  });
}

/** 去掉 HTML 标签、注释与多余空白，返回纯文本。 */
export function stripTags(html) {
  if (typeof html !== 'string') return '';
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(?:br|hr)\b[^>]*>/gi, ' ')
      .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function firstMatch(text, re) {
  const m = re.exec(text);
  return m ? m[1] : null;
}

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

function decodeAttr(value) {
  if (typeof value !== 'string') return null;
  return cleanText(decodeHtmlEntities(value));
}

// ---------------------------------------------------------------------------
// 价格 / 车型 / 时间解析
// ---------------------------------------------------------------------------

const CURRENCY_PATTERNS = [
  ['GHS', /gh[₵¢c]|₵|¢|\bghs\b/i],
  ['ETB', /\betb\b|\bbirr\b/i],
  ['MAD', /\b(?:mad|dh|dhs|dirhams?)\b/i],
  ['USD', /\busd\b|\bdollars?\b|\bus\s*\$|(?<![a-z])\$/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
  ['GBP', /£|\bgbp\b|\bpounds?\b/i],
];

const MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, b: 1e9 });

function detectCurrency(text, defaultCurrency) {
  for (const [currency, re] of CURRENCY_PATTERNS) {
    if (re.test(text)) return currency;
  }
  return defaultCurrency ?? null;
}

/**
 * 解析价格文本为 { amount, currency }：
 *   "¢309,400" / "GH₵309,400" / "GH¢ 309,400" -> { amount: 309400, currency: 'GHS' }
 *   "GHS 44,000" -> { amount: 44000, currency: 'GHS' }
 *   "Call for price" / "Negotiable" -> { amount: null, currency: null }
 */
export function parsePriceText(raw, options = {}) {
  const defaultCurrency = options.defaultCurrency ?? null;
  if (raw === null || raw === undefined) return { amount: null, currency: null };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { amount: null, currency: null };
    return { amount: Math.round(raw), currency: defaultCurrency };
  }
  if (typeof raw !== 'string') return { amount: null, currency: null };
  const text = raw.trim();
  if (text === '' || !/\d/.test(text)) return { amount: null, currency: null };

  const currency = detectCurrency(text, defaultCurrency);
  const cleaned = text
    .toLowerCase()
    .replace(/gh[₵¢c]|₵|¢|\bghs\b|\betb\b|\bbirr\b|\b(?:mad|dhs?|dirhams?)\b|\busd\b|\$|\bdollars?\b|€|\beur\b|\beuros?\b|£|\bgbp\b|\bpounds?\b/g, ' ')
    .replace(/\bthousand\b/g, 'k')
    .replace(/\bmillions?\b/g, 'm')
    .replace(/\bbillions?\b/g, 'b');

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
  ['Seat', ['seat']],
  ['Skoda', ['skoda', 'škoda']],
  ['Fiat', ['fiat']],
  ['Alfa Romeo', ['alfa romeo']],
  ['Porsche', ['porsche']],
  ['Mini', ['mini']],
  ['Daewoo', ['daewoo']],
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
];

const MODEL_STOP_WORDS = new Set([
  'for', 'sale', 'selling', 'sell', 'buy', 'buying', 'wanted', 'want', 'need', 'needed',
  'urgent', 'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap',
  'clean', 'neat', 'registered', 'tokunbo', 'foreign', 'accident', 'free', 'direct',
  'owner', 'firstbody', 'first', 'body', 'with', 'and', 'in', 'at', 'on', 'to', 'from', 'of',
  'the', 'a', 'an', 'only', 'full', 'low', 'mileage', 'automatic', 'manual', 'petrol', 'diesel',
  'essence', 'gasoline', 'hybride', 'hybrid', 'electric', 'electrique', 'électrique', 'gpl',
  'leather', 'papers', 'custom', 'duty', 'cleared', 'car', 'cars', 'vehicle', 'vehicles',
  'suv', 'sedan', 'available', 'now', 'new', 'used', 'black', 'white', 'silver', 'grey', 'gray',
  'red', 'blue', 'green', 'yellow', 'brown', 'gold', 'orange', 'beige', 'ash', 'wine',
  'like', 'brand', 'very', 'hot', 'fresh', 'occasion', 'neuve', 'neuf', 'usado', 'usada',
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
    if (/^\d+[.,]\d+$/.test(token) || /^\d+[-/]/.test(token)) break;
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

export function detectCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\b(brand[\s-]?new|new\s+(?:car|cars|vehicle|vehicles)|zero[\s-]?km|0[\s-]?km)\b|^\s*new\s*$/i.test(text)) return 'new';
  if (/\b(used|foreign\s+used|locally\s+used|tokunbo|second[\s-]?hand|pre[\s-]?owned|salvage|repossessed)\b/i.test(text)) return 'used';
  return null;
}

export function inferRelationType(text) {
  if (typeof text === 'string' && text.trim() !== '') {
    if (/\b(procurement|wholesale|bulk|fleet\s+order|container\s+order)\b/i.test(text)) {
      return { relationType: 'procurement', confidence: 0.7 };
    }
    if (/\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|seeking|needed)\b/i.test(text)) {
      return { relationType: 'buy', confidence: 0.7 };
    }
  }
  return { relationType: 'sell', confidence: 0.75 };
}

const MONTHS = Object.freeze({
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
});

const UNIT_MS = Object.freeze({
  minute: 60000, minutes: 60000, hour: 3600000, hours: 3600000,
  day: 86400000, days: 86400000, week: 604800000, weeks: 604800000,
  month: 2592000000, months: 2592000000,
});

export function parsePostedAt(value, options = {}) {
  const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const lower = text.toLowerCase();
  const rel = lower.match(/^(\d+)\s*([a-z]+)\s*ago\b/);
  if (rel) {
    const unitMs = UNIT_MS[rel[2]] ?? UNIT_MS[rel[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(rel[1]) * unitMs).toISOString();
  }
  const monthFirst = lower.match(/\b([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
  if (monthFirst && MONTHS[monthFirst[1]] !== undefined) {
    const day = Number(monthFirst[2]);
    if (day >= 1 && day <= 31) return new Date(Date.UTC(Number(monthFirst[3]), MONTHS[monthFirst[1]], day, 12, 0, 0)).toISOString();
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

// ---------------------------------------------------------------------------
// JSON-LD / 列表页 HTML 解析
// ---------------------------------------------------------------------------

function absoluteUrl(raw, { baseUrl, allowedHosts = ALLOWED_HOSTS } = {}) {
  if (!nonEmptyString(raw)) return null;
  try {
    const url = new URL(raw.trim(), baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (allowedHosts.length && !allowedHosts.includes(url.hostname.toLowerCase())) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** 提取页面中所有 application/ld+json 对象（展开 @graph）。 */
export function extractJsonLdNodes(html) {
  const nodes = [];
  if (typeof html !== 'string') return nodes;
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      continue;
    }
    const push = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) {
        for (const item of obj) push(item);
        return;
      }
      if (Array.isArray(obj['@graph'])) {
        for (const item of obj['@graph']) push(item);
      }
      nodes.push(obj);
    };
    push(data);
  }
  return nodes;
}

function typeIncludes(type, name) {
  if (Array.isArray(type)) return type.includes(name);
  return type === name;
}

/** 归一化 URL 作为匹配键：小写主机、去 query/hash、去末尾斜杠。 */
export function normalizeVehicleKey(url) {
  if (!nonEmptyString(url)) return null;
  try {
    const u = new URL(url.trim());
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.hostname.toLowerCase()}${path}`;
  } catch {
    return null;
  }
}

const TRANSMISSION_RE = /^(automatic|manual|cvt|tiptronic|dsg|dual\s*clutch|steptronic|amt)\b/i;
const FUEL_RE = /^(petrol|diesel|hybrid|electric|lpg|cng|plug[\s-]?in)/i;
const CONDITION_RE = /^(brand\s*new|new|used|foreign\s+used|locally\s+used|salvage|repossessed|reconditioned)\b/i;
const COLOR_RE = /^(black|white|silver|grey|gray|red|blue|green|yellow|brown|gold|orange|beige|maroon|purple|pink|khaki|cream|champagne|ash)\b/i;
const YEAR_RE = /^(19[7-9]\d|20[0-2]\d)$/;

/** 解析列表卡片 <li data-listing-id="...">（仅作 JSON-LD 之外的补充字段）。 */
export function parseChekiCards(html, options = {}) {
  const baseUrl = options.baseUrl || DEFAULT_URL;
  const text = typeof html === 'string' ? html : '';
  const cards = [];
  const starts = [];
  const startRe = /<li\s+data-listing-id="(\d+)"[^>]*>/gi;
  let sm;
  while ((sm = startRe.exec(text)) !== null) {
    starts.push({ index: sm.index, listingId: sm[1] });
  }
  for (let i = 0; i < starts.length; i += 1) {
    const from = starts[i].index;
    const to = i + 1 < starts.length ? starts[i + 1].index : text.length;
    let block = text.slice(from, to);
    // 去掉卡片后面的 <script> 块（点击埋点），避免影响后续匹配。
    const scriptCut = block.search(/<\/li>\s*<script/i);
    if (scriptCut > 0) block = block.slice(0, scriptCut);

    const href = firstMatch(block, /<a\s+href="(\/vehicle\/[^"]+)"/i)
      || firstMatch(block, /data-vehicle-url="([^"]+)"/i);
    const url = absoluteUrl(href, { baseUrl });
    if (!url || !/\/vehicle\//i.test(url)) continue;

    const cardTitle = cleanText(stripTags(firstMatch(block, /<span class="card-header[^"]*">\s*<span[^>]*>([\s\S]*?)<\/span>\s*<\/span>/i)))
      || decodeAttr(firstMatch(block, /data-listing-title="([^"]*)"/i));
    const priceText = cleanText(stripTags(firstMatch(block, /<h2 class="listing-price">([\s\S]*?)<\/h2>/i)));
    const priceLabel = cleanText(stripTags(firstMatch(block, /<h4 class="label">([\s\S]*?)<\/h4>/i)));
    const dealerName = decodeAttr(firstMatch(block, /data-dealer-title="([^"]*)"/i));
    const dealerPhone = decodeAttr(firstMatch(block, /data-dealer-phone="([^"]*)"/i));
    const imageRaw = firstMatch(block, /<img[^>]*\sdata-lazy="([^"]+)"/i)
      || firstMatch(block, /<img[^>]*\sdata-src="([^"]+)"/i);

    const featuresBlock = firstMatch(block, /<ul class="card-features">([\s\S]*?)<\/ul>/i) || '';
    const features = [...featuresBlock.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
      .map((m) => cleanText(stripTags(m[1])))
      .filter(Boolean);

    let city = null;
    let transmission = null;
    let color = null;
    let conditionText = null;
    let year = null;
    let fuel = null;
    for (const rawFeature of features) {
      const feature = rawFeature.trim();
      if (year === null && YEAR_RE.test(feature)) { year = Number(feature); continue; }
      if (conditionText === null && CONDITION_RE.test(feature)) { conditionText = feature; continue; }
      if (fuel === null && FUEL_RE.test(feature)) { fuel = feature; continue; }
      if (transmission === null && TRANSMISSION_RE.test(feature)) { transmission = feature; continue; }
      if (color === null && COLOR_RE.test(feature)) { color = feature; continue; }
      if (city === null) city = feature;
    }

    cards.push({
      url,
      listingId: starts[i].listingId,
      title: cardTitle,
      priceText,
      priceLabel,
      city,
      transmission,
      color,
      conditionText,
      year,
      fuel,
      dealerName,
      dealerPhone,
      imageUrl: imageRaw ? absoluteUrl(imageRaw, { baseUrl, allowedHosts: [] }) : null,
      features,
    });
  }
  return cards;
}

const EMPTY_HINT_RE = /\bno\s+(?:cars?|vehicles?|results?|listings?)\s+(?:found|available)\b|\bnothing\s+found\b|\b0\s+(?:cars?|results?)\b/i;

/**
 * 解析 Cheki Ghana 列表页 HTML：
 *   1) 主来源：JSON-LD ItemList（itemListElement[].name + url，20 条/页）
 *   2) 补充：同页卡片 <li data-listing-id>（价格/车况/城市/变速箱/燃料/车商），按 URL 匹配
 *   3) 兜底：若页面有卡片但无 ItemList，则直接用卡片条目
 * 返回 { cards, numberOfItems, hasJsonLd, hasListingDom, emptyHint }。
 */
export function parseChekiListHtml(html, options = {}) {
  const baseUrl = options.baseUrl || DEFAULT_URL;
  const text = typeof html === 'string' ? html : '';
  const nodes = extractJsonLdNodes(text);
  const itemLists = nodes.filter((n) => typeIncludes(n['@type'], 'ItemList') && Array.isArray(n.itemListElement));
  const hasJsonLd = itemLists.length > 0;
  let numberOfItems = null;
  for (const list of itemLists) {
    if (Number.isFinite(Number(list.numberOfItems)) && Number(list.numberOfItems) >= 0) {
      numberOfItems = Math.trunc(Number(list.numberOfItems));
      break;
    }
  }

  const cardList = parseChekiCards(text, { baseUrl });
  const cardByKey = new Map();
  for (const card of cardList) {
    const key = normalizeVehicleKey(card.url);
    if (key && !cardByKey.has(key)) cardByKey.set(key, card);
  }

  const entries = [];
  const seen = new Set();
  for (const list of itemLists) {
    for (const el of list.itemListElement) {
      if (!el || typeof el !== 'object') continue;
      const item = el.item && typeof el.item === 'object' ? el.item : null;
      const name = el.name ?? item?.name ?? null;
      const rawUrl = el.url ?? item?.url ?? item?.['@id'] ?? null;
      const url = absoluteUrl(rawUrl, { baseUrl });
      if (!url || !/\/vehicle\//i.test(url)) continue;
      const key = normalizeVehicleKey(url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const card = cardByKey.get(key) || null;
      entries.push(mergeChekiCard({ url, title: cleanText(name) }, card, 'jsonld'));
    }
  }

  if (entries.length === 0 && cardList.length > 0) {
    for (const card of cardList) {
      const key = normalizeVehicleKey(card.url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      entries.push(mergeChekiCard({ url: card.url, title: card.title }, card, 'card'));
    }
  }

  const hasListingDom = cardList.length > 0 || /listing-unit__container|class="listing-unit/i.test(text);
  const emptyHint = EMPTY_HINT_RE.test(text);
  return { cards: entries, numberOfItems, hasJsonLd, hasListingDom, emptyHint };
}

function mergeChekiCard(base, card, origin) {
  const c = card || {};
  return {
    url: base.url,
    title: base.title ?? c.title ?? null,
    listingId: c.listingId ?? null,
    priceText: c.priceText ?? null,
    priceLabel: c.priceLabel ?? null,
    city: c.city ?? null,
    transmission: c.transmission ?? null,
    color: c.color ?? null,
    conditionText: c.conditionText ?? null,
    year: c.year ?? null,
    fuel: c.fuel ?? null,
    dealerName: c.dealerName ?? null,
    dealerPhone: c.dealerPhone ?? null,
    imageUrl: c.imageUrl ?? null,
    cardTitle: c.title ?? null,
    source: origin === 'jsonld' && card ? 'jsonld+card' : origin,
  };
}

// ---------------------------------------------------------------------------
// 统一 item / 结果
// ---------------------------------------------------------------------------

export function toChekiItem(card) {
  const rawCard = card && typeof card === 'object' ? card : {};
  const url = absoluteUrl(rawCard.url, { baseUrl: DEFAULT_URL, allowedHosts: ALLOWED_HOSTS });
  const title = cleanText(rawCard.title);
  const price = parsePriceText(rawCard.priceText, { defaultCurrency: CURRENCY });
  const vehicle = parseVehicleFields(title ?? '');
  const explicitYear = Number.isFinite(Number(rawCard.year)) && Number(rawCard.year) >= 1970 && Number(rawCard.year) <= 2027
    ? Math.trunc(Number(rawCard.year))
    : null;
  const relation = inferRelationType(title ?? '');
  const condition = detectCondition(rawCard.conditionText);
  return {
    site: SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(rawCard.postedAtText),
    authorName: cleanText(rawCard.dealerName),
    authorUrl: null,
    countryCode: COUNTRY_CODE,
    language: LANGUAGE,
    text: title,
    title,
    brand: vehicle.brand,
    model: vehicle.model,
    year: explicitYear ?? vehicle.year,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url,
    raw: {
      site: SITE_ROOT,
      domain: 'cheki.com.gh',
      listingId: cleanText(rawCard.listingId),
      city: cleanText(rawCard.city),
      transmission: cleanText(rawCard.transmission),
      fuel: cleanText(rawCard.fuel),
      color: cleanText(rawCard.color),
      conditionText: cleanText(rawCard.conditionText),
      priceText: cleanText(rawCard.priceText),
      priceLabel: cleanText(rawCard.priceLabel),
      dealerName: cleanText(rawCard.dealerName),
      dealerPhone: cleanText(rawCard.dealerPhone),
      cardTitle: cleanText(rawCard.cardTitle),
      imageUrl: cleanText(rawCard.imageUrl),
      source: rawCard.source ?? 'list',
    },
  };
}

/** 输出形状：{ site:'cheki', url, urls, pages, items, count }。 */
export function buildChekiResult(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const urls = Array.isArray(input.urls) ? input.urls : [];
  return {
    site: SITE_ROOT,
    url: input.url ?? urls[0] ?? null,
    urls,
    pages: Array.isArray(input.pages) ? input.pages : [],
    items,
    count: items.length,
  };
}
