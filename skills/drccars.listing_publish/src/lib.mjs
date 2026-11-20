// drccars.listing_publish 的纯函数：
//   - 参数校验与归一（价格/年份/城市/币种/车况/变速箱/燃料/车身）
//   - 法语枚举归一（去重音、大小写、常见别名）
//   - 表单控件规划（DRCCARS 表单控件没有 name/id，只能按 label / placeholder / 顺序定位）
//   - 提交结果分类（卖家中心 EN ATTENTE vs 公开页 vs 未知）
//   - 维护/限流提示匹配
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SITE_ID = 'drccars.com';
export const SITE_ORIGIN = 'https://www.drccars.com';
export const DASHBOARD_URL = `${SITE_ORIGIN}/dashboard`;
export const SELLER_DASHBOARD_URL = `${SITE_ORIGIN}/dashboard/seller`;
export const NEW_LISTING_URL = `${SITE_ORIGIN}/dashboard/cars/new`;

export const ALLOWED_HOSTS = Object.freeze(['drccars.com', 'www.drccars.com']);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

export const DEFAULT_ACCOUNT_REF = 'drccars-main';
export const DEFAULT_CURRENCY = 'USD';
export const DEFAULT_CONDITION = 'used';
// 站点接受国际号码（+86 也可）；默认用公司对外电话，调用方可用 phone 覆盖。
export const DEFAULT_PHONE = '+8613648091632';
export const DEFAULT_COUNTRY = 'République démocratique du Congo';
export const DEFAULT_ADDRESS = 'Kinshasa, Gombe';

export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 8000;
export const MAKE_MAX = 60;
export const MODEL_MAX = 60;
export const BODY_TYPE_MAX = 40;
export const ADDRESS_MAX = 160;
export const COUNTRY_MAX = 80;
export const VIN_MAX = 64;
export const FEATURE_MAX = 60;
export const FEATURES_MAX_ITEMS = 20;
export const YEAR_MIN = 1980;
export const MILEAGE_MAX = 2_000_000;

// 站点实测（ops/promotion/channels/congo-sites.md）：最多 4 张，每张 ≤3 MB。
export const IMAGE_MAX = 4;
export const IMAGE_MAX_BYTES = 3 * 1024 * 1024;

export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 900000;
export const TIMEOUT_DEFAULT_MS = 300000;

export const CURRENCIES = Object.freeze(['USD', 'CDF']);
export const CITIES = Object.freeze([
  'Kinshasa',
  'Lubumbashi',
  'Goma',
  'Bukavu',
  'Kisangani',
  'Beni',
  'Butembo',
  'Uvira',
]);
export const CONDITION_LABELS = Object.freeze({ used: 'Occasion', new: 'Neuf' });
export const TRANSMISSION_LABELS = Object.freeze({
  automatique: 'Automatique',
  manuelle: 'Manuelle',
});
export const FUEL_LABELS = Object.freeze({
  essence: 'Essence',
  diesel: 'Diesel',
  electrique: 'Électrique',
  hybride: 'Hybride',
});
export const BODY_TYPES = Object.freeze([
  'Sedan',
  'SUV',
  'Hatchback',
  'Pick-up',
  'Van',
  'Coupé',
  'Cabriolet',
  'Break',
]);

// 表单里 <select> 的 DOM 顺序（旧脚本按选项文字逐个 pick，实际顺序如下）。
export const SELECT_ORDER = Object.freeze([
  'currency',
  'condition',
  'make',
  'bodyType',
  'transmission',
  'fuel',
  'city',
]);

// input[type=number] 的 DOM 顺序：Réduction % / Prix de vente / Année / Kilométrage。
export const NUMBER_FIELD_ORDER = Object.freeze([
  'reductionPercent',
  'price',
  'year',
  'mileageKm',
]);

export const FORM_PLACEHOLDERS = Object.freeze({
  title: 'e.g. 2020 Toyota Camry',
  model: 'e.g. Camry',
  phone: '+243812345678',
  address: 'e.g. Kinshasa, Gombe',
});

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

