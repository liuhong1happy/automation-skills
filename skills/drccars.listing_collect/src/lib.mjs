// drccars.listing_collect 的纯函数：
//   - parseDrccarsUrl / normalizeParams：主机白名单、URL 与参数默认值
//   - normalizeJsonCar / fromDomCard / toDrccarsItem / buildDrccarsResult：
//     把 Next.js RSC 内嵌 JSON（initialCars）或 DOM 卡片统一成 items[]
//   - 页面内抽取（extractFromPage / extractDetailFromPage）
//
// 站点实测（2026-12）：https://www.drccars.com/cars 的 RSC 流里带
// `"initialCars":[...]`（字段 id/title/price/make/model/year/type/province/city/
// currency/condition/discount_percent/transmission/fuel_type/mileage/owner_id/
// created_at/listing_type/is_sold），DOM 兜底是 article.listing-card + /cars/<uuid>。
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SITE_ID = 'drccars.com';
export const SIGNAL_SITE_ID = 'drccars';
export const SITE_ORIGIN = 'https://www.drccars.com';
export const DEFAULT_URL = `${SITE_ORIGIN}/cars`;
export const ALLOWED_HOSTS = Object.freeze(['drccars.com', 'www.drccars.com']);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);
export const DEFAULT_ACCOUNT_REF = 'drccars-main';
export const DEFAULT_LISTING_CURRENCY = 'USD';

export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 100;
export const MAX_ITEMS_DEFAULT = 20;
export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 180000;

export const MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, b: 1e9 });

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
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

export function isAllowedDrccarsHost(hostname) {
  return typeof hostname === 'string' && ALLOWED_HOST_SET.has(hostname.toLowerCase());
}

export function parseDrccarsUrl(raw) {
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
  if (!isAllowedDrccarsHost(url.hostname)) {
    throw new ParamError(
      'url_not_allowed',
      `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`,
    );
  }
  return { url: url.href, hostname: url.hostname.toLowerCase(), pathname: url.pathname };
}

/**
 * 参数归一：
 *   url           列表页地址，默认 https://www.drccars.com/cars
 *   maxItems      默认 20，1..100
 *   includeDetails 默认 false；true 时逐条打开 /cars/<id> 补全描述/城市/车况/卖家/发布时间
 *   headless      默认 true
 *   timeoutMs     默认 180000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawUrl = input.url === undefined || input.url === null || input.url === ''
    ? DEFAULT_URL
    : input.url;
  const { url } = parseDrccarsUrl(rawUrl);
  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  if (input.includeDetails !== undefined && typeof input.includeDetails !== 'boolean') {
    throw new ParamError('invalid_params', 'includeDetails must be a boolean');
  }
  let profileDir = null;
  if (input.profileDir !== undefined && input.profileDir !== null && input.profileDir !== '') {
    if (typeof input.profileDir !== 'string' || !input.profileDir.startsWith('/')) {
      throw new ParamError('invalid_params', 'profileDir must be an absolute path');
    }
    profileDir = input.profileDir;
  }
  return {
    url,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    includeDetails: input.includeDetails === undefined ? false : input.includeDetails,
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    accountRef: nonEmptyString(input.accountRef) ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF,
    profileDir,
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



const textOrNull = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed === '' ? null : trimmed;
};

function normalizeCondition(raw) {
  const text = textOrNull(raw);
  if (!text) return null;
  if (/^(new|neuf|neuve|brand[\s-]?new)$/i.test(text)) return 'new';
  if (/^(used|occasion|usado|usada|second[\s-]?hand)$/i.test(text)) return 'used';
  return detectCondition(text);
}

/** Supabase/RSC 里的车辆 JSON → 统一卡片结构。 */
export function normalizeJsonCar(raw) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const id = textOrNull(item.id ?? item.car_id ?? item.uuid);
  let url = null;
  if (id && /^[0-9a-f-]{8,}$/i.test(id)) url = `${SITE_ORIGIN}/cars/${id}`;
  if (!url && typeof item.url === 'string') {
    try {
      const parsed = new URL(item.url, SITE_ORIGIN);
      if (isAllowedDrccarsHost(parsed.hostname) && /\/cars\//.test(parsed.pathname)) url = parsed.href;
    } catch {
      url = null;
    }
  }
  const title = textOrNull(item.title ?? item.name ?? null);
  const make = textOrNull(item.make ?? item.brand ?? null);
  const model = textOrNull(item.model ?? null);
  const fullTitle = title ?? ([make, model].filter(Boolean).join(' ') || null);
  return {
    id,
    url,
    title: fullTitle,
    priceRaw: item.price ?? item.priceText ?? null,
    currency: textOrNull(item.currency ?? item.devise ?? null),
    city: textOrNull(item.city ?? item.ville ?? item.province ?? null),
    province: textOrNull(item.province ?? item.location ?? null),
    year: Number.isFinite(Number(item.year ?? item.annee)) ? Math.trunc(Number(item.year ?? item.annee)) : null,
    mileage: item.mileage ?? item.kilometrage ?? null,
    make,
    model,
    description: textOrNull(item.description ?? null),
    sellerName: textOrNull(item.seller_name ?? item.owner_name ?? item.sellerName ?? null),
    condition: normalizeCondition(item.condition ?? item.etat ?? null),
    createdAt: textOrNull(item.created_at ?? item.createdAt ?? item.postedAt ?? null),
    listingType: textOrNull(item.listing_type ?? null),
    isSold: item.is_sold === true,
    transmission: textOrNull(item.transmission ?? null),
    fuelType: textOrNull(item.fuel_type ?? null),
    type: textOrNull(item.type ?? null),
  };
}

