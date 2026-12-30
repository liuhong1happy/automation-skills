// mekina.listing_collect 的纯函数：
//   - SITE 配置（mekina.net，埃塞俄比亚，ETB，en）
//   - parseMekinaUrl / normalizeParams / buildMekinaPageUrl（公开 API /api/cars/search）
//   - extractMekinaPage（兼容 cars/data/results 等常见响应外形）
//   - parseVehicleFields / parsePriceText / parsePostedAt / detectCondition / inferRelationType
//   - toMekinaItem / buildMekinaResult：统一市场信号 items[]
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'mekina.listing_collect';
export const SIGNAL_SITE_ROOT = 'mekina';
export const DEFAULT_ACCOUNT_REF = 'mekina-main';
export const ALLOWED_HOSTS = Object.freeze(['mekina.net', 'www.mekina.net']);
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

export const PAGE_SIZE = 20;
export const API_PATH = '/api/cars/search';

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

const ORIGIN = 'https://www.mekina.net';

export const SITE = Object.freeze({
  key: 'mekina',
  site: SIGNAL_SITE_ROOT,
  countryCode: 'ET',
  currency: 'ETB',
  language: 'en',
  origin: ORIGIN,
  hostnames: ALLOWED_HOSTS,
  apiPath: API_PATH,
  defaultApiUrl: `${ORIGIN}${API_PATH}?meta=1&page=1&pageSize=${PAGE_SIZE}&sortBy=default`,
  defaultPageUrl: `${ORIGIN}/cars/search`,
  accountRef: DEFAULT_ACCOUNT_REF,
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

export function isAllowedMekinaHost(hostname) {
  return ALLOWED_HOSTS.includes(normalizeHost(hostname));
}

/** 把页面/API URL 的查询参数映射成 API URL（强制 meta=1、pageSize=20、sortBy=default 默认值）。 */
export function buildMekinaApiUrl(query) {
  const url = new URL(SITE.defaultApiUrl);
  const input = query instanceof URLSearchParams ? query : new URLSearchParams(query ?? '');
  for (const [key, value] of input.entries()) {
    if (key === 'page' || key === 'meta') continue;
    if (value !== '') url.searchParams.set(key, value);
  }
  url.searchParams.set('meta', '1');
  if (!url.searchParams.get('pageSize')) url.searchParams.set('pageSize', String(PAGE_SIZE));
  if (!url.searchParams.get('sortBy')) url.searchParams.set('sortBy', 'default');
  url.searchParams.set('page', '1');
  return url.href;
}

/**
 * 校验 Mekina 网址：只允许 mekina.net / www.mekina.net 的公开 API
 * `/api/cars/search` 或汽车列表页 `/cars...`；http(s)，无凭据/端口。
 * 返回 { apiUrl, config }（列表页会转成同参数 API URL）。
 */
export function parseMekinaUrl(raw) {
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
  if (!isAllowedMekinaHost(url.hostname)) {
    throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`);
  }
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const isApi = pathname === API_PATH;
  const isCarPage = pathname === '/cars' || pathname === '/cars/search' || pathname.startsWith('/cars/search/');
  if (!isApi && !isCarPage) {
    throw new ParamError('url_not_allowed', `path must be ${API_PATH} or /cars/search: ${url.pathname}`);
  }
  return { apiUrl: buildMekinaApiUrl(url.searchParams), config: SITE };
}

/** 第 N 页 API URL：保留过滤参数，只改 page。 */
export function buildMekinaPageUrl(apiUrl, pageNumber) {
  const url = new URL(apiUrl);
  url.searchParams.set('meta', '1');
  url.searchParams.set('page', String(pageNumber));
  if (!url.searchParams.get('pageSize')) url.searchParams.set('pageSize', String(PAGE_SIZE));
  if (!url.searchParams.get('sortBy')) url.searchParams.set('sortBy', 'default');
  return url.href;
}

/**
 * 参数归一：
 *   url / urls   可选；默认公开 API 列表（pageSize=20）；urls 最多 20 个
 *   maxItems     默认 20，1..200
 *   maxPages     默认 1，1..20（page=N，每页 20 条）
 *   headless     默认 true（HTTP 被 CF 拦时浏览器回退用）
 *   timeoutMs    默认 120000，5000..600000
 *   accountRef   默认 mekina-main
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  if (input.accountRef !== undefined && (typeof input.accountRef !== 'string' || input.accountRef.trim() === '')) {
    throw new ParamError('invalid_params', 'accountRef must be a non-empty string');
  }

  const urls = [];
  const addUrl = (rawUrl) => {
    const parsed = parseMekinaUrl(rawUrl);
    if (!urls.includes(parsed.apiUrl)) urls.push(parsed.apiUrl);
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
  if (urls.length === 0) urls.push(SITE.defaultApiUrl);

  const accountRef = typeof input.accountRef === 'string' ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF;
  return {
    urls,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    accountRef,
  };
}

// ---------------------------------------------------------------------------
// API 响应解析
// ---------------------------------------------------------------------------

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function pickMeta(root, container) {
  const metas = [
    container?.meta, container?.pagination, container?.metadata, root?.meta,
    root?.pagination, root?.metadata, root?.data && !Array.isArray(root.data) ? root.data?.meta : undefined,
  ].filter((m) => m && typeof m === 'object');
  const read = (...names) => {
    for (const meta of metas) {
      for (const name of names) {
        if (meta[name] !== undefined && meta[name] !== null) return meta[name];
      }
    }
    return undefined;
  };
  const rootLevel = (name) => (root && typeof root === 'object' && !Array.isArray(root) ? root[name] : undefined);
  const containerLevel = (name) => (container && typeof container === 'object' && !Array.isArray(container) ? container[name] : undefined);

  const total = toIntOrNull(firstDefined(
    read('total', 'totalCount', 'totalItems', 'totalResults', 'totalDocs', 'count'),
    rootLevel('total'), rootLevel('totalCount'), rootLevel('totalItems'), rootLevel('totalResults'),
    containerLevel('total'), containerLevel('totalCount'),
  ));
  const page = toIntOrNull(firstDefined(
    read('page', 'currentPage', 'pageNumber', 'current_page'),
    rootLevel('page'), rootLevel('currentPage'), containerLevel('page'), containerLevel('currentPage'),
  ));
  const pageSize = toIntOrNull(firstDefined(
    read('pageSize', 'perPage', 'per_page', 'limit', 'size'),
    rootLevel('pageSize'), rootLevel('limit'), containerLevel('pageSize'),
  ));
  const totalPages = toIntOrNull(firstDefined(
    read('totalPages', 'total_pages', 'lastPage', 'last_page', 'pageCount', 'pages'),
    rootLevel('totalPages'), containerLevel('totalPages'),
  ));
  return { total, page, pageSize, totalPages };
}

/**
 * 把 Mekina API JSON 归一成 { cars, total, page, pageSize, totalPages }。
 * 兼容：数组根、{ cars }、{ data: [] }、{ data: { cars/results/items } }、{ results/items/listings/records/rows }。
 * 结构完全不符返回 null（调用方抛 selector_timeout）。
 */
export function extractMekinaPage(json) {
  if (Array.isArray(json)) {
    return { cars: json, total: null, page: null, pageSize: null, totalPages: null };
  }
  if (!json || typeof json !== 'object') return null;
  const data = json.data;
  const candidates = [
    json.cars, json.results, json.items, json.listings, json.records, json.rows, json.ads, json.vehicles,
    Array.isArray(data) ? data : undefined,
    data?.cars, data?.results, data?.items, data?.listings, data?.records, data?.rows, data?.ads, data?.vehicles,
  ];
  let cars = null;
  let container = json;
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      cars = candidate;
      break;
    }
  }
  if (!cars) return null;
  if (cars === data?.cars || cars === data?.results || cars === data?.items || cars === data?.listings || cars === data?.records || cars === data?.rows || cars === data?.ads || cars === data?.vehicles) {
    container = data;
  }
  const meta = pickMeta(json, container);
  return { cars, ...meta };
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
  ['Volvo', ['volvo']],
  ['Tesla', ['tesla']],
  ['Lifan', ['lifan']],
  ['Chery', ['chery']],
  ['Geely', ['geely']],
  ['BYD', ['byd']],
  ['Haval', ['haval']],
  ['Great Wall', ['great wall', 'gwm']],
  ['Changan', ['changan']],
  ['Jetour', ['jetour']],
  ['Sinotruk', ['sinotruk', 'howo']],
  ['Shacman', ['shacman']],
  ['FAW', ['faw']],
  ['Hino', ['hino']],
];

const MODEL_STOP_WORDS = new Set([
  'for', 'sale', 'selling', 'sell', 'buy', 'buying', 'wanted', 'want', 'need', 'needed',
  'urgent', 'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap',
  'clean', 'neat', 'registered', 'used', 'new', 'with', 'and', 'in', 'at', 'on', 'to',
  'from', 'of', 'the', 'a', 'an', 'only', 'full', 'low', 'mileage', 'automatic', 'manual',
  'petrol', 'diesel', 'car', 'cars', 'vehicle', 'vehicles', 'suv', 'sedan', 'available',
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

/** 价格：数字直接取（0/负数 → null）；字符串按文本解析（"1,200,000 ETB" / "1.2 million birr"）。 */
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
    .replace(/etb|birr|usd|us\s?\$|\$|dollars?|€|\beur\b|euros?/g, ' ')
    .replace(/\bthousand\b/g, 'k')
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
  if (/\b(brand[\s-]?new|new|zero[\s-]?km|0[\s-]?km)\b/i.test(text)) return 'new';
  if (/\b(used|second[\s-]?hand|pre[\s-]?owned|registered)\b/i.test(text)) return 'used';
  return null;
}

export function mapCondition(value) {
  const text = textOrNull(value)?.toLowerCase();
  if (!text) return null;
  if (/^(new|brand[\s-]?new|brand_new|new_car)$/.test(text)) return 'new';
  if (/used|second[\s-]?hand|second_hand|used_car|registered|pre[\s-]?owned/.test(text)) return 'used';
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
  return { relationType: 'sell', confidence: 0.85 };
}

function objectOrNull(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function nameOf(value) {
  if (typeof value === 'string') return textOrNull(value);
  const obj = objectOrNull(value);
  if (!obj) return null;
  return textOrNull(obj.name ?? obj.title ?? obj.label ?? obj.slug);
}

function resolveUrl(rawUrl, id, slug, origin) {
  const candidate = textOrNull(rawUrl);
  if (candidate) {
    try {
      const url = new URL(candidate, origin);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        url.protocol = 'https:';
        if (url.hostname === 'mekina.net') url.hostname = 'www.mekina.net';
        return url.href;
      }
    } catch {
      // 走后续兜底。
    }
  }
  const slugText = textOrNull(slug);
  if (slugText) {
    if (/^https?:\/\//i.test(slugText)) return resolveUrl(slugText, id, null, origin);
    if (slugText.startsWith('/')) return `${origin}${slugText}`;
    const endsWithId = id !== null && (slugText.endsWith(`-${id}`) || slugText.endsWith(`_${id}`));
    return `${origin}/cars/${endsWithId || id === null ? slugText : `${slugText}-${id}`}`;
  }
  return null;
}

/**
 * API 条目 → 统一市场信号 item。
 * opts: { apiUrl, page, total }
 * 兼容 car.brand 为字符串或 { name }、car.price 为数字或字符串、car.location 为字符串或对象。
 */
/** 把真实 API 的 { car: { id, attributes }, permalink } 外壳拍平成解析用对象。 */
export function unwrapMekinaVehicle(entry) {
  if (!entry || typeof entry !== 'object' || !entry.car || typeof entry.car !== 'object') return entry;
  const inner = entry.car;
  const attrs = inner.attributes && typeof inner.attributes === 'object' ? inner.attributes : {};
  const carCh = attrs.car_ch && typeof attrs.car_ch === 'object' ? attrs.car_ch : {};
  const brand = carCh.brand?.data?.attributes?.name ?? nameOf(carCh.brand) ?? attrs.brand;
  const model = carCh.model?.data?.attributes?.name ?? nameOf(carCh.model) ?? attrs.model;
  const priceObj = attrs.price && typeof attrs.price === 'object' ? attrs.price : null;
  const permalink = textOrNull(attrs.permalink ?? entry.permalink);
  return {
    ...attrs,
    id: inner.id ?? attrs.id ?? attrs.displayId,
    title: attrs.title,
    brand,
    model,
    year: carCh.year_made,
    price: priceObj ?? attrs.price,
    currency: priceObj?.currency ?? attrs.currency,
    location: attrs.location,
    seller: attrs.seller,
    condition: attrs.condition ?? carCh.condition,
    mileage: carCh.mileage,
    fuelType: carCh.fuel,
    transmission: carCh.transmission,
    createdAt: attrs.car_publication_date ?? attrs.createdAt,
    slug: attrs.slug,
    url: permalink ? `${SITE.origin}/cars/${permalink}` : undefined,
  };
}

export function toMekinaItem(car, opts = {}) {
  const raw = car && typeof car === 'object' ? unwrapMekinaVehicle(car) : {};
  const id = textOrNull(raw.id ?? raw._id ?? raw.carId ?? raw.uuid);
  const priceObj = objectOrNull(raw.price);
  const brand = nameOf(raw.brand) ?? nameOf(raw.make) ?? textOrNull(raw.brandName) ?? textOrNull(raw.makeName);
  const model = nameOf(raw.model) ?? textOrNull(raw.modelName);
  const yearValue = toIntOrNull(firstDefined(raw.year, raw.modelYear, raw.manufactureYear, raw.model_year, raw.yearOfManufacture));
  const year = yearValue !== null && yearValue >= 1970 && yearValue <= 2027 ? yearValue : null;
  let title = textOrNull(raw.title ?? raw.name ?? raw.heading);
  if (!title) title = [year, brand, model].filter(Boolean).join(' ') || null;

  const currencyRaw = firstDefined(raw.currency, priceObj?.currency, raw.currencyCode);
  const currency = (textOrNull(currencyRaw)?.toUpperCase() ?? SITE.currency);
  const priceRaw = firstDefined(priceObj ? (priceObj.amount ?? priceObj.value ?? priceObj.price) : undefined, raw.price, raw.priceValue, raw.amount, raw.priceEtb);
  const price = parsePriceText(priceRaw, { defaultCurrency: currency });

  const description = textOrNull(raw.description ?? raw.details ?? raw.overview ?? raw.summary);
  const city = nameOf(raw.city)
    ?? nameOf(raw.cityName)
    ?? nameOf(raw.location?.city)
    ?? nameOf(raw.location?.name)
    ?? (typeof raw.location === 'string' ? textOrNull(raw.location) : null);
  const sellerObj = objectOrNull(raw.seller ?? raw.dealer ?? raw.owner ?? raw.user ?? raw.sellerInfo);
  const authorName = nameOf(sellerObj)
    ?? nameOf(raw.seller ?? raw.dealer ?? raw.owner ?? raw.user)
    ?? textOrNull(raw.sellerName ?? raw.dealerName);
  const rawSlug = firstDefined(raw.slug, raw.seoSlug, raw.seoUrl, raw.urlSlug, raw.slugUrl);
  const url = resolveUrl(firstDefined(raw.url, raw.link, raw.permalink, typeof raw.seoUrl === 'string' ? raw.seoUrl : undefined), id, rawSlug, SITE.origin);

  const combined = [title, description].filter(Boolean).join(' ');
  const vehicle = parseVehicleFields(title ?? '');
  const condition = mapCondition(raw.condition ?? raw.carCondition ?? raw.state ?? raw.conditionType)
    ?? detectCondition(combined);
  const relation = inferRelationType(combined);
  const postedAt = parsePostedAt(firstDefined(
    raw.createdAt, raw.created_at, raw.publishedAt, raw.published_at, raw.listedAt, raw.listed_at,
    raw.dateAdded, raw.date_added, raw.postedAt, raw.date, raw.timestamp,
  ));
  const mileage = firstDefined(raw.mileage, raw.mileageValue, raw.mileageNumber, raw.km);
  const fuelType = nameOf(raw.fuelType ?? raw.fuel ?? raw.fuel_type);
  const transmission = nameOf(raw.transmission ?? raw.transmissionType ?? raw.gearbox);

  return {
    site: SIGNAL_SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt,
    authorName,
    authorUrl: null,
    countryCode: SITE.countryCode,
    language: SITE.language,
    text: description ? `${title ?? ''}\n${description}`.trim() : title,
    title,
    brand: brand ?? vehicle.brand,
    model: model ?? (brand ? vehicle.model : null),
    year: year ?? vehicle.year,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url ?? opts.apiUrl ?? null,
    raw: {
      id,
      slug: textOrNull(rawSlug),
      city,
      mileage: mileage === undefined ? null : mileage,
      fuelType,
      transmission,
      conditionRaw: textOrNull(raw.condition ?? raw.carCondition ?? raw.state ?? raw.conditionType),
      priceRaw: priceRaw === undefined ? null : priceRaw,
      currencyRaw: textOrNull(currencyRaw),
      createdAt: textOrNull(firstDefined(raw.createdAt, raw.created_at, raw.publishedAt, raw.published_at)),
      sellerName: authorName,
      page: toIntOrNull(opts.page),
      apiUrl: opts.apiUrl ?? null,
      totalCount: toIntOrNull(opts.total),
    },
  };
}

/** 输出形状：{ site:'mekina', items, count, totalCount, pagesFetched }。 */
export function buildMekinaResult(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const totalCount = Number.isFinite(Number(input.totalCount)) ? Math.max(0, Math.trunc(Number(input.totalCount))) : null;
  return {
    site: SIGNAL_SITE_ROOT,
    items,
    count: items.length,
    totalCount,
    pagesFetched: Number.isFinite(Number(input.pagesFetched)) ? Math.max(0, Math.trunc(Number(input.pagesFetched))) : 0,
  };
}
