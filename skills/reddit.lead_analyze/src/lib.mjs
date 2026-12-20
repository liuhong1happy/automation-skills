// reddit.lead_analyze 的纯函数层（纯 Node，无网络、无浏览器、无 LLM）：
//   - 参数归一（posts/comments 可接受字符串/对象数组，缺失字段降级不报错）
//   - 词典分类：dealer / importer / procurement / buyer_intent / buyer(price_ask)
//   - 车型/年款/价格抽取（品牌、型号、年份、币种与 k/m 后缀）
//   - 国家推断（子版块/标题/正文关键词）与语言推断（默认 en）
//   - 评论询价识别
//   - 按用户名小写合并 people、按 (brand/model/year/price/evidenceUrl) 去重 vehicles
//
// 本文件不 import 浏览器、网络或 sidecar 模块，`node --test` 可直接覆盖。

export const PLATFORM = 'reddit';
export const SITE = 'reddit';
export const DEFAULT_MIN_CONFIDENCE = 0.4;
export const SKIPPED_LIMIT = 200;
export const SIGNALS_LIMIT = 12;
export const LEAD_TYPES = Object.freeze(['dealer', 'importer', 'buyer_intent', 'procurement', 'buyer']);
export const RELATION_TYPES = Object.freeze(['sell', 'buy', 'procurement', 'price_ask']);

/** 参数错误：code 与服务端约定的错误码一致。 */
export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

function invalid(message) {
  return new ParamError('invalid_params', message);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function round4(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(clamp(value, 0, 1) * 10000) / 10000;
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
}

function oneLine(value) {
  return cleanText(value).replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------ */
/* 参数归一                                                             */
/* ------------------------------------------------------------------ */

function normalizeItemsInput(value, name) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) throw invalid(`${name} must be an array`);
  return value.filter((item) => item !== undefined && item !== null);
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let minConfidence = DEFAULT_MIN_CONFIDENCE;
  if (input.minConfidence !== undefined && input.minConfidence !== null) {
    const number = typeof input.minConfidence === 'number'
      ? input.minConfidence
      : Number(String(input.minConfidence).trim());
    if (!Number.isFinite(number)) throw invalid('minConfidence must be a number between 0 and 1');
    minConfidence = clamp(number, 0, 1);
  }

  let includeDealers = true;
  if (input.includeDealers !== undefined && input.includeDealers !== null) {
    if (typeof input.includeDealers !== 'boolean') throw invalid('includeDealers must be a boolean');
    includeDealers = input.includeDealers;
  }

  let defaultCountryCode = null;
  if (input.defaultCountryCode !== undefined && input.defaultCountryCode !== null && input.defaultCountryCode !== '') {
    if (typeof input.defaultCountryCode !== 'string') throw invalid('defaultCountryCode must be an ISO-2 code');
    const code = input.defaultCountryCode.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) throw invalid('defaultCountryCode must be an ISO-2 code');
    defaultCountryCode = code;
  }

  return {
    posts: normalizeItemsInput(input.posts, 'posts'),
    comments: normalizeItemsInput(input.comments, 'comments'),
    minConfidence,
    includeDealers,
    defaultCountryCode,
  };
}

/* ------------------------------------------------------------------ */
/* 文本匹配工具                                                         */
/* ------------------------------------------------------------------ */

