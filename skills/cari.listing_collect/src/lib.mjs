// cari.listing_collect 的纯函数：
//   - SITES 13 个左舵国家站配置（域名/列表路径/语言/本币/国家/siteId）
//   - parseCariUrl / normalizeParams（sites、urls、maxItemsPerSite、maxPagesPerSite 等）
//   - parsePostedAt / parsePriceText / parseVehicleFields
//   - toCariItem / buildCariResult：统一市场信号 items[]（site="cari-<site>"）
//   - extractCardsFromPage：页面内卡片抽取（序列化进 Chrome）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'cari.listing_collect';
export const SIGNAL_SITE_ROOT = 'cari';
export const DEFAULT_ACCOUNT_REF = 'cari-main';
export const MAX_URLS = 30;

export const MAX_ITEMS_PER_SITE_MIN = 1;
export const MAX_ITEMS_PER_SITE_MAX = 50;
export const MAX_ITEMS_PER_SITE_DEFAULT = 20;

export const MAX_PAGES_MIN = 1;
export const MAX_PAGES_MAX = 5;
export const MAX_PAGES_DEFAULT = 1;

export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 240000;

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

const SITE_DEFS = [
  { key: 'ao', domain: 'carros.ao.cari.africa', path: '/carros', lang: 'pt', currency: 'AOA', countryCode: 'AO', country: 'Angola' },
  { key: 'bf', domain: 'voitures.bf.cari.africa', path: '/voitures', lang: 'fr', currency: 'XOF', countryCode: 'BF', country: 'Burkina Faso' },
  { key: 'cd', domain: 'voitures.cd.cari.africa', path: '/voitures', lang: 'fr', currency: 'CDF', countryCode: 'CD', country: 'DR Congo' },
  { key: 'ci', domain: 'voitures.ci.cari.africa', path: '/voitures', lang: 'fr', currency: 'XOF', countryCode: 'CI', country: 'Côte d’Ivoire' },
  { key: 'cm', domain: 'voitures.cm.cari.africa', path: '/voitures', lang: 'fr', currency: 'XAF', countryCode: 'CM', country: 'Cameroon' },
  { key: 'dz', domain: 'voitures.dz.cari.africa', path: '/voitures', lang: 'fr', currency: 'DZD', countryCode: 'DZ', country: 'Algeria' },
  { key: 'et', domain: 'cars.et.cari.africa', path: '/cars', lang: 'en', currency: 'ETB', countryCode: 'ET', country: 'Ethiopia' },
  { key: 'gh', domain: 'cars.gh.cari.africa', path: '/cars', lang: 'en', currency: 'GHS', countryCode: 'GH', country: 'Ghana' },
  { key: 'ml', domain: 'voitures.ml.cari.africa', path: '/voitures', lang: 'fr', currency: 'XOF', countryCode: 'ML', country: 'Mali' },
  { key: 'rw', domain: 'cars.rw.cari.africa', path: '/cars', lang: 'en', currency: 'RWF', countryCode: 'RW', country: 'Rwanda' },
  { key: 'sd', domain: 'cars.sd.cari.africa', path: '/cars', lang: 'en', currency: 'SDG', countryCode: 'SD', country: 'Sudan' },
  { key: 'sn', domain: 'voitures.sn.cari.africa', path: '/voitures', lang: 'fr', currency: 'XOF', countryCode: 'SN', country: 'Senegal' },
  { key: 'tn', domain: 'voitures.tn.cari.africa', path: '/voitures', lang: 'fr', currency: 'TND', countryCode: 'TN', country: 'Tunisia' },
];

function freezeSite(def) {
  const origin = `https://${def.domain}`;
  return Object.freeze({
    ...def,
    siteId: `${SIGNAL_SITE_ROOT}-${def.key}`,
    origin,
    hostnames: Object.freeze([def.domain]),
    accountRef: DEFAULT_ACCOUNT_REF,
    defaultUrl: `${origin}${def.path}`,
  });
}

