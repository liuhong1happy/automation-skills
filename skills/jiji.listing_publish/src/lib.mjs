// jiji.listing_publish 的纯函数：
//   - parseJijiUrl：主机白名单 + URL 形状校验
//   - normalizePrice：price 参数（数字或 ₦1,250,000 / 1.2m 文本）归一
//   - normalizeParams：两页向导的标题/车况/位置/图片/dryRun 边界
//   - classifyJijiPage / summarizeWizardState：按 DOM 信号判断当前向导步骤
//   - buildPage2Fields：第 2 页字段映射
//   - buildPublishResult：输出形状
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SITE_ID = 'jiji.ng';
export const SITE_ORIGIN = 'https://jiji.ng';
export const ALLOWED_HOSTS = Object.freeze(['jiji.ng', 'www.jiji.ng']);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

export const TITLE_MAX = 120;
// 站点实测（ops/promotion/channels/jiji.md）：描述上限 350 字符，超出会被站点拒绝。
export const DESCRIPTION_MAX = 350;
export const CATEGORY_MAX = 60;
export const VIN_MAX = 64;
export const MAKE_MAX = 60;
export const MODEL_MAX = 60;
export const COLOR_MAX = 40;
export const REGION_MAX = 80;
export const YEAR_MIN = 1980;
// 尼日利亚本地号码：0 + 10 位数字（共 11 位）。
export const PHONE_RE = /^0\d{10}$/;

// 站点实测：Cars 类目要求 5–20 张图，单张 ≤10MB。
export const IMAGE_MIN = 5;
export const IMAGE_MAX = 20;
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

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

function validateShortText(value, name, max) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', `${name} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new ParamError('invalid_params', `${name} must be at most ${max} characters`);
  }
  return trimmed;
}

function validateDescription(value) {
  if (typeof value !== 'string') {
    throw new ParamError('invalid_params', 'description is required');
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new ParamError('invalid_params', 'description must not be blank');
  }
  return trimmed;
}

export function maxYear(now = new Date()) {
  return now.getUTCFullYear() + 1;
}

function validateYear(value, now) {
  let year;
  if (typeof value === 'number' && Number.isInteger(value)) {
    year = value;
  } else if (typeof value === 'string' && /^\d{4}$/.test(value.trim())) {
    year = Number(value.trim());
  } else {
    throw new ParamError('invalid_params', 'year must be an integer year (e.g. 2018)');
  }
  const upper = maxYear(now);
  if (year < YEAR_MIN || year > upper) {
    throw new ParamError('invalid_params', `year must be ${YEAR_MIN}-${upper}`);
  }
  return year;
}

function validatePhone(value) {
  if (typeof value !== 'string') {
    throw new ParamError('invalid_params', 'phone is required');
  }
  const trimmed = value.trim();
  if (!PHONE_RE.test(trimmed)) {
    throw new ParamError(
      'invalid_params',
      'phone must be a Nigerian local number: 0 + 10 digits (e.g. 08031234567)',
    );
  }
  return trimmed;
}

const CONDITION_ALIASES = new Map([
  ['brand new', 'Brand New'],
  ['new', 'Brand New'],
  ['foreign used', 'Foreign Used'],
  ['foreign', 'Foreign Used'],
  ['used abroad', 'Foreign Used'],
  ['nigerian used', 'Nigerian Used'],
  ['locally used', 'Nigerian Used'],
  ['nigerian', 'Nigerian Used'],
  ['salvaged', 'Salvaged'],
  ['salvage', 'Salvaged'],
]);

/** 车况枚举归一：接受常见的英文写法/缩写，返回站点下拉的规范文案。 */
export function normalizeCondition(value) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', 'condition is required');
  }
  const key = value.trim().toLowerCase().replace(/\s+/g, ' ');
  const canonical = CONDITION_ALIASES.get(key);
  if (!canonical) {
    throw new ParamError(
      'invalid_params',
      `condition must be one of: Brand New, Foreign Used, Nigerian Used, Salvaged (got ${value})`,
    );
  }
  return canonical;
}