/** DOM 卡片（article.listing-card）→ 统一卡片结构。 */
export function fromDomCard(raw) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const title = textOrNull(item.title ?? null);
  let url = null;
  if (typeof item.url === 'string' && item.url.trim() !== '') {
    try {
      const parsed = new URL(item.url, SITE_ORIGIN);
      if (isAllowedDrccarsHost(parsed.hostname)) url = parsed.href;
    } catch {
      url = null;
    }
  }
  const idMatch = url ? url.match(/\/cars\/([0-9a-f-]{8,})/i) : null;
  return {
    id: textOrNull(item.id ?? null) ?? idMatch?.[1] ?? null,
    url,
    title,
    priceRaw: item.priceText ?? item.price ?? null,
    currency: textOrNull(item.currency ?? item.currencyText ?? null),
    city: textOrNull(item.city ?? null),
    province: textOrNull(item.province ?? null),
    year: Number.isFinite(Number(item.year)) ? Math.trunc(Number(item.year)) : null,
    mileage: item.mileage ?? null,
    make: textOrNull(item.make ?? null),
    model: textOrNull(item.model ?? null),
    description: textOrNull(item.description ?? null),
    sellerName: textOrNull(item.sellerName ?? null),
    condition: normalizeCondition(item.condition ?? null),
    createdAt: textOrNull(item.postedAt ?? item.createdAt ?? null),
    listingType: textOrNull(item.listingType ?? null),
    isSold: false,
    transmission: null,
    fuelType: null,
    type: textOrNull(item.type ?? null),
  };
}

export { normalizeJsonCar as normalizeRawCar };

/**
 * 卡片 → 统一市场信号 item（site=drccars, language=fr, countryCode=CD）。
 * relationType 命中 "recherche / achat / wanted / buying" 等归 buy，默认 sell。
 */
export function toDrccarsItem(card) {
  const raw = card && typeof card === 'object' ? card : {};
  const url = typeof raw.url === 'string' && raw.url !== '' ? raw.url : null;
  const title = textOrNull(raw.title ?? null);
  const description = textOrNull(raw.description ?? null);
  const haystack = [title, description].filter(Boolean).join(' — ');
  const vehicle = parseVehicleFields(title ?? description ?? '');
  const defaultCurrency = textOrNull(raw.currency) ?? DEFAULT_LISTING_CURRENCY;
  let price;
  if (typeof raw.priceRaw === 'number') {
    price = Number.isFinite(raw.priceRaw) && raw.priceRaw >= 0
      ? { amount: Math.round(raw.priceRaw), currency: defaultCurrency.toUpperCase() }
      : { amount: null, currency: null };
  } else {
    price = parsePriceText(raw.priceRaw ?? null, { defaultCurrency });
  }
  const relation = inferRelationType(haystack);
  const explicitYear = Number.isFinite(Number(raw.year)) && Number(raw.year) >= 1970 && Number(raw.year) <= 2027
    ? Math.trunc(Number(raw.year))
    : null;
  const condition = normalizeCondition(raw.condition) ?? detectCondition(haystack);
  const postedAt = parsePostedAt(raw.createdAt);
  const mileage = Number.isFinite(Number(raw.mileage)) && Number(raw.mileage) >= 0
    ? Math.trunc(Number(raw.mileage))
    : (textOrNull(raw.mileage) ? textOrNull(raw.mileage) : null);
  return {
    site: SIGNAL_SITE_ID,
    sourceType: 'listing',
    url,
    postedAt,
    authorName: textOrNull(raw.sellerName),
    authorUrl: null,
    countryCode: 'CD',
    language: 'fr',
    text: description ?? title,
    title,
    brand: textOrNull(raw.make) ?? vehicle.brand,
    model: textOrNull(raw.model) ?? vehicle.model,
    year: explicitYear ?? vehicle.year,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url,
    raw: {
      id: textOrNull(raw.id),
      province: textOrNull(raw.province),
      city: textOrNull(raw.city),
      mileage,
      transmission: textOrNull(raw.transmission),
      fuelType: textOrNull(raw.fuelType),
      type: textOrNull(raw.type),
      priceText: textOrNull(typeof raw.priceRaw === 'string' ? raw.priceRaw : (raw.priceRaw === null || raw.priceRaw === undefined ? null : String(raw.priceRaw))),
      conditionText: textOrNull(raw.condition),
      sellerName: textOrNull(raw.sellerName),
      postedAtText: textOrNull(raw.createdAt),
      listingType: textOrNull(raw.listingType),
    },
  };
}