export function normalizeForMatch(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const TERM_PATTERNS = new Map();

function termPattern(term) {
  const key = term.toLowerCase();
  let pattern = TERM_PATTERNS.get(key);
  if (!pattern) {
    const escaped = term
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\s+/g, '\\s+');
    pattern = new RegExp(`(^|[^a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    TERM_PATTERNS.set(key, pattern);
  }
  return pattern;
}

/** 大小写不敏感的整词/短语匹配；返回首次出现下标或 -1。 */
export function findTerm(haystack, term) {
  if (typeof haystack !== 'string' || typeof term !== 'string' || term.trim() === '') return -1;
  const match = termPattern(term.trim()).exec(haystack);
  if (!match) return -1;
  return match.index + match[1].length;
}

export function matchTerms(text, terms) {
  const source = String(text ?? '');
  if (source.trim() === '') return [];
  const out = [];
  const seen = new Set();
  for (const term of Array.isArray(terms) ? terms : []) {
    if (typeof term !== 'string') continue;
    const trimmed = term.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    if (findTerm(source, trimmed) !== -1) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 分类词典                                                             */
/* ------------------------------------------------------------------ */

export const DEALER_TERMS = Object.freeze([
  'for sale', 'selling', 'selling my', 'sell my', 'dealer', 'dealership', 'we have',
  'in stock', 'available for sale', 'price list', 'car lot', 'auto lot', 'showroom',
  'trade in', 'trade-in', 'cars for sale', 'car for sale', 'tokunbo', 'foreign used',
  'brand new', 'dm for price', 'serious buyers', 'cars available', 'car available',
  'we sell', 'we are selling', 'selling fast', 'stock available', 'asking price',
  'clean title', 'cars in stock', 'vehicles for sale', 'vehicle for sale', 'car sales',
  'auto sales', 'motors', 'car mart', 'car stand', 'car yard',
]);

export const IMPORTER_TERMS = Object.freeze([
  'import', 'imports', 'importing', 'imported', 'importer', 'importers',
  'shipping', 'shipping line', 'shipping agent', 'clearing', 'clearing agent',
  'clearing and forwarding', 'customs', 'custom clearance', 'customs clearance',
  'customs broker', 'port clearance', 'port charges', 'roro', 'ro-ro', 'ro/ro',
  'freight', 'freight forwarder', 'shipment', 'c&f', 'cnf', 'landing cost',
  'vehicle import', 'car import', 'import car', 'import cars', 'importing cars',
]);

export const PROCUREMENT_TERMS = Object.freeze([
  'procure', 'procuring', 'procurement', 'procurement manager', 'sourcing',
  'sourcing manager', 'source cars', 'wholesale', 'wholesale price', 'bulk',
  'bulk purchase', 'buying in bulk', 'container', 'containers', 'container load',
  'dealer price', 'trade price', 'fleet', 'fleet purchase', 'buyer for',
  'purchasing', 'purchasing manager',
]);

export const BUYER_INTENT_TERMS = Object.freeze([
  'looking for', 'look for', 'want to buy', 'wanna buy', 'want a car', 'need a car',
  'need cars', 'searching for', 'in search of', 'where can i buy', 'where can i get',
  'recommend', 'recommendation', 'suggestions', 'should i buy', 'buying a',
  'interested in buying', 'planning to buy', 'ready to buy', 'help me find',
  'which car', 'what car should i buy', 'anyone selling', 'who is selling',
  'any car for sale', 'budget', 'my budget', 'budget is', 'budget of', 'budget around',
  'dm me if you have',
]);

export const PRICE_ASK_TERMS = Object.freeze([
  'how much', 'how much is', 'how much for', 'whats the price', "what's the price",
  'what is the price', 'what price', 'dm price', 'last price', 'price please',
  'price pls', 'price?', 'cost?', 'best price', 'final price', 'bottom price',
  'asking price', 'quote',
]);

const PRICE_ASK_PATTERNS = Object.freeze([
  { label: 'how much', pattern: /\bhow much\b/i },
  { label: 'whats the price', pattern: /\bwhat(?:'s| is|s)?\s+(?:the\s+)?price\b/i },
  { label: 'price?', pattern: /\b(?:price|cost)\b[^.!?\n]{0,24}\?/i },
  { label: 'last price', pattern: /\b(?:last|best|final|bottom)\s+price\b/i },
  { label: 'dm price', pattern: /\b(?:dm|inbox|pm|send)\s+(?:me\s+)?(?:the\s+)?price\b/i },
  { label: 'how much for', pattern: /\bhow much\s+(?:for|is)\b/i },
]);

/** 价格询问信号：词典 + 问句正则。 */
export function matchPriceAskSignals(text) {
  const source = String(text ?? '');
  const matched = matchTerms(source, PRICE_ASK_TERMS);
  const seen = new Set(matched.map((term) => term.toLowerCase()));
  for (const { label, pattern } of PRICE_ASK_PATTERNS) {
    if (seen.has(label)) continue;
    if (pattern.test(source)) {
      seen.add(label);
      matched.push(label);
    }
  }
  return matched;
}

/** 针对一段文本返回各意图类别的命中词。 */
export function detectSignals(text) {
  const source = String(text ?? '');
  return {
    dealer: matchTerms(source, DEALER_TERMS),
    importer: matchTerms(source, IMPORTER_TERMS),
    procurement: matchTerms(source, PROCUREMENT_TERMS),
    buyer_intent: matchTerms(source, BUYER_INTENT_TERMS),
    buyer: matchPriceAskSignals(source),
  };
}

function scoreFromMatches(matchesByItem) {
  const lists = (Array.isArray(matchesByItem) ? matchesByItem : []).filter((list) => list.length > 0);
  if (lists.length === 0) return 0;
  const totalMatches = lists.reduce((sum, list) => sum + list.length, 0);
  const maxMatch = lists.reduce((max, list) => Math.max(max, list.length), 0);
  const matchedItems = lists.length;
  const raw = 0.42
    + Math.min(0.2, Math.max(0, maxMatch - 1) * 0.1)
    + Math.min(0.24, Math.max(0, matchedItems - 1) * 0.08)
    + (totalMatches >= 2 ? 0.05 : 0);
  return round4(clamp(raw, 0, 0.95));
}

/**
 * 对一组文本（一个人自己的帖子/评论合并）做意图分类。
 * 返回 { leadType, confidence, signals, scores }；没有信号时 leadType=''、confidence=0。
 */
export function classifyTexts(texts) {
  const list = (Array.isArray(texts) ? texts : [texts])
    .map((item) => (typeof item === 'string' ? item : ''))
    .filter((text) => text.trim() !== '');

  const byType = {
    dealer: [],
    importer: [],
    procurement: [],
    buyer_intent: [],
    buyer: [],
  };
  const signalMap = {
    dealer: [],
    importer: [],
    procurement: [],
    buyer_intent: [],
    buyer: [],
  };
  const seenSignal = {
    dealer: new Set(),
    importer: new Set(),
    procurement: new Set(),
    buyer_intent: new Set(),
    buyer: new Set(),
  };

  for (const text of list) {
    const signals = detectSignals(text);
    for (const type of LEAD_TYPES) {
      const matched = signals[type];
      if (matched.length > 0) byType[type].push(matched);
      for (const term of matched) {
        const key = term.toLowerCase();
        if (seenSignal[type].has(key)) continue;
        seenSignal[type].add(key);
        signalMap[type].push(term);
      }
    }
  }

  const scores = {};
  for (const type of LEAD_TYPES) scores[type] = scoreFromMatches(byType[type]);

  // 同分/接近时优先级：dealer > importer > procurement > buyer_intent > buyer。
  let leadType = '';
  let confidence = 0;
  for (const type of ['dealer', 'importer', 'procurement', 'buyer_intent', 'buyer']) {
    if (scores[type] > confidence + 1e-9) {
      confidence = scores[type];
      leadType = type;
    }
  }

  // B 端强信号存在时，不让 C 端意向/问价抢走判定。
  if (leadType === 'buyer_intent' || leadType === 'buyer') {
    const b2b = ['dealer', 'importer', 'procurement']
      .map((type) => ({ type, score: scores[type] }))
      .filter((entry) => entry.score >= 0.55)
      .sort((a, b) => b.score - a.score)[0];
    if (b2b && b2b.score >= confidence - 0.05) {
      leadType = b2b.type;
      confidence = b2b.score;
    }
  }

  if (!leadType || confidence <= 0) {
    return { leadType: '', confidence: 0, signals: [], scores };
  }
  return {
    leadType,
    confidence: round4(confidence),
    signals: (signalMap[leadType] ?? []).slice(0, SIGNALS_LIMIT),
    scores,
  };
}

/* ------------------------------------------------------------------ */
/* 作者归一 / 机器人过滤                                                */
/* ------------------------------------------------------------------ */

/** 去掉 u/、/u/ 前缀与首尾空白；缺失返回 null。 */
export function normalizeUsername(raw) {
  if (typeof raw !== 'string') return null;
  let name = raw.trim();
  name = name.replace(/^\/?u\//i, '').trim();
  if (name === '') return null;
  return name;
}

/** 机器人 / 已删除 / 已移除作者判定。 */
export function isBotOrDeletedAuthor(raw) {
  const name = normalizeUsername(raw);
  if (!name) return true;
  const lower = name.toLowerCase();
  if (lower === '[deleted]' || lower === '[removed]') return true;
  if (lower === 'automoderator' || lower.startsWith('automod')) return true;
  if (/bot$/i.test(lower)) return true;
  if (/^bot[-_]/i.test(lower)) return true;
  return false;
}

export function profileUrlFor(username) {
  const name = normalizeUsername(username);
  if (!name) return null;
  return `https://www.reddit.com/user/${encodeURIComponent(name)}`;
}

/* ------------------------------------------------------------------ */
/* 车型 / 年款 / 价格抽取                                               */
/* ------------------------------------------------------------------ */

const BRAND_DEFS = Object.freeze([
  { name: 'Toyota', aliases: ['toyota'] },
  { name: 'Honda', aliases: ['honda'] },
  { name: 'Lexus', aliases: ['lexus'] },
  { name: 'Mercedes', aliases: ['mercedes-benz', 'mercedes benz', 'mercedes', 'benz'] },
  { name: 'Nissan', aliases: ['nissan'] },
  { name: 'Hyundai', aliases: ['hyundai'] },
  { name: 'Kia', aliases: ['kia'] },
  { name: 'Ford', aliases: ['ford'] },
  { name: 'Changan', aliases: ['changan'] },
  { name: 'GAC', aliases: ['gac'] },
  { name: 'Chery', aliases: ['chery'] },
  { name: 'BYD', aliases: ['byd'] },
  { name: 'Geely', aliases: ['geely'] },
  { name: 'Haval', aliases: ['haval'] },
  { name: 'Great Wall', aliases: ['great wall', 'gwm'] },
  { name: 'Tank', aliases: ['tank'], pattern: /\btank(?=\s+\d{2,4}\b)/i, aliasLength: 4 },
  { name: 'MG', aliases: ['mg'] },
  { name: 'Isuzu', aliases: ['isuzu'] },
  { name: 'Peugeot', aliases: ['peugeot'] },
  { name: 'Volkswagen', aliases: ['volkswagen', 'vw'] },
  { name: 'BMW', aliases: ['bmw'] },
  { name: 'Audi', aliases: ['audi'] },
  { name: 'Mitsubishi', aliases: ['mitsubishi'] },
  { name: 'Suzuki', aliases: ['suzuki'] },
  { name: 'Mazda', aliases: ['mazda'] },
  { name: 'Subaru', aliases: ['subaru'] },
]);

const MODEL_STOPWORDS = new Set([
  'for', 'with', 'and', 'or', 'in', 'on', 'at', 'to', 'from', 'the', 'a', 'an', 'is',
  'are', 'was', 'were', 'be', 'been', 'being', 'this', 'that', 'these', 'those', 'it',
  'its', 'my', 'our', 'your', 'their', 'his', 'her', 'we', 'i', 'you', 'they', 'he',
  'she', 'of', 'by', 'as', 'if', 'then', 'than', 'very', 'so', 'too', 'not', 'no',
  'yes', 'can', 'will', 'would', 'could', 'should', 'may', 'might', 'must', 'have',
  'has', 'had', 'do', 'does', 'did', 'get', 'got', 'give', 'sell', 'selling', 'sold',
  'sale', 'buy', 'buying', 'looking', 'want', 'wanted', 'need', 'needed', 'price',
  'prices', 'budget', 'budgets', 'cost', 'cheap', 'cheaper', 'affordable',
  'negotiable', 'available', 'stock', 'new', 'brand', 'used', 'clean', 'good', 'great',
  'best', 'nice', 'neat', 'sharp', 'foreign', 'tokunbo', 'registered', 'papers',
  'document', 'documents', 'docs', 'customs', 'cleared', 'duty', 'shipping', 'import',
  'imported', 'container', 'containers', 'wholesale', 'bulk', 'dealer', 'dealership',
  'sales', 'contact', 'call', 'whatsapp', 'dm', 'inbox', 'message', 'comment', 'reply',
  'urgent', 'fast', 'quick', 'serious', 'buyer', 'buyers', 'owner', 'seller',
  'mileage', 'km', 'kms', 'miles', 'petrol', 'diesel', 'automatic', 'manual',
  'transmission', 'engine', 'ac', 'leather', 'sunroof', 'camera', 'alloy', 'reverse',
  'accident', 'free', 'swap', 'consider', 'offer', 'finance', 'financing', 'installment',
  'installments', 'payment', 'payments', 'naira', 'dollars', 'dollar', 'usd', 'ngn',
  'ghs', 'kes', 'zar', 'gbp', 'eur', 'colour', 'color', 'red', 'black', 'white',
  'silver', 'grey', 'gray', 'blue', 'gold', 'brown', 'green', 'yellow', 'orange',
  'maroon', 'cream', 'location', 'lagos', 'abuja', 'nigeria', 'ghana', 'kenya',
  'accra', 'nairobi', 'delivery', 'pickup', 'pick', 'up', 'ship', 'port', 'very',
  'totally', 'mint', 'condition', 'going', 'lightly', 'slightly', 'few', 'years',
  'year', 'model', 'models', 'trim', 'edition', 'series', 'package', 'full',
  'option', 'options', 'features', 'feature', 'spec', 'specs', 'see', 'photo',
  'photos', 'picture', 'pictures', 'pics', 'video', 'videos', 'link', 'details',
  'info', 'information', 'whatsapp', 'call', 'text', 'contact', 'me', 'if', 'you',
  'interested', 'serious', 'only', 'firm', 'fixed', 'slightly', 'cheap', 'sale',
]);

function findBrandMatches(text) {
  const source = String(text ?? '');
  if (source.trim() === '') return [];
  const candidates = [];
  for (const brand of BRAND_DEFS) {
    const regexes = [];
    if (brand.pattern) {
      regexes.push({ regex: new RegExp(brand.pattern.source, 'gi'), aliasLength: brand.aliasLength ?? 4 });
    }
    for (const alias of brand.aliases) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
      const body = /^[A-Za-z0-9]/.test(alias) ? `(^|[^a-z0-9])${escaped}(?![a-z0-9])` : escaped;
      regexes.push({ regex: new RegExp(body, 'gi'), aliasLength: alias.length, prefixGroup: /^[A-Za-z0-9]/.test(alias) });
    }
    for (const { regex, aliasLength, prefixGroup } of regexes) {
      let match;
      while ((match = regex.exec(source)) !== null) {
        const prefix = prefixGroup && match[1] ? match[1].length : 0;
        const start = match.index + prefix;
        const consumed = match[0].slice(prefix);
        const end = start + consumed.length;
        candidates.push({ brand: brand.name, start, end, aliasLength });
        if (match[0].length === 0) regex.lastIndex += 1;
      }
    }
  }
  candidates.sort((a, b) => a.start - b.start || (b.end - a.end) || b.aliasLength - a.aliasLength);
  const selected = [];
  let lastEnd = -1;
  for (const candidate of candidates) {
    if (candidate.start < lastEnd) continue;
    selected.push(candidate);
    lastEnd = candidate.end;
  }
  return selected;
}

function extractModelAfterBrand(text, brandEnd) {
  const tail = String(text ?? '').slice(brandEnd, brandEnd + 100).replace(/^[\s,:;\-–—]+/, '');
  if (!tail) return null;
  const tokens = tail.split(/[\s,;:!?()[\]{}"'“”/\\|]+/).filter(Boolean).slice(0, 8);
  const accepted = [];
  const maxYear = new Date().getFullYear() + 1;
  for (const token of tokens) {
    if (accepted.length >= 2) break;
    const clean = token.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9-]+$/g, '');
    if (!clean) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(clean)) break;
    const lower = clean.toLowerCase();
    if (MODEL_STOPWORDS.has(lower)) break;
    if (/^\d{4}$/.test(clean)) {
      const num = Number(clean);
      if (num >= 1980 && num <= maxYear) break;
      if (num > 2027) break;
    }
    if (/^\d+$/.test(clean) && clean.length > 4) break;
    if (/^[A-Za-z]$/.test(clean)) break;
    accepted.push(clean);
  }
  return accepted.length > 0 ? accepted.join(' ') : null;
}