const TRANSMISSION_ALIASES = new Map([
  ['automatic', 'Automatic'],
  ['auto', 'Automatic'],
  ['at', 'Automatic'],
  ['manual', 'Manual'],
  ['mt', 'Manual'],
  ['cvt', 'CVT'],
]);

/** 变速箱枚举归一：auto/at -> Automatic，mt -> Manual。 */
export function normalizeTransmission(value) {
  if (!nonEmptyString(value)) {
    throw new ParamError('invalid_params', 'transmission is required');
  }
  const key = value.trim().toLowerCase().replace(/\s+/g, ' ');
  const canonical = TRANSMISSION_ALIASES.get(key);
  if (!canonical) {
    throw new ParamError(
      'invalid_params',
      `transmission must be one of: Automatic, Manual, CVT (got ${value})`,
    );
  }
  return canonical;
}

/** 描述截断到站点上限（350）；去掉尾部空白，避免截到半个空格。 */
export function truncateDescription(value, max = DESCRIPTION_MAX) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max).replace(/\s+$/, '');
}

/** imageUrls：最多 20 条，只接受 https 绝对地址；主机在运行时再由 assertPublicHttpUrl 校验。 */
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
    // 去重，避免同一张图重复计入门槛（Jiji 至少 5 张不同照片）。
    if (!urls.includes(url.href)) urls.push(url.href);
  }
  return urls;
}

/** sourceUrl 只做记录，不访问；仍要求 http(s) 绝对地址。 */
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