/** 详情页结果合并进卡片（只补非空字段）。 */
export function mergeDetailIntoCard(card, detail) {
  const base = card && typeof card === 'object' ? { ...card } : {};
  const extra = detail && typeof detail === 'object' ? detail : {};
  const mapping = [
    ['description', 'description'],
    ['city', 'city'],
    ['sellerName', 'sellerName'],
    ['condition', 'condition'],
    ['createdAt', 'postedAt'],
    ['title', 'title'],
  ];
  for (const [target, source] of mapping) {
    const value = target === 'condition'
      ? normalizeCondition(extra[source])
      : textOrNull(extra[source]);
    if (value && !textOrNull(base[target])) base[target] = value;
  }
  if (!base.description && textOrNull(extra.description)) base.description = textOrNull(extra.description);
  if (!Number.isFinite(Number(base.year)) && Number.isFinite(Number(extra.year))) base.year = Number(extra.year);
  if (!base.mileage && extra.mileage) base.mileage = extra.mileage;
  if (!base.priceRaw && extra.priceText) base.priceRaw = extra.priceText;
  return base;
}

/** 输出形状：{ site:'drccars.com', url, items, count, source? }。 */
export function buildDrccarsResult(url, items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const result = {
    site: SITE_ID,
    url: typeof url === 'string' ? url : null,
    items: list,
    count: list.length,
  };
  if (options.source) result.source = options.source;
  return result;
}

const RATE_LIMIT_PATTERNS = [
  /maintenance/i,
  /trop de (?:demandes|requetes|requêtes)/i,
  /(?:reessayer|réessayer|reessayez|réessayez)\s+(?:plus tard|dans quelques?)/i,
  /temporairement (?:indisponible|inaccessible|restreint|bloquee?|bloquée?)/i,
  /(?:limite|quota|nombre maximum)[^.]{0,40}(?:atteint|atteinte|depasse|dépassé|dépassée)/i,
  /service (?:momentanement |momentanément )?indisponible/i,
  /site (?:est )?en maintenance/i,
  /trop d.annonces/i,
  /acces (?:temporairement )?(?:restreint|refuse|refusé)/i,
  /too many requests/i,
];

export function matchRateLimit(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const re of RATE_LIMIT_PATTERNS) {
    if (re.test(text)) {
      const line = text.split(/\r?\n/).map((item) => item.trim()).find((item) => item !== '' && re.test(item));
      return (line ?? text.trim()).slice(0, 200);
    }
  }
  return null;
}

/**
 * 页面内：抽取 drccars 列表页（序列化进 Chrome，自包含）。
 * 优先解析 Next.js RSC 流里的 "initialCars":[...]，其次 window.__NEXT_DATA__，
 * 最后用 article.listing-card DOM 兜底。
 */
