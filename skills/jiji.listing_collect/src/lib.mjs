// jiji.listing_collect 的纯函数：
//   - parseJijiUrl：主机白名单 + URL 形状校验
//   - normalizePrice：₦1,250,000 / 1250000 / 1.2m 等价格文本归一
//   - normalizeParams：参数边界与默认值（url / urls、includeReplies、maxRepliesPerListing）
//   - normalizeListing / buildCollectResult：输出形状（listings[] + 统一 items[] + replies[]）
//   - parseVehicleFields / inferRelationType / inferReplyRelationType / parsePostedAt：
//     统一市场信号（ops.market_signal）字段启发式归类
//
// 这里不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。
// 抛出的 ParamError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

export const SITE_ID = 'jiji.ng';
export const SITE_ORIGIN = 'https://jiji.ng';
export const SITE_SIGNAL_ID = 'jiji';
export const ALLOWED_HOSTS = Object.freeze(['jiji.ng', 'www.jiji.ng']);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 200;
export const MAX_ITEMS_DEFAULT = 20;
export const MAX_URLS = 20;

export const MAX_REPLIES_MIN = 1;
export const MAX_REPLIES_MAX = 50;
export const MAX_REPLIES_DEFAULT = 10;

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

// ---------------------------------------------------------------------------
// 统一市场信号（items[] / replies[]）字段启发式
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
  ['Porsche', ['porsche']],
  ['Tesla', ['tesla']],
  ['Cadillac', ['cadillac']],
  ['GMC', ['gmc']],
  ['Dodge', ['dodge']],
  ['Chrysler', ['chrysler']],
  ['Infiniti', ['infiniti']],
  ['Acura', ['acura']],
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
  ['XPeng', ['xpeng']],
  ['NIO', ['nio']],
  ['Hino', ['hino']],
  ['Scania', ['scania']],
];

