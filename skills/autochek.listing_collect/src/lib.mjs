// autochek.listing_collect 的纯函数：
//   - SITES 6 个左舵国家站配置（ng/gh/ci 在线；sn/ma/eg 预留，实测 302 到 /welcome）
//   - parseAutochekUrl / normalizeParams（url、urls、sites、maxItems、maxPages 等）
//   - extractNextData / parseAutochekNextData / parseProductJsonLd（__NEXT_DATA__ + 详情 JSON-LD 兜底）
//   - parseVehicleFields / parsePriceText / parsePostedAt / detectCondition / inferRelationType
//   - toAutochekItem / applyDetailToItem / buildAutochekResult：统一市场信号 items[]
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'autochek.listing_collect';
export const SIGNAL_SITE_ROOT = 'autochek';
export const DEFAULT_ACCOUNT_REF = 'autochek-main';
export const ALLOWED_HOSTS = Object.freeze(['autochek.africa', 'www.autochek.africa']);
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

// active=false：2026-12-30 实测 /sn /ma /eg 均重定向到 /welcome（暂无车源），
// 可在 urls/sites 显式指定，届时会明确报 selector_timeout，而不是默认跑空。
const SITE_DEFS = [
  { key: 'ng', countryCode: 'NG', currency: 'NGN', lang: 'en', name: 'Nigeria', path: '/ng/cars-for-sale', active: true },
  { key: 'gh', countryCode: 'GH', currency: 'GHS', lang: 'en', name: 'Ghana', path: '/gh/cars-for-sale', active: true },
  { key: 'ci', countryCode: 'CI', currency: 'XOF', lang: 'fr', name: 'Côte d’Ivoire', path: '/ci/cars-for-sale', active: true },
  { key: 'sn', countryCode: 'SN', currency: 'XOF', lang: 'fr', name: 'Senegal', path: '/sn/cars-for-sale', active: false },
  { key: 'ma', countryCode: 'MA', currency: 'MAD', lang: 'fr', name: 'Morocco', path: '/ma/cars-for-sale', active: false },
  { key: 'eg', countryCode: 'EG', currency: 'EGP', lang: 'ar', name: 'Egypt', path: '/eg/cars-for-sale', active: false },
];

const ORIGIN = 'https://www.autochek.africa';

function freezeSite(def) {
  return Object.freeze({
    ...def,
    siteId: SIGNAL_SITE_ROOT,
    origin: ORIGIN,
    hostnames: ALLOWED_HOSTS,
    accountRef: DEFAULT_ACCOUNT_REF,
    defaultUrl: `${ORIGIN}${def.path}`,
  });
}

export const SITES = Object.freeze(Object.fromEntries(SITE_DEFS.map((def) => [def.key, freezeSite(def)])));
export const SITE_KEYS = Object.freeze(Object.keys(SITES));
export const ACTIVE_SITE_KEYS = Object.freeze(SITE_DEFS.filter((def) => def.active).map((def) => def.key));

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

function textOrNull(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

function toIntOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.trunc(num);
}

function normalizeHost(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
}

export function isAllowedAutochekHost(hostname) {
  return ALLOWED_HOSTS.includes(normalizeHost(hostname));
}

export function getSiteConfig(key) {
  if (typeof key !== 'string') return null;
  return SITES[key.trim().toLowerCase()] ?? null;
}

export function siteKeyForHostOrPath(hostname, pathname) {
  if (!isAllowedAutochekHost(hostname)) return null;
  const first = String(pathname || '').split('/').filter(Boolean)[0];
  const key = typeof first === 'string' ? first.toLowerCase() : '';
  return SITES[key] ? key : null;
}

/**
 * 校验 Autochek 网址：只允许 autochek.africa / www.autochek.africa 的 `/<国家>/...` 页面
 * （国家限 ng/gh/ci/sn/ma/eg 六个左舵站；ug/ke 等右舵站拒绝），http(s)，无凭据/端口。
 */