export function isAllowedDrccarsHost(hostname) {
  return typeof hostname === 'string' && ALLOWED_HOST_SET.has(hostname.toLowerCase());
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** 去重音 + 小写 + 合并空白；用于法语枚举与控件文案比较。 */
export function fold(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** 更宽松的比较键：去重音/大小写后只保留字母数字，用于 "Pick-up" 与 "Pickup" 等。 */
export function looseKey(value) {
  return fold(value).replace(/[^a-z0-9]+/g, '');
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

function validateRequiredText(value, name, max) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ParamError('invalid_params', `${name} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new ParamError('invalid_params', `${name} must be at most ${max} characters`);
  }
  return trimmed;
}

function validateOptionalText(value, name, max) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ParamError('invalid_params', `${name} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > max) {
    throw new ParamError('invalid_params', `${name} must be at most ${max} characters`);
  }
  return trimmed;
}

export function isLoginUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return false;
  try {
    return /\/login(?:[/?#]|$)/i.test(new URL(raw).pathname);
  } catch {
    return false;
  }
}

const CURRENCY_ALIASES = new Map([
  ['usd', 'USD'],
  ['us dollar', 'USD'],
  ['us dollars', 'USD'],
  ['dollar', 'USD'],
  ['dollars', 'USD'],
  ['$', 'USD'],
  ['cdf', 'CDF'],
  ['fc', 'CDF'],
  ['franc congolais', 'CDF'],
  ['francs congolais', 'CDF'],
  ['congolese franc', 'CDF'],
  ['congolese francs', 'CDF'],
]);

/** 币种归一：USD / CDF（接受 $、dollar(s)、FC、franc congolais）。 */
export function normalizeCurrency(value) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', `currency is required (${CURRENCIES.join(' / ')})`);
  }
  const canonical = CURRENCY_ALIASES.get(fold(value));
  if (!canonical) {
    throw new ParamError(
      'invalid_params',
      `currency must be one of: ${CURRENCIES.join(', ')} (got ${value})`,
    );
  }
  return canonical;
}

const MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, b: 1e9 });

/**
 * 价格归一：接受 10263 / "10 263" / "10,263" / "USD 10,263" / "$10,263" /
 * "CDF 6 014 000" / "1.2m"。返回 { amount, currency }，amount 为整数。
 * 不换算币种，只识别文本里的币种符号。
 */
export function normalizePrice(raw, options = {}) {
  const defaultCurrency = options.defaultCurrency ?? DEFAULT_CURRENCY;

  if (raw === null || raw === undefined) {
    return { amount: null, currency: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { amount: null, currency: null };
    return { amount: Math.round(raw), currency: defaultCurrency };
  }
  if (typeof raw !== 'string') {
    return { amount: null, currency: null };
  }

  const text = raw.trim();
  if (text === '') return { amount: null, currency: null };

  let currency = null;
  if (/cdf|\bfc\b|francs? congolais/i.test(text)) currency = 'CDF';
  else if (/usd|\$|dollars?/i.test(text)) currency = 'USD';

  let cleaned = fold(text)
    .replace(/usd|cdf|dollars?|francs? congolais|\bfc\b|\$/g, ' ')
    // 法语千分位：普通空格、不换行空格、窄不换行空格
    .replace(/[\s\u00a0\u202f]/g, '')
    .replace(/[,']/g, '')
    .replace(/\u2019/g, '')
    .replace(/\bmillion\b/g, 'm')
    .replace(/\bmille\b/g, 'k')
    .replace(/\bbillion\b/g, 'b');

  // "10.263" 在法语里是 10 263，而不是 10.263。
  if (/^\d{1,3}(?:\.\d{3})+$/.test(cleaned)) cleaned = cleaned.replace(/\./g, '');

  const match = cleaned.match(/^(\d+(?:\.\d+)?)([kmb])?$/);
  if (!match) return { amount: null, currency };

  const value = Number(match[1]) * (match[2] ? MULTIPLIERS[match[2]] : 1);
  if (!Number.isFinite(value) || value < 0) return { amount: null, currency };
  return { amount: Math.round(value), currency: currency ?? defaultCurrency };
}

const CONDITION_ALIASES = new Map([
  ['used', 'Occasion'],
  ['occasion', 'Occasion'],
  ['occasions', 'Occasion'],
  ['seconde main', 'Occasion'],
  ['deuxieme main', 'Occasion'],
  ['new', 'Neuf'],
  ['neuf', 'Neuf'],
  ['neuve', 'Neuf'],
  ['brand new', 'Neuf'],
  ['0 km', 'Neuf'],
]);

/** 车况归一：used/occasion -> Occasion，new/neuf -> Neuf。 */
export function normalizeCondition(value) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', 'condition is required (used / new)');
  }
  const canonical = CONDITION_ALIASES.get(fold(value));
  if (!canonical) {
    throw new ParamError(
      'invalid_params',
      `condition must be used or new (Occasion / Neuf), got ${value}`,
    );
  }
  return canonical;
}

const TRANSMISSION_ALIASES = new Map([
  ['automatique', 'Automatique'],
  ['automatic', 'Automatique'],
  ['auto', 'Automatique'],
  ['at', 'Automatique'],
  ['bva', 'Automatique'],
  ['manuelle', 'Manuelle'],
  ['manual', 'Manuelle'],
  ['mt', 'Manuelle'],
  ['mecanique', 'Manuelle'],
  ['bvm', 'Manuelle'],
]);

/** 变速箱归一：automatique/auto/AT -> Automatique，manuelle/MT -> Manuelle。 */
export function normalizeTransmission(value) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', 'transmission is required (automatique / manuelle)');
  }
  const canonical = TRANSMISSION_ALIASES.get(fold(value));
  if (!canonical) {
    throw new ParamError(
      'invalid_params',
      `transmission must be automatique or manuelle, got ${value}`,
    );
  }
  return canonical;
}