const CURRENCY_TOKEN_PATTERNS = Object.freeze([
  { code: 'NGN', pattern: /₦|\bNGN\b|\bNGN(?=\d)|\bnaira\b/gi },
  { code: 'USD', pattern: /US\$|\bUSD\b|\bUSD(?=\d)|\bdollars?\b|\$/gi },
  { code: 'GHS', pattern: /\bGHS\b|\bGHS(?=\d)|GH₵|₵|\bcedis?\b/gi },
  { code: 'KES', pattern: /\bKES\b|\bKES(?=\d)|\bKShs?\b|\bkshs?\b|\bshillings?\b/gi },
  { code: 'ZAR', pattern: /\bZAR\b|\bZAR(?=\d)|\brands?\b|\bR(?=\s?\d)/gi },
  { code: 'GBP', pattern: /£|\bGBP\b|\bGBP(?=\d)|\bpounds?\b/gi },
  { code: 'EUR', pattern: /€|\bEUR\b|\bEUR(?=\d)|\beuros?\b/gi },
]);

const MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, thousand: 1e3, million: 1e6, mn: 1e6 });

function amountFromMatch(numberText, suffix) {
  const value = Number(String(numberText).replace(/,/g, ''));
  if (!Number.isFinite(value) || value < 0) return null;
  const key = suffix ? String(suffix).toLowerCase() : '';
  const multiplier = key ? (MULTIPLIERS[key] ?? 1) : 1;
  const amount = value * multiplier;
  if (!Number.isFinite(amount)) return null;
  return Math.round(amount);
}

