// megebeya.listing_collect 的纯函数：
//   - 站点配置（megebeya.com / ET / en / ETB）
//   - parseMegebeyaUrl / buildMegebeyaPageUrl / normalizeParams
//   - parseMegebeyaListHtml / parseMegebeyaDetailHtml（WordPress SSR HTML 抽取）
//   - parsePriceText / parseVehicleFields / parsePostedAt / inferRelationType
//   - toMegebeyaItem / buildMegebeyaResult（统一市场信号 items[]）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'megebeya.listing_collect';
export const SITE_ROOT = 'megebeya';
export const SITE_ORIGIN = 'https://megebeya.com';
export const DEFAULT_URL = 'https://megebeya.com/ad_condition/used-cars/';
export const ALLOWED_HOSTS = Object.freeze(['megebeya.com', 'www.megebeya.com']);
export const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);
export const COUNTRY_CODE = 'ET';
export const LANGUAGE = 'en';
export const CURRENCY = 'ETB';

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

export const MAX_TEXT_LENGTH = 4000;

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

export function isAllowedMegebeyaHost(hostname) {
  return typeof hostname === 'string' && ALLOWED_HOST_SET.has(hostname.toLowerCase());
}

/**
 * 校验 Megebeya 网址：只允许 megebeya.com / www.megebeya.com，路径为
 * /ad_condition/...（列表/分类页，可带 /page/N/）或 /ad/{slug}/（详情页）。
 */