// Jiji 的限流 / 免费额度 / 维护提示（含中文界面）。命中说明没拿到发布表单，
// 本次确定没提交，按「稍后重试」处理，而不是立刻重试的 publish_failed。
const RATE_LIMIT_PATTERNS = [
  /you(?:'| a)ve reached the limit of free ads/i,
  /too many (?:requests|ads|posts)/i,
  /temporarily (?:blocked|restricted|unavailable)/i,
  /(?:down for|under) maintenance|maintenance mode/i,
  /免费广告.{0,12}上限/,
  /请求(?:过于|太)频繁/,
  /网站维护|系统维护/,
];

/**
 * 只在错误/提示容器里找限流文案；整页文本仅在「没有表单字段」时使用，
 * 避免把车源标题/描述里的普通文字误判成限流（Jiji 页面有大量 UGC）。
 * 纯函数，便于单测。
 */
export function selectNoticeText({ alertText = '', bodyText = '', hasFormFields = true } = {}) {
  const alerts = typeof alertText === 'string' ? alertText.trim() : '';
  if (alerts !== '') return alerts.slice(0, 4000);
  if (hasFormFields) return '';
  return typeof bodyText === 'string' ? bodyText.slice(0, 4000) : '';
}

/**
 * 上传后的图片数量门槛：真实发布必须 ≥ required，dryRun 允许更少但给 warning。
 * 纯函数，便于单测。
 */
export function imageCountGate({ attached = 0, required = IMAGE_MIN, dryRun = true } = {}) {
  const count = Number.isFinite(Number(attached)) ? Number(attached) : 0;
  return {
    ok: Boolean(dryRun) || count >= required,
    warning: count < required,
    attached: count,
    required,
  };
}

/**
 * 从页面可见文字里识别限流/额度/维护提示，命中返回那一行（截断 200 字符）。
 * 纯函数，便于单测。
 * @param {string} text
 * @returns {string | null}
 */
export function matchRateLimitNotice(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RATE_LIMIT_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

export const WIZARD_STEPS = Object.freeze([
  'login',
  'sell_choice',
  'page1',
  'page2',
  'listing',
  'unknown',
]);

const WIZARD_FLAGS = Object.freeze([
  'hasLoginPassword',
  'hasFileInput',
  'hasCategory',
  'hasState',
  'hasArea',
  'hasMake',
  'hasModel',
  'hasYear',
  'hasColor',
  'hasCondition',
  'hasTransmission',
  'hasPhone',
  'hasDescription',
  'hasPrice',
  'hasPostAdvertDialog',
]);

// 「Post advert」在不同版本/语言里可能是 Post Ad / Post an ad / Post your ad。
// 分类与点击必须共用同一套匹配，避免「检测到了却点不到」。
export const POST_ADVERT_LABEL = /^(?:post advert|post ad|post an ad|post your ad)$/i;
export const SELL_CHOICE_HEADING = /choose|how to sell|sell your car|选择|出售|sell and get paid/i;

export function isPostAdvertLabel(text) {
  return typeof text === 'string' && POST_ADVERT_LABEL.test(text.replace(/\s+/g, ' ').trim());
}

/**
 * 判断一个弹窗是不是「Choose, how to sell your car」。
 * 优先看标题 + Post advert 选项；文案改版时用「恰好两个选项，其中一个是收车服务」兜底。
 * 纯函数，便于单测。
 */
export function looksLikeSellChoiceDialog({ headingText = '', buttonLabels = [] } = {}) {
  const labels = (Array.isArray(buttonLabels) ? buttonLabels : [])
    .map((label) => String(label || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!labels.some(isPostAdvertLabel)) return false;
  const heading = typeof headingText === 'string' ? headingText : '';
  if (SELL_CHOICE_HEADING.test(heading)) return true;
  return labels.length === 2
    && labels.some((label) => /sell and get paid|instant|收车|立即出售/i.test(label));
}

/**
 * 根据 DOM 探测信号判断当前处在 Jiji 发布向导的哪一步。
 * 不依赖按钮文案：优先看字段结构，按钮/弹窗只用于 sell_choice 判定。
 * @param {object} signals readWizardSignals 的返回值
 * @returns {'login'|'sell_choice'|'page1'|'page2'|'listing'|'unknown'}
 */
export function classifyJijiPage(signals = {}) {
  const s = signals ?? {};
  if (s.loginPath || s.hasLoginPassword) return 'login';
  if (s.hasPostAdvertDialog) return 'sell_choice';
  // 第 2 页有车辆属性字段；第 1 页只有类目/位置/图片。
  if (s.hasMake || s.hasModel || s.hasYear || s.hasColor || s.hasCondition || s.hasTransmission) {
    return 'page2';
  }
  if (s.listingPath) return 'listing';
  if (s.hasFileInput || s.hasCategory || s.hasState || s.hasArea) return 'page1';
  return 'unknown';
}

/** 把信号压成一行，用在 selector_timeout 的错误信息里，方便人工判断卡在哪一步。 */
export function summarizeWizardState(signals = {}) {
  const s = signals ?? {};
  const step = classifyJijiPage(s);
  const flags = WIZARD_FLAGS.filter((key) => s[key]);
  return `${step} @ ${s.path || s.url || '?'} [${flags.join(',') || 'no-fields'}]`;
}

/**
 * 第 1 页字段映射：类目文案（cars -> Cars）、州/区、图片数量。
 * 纯函数，便于单测。
 */
export function buildPage1Fields(input = {}) {
  return {
    category: input.category === 'cars' ? 'Cars' : input.category,
    state: input.state,
    area: input.area,
    images: Array.isArray(input.imageUrls) ? input.imageUrls.length : 0,
  };
}

/**
 * 第 2 页字段映射。year/price 转字符串；description 再做一次截断兜底。
 * 纯函数，便于单测。
 */
export function buildPage2Fields(input = {}) {
  return {
    make: input.make,
    model: input.model,
    year: String(input.year ?? ''),
    color: input.color,
    condition: input.condition,
    transmission: input.transmission,
    phone: input.phone,
    description: truncateDescription(input.description),
    price: String(input.price ?? ''),
  };
}

function validateAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new ParamError('invalid_params', `${name} must be an absolute path`);
  }
  return value;
}

/**
 * 参数归一（Jiji 两页向导）：
 *   title/description/price/make/model/year/color/condition/transmission/phone/state/area  必填
 *   price                       正数（NGN）；也接受 "₦1,250,000" / "1.2m"
 *   year                        1980..当前年份+1
 *   phone                       0 + 10 位尼日利亚本地号码
 *   description                 >350 字符自动截断（descriptionTruncated=true）
 *   category                    默认 cars
 *   imageUrls                   ≤20，https；dryRun=false 时 5–20 条，dryRun 可少于 5 条
 *   dryRun                      默认 true（只填两页 + 截图，不提交）
 *   vin                         可选，发布幂等键
 *   sourceUrl                   可选，仅记录，不发布
 */
export function normalizeParams(raw, options = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const now = options?.now instanceof Date ? options.now : new Date();

  const title = validateText(input.title, 'title', 1, TITLE_MAX);

  const rawDescription = validateDescription(input.description);
  const description = truncateDescription(rawDescription);
  const descriptionTruncated = description.length < rawDescription.length;

  const price = normalizePrice(input.price, { defaultCurrency: 'NGN' });
  if (price.amount === null || price.amount <= 0) {
    throw new ParamError('invalid_params', 'price must be a positive NGN amount');
  }
  if (price.currency && price.currency !== 'NGN') {
    throw new ParamError('invalid_params', `price must be in NGN, got ${price.currency}`);
  }

  const make = validateShortText(input.make, 'make', MAKE_MAX);
  const model = validateShortText(input.model, 'model', MODEL_MAX);
  const year = validateYear(input.year, now);
  const color = validateShortText(input.color, 'color', COLOR_MAX);
  const condition = normalizeCondition(input.condition);
  const transmission = normalizeTransmission(input.transmission);
  const phone = validatePhone(input.phone);
  const state = validateShortText(input.state, 'state', REGION_MAX);
  const area = validateShortText(input.area, 'area', REGION_MAX);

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
  const dryRun = input.dryRun === undefined ? true : input.dryRun;

  // 站点实测 Cars 类目至少 5 张图；dryRun=false 时少于 5 张一定发不出去，
  // 在启动浏览器前直接拒绝。dryRun 预览允许更少，只记警告。
  const imageUrls = validateImageUrls(input.imageUrls);
  if (!dryRun && (imageUrls.length < IMAGE_MIN || imageUrls.length > IMAGE_MAX)) {
    throw new ParamError(
      'invalid_params',
      `imageUrls must contain ${IMAGE_MIN}-${IMAGE_MAX} items when dryRun is false (Jiji requires at least ${IMAGE_MIN} photos)`,
    );
  }
  const imagesBelowPublishMinimum = dryRun && imageUrls.length < IMAGE_MIN;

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
    descriptionTruncated,
    price: price.amount,
    currency: 'NGN',
    make,
    model,
    year,
    color,
    condition,
    transmission,
    phone,
    state,
    area,
    category,
    imageUrls,
    imagesBelowPublishMinimum,
    dryRun,
    vin,
    sourceUrl: validateSourceUrl(input.sourceUrl),
    accountRef,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    profileDir: validateAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: validateAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

/** 输出固定形状：dryRun 时不带 listingUrl；提交成功才带。sourceUrl 仅记录。 */
export function buildPublishResult(dryRun, listingUrl, sourceUrl, descriptionTruncated = false) {
  const result = {
    site: SITE_ID,
    dryRun: Boolean(dryRun),
  };
  if (!dryRun) {
    result.listingUrl = typeof listingUrl === 'string' && listingUrl !== '' ? listingUrl : null;
  }
  if (typeof sourceUrl === 'string' && sourceUrl !== '') {
    result.sourceUrl = sourceUrl;
  }
  if (descriptionTruncated) {
    result.descriptionTruncated = true;
  }
  return result;
}
