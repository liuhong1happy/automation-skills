// coinafrique.listing_collect 的纯函数：
//   - SITES 17 个法语非洲国家站配置（域名/国家/语言/本币/默认列表页）
//   - parseCoinafriqueUrl / normalizeParams（sites、urls、maxItems、maxPages 等）
//   - parsePriceText / parsePostedAt / parseVehicleFields / inferRelationType
//   - parseListingHtml / parseDetailHtml：SSR HTML 字符串解析（纯函数，不依赖 DOM）
//   - toCoinafriqueItem / buildCoinafriqueResult：统一市场信号 items[]（site="coinafrique"）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'coinafrique.listing_collect';
export const SIGNAL_SITE_ROOT = 'coinafrique';
export const MAX_URLS = 30;

export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 200;
export const MAX_ITEMS_DEFAULT = 20;

export const MAX_PAGES_MIN = 1;
export const MAX_PAGES_MAX = 20;
export const MAX_PAGES_DEFAULT = 1;

export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 180000;

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

// 实测 2026-12-30：ci/sn/bj/bf/ml/ne/tg/cm/cg/ga/cd/gn/mg 共 13 个子域可访问；
// 调研里的 cf/td/rw/mr 4 个子域当前 DNS 不解析（保留配置但不进默认 sites）。
const SITE_DEFS = [
  { key: 'ci', lang: 'fr', currency: 'XOF', countryCode: 'CI', country: "Côte d'Ivoire", verified: true },
  { key: 'sn', lang: 'fr', currency: 'XOF', countryCode: 'SN', country: 'Sénégal', verified: true },
  { key: 'bj', lang: 'fr', currency: 'XOF', countryCode: 'BJ', country: 'Bénin', verified: true },
  { key: 'bf', lang: 'fr', currency: 'XOF', countryCode: 'BF', country: 'Burkina Faso', verified: true },
  { key: 'ml', lang: 'fr', currency: 'XOF', countryCode: 'ML', country: 'Mali', verified: true },
  { key: 'ne', lang: 'fr', currency: 'XOF', countryCode: 'NE', country: 'Niger', verified: true },
  { key: 'tg', lang: 'fr', currency: 'XOF', countryCode: 'TG', country: 'Togo', verified: true },
  { key: 'cm', lang: 'fr', currency: 'XAF', countryCode: 'CM', country: 'Cameroun', verified: true },
  { key: 'cg', lang: 'fr', currency: 'XAF', countryCode: 'CG', country: 'Congo', verified: true },
  { key: 'ga', lang: 'fr', currency: 'XAF', countryCode: 'GA', country: 'Gabon', verified: true },
  { key: 'cd', lang: 'fr', currency: 'CDF', countryCode: 'CD', country: 'RDC', verified: true },
  { key: 'gn', lang: 'fr', currency: 'GNF', countryCode: 'GN', country: 'Guinée', verified: true },
  { key: 'mg', lang: 'fr', currency: 'MGA', countryCode: 'MG', country: 'Madagascar', verified: true },
  { key: 'cf', lang: 'fr', currency: 'XAF', countryCode: 'CF', country: 'Centrafrique', verified: false },
  { key: 'td', lang: 'fr', currency: 'XAF', countryCode: 'TD', country: 'Tchad', verified: false },
  { key: 'rw', lang: 'fr', currency: 'RWF', countryCode: 'RW', country: 'Rwanda', verified: false },
  { key: 'mr', lang: 'fr', currency: 'MRU', countryCode: 'MR', country: 'Mauritanie', verified: false },
];

function freezeSite(def) {
  const domain = `${def.key}.coinafrique.com`;
  const origin = `https://${domain}`;
  return Object.freeze({
    ...def,
    domain,
    origin,
    siteId: `${SIGNAL_SITE_ROOT}-${def.key}`,
    hostnames: Object.freeze([domain]),
    defaultUrl: `${origin}/categorie/voitures`,
  });
}

