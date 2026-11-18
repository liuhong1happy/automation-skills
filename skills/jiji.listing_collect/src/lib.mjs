// jiji.listing_collect 的纯函数：
//   - parseJijiUrl：主机白名单 + URL 形状校验
//   - normalizePrice：₦1,250,000 / 1250000 / 1.2m 等价格文本归一
//   - normalizeParams：参数边界与默认值
//   - normalizeListing / buildCollectResult：输出形状
//
// 这里不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。
// 抛出的 ParamError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

export const SITE_ID = 'jiji.ng';
export const SITE_ORIGIN = 'https://jiji.ng';
export const ALLOWED_HOSTS = Object.freeze(['jiji.ng', 'www.jiji.ng']);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 50;
export const MAX_ITEMS_DEFAULT = 20;

export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 180000;

export const DEFAULT_ACCOUNT_REF = 'jiji-main';

/** 参数错误：code 与服务端约定的错误码一致。 */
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

/**
 * 只接受 jiji.ng / www.jiji.ng 的 http(s) 绝对地址。
 * 拒绝带用户名密码、非默认端口的 URL，避免把终端带去任意主机。
 */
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

/**
 * 把价格文本归一成 { amount, currency }：
 *   "₦1,250,000" -> { amount: 1250000, currency: "NGN" }
 *   1250000      -> { amount: 1250000, currency: "NGN" }
 *   "1.2m"       -> { amount: 1200000, currency: "NGN" }
 * 无法识别时 amount/currency 为 null，调用方把字段写成 null。
 */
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

  // 去掉币种词与千分位逗号，把 million/thousand/billion 换成后缀。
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

function textOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed === '' ? null : trimmed;
}

function absoluteHttpUrl(raw, allowJijiOnly = false) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (allowJijiOnly && !isAllowedJijiHost(url.hostname)) return null;
  return url.href;
}

function idFromUrl(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const segments = url.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    const numeric = last.match(/(\d{5,})/);
    if (numeric) return numeric[1];
    return last || null;
  } catch {
    return null;
  }
}

/**
 * 单条车源归一。抽不到的字段一律 null；url 只保留 jiji.ng 主机，
 * 其余字段不整条失败。
 */
export function normalizeListing(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const url = absoluteHttpUrl(item.url, true);
  const price = normalizePrice(item.price ?? item.priceText ?? item.rawPrice, {
    defaultCurrency: item.currency ?? item.priceCurrency ?? 'NGN',
  });

  return {
    id: textOrNull(item.id) ?? idFromUrl(url),
    title: textOrNull(item.title),
    price: price.amount,
    currency: price.currency,
    location: textOrNull(item.location),
    sellerName: textOrNull(item.sellerName ?? item.seller),
    url,
    postedAt: textOrNull(item.postedAt ?? item.datePosted),
    thumbnailUrl: absoluteHttpUrl(item.thumbnailUrl ?? item.image),
  };
}

/** 采集结果固定形状；listings 为空时 count=0，与失败用 throw 区分。 */
export function buildCollectResult(url, listings) {
  const safeListings = Array.isArray(listings) ? listings : [];
  return {
    site: SITE_ID,
    url: typeof url === 'string' ? url : null,
    listings: safeListings,
    count: safeListings.length,
  };
}

function validateProfileDir(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new ParamError('invalid_params', 'profileDir must be an absolute path');
  }
  return value;
}

/**
 * 参数归一：
 *   url        必填，jiji.ng 列表/搜索页
 *   maxItems   默认 20，1..50
 *   headless   默认 true
 *   timeoutMs  默认 180000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const { url } = parseJijiUrl(input.url);

  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }

  const accountRef = nonEmptyString(input.accountRef) ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF;

  return {
    url,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    accountRef,
    profileDir: validateProfileDir(input.profileDir),
  };
}

/**
 * 页面内执行的抽取函数（由 page.evaluate 序列化执行，必须自包含）。
 * 先试 JSON-LD（ItemList / Product），再按卡片结构，最后退回车源链接。
 * 返回值：
 *   items         原始条目（价格/币种仍是页面文本）
 *   hasListingDom 页面是否出现过车源容器
 *   emptyHint     页面是否明确写了「没有结果」
 *   blocked       是否疑似人机验证/访问受限
 */
