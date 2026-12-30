// wandaloo.listing_collect 的纯函数：
//   - 站点配置（www.wandaloo.com / MA / fr / MAD）
//   - parseWandalooUrl / buildWandalooPageUrl / normalizeParams
//   - parseWandalooListHtml / parseWandalooDetailHtml（SSR HTML 抽取）
//   - parsePriceText / parseVehicleFields / parsePostedAt / inferRelationType
//   - toWandalooItem / buildWandalooResult（统一市场信号 items[]）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'wandaloo.listing_collect';
export const SITE_ROOT = 'wandaloo';
export const SITE_ORIGIN = 'https://www.wandaloo.com';
export const DEFAULT_URL = 'https://www.wandaloo.com/occasion/';
export const ALLOWED_HOSTS = Object.freeze(['www.wandaloo.com', 'wandaloo.com']);
export const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);
export const COUNTRY_CODE = 'MA';
export const LANGUAGE = 'fr';
export const CURRENCY = 'MAD';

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

export function isAllowedWandalooHost(hostname) {
  return typeof hostname === 'string' && ALLOWED_HOST_SET.has(hostname.toLowerCase());
}

/**
 * 校验 Wandaloo 网址：只允许 wandaloo.com / www.wandaloo.com 且路径在 /occasion/ 下
 * （列表页 /occasion/、筛选页 /occasion/?marque=...、详情页 /occasion/{slug}/{id}.html）。
 */