export function extractFromPage() {
  const clean = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const bodyText = (document.body?.innerText || '').slice(0, 8000);
  const headText = `${document.title || ''} ${bodyText.slice(0, 800)}`;
  const blocked = /just a moment|checking your browser|verify you are human|attention required|cf-challenge|access denied/i.test(headText);
  const rateLimitRe = /maintenance|trop de (?:demandes|requetes|requêtes)|(?:reessayer|réessayer|reessayez|réessayez)\s+(?:plus tard|dans quelques?)|temporairement (?:indisponible|inaccessible|restreint|bloquee?|bloquée?)|service (?:momentanement |momentanément )?indisponible|site (?:est )?en maintenance|trop d.annonces|too many requests/i;
  const rateLimited = rateLimitRe.test(headText) ? headText.slice(0, 200) : null;
  const emptyHint = /aucune annonce|aucun v[ée]hicule|aucun r[ée]sultat|no (cars|vehicles|listings|results)|0 (voiture|v[ée]hicule|annonce)/i.test(bodyText);

  const extractJsonArrayAfter = (text, marker) => {
    const idx = text.indexOf(marker);
    if (idx < 0) return null;
    let i = idx + marker.length;
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text[i] !== '[') return null;
    const start = i;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (; i < text.length; i += 1) {
      const ch = text[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  };

  let embeddedCars = [];
  // 1) Next.js App Router RSC 流：self.__next_f.push([1,"..."])
  const chunks = [];
  for (const script of document.querySelectorAll('script')) {
    const text = script.textContent || '';
    if (!text.includes('__next_f.push')) continue;
    const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      try {
        chunks.push(JSON.parse(m[1]));
      } catch {
        // 忽略无法解析的片段。
      }
    }
  }
  if (chunks.length > 0) {
    const combined = chunks.join('');
    const cars = extractJsonArrayAfter(combined, '"initialCars":');
    if (Array.isArray(cars)) embeddedCars = cars;
  }
  // 2) window.__NEXT_DATA__ / #__NEXT_DATA__ 兜底
  if (embeddedCars.length === 0) {
    try {
      const node = document.getElementById('__NEXT_DATA__');
      const data = node ? JSON.parse(node.textContent || 'null') : window.__NEXT_DATA__;
      const pageProps = data?.props?.pageProps ?? data?.pageProps ?? null;
      if (Array.isArray(pageProps?.cars)) embeddedCars = pageProps.cars;
      else if (Array.isArray(pageProps?.initialCars)) embeddedCars = pageProps.initialCars;
    } catch {
      // 忽略。
    }
  }

  // 3) DOM 卡片兜底：article.listing-card
  const domCards = [];
  const seen = new Set();
  const articles = [...document.querySelectorAll('article.listing-card, article[class*="listing-card" i], a[href^="/cars/"]')];
  for (const node of articles) {
    const article = node.tagName === 'ARTICLE' ? node : (node.closest('article') ?? node.parentElement);
    const anchor = node.matches?.('a[href]') ? node : (article?.querySelector('a[href*="/cars/"]') ?? node.querySelector?.('a[href*="/cars/"]'));
    const href = anchor?.getAttribute('href') ?? '';
    if (!/^\/cars\/[0-9a-f-]{8,}/i.test(href)) continue;
    const url = new URL(href, location.href).href;
    if (seen.has(url)) continue;
    seen.add(url);
    const cardText = (article?.innerText || '').replace(/\s+/g, ' ').trim();
    const paragraphs = [...(article?.querySelectorAll('p') ?? [])].map((el) => clean(el.textContent)).filter(Boolean);
    const img = article?.querySelector('img');
    const priceMatches = (cardText.match(/(?:US\$|\$|CDF|FC|USD)\s?\d[\d.,]*(?:\s\d{3})*/gi) ?? []).map((s) => s.trim());
    let year = null;
    let condition = null;
    for (const dl of article?.querySelectorAll('dl > div, dl div') ?? []) {
      const dt = clean(dl.querySelector('dt')?.textContent) ?? '';
      const dd = clean(dl.querySelector('dd')?.textContent) ?? '';
      if (/^(ann[ée]e|year|ano)$/i.test(dt) && /^\d{4}$/.test(dd)) year = Number(dd);
      if (/^([ée]tat|condition|estado)$/i.test(dt)) condition = dd;
    }
    if (!year) {
      const ym = cardText.match(/\b(19[7-9]\d|20[0-2]\d)\b/);
      if (ym) year = Number(ym[1]);
    }
    const kmMatch = cardText.match(/\b(\d[\d\s.,]{0,12})\s?km\b/i);
    const title = clean(img?.getAttribute('alt'))
      ?? (paragraphs.length >= 2 ? `${paragraphs[0]} ${paragraphs[1]}` : paragraphs[0] ?? clean(anchor?.textContent));
    const make = paragraphs.length >= 2 ? paragraphs[0] : null;
    const model = paragraphs.length >= 2 ? paragraphs[1] : null;
    domCards.push({
      id: href.match(/\/cars\/([0-9a-f-]{8,})/i)?.[1] ?? null,
      url,
      title,
      make,
      model,
      priceText: priceMatches.length > 0 ? priceMatches[priceMatches.length - 1] : null,
      city: null,
      province: null,
      year,
      mileage: kmMatch ? clean(kmMatch[1]) : null,
      condition,
      postedAt: null,
      description: null,
      sellerName: null,
    });
  }

  const hasListingDom = embeddedCars.length > 0 || domCards.length > 0
    || Boolean(document.querySelector('article.listing-card, .listing-card'));
  return {
    embeddedCars,
    domCards,
    blocked,
    rateLimited,
    emptyHint,
    hasListingDom,
    finalUrl: location.href,
  };
}