export const SITES = Object.freeze(Object.fromEntries(SITE_DEFS.map((def) => [def.key, freezeSite(def)])));
export const SITE_IDS = Object.freeze(Object.keys(SITES));
export const ALLOWED_HOSTS = Object.freeze(SITE_DEFS.map((def) => def.domain));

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

export function isAllowedCariHost(hostname) {
  return siteKeyForHost(hostname) !== null;
}

/**
 * 校验 Cari 网址：只允许 13 个国家汽车站域名（不含 cari.africa 主站与其它子域），
 * http(s)，无凭据/端口。返回 { siteKey, config, url }。
 */
export function parseCariUrl(raw) {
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
  return { siteKey, config: SITES[siteKey], url: url.href };
}

function normalizeSites(input) {
  if (input === undefined || input === null) return [...SITE_IDS];
  let list;
  if (typeof input === 'string') list = input.split(',').map((item) => item.trim()).filter(Boolean);
  else if (Array.isArray(input)) list = input;
  else throw new ParamError('invalid_params', 'sites must be an array of site ids');
  if (list.length === 0) return [...SITE_IDS];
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
 *   sites             数组，默认 13 个左舵国家站全选
 *   urls              可选：覆盖默认列表页；按主机归属到对应站点；未传 sites 时只采集 urls 涉及的站点
 *   maxItemsPerSite   默认 20，1..50
 *   maxPagesPerSite   默认 1，1..5（列表页翻页 ?page=N）
 *   headless          默认 true
 *   timeoutMs         默认 240000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.sites !== undefined && input.sites !== null && !Array.isArray(input.sites) && typeof input.sites !== 'string') {
    throw new ParamError('invalid_params', 'sites must be an array');
  }
  const explicitSites = input.sites !== undefined && input.sites !== null;
  const selectedSites = normalizeSites(input.sites);

  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }

  const urlMap = new Map();
  let urlSiteKeys = [];
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) {
      throw new ParamError('invalid_params', 'urls must be an array of URLs');
    }
    if (input.urls.length > MAX_URLS) {
      throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    }
    for (const rawUrl of input.urls) {
      const parsed = parseCariUrl(rawUrl);
      if (explicitSites && !selectedSites.includes(parsed.siteKey)) {
        throw new ParamError(
          'invalid_params',
          `url belongs to ${parsed.siteKey}, which is not in sites (${selectedSites.join(', ')})`,
        );
      }
      const list = urlMap.get(parsed.siteKey) ?? [];
      if (!list.includes(parsed.url)) list.push(parsed.url);
      urlMap.set(parsed.siteKey, list);
      if (!urlSiteKeys.includes(parsed.siteKey)) urlSiteKeys.push(parsed.siteKey);
    }
  }

  const targetSiteKeys = (!explicitSites && urlSiteKeys.length > 0) ? urlSiteKeys : selectedSites;
  const targets = targetSiteKeys.map((key) => ({
    key,
    siteId: SITES[key].siteId,
    accountRef: DEFAULT_ACCOUNT_REF,
    urls: urlMap.get(key)?.length ? urlMap.get(key) : [SITES[key].defaultUrl],
  }));

  return {
    sites: targetSiteKeys,
    targets,
    maxItemsPerSite: clamp(parseIntOr(input.maxItemsPerSite, MAX_ITEMS_PER_SITE_DEFAULT), MAX_ITEMS_PER_SITE_MIN, MAX_ITEMS_PER_SITE_MAX),
    maxPagesPerSite: clamp(parseIntOr(input.maxPagesPerSite, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
  };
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
  ['GHS', /gh[₵c]|₵|\bghs\b/i],
  ['AOA', /\baoa\b|\bkz\b|\bkwanzas?\b/i],
  ['CDF', /\bcdf\b|\bfc\b|\bfrancs?\s+congolais\b/i],
  ['DZD', /\bdzd\b|\bda\b|\bdinars?\s+alg[ée]riens?\b/i],
  ['TND', /\btnd\b|\bdt\b|\bdinars?\s+tunisiens?\b/i],
  ['RWF', /\brwf\b|\brf\b|\bfrw\b/i],
  ['SDG', /\bsdg\b|\bsdd\b|\bsudanese\s+pound\b/i],
  ['ETB', /\betb\b|\bebt\b|\bbirr\b/i],
  ['XOF', /\bxof\b/i],
  ['XAF', /\bxaf\b/i],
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
 *   "GH₵310,000" / "F CFA 10 016 286" / "EBT 9,000,000" / "RF 11,000,000" /
 *   "120 Kz" / "1 600 000 FC" / "12 800 DA" / "33 500 DT" / "SDD 9,800,000"
 * 非数字（Contact Seller / Négociable / Contacter le vendeur）→ amount=null。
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
  if (text === '') return { amount: null, currency: null };
  if (!/\d/.test(text)) return { amount: null, currency: null };

  const currency = detectPriceCurrency(text, defaultCurrency);
  const cleaned = text
    .toLowerCase()
    .replace(/gh[₵c]|₵|ghs|aoa|\bkz\b|kwanzas?|cdf|fcfa|cfa|\bfc\b|dzd|\bda\b|dinar?s?|tnd|\bdt\b|rwf|\brf\b|frw|sdg|sdd|etb|ebt|birr|xof|xaf|usd|\bus\s?\$|\$|dollars?|€|\beur\b|euros?/g, ' ')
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
  feb: 1, february: 1, fevrier: 1, février: 1, fevr: 1, fevereiro: 1, fev: 1,
  mar: 2, march: 2, mars: 2, marco: 2, março: 2,
  apr: 3, april: 3, avril: 3, abril: 3, avr: 3,
  may: 4, mai: 4, maio: 4,
  jun: 5, june: 5, juin: 5, junho: 5,
  jul: 6, july: 6, juillet: 6, julho: 6, juil: 6,
  aug: 7, august: 7, aout: 7, août: 7, agosto: 7,
  sep: 8, sept: 8, september: 8, septembre: 8, setembro: 8,
  oct: 9, october: 9, octobre: 9, outubro: 9,
  nov: 10, november: 10, novembre: 10, novembro: 10,
  dec: 11, december: 11, decembre: 11, décembre: 11, dezembro: 11, déc: 11,
});