const FUEL_ALIASES = new Map([
  ['essence', 'Essence'],
  ['petrol', 'Essence'],
  ['gasoline', 'Essence'],
  ['diesel', 'Diesel'],
  ['gasoil', 'Diesel'],
  ['gazole', 'Diesel'],
  ['electrique', 'Électrique'],
  ['electric', 'Électrique'],
  ['ev', 'Électrique'],
  ['bev', 'Électrique'],
  ['hybride', 'Hybride'],
  ['hybrid', 'Hybride'],
  ['hev', 'Hybride'],
  ['phev', 'Hybride'],
  ['plug in hybrid', 'Hybride'],
]);

/** 燃料归一：去重音，électrique/electric/EV -> Électrique。 */
export function normalizeFuel(value) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', 'fuel is required (essence / diesel / electrique / hybride)');
  }
  const canonical = FUEL_ALIASES.get(fold(value));
  if (!canonical) {
    throw new ParamError(
      'invalid_params',
      `fuel must be essence, diesel, electrique or hybride (got ${value})`,
    );
  }
  return canonical;
}

const CITY_BY_KEY = new Map(CITIES.map((city) => [fold(city), city]));

/** 城市归一：大小写/重音不敏感，必须在站点下拉列表里。 */
export function normalizeCity(value) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', `city is required (${CITIES.join(', ')})`);
  }
  const canonical = CITY_BY_KEY.get(fold(value));
  if (!canonical) {
    throw new ParamError(
      'invalid_params',
      `city must be one of: ${CITIES.join(', ')} (got ${value})`,
    );
  }
  return canonical;
}

const BODY_TYPE_ALIASES = new Map([
  ['sedan', 'Sedan'],
  ['berline', 'Sedan'],
  ['saloon', 'Sedan'],
  ['suv', 'SUV'],
  ['4x4', 'SUV'],
  ['sport utility', 'SUV'],
  ['hatchback', 'Hatchback'],
  ['compacte', 'Hatchback'],
  ['pickup', 'Pick-up'],
  ['pick up', 'Pick-up'],
  ['pick-up', 'Pick-up'],
  ['van', 'Van'],
  ['minivan', 'Van'],
  ['monospace', 'Van'],
  ['coupe', 'Coupé'],
  ['cabriolet', 'Cabriolet'],
  ['convertible', 'Cabriolet'],
  ['break', 'Break'],
  ['estate', 'Break'],
  ['wagon', 'Break'],
]);