const NUMBER_AFTER = /^\s*[:\-]?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?:\s*(k|m|thousand|million|mn)\b)?/i;
const NUMBER_BEFORE = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|m|thousand|million|mn)?\s*$/i;

/**
 * 从文本抽取第一个价格：支持 USD/$、₦/NGN、GHS、KES、ZAR、£/GBP、€/EUR 与 k/m 后缀，
 * 也支持 "12,000 USD"、"1.5 million naira" 这类币种在后的写法。
 * 返回 { price:number|null, currency:string|null, raw:string|null }。
 */
export function extractPrice(text) {
  const source = String(text ?? '');
  if (source.trim() === '') return { price: null, currency: null, raw: null };

  const hits = [];
  for (const def of CURRENCY_TOKEN_PATTERNS) {
    const regex = new RegExp(def.pattern.source, def.pattern.flags);
    let match;
    while ((match = regex.exec(source)) !== null) {
      hits.push({ index: match.index, token: match[0], length: match[0].length, code: def.code });
      if (match[0].length === 0) regex.lastIndex += 1;
    }
  }
  hits.sort((a, b) => a.index - b.index);

  for (const hit of hits) {
    const afterStart = hit.index + hit.length;
    const after = source.slice(afterStart, afterStart + 36);
    const afterMatch = NUMBER_AFTER.exec(after);
    if (afterMatch) {
      const price = amountFromMatch(afterMatch[1], afterMatch[2]);
      if (price !== null) {
        return {
          price,
          currency: hit.code,
          raw: `${hit.token}${after.slice(0, afterMatch[0].length)}`.trim(),
        };
      }
    }
    const beforeStart = Math.max(0, hit.index - 24);
    const before = source.slice(beforeStart, hit.index);
    const beforeMatch = NUMBER_BEFORE.exec(before);
    if (beforeMatch) {
      const price = amountFromMatch(beforeMatch[1], beforeMatch[2]);
      if (price !== null) {
        const rawStart = beforeStart + beforeMatch.index;
        return {
          price,
          currency: hit.code,
          raw: source.slice(rawStart, afterStart).trim(),
        };
      }
    }
  }

  // 无币种时的兜底：仅接受「price/budget/asking/cost + 数字」。
  const keyword = /\b(?:price|budget|asking|cost|selling(?:\s+for)?|going\s+for)\b[^0-9]{0,18}(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?:\s*(k|m|thousand|million|mn)\b)?/i
    .exec(source);
  if (keyword) {
    const price = amountFromMatch(keyword[1], keyword[2]);
    if (price !== null && (keyword[2] || price >= 100)) {
      return { price, currency: null, raw: keyword[0].trim() };
    }
  }
  return { price: null, currency: null, raw: null };
}

function maskPriceText(text) {
  const currency = /(?:US\$|USD|NGN|GHS|KES|KShs?|ZAR|GBP|EUR|₦|₵|GH₵|\$|£|€)\s*\d[\d,]*(?:\.\d+)?\s*(?:k|m|thousand|million|mn)?/gi;
  const numberCurrency = /\d[\d,]*(?:\.\d+)?\s*(?:k|m|thousand|million|mn)?\s*(?:US\$|USD|NGN|GHS|KES|KShs?|ZAR|GBP|EUR|₦|₵|GH₵|\$|£|€)/gi;
  return String(text ?? '')
    .replace(currency, (match) => ' '.repeat(match.length))
    .replace(numberCurrency, (match) => ' '.repeat(match.length));
}