const UNIT_MS = Object.freeze({
  second: 1000, seconds: 1000, sec: 1000, secs: 1000, seconde: 1000, secondes: 1000, segundo: 1000, segundos: 1000,
  minute: 60000, minutes: 60000, min: 60000, mins: 60000, minute_: 60000, minutos: 60000,
  hour: 3600000, hours: 3600000, heure: 3600000, heures: 3600000, h: 3600000, hora: 3600000, horas: 3600000,
  day: 86400000, days: 86400000, jour: 86400000, jours: 86400000, dia: 86400000, dias: 86400000,
  week: 604800000, weeks: 604800000, semaine: 604800000, semaines: 604800000, semana: 604800000, semanas: 604800000,
  month: 2592000000, months: 2592000000, mois: 2592000000, mês: 2592000000, mes: 2592000000,
});

function isoOrNull(date) {
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * 把 Cari 卡片上的时间文本归一成 ISO：
 *   "Just now" / "Yesterday 3:13 am" / "3 day ago" / "5 hour ago" /
 *   "14 Dec 2026" / "19 nov. 2026" / "6 jour il y a" / "5 hora atrás"
 */
export function parsePostedAt(value, options = {}) {
  const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return isoOrNull(new Date(value));
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const lower = text.toLowerCase();

  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const parsed = Date.parse(text.replace(' ', 'T'));
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (/^(just now|now|today|agora|hoje|aujourd'hui)$/i.test(text)) return new Date(nowMs).toISOString();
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
    const unitMs = UNIT_MS[relEn[2]] ?? UNIT_MS[relEn[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relEn[1]) * unitMs).toISOString();
  }
  const relFr = lower.match(/^(\d+)\s*([a-zà-ÿ]+)\s*il y a\b/);
  if (relFr) {
    const unitMs = UNIT_MS[relFr[2]] ?? UNIT_MS[relFr[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relFr[1]) * unitMs).toISOString();
  }

  // 日-月-年：14 Dec 2026 / 19 nov. 2026 / 5 hora atrás handled above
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
// 统一 item / 结果
// ---------------------------------------------------------------------------

const textOrNull = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed === '' ? null : trimmed;
};

function absoluteUrl(raw, config) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (config && !config.hostnames.includes(url.hostname.toLowerCase())) return null;
    return url.href;
  } catch {
    return null;
  }
}

function detectCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\b(brand[\s-]?new|neuf|neuve|novo|nova|zero[\s-]?km|0[\s-]?km)\b/i.test(text)) return 'new';
  if (/\b(used|occasion|tokunbo|foreign\s+used|second[\s-]?hand|usado|usada|seminovo|pre[\s-]?owned|registered)\b/i.test(text)) return 'used';
  return null;
}

export function inferRelationType(text) {
  if (typeof text === 'string' && text.trim() !== '') {
    if (/\b(procurement|wholesale|bulk|fleet\s+order|container\s+order)\b|\ben\s+gros\b/i.test(text)) {
      return { relationType: 'procurement', confidence: 0.7 };
    }
    if (/\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|seeking)\b|\b(recherche|achat|acheter|cherche)\b|\b(procura|compro|busco)\b/i.test(text)) {
      return { relationType: 'buy', confidence: 0.7 };
    }
  }
  return { relationType: 'sell', confidence: 0.75 };
}

/**
 * 单条卡片 → 统一市场信号 item（site = "cari-<site>"）。
 * card: { url, title, priceText, city, postedAt, sourceSite, year, mileage, transmission, fuel, totalCount }
 */
export function toCariItem(card, config) {
  const raw = card && typeof card === 'object' ? card : {};
  const site = config?.key ? SITES[config.key] ?? config : config;
  const url = absoluteUrl(raw.url, site);
  const title = textOrNull(raw.title);
  const price = parsePriceText(raw.priceText, { defaultCurrency: site.currency });
  const vehicle = parseVehicleFields(title ?? '');
  const explicitYear = Number.isFinite(Number(raw.year)) && Number(raw.year) >= 1970 && Number(raw.year) <= 2027
    ? Math.trunc(Number(raw.year))
    : null;
  const relation = inferRelationType(title ?? '');
  const condition = detectCondition([title, raw.transmission, raw.fuel].filter(Boolean).join(' '));
  return {
    site: site.siteId,
    sourceType: 'listing',
    url,
    postedAt: parsePostedAt(raw.postedAt),
    authorName: null,
    authorUrl: null,
    countryCode: site.countryCode,
    language: site.lang,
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
      site: site.key,
      domain: site.domain,
      city: textOrNull(raw.city),
      mileage: textOrNull(raw.mileage),
      transmission: textOrNull(raw.transmission),
      fuel: textOrNull(raw.fuel),
      priceText: textOrNull(typeof raw.priceText === 'string' ? raw.priceText : String(raw.priceText ?? '')) ?? null,
      sourceSite: textOrNull(raw.sourceSite),
      postedAtText: textOrNull(raw.postedAt),
      totalCount: Number.isFinite(Number(raw.totalCount)) ? Math.trunc(Number(raw.totalCount)) : null,
    },
  };
}