/** 车身归一：常见法语/英语别名 -> 站点文案；未知值原样透传（运行时按选项文字匹配）。 */
export function normalizeBodyType(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ParamError('invalid_params', 'bodyType must be a string');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const canonical = BODY_TYPE_ALIASES.get(fold(trimmed));
  if (canonical) return canonical;
  if (trimmed.length > BODY_TYPE_MAX) {
    throw new ParamError('invalid_params', `bodyType must be at most ${BODY_TYPE_MAX} characters`);
  }
  return trimmed;
}

/** 电话号码：接受 +86 等国际格式；归一为 +digits 或 digits，7–15 位数字。 */
export function normalizePhone(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ParamError('invalid_params', 'phone is required');
  }
  const trimmed = value.trim();
  const plus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) {
    throw new ParamError(
      'invalid_params',
      'phone must contain 7-15 digits; international format (+86 ...) is accepted',
    );
  }
  return `${plus ? '+' : ''}${digits}`;
}

/** 年份：1980..当前年份+1；缺省返回 null。 */
export function normalizeYear(value, now = new Date()) {
  if (value === undefined || value === null || value === '') return null;
  let year;
  if (typeof value === 'number' && Number.isInteger(value)) {
    year = value;
  } else if (typeof value === 'string' && /^\d{4}$/.test(value.trim())) {
    year = Number(value.trim());
  } else {
    throw new ParamError('invalid_params', 'year must be an integer year (e.g. 2018)');
  }
  const upper = now.getUTCFullYear() + 1;
  if (year < YEAR_MIN || year > upper) {
    throw new ParamError('invalid_params', `year must be ${YEAR_MIN}-${upper}`);
  }
  return year;
}

/** 里程：0..2,000,000；缺省返回 null。 */
export function normalizeMileage(value) {
  if (value === undefined || value === null || value === '') return null;
  let mileage;
  if (typeof value === 'number' && Number.isFinite(value)) {
    mileage = Math.trunc(value);
  } else if (typeof value === 'string' && /^\d[\d\s,]*$/.test(value.trim())) {
    mileage = Number(value.trim().replace(/[\s,]/g, ''));
  } else {
    throw new ParamError('invalid_params', 'mileageKm must be a non-negative integer');
  }
  if (!Number.isInteger(mileage) || mileage < 0 || mileage > MILEAGE_MAX) {
    throw new ParamError('invalid_params', `mileageKm must be 0-${MILEAGE_MAX}`);
  }
  return mileage;
}

function validateImageUrls(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ParamError('invalid_params', 'imageUrls must be an array');
  }
  if (value.length > IMAGE_MAX) {
    throw new ParamError('invalid_params', `imageUrls must contain at most ${IMAGE_MAX} items`);
  }
  const urls = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new ParamError('invalid_params', 'imageUrls items must be non-empty strings');
    }
    let url;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new ParamError('invalid_params', `imageUrls item is not a valid URI: ${raw}`);
    }
    if (url.protocol !== 'https:') {
      throw new ParamError('invalid_params', `imageUrls item must be https: ${raw}`);
    }
    if (url.username || url.password) {
      throw new ParamError('invalid_params', 'imageUrls item must not contain credentials');
    }
    urls.push(url.href);
  }
  return urls;
}

function validateImagePaths(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ParamError('invalid_params', 'images must be an array');
  }
  if (value.length > IMAGE_MAX) {
    throw new ParamError('invalid_params', `images must contain at most ${IMAGE_MAX} items`);
  }
  const paths = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new ParamError('invalid_params', 'images items must be non-empty strings');
    }
    if (!raw.startsWith('/')) {
      throw new ParamError('invalid_params', `images item must be an absolute path: ${raw}`);
    }
    paths.push(raw.trim());
  }
  return paths;
}

const FEATURE_ALIASES = new Map([
  ['toit ouvrant', 'Toit ouvrant'],
  ['sunroof', 'Toit ouvrant'],
  ['toit panoramique', 'Toit panoramique'],
  ['panoramic roof', 'Toit panoramique'],
  ['sieges en cuir', 'Sièges en cuir'],
  ['cuir', 'Sièges en cuir'],
  ['leather seats', 'Sièges en cuir'],
  ['leather', 'Sièges en cuir'],
  ['climatisation', 'Climatisation'],
  ['clim', 'Climatisation'],
  ['ac', 'Climatisation'],
  ['air conditioning', 'Climatisation'],
  ['camera de recul', 'Caméra de recul'],
  ['rear camera', 'Caméra de recul'],
  ['reversing camera', 'Caméra de recul'],
  ['gps', 'GPS'],
  ['navigation', 'GPS'],
  ['bluetooth', 'Bluetooth'],
  ['regulateur de vitesse', 'Régulateur de vitesse'],
  ['cruise control', 'Régulateur de vitesse'],
  ['jantes alliage', 'Jantes alliage'],
  ['alloy wheels', 'Jantes alliage'],
  ['sieges chauffants', 'Sièges chauffants'],
  ['heated seats', 'Sièges chauffants'],
]);