export const SITES = Object.freeze(Object.fromEntries(SITE_DEFS.map((def) => [def.key, freezeSite(def)])));
export const SITE_IDS = Object.freeze(Object.keys(SITES));
export const DEFAULT_SITES = Object.freeze(SITE_DEFS.filter((def) => def.verified).map((def) => def.key));
export const ALLOWED_HOSTS = Object.freeze(SITE_DEFS.map((def) => `${def.key}.coinafrique.com`));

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

export function getSiteConfig(key) {
  if (typeof key !== 'string') return null;
  return SITES[key.trim().toLowerCase()] ?? null;
}

export function siteKeyForHost(hostname) {
  if (typeof hostname !== 'string') return null;
  const host = hostname.toLowerCase();
  for (const id of SITE_IDS) {
    if (SITES[id].hostnames.includes(host)) return id;
  }
  return null;
}

export function isAllowedCoinafriqueHost(hostname) {
  return siteKeyForHost(hostname) !== null;
}

/**
 * 校验 CoinAfrique 网址：只允许 17 个国家子域，http(s)，无凭据/端口。
 * 返回 { siteKey, config, url, kind }；kind='annonce' 表示车辆详情页，其余按列表页处理。
 */
export function parseCoinafriqueUrl(raw) {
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
  const siteKey = siteKeyForHost(url.hostname);
  if (!siteKey) {
    throw new ParamError(
      'url_not_allowed',
      `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`,
    );
  }
  const kind = /^\/annonce\/voitures\/[^/]+-\d+\/?$/i.test(url.pathname) ? 'annonce' : 'listing';
  return { siteKey, config: SITES[siteKey], url: url.href, kind };
}

function normalizeSites(input) {
  if (input === undefined || input === null) return [...DEFAULT_SITES];
  let list;
  if (typeof input === 'string') list = input.split(',').map((item) => item.trim()).filter(Boolean);
  else if (Array.isArray(input)) list = input;
  else throw new ParamError('invalid_params', 'sites must be an array of site ids');
  if (list.length === 0) return [...DEFAULT_SITES];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new ParamError('invalid_params', 'sites entries must be non-empty strings');
    }
    const key = raw.trim().toLowerCase();
    if (!SITES[key]) {
      throw new ParamError('invalid_params', `unknown site: ${raw}（可选：${SITE_IDS.join(', ')}）`);
    }
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * 参数归一：
 *   sites       数组，默认 13 个实测可访问国家站（含 urls 且未传 sites 时只采 urls 涉及的站）
 *   urls        可选：覆盖默认列表页 / 详情页；按主机归属到对应国家站，最多 30 个
 *   maxItems    每个站点最多采集条数，默认 20，1..200
 *   maxPages    每个站点最多翻页数，默认 1，1..20（列表页 ?page=N）
 *   headless    保留兼容参数，默认 true（纯 HTTP SSR 抓取，不启动浏览器）
 *   timeoutMs   执行预算，默认 180000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.sites !== undefined && input.sites !== null && !Array.isArray(input.sites) && typeof input.sites !== 'string') {
    throw new ParamError('invalid_params', 'sites must be an array');
  }
  const explicitSites = input.sites !== undefined && input.sites !== null && !(Array.isArray(input.sites) && input.sites.length === 0);
  const selectedSites = normalizeSites(input.sites);

  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }

  const urlMap = new Map();
  const urlKinds = new Map();
  const urlSiteKeys = [];
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) {
      throw new ParamError('invalid_params', 'urls must be an array of URLs');
    }
    if (input.urls.length > MAX_URLS) {
      throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    }
    for (const rawUrl of input.urls) {
      const parsed = parseCoinafriqueUrl(rawUrl);
      if (explicitSites && !selectedSites.includes(parsed.siteKey)) {
        throw new ParamError(
          'invalid_params',
          `url belongs to ${parsed.siteKey}, which is not in sites (${selectedSites.join(', ')})`,
        );
      }
      const list = urlMap.get(parsed.siteKey) ?? [];
      if (!list.includes(parsed.url)) list.push(parsed.url);
      urlMap.set(parsed.siteKey, list);
      urlKinds.set(parsed.url, parsed.kind);
      if (!urlSiteKeys.includes(parsed.siteKey)) urlSiteKeys.push(parsed.siteKey);
    }
  }

  const targetKeys = (!explicitSites && urlSiteKeys.length > 0) ? urlSiteKeys : selectedSites;
  const targets = targetKeys.map((key) => {
    const urls = urlMap.get(key)?.length ? urlMap.get(key) : [SITES[key].defaultUrl];
    return {
      key,
      siteId: SITES[key].siteId,
      urls: urls.map((url) => ({ url, kind: urlKinds.get(url) ?? (url === SITES[key].defaultUrl ? 'listing' : parseCoinafriqueUrl(url).kind) })),
    };
  });

  return {
    sites: targetKeys,
    targets,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
  };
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