export function extractListingsFromPage() {
  const abs = (value, base) => {
    if (typeof value !== 'string' || value.trim() === '') return null;
    try {
      const url = new URL(value, base || location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return url.href;
    } catch {
      return null;
    }
  };
  const textOf = (el) => {
    if (!el) return null;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const pick = (root, selectors) => {
    for (const selector of selectors) {
      const el = root.querySelector(selector);
      if (el) return el;
    }
    return null;
  };

  const bodyText = (document.body?.innerText || '').slice(0, 4000).toLowerCase();
  const blocked = /captcha|verify you are human|are you a robot|access denied|just a moment|attention required|cf-challenge/.test(bodyText);
  const emptyHint = /no (advert|adverts|result|results|listing|listings)|nothing (was )?found|0 (advert|adverts|result|results)/.test(bodyText);

  const items = [];
  const push = (entry) => {
    if (!entry) return;
    if (!entry.url && !entry.title) return;
    items.push(entry);
  };

  // 1) JSON-LD：ItemList / Product / Car
  let jsonLdFound = false;
  const seenNodes = new Set();
  const queue = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let parsed;
    try {
      parsed = JSON.parse(script.textContent || '');
    } catch {
      continue;
    }
    queue.push(parsed);
  }
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node || typeof node !== 'object') continue;
    if (seenNodes.has(node)) continue;
    seenNodes.add(node);
    if (Array.isArray(node)) {
      queue.push(...node);
      continue;
    }
    if (Array.isArray(node['@graph'])) queue.push(...node['@graph']);

    const list = Array.isArray(node.itemListElement) ? node.itemListElement : null;
    if (list) {
      for (const entry of list) {
        const item = entry && typeof entry === 'object' ? (entry.item ?? entry) : null;
        if (!item || typeof item !== 'object') continue;
        const offers = Array.isArray(item.offers) ? item.offers[0] : item.offers;
        const image = Array.isArray(item.image) ? item.image[0] : item.image;
        const address = item.address;
        push({
          id: item.sku ?? item.productID ?? item.identifier ?? null,
          title: item.name ?? item.headline ?? null,
          price: offers?.price ?? item.price ?? null,
          priceCurrency: offers?.priceCurrency ?? item.priceCurrency ?? null,
          location: typeof address === 'string' ? address : (address?.addressLocality ?? null),
          sellerName: item.seller?.name ?? offers?.seller?.name ?? null,
          url: abs(item.url ?? item['@id'], location.href),
          postedAt: item.datePosted ?? item.datePublished ?? null,
          thumbnailUrl: abs(typeof image === 'string' ? image : image?.url, location.href),
        });
        jsonLdFound = true;
      }
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') queue.push(value);
    }
  }

  if (items.length > 0) {
    return { items, hasListingDom: true, emptyHint, blocked };
  }

  // 2) DOM 卡片：Jiji 类名会变，按语义类名 + article 兜底。
  const cardSelectors = [
    'article',
    '[data-testid*="advert" i]',
    '[data-testid*="listing" i]',
    '[class*="b-list-advert"]',
    '[class*="advert-card" i]',
    '[class*="listing-card" i]',
  ];
  const seenCards = new Set();
  let hasListingDom = jsonLdFound;
  for (const selector of cardSelectors) {
    for (const card of document.querySelectorAll(selector)) {
      if (seenCards.has(card)) continue;
      seenCards.add(card);
      hasListingDom = true;

      const anchor = card.matches('a[href]') ? card : card.querySelector('a[href]');
      if (!anchor) continue;
      const url = abs(anchor.getAttribute('href'), location.href);
      if (!url) continue;

      const titleEl = pick(card, [
        'h1', 'h2', 'h3', 'h4',
        '[class*="title" i]',
        '[data-testid*="title" i]',
      ]);
      const priceEl = pick(card, [
        '[class*="price" i]',
        '[data-testid*="price" i]',
      ]);
      const locationEl = pick(card, [
        '[class*="location" i]',
        '[class*="region" i]',
        '[data-testid*="location" i]',
      ]);
      const sellerEl = pick(card, [
        '[class*="seller" i]',
        '[class*="vendor" i]',
        '[data-testid*="seller" i]',
      ]);
      const image = card.querySelector('img');
      const imageSrc = image?.getAttribute('src') ?? image?.getAttribute('data-src') ?? null;

      push({
        id: card.getAttribute('data-id') ?? card.getAttribute('data-advert-id') ?? null,
        title: textOf(titleEl) ?? textOf(anchor),
        price: textOf(priceEl),
        location: textOf(locationEl),
        sellerName: textOf(sellerEl),
        url,
        postedAt: null,
        thumbnailUrl: abs(imageSrc, location.href),
      });
    }
  }
  if (items.length > 0) {
    return { items, hasListingDom: true, emptyHint, blocked };
  }

  // 3) 最后退回链接：只取像车源详情的 href（/cars/、/vehicles/、/ad/）。
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') || '';
    if (!/(\/cars\/|\/vehicles\/|\/ad\/)/i.test(href)) continue;
    const url = abs(href, location.href);
    if (!url) continue;
    hasListingDom = true;
    push({
      id: null,
      title: textOf(anchor),
      price: null,
      location: null,
      sellerName: null,
      url,
      postedAt: null,
      thumbnailUrl: abs(anchor.querySelector('img')?.getAttribute('src'), location.href),
    });
  }

  return { items, hasListingDom, emptyHint, blocked };
}