const DOC_ALIASES = new Map([
  ['dgda', 'DGDA'],
  ['carte rose', 'Carte rose'],
  ['pink slip', 'Carte rose'],
  ['carte grise', 'Carte rose'],
  ['controle technique', 'Contrôle technique récent'],
  ['controle technique recent', 'Contrôle technique récent'],
  ['technical control', 'Contrôle technique récent'],
  ['roadworthiness', 'Contrôle technique récent'],
]);

function normalizeLabelList(value, name, aliases) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ParamError('invalid_params', `${name} must be an array`);
  }
  if (value.length > FEATURES_MAX_ITEMS) {
    throw new ParamError('invalid_params', `${name} must contain at most ${FEATURES_MAX_ITEMS} items`);
  }
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new ParamError('invalid_params', `${name} items must be non-empty strings`);
    }
    const trimmed = item.trim();
    const canonical = aliases.get(fold(trimmed)) ?? trimmed;
    if (canonical.length > FEATURE_MAX) {
      throw new ParamError('invalid_params', `${name} item must be at most ${FEATURE_MAX} characters`);
    }
    const key = fold(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(canonical);
  }
  return out;
}

/** 配置勾选：常见别名（sunroof/leather/AC/...）归一为站点法语文案；未知项原样透传。 */
export function normalizeFeatures(value) {
  return normalizeLabelList(value, 'features', FEATURE_ALIASES);
}

/** Documents 勾选：DGDA / carte rose / contrôle technique。 */
export function normalizeDocs(value) {
  return normalizeLabelList(value, 'docs', DOC_ALIASES);
}

function validateSourceUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ParamError('invalid_params', 'sourceUrl must be a string');
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ParamError('invalid_params', 'sourceUrl must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ParamError('invalid_params', `sourceUrl must be http(s): ${value}`);
  }
  if (url.username || url.password) {
    throw new ParamError('invalid_params', 'sourceUrl must not contain credentials');
  }
  return url.href;
}

function validateAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new ParamError('invalid_params', `${name} must be an absolute path`);
  }
  return value;
}

/** 描述是否向买家说明车在中国/EXW（只用于告警，不自动改写调用方文案）。 */
export function descriptionMentionsExw(text) {
  if (typeof text !== 'string') return false;
  return /\bexw\b|ex-?works|\bchine\b|\bchinois\b|\bchina\b|\bfob\b|\bcif\b|\bexport\b/i.test(text);
}

export function maxYear(now = new Date()) {
  return now.getUTCFullYear() + 1;
}