export function parseWandalooUrl(raw) {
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
  if (!isAllowedWandalooHost(url.hostname)) {
    throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`);
  }
  const pathname = url.pathname.toLowerCase();
  if (!/^\/occasion(?:\/|$)/.test(pathname)) {
    throw new ParamError('url_not_allowed', `path not allowed: ${url.pathname}（仅 /occasion/ 列表与详情）`);
  }
  const detailMatch = pathname.match(/^\/occasion\/([^/]+)\/(\d+)\.html$/);
  if (detailMatch) {
    return {
      url: url.href,
      hostname: url.hostname.toLowerCase(),
      pathname: url.pathname,
      kind: 'detail',
      listingId: detailMatch[2],
    };
  }
  return {
    url: url.href,
    hostname: url.hostname.toLowerCase(),
    pathname: url.pathname,
    kind: 'list',
    listingId: null,
  };
}

/** 列表页第 pageNumber 页地址：在原 URL 上设置 ?pg=N（保留其它筛选参数）。 */
export function buildWandalooPageUrl(rawUrl, pageNumber) {
  const url = new URL(rawUrl);
  if (pageNumber > 1 || url.searchParams.has('pg')) {
    url.searchParams.set('pg', String(pageNumber));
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
 *   url            可选，单个 /occasion/ 列表页或详情页
 *   urls           可选，最多 20 个，与 url 去重合并（url 排第一）
 *   maxItems       默认 20，1..200
 *   maxPages       默认 1，1..20（列表页 ?pg=N 翻页）
 *   includeDetails 默认 true：逐条只读打开详情页补充描述/变速箱/卖家类型；失败不影响列表结果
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
    const parsed = parseWandalooUrl(input.url);
    if (!urls.includes(parsed.url)) urls.push(parsed.url);
  }
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) throw new ParamError('invalid_params', 'urls must be an array of URLs');
    if (input.urls.length > MAX_URLS) throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    for (const rawUrl of input.urls) {
      if (typeof rawUrl !== 'string') throw new ParamError('invalid_params', 'urls entries must be strings');
      const parsed = parseWandalooUrl(rawUrl);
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
  const withoutHidden = html.replace(/<span[^>]*class="hidden"[^>]*>[\s\S]*?<\/span>/gi, ' ');
  return decodeHtmlEntities(
    withoutHidden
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

// ---------------------------------------------------------------------------
// 价格 / 车型 / 时间解析
// ---------------------------------------------------------------------------

const CURRENCY_PATTERNS = [
  ['MAD', /\b(?:mad|dh|dhs|dirhams?)\b/i],
  ['GHS', /gh[₵¢c]|₵|¢|\bghs\b/i],
  ['ETB', /\betb\b|\bbirr\b/i],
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
 *   "775.000 DH" -> { amount: 775000, currency: 'MAD' }
 *   "240.000 DH" -> { amount: 240000, currency: 'MAD' }
 *   "Sur demande" / "Prix à négocier" / "Contact" -> { amount: null, currency: null }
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
    .replace(/\b(?:mad|dhs?|dirhams?)\b|gh[₵¢c]|₵|¢|\bghs\b|\betb\b|\bbirr\b|\busd\b|\$|\bdollars?\b|€|\beur\b|\beuros?\b/g, ' ')
    .replace(/\bthousand\b|\bmille\b/g, 'k')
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
  'boite', 'boîte', 'automatique', 'manuelle', 'vends', 'vendre', 'vendu', 'cherche',
  'recherche', 'particulier', 'professionnel', 'km', 'cv', 'ch', 'prix', 'contacter',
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
  if (/\b(brand[\s-]?new|neuf|neuve|zero[\s-]?km|0[\s-]?km)\b/i.test(text)) return 'new';
  if (/\b(used|occasion|tokunbo|foreign\s+used|second[\s-]?hand|pre[\s-]?owned|registered)\b/i.test(text)) return 'used';
  return null;
}

export function inferRelationType(text) {
  if (typeof text === 'string' && text.trim() !== '') {
    if (/\b(procurement|wholesale|bulk|fleet\s+order|container\s+order)\b|\ben\s+gros\b/i.test(text)) {
      return { relationType: 'procurement', confidence: 0.7 };
    }
    if (/\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|seeking|needed)\b|\b(recherche|recherch[ée]|cherche\s+[àa]\s+acheter|ach[èe]te|souhaite\s+acheter|veut\s+acheter)\b/i.test(text)) {
      return { relationType: 'buy', confidence: 0.7 };
    }
  }
  return { relationType: 'sell', confidence: 0.75 };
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
  week: 604800000, weeks: 604800000, semaine: 604800000, semaines: 604800000,
  month: 2592000000, months: 2592000000, mois: 2592000000,
});

/**
 * 把时间文本归一成 ISO：
 *   "29 décembre 2026" / "30 décembre 2026" / "Dec 29, 2026" /
 *   "2026-12-29T14:19:24+00:00" / "il y a 2 jours" / "2 days ago"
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
  if (/^(aujourd'hui|today|now|maintenant)$/i.test(text)) return new Date(nowMs).toISOString();
  if (/^(hier|yesterday)\b/i.test(text)) return new Date(nowMs - 86400000).toISOString();

  const relEn = lower.match(/^(\d+)\s*([a-zà-ÿ]+)\s*ago\b/);
  if (relEn) {
    const unitMs = UNIT_MS[relEn[2]] ?? UNIT_MS[relEn[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relEn[1]) * unitMs).toISOString();
  }
  const relFr = lower.match(/^(\d+)\s*([a-zà-ÿ]+)\s*il y a\b/);
  if (relFr) {
    const unitMs = UNIT_MS[relFr[2]] ?? UNIT_MS[relFr[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relFr[1]) * unitMs).toISOString();
  }
  const relFr2 = lower.match(/^il y a\s+(\d+)\s*([a-zà-ÿ]+)/);
  if (relFr2) {
    const unitMs = UNIT_MS[relFr2[2]] ?? UNIT_MS[relFr2[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relFr2[1]) * unitMs).toISOString();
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
// 列表页 / 详情页 HTML 解析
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

const EMPTY_HINT_RE = /\baucune\s+annonce\b|\baucun\s+r[ée]sultat\b|\b0\s+annonce\b|\baucune\s+voiture\b/i;

/** 解析 /occasion/ 列表页 HTML → 卡片数组。 */
export function parseWandalooListHtml(html, options = {}) {
  const baseUrl = options.baseUrl || DEFAULT_URL;
  const text = typeof html === 'string' ? html : '';
  const hasListingDom = /id="result"|<!--\s*result-item\s*-->|<ul class="items"/i.test(text);
  const emptyHint = EMPTY_HINT_RE.test(text);
  const cards = [];
  const seen = new Set();
  // 注意：真实页面里 <!-- result-item --> 在每张卡片「之后」，第一张卡片位于首个 marker 之前，
  // 因此遍历所有分片并从 <li class="odd|even"> 处截断。
  const chunks = text.split(/<!--\s*result-item\s*-->/i);
  for (let i = 0; i < chunks.length; i += 1) {
    const itemStart = chunks[i].search(/<li\s+class="(?:odd|even)"/i);
    if (itemStart < 0) continue;
    const chunk = chunks[i].slice(itemStart);
    const href = firstMatch(chunk, /<a\s+href="([^"]*\/occasion\/[^"]+\/\d+\.html)"/i);
    const url = absoluteUrl(href, { baseUrl });
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const listingId = firstMatch(url, /\/(\d+)\.html$/);

    const title = cleanText(stripTags(firstMatch(chunk, /<p class="titre">\s*<a[^>]*>([\s\S]*?)<\/a>\s*<\/p>/i)));
    const priceText = cleanText(stripTags(firstMatch(chunk, /<p class="prix">([\s\S]*?)<\/p>/i)));
    const postedAtText = cleanText(stripTags(firstMatch(chunk, /<span class="dateHeure">([\s\S]*?)<\/span>/i)));
    const city = cleanText(stripTags(firstMatch(chunk, /<span class="city">([\s\S]*?)<\/span>/i)));
    const views = cleanText(stripTags(firstMatch(chunk, /<p class="vue">([\s\S]*?)<\/p>/i)));
    const imageUrl = firstMatch(chunk, /<img[^>]*\ssrc="([^"]+)"/i);

    const detailBlock = firstMatch(chunk, /<ul class="detail">([\s\S]*?)<\/ul>/i) || '';
    const detailItems = [...detailBlock.matchAll(/<li>([\s\S]*?)<\/li>/gi)]
      .map((m) => cleanText(stripTags(m[1])))
      .filter(Boolean);

    let year = null;
    let fuel = null;
    let power = null;
    let mileage = null;
    for (const item of detailItems) {
      if (year === null && /^(19[7-9]\d|20[0-2]\d)$/.test(item)) { year = Number(item); continue; }
      if (power === null && /^\d+\s*cv$/i.test(item)) { power = item; continue; }
      if (mileage === null && /\bkm\b/i.test(item)) { mileage = item; continue; }
      if (fuel === null) fuel = item;
    }

    cards.push({
      url,
      listingId,
      title,
      priceText,
      year,
      fuel,
      power,
      mileage,
      postedAtText,
      city,
      views,
      imageUrl: absoluteUrl(imageUrl, { baseUrl, allowedHosts: [] }),
      source: 'list',
      detailFetched: false,
    });
  }
  return { cards, hasListingDom, emptyHint };
}

/** 解析 /occasion/{slug}/{id}.html 详情页 HTML → 详情字段（形状与列表卡片兼容）。 */
export function parseWandalooDetailHtml(html, url) {
  const text = typeof html === 'string' ? html : '';
  const detailsBlock = firstMatch(text, /<div id="details">([\s\S]*?)<\/div>/i) || text;
  const h3Raw = firstMatch(detailsBlock, /<h3>([\s\S]*?)<\/h3>/i);
  let title = cleanText(h3Raw ? stripTags(h3Raw) : null);
  if (title) {
    title = title.replace(/\s+(?:occasion|maroc)\b.*$/i, '').replace(/\s+(?:19[7-9]\d|20[0-2]\d)$/, '').trim() || title;
  }
  if (!title) title = cleanText(stripTags(firstMatch(text, /<h1[^>]*>([\s\S]*?)<\/h1>/i)));
  const subtitle = cleanText(stripTags(firstMatch(detailsBlock, /<h4>([\s\S]*?)<\/h4>/i)));
  const priceText = cleanText(stripTags(firstMatch(detailsBlock, /<p class="prix">([\s\S]*?)<\/p>/i)));

  const detailItems = [...(firstMatch(detailsBlock, /<ul class="detail">([\s\S]*?)<\/ul>/i) || '').matchAll(/<li>([\s\S]*?)<\/li>/gi)]
    .map((m) => cleanText(stripTags(m[1])))
    .filter(Boolean);
  let year = null;
  let fuel = null;
  let power = null;
  let hp = null;
  let views = null;
  let postedAtText = null;
  for (const item of detailItems) {
    const published = item.match(/publi[ée]e?\s+le\s*:\s*(.+)$/i);
    if (published) { postedAtText = cleanText(published[1]); continue; }
    if (/^\d[\d\s.]*\s*vues$/i.test(item)) { views = item; continue; }
    if (/^\d+\s*cv$/i.test(item)) { power = item; continue; }
    if (/^\d+\s*ch$/i.test(item)) { hp = item; continue; }
    if (fuel === null && /diesel|essence|hybride|hybrid|electrique|électrique|gpl/i.test(item)) { fuel = item; continue; }
  }

  const icons = {};
  const iconsBlock = firstMatch(text, /<ul class="icons[^"]*">([\s\S]*?)<\/ul>/i) || '';
  for (const m of iconsBlock.matchAll(/<p class="titre">([\s\S]*?)<\/p>\s*<p class="tag">([\s\S]*?)<\/p>/gi)) {
    const key = stripTags(m[1]).toLowerCase();
    const value = cleanText(stripTags(m[2]));
    if (value) icons[key] = value;
  }
  const pickIcon = (keys) => {
    for (const key of keys) {
      for (const [label, value] of Object.entries(icons)) {
        if (label.includes(key)) return value;
      }
    }
    return null;
  };
  const iconYear = pickIcon(['modèle', 'modele', 'année', 'annee']);
  if (iconYear && /^(19[7-9]\d|20[0-2]\d)$/.test(iconYear)) year = Number(iconYear);
  const iconMileage = pickIcon(['kilométrage', 'kilometrage']);
  const iconFuel = pickIcon(['carburant']);
  const iconGearbox = pickIcon(['transmision', 'transmission', 'boîte', 'boite']);
  const iconCity = pickIcon(['ville']);
  const iconSeller = pickIcon(['vendeur']);

  const description = clipText(stripTags(firstMatch(text, /<p class="information">([\s\S]*?)<\/p>/i)));
  const imageUrl = firstMatch(text, /<meta[^>]*property="og:image"[^>]*content="([^"]+)"/i)
    || firstMatch(text, /<meta[^>]*content="([^"]+)"[^>]*property="og:image"/i);
  const listingId = firstMatch(url || '', /\/(\d+)\.html$/);

  return {
    url,
    listingId,
    title,
    subtitle,
    priceText,
    year,
    fuel: fuel ?? iconFuel,
    gearbox: iconGearbox,
    power: power ?? (hp ? `${hp}` : null),
    hp,
    mileage: iconMileage,
    city: iconCity,
    sellerType: iconSeller,
    postedAtText,
    views,
    description,
    imageUrl: imageUrl ? absoluteUrl(imageUrl, { allowedHosts: [] }) : null,
    source: 'detail',
    detailFetched: true,
  };
}

/** 列表卡片 + 详情字段合并：列表已有的标题/价格/日期优先，详情补齐描述、变速箱、卖家类型等。 */
export function mergeWandalooDetail(listCard, detail) {
  const base = listCard && typeof listCard === 'object' ? listCard : {};
  const extra = detail && typeof detail === 'object' ? detail : {};
  return {
    ...base,
    listingId: base.listingId ?? extra.listingId ?? null,
    title: base.title ?? extra.title ?? null,
    priceText: base.priceText ?? extra.priceText ?? null,
    postedAtText: base.postedAtText ?? extra.postedAtText ?? null,
    city: base.city ?? extra.city ?? null,
    year: base.year ?? extra.year ?? null,
    fuel: base.fuel ?? extra.fuel ?? null,
    power: base.power ?? extra.power ?? null,
    mileage: base.mileage ?? extra.mileage ?? null,
    views: base.views ?? extra.views ?? null,
    imageUrl: base.imageUrl ?? extra.imageUrl ?? null,
    subtitle: extra.subtitle ?? null,
    gearbox: extra.gearbox ?? null,
    sellerType: extra.sellerType ?? null,
    description: extra.description ?? null,
    detailFetched: true,
  };
}

// ---------------------------------------------------------------------------
// 统一 item / 结果
// ---------------------------------------------------------------------------

export function toWandalooItem(card) {
  const rawCard = card && typeof card === 'object' ? card : {};
  const url = absoluteUrl(rawCard.url, { baseUrl: DEFAULT_URL, allowedHosts: ALLOWED_HOSTS });
  const title = cleanText(rawCard.title);
  const description = clipText(typeof rawCard.description === 'string' ? rawCard.description : '');
  const price = parsePriceText(rawCard.priceText, { defaultCurrency: CURRENCY });
  const vehicle = parseVehicleFields(title ?? '');
  const explicitYear = Number.isFinite(Number(rawCard.year)) && Number(rawCard.year) >= 1970 && Number(rawCard.year) <= 2027
    ? Math.trunc(Number(rawCard.year))
    : null;
  const relation = inferRelationType([title, description].filter(Boolean).join(' '));
  return {
    site: SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(rawCard.postedAtText),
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
    condition: 'used',
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url,
    raw: {
      site: SITE_ROOT,
      domain: 'www.wandaloo.com',
      listingId: cleanText(rawCard.listingId),
      city: cleanText(rawCard.city),
      fuel: cleanText(rawCard.fuel),
      gearbox: cleanText(rawCard.gearbox),
      power: cleanText(rawCard.power),
      mileage: cleanText(rawCard.mileage),
      priceText: cleanText(rawCard.priceText),
      postedAtText: cleanText(rawCard.postedAtText),
      views: cleanText(rawCard.views),
      sellerType: cleanText(rawCard.sellerType),
      subtitle: cleanText(rawCard.subtitle),
      description,
      imageUrl: cleanText(rawCard.imageUrl),
      detailFetched: Boolean(rawCard.detailFetched),
    },
  };
}

/** 输出形状：{ site:'wandaloo', url, urls, pages, items, count }。 */
export function buildWandalooResult(input = {}) {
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