const MODEL_STOP_WORDS = new Set([
  'for', 'sale', 'selling', 'sell', 'sellng', 'buy', 'buying', 'wanted', 'want', 'need', 'needed',
  'urgent', 'urgently', 'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap',
  'clean', 'neat', 'registered', 'tokunbo', 'foreign', 'nigerian', 'accident', 'free', 'direct',
  'owner', 'firstbody', 'first', 'body', 'with', 'and', 'in', 'at', 'on', 'to', 'from', 'of',
  'the', 'a', 'an', 'only', 'full', 'low', 'mileage', 'automatic', 'manual', 'petrol', 'diesel',
  'leather', 'tin', 'papers', 'custom', 'duty', 'cleared', 'car', 'cars', 'vehicle', 'vehicles',
  'suv', 'sedan', 'available', 'now', 'new', 'used', 'black', 'white', 'silver', 'grey', 'gray',
  'red', 'blue', 'green', 'yellow', 'brown', 'gold', 'orange', 'beige', 'blue', 'ash', 'wine',
  'like', 'brand', 'very', 'hot', 'fresh', 'bank', 'loan', 'request', 'bulk', 'wholesale',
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

/**
 * 从标题/正文启发式抽取 { brand, model, year }，不确定就给 null。
 * 例："2015 Toyota Highlander" -> { brand: "Toyota", model: "Highlander", year: 2015 }
 *     "2022 Mercedes-Benz C300 4MATIC" -> { brand: "Mercedes-Benz", model: "C300 4MATIC", year: 2022 }
 */
export function parseVehicleFields(text) {
  const out = { brand: null, model: null, year: null };
  if (typeof text !== 'string' || text.trim() === '') return out;
  const clean = text.replace(/\s+/g, ' ').trim();

  // 年款：1970–2027；跳过 2000cc / 1800km 之类的数值，不把价格里的年份当车款。
  const yearRe = /\b(19[7-9]\d|20[0-2]\d)\b/g;
  let ym;
  while ((ym = yearRe.exec(clean)) !== null) {
    const after = clean.slice(ym.index + ym[0].length, ym.index + ym[0].length + 8).toLowerCase();
    const before = ym.index > 0 ? clean[ym.index - 1] : '';
    if (before === '.' || before === ',' || before === '₦') continue;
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
  // 在常见分隔符处截断（如 "|", ",", "(", " - "）。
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

const CONDITIONS = [
  ['new', /\b(brand[\s-]?new|neuf|neuve|novo|nova|zero[\s-]?km|0[\s-]?km)\b/i],
  ['used', /\b(used|occasion|tokunbo|foreign\s+used|nigerian\s+used|second[\s-]?hand|usado|usada|seminovo|pre[\s-]?owned|registered)\b/i],
];

export function detectCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const [value, re] of CONDITIONS) {
    if (re.test(text)) return value;
  }
  return null;
}

const PROCUREMENT_RE = /\b(bulk|wholesale|wholesaler|procurement|procure|tender|fleet\s+order|container\s+order|large\s+quantit(?:y|ies)|in\s+quantit(?:y|ies)|sourcing|en\s+gros|grosso|atacado)\b|\b(?:need|needed|want|wanted|looking\s+for|seeking|request(?:ing)?)\b[^.!?\n]{0,40}\b(?:\d+\s*(?:units?|cars?|vehicles?|pieces?)|units?|quantity|bulk|wholesale|suppliers?|containers?)\b|\b(?:\d+\s*)?(?:units?|pieces?|quantity)\b[^.!?\n]{0,25}\b(?:needed|wanted|required)\b|\b(?:supplier|suppliers|supply)\b[^.!?\n]{0,20}\b(?:needed|wanted|required|seeking|looking)\b|\b(?:import|importer|importing|importation)\b[^.!?\n]{0,25}\b(?:request|needed|wanted|looking|want|need)\b|\b(?:need|want|looking|seeking|request)\b[^.!?\n]{0,25}\b(?:import|importer|importing|importation)\b/i;

const BUY_RE = /\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|look\s+for|in\s+need\s+of|need(?:ed|s)?|seeking|request(?:ing|ed)?|searching\s+for|who\s+has|anyone\s+selling|on\s+the\s+lookout|urgent(?:ly)?\s+need)\b|\b(recherche|achat|ach(?:e|è)te|acheter|cherche|besoin\s+de|demande)\b|\b(procura|comprar|preciso\s+de|busco|necesito|compro)\b/i;

const SELL_EXPLICIT_RE = /\b(for\s+sale|on\s+sale|selling|available\s+for|price|à\s+vendre|a\s+vendre|vends?|venda|vende-se|venta|se\s+vende)\b|₦|\bngn\b|\bgmd\b|\blrd\b|\bkz\b|\bfcfa\b|\bcdf\b|\busd\b|\$/i;

const PRICE_ASK_RE = /\b(how\s+much|what(?:'s|\s+is)?\s+(?:the\s+|your\s+)?(?:last\s+|final\s+|asking\s+)?price|last\s+price|final\s+price|best\s+price|asking\s+price|price\s+(?:please|pls|plz|abeg)|pm\s+price|dm\s+price)\b|\bprice\s*\?|\bprice\b[^.!?\n]{0,15}\?|\?[^.!?\n]{0,15}\bprice\b|\b(combien|quel\s+est\s+le\s+prix|dernier\s+prix|prix\s*\?)\b|\b(quanto\s+custa|qual\s+o\s+pre[çc]o|pre[çc]o\s*\?)\b/i;

function sanitizeIntentText(text) {
  return String(text)
    .replace(/\bno need\b|\bneeds? nothing\b|\bnot needed\b/gi, ' ')
    .replace(/\bneed(?:s|ed)?\s+(?:urgent\s+)?(?:sale|selling|money|cash)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 意向归类：procurement > buy > sell（默认）。
 * 返回 { relationType, confidence }；confidence 0–1。
 */
export function inferRelationType(text, options = {}) {
  const defaultType = options.defaultType ?? 'sell';
  const social = Boolean(options.social);
  const base = options.baseConfidence ?? (social ? 0.4 : 0.55);
  if (typeof text !== 'string' || text.trim() === '') {
    return { relationType: defaultType, confidence: base };
  }
  const cleaned = sanitizeIntentText(text);
  if (PROCUREMENT_RE.test(cleaned)) {
    return { relationType: 'procurement', confidence: social ? 0.72 : 0.82 };
  }
  if (BUY_RE.test(cleaned)) {
    return { relationType: 'buy', confidence: social ? 0.7 : 0.78 };
  }
  if (SELL_EXPLICIT_RE.test(cleaned)) {
    return { relationType: 'sell', confidence: social ? 0.68 : 0.8 };
  }
  return { relationType: defaultType, confidence: base };
}

/** 评论/回复的意向：询价 > 采购 > 求购 > 卖家回复（sell）。 */
export function inferReplyRelationType(text, options = {}) {
  const isSeller = Boolean(options.isSeller);
  if (typeof text === 'string' && text.trim() !== '') {
    const cleaned = sanitizeIntentText(text);
    if (PRICE_ASK_RE.test(cleaned)) {
      return { relationType: 'price_ask', confidence: 0.8 };
    }
    if (PROCUREMENT_RE.test(cleaned)) {
      return { relationType: 'procurement', confidence: 0.76 };
    }
    if (BUY_RE.test(cleaned)) {
      return { relationType: 'buy', confidence: 0.75 };
    }
    if (isSeller) {
      return { relationType: 'sell', confidence: 0.75 };
    }
  }
  if (isSeller) return { relationType: 'sell', confidence: 0.75 };
  return { relationType: 'sell', confidence: 0.4 };
}

const UNIT_MS = Object.freeze({
  second: 1000, seconds: 1000, sec: 1000, secs: 1000, seconde: 1000, secondes: 1000, segundo: 1000, segundos: 1000,
  minute: 60000, minutes: 60000, min: 60000, mins: 60000, heure: 3600000, heures: 3600000, hora: 3600000, horas: 3600000,
  hour: 3600000, hours: 3600000, hr: 3600000, hrs: 3600000,
  day: 86400000, days: 86400000, jour: 86400000, jours: 86400000, dia: 86400000, dias: 86400000,
  week: 604800000, weeks: 604800000, semaine: 604800000, semaines: 604800000, semana: 604800000, semanas: 604800000,
  month: 2592000000, months: 2592000000, mois: 2592000000, mês: 2592000000, mes: 2592000000,
  year: 31536000000, years: 31536000000, an: 31536000000, ans: 31536000000, annee: 31536000000, année: 31536000000, ano: 31536000000, anos: 31536000000,
});

const MONTHS = Object.freeze({
  jan: 0, january: 0, janvier: 0, january: 0,
  feb: 1, february: 1, fevrier: 1, février: 1, fevereiro: 1,
  mar: 2, march: 2, mars: 2, marco: 2, março: 2,
  apr: 3, april: 3, avril: 3, abril: 3,
  may: 4, mai: 4, maio: 4,
  jun: 5, june: 5, juin: 5, junho: 5,
  jul: 6, july: 6, juillet: 6, julho: 6,
  aug: 7, august: 7, aout: 7, août: 7, agosto: 7,
  sep: 8, sept: 8, september: 8, septembre: 8, setembro: 8,
  oct: 9, october: 9, octobre: 9, outubro: 9,
  nov: 10, november: 10, novembre: 10, novembro: 10,
  dec: 11, december: 11, decembre: 11, décembre: 11, dezembro: 11,
});

function isoOrNull(date) {
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * 把页面上的时间文本归一成 ISO 字符串；无法解析返回 null。
 * 支持 ISO、英文/法文/葡文月份、Today/Yesterday、x ago / il y a x / há x。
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
    const normalized = text.replace(
      /^(\d{4})-(\d{1,2})-(\d{1,2})/,
      (_, y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    );
    const parsed = Date.parse(normalized.replace(' ', 'T'));
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }

  const nowDate = new Date(nowMs);
  if (/^(just now|now|today|aujourd'hui|hoje)$/i.test(text)) return nowDate.toISOString();
  if (/^(yesterday|hier|ontem)$/i.test(text)) return new Date(nowMs - 86400000).toISOString();

  const timeOnly = lower.match(/^(today|yesterday|hier|ontem)\s+(?:at\s+)?(\d{1,2}):(\d{2})/);
  if (timeOnly) {
    const offsetDays = /today/.test(timeOnly[1]) ? 0 : 1;
    const base = new Date(nowMs - offsetDays * 86400000);
    base.setUTCHours(Number(timeOnly[2]), Number(timeOnly[3]), 0, 0);
    return base.toISOString();
  }

  const relEn = lower.match(/^(?:about\s+|over\s+|environ\s+)?(?:an?|one|un|une|\d+)\s*([a-zà-ÿ]+)(?:\s+ago)?$/);
  if (relEn) {
    const amountMatch = lower.match(/(?:an?|one|un|une|\d+)/);
    const amountText = amountMatch?.[0] ?? '';
    const amount = ['a', 'an', 'one', 'un', 'une'].includes(amountText) ? 1 : Number(amountText);
    const unit = relEn[1].replace(/s$/, '');
    const unitMs = UNIT_MS[relEn[1]] ?? UNIT_MS[unit] ?? UNIT_MS[`${unit}s`];
    if (Number.isFinite(amount) && amount >= 0 && unitMs) {
      return new Date(nowMs - amount * unitMs).toISOString();
    }
  }

  const relPhrase = lower.match(/(\d+)\s*([a-zà-ÿ]+)\s*(?:ago|atrás|atras)\b/);
  if (relPhrase) {
    const unitMs = UNIT_MS[relPhrase[2]] ?? UNIT_MS[relPhrase[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relPhrase[1]) * unitMs).toISOString();
  }
  const relFr = lower.match(/il y a\s+(\d+)\s*([a-zà-ÿ]+)/);
  if (relFr) {
    const unitMs = UNIT_MS[relFr[2]] ?? UNIT_MS[relFr[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relFr[1]) * unitMs).toISOString();
  }

  // 英文/法文月名：Jan 02, 2026 / on Jan 02, 2026 / Jan 02（缺年份取当年，未来则回退一年）
  const monthFirst = lower.match(/\b([a-zà-ÿ]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/);
  const dayFirst = !monthFirst
    ? lower.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-zà-ÿ]{3,9})\.?\s+(\d{4})?\b/)
    : null;
  let month;
  let day;
  let year;
  if (monthFirst && MONTHS[monthFirst[1]] !== undefined) {
    month = MONTHS[monthFirst[1]];
    day = Number(monthFirst[2]);
    year = monthFirst[3] ? Number(monthFirst[3]) : null;
  } else if (dayFirst && MONTHS[dayFirst[2]] !== undefined) {
    day = Number(dayFirst[1]);
    month = MONTHS[dayFirst[2]];
    year = dayFirst[3] ? Number(dayFirst[3]) : null;
  }
  if (month !== undefined && day >= 1 && day <= 31) {
    if (year === null) {
      const currentYear = nowDate.getUTCFullYear();
      let candidate = Date.UTC(currentYear, month, day, 12, 0, 0);
      if (candidate > nowMs + 2 * 86400000) candidate = Date.UTC(currentYear - 1, month, day, 12, 0, 0);
      return new Date(candidate).toISOString();
    }
    return new Date(Date.UTC(year, month, day, 12, 0, 0)).toISOString();
  }

  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

const PRICE_CURRENCY_TOKENS = [
  ['NGN', /₦|\bngn\b|\bnaira\b/i],
  ['LRD', /\blrd\b|l\$/i],
  ['GMD', /\bgmd\b|\bdalasis?\b/i],
  ['AOA', /\baoa\b|\bkz\b|\bkwanzas?\b/i],
  ['CDF', /\bcdf\b|\bfc\b|\bfrancs?\s+congolais\b/i],
  ['XOF', /\bxof\b/i],
  ['XAF', /\bxaf\b/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
  ['GBP', /£|\bgbp\b|\bpounds?\b/i],
  ['USD', /\busd\b|\bus\s?\$|\$|\bdollars?\b/i],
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
 * 解析价格文本为 { amount, currency }，支持多国币种与千分位/小数写法：
 *   "₦1,250,000" / "GMD 1,637,000" / "1.200.000 FCFA" / "US$6,800" / "Kz 15 000 000"
 * 未给币种时使用 defaultCurrency；完全解析不出数字时 amount=null。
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

  const currency = detectPriceCurrency(text, defaultCurrency);
  const cleaned = text
    .toLowerCase()
    .replace(/₦|naira|ngn|gmd|dalasis?|lrd|\bl\s?\$|aoa|\bkz\b|kwanzas?|cdf|fcfa|cfa|\bfc\b|xof|xaf|usd|\bus\s?\$|\$|dollars?|€|\beur\b|euros?|£|\bgbp\b|pounds?/g, ' ')
    .replace(/\bmilliards?\b|\bbillions?\b/g, 'b')
    .replace(/\bmillions?\b|\bmilh(?:ão|ões|ao|oes)\b/g, 'm')
    .replace(/\bmille\b|\bthousand\b|\bmil\b/g, 'k');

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

const CURRENCY_SNIPPET_RE = /₦|NGN|Naira|GMD|Dalasis?|LRD|L\$|AOA|\bKz\b|Kwanza(?:s)?|XOF|XAF|FCFA|CFA|CDF|\bFC\b|USD|US\$|\$|EUR|€|GBP|£/i;

/**
 * 从整段标题/正文里找价格（尽量命中带币种符号、price 关键字或千分位/缩写倍数的数），
 * 避免把年款当价格。返回 { amount, currency }。
 */
export function extractPrice(raw, options = {}) {
  const defaultCurrency = options.defaultCurrency ?? null;
  if (typeof raw !== 'string' || raw.trim() === '') return { amount: null, currency: null };
  const text = raw.replace(/\s+/g, ' ');
  const cur = '(?:₦|NGN|Naira|GMD|Dalasis?|LRD|L\\$|AOA|Kz|Kwanza(?:s)?|XOF|XAF|FCFA|CFA|CDF|FC|USD|US\\$|\\$|EUR|€|GBP|£)';
  const num = '(\\d[\\d.,]*\\s*(?:[kKmMbB]|million|mille|milliard|billion)\\b)?';
  const numRequired = '(\\d[\\d.,]*(?:\\s*(?:[kKmMbB]|million|mille|milliard|billion)\\b)?)';
  const patterns = [
    { re: new RegExp(`${cur}\\s*${numRequired}`, 'i'), withCurrency: true },
    { re: new RegExp(`${numRequired}\\s*${cur}`, 'i'), withCurrency: true },
  ];
  for (const { re } of patterns) {
    const match = text.match(re);
    if (!match) continue;
    const parsed = parsePriceText(match[0], { defaultCurrency });
    if (parsed.amount !== null) return parsed;
  }
  const keyword = text.match(
    /(?:price|prix|pre[çc]o|cost|asking)\s*[:\-]?\s*(\d[\d\s.,]*(?:\s*(?:[kKmMbB]|million|thousand|mille)\b)?)/i,
  );
  if (keyword) {
    const parsed = parsePriceText(keyword[1], { defaultCurrency });
    if (parsed.amount !== null) return parsed;
  }
  const grouped = text.match(/\b(\d+(?:[.,]\d{3})+(?:[.,]\d{1,2})?)\b/);
  if (grouped) {
    const parsed = parsePriceText(grouped[1], { defaultCurrency });
    if (parsed.amount !== null && parsed.amount >= 100) return parsed;
  }
  const abbreviated = text.match(/\b(\d+(?:\.\d+)?\s*(?:[kKmM]|million|thousand)\b)/);
  if (abbreviated) {
    const parsed = parsePriceText(abbreviated[1], { defaultCurrency });
    if (parsed.amount !== null) return parsed;
  }
  return { amount: null, currency: null };
}

/** 统一信号条目：由已归一的 listing 转成 ops.market_signal 契约的形状。 */
export function toListingItem(listing) {
  const item = listing && typeof listing === 'object' ? listing : {};
  const title = item.title ?? null;
  const vehicle = parseVehicleFields(title ?? '');
  const relation = inferRelationType(title ?? '');
  return {
    site: SITE_SIGNAL_ID,
    sourceType: 'listing',
    url: item.url ?? null,
    postedAt: parsePostedAt(item.postedAt),
    authorName: item.sellerName ?? null,
    authorUrl: null,
    countryCode: 'NG',
    language: 'en',
    text: title,
    title,
    brand: vehicle.brand,
    model: vehicle.model,
    year: vehicle.year,
    price: item.price ?? null,
    currency: item.currency ?? null,
    phonePublic: typeof item.phonePublic === 'boolean' ? item.phonePublic : null,
    condition: null,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: item.url ?? null,
    raw: {
      id: item.id ?? null,
      location: item.location ?? null,
      sellerName: item.sellerName ?? null,
      postedAtText: item.postedAt ?? null,
      thumbnailUrl: item.thumbnailUrl ?? null,
    },
  };
}

function sameActor(a, b) {
  if (!nonEmptyString(a) || !nonEmptyString(b)) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * 评论/回复归一。raw 来自详情页抽取：
 *   { authorName?, text, postedAt?, url? (permalink), sellerName? }
 * 无永久链接时用 `<listing.url>#reply-<index>`（index 从 1 开始）。
 */
export function normalizeReply(raw, options = {}) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const listing = options.listing && typeof options.listing === 'object' ? options.listing : {};
  const index = Number.isInteger(options.index) && options.index > 0 ? options.index : 1;
  const listingUrl = listing.url ?? null;
  const text = textOrNull(item.text);
  if (!text) return null;

  const authorName = textOrNull(item.authorName ?? item.author);
  const sellerName = textOrNull(options.sellerName ?? listing.sellerName ?? item.sellerName);
  const permalink = absoluteHttpUrl(item.url, true);
  const url = permalink ?? (listingUrl ? `${listingUrl}#reply-${index}` : null);
  const relation = inferReplyRelationType(text, {
    isSeller: sameActor(authorName, sellerName),
  });
  return {
    site: SITE_SIGNAL_ID,
    sourceType: 'comment',
    postUrl: listingUrl,
    url,
    authorName,
    text,
    postedAt: parsePostedAt(item.postedAt),
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: permalink ?? listingUrl,
    raw: {
      postedAtText: textOrNull(item.postedAt),
      authorName,
    },
  };
}

function normalizeUrlList(input) {
  const urls = [];
  const seen = new Set();
  const push = (raw) => {
    const parsed = parseJijiUrl(raw);
    if (seen.has(parsed.url)) return;
    seen.add(parsed.url);
    urls.push(parsed.url);
  };
  if (input.url !== undefined && input.url !== null && input.url !== '') {
    push(input.url);
  }
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) {
      throw new ParamError('invalid_params', 'urls must be an array of jiji.ng URLs');
    }
    for (const entry of input.urls) push(entry);
  }
  if (urls.length === 0) {
    throw new ParamError('url_not_allowed', 'url or urls is required');
  }
  if (urls.length > MAX_URLS) {
    throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
  }
  return urls;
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
 *   url                    可选（与 urls 至少一个），jiji.ng 列表/搜索页
 *   urls                   可选数组，最多 20 个 jiji.ng URL
 *   maxItems               默认 20，1..200
 *   includeReplies         默认 false（只读打开详情页抓评论/询价）
 *   maxRepliesPerListing   默认 10，1..50
 *   headless               默认 true
 *   timeoutMs              默认 180000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const urls = normalizeUrlList(input);

  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  if (input.includeReplies !== undefined && typeof input.includeReplies !== 'boolean') {
    throw new ParamError('invalid_params', 'includeReplies must be a boolean');
  }

  const accountRef = nonEmptyString(input.accountRef) ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF;
  let proxy = null;
  if (input.proxy !== undefined && input.proxy !== null && input.proxy !== '') {
    if (typeof input.proxy !== 'string' || !/^(https?|socks5h?):\/\/\S+$/i.test(input.proxy.trim())) {
      throw new ParamError('invalid_params', 'proxy must be an http(s):// or socks5:// URL');
    }
    proxy = input.proxy.trim();
  }

  return {
    url: urls[0],
    urls,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    includeReplies: input.includeReplies === undefined ? false : input.includeReplies,
    maxRepliesPerListing: clamp(
      parseIntOr(input.maxRepliesPerListing, MAX_REPLIES_DEFAULT),
      MAX_REPLIES_MIN,
      MAX_REPLIES_MAX,
    ),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    accountRef,
    profileDir: validateProfileDir(input.profileDir),
    proxy,
  };
}

/**
 * 采集结果固定形状：
 *   { site, url, urls, listings, items, replies, count, replyCount }
 * listings 为空时 count=0，与失败用 throw 区分。
 */
export function buildCollectResult(url, listings, options = {}) {
  const safeListings = Array.isArray(listings) ? listings : [];
  const urls = Array.isArray(options.urls)
    ? options.urls.filter((entry) => typeof entry === 'string' && entry !== '')
    : (typeof url === 'string' && url !== '' ? [url] : []);
  const firstUrl = urls[0] ?? (typeof url === 'string' ? url : null);
  const items = Array.isArray(options.items)
    ? options.items
    : safeListings.map((listing) => toListingItem(listing));
  const replies = Array.isArray(options.replies) ? options.replies : [];
  return {
    site: SITE_ID,
    url: firstUrl,
    urls,
    listings: safeListings,
    items,
    replies,
    count: safeListings.length,
    replyCount: replies.length,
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

  const titleText = (document.title || '').toLowerCase();
  const bodyText = (document.body?.innerText || '').slice(0, 4000).toLowerCase();
  const blocked = /captcha|verify you are human|are you a robot|access denied|just a moment|attention required|cf-challenge|请稍候|正在进行安全验证|正在验证您/.test(`${titleText}\n${bodyText}`);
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

/**
 * 详情页评论/回复抽取（序列化进 page.evaluate 执行，自包含）。
 * 策略：常见评论/回复容器 + 标题含"评论/回复/问题"的分区；找不到返回空数组。
 */
export function extractRepliesFromPage() {
  const abs = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return null;
    try {
      const url = new URL(value, location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return url.href;
    } catch {
      return null;
    }
  };
  const clean = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const selectors = [
    '[data-testid*="comment" i]',
    '[data-testid*="reply" i]',
    '[class*="comment-item" i]',
    '[class*="comment-card" i]',
    '[class*="user-comment" i]',
    '[class*="qa-question" i]',
    '[class*="question-item" i]',
    '[class*="reply-item" i]',
    '[class*="replies"] > *',
    '[class*="comments"] > *',
  ];
  const seen = new Set();
  const out = [];
  for (const selector of selectors) {
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch {
      continue;
    }
    for (const node of nodes) {
      if (seen.has(node)) continue;
      // 跳过整块容器（包含多条子评论时只看最内层节点）。
      if (node.querySelector('[data-testid*="comment" i], [class*="comment-item" i], [class*="reply-item" i]')) {
        continue;
      }
      const text = clean(node.innerText ?? node.textContent);
      if (!text || text.length < 2) continue;
      seen.add(node);
      const authorEl = node.querySelector(
        'a[href*="/"]:not([href*="/cars/"]):not([href*="/advert"]), [class*="name" i], [class*="author" i], [class*="user" i]',
      );
      const timeEl = node.querySelector('time[datetime], time, [datetime], [class*="date" i], [class*="time" i]');
      const linkEl = node.querySelector('a[href*="#"], a[href*="/comment"], a[href*="/reply"]');
      out.push({
        authorName: authorEl ? clean(authorEl.textContent) : null,
        text,
        postedAt: timeEl ? (timeEl.getAttribute('datetime') || clean(timeEl.textContent)) : null,
        url: linkEl ? abs(linkEl.getAttribute('href')) : null,
      });
    }
  }
  return out;
}

// 兼容别名：旧版本只导出 normalizeParams 等，不导出这两个辅助名。
export { extractRepliesFromPage as extractCommentsFromPage };