export function normalizeParams(raw, options = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const now = options?.now instanceof Date ? options.now : new Date();

  const title = validateRequiredText(input.title, 'title', TITLE_MAX);
  const description = validateRequiredText(input.description, 'description', DESCRIPTION_MAX);

  const currency = input.currency === undefined || input.currency === null || input.currency === ''
    ? DEFAULT_CURRENCY
    : normalizeCurrency(input.currency);

  const priceInfo = normalizePrice(input.price, { defaultCurrency: currency });
  if (priceInfo.amount === null || priceInfo.amount <= 0) {
    throw new ParamError('invalid_params', 'price must be a positive amount');
  }
  if (priceInfo.currency && priceInfo.currency !== currency) {
    throw new ParamError(
      'invalid_params',
      `price text says ${priceInfo.currency} but currency param is ${currency}`,
    );
  }

  const conditionInput = input.condition === undefined || input.condition === null || input.condition === ''
    ? DEFAULT_CONDITION
    : input.condition;
  const condition = normalizeCondition(conditionInput);

  const transmission = input.transmission === undefined
    || input.transmission === null
    || input.transmission === ''
    ? null
    : normalizeTransmission(input.transmission);

  const fuel = input.fuel === undefined || input.fuel === null || input.fuel === ''
    ? null
    : normalizeFuel(input.fuel);

  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') {
    throw new ParamError('invalid_params', 'dryRun must be a boolean');
  }
  const dryRun = input.dryRun === undefined ? true : input.dryRun;

  const images = validateImagePaths(input.images);
  const imageUrls = validateImageUrls(input.imageUrls);
  if (images.length + imageUrls.length > IMAGE_MAX) {
    throw new ParamError(
      'invalid_params',
      `images + imageUrls must contain at most ${IMAGE_MAX} items (DRCCARS allows ${IMAGE_MAX} photos)`,
    );
  }

  let vin = null;
  if (input.vin !== undefined && input.vin !== null) {
    if (typeof input.vin !== 'string') {
      throw new ParamError('invalid_params', 'vin must be a string');
    }
    const trimmed = input.vin.trim();
    if (trimmed !== '') {
      vin = trimmed.toUpperCase();
      if (vin.length > VIN_MAX) {
        throw new ParamError('invalid_params', `vin must be at most ${VIN_MAX} characters`);
      }
    }
  }

  const phoneInput = input.phone === undefined || input.phone === null || input.phone === ''
    ? DEFAULT_PHONE
    : input.phone;
  const whatsapp = input.whatsapp === undefined || input.whatsapp === null || input.whatsapp === ''
    ? null
    : normalizePhone(input.whatsapp);

  return {
    title,
    description,
    descriptionWarnsExw: descriptionMentionsExw(description),
    price: priceInfo.amount,
    currency,
    condition,
    make: validateRequiredText(input.make, 'make', MAKE_MAX),
    model: validateRequiredText(input.model, 'model', MODEL_MAX),
    year: normalizeYear(input.year, now),
    mileageKm: normalizeMileage(input.mileageKm),
    bodyType: normalizeBodyType(input.bodyType),
    transmission,
    fuel,
    city: normalizeCity(input.city),
    phone: normalizePhone(phoneInput),
    whatsapp,
    address: validateOptionalText(input.address, 'address', ADDRESS_MAX),
    country: validateOptionalText(input.country, 'country', COUNTRY_MAX) ?? DEFAULT_COUNTRY,
    images,
    imageUrls,
    features: normalizeFeatures(input.features),
    docs: normalizeDocs(input.docs),
    dryRun,
    vin,
    sourceUrl: validateSourceUrl(input.sourceUrl),
    accountRef: nonEmptyString(input.accountRef) ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    profileDir: validateAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: validateAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

/**
 * 表单控件规划。DRCCARS 表单控件没有 name/id，执行层只能按：
 *   - click-text：按精确文案点（Type d'annonce = À vendre）
 *   - select-option：在所有 <select> 里找包含目标选项文字的那个
 *   - number-index：input[type=number] 的 DOM 顺序
 *   - placeholder：按 placeholder 定位
 *   - checkbox-labels：按 label 文案点勾选
 *   - label-or-unlabeled-text：Pays 只有 label（或唯一无 placeholder 的 text input）
 * 返回数组的顺序就是执行层的填写顺序；select 的 order 是 DOM 顺序（0..6）。
 */
export function planFormSteps(normalized) {
  const steps = [];
  steps.push({ field: 'adType', strategy: 'click-text', text: 'À vendre' });
  steps.push({
    field: 'images',
    strategy: 'file-input',
    count: (normalized.images?.length ?? 0) + (normalized.imageUrls?.length ?? 0),
  });
  steps.push({
    field: 'title',
    strategy: 'placeholder',
    placeholder: FORM_PLACEHOLDERS.title,
    value: normalized.title,
  });
  steps.push({
    field: 'description',
    strategy: 'textarea',
    index: 0,
    value: normalized.description,
  });
  steps.push({
    field: 'currency',
    strategy: 'select-option',
    order: SELECT_ORDER.indexOf('currency'),
    value: normalized.currency,
  });
  steps.push({
    field: 'condition',
    strategy: 'select-option',
    order: SELECT_ORDER.indexOf('condition'),
    value: normalized.condition,
  });
  steps.push({
    field: 'price',
    strategy: 'number-index',
    index: NUMBER_FIELD_ORDER.indexOf('price'),
    value: String(normalized.price),
  });
  if (normalized.year !== null && normalized.year !== undefined) {
    steps.push({
      field: 'year',
      strategy: 'number-index',
      index: NUMBER_FIELD_ORDER.indexOf('year'),
      value: String(normalized.year),
    });
  }
  steps.push({
    field: 'make',
    strategy: 'select-option',
    order: SELECT_ORDER.indexOf('make'),
    value: normalized.make,
    fallbackOption: 'Autre',
  });
  steps.push({
    field: 'model',
    strategy: 'placeholder',
    placeholder: FORM_PLACEHOLDERS.model,
    value: normalized.model,
  });
  if (normalized.mileageKm !== null && normalized.mileageKm !== undefined) {
    steps.push({
      field: 'mileageKm',
      strategy: 'number-index',
      index: NUMBER_FIELD_ORDER.indexOf('mileageKm'),
      value: String(normalized.mileageKm),
    });
  }
  if (normalized.bodyType) {
    steps.push({
      field: 'bodyType',
      strategy: 'select-option',
      order: SELECT_ORDER.indexOf('bodyType'),
      value: normalized.bodyType,
    });
  }
  if (normalized.transmission) {
    steps.push({
      field: 'transmission',
      strategy: 'select-option',
      order: SELECT_ORDER.indexOf('transmission'),
      value: normalized.transmission,
    });
  }
  if (normalized.fuel) {
    steps.push({
      field: 'fuel',
      strategy: 'select-option',
      order: SELECT_ORDER.indexOf('fuel'),
      value: normalized.fuel,
    });
  }
  if (normalized.features?.length) {
    steps.push({ field: 'features', strategy: 'checkbox-labels', values: normalized.features });
  }
  if (normalized.docs?.length) {
    steps.push({ field: 'docs', strategy: 'checkbox-labels', values: normalized.docs });
  }
  steps.push({
    field: 'city',
    strategy: 'select-option',
    order: SELECT_ORDER.indexOf('city'),
    value: normalized.city,
  });
  steps.push({
    field: 'country',
    strategy: 'label-or-unlabeled-text',
    label: 'Pays',
    value: normalized.country,
  });
  steps.push({
    field: 'phone',
    strategy: 'placeholder',
    placeholder: FORM_PLACEHOLDERS.phone,
    index: 0,
    value: normalized.phone,
  });
  if (normalized.whatsapp) {
    steps.push({
      field: 'whatsapp',
      strategy: 'placeholder',
      placeholder: FORM_PLACEHOLDERS.phone,
      index: 1,
      value: normalized.whatsapp,
    });
  }
  steps.push({
    field: 'address',
    strategy: 'placeholder',
    placeholder: FORM_PLACEHOLDERS.address,
    value: normalized.address ?? DEFAULT_ADDRESS,
  });
  return steps;
}

// 法语维护 / 限流提示。命中说明没拿到发布表单，本次确定未提交。
const NOTICE_PATTERNS = [
  /maintenance/i,
  /trop de (?:demandes|requetes|requêtes)/i,
  /(?:reessayer|réessayer|reessayez|réessayez)\s+(?:plus tard|dans quelques?)/i,
  /temporairement (?:indisponible|inaccessible|restreint|bloquee?|bloquée?)/i,
  /(?:limite|quota|nombre maximum)[^.]{0,40}(?:atteint|atteinte|depasse|dépassé|dépassée)/i,
  /service (?:momentanement |momentanément )?indisponible/i,
  /site (?:est )?en maintenance/i,
  /trop d.annonces/i,
  /limite[^.]{0,40}annonces/i,
  /acces (?:temporairement )?(?:restreint|refuse|refusé)/i,
];

/**
 * 从页面可见文字里识别法语维护/限流提示，命中返回那一行（截断 200 字符）。
 * @param {string} text
 * @returns {string | null}
 */
export function matchNotice(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of NOTICE_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

/**
 * 卖家中心登录/加载状态：
 *   - login：URL 是 /login 或有密码框
 *   - loading：页面仍显示 Chargement…
 *   - dashboard：URL 在 /dashboard 下且已有内容，或出现卖家中心文案
 *   - unknown
 */
export function classifyDashboardState({ url = '', bodyText = '', hasPasswordInput = false } = {}) {
  if (hasPasswordInput || isLoginUrl(url)) return 'login';
  const body = String(bodyText ?? '').trim();
  // 只在整页还是加载壳时才判 loading；卖家中心某些卡片单独显示 Chargement 不算。
  if (/chargement|loading/i.test(body) && body.length < 200) return 'loading';

  let pathname = '';
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = '';
  }
  if (pathname.startsWith('/dashboard')) {
    // /dashboard 空壳（Next.js 还没 hydrate）也按 loading 等，避免过早判定。
    return body.length < 10 ? 'loading' : 'dashboard';
  }
  if (/tableau de bord|mes annonces|mes vehicules|seller|dashboard/i.test(body)) {
    return 'dashboard';
  }
  return 'unknown';
}

const PENDING_RE = /en attente|soumis pour validation|en attente de (?:revue|validation)|pending review/i;
const PUBLISHED_DASHBOARD_RE = /stock en ligne|annonce (?:est )?publi[ée]e|annonces? publi[ée]e/i;
const PUBLIC_NOT_FOUND_RE = /car not found|annonce introuvable|page not found|\b404\b/i;

/**
 * 提交结果分类：
 *   - dashboardText 里 EN ATTENTE / Soumis pour validation -> pending_review
 *   - dashboardText 里 STOCK EN LIGNE / Annonce publiée -> published
 *   - 公开页 200 且不是 Car not found -> published（审核前 404 不算失败）
 *   - Supabase REST POST rest/v1/cars 2xx -> pending_review
 *   - 其余 -> unknown（调用方必须转 post_unknown，不能报 failed）
 */
export function classifySubmitOutcome(signals = {}) {
  const s = signals ?? {};
  const dashboardText = String(s.dashboardText ?? '');
  const bodyText = String(s.bodyText ?? '');
  const publicText = String(s.publicText ?? '');
  const restUrl = String(s.restUrl ?? '');
  const restStatus = Number(s.restStatus);

  if (PENDING_RE.test(dashboardText)) return 'pending_review';
  if (PUBLISHED_DASHBOARD_RE.test(dashboardText)) return 'published';
  if (PENDING_RE.test(bodyText)) return 'pending_review';

  const publicNotFound = PUBLIC_NOT_FOUND_RE.test(publicText) || Number(s.publicStatus) === 404;
  if (!publicNotFound && Number(s.publicStatus) === 200) return 'published';
  // 提交后浏览器直接落到公开详情页 /cars/<uuid>：内容不是 Car not found 即已上线。
  const publicUrl = String(s.publicUrl ?? '');
  if (!publicNotFound && /\/cars\/[0-9a-f-]{20,}/i.test(publicUrl) && publicText.trim().length > 40) {
    return 'published';
  }

  if (Number.isFinite(restStatus)
    && restStatus >= 200
    && restStatus < 300
    && /\/rest\/v1\/cars\b/i.test(restUrl)) {
    return 'pending_review';
  }
  return 'unknown';
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** 从 REST 响应 / dashboard HTML / URL 里提取车内 listing id（UUID）。 */
export function extractListingId(...texts) {
  for (const text of texts) {
    if (typeof text !== 'string' || text === '') continue;
    const match = text.match(UUID_RE);
    if (match) return match[0].toLowerCase();
  }
  return null;
}

export function buildPublicListingUrl(listingId) {
  return listingId ? `${SITE_ORIGIN}/cars/${listingId}` : null;
}

/**
 * 输出固定形状。pending_review 时 listingUrl 为 null（审核前公开页 404）；
 * dryRun 时 listingId/listingUrl/status/submittedAt 均为 null。
 */
export function buildListingResult(input = {}) {
  return {
    dryRun: Boolean(input.dryRun),
    listingId: input.listingId ?? null,
    listingUrl: input.listingUrl ?? null,
    status: input.status ?? null,
    title: input.title,
    price: input.price,
    currency: input.currency,
    attachments: input.attachments ?? 0,
    submittedAt: input.submittedAt ?? null,
  };
}
