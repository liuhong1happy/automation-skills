// tayara.listing_collect 的纯函数：
//   - SITE 配置（tayara.tn 汽车分类，TND，fr）
//   - parseTayaraUrl / normalizeParams
//   - extractNextData / parseTayaraNextData（__NEXT_DATA__.props.pageProps.searchedListingsAction.newHits）
//   - parseVehicleFields / parsePriceText / parsePostedAt / detectCondition / inferRelationType
//   - toTayaraItem / buildTayaraResult：统一市场信号 items[]
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'tayara.listing_collect';
export const SIGNAL_SITE_ROOT = 'tayara';
export const DEFAULT_ACCOUNT_REF = 'tayara-main';
export const ALLOWED_HOSTS = Object.freeze(['tayara.tn', 'www.tayara.tn']);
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

export const PAGE_SIZE = 30;

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

const ORIGIN = 'https://www.tayara.tn';
const DEFAULT_PATH = '/listing/c/vehicules/voitures/';

export const SITE = Object.freeze({
  key: 'tayara',
  site: SIGNAL_SITE_ROOT,
  countryCode: 'TN',
  currency: 'TND',
  language: 'fr',
  origin: ORIGIN,
  hostnames: ALLOWED_HOSTS,
  defaultUrl: `${ORIGIN}${DEFAULT_PATH}`,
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

export function isAllowedTayaraHost(hostname) {
  return ALLOWED_HOSTS.includes(normalizeHost(hostname));
}

/**
 * 校验 Tayara 网址：只允许 tayara.tn / www.tayara.tn 的 `/listing/...` 列表页
 * （详情 /item/<id>/ 不是列表页，拒绝），http(s)，无凭据/端口。
 */
export function parseTayaraUrl(raw) {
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
  if (!isAllowedTayaraHost(url.hostname)) {
    throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`);
  }
  if (url.pathname !== '/listing' && !url.pathname.startsWith('/listing/')) {
    throw new ParamError('url_not_allowed', `path must be a Tayara listing page (/listing/...): ${url.pathname}`);
  }
  const normalized = new URL(url.href);
  normalized.protocol = 'https:';
  normalized.hostname = 'www.tayara.tn';
  return { url: normalized.href, config: SITE };
}

/**
 * 参数归一：
 *   url / urls   可选；不提供时抓默认汽车分类列表页；urls 最多 20 个
 *   maxItems     默认 20，1..200
 *   maxPages     默认 1，1..20（?page=N，每页 30 条）
 *   headless     默认 true（仅反爬回退浏览器时使用）
 *   timeoutMs    默认 120000，5000..600000
 *   accountRef   默认 tayara-main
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
    const parsed = parseTayaraUrl(rawUrl);
    if (!urls.includes(parsed.url)) urls.push(parsed.url);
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
  if (urls.length === 0) urls.push(SITE.defaultUrl);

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

/** 把 Next.js 页面数据归一成 { hits, totalHits, pageNum, offset }；结构不符返回 null。 */
export function parseTayaraNextData(nextData) {
  const action = nextData?.props?.pageProps?.searchedListingsAction;
  if (!action || typeof action !== 'object' || !Array.isArray(action.newHits)) return null;
  return {
    hits: action.newHits,
    totalHits: toIntOrNull(action.totalHitsCount),
    pageNum: toIntOrNull(action.pageNum),
    offset: toIntOrNull(action.offset),
  };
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
  ['Hyundai', ['hyundai', 'hyandai', 'hyundai']],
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
  ['Maxus', ['maxus']],
  ['Lifan', ['lifan']],
  ['Hongqi', ['hongqi']],
  ['Zeekr', ['zeekr']],
  ['Fiat', ['fiat']],
  ['Seat', ['seat']],
  ['Skoda', ['skoda']],
  ['Suzuki', ['suzuki']],
  ['Wallys', ['wallys']],
];

const MODEL_STOP_WORDS = new Set([
  'for', 'sale', 'selling', 'sell', 'buy', 'buying', 'wanted', 'want', 'need', 'needed',
  'urgent', 'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap',
  'clean', 'neat', 'registered', 'occasion', 'neuve', 'neuf', 'espace', 'essence', 'gas',
  'diesel', 'automatic', 'manuelle', 'manual', 'bonne', 'tres', 'très', 'propre', 'premiere',
  'première', 'main', 'boite', 'boîte', 'avec', 'and', 'with', 'in', 'at', 'on', 'to', 'from',
  'of', 'the', 'a', 'an', 'only', 'full', 'low', 'mileage', 'leather', 'car', 'cars',
  'voiture', 'voitures', 'suv', 'sedan', 'available', 'now', 'new', 'used', 'noir', 'noire',
  'blanc', 'blanche', 'rouge', 'gris', 'grise', 'argent', 'bleu', 'bleue', 'vert', 'jaune',
  'à', 'a', 'vendre', 'vendre', 'vend', 'vente', 'comme', 'etat', 'état', 'tres', 'bien',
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
    if (/^\s*(cc|km|kms|miles?|mi|hp|kw|ch|litres?|liters?|l\b|m\b)\b/.test(after)) continue;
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
  ['TND', /\btnd\b|\bdt\b|\bdinars?\s+tunisiens?\b/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
  ['USD', /\busd\b|\bus\s?\$|\$|\bdollars?\b/i],
];

function detectPriceCurrency(text, defaultCurrency) {
  const lower = String(text).toLowerCase();
  for (const [currency, re] of PRICE_CURRENCY_TOKENS) {
    if (re.test(lower)) return currency;
  }
  return defaultCurrency ?? null;
}

/** 价格：数字直接取（0/负数 → null，不臆测「千」单位）；字符串按文本解析。 */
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
  const cleaned = text.toLowerCase().replace(/\btnd\b|\bdt\b|dinar?s?|\beur\b|euros?|€|usd|\$|dollars?/g, ' ');
  const numMatch = cleaned.match(/\d[\d\s.,]*/);
  if (!numMatch) return { amount: null, currency };
  let token = numMatch[0].trim().replace(/\s+/g, '').replace(/[.,]+$/, '');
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
  return { amount: Math.round(value * 100) / 100, currency };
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
  if (/\b(brand[\s-]?new|neuf|neuve|zero[\s-]?km|0[\s-]?km|jamais\s+roul[ée]e?)\b/i.test(text)) return 'new';
  if (/\b(used|occasion|seconde?\s+main|premi[eè]re\s+main|d'occasion)\b/i.test(text)) return 'used';
  return null;
}

export function inferRelationType(text) {
  if (typeof text === 'string' && text.trim() !== '') {
    if (/\b(procurement|wholesale|bulk|fleet\s+order|container\s+order)\b|\ben\s+gros\b|\b(achat\s+en\s+gros)\b/i.test(text)) {
      return { relationType: 'procurement', confidence: 0.7 };
    }
    if (/\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|seeking|needed)\b|\b(recherche|achat|acheter|je\s+cherche)\b|\b(mazel\s+lilbiaa?|نشري)\b/i.test(text)) {
      return { relationType: 'buy', confidence: 0.7 };
    }
  }
  return { relationType: 'sell', confidence: 0.8 };
}

/**
 * 列表条目（searchedListingsAction.newHits[i]）→ 统一市场信号 item。
 * opts: { pageUrl, totalHits }
 */
export function toTayaraItem(hit, opts = {}) {
  const raw = hit && typeof hit === 'object' ? hit : {};
  const id = textOrNull(raw.id);
  const title = textOrNull(raw.title);
  const description = textOrNull(raw.description);
  const location = raw.location && typeof raw.location === 'object' ? raw.location : {};
  const metadata = raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
  const publisher = metadata.publisher && typeof metadata.publisher === 'object' ? metadata.publisher : {};
  const price = parsePriceText(raw.price, { defaultCurrency: SITE.currency });
  const combined = [title, description].filter(Boolean).join(' ');
  const vehicle = parseVehicleFields(title ?? '');
  const vehicleFromDesc = vehicle.brand ? vehicle : parseVehicleFields(combined);
  const relation = inferRelationType(combined);
  const url = id ? `${SITE.origin}/item/${encodeURIComponent(id)}/` : null;
  return {
    site: SIGNAL_SITE_ROOT,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(metadata.publishedOn),
    authorName: textOrNull(publisher.name),
    authorUrl: null,
    countryCode: SITE.countryCode,
    language: SITE.language,
    text: description ? `${title ?? ''}\n${description}`.trim() : title,
    title,
    brand: vehicleFromDesc.brand,
    model: vehicleFromDesc.model,
    year: vehicleFromDesc.year,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition: detectCondition(combined),
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url ?? opts.pageUrl ?? null,
    raw: {
      id,
      priceRaw: raw.price ?? null,
      governorate: textOrNull(location.governorate),
      delegation: textOrNull(location.delegation),
      publisherName: textOrNull(publisher.name),
      isShop: Boolean(publisher.isShop),
      subCategory: textOrNull(metadata.subCategory),
      producttype: metadata.producttype ?? null,
      publishedOn: textOrNull(metadata.publishedOn),
      imagesCount: Array.isArray(raw.images) ? raw.images.length : 0,
      pageUrl: opts.pageUrl ?? null,
      totalHits: toIntOrNull(opts.totalHits),
    },
  };
}

/** 输出形状：{ site:'tayara', items, count, totalCount, pagesFetched }。 */
export function buildTayaraResult(input = {}) {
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