/** 抽取年款：4 位数字，范围 1980..当前年份+1；先遮蔽价格避免把价格当成年份。 */
export function extractYear(text, { nowYear = new Date().getFullYear() } = {}) {
  const source = maskPriceText(text);
  if (source.trim() === '') return null;
  const minYear = 1980;
  const maxYear = Number(nowYear) + 1;
  const regex = /\b(\d{4})\b/g;
  let match;
  while ((match = regex.exec(source)) !== null) {
    const year = Number(match[1]);
    if (year >= minYear && year <= maxYear) return year;
  }
  return null;
}

/**
 * 从一段文本抽取车辆。一个文本里出现多个品牌时各出一辆；
 * 型号取品牌后紧邻的 1–2 个非停用词 token；年款取全文；价格优先取品牌后片段。
 *
 * @returns {Array<{brand, model, year, price, currency, rawPrice}>}
 */
export function extractVehiclesFromText(text, options = {}) {
  const source = String(text ?? '');
  if (source.trim() === '') return [];
  const brandMatches = findBrandMatches(source);
  if (brandMatches.length === 0) return [];
  const wholeYear = extractYear(source, options);
  const wholePrice = extractPrice(source);

  const out = [];
  for (let index = 0; index < brandMatches.length; index += 1) {
    const match = brandMatches[index];
    const nextStart = brandMatches[index + 1]?.start ?? source.length;
    const tail = source.slice(match.end, Math.min(nextStart, match.end + 100));
    const model = extractModelAfterBrand(source, match.end);
    const segmentYear = extractYear(tail, options);
    const segmentPrice = extractPrice(tail);
    const priceInfo = segmentPrice.price !== null ? segmentPrice : wholePrice;
    out.push({
      brand: match.brand,
      model,
      year: segmentYear ?? wholeYear,
      price: priceInfo.price,
      currency: priceInfo.currency,
      rawPrice: priceInfo.raw,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 国家与语言推断                                                       */
/* ------------------------------------------------------------------ */

const COUNTRY_ALIASES = Object.freeze({
  NG: ['nigeria', 'naija', 'lagos', 'abuja', 'kano', 'ibadan', 'port harcourt', 'owerri', 'enugu', 'kaduna', 'benin city', 'nnewi', 'onitsha', 'uyo', 'calabar', 'warri', 'asaba', 'abeokuta', 'akure', 'jos'],
  GH: ['ghana', 'accra', 'kumasi', 'tamale', 'takoradi', 'tema', 'cape coast'],
  KE: ['kenya', 'nairobi', 'mombasa', 'kisumu', 'nakuru', 'eldoret', 'thika'],
  TZ: ['tanzania', 'dar es salaam', 'dodoma', 'arusha', 'mwanza', 'zanzibar', 'mbeya'],
  ZA: ['south africa', 'rsa', 'johannesburg', 'joburg', 'cape town', 'durban', 'pretoria', 'sandton', 'soweto', 'port elizabeth', 'bloemfontein', 'gqeberha'],
  AO: ['angola', 'luanda', 'benguela', 'huambo'],
  UG: ['uganda', 'kampala', 'entebbe', 'gulu'],
  CM: ['cameroon', 'cameroun', 'douala', 'yaounde', 'bamenda'],
  CI: ["cote d'ivoire", 'cote d ivoire', 'ivory coast', 'abidjan', 'yamoussoukro'],
  SN: ['senegal', 'dakar', 'thies'],
  BJ: ['benin', 'cotonou', 'porto novo'],
  TG: ['togo', 'lome'],
  BF: ['burkina faso', 'ouagadougou'],
  ML: ['mali', 'bamako'],
  NE: ['niger', 'niamey'],
  TD: ['chad', 'ndjamena', "n'djamena"],
  CD: ['dr congo', 'drc', 'kinshasa', 'lubumbashi', 'goma'],
  CG: ['congo', 'brazzaville', 'pointe noire'],
  GA: ['gabon', 'libreville'],
  GQ: ['equatorial guinea', 'malabo'],
  CF: ['central african republic', 'bangui'],
  EG: ['egypt', 'cairo', 'alexandria', 'giza'],
  MA: ['morocco', 'casablanca', 'rabat', 'marrakech'],
  DZ: ['algeria', 'algiers', 'oran'],
  TN: ['tunisia', 'tunis'],
  LY: ['libya', 'tripoli', 'benghazi'],
  SD: ['sudan', 'khartoum'],
  SS: ['south sudan', 'juba'],
  ET: ['ethiopia', 'addis ababa', 'dire dawa'],
  SO: ['somalia', 'mogadishu', 'hargeisa'],
  RW: ['rwanda', 'kigali'],
  BI: ['burundi', 'bujumbura'],
  ZM: ['zambia', 'lusaka', 'kitwe'],
  ZW: ['zimbabwe', 'harare', 'bulawayo'],
  MZ: ['mozambique', 'maputo', 'beira'],
  MW: ['malawi', 'lilongwe', 'blantyre'],
  BW: ['botswana', 'gaborone'],
  NA: ['namibia', 'windhoek'],
  MG: ['madagascar', 'antananarivo'],
  MU: ['mauritius', 'port louis'],
  GM: ['gambia', 'banjul'],
  LR: ['liberia', 'monrovia'],
  SL: ['sierra leone', 'freetown'],
  GN: ['guinea', 'conakry'],
  MR: ['mauritania', 'nouakchott'],
  US: ['united states', 'usa', 'u.s.a', 'america', 'houston', 'dallas', 'new york', 'los angeles', 'atlanta', 'chicago', 'miami'],
  CA: ['canada', 'toronto', 'vancouver', 'montreal'],
  GB: ['united kingdom', 'uk', 'england', 'london', 'manchester', 'birmingham'],
  DE: ['germany', 'berlin', 'munich', 'hamburg'],
  FR: ['france', 'paris', 'marseille', 'lyon'],
  ES: ['spain', 'madrid', 'barcelona'],
  IT: ['italy', 'rome', 'milan'],
  RU: ['russia', 'moscow'],
  UA: ['ukraine', 'kyiv', 'kiev'],
  TR: ['turkey', 'turkiye', 'istanbul', 'ankara'],
  AE: ['uae', 'united arab emirates', 'dubai', 'sharjah', 'abu dhabi'],
  SA: ['saudi arabia', 'riyadh', 'jeddah', 'dammam'],
  QA: ['qatar', 'doha'],
  KW: ['kuwait'],
  OM: ['oman', 'muscat'],
  JO: ['jordan', 'amman'],
  IQ: ['iraq', 'baghdad'],
  PK: ['pakistan', 'karachi', 'lahore', 'islamabad'],
  IN: ['india', 'mumbai', 'delhi', 'chennai', 'kolkata'],
  BD: ['bangladesh', 'dhaka'],
  LK: ['sri lanka', 'colombo'],
  CN: ['china', 'guangzhou', 'shenzhen', 'shanghai', 'beijing', 'qingdao', 'tianjin', 'ningbo', 'xiamen', 'zhengzhou', 'chengdu', 'yiwu'],
  JP: ['japan', 'tokyo', 'osaka'],
  KR: ['south korea', 'korea', 'seoul'],
  VN: ['vietnam', 'viet nam', 'hanoi', 'ho chi minh', 'saigon'],
  ID: ['indonesia', 'jakarta', 'surabaya'],
  TH: ['thailand', 'bangkok'],
  MY: ['malaysia', 'kuala lumpur'],
  PH: ['philippines', 'manila'],
  KH: ['cambodia', 'phnom penh'],
  AU: ['australia', 'sydney', 'melbourne'],
  NZ: ['new zealand', 'auckland'],
  MX: ['mexico', 'mexico city'],
  BR: ['brazil', 'sao paulo', 'rio de janeiro'],
  KZ: ['kazakhstan', 'almaty', 'astana'],
  UZ: ['uzbekistan', 'tashkent'],
});

const COUNTRY_ENTRIES = Object.entries(COUNTRY_ALIASES).flatMap(([code, aliases]) => (
  aliases.map((alias) => ({ code, alias: normalizeForMatch(alias) }))
)).sort((a, b) => b.alias.length - a.alias.length);

/** 在一段文本里找最早出现的国家/城市关键词（同位置取更长别名）。 */
export function detectCountryInText(rawText) {
  const text = normalizeForMatch(rawText);
  if (text === '') return null;
  let best = null;
  for (const entry of COUNTRY_ENTRIES) {
    const index = findTerm(text, entry.alias);
    if (index === -1) continue;
    if (!best || index < best.index || (index === best.index && entry.alias.length > best.alias.length)) {
      best = { code: entry.code, index, alias: entry.alias };
    }
  }
  return best ? { countryCode: best.code, alias: best.alias } : null;
}

/** 子版块名转成可匹配文本（SouthAfrica -> south africa）。 */
export function humanizeSubreddit(raw) {
  return String(raw ?? '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .trim();
}

/**
 * 推断某人的国家：
 *   1. 每条内容的标题+正文里出现的国家/城市关键词（权重 2，同国累加）；
 *   2. 所属子版块名（权重 1.5）；
 *   3. 都没有时回退 defaultCountryCode。
 * 返回 ISO-2 或 null。
 */
export function inferCountryForItems(items, { defaultCountryCode = null } = {}) {
  const scores = new Map();
  const firstSeen = new Map();
  let order = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const text = typeof item?.text === 'string' ? item.text : '';
    const textHit = detectCountryInText(text);
    if (textHit) {
      scores.set(textHit.countryCode, (scores.get(textHit.countryCode) ?? 0) + 2);
      if (!firstSeen.has(textHit.countryCode)) firstSeen.set(textHit.countryCode, order++);
    }
    const subText = humanizeSubreddit(item?.subreddit ?? '');
    if (subText) {
      const subHit = detectCountryInText(subText);
      if (subHit) {
        scores.set(subHit.countryCode, (scores.get(subHit.countryCode) ?? 0) + 1.5);
        if (!firstSeen.has(subHit.countryCode)) firstSeen.set(subHit.countryCode, order++);
      }
    }
  }
  if (scores.size === 0) {
    return typeof defaultCountryCode === 'string' && /^[A-Z]{2}$/.test(defaultCountryCode)
      ? defaultCountryCode
      : null;
  }
  let best = null;
  for (const [code, score] of scores.entries()) {
    const seen = firstSeen.get(code) ?? 9999;
    if (!best || score > best.score || (score === best.score && seen < best.seen)) {
      best = { code, score, seen };
    }
  }
  return best.code;
}

/** 语言启发式：文字系统 + 常见语言标记词，默认 en。 */
export function inferLanguage(texts) {
  const joined = (Array.isArray(texts) ? texts : [texts])
    .map((text) => (typeof text === 'string' ? text : ''))
    .join('\n');
  if (/[\u4e00-\u9fff]/.test(joined)) return 'zh';
  if (/[\u0400-\u04ff]/.test(joined)) return 'ru';
  if (/[\u0600-\u06ff]/.test(joined)) return 'ar';
  if (/[\u0900-\u097f]/.test(joined)) return 'hi';
  if (/[\u0e00-\u0e7f]/.test(joined)) return 'th';
  if (/[\u3040-\u30ff]/.test(joined)) return 'ja';
  if (/[\uac00-\ud7af]/.test(joined)) return 'ko';
  const lower = joined.toLowerCase();
  if (/\b(?:voiture|vendre|vends|prix|bonjour|merci|avec|pour|je\s+cherche|combien|disponible)\b/i.test(lower)) return 'fr';
  if (/\b(?:carro|vendo|venda|preco|preço|obrigado|procuro|quanto|disponivel)\b/i.test(lower)) return 'pt';
  if (/\b(?:gari|nauza|inauzwa|bei|tafadhali|naomba|ninatafuta|gharama)\b/i.test(lower)) return 'sw';
  return 'en';
}

/* ------------------------------------------------------------------ */
/* 输入归一                                                             */
/* ------------------------------------------------------------------ */

function derivePostIdFromUrl(url) {
  if (typeof url !== 'string') return null;
  const match = url.match(/\/comments\/([A-Za-z0-9]+)/);
  return match ? `t3_${match[1]}` : null;
}

function normalizeFullname(raw, prefix) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (text === '') return null;
  if (/^t[0-9]_/i.test(text)) {
    const kind = text.slice(0, 2).toLowerCase();
    const id = text.slice(3).trim();
    if (!id) return null;
    return `${kind}_${id}`;
  }
  return `${prefix}_${text}`;
}

function normalizePostItem(raw, index) {
  if (typeof raw === 'string') {
    return {
      kind: 'post',
      index,
      id: null,
      subreddit: null,
      title: '',
      body: cleanText(raw),
      authorRaw: null,
      evidenceUrl: null,
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const evidenceUrl = typeof raw.evidenceUrl === 'string' && raw.evidenceUrl.trim() !== ''
    ? raw.evidenceUrl.trim()
    : (typeof raw.permalink === 'string' && raw.permalink.trim() !== ''
      ? raw.permalink.trim()
      : (typeof raw.url === 'string' && raw.url.trim() !== '' ? raw.url.trim() : null));
  const id = normalizeFullname(raw.id ?? raw.name ?? raw.fullname, 't3') ?? derivePostIdFromUrl(evidenceUrl);
  const subredditRaw = raw.subreddit ?? raw.subredditName ?? raw.subreddit_name_prefixed ?? null;
  return {
    kind: 'post',
    index,
    id,
    subreddit: typeof subredditRaw === 'string' ? subredditRaw.replace(/^r\//i, '').trim() || null : null,
    title: cleanText(typeof raw.title === 'string' ? raw.title : ''),
    body: cleanText(typeof raw.body === 'string'
      ? raw.body
      : (typeof raw.selftext === 'string' ? raw.selftext : (typeof raw.text === 'string' ? raw.text : ''))),
    authorRaw: raw.author ?? raw.username ?? raw.user ?? raw.authorName ?? null,
    evidenceUrl,
  };
}

function normalizeCommentItem(raw, index) {
  if (typeof raw === 'string') {
    return {
      kind: 'comment',
      index,
      id: null,
      postId: null,
      subreddit: null,
      body: cleanText(raw),
      authorRaw: null,
      evidenceUrl: null,
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const evidenceUrl = typeof raw.evidenceUrl === 'string' && raw.evidenceUrl.trim() !== ''
    ? raw.evidenceUrl.trim()
    : (typeof raw.permalink === 'string' && raw.permalink.trim() !== ''
      ? raw.permalink.trim()
      : (typeof raw.url === 'string' && raw.url.trim() !== '' ? raw.url.trim() : null));
  const id = normalizeFullname(raw.id ?? raw.name ?? raw.commentId ?? raw.comment_id, 't1');
  const postIdRaw = raw.postId ?? raw.post_id ?? raw.link_id ?? raw.postFullname ?? null;
  const postId = normalizeFullname(postIdRaw, 't3') ?? derivePostIdFromUrl(evidenceUrl);
  const subredditRaw = raw.subreddit ?? raw.subredditName ?? raw.subreddit_name_prefixed ?? null;
  return {
    kind: 'comment',
    index,
    id,
    postId,
    subreddit: typeof subredditRaw === 'string' ? subredditRaw.replace(/^r\//i, '').trim() || null : null,
    body: cleanText(typeof raw.body === 'string'
      ? raw.body
      : (typeof raw.text === 'string' ? raw.text : (typeof raw.selftext === 'string' ? raw.selftext : ''))),
    authorRaw: raw.author ?? raw.username ?? raw.user ?? raw.authorName ?? null,
    evidenceUrl,
  };
}

/* ------------------------------------------------------------------ */
/* 车辆关系与询价                                                       */
/* ------------------------------------------------------------------ */

function itemRelationType(text, kind, fallbackLeadType) {
  const signals = detectSignals(text);
  const scores = {};
  for (const type of LEAD_TYPES) scores[type] = scoreFromMatches(signals[type].length > 0 ? [signals[type]] : []);
  let bestType = '';
  let bestScore = 0;
  for (const type of ['dealer', 'importer', 'procurement', 'buyer_intent', 'buyer']) {
    if (scores[type] > bestScore + 1e-9) {
      bestScore = scores[type];
      bestType = type;
    }
  }
  if (bestType && bestScore > 0) {
    if (bestType === 'dealer') return 'sell';
    if (bestType === 'importer' || bestType === 'procurement') return 'procurement';
    if (bestType === 'buyer') return 'price_ask';
    return 'buy';
  }
  if (fallbackLeadType === 'dealer') return 'sell';
  if (fallbackLeadType === 'importer' || fallbackLeadType === 'procurement') return 'procurement';
  if (fallbackLeadType === 'buyer') return kind === 'comment' ? 'price_ask' : 'buy';
  if (fallbackLeadType === 'buyer_intent') return 'buy';
  return kind === 'comment' ? 'price_ask' : 'buy';
}

export function isPriceInquiry(text) {
  const signals = matchPriceAskSignals(text);
  if (signals.length === 0) return false;
  // 明确在售语境（for sale / we have / price list / in stock / dm for price）不算买家询价。
  const seller = matchTerms(text, [
    'for sale', 'selling', 'we have', 'in stock', 'price list', 'available for sale',
    'dm for price', 'cars available', 'cars for sale', 'car for sale', 'showroom',
  ]);
  return seller.length === 0;
}

/* ------------------------------------------------------------------ */
/* 主分析函数                                                           */
/* ------------------------------------------------------------------ */

function addSkipped(state, stage, target, reason) {
  if (state.skipped.length >= SKIPPED_LIMIT) return;
  const key = `${stage}|${target ?? ''}|${reason}`;
  if (state.skipKeys.has(key)) return;
  state.skipKeys.add(key);
  state.skipped.push({ stage, target: target ?? null, reason });
}

function vehicleKey(vehicle) {
  return [
    String(vehicle.brand ?? '').toLowerCase(),
    String(vehicle.model ?? '').toLowerCase(),
    vehicle.year === null ? '' : String(vehicle.year),
    vehicle.price === null ? '' : String(vehicle.price),
    String(vehicle.evidenceUrl ?? ''),
  ].join('|');
}

/**
 * 纯分析入口：输入 reddit.collect 风格的 posts[] / comments[]（也容忍字符串/缺字段），
 * 输出 { platform:'reddit', people[], vehicles[], inquiries[], counts, skipped[] }。
 */
export function analyzeRedditLeads(rawParams = {}) {
  const params = normalizeParams(rawParams);
  const state = { skipped: [], skipKeys: new Set() };

  const posts = [];
  const comments = [];
  const seenIds = new Set();

  params.posts.forEach((raw, index) => {
    const item = normalizePostItem(raw, index);
    if (!item) return;
    const username = normalizeUsername(item.authorRaw);
    if (isBotOrDeletedAuthor(item.authorRaw)) {
      addSkipped(state, 'post', item.id ?? `post#${index}`, username ? 'bot_or_deleted_author' : 'missing_author');
      return;
    }
    if (item.id) {
      if (seenIds.has(item.id)) {
        addSkipped(state, 'post', item.id, 'duplicate');
        return;
      }
      seenIds.add(item.id);
    }
    posts.push({ ...item, username, uid: username.toLowerCase() });
  });

  params.comments.forEach((raw, index) => {
    const item = normalizeCommentItem(raw, index);
    if (!item) return;
    const username = normalizeUsername(item.authorRaw);
    if (isBotOrDeletedAuthor(item.authorRaw)) {
      addSkipped(state, 'comment', item.id ?? `comment#${index}`, username ? 'bot_or_deleted_author' : 'missing_author');
      return;
    }
    if (item.id) {
      if (seenIds.has(item.id)) {
        addSkipped(state, 'comment', item.id, 'duplicate');
        return;
      }
      seenIds.add(item.id);
    }
    comments.push({ ...item, username, uid: username.toLowerCase() });
  });

  const postsById = new Map();
  for (const post of posts) {
    if (post.id) postsById.set(post.id, post);
  }
  // 评论继承所属帖子子版块（用于国家推断）。
  for (const comment of comments) {
    if (!comment.subreddit && comment.postId && postsById.has(comment.postId)) {
      comment.subreddit = postsById.get(comment.postId).subreddit;
    }
  }

  // 合并条目到人。
  const peopleMap = new Map();
  const ensurePerson = (item) => {
    let person = peopleMap.get(item.uid);
    if (!person) {
      person = {
        uid: item.uid,
        username: item.username,
        items: [],
        evidenceUrls: [],
        evidenceSeen: new Set(),
        postIds: [],
        postSeen: new Set(),
        commentIds: [],
        commentSeen: new Set(),
      };
      peopleMap.set(item.uid, person);
    }
    return person;
  };
  const addItemToPerson = (person, item, text) => {
    person.items.push({ kind: item.kind, id: item.id, text, subreddit: item.subreddit, evidenceUrl: item.evidenceUrl });
    if (item.evidenceUrl && !person.evidenceSeen.has(item.evidenceUrl)) {
      person.evidenceSeen.add(item.evidenceUrl);
      person.evidenceUrls.push(item.evidenceUrl);
    }
    if (item.kind === 'post' && item.id && !person.postSeen.has(item.id)) {
      person.postSeen.add(item.id);
      person.postIds.push(item.id);
    }
    if (item.kind === 'comment' && item.id && !person.commentSeen.has(item.id)) {
      person.commentSeen.add(item.id);
      person.commentIds.push(item.id);
    }
  };

  for (const post of posts) {
    const text = [post.title, post.body].filter(Boolean).join('\n').trim();
    addItemToPerson(ensurePerson(post), post, text || post.title || post.body);
  }
  for (const comment of comments) {
    addItemToPerson(ensurePerson(comment), comment, comment.body);
  }

  // 分类每个人。
  const classified = new Map();
  for (const [uid, person] of peopleMap.entries()) {
    const result = classifyTexts(person.items.map((item) => item.text));
    const countryCode = inferCountryForItems(person.items, { defaultCountryCode: params.defaultCountryCode });
    const language = inferLanguage(person.items.map((item) => item.text));
    classified.set(uid, { result, countryCode, language });
  }

  // 组装 people（应用 minConfidence / includeDealers 过滤）。
  const people = [];
  for (const [uid, person] of peopleMap.entries()) {
    const { result, countryCode, language } = classified.get(uid);
    if (!result.leadType || result.confidence <= 0) {
      addSkipped(state, 'person', uid, 'no_signal');
      continue;
    }
    if (result.confidence < params.minConfidence) {
      addSkipped(state, 'person', uid, 'low_confidence');
      continue;
    }
    if (!params.includeDealers && result.leadType === 'dealer') {
      addSkipped(state, 'person', uid, 'dealers_excluded');
      continue;
    }
    people.push({
      platform: PLATFORM,
      uid: person.uid,
      username: person.username,
      name: person.username,
      profileUrl: profileUrlFor(person.username),
      leadType: result.leadType,
      confidence: result.confidence,
      countryCode,
      language,
      signals: result.signals,
      evidenceUrls: person.evidenceUrls,
      evidenceUrl: person.evidenceUrls[0] ?? null,
      postIds: person.postIds,
      commentIds: person.commentIds,
    });
  }
  people.sort((a, b) => b.confidence - a.confidence || a.uid.localeCompare(b.uid));

  // 车辆与询价（对所有有效条目抽取；includeDealers=false 仍保留 dealer 的车辆）。
  const vehicles = [];
  const vehicleSeen = new Set();
  const pushVehiclesFromItem = (item, text) => {
    const fallbackLeadType = classified.get(item.uid)?.result?.leadType ?? '';
    const relationType = itemRelationType(text, item.kind, fallbackLeadType);
    const extracted = extractVehiclesFromText(text);
    for (const vehicle of extracted) {
      const confidence = round4(clamp(
        0.45
        + (vehicle.model ? 0.15 : 0)
        + (vehicle.year !== null ? 0.1 : 0)
        + (vehicle.price !== null ? 0.1 : 0)
        + 0.05,
        0,
        0.95,
      ));
      const entry = {
        brand: vehicle.brand,
        model: vehicle.model,
        year: vehicle.year,
        price: vehicle.price,
        currency: vehicle.currency,
        relationType,
        evidenceUrl: item.evidenceUrl,
        author: item.username,
        confidence,
      };
      const key = vehicleKey(entry);
      if (vehicleSeen.has(key)) continue;
      vehicleSeen.add(key);
      vehicles.push(entry);
    }
  };

  for (const post of posts) {
    const text = [post.title, post.body].filter(Boolean).join('\n').trim();
    if (text) pushVehiclesFromItem(post, text);
  }
  for (const comment of comments) {
    if (comment.body) pushVehiclesFromItem(comment, comment.body);
  }

  const inquiries = [];
  const inquirySeen = new Set();
  for (const comment of comments) {
    if (!comment.body || !isPriceInquiry(comment.body)) continue;
    const commentId = comment.id ?? `t1_${comment.index}`;
    const key = `${commentId}|${comment.postId ?? ''}`;
    if (inquirySeen.has(key)) continue;
    inquirySeen.add(key);
    const price = extractPrice(comment.body);
    inquiries.push({
      commentId,
      postId: comment.postId,
      author: comment.username,
      text: comment.body,
      evidenceUrl: comment.evidenceUrl,
      priceHint: price.raw ?? null,
    });
  }

  return {
    platform: PLATFORM,
    people,
    vehicles,
    inquiries,
    counts: {
      people: people.length,
      vehicles: vehicles.length,
      inquiries: inquiries.length,
    },
    skipped: state.skipped,
  };
}
