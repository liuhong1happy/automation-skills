// jiji.listing_publish 的纯函数：
//   - parseJijiUrl：主机白名单 + URL 形状校验
//   - normalizePrice：price 参数（数字或 ₦1,250,000 / 1.2m 文本）归一
//   - normalizeParams：标题/正文/价格/图片/位置/dryRun 边界
//   - buildPublishResult：输出形状
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SITE_ID = 'jiji.ng';
export const SITE_ORIGIN = 'https://jiji.ng';
export const ALLOWED_HOSTS = Object.freeze(['jiji.ng', 'www.jiji.ng']);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 5000;
export const LOCATION_MAX = 120;
export const CATEGORY_MAX = 60;
export const VIN_MAX = 64;
export const IMAGE_MAX = 10;

export const DEFAULT_CATEGORY = 'cars';
export const DEFAULT_ACCOUNT_REF = 'jiji-main';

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

export function isAllowedJijiHost(hostname) {
  return typeof hostname === 'string' && ALLOWED_HOST_SET.has(hostname.toLowerCase());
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

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

export function parseJijiUrl(raw) {
  if (!nonEmptyString(raw)) {
    throw new ParamError('url_not_allowed', 'url is required');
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
  if (!isAllowedJijiHost(url.hostname)) {
    throw new ParamError(
      'url_not_allowed',
      `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`,
    );
  }
  return {
    url: url.href,
    hostname: url.hostname.toLowerCase(),
    pathname: url.pathname,
  };
}

const CURRENCY_PATTERNS = [
  { currency: 'NGN', pattern: /₦|\bngn\b|\bnaira\b/i },
  { currency: 'USD', pattern: /\$|\busd\b|\bdollars?\b/i },
  { currency: 'EUR', pattern: /€|\beur\b|\beuros?\b/i },
  { currency: 'GBP', pattern: /£|\bgbp\b|\bpounds?\b/i },
];

const MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, b: 1e9 });

/** 与采集 skill 同一套规则：₦1,250,000 / 1250000 / 1.2m -> 数字金额 + 币种。 */
export function normalizePrice(raw, options = {}) {
  const defaultCurrency = options.defaultCurrency ?? 'NGN';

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
  for (const entry of CURRENCY_PATTERNS) {
    if (entry.pattern.test(text)) {
      currency = entry.currency;
      break;
    }
  }

  const cleaned = text
    .toLowerCase()
    .replace(/₦|ngn|naira|\$|usd|dollars?|€|eur|euros?|£|gbp|pounds?/g, ' ')
    .replace(/\bmillion\b/g, 'm')
    .replace(/\bbillion\b/g, 'b')
    .replace(/\bthousand\b/g, 'k')
    .replace(/,/g, '');

  const match = cleaned.match(/(\d+(?:\.\d+)?)\s*([kmb])?/);
  if (!match) {
    return { amount: null, currency };
  }

  const value = Number(match[1]);
  const multiplier = match[2] ? MULTIPLIERS[match[2]] : 1;
  const amount = value * multiplier;
  if (!Number.isFinite(amount) || amount < 0) {
    return { amount: null, currency };
  }

  return { amount: Math.round(amount), currency: currency ?? defaultCurrency };
}

function validateText(value, name, min, max) {
  if (typeof value !== 'string') {
    throw new ParamError('invalid_params', `${name} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new ParamError('invalid_params', `${name} must be ${min}-${max} characters`);
  }
  return trimmed;
}

function validateLocation(value) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', 'location is required (e.g. Lagos)');
  }
  const trimmed = value.trim();
  if (trimmed.length > LOCATION_MAX) {
    throw new ParamError('invalid_params', `location must be at most ${LOCATION_MAX} characters`);
  }
  return trimmed;
}

/** imageUrls：最多 10 条，只接受 https 绝对地址；主机在运行时再由 assertPublicHttpUrl 校验。 */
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

function validateAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new ParamError('invalid_params', `${name} must be an absolute path`);
  }
  return value;
}

/**
 * 参数归一：
 *   title/description/location  必填且有长度上限
 *   price                       正数（NGN）；也接受 "₦1,250,000" / "1.2m"
 *   category                    默认 cars
 *   imageUrls                   ≤10，https
 *   dryRun                      默认 true（只填表 + 校验，不提交）
 *   vin                         可选，发布幂等键
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const title = validateText(input.title, 'title', 1, TITLE_MAX);
  const description = validateText(input.description, 'description', 1, DESCRIPTION_MAX);
  const location = validateLocation(input.location);

  const price = normalizePrice(input.price, { defaultCurrency: 'NGN' });
  if (price.amount === null || price.amount <= 0) {
    throw new ParamError('invalid_params', 'price must be a positive NGN amount');
  }
  if (price.currency && price.currency !== 'NGN') {
    throw new ParamError('invalid_params', `price must be in NGN, got ${price.currency}`);
  }

  let category = DEFAULT_CATEGORY;
  if (input.category !== undefined && input.category !== null) {
    if (!nonEmptyString(input.category)) {
      throw new ParamError('invalid_params', 'category must be a non-empty string');
    }
    category = input.category.trim();
    if (category.length > CATEGORY_MAX) {
      throw new ParamError('invalid_params', `category must be at most ${CATEGORY_MAX} characters`);
    }
  }

  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') {
    throw new ParamError('invalid_params', 'dryRun must be a boolean');
  }

  let vin = null;
  if (input.vin !== undefined && input.vin !== null) {
    if (typeof input.vin !== 'string') {
      throw new ParamError('invalid_params', 'vin must be a string');
    }
    // 空串/纯空白视为未提供（可选参数）。
    const trimmedVin = input.vin.trim();
    if (trimmedVin !== '') {
      vin = trimmedVin.toUpperCase();
      if (vin.length > VIN_MAX) {
        throw new ParamError('invalid_params', `vin must be at most ${VIN_MAX} characters`);
      }
    }
  }

  const accountRef = nonEmptyString(input.accountRef) ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF;

  return {
    title,
    description,
    price: price.amount,
    currency: 'NGN',
    category,
    location,
    imageUrls: validateImageUrls(input.imageUrls),
    dryRun: input.dryRun === undefined ? true : input.dryRun,
    vin,
    accountRef,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    profileDir: validateAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: validateAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

/** 输出固定形状：dryRun 时不带 listingUrl；提交成功才带。 */
export function buildPublishResult(dryRun, listingUrl) {
  const result = {
    site: SITE_ID,
    dryRun: Boolean(dryRun),
  };
  if (!dryRun) {
    result.listingUrl = typeof listingUrl === 'string' && listingUrl !== '' ? listingUrl : null;
  }
  return result;
}