/**
 * 页面内：抽取 drccars 详情页（序列化进 Chrome，自包含）。
 * 主要按可见文本行标签（Année / Kilométrage / Localisation / État / Vendeur /
 * Description / Publié）取值，兼容 SSR 文本。
 */
export function extractDetailFromPage() {
  const clean = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const bodyText = document.body?.innerText || '';
  const lines = bodyText.split(/\r?\n/).map((line) => line.trim());

  const valueAfterLabel = (pattern) => {
    for (let i = 0; i < lines.length; i += 1) {
      if (!pattern.test(lines[i])) continue;
      // 有的行是 "Label : value" 同在一行。
      const inline = lines[i].replace(pattern, '').replace(/^[\s:：-]+/, '').trim();
      if (inline && inline !== lines[i].trim()) return inline;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j += 1) {
        if (lines[j] !== '' && !pattern.test(lines[j])) return lines[j];
      }
    }
    return null;
  };

  let description = null;
  for (const heading of document.querySelectorAll('h1, h2, h3, h4')) {
    if (/^description$/i.test((heading.textContent || '').trim())) {
      const next = heading.nextElementSibling;
      if (next) description = (next.innerText || next.textContent || '').trim();
      if (!description && heading.parentElement) {
        const parentText = (heading.parentElement.innerText || '').trim();
        description = parentText.replace(/^description\s*/i, '').trim();
      }
      if (description) break;
    }
  }
  if (!description) {
    const el = document.querySelector('[class*="whitespace-pre-wrap"]');
    if (el) description = (el.innerText || el.textContent || '').trim();
  }

  const yearText = valueAfterLabel(/^\s*(?:ann[ée]e|year|ano)\s*[:：-]?\s*$/i) ?? valueAfterLabel(/^\s*(?:ann[ée]e|year|ano)\s*[:：]/i);
  const year = yearText && /^\d{4}$/.test(yearText.trim()) ? Number(yearText.trim()) : null;
  const mileageText = valueAfterLabel(/^\s*kilom[ée]trage\s*[:：-]?\s*$/i);
  const city = valueAfterLabel(/^\s*(?:localisation|location|ville|city)\s*[:：-]?\s*$/i)
    ?? valueAfterLabel(/^\s*(?:localisation|location|ville|city)\s*[:：]/i);
  const condition = valueAfterLabel(/^\s*(?:[ée]tat|condition)\s*[:：-]?\s*$/i)
    ?? (bodyText.match(/\b(Neuf|Occasion|New|Used)\b/i)?.[1] ?? null);
  const sellerRaw = valueAfterLabel(/^\s*vendeur\s*[:：-]?\s*$/i)
    ?? valueAfterLabel(/^\s*vendeur\s*[:：]/i);
  const sellerName = clean(sellerRaw) && clean(sellerRaw).length >= 2 ? clean(sellerRaw) : null;
  const publishedMatch = bodyText.match(/(?:Publi[ée]|Post[ée]|Cr[ée][ée])\s+(?:le\s+)?(?:il y a\s+[^\n]+|aujourd'hui[^\n]*|hier[^\n]*|[^\n]+)/i);
  const relativeMatch = bodyText.match(/il y a\s+\d+\s+(?:jours?|heures?|minutes?|semaines?|mois|ans?)/i);
  const postedAt = clean(relativeMatch?.[0] ?? publishedMatch?.[0] ?? null)?.replace(/^publi[ée]\s*(?:le\s+)?/i, '') ?? null;
  const titleMatch = bodyText.match(/^(.+?)\s*[–-]\s*Car for sale/mi);
  const priceMatch = bodyText.match(/(?:US\$|\$|CDF|FC)\s?\d[\d.,]*(?:\s\d{3})*/i);

  return {
    title: clean(document.querySelector('h1')?.textContent) ?? clean(titleMatch?.[1]),
    description: description ? description.slice(0, 4000) : null,
    city: clean(city),
    sellerName: clean(sellerName)?.slice(0, 120) ?? null,
    condition: clean(condition),
    year,
    mileage: clean(mileageText),
    postedAt,
    priceText: clean(priceMatch?.[0]),
  };
}