export function parseMegebeyaUrl(raw) {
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
  if (!isAllowedMegebeyaHost(url.hostname)) {
    throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`);
  }
  const pathname = url.pathname;
  const detailMatch = pathname.match(/^\/ad\/([^/]+)\/?$/i);
  if (detailMatch) {
    return {
      url: url.href,
      hostname: url.hostname.toLowerCase(),
      pathname,
      kind: 'detail',
      slug: decodeURIComponent(detailMatch[1]),
      pageNumber: null,
    };
  }
  const isListPath = /^\/ad_condition\/[^/]+(?:\/.*)?$/i.test(pathname)
    && /^\/ad_condition\/(?:[a-z0-9_-]+\/)+(?:page\/\d+\/?)?$/i.test(pathname);
  if (isListPath) {
    const pageMatch = pathname.match(/\/page\/(\d+)\/?$/i);
    const pageNumber = pageMatch ? Number(pageMatch[1]) : 1;
    return {
      url: url.href,
      hostname: url.hostname.toLowerCase(),
      pathname,
      kind: 'list',
      slug: null,
      pageNumber: Number.isFinite(pageNumber) && pageNumber >= 1 ? pageNumber : 1,
    };
  }
  throw new ParamError(
    'url_not_allowed',
    `path not allowed: ${url.pathname}（仅 /ad_condition/... 列表与 /ad/{slug}/ 详情）`,
  );
}

/** 列表页第 pageNumber 页地址：/ad_condition/<cat>/page/N/（去掉原 URL 的 /page/N/ 后重建）。 */
export function buildMegebeyaPageUrl(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  let path = url.pathname.replace(/\/page\/\d+\/?$/i, '').replace(/\/+$/, '');
  if (path === '') path = '/ad_condition/used-cars';
  const nextPath = pageNumber <= 1 ? `${path}/` : `${path}/page/${pageNumber}/`;
  url.pathname = nextPath;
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
 *   url            可选，单个列表页或详情页
 *   urls           可选，最多 20 个，与 url 去重合并（url 排第一）
 *   maxItems       默认 20，1..200
 *   maxPages       默认 1，1..20（列表页 /page/N/ 翻页，从 URL 自带页码起算）
 *   includeDetails 默认 true：逐条只读打开 /ad/{slug}/ 补充描述/城市/参数；失败不影响列表结果
 *   headless       默认 true（兼容统一调度参数；本 skill 直连 fetch，不启动浏览器）
 *   timeoutMs      默认 120000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  if (input.includeDetails !== undefined && typeof input.includeDetails !== 'boolean') {
    throw new ParamError('invalid_params', 'includeDetails must be a boolean');
  }

  const urls = [];
  if (input.url !== undefined && input.url !== null && input.url !== '') {
    if (typeof input.url !== 'string') throw new ParamError('invalid_params', 'url must be a string');
    const parsed = parseMegebeyaUrl(input.url);
    if (!urls.includes(parsed.url)) urls.push(parsed.url);
  }
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) throw new ParamError('invalid_params', 'urls must be an array of URLs');
    if (input.urls.length > MAX_URLS) throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    for (const rawUrl of input.urls) {
      if (typeof rawUrl !== 'string') throw new ParamError('invalid_params', 'urls entries must be strings');
      const parsed = parseMegebeyaUrl(rawUrl);
      if (!urls.includes(parsed.url)) urls.push(parsed.url);
    }
  }
  if (urls.length === 0) urls.push(DEFAULT_URL);

  return {
    urls,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    includeDetails: input.includeDetails === undefined ? true : input.includeDetails,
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

function clipText(value, max = MAX_TEXT_LENGTH) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function stripTrailingPipe(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s*\|\s*$/, '').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

// ---------------------------------------------------------------------------
// 价格 / 车型 / 时间解析
// ---------------------------------------------------------------------------

const CURRENCY_PATTERNS = [
  ['ETB', /\betb\b|\bbirr\b/i],
  ['MAD', /\b(?:mad|dh|dhs|dirhams?)\b/i],
  ['GHS', /gh[₵¢c]|₵|¢|\bghs\b/i],
  ['USD', /\busd\b|\bdollars?\b|\bus\s*\$|(?<![a-z])\$/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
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
 *   "3,450,000 Birr (Negotiable)" -> { amount: 3450000, currency: 'ETB' }
 *   "ETB 2,800,000" -> { amount: 2800000, currency: 'ETB' }
 *   "Contact Seller" / "Price on request" -> { amount: null, currency: null }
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
    .replace(/\betb\b|\bbirr\b|\b(?:mad|dhs?|dirhams?)\b|gh[₵¢c]|₵|¢|\bghs\b|\busd\b|\$|\bdollars?\b|€|\beur\b|\beuros?\b/g, ' ')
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
  'ethiopia', 'addis', 'ababa', 'lhd', 'gcc', 'spec',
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
  if (/\b(brand[\s-]?new|new\s+(?:car|cars|vehicle|vehicles|condition)|zero[\s-]?km|0[\s-]?km)\b|^\s*new\s*$/i.test(text)) return 'new';
  if (/\b(used|used\s+cars?|occasion|tokunbo|foreign\s+used|second[\s-]?hand|pre[\s-]?owned)\b/i.test(text)) return 'used';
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

/** 列表卡片上的 Type 字段（Sell / Buy / Wanted）→ relationType。 */
export function normalizeAdType(typeText) {
  if (typeof typeText !== 'string') return null;
  const text = typeText.trim().toLowerCase();
  if (text === '') return null;
  if (/^(?:buy|buying|wanted|looking)\b/.test(text)) return 'buy';
  if (/^(?:sell|selling|sale)\b/.test(text)) return 'sell';
  return null;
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
  second: 1000, seconds: 1000, seconde: 1000, secondes: 1000,
  minute: 60000, minutes: 60000,
  hour: 3600000, hours: 3600000, heure: 3600000, heures: 3600000,
  day: 86400000, days: 86400000, jour: 86400000, jours: 86400000,
  week: 604800000, weeks: 604800000,
  month: 2592000000, months: 2592000000,
});

/**
 * 把时间文本归一成 ISO：
 *   "Dec 29, 2026" / "December 29, 2026" / "2026-12-29T14:19:24+00:00" /
 *   "2 days ago" / "il y a 2 jours"
 */
export function parsePostedAt(value, options = {}) {
  const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const lower = text.toLowerCase();

  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (/^(today|now)$/i.test(text)) return new Date(nowMs).toISOString();
  if (/^yesterday\b/i.test(text)) return new Date(nowMs - 86400000).toISOString();

  const rel = lower.match(/^(\d+)\s*([a-z]+)\s*(?:ago|il y a)\b/);
  if (rel) {
    const unitMs = UNIT_MS[rel[2]] ?? UNIT_MS[rel[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(rel[1]) * unitMs).toISOString();
  }
  const rel2 = lower.match(/^il y a\s+(\d+)\s*([a-z]+)/);
  if (rel2) {
    const unitMs = UNIT_MS[rel2[2]] ?? UNIT_MS[rel2[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(rel2[1]) * unitMs).toISOString();
  }

  const dayFirst = lower.match(/\b(\d{1,2})\s+([a-zà-ÿ]{3,10})\.?\s+(\d{4})\b/);
  if (dayFirst && MONTHS[dayFirst[2]] !== undefined) {
    const day = Number(dayFirst[1]);
    const month = MONTHS[dayFirst[2]];
    const year = Number(dayFirst[3]);
    if (day >= 1 && day <= 31) return new Date(Date.UTC(year, month, day, 12, 0, 0)).toISOString();
  }
  const monthFirst = lower.match(/\b([a-zà-ÿ]{3,10})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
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
// JSON-LD / 列表页 / 详情页 HTML 解析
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

const EMPTY_HINT_RE = /\bno (?:ads?|listings?|results?|vehicles?) found\b|\bnothing found\b|\b0\s+(?:ads?|results?)\b|\bno ads? yet\b/i;

/**
 * 解析 /ad_condition/... 列表页 HTML → 卡片数组。
 * 卡片外层：<div class="col-... category-grid-box-1-wrap" id=".holder-160100"> ... </div>
 */
export function parseMegebeyaListHtml(html, options = {}) {
  const baseUrl = options.baseUrl || DEFAULT_URL;
  const text = typeof html === 'string' ? html : '';
  const hasListingDom = /category-grid-box-1/.test(text);
  const emptyHint = EMPTY_HINT_RE.test(text);
  const cards = [];
  const seen = new Set();

  const wrapperRe = /<div class="col-[^"]*category-grid-box-1-wrap"[^>]*>([\s\S]*?)(?=<div class="col-[^"]*category-grid-box-1-wrap"|$)/g;
  const blocks = [];
  let wm;
  while ((wm = wrapperRe.exec(text)) !== null) {
    const listingId = (wm[0].match(/id="\.holder-(\d+)"/) || [])[1] || null;
    blocks.push({ listingId, block: wm[1] });
  }
  if (blocks.length === 0) {
    // 兜底：按卡片本体切分（无外层 wrap 结构时）。
    const cardRe = /<div class="category-grid-box-1">([\s\S]*?)(?=<div class="category-grid-box-1">|$)/g;
    let cm;
    while ((cm = cardRe.exec(text)) !== null) {
      blocks.push({ listingId: null, block: cm[0] });
    }
  }

  for (const { listingId, block } of blocks) {
    const href = firstMatch(block, /<div class="image">\s*<a href="([^"]+)"/i)
      || firstMatch(block, /<h3>\s*<a href="([^"]+)"/i);
    const url = absoluteUrl(href, { baseUrl });
    if (!url || !/\/ad\/[^/]+\/?$/i.test(new URL(url).pathname)) continue;
    if (seen.has(url)) continue;
    seen.add(url);

    const title = cleanText(stripTags(firstMatch(block, /<h3>\s*<a[^>]*>([\s\S]*?)<\/a>\s*<\/h3>/i)));
    const priceBlock = firstMatch(block, /<div class="price">([\s\S]*?)<\/div>/i) || '';
    const priceText = cleanText(stripTags(priceBlock));
    const priceType = cleanText(stripTags(firstMatch(block, /<span class="mgb-price-type">([\s\S]*?)<\/span>/i)));

    const yearsText = stripTrailingPipe(stripTags(firstMatch(block, /<span class="years">([\s\S]*?)<\/span>/i)));
    const conditionText = stripTrailingPipe(stripTags(firstMatch(block, /<span class="condition">([\s\S]*?)<\/span>/i)));
    const transmission = stripTrailingPipe(stripTags(firstMatch(block, /<span class="transmissions">([\s\S]*?)<\/span>/i)));
    const adType = stripTrailingPipe(stripTags(firstMatch(block, /<span class="type">([\s\S]*?)<\/span>/i)));
    const yearMatch = yearsText ? yearsText.match(/\b(19[7-9]\d|20[0-2]\d)\b/) : null;
    const year = yearMatch ? Number(yearMatch[1]) : null;

    const postedAtText = cleanText(stripTags(firstMatch(block, /<span class="ad-info-1-date">([\s\S]*?)<\/span>/i)));
    const sellerType = cleanText(stripTags(firstMatch(block, /<span class="home-card-broker ad-info-1-label">([\s\S]*?)<\/span>/i)));
    const phone = cleanText(firstMatch(block, /<a href="tel:([^"]+)"/i))
      || cleanText(stripTags(firstMatch(block, /class="mgb-tel"[^>]*>([\s\S]*?)<\/a>/i)));
    const imageRaw = firstMatch(block, /<div class="image">[\s\S]*?<img[^>]*\ssrc="([^"]+)"/i);
    const featured = cleanText(stripTags(firstMatch(block, /<div class="featured-ribbon">\s*<span>([\s\S]*?)<\/span>/i)));

    cards.push({
      url,
      listingId,
      title,
      priceText,
      priceType,
      conditionText,
      transmission,
      adType,
      year,
      postedAtText,
      sellerType,
      phone,
      imageUrl: absoluteUrl(imageRaw, { baseUrl, allowedHosts: [] }),
      featured,
      source: 'list',
      detailFetched: false,
    });
  }
  return { cards, hasListingDom, emptyHint };
}

function pickCity(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const sentenceEnd = text.match(/\bin\s+([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)\./);
  if (sentenceEnd) return sentenceEnd[1];
  const plain = text.match(/\bin\s+([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)\b/);
  return plain ? plain[1] : null;
}

function parseDetailSpecs(text) {
  const specs = {};
  const re = /<strong>([^<]+)<\/strong>\s*:\s*<\/span>([\s\S]*?)<\/div>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const key = stripTags(m[1]).toLowerCase().replace(/\s+/g, ' ');
    if (!key || key === 'price') continue;
    const value = cleanText(stripTags(m[2]));
    if (value) specs[key] = value;
  }
  return specs;
}

/** 解析 /ad/{slug}/ 详情页 HTML → 详情字段（形状与列表卡片兼容）。 */
export function parseMegebeyaDetailHtml(html, url) {
  const text = typeof html === 'string' ? html : '';
  const nodes = extractJsonLdNodes(text);
  const webPage = nodes.find((n) => n['@type'] === 'WebPage' || n['@type'] === 'Article') || {};
  const metaDesc = cleanText(decodeHtmlEntities(firstMatch(text, /<meta name="description" content="([^"]*)"/i)));
  const ogDesc = cleanText(decodeHtmlEntities(firstMatch(text, /<meta property="og:description" content="([^"]*)"/i)));

  const title = cleanText(stripTags(firstMatch(text, /<h1[^>]*>([\s\S]*?)<\/h1>/i)))
    || cleanText(stripTags(webPage.name));
  const descRaw = firstMatch(text, /<div class="desc-points">([\s\S]*?)<\/div>/i);
  let description = clipText(stripTags(descRaw));
  if (!description) description = clipText(cleanText(typeof webPage.description === 'string' ? webPage.description : null));

  const specs = parseDetailSpecs(text);
  const priceAmount = cleanText(stripTags(firstMatch(text, /<span class="mgb-price-amount">([\s\S]*?)<\/span>/i)));
  const priceText = priceAmount ? `${priceAmount} Birr` : null;

  const datePublished = typeof webPage.datePublished === 'string' ? webPage.datePublished : null;
  const postedAtText = cleanText(specs.date) ?? cleanText(stripTags(firstMatch(text, /<span class="ad-info-1-date">([\s\S]*?)<\/span>/i)));
  const yearMatch = specs.year ? specs.year.match(/\b(19[7-9]\d|20[0-2]\d)\b/) : null;
  const imageRaw = firstMatch(text, /<meta[^>]*property="og:image"[^>]*content="([^"]+)"/i);

  return {
    url,
    title,
    description,
    priceText,
    postedAtText,
    postedAtIso: datePublished,
    city: pickCity(metaDesc) ?? pickCity(ogDesc) ?? pickCity(description),
    mileage: cleanText(specs.mileage),
    conditionText: cleanText(specs.condition),
    adType: cleanText(specs.type),
    year: yearMatch ? Number(yearMatch[1]) : null,
    transmission: cleanText(specs.transmission),
    bodyType: cleanText(specs['body type']),
    engineSize: cleanText(specs['engine size']),
    fuel: cleanText(specs['engine type']),
    color: cleanText(specs.color),
    imageUrl: imageRaw ? absoluteUrl(imageRaw, { allowedHosts: [] }) : null,
    source: 'detail',
    detailFetched: true,
  };
}

/** 列表卡片 + 详情字段合并：列表已有的标题/价格/日期优先，详情补齐描述、城市、参数等。 */
export function mergeMegebeyaDetail(listCard, detail) {
  const base = listCard && typeof listCard === 'object' ? listCard : {};
  const extra = detail && typeof detail === 'object' ? detail : {};
  return {
    ...base,
    listingId: base.listingId ?? null,
    title: base.title ?? extra.title ?? null,
    priceText: base.priceText ?? extra.priceText ?? null,
    postedAtText: base.postedAtText ?? extra.postedAtText ?? null,
    postedAtIso: extra.postedAtIso ?? null,
    conditionText: base.conditionText ?? extra.conditionText ?? null,
    transmission: base.transmission ?? extra.transmission ?? null,
    adType: base.adType ?? extra.adType ?? null,
    year: base.year ?? extra.year ?? null,
    imageUrl: base.imageUrl ?? extra.imageUrl ?? null,
    description: extra.description ?? null,
    city: extra.city ?? null,
    mileage: extra.mileage ?? null,
    bodyType: extra.bodyType ?? null,
    engineSize: extra.engineSize ?? null,
    fuel: extra.fuel ?? null,
    color: extra.color ?? null,
    detailFetched: true,
  };
}

// ---------------------------------------------------------------------------
// 统一 item / 结果
// ---------------------------------------------------------------------------

export function toMegebeyaItem(card) {
  const rawCard = card && typeof card === 'object' ? card : {};
  const url = absoluteUrl(rawCard.url, { baseUrl: DEFAULT_URL, allowedHosts: ALLOWED_HOSTS });
  const title = cleanText(rawCard.title);
  const description = clipText(typeof rawCard.description === 'string' ? rawCard.description : '');
  const price = parsePriceText(rawCard.priceText, { defaultCurrency: CURRENCY });
  const vehicle = parseVehicleFields(title ?? '');
  const explicitYear = Number.isFinite(Number(rawCard.year)) && Number(rawCard.year) >= 1970 && Number(rawCard.year) <= 2027
    ? Math.trunc(Number(rawCard.year))
    : null;
  const relationType = normalizeAdType(rawCard.adType);
  const relation = relationType
    ? { relationType, confidence: 0.8 }
    : inferRelationType([title, description].filter(Boolean).join(' '));
  const condition = detectCondition(rawCard.conditionText) ?? detectCondition(title ?? '');
  return {
    site: SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(rawCard.postedAtIso) ?? parsePostedAt(rawCard.postedAtText),
    authorName: null,
    authorUrl: null,
    countryCode: COUNTRY_CODE,
    language: LANGUAGE,
    text: description ?? title,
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
      domain: 'megebeya.com',
      listingId: cleanText(rawCard.listingId),
      city: cleanText(rawCard.city),
      mileage: cleanText(rawCard.mileage),
      transmission: cleanText(rawCard.transmission),
      fuel: cleanText(rawCard.fuel),
      bodyType: cleanText(rawCard.bodyType),
      engineSize: cleanText(rawCard.engineSize),
      color: cleanText(rawCard.color),
      sellerType: cleanText(rawCard.sellerType),
      phone: cleanText(rawCard.phone),
      priceText: cleanText(rawCard.priceText),
      priceType: cleanText(rawCard.priceType),
      postedAtText: cleanText(rawCard.postedAtText),
      featured: cleanText(rawCard.featured),
      imageUrl: cleanText(rawCard.imageUrl),
      description,
      detailFetched: Boolean(rawCard.detailFetched),
    },
  };
}

/** 输出形状：{ site:'megebeya', url, urls, pages, items, count }。 */
export function buildMegebeyaResult(input = {}) {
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