/** 输出形状：{ site:'cari', items, count, perSite }。 */
export function buildCariResult(input = {}) {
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

/**
 * 页面内：抽取 Cari 列表页的车辆卡片（序列化进 Chrome，自包含）。
 * 实测结构：article.car-card > .car-title a（标题/链接）、.car-loc（城市）、
 *   .car-post-info .meta-text（发布时间、来源站）、.car-specs .spec（变速箱/年款/里程/燃料）、
 *   .car-price（价格/联系卖家）。
 * 返回 { cards, blocked, emptyHint, hasListingDom, totalCount, finalUrl }。
 */
export function extractCardsFromPage(config = {}) {
  const allowedHosts = Array.isArray(config.allowedHosts) ? config.allowedHosts.map((h) => h.toLowerCase()) : [];
  const clean = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const abs = (href) => {
    if (typeof href !== 'string' || href.trim() === '') return null;
    try {
      const url = new URL(href, location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      if (allowedHosts.length && !allowedHosts.includes(url.hostname.toLowerCase())) return null;
      return url.href;
    } catch {
      return null;
    }
  };
  const bodyText = (document.body?.innerText || '').slice(0, 8000);
  const blocked = /just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard/i
    .test(`${document.title || ''} ${bodyText.slice(0, 800)}`);
  const emptyHint = /no (ads?|adverts?|results?|listings?)|nothing (was )?found|0 (ads?|results?)|aucune annonce|aucun résultat|nenhum anúncio|sem anúncios|não foram encontrados|aucun résultat/i.test(bodyText);

  let totalCount = null;
  const countMatch = bodyText.match(/(?:Showing|Affichage de|Mostrando|A mostrar)\s*([\d.,\s\u00a0]+?)\s*(?:Search results?|R[ée]sultat|resultados?)/i);
  if (countMatch) {
    const n = Number(countMatch[1].replace(/[^\d]/g, ''));
    if (Number.isFinite(n) && n >= 0) totalCount = n;
  }

  const cards = [];
  const seen = new Set();
  for (const article of document.querySelectorAll('article.car-card, .listing-grid .car-card, [class*="car-card"]')) {
    const link = article.querySelector('.car-title a, a.car-media, a[href*="/cars/view/"], a[href]');
    const url = abs(link?.getAttribute('href'));
    if (!url || !/\/(?:cars|voitures|carros)\/view\//i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);

    const titleEl = article.querySelector('.car-title a, .car-title, a.car-media');
    const title = clean(titleEl?.getAttribute('title')) ?? clean(titleEl?.textContent);
    const priceText = clean(article.querySelector('.car-price')?.textContent);
    const city = clean(article.querySelector('.car-loc')?.textContent);
    const metaTexts = [...article.querySelectorAll('.car-post-info .meta-text')]
      .map((el) => clean(el.textContent))
      .filter(Boolean);
    const postedAt = metaTexts[0] ?? null;
    const sourceSite = metaTexts.length > 1 ? metaTexts[metaTexts.length - 1] : null;
    const specs = [...article.querySelectorAll('.car-specs .spec')]
      .map((el) => clean(el.textContent))
      .filter(Boolean);
    let year = null;
    let mileage = null;
    const other = [];
    for (const spec of specs) {
      if (!year && /^(19[7-9]\d|20[0-2]\d)$/.test(spec)) { year = Number(spec); continue; }
      if (!mileage && /\d/.test(spec) && /\bkm\b/i.test(spec)) { mileage = spec; continue; }
      other.push(spec);
    }
    const transmission = other.find((v) => /automatic|automatique|manual|manuelle|semi/i.test(v)) ?? null;
    const fuel = other.find((v) => /petrol|diesel|essence|gasoline|hybrid|hybride|electric|électrique|gpl/i.test(v)) ?? null;

    cards.push({
      url,
      title,
      priceText,
      city,
      postedAt,
      sourceSite,
      year,
      mileage,
      transmission,
      fuel,
      specs,
      totalCount,
    });
  }

  const hasListingDom = cards.length > 0 || Boolean(document.querySelector('article.car-card, .listing-grid, .car-card'));
  return { cards, blocked, emptyHint, hasListingDom, totalCount, finalUrl: location.href };
}