function stripTagsKeepBreaks(value) {
  const withBreaks = String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  return decodeEntities(withBreaks)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

const titleTag = (html) => {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? stripTags(m[1]) : '';
};

const BLOCKED_RE = /just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard|captcha|access denied/i;
const RATE_LIMIT_RE = /too many requests|rate limit|trop de (?:requ[êe]tes|demandes)|trop rapidement/i;
const EMPTY_RE = /aucune annonce|aucun r[ée]sultat|0 annonce|il n['’]y a pas d['’]annonce|pas de r[ée]sultat|aucun v[ée]hicule/i;

export function detectBlocked(html) {
  const title = titleTag(html);
  if (BLOCKED_RE.test(title)) return true;
  const head = stripTags(String(html).slice(0, 6000));
  return BLOCKED_RE.test(head);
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
];

const MODEL_STOP_WORDS = new Set([
  'for', 'sale', 'selling', 'sell', 'buy', 'buying', 'wanted', 'want', 'need', 'needed',
  'urgent', 'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap',
  'clean', 'neat', 'registered', 'tokunbo', 'foreign', 'accident', 'free', 'direct',
  'owner', 'firstbody', 'first', 'body', 'with', 'and', 'in', 'at', 'on', 'to', 'from', 'of',
  'the', 'a', 'an', 'only', 'full', 'low', 'mileage', 'automatic', 'manual', 'petrol', 'diesel',
  'leather', 'papers', 'custom', 'duty', 'cleared', 'car', 'cars', 'vehicle', 'vehicles',
  'suv', 'sedan', 'available', 'now', 'new', 'used', 'black', 'white', 'silver', 'grey', 'gray',
  'red', 'blue', 'green', 'yellow', 'brown', 'gold', 'orange', 'beige', 'ash', 'wine',
  'like', 'brand', 'very', 'hot', 'fresh', 'occasion', 'neuve', 'neuf', 'usado', 'usada',
  'vends', 'vendre', 'vendu', 'recherche', 'cherche', 'achat', 'achete', 'acheter', 'bonne',
  'affaire', 'tres', 'très', 'belle', 'beau', 'etat', 'état', 'parfait', 'excellent', 'climatise',
  'climatisée', 'climatisé', 'essence', 'gasoil', 'gazole', 'boite', 'boîte', 'manuelle', 'automatique',
  'annee', 'année', 'km', 'kms', 'cout', 'coût', 'prix', 'usd', 'xof', 'xaf', 'cdf', 'gnf', 'mga',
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
  ['XOF', /\bxof\b/i],
  ['XAF', /\bxaf\b/i],
  ['CDF', /\bcdf\b|\bfc\b|\bfrancs?\s+congolais\b/i],
  ['GNF', /\bgnf\b|\bfg\b|\bfrancs?\s+guin[ée]ens?\b/i],
  ['MGA', /\bmga\b|\bariary\b/i],
  ['RWF', /\brwf\b|\bfrw\b/i],
  ['MRU', /\bmru\b|\bouguiya\b/i],
  ['USD', /\busd\b|\bus\s?\$|\$|\bdollars?\b/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
];

function detectPriceCurrency(text, defaultCurrency) {
  const lower = String(text).toLowerCase();
  for (const [currency, re] of PRICE_CURRENCY_TOKENS) {
    if (re.test(lower)) return currency;
  }
  if (/\bfcfa\b|\bcfa\b/i.test(lower)) {
    if (defaultCurrency === 'XAF' || defaultCurrency === 'XOF') return defaultCurrency;
    return 'XOF';
  }
  return defaultCurrency ?? null;
}

/**
 * 解析价格文本为 { amount, currency }：
 *   "10 000 000 CFA"（按站点默认 XOF/XAF）/ "70 000 000 GNF" / "102 500 000 MGA" /
 *   "4 000 USD" / "1 600 000 FC" / "Contacter le vendeur"（无数字 → null）。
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
    .replace(/xof|xaf|fcfa|cfa|cdf|\bfc\b|gnf|\bfg\b|mga|\bar\b|ariary|rwf|frw|\bmru\b|\bum\b|usd|\bus\s?\$|\$|dollars?|€|\beur\b|euros?/g, ' ')
    .replace(/\bthousand\b|\bmille\b/g, 'k')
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
  jan: 0, january: 0, janvier: 0, janv: 0, janeiro: 0,
  feb: 1, february: 1, fevrier: 1, février: 1, fevr: 1, fev: 1, fevereiro: 1,
  mar: 2, march: 2, mars: 2, marco: 2, março: 2,
  apr: 3, april: 3, avril: 3, avr: 3, abril: 3,
  may: 4, mai: 4, maio: 4,
  jun: 5, june: 5, juin: 5, junho: 5,
  jul: 6, july: 6, juillet: 6, juil: 6, julho: 6,
  aug: 7, august: 7, aout: 7, août: 7, agosto: 7,
  sep: 8, sept: 8, september: 8, septembre: 8, setembro: 8,
  oct: 9, october: 9, octobre: 9, outubro: 9,
  nov: 10, november: 10, novembre: 10, novembro: 10,
  dec: 11, december: 11, decembre: 11, décembre: 11, déc: 11, dezembro: 11,
});

const UNIT_MS = Object.freeze({
  second: 1000, seconds: 1000, sec: 1000, secs: 1000, seconde: 1000, secondes: 1000, segundo: 1000, segundos: 1000,
  minute: 60000, minutes: 60000, min: 60000, mins: 60000, minutos: 60000,
  hour: 3600000, hours: 3600000, heure: 3600000, heures: 3600000, h: 3600000, hora: 3600000, horas: 3600000,
  day: 86400000, days: 86400000, jour: 86400000, jours: 86400000, dia: 86400000, dias: 86400000,
  week: 604800000, weeks: 604800000, semaine: 604800000, semaines: 604800000, semana: 604800000, semanas: 604800000,
  month: 2592000000, months: 2592000000, mois: 2592000000, mês: 2592000000, mes: 2592000000,
  year: 31536000000, years: 31536000000, an: 31536000000, ans: 31536000000, année: 31536000000, années: 31536000000,
});

function unitMsOf(unit) {
  if (!unit) return null;
  return UNIT_MS[unit] ?? UNIT_MS[unit.replace(/s$/, '')] ?? null;
}

function isoOrNull(date) {
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * 把 CoinAfrique 时间文本归一成 ISO：
 *   "8 minutes" / "2 heures" / "3 jours" / "il y a 5 minutes" / "hier" /
 *   "à l'instant" / "14 Dec 2026" / "19 déc. 2026"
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
    const parsed = Date.parse(text.replace(' ', 'T'));
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (/^(just now|now|today|agora|hoje|aujourd'hui|à l'instant|a l'instant|maintenant|instant)$/i.test(text)) {
    return new Date(nowMs).toISOString();
  }
  if (/^(yesterday|hier|ontem)\b/i.test(text)) {
    const time = lower.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/);
    const base = new Date(nowMs - 86400000);
    if (time) {
      let hour = Number(time[1]);
      if (time[3] === 'pm' && hour < 12) hour += 12;
      if (time[3] === 'am' && hour === 12) hour = 0;
      base.setUTCHours(hour, Number(time[2]), 0, 0);
    }
    return base.toISOString();
  }

  const relEn = lower.match(/^(\d+)\s*([a-zà-ÿ]+)\s*(?:ago|atrás|atras)\b/);
  if (relEn) {
    const unitMs = unitMsOf(relEn[2]);
    if (unitMs) return new Date(nowMs - Number(relEn[1]) * unitMs).toISOString();
  }
  const relFr = lower.match(/^(\d+)\s*([a-zà-ÿ]+)\s*il y a\b/);
  if (relFr) {
    const unitMs = unitMsOf(relFr[2]);
    if (unitMs) return new Date(nowMs - Number(relFr[1]) * unitMs).toISOString();
  }
  const bare = lower.match(/^(\d+)\s*([a-zà-ÿ]+)$/);
  if (bare) {
    const unitMs = unitMsOf(bare[2]);
    if (unitMs) return new Date(nowMs - Number(bare[1]) * unitMs).toISOString();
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
// 列表页 / 详情页解析（纯字符串）
// ---------------------------------------------------------------------------

const LISTING_URL_RE = /\/annonce\/voitures\/[a-z0-9][a-z0-9-]*-(\d+)\/?$/i;

function normalizeListingUrl(raw, origin) {
  if (typeof raw !== 'string' || raw.trim() === '') return { url: null, adId: null };
  let url;
  try {
    url = new URL(raw.trim(), origin);
  } catch {
    return { url: null, adId: null };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { url: null, adId: null };
  if (url.hostname.toLowerCase() !== new URL(origin).hostname) return { url: null, adId: null };
  const m = LISTING_URL_RE.exec(url.pathname);
  if (!m) return { url: null, adId: null };
  return { url: `${origin}${url.pathname}`, adId: m[1] };
}

function normalizeProfileUrl(raw, origin) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const url = new URL(raw.trim(), origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.hostname.toLowerCase() !== new URL(origin).hostname) return null;
    return url.href;
  } catch {
    return null;
  }
}

function parseCardBlock(block, origin) {
  const hrefMatch = /href="(\/annonce\/voitures\/[^"]+)"/i.exec(block);
  if (!hrefMatch) return null;
  const { url, adId: urlId } = normalizeListingUrl(decodeEntities(hrefMatch[1]), origin);
  if (!url) return null;

  const idMatch = /data-post-id="(\d+)"/.exec(block);
  const titleAttr = /data-ad-title="([^"]*)"/.exec(block);
  const descMatch = /<p class="ad__card-description">([\s\S]*?)<\/p>/i.exec(block);
  const title = cleanText(titleAttr ? decodeEntities(titleAttr[1]) : descMatch ? stripTags(descMatch[1]) : null);

  const priceBlock = /<p class="ad__card-price">([\s\S]*?)<\/p>/i.exec(block);
  const priceText = cleanText(priceBlock ? stripTags(priceBlock[1]) : null);
  const priceAttr = /data-ad-price="([\d.,]+)"/.exec(block);

  const locBlock = /<p class="ad__card-location">([\s\S]*?)<\/p>/i.exec(block);
  const location = cleanText(locBlock ? stripTags(locBlock[1].replace(/<i[^>]*>[\s\S]*?<\/i>/gi, ' ')) : null);

  const sellerNameMatch = /<p class="title">([\s\S]*?)<\/p>/i.exec(block);
  const sellerUrlMatch = /href="(\/profil\/[^"]+)"/i.exec(block);

  const timeSpans = /<span class="time">(\d+)<\/span>\s*<span>([^<]*)<\/span>/i.exec(block);
  const timeBlock = /<div class="card-title ad__card-timesince">([\s\S]*?)<\/div>/i.exec(block);
  const postedAtText = timeSpans
    ? cleanText(`${timeSpans[1]} ${decodeEntities(timeSpans[2])}`)
    : cleanText(timeBlock ? stripTags(timeBlock[1].replace(/<i[^>]*>[\s\S]*?<\/i>/gi, ' ')) : null);

  const imgMatch = /<img[^>]+class="ad__card-img"[^>]*src="([^"]+)"|<img[^>]+src="([^"]+)"[^>]*class="ad__card-img"/i.exec(block);

  return {
    url,
    adId: idMatch ? idMatch[1] : urlId,
    title,
    priceText,
    priceAttr: priceAttr ? priceAttr[1] : null,
    location,
    sellerName: cleanText(sellerNameMatch ? stripTags(sellerNameMatch[1]) : null),
    sellerUrl: normalizeProfileUrl(sellerUrlMatch ? sellerUrlMatch[1] : null, origin),
    postedAtText,
    imageUrl: imgMatch ? cleanText(decodeEntities(imgMatch[1] ?? imgMatch[2])) : null,
    description: null,
    source: 'listing',
  };
}

/**
 * 解析 CoinAfrique 列表页 HTML（card ad__card 卡片）。
 * 返回 { cards, blocked, rateLimited, emptyHint, hasListingDom }。
 */
export function parseListingHtml(html, config = {}) {
  const origin = config.origin ?? (config.key ? SITES[config.key]?.origin : null) ?? 'https://ci.coinafrique.com';
  const source = typeof html === 'string' ? html : '';
  const blocked = detectBlocked(source);
  const rateLimited = detectRateLimited(source);
  const textPreview = stripTags(source.slice(0, 60000));
  const emptyHint = EMPTY_RE.test(textPreview);
  const hasListingDom = /class="[^"]*adcard__listing/.test(source) || /class="card ad__card\b/.test(source);

  const cards = [];
  const seen = new Set();
  const parts = source.split(/<div class="card ad__card\b/);
  for (let i = 1; i < parts.length; i += 1) {
    const card = parseCardBlock(parts[i], origin);
    if (!card || seen.has(card.url)) continue;
    seen.add(card.url);
    cards.push(card);
  }
  return { cards, blocked, rateLimited, emptyHint, hasListingDom };
}

function parseCharacteristics(block) {
  const out = {};
  const re = /<span(?: class="label")?>([^<]+)<\/span>\s*<span class="qt">([^<]+)<\/span>/gi;
  let m;
  while ((m = re.exec(block)) !== null) {
    const label = stripTags(m[1]).toLowerCase();
    const value = stripTags(m[2]);
    if (!value) continue;
    if (/constructeur|marque|brand/.test(label)) out.brand = value;
    else if (/mod[èe]le|model/.test(label)) out.model = value;
    else if (/kilom|mileage/.test(label)) out.mileage = value;
    else if (/transmission|bo[îi]te/.test(label)) out.transmission = value;
    else if (/carburant|fuel/.test(label)) out.fuel = value;
    else if (/ann[ée]e|year/.test(label)) out.year = value;
  }
  return out;
}

/**
 * 解析 CoinAfrique 车辆详情页 HTML（/annonce/voitures/{slug}-{id}）。
 * 返回 { card, blocked, rateLimited, hasDetailDom }。
 */
export function parseDetailHtml(html, options = {}) {
  const config = options.config ?? {};
  const origin = config.origin ?? (config.key ? SITES[config.key]?.origin : null) ?? 'https://ci.coinafrique.com';
  const source = typeof html === 'string' ? html : '';
  const blocked = detectBlocked(source);
  const rateLimited = detectRateLimited(source);
  const { url, adId } = normalizeListingUrl(options.url ?? '', origin);
  const hasDetailDom = /class="ad__info__box|class="details-characteristics|class="title title-ad/i.test(source);

  const titleMatch = /<h1 class="title title-ad[^"]*">([\s\S]*?)<\/h1>/i.exec(source);
  const title = cleanText(titleMatch ? stripTags(titleMatch[1]) : null);

  const priceMatch = /<p class="price">([\s\S]*?)<\/p>/i.exec(source);
  const priceText = cleanText(priceMatch ? stripTags(priceMatch[1]) : null);

  const timeMatch = /<i class="ion-android-time[^"]*"><\/i>\s*<span>([\s\S]*?)<\/span>/i.exec(source);
  const postedAtText = cleanText(timeMatch ? stripTags(timeMatch[1]) : null);

  const addressMatch = /<span[^>]+class="valign-wrapper"[^>]+data-address="([^"]*)"/i.exec(source);
  const location = cleanText(addressMatch ? decodeEntities(addressMatch[1]) : null);

  const charsBlock = /<div class="details-characteristics">([\s\S]*?)<\/div>/i.exec(source);
  const chars = parseCharacteristics(charsBlock ? charsBlock[1] : '');
  const explicitYear = chars.year && /^(19[7-9]\d|20[0-2]\d)$/.test(chars.year) ? Number(chars.year) : null;

  const descBlock = /<div class="ad__info__box ad__info__box-descriptions">([\s\S]*?)<\/div>/i.exec(source);
  let description = null;
  if (descBlock) {
    const inner = descBlock[1].replace(/<p class="title">[\s\S]*?<\/p>/i, ' ');
    description = cleanMultiline(inner);
  }

  const sellerNameMatch = /<p class="username"><a[^>]*href="\/profil\/[^"]*"[^>]*>([\s\S]*?)<\/a><\/p>/i.exec(source);
  const sellerUrlMatch = /href="(\/profil\/[^"]+)"/i.exec(source);

  const images = [];
  const imgRe = /background-image:url\(([^)]+)\)/gi;
  let im;
  while ((im = imgRe.exec(source)) !== null) {
    const img = im[1].replace(/^['"]|['"]$/g, '').trim();
    if (img && !images.includes(img)) images.push(img);
  }

  const card = {
    url,
    adId: adId ?? null,
    title,
    priceText,
    priceAttr: null,
    location,
    sellerName: cleanText(sellerNameMatch ? stripTags(sellerNameMatch[1]) : null),
    sellerUrl: normalizeProfileUrl(sellerUrlMatch ? decodeEntities(sellerUrlMatch[1]) : null, origin),
    postedAtText,
    imageUrl: images[0] ?? null,
    images,
    description,
    concreteBrand: chars.brand ?? null,
    concreteModel: chars.model ?? null,
    year: explicitYear,
    mileage: chars.mileage ?? null,
    transmission: chars.transmission ?? null,
    fuel: chars.fuel ?? null,
    source: 'detail',
  };
  return { card, blocked, rateLimited, hasDetailDom };
}

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

function cleanMultiline(value) {
  if (value === null || value === undefined) return null;
  const text = stripTagsKeepBreaks(value);
  return text === '' ? null : text;
}

// ---------------------------------------------------------------------------
// 统一 item / 结果
// ---------------------------------------------------------------------------

export function detectCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\b(brand[\s-]?new|neuf|neuve|neufs|zero[\s-]?km|0[\s-]?km)\b/i.test(text)) return 'new';
  if (/\b(used|occasion|occasions|second[\s-]?hand|pre[\s-]?owned)\b|d'occasion/i.test(text)) return 'used';
  return null;
}