export function parseAutochekUrl(raw) {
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
  if (!isAllowedAutochekHost(url.hostname)) {
    throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`);
  }
  const first = url.pathname.split('/').filter(Boolean)[0];
  const siteKey = typeof first === 'string' ? first.toLowerCase() : '';
  if (!SITES[siteKey]) {
    throw new ParamError(
      'url_not_allowed',
      `path must start with a left-hand-drive country code (${SITE_KEYS.join(', ')}): ${url.pathname}`,
    );
  }
  // 规范化到 www + https，避免 autochek.africa 无 www 的重复主机。
  const normalized = new URL(url.href);
  normalized.protocol = 'https:';
  normalized.hostname = 'www.autochek.africa';
  return { siteKey, config: SITES[siteKey], url: normalized.href };
}

function normalizeSites(input) {
  if (input === undefined || input === null) return [...ACTIVE_SITE_KEYS];
  let list;
  if (typeof input === 'string') list = input.split(',').map((item) => item.trim()).filter(Boolean);
  else if (Array.isArray(input)) list = input;
  else throw new ParamError('invalid_params', 'sites must be an array of site ids');
  if (list.length === 0) return [...ACTIVE_SITE_KEYS];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new ParamError('invalid_params', 'sites entries must be non-empty strings');
    }
    const key = raw.trim().toLowerCase();
    if (!SITES[key]) {
      throw new ParamError('invalid_params', `unknown site: ${raw}（可选：${SITE_KEYS.join(', ')}）`);
    }
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * 参数归一：
 *   url / urls        可选；不提供时按 sites（默认 ng,gh,ci）抓默认列表页
 *   sites             数组，默认 ['ng','gh','ci']；显式提供 urls 且未传 sites 时按 urls 归属
 *   maxItems          默认 20，1..200（全部目标合计）
 *   maxPages          默认 1，1..20（每个目标按 ?page_number=N 翻页）
 *   detailFallback    默认 true：列表缺 field 时用详情页 Product JSON-LD 兜底
 *   headless          默认 true（仅反爬回退浏览器时使用）
 *   timeoutMs         默认 120000，5000..600000
 *   accountRef        默认 autochek-main
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.sites !== undefined && input.sites !== null && !Array.isArray(input.sites) && typeof input.sites !== 'string') {
    throw new ParamError('invalid_params', 'sites must be an array');
  }
  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  if (input.detailFallback !== undefined && typeof input.detailFallback !== 'boolean') {
    throw new ParamError('invalid_params', 'detailFallback must be a boolean');
  }
  if (input.accountRef !== undefined && (typeof input.accountRef !== 'string' || input.accountRef.trim() === '')) {
    throw new ParamError('invalid_params', 'accountRef must be a non-empty string');
  }

  const explicitSites = input.sites !== undefined && input.sites !== null;
  const selectedSites = normalizeSites(input.sites);

  const urlMap = new Map();
  const urlSiteKeys = [];
  const addUrl = (rawUrl) => {
    const parsed = parseAutochekUrl(rawUrl);
    if (explicitSites && !selectedSites.includes(parsed.siteKey)) {
      throw new ParamError('invalid_params', `url belongs to ${parsed.siteKey}, which is not in sites (${selectedSites.join(', ')})`);
    }
    const list = urlMap.get(parsed.siteKey) ?? [];
    if (!list.includes(parsed.url)) list.push(parsed.url);
    urlMap.set(parsed.siteKey, list);
    if (!urlSiteKeys.includes(parsed.siteKey)) urlSiteKeys.push(parsed.siteKey);
  };

  if (input.url !== undefined && input.url !== null) addUrl(input.url);
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) {
      throw new ParamError('invalid_params', 'urls must be an array of URLs');
    }
    if (input.urls.length > MAX_URLS) {
      throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    }
    for (const rawUrl of input.urls) addUrl(rawUrl);
  }

  const targetSiteKeys = (!explicitSites && urlSiteKeys.length > 0) ? urlSiteKeys : selectedSites;
  const targets = targetSiteKeys.map((key) => ({
    key,
    siteId: SIGNAL_SITE_ROOT,
    accountRef: typeof input.accountRef === 'string' ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF,
    urls: urlMap.get(key)?.length ? urlMap.get(key) : [SITES[key].defaultUrl],
  }));

  return {
    sites: targetSiteKeys,
    targets,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    detailFallback: input.detailFallback === undefined ? true : input.detailFallback,
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    accountRef: typeof input.accountRef === 'string' ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF,
  };
}

// ---------------------------------------------------------------------------
// 页面数据抽取
// ---------------------------------------------------------------------------

/** 从列表页 HTML 取 __NEXT_DATA__ JSON：找不到返回 null，JSON 损坏返回 undefined。 */
export function extractNextData(html) {
  if (typeof html !== 'string' || html === '') return null;
  const match = html.match(/<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return undefined;
  }
}

/** 把 Next.js 页面数据归一成 { cars, total, currentPage, pageSize, currency, language, countryCode }。 */
export function parseAutochekNextData(nextData) {
  const pageProps = nextData?.props?.pageProps;
  if (!pageProps || typeof pageProps !== 'object') return null;
  const cars = pageProps.cars;
  const result = Array.isArray(cars?.result) ? cars.result : (Array.isArray(cars) ? cars : null);
  if (!result) return null;
  const pagination = (cars && typeof cars.pagination === 'object' && cars.pagination) || {};
  const locale = (pageProps.locale && typeof pageProps.locale === 'object') ? pageProps.locale : {};
  const defaultLang = Array.isArray(locale.languages)
    ? locale.languages.find((item) => item && item.default) ?? locale.languages[0]
    : null;
  return {
    cars: result,
    total: toIntOrNull(pagination.total),
    currentPage: toIntOrNull(pagination.currentPage),
    pageSize: toIntOrNull(pagination.pageSize),
    currency: textOrNull(locale.currency?.code)?.toUpperCase() ?? null,
    language: textOrNull(defaultLang?.symbol)?.toLowerCase() ?? null,
    countryCode: textOrNull(locale.symbol)?.toUpperCase() ?? null,
    pageUrl: textOrNull(pageProps.url),
  };
}

/** 详情页 JSON-LD Product → { name, brand, model, year, description, price, currency, url }。 */
export function parseProductJsonLd(html) {
  if (typeof html !== 'string' || html === '') return null;
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    let data;
    try {
      data = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const nodes = Array.isArray(data) ? data : (Array.isArray(data?.['@graph']) ? data['@graph'] : [data]);
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const type = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
      if (!type.some((t) => String(t || '').toLowerCase() === 'product')) continue;
      const name = textOrNull(node.name);
      const yearFromSkuOrName = name?.match(/\b(19[7-9]\d|20[0-2]\d)\b/)?.[1];
      const offer = Array.isArray(node.offers) ? node.offers[0] : node.offers;
      const priceNum = offer && typeof offer === 'object' ? Number(offer.price) : NaN;
      const brandName = typeof node.brand === 'string' ? node.brand : node.brand?.name;
      return {
        name,
        brand: textOrNull(brandName),
        model: textOrNull(node.model),
        year: yearFromSkuOrName ? Number(yearFromSkuOrName) : null,
        description: textOrNull(node.description),
        price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : null,
        currency: textOrNull(offer?.priceCurrency)?.toUpperCase() ?? null,
        url: textOrNull(node.offers?.url || node.url),
      };
    }
  }
  return null;
}

const CHALLENGE_RE = /just a moment|attention required|checking your browser|verify you are human|cf-browser-verification|cf-chl|challenge-platform|ddos-guard|pardon our interruption/i;

export function isChallengeHtml(html) {
  return typeof html === 'string' && CHALLENGE_RE.test(html);
}

// ---------------------------------------------------------------------------
// 价格 / 车型 / 时间解析
// ---------------------------------------------------------------------------

const BRAND_TABLE = [
  ['Toyota', ['toyota']],
  ['Lexus', ['lexus']],
  ['Honda', ['honda']],
  ['Mercedes-Benz', ['mercedes-benz', 'mercedes benz', 'mercedes', 'benz']],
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
  ['Land Rover', ['land rover', 'landrover', 'range rover']],
  ['Jeep', ['jeep']],
  ['Mazda', ['mazda']],
  ['Subaru', ['subaru']],
  ['Isuzu', ['isuzu']],
  ['Suzuki', ['suzuki']],
  ['Renault', ['renault']],
  ['Dacia', ['dacia']],
  ['Citroen', ['citroen', 'citroën']],
  ['Opel', ['opel']],
  ['Volvo', ['volvo']],
  ['Tesla', ['tesla']],
  ['Porsche', ['porsche']],
  ['Chery', ['chery']],
  ['Geely', ['geely']],
  ['BYD', ['byd']],
  ['Haval', ['haval']],
  ['Great Wall', ['great wall', 'gwm']],
  ['Changan', ['changan']],
  ['Jetour', ['jetour']],
  ['Omoda', ['omoda']],
  ['Jaecoo', ['jaecoo']],
  ['GAC', ['gac']],
  ['Dongfeng', ['dongfeng']],
  ['Jac', ['jac']],
  ['Sinotruk', ['sinotruk', 'howo']],
  ['Shacman', ['shacman']],
  ['FAW', ['faw']],
  ['Maxus', ['maxus']],
  ['Lifan', ['lifan']],
  ['Hongqi', ['hongqi']],
  ['Zeekr', ['zeekr']],
  ['Hino', ['hino']],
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
  'à', 'a', 'vendre', 'vend', 'vente', 'tres', 'très', 'propre', 'bonne', 'boite', 'boîte',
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

const PRICE_CURRENCY_TOKENS = [
  ['NGN', /₦|\bngn\b|\bnaira\b/i],
  ['GHS', /gh[₵c]|₵|\bghs\b|\bcedis?\b/i],
  ['XOF', /\bxof\b|\bcfaf?\b|\bcfa\b/i],
  ['MAD', /\bmad\b|\bdh\b|\bdirhams?\b/i],
  ['EGP', /\begp\b|\ble\b|\begp\b|\begyptian\s+pound\b/i],
  ['TND', /\btnd\b|\bdt\b|\bdinars?\s+tunisiens?\b/i],
  ['ETB', /\betb\b|\bbirr\b/i],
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
 * 解析价格文本为 { amount, currency }；数字直接取整（0 或负数 → null）。
 * 非数字（Contact Seller / Négociable / 空）→ amount=null。
 */
export function parsePriceText(raw, options = {}) {
  const defaultCurrency = options.defaultCurrency ?? null;
  if (raw === null || raw === undefined) return { amount: null, currency: null };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return { amount: null, currency: null };
    return { amount: raw, currency: defaultCurrency };
  }
  if (typeof raw !== 'string') return { amount: null, currency: null };
  const text = raw.trim();
  if (text === '' || !/\d/.test(text)) return { amount: null, currency: null };

  const currency = detectPriceCurrency(text, defaultCurrency);
  const cleaned = text
    .toLowerCase()
    .replace(/₦|ngn|naira|gh[₵c]|₵|ghs|cedis?|\bxof\b|cfaf|cfa|\bmad\b|dirhams?|\bdh\b|egp|tnd|\bdt\b|dinar?s?|etb|birr|usd|us\s?\$|\$|dollars?|€|\beur\b|euros?/g, ' ')
    .replace(/\bthousand\b|\bmille\b/g, 'k')
    .replace(/\bmillion\b|\bmillions?\b/g, 'm');

  const numMatch = cleaned.match(/\d[\d\s.,]*\s*(?:[km]\b)?/);
  if (!numMatch) return { amount: null, currency };
  let token = numMatch[0].trim();
  let multiplier = 1;
  const multMatch = token.match(/([km])\s*$/);
  if (multMatch) {
    multiplier = multMatch[1] === 'k' ? 1e3 : 1e6;
    token = token.slice(0, multMatch.index).trim();
  }
  token = token.replace(/\s+/g, '').replace(/[.,]+$/, '');
  if (token === '' || !/\d/.test(token)) return { amount: null, currency };

  const hasComma = token.includes(',');
  const hasDot = token.includes('.');
  let normalized;
  if (hasComma && hasDot) {
    normalized = token.lastIndexOf(',') > token.lastIndexOf('.')
      ? token.replace(/\./g, '').replace(/,/g, '.')
      : token.replace(/,/g, '');
  } else if (hasComma) {
    normalized = /^\d{1,3}(,\d{3})+$/.test(token) ? token.replace(/,/g, '') : token.replace(',', '.');
  } else if (hasDot) {
    normalized = /^\d{1,3}(\.\d{3})+$/.test(token) ? token.replace(/\./g, '') : token;
  } else {
    normalized = token;
  }
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) return { amount: null, currency };
  const amount = value * multiplier;
  if (!Number.isFinite(amount)) return { amount: null, currency };
  return { amount: Math.round(amount * 100) / 100, currency };
}

/** 发布时间：ISO 字符串 / epoch 毫秒 / epoch 秒 → ISO；无法解析返回 null。 */
export function parsePostedAt(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value >= 1e12 ? value : (value >= 1e9 ? value * 1000 : NaN);
    if (!Number.isFinite(ms)) return null;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  if (/^\d{10}$/.test(text)) return parsePostedAt(Number(text) * 1000);
  if (/^\d{13}$/.test(text)) return parsePostedAt(Number(text));
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function detectCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\b(brand[\s-]?new|new|neuf|neuve|zero[\s-]?km|0[\s-]?km)\b/i.test(text)) return 'new';
  if (/\b(used|occasion|tokunbo|foreign\s+used|second[\s-]?hand|pre[\s-]?owned|registered)\b/i.test(text)) return 'used';
  return null;
}

/** 列表页的 sellingCondition 字段（new / foreign / local / ...）→ 'new' | 'used' | null。 */
export function mapSellingCondition(value) {
  const text = textOrNull(value)?.toLowerCase();
  if (!text) return null;
  if (/^(new|brand[\s-]?new|brand_new)$/.test(text)) return 'new';
  if (/foreign|local|used|tokunbo|second|registered/.test(text)) return 'used';
  return null;
}

export function inferRelationType(text) {
  if (typeof text === 'string' && text.trim() !== '') {
    if (/\b(procurement|wholesale|bulk|fleet\s+order|container\s+order|import\s+order)\b|\ben\s+gros\b/i.test(text)) {
      return { relationType: 'procurement', confidence: 0.7 };
    }
    if (/\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|seeking|needed)\b|\b(recherche|achat|acheter|cherche)\b/i.test(text)) {
      return { relationType: 'buy', confidence: 0.7 };
    }
  }
  return { relationType: 'sell', confidence: 0.85 };
}

function slugify(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeItemUrl(rawUrl, config, car, brand, model) {
  const candidate = textOrNull(rawUrl);
  if (candidate) {
    try {
      const url = new URL(candidate);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        url.protocol = 'https:';
        if (url.hostname === 'autochek.africa' || url.hostname === 'www.autochek.africa') {
          url.hostname = 'www.autochek.africa';
        }
        return url.href;
      }
    } catch {
      // 非法 URL，走下方兜底。
    }
  }
  const id = textOrNull(car?.id);
  if (id) {
    const brandSlug = slugify(brand);
    const modelSlug = slugify(model);
    if (brandSlug && modelSlug) {
      return `${config.origin}${config.path}/${brandSlug}/${modelSlug}/${encodeURIComponent(id)}`;
    }
  }
  return null;
}

/**
 * 列表条目（pageProps.cars.result[i]）→ 统一市场信号 item。
 * opts: { pageUrl, pageCurrency, detail (parseProductJsonLd 结果，可选), total }
 */
export function toAutochekItem(car, config, opts = {}) {
  const rawCar = car && typeof car === 'object' ? car : {};
  const detail = opts.detail && typeof opts.detail === 'object' ? opts.detail : null;
  const title = textOrNull(rawCar.title) ?? textOrNull(detail?.name);
  const summary = textOrNull(rawCar.summary) ?? textOrNull(detail?.description);
  const vehicle = parseVehicleFields(title ?? '');
  const detailVehicle = parseVehicleFields([detail?.brand, detail?.model, detail?.name].filter(Boolean).join(' '));
  const brand = detail?.brand ?? vehicle.brand ?? detailVehicle.brand ?? null;
  const model = detail?.model ?? vehicle.model ?? detailVehicle.model ?? null;
  const shortTitle = textOrNull(rawCar.title) ?? (detail?.name ? detail.name.replace(/\s+-\s+(19|20)\d{2}$/, '') : null);
  const yearCandidate = toIntOrNull(rawCar.year) ?? vehicle.year ?? detail?.year ?? null;
  const year = yearCandidate !== null && yearCandidate >= 1970 && yearCandidate <= 2027 ? yearCandidate : null;

  const listPrice = typeof rawCar.marketplacePrice === 'number' && Number.isFinite(rawCar.marketplacePrice)
    ? rawCar.marketplacePrice
    : Number(rawCar.marketplacePrice);
  let price = null;
  let currency = null;
  if (Number.isFinite(listPrice) && listPrice > 0) {
    price = listPrice;
    currency = opts.pageCurrency ?? config.currency;
  } else if (detail?.price) {
    price = detail.price;
    currency = detail.currency ?? opts.pageCurrency ?? config.currency;
  }

  const url = normalizeItemUrl(rawCar.websiteUrl, config, rawCar, brand, model) ?? normalizeItemUrl(detail?.url, config, rawCar, brand, model);
  const combinedText = [title, summary].filter(Boolean).join(' ');
  const condition = mapSellingCondition(rawCar.sellingCondition)
    ?? detectCondition(combinedText)
    ?? null;
  const relation = inferRelationType(combinedText);

  return {
    site: SIGNAL_SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(rawCar.marketplaceVisibleDate),
    authorName: null,
    authorUrl: null,
    countryCode: config.countryCode,
    language: config.lang,
    text: summary ? `${shortTitle ?? ''}\n${summary}`.trim() : shortTitle,
    title: shortTitle,
    brand,
    model,
    year,
    price,
    currency: price === null ? null : currency,
    condition,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url ?? opts.pageUrl ?? null,
    raw: {
      site: config.key,
      id: textOrNull(rawCar.id),
      title: textOrNull(rawCar.title),
      year: toIntOrNull(rawCar.year),
      marketplacePrice: Number.isFinite(listPrice) ? listPrice : null,
      marketplaceOldPrice: Number.isFinite(Number(rawCar.marketplaceOldPrice)) ? Number(rawCar.marketplaceOldPrice) : null,
      sellingCondition: textOrNull(rawCar.sellingCondition),
      mileage: toIntOrNull(rawCar.mileage),
      mileageUnit: textOrNull(rawCar.mileageUnit),
      transmission: textOrNull(rawCar.transmission),
      fuelType: textOrNull(rawCar.fuelType),
      engineDisplacement: rawCar.engineDisplacement ?? null,
      summary,
      marketplaceVisibleDate: textOrNull(rawCar.marketplaceVisibleDate),
      websiteUrl: textOrNull(rawCar.websiteUrl),
      pageUrl: opts.pageUrl ?? null,
      totalCount: toIntOrNull(opts.total),
      resolvedFromDetail: Boolean(detail),
    },
  };
}

/** 详情页 Product JSON-LD 兜底：只补缺失字段，不覆盖已有值。 */
export function applyDetailToItem(item, detail) {
  if (!item || !detail) return item;
  const next = { ...item, raw: { ...(item.raw ?? {}), resolvedFromDetail: true } };
  if (!next.brand && detail.brand) next.brand = detail.brand;
  if (!next.model && detail.model) next.model = detail.model;
  if (next.year === null && detail.year) next.year = detail.year;
  if (next.price === null && detail.price) {
    next.price = detail.price;
    next.currency = detail.currency ?? next.currency;
  }
  if (!next.url && detail.url) {
    try {
      const url = new URL(detail.url);
      url.protocol = 'https:';
      url.hostname = 'www.autochek.africa';
      next.url = url.href;
      next.evidenceUrl = url.href;
    } catch {
      // 非法 URL 忽略。
    }
  }
  if (!next.title && detail.name) next.title = detail.name;
  return next;
}

/** 输出形状：{ site:'autochek', items, count, perSite }。 */
export function buildAutochekResult(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const perSite = (Array.isArray(input.perSite) ? input.perSite : []).map((entry) => ({
    site: SIGNAL_SITE_ROOT,
    siteKey: entry?.siteKey ?? null,
    countryCode: entry?.countryCode ?? null,
    language: entry?.language ?? null,
    currency: entry?.currency ?? null,
    url: entry?.url ?? null,
    count: Number.isFinite(Number(entry?.count)) ? Math.max(0, Math.trunc(Number(entry.count))) : 0,
    totalCount: Number.isFinite(Number(entry?.totalCount)) ? Math.max(0, Math.trunc(Number(entry.totalCount))) : null,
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