export function inferRelationType(text) {
  if (typeof text === 'string' && text.trim() !== '') {
    if (/\b(procurement|wholesale|bulk|fleet\s+order|container\s+order)\b|\ben\s+gros\b|\bfournisseur\b|\bimport(?:ation)?\s+(?:en\s+)?gros\b/i.test(text)) {
      return { relationType: 'procurement', confidence: 0.7 };
    }
    if (/\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|seeking)\b|\b(recherche|achat|acheter|ach[èe]te|cherche(?:z)?)\b/i.test(text)) {
      return { relationType: 'buy', confidence: 0.7 };
    }
  }
  return { relationType: 'sell', confidence: 0.75 };
}

/**
 * 单条卡片/详情 → 统一市场信号 item（site = "coinafrique"）。
 */
export function toCoinafriqueItem(card, config) {
  const raw = card && typeof card === 'object' ? card : {};
  const site = config?.key ? SITES[config.key] ?? config : config;
  const origin = site?.origin ?? 'https://ci.coinafrique.com';
  const normalized = normalizeListingUrl(raw.url ?? '', origin);
  const url = normalized.url;
  const title = cleanText(raw.title);
  const description = raw.description ? cleanMultiline(raw.description) : null;
  const price = raw.priceText
    ? parsePriceText(raw.priceText, { defaultCurrency: site.currency })
    : raw.priceAttr
      ? parsePriceText(String(raw.priceAttr), { defaultCurrency: site.currency })
      : { amount: null, currency: null };
  const vehicle = parseVehicleFields(title ?? '');
  const explicitYear = Number.isFinite(Number(raw.year)) && Number(raw.year) >= 1970 && Number(raw.year) <= 2027
    ? Math.trunc(Number(raw.year))
    : null;
  const combinedText = [title, description].filter(Boolean).join('\n');
  const relation = inferRelationType(combinedText);
  const condition = detectCondition(combinedText);

  return {
    site: SIGNAL_SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(raw.postedAtText),
    authorName: cleanText(raw.sellerName),
    authorUrl: raw.sellerUrl ? normalizeProfileUrl(raw.sellerUrl, origin) : null,
    countryCode: site.countryCode,
    language: site.lang,
    text: description ?? title,
    title,
    brand: cleanText(raw.concreteBrand) ?? vehicle.brand,
    model: cleanText(raw.concreteModel) ?? vehicle.model,
    year: explicitYear ?? vehicle.year,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url,
    raw: {
      site: site.key,
      domain: site.domain,
      adId: raw.adId ?? normalized.adId,
      location: cleanText(raw.location),
      mileage: cleanText(raw.mileage),
      transmission: cleanText(raw.transmission),
      fuel: cleanText(raw.fuel),
      priceText: cleanText(raw.priceText),
      postedAtText: cleanText(raw.postedAtText),
      imageUrl: cleanText(raw.imageUrl),
      detailFetched: raw.source === 'detail',
    },
  };
}

/** 输出形状：{ site:'coinafrique', items, count, perSite }。 */
export function buildCoinafriqueResult(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const perSite = (Array.isArray(input.perSite) ? input.perSite : []).map((entry) => ({
    site: entry?.site ?? null,
    siteKey: entry?.siteKey ?? null,
    domain: entry?.domain ?? null,
    countryCode: entry?.countryCode ?? null,
    language: entry?.language ?? null,
    currency: entry?.currency ?? null,
    url: entry?.url ?? null,
    count: Number.isFinite(Number(entry?.count)) ? Math.max(0, Math.trunc(Number(entry.count))) : 0,
    status: entry?.status ?? 'ok',
    ...(entry?.error ? { error: { code: entry.error.code ?? 'unknown', message: entry.error.message ?? '' } } : {}),
  }));
  return {
    site: SIGNAL_SITE_ROOT,
    items,
    count: items.length,
    perSite,
  };
}
