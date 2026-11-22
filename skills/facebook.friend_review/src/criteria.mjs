// facebook.friend_review 的画像词典层。
//
// 与 facebook.audience_analyze 使用同一套 dealer / importer / buyer_intent 标准，
// 但本包必须自包含（市场包只下发自己的 src/），因此在这里保留一份精简实现：
//   - classifyPerson({ headline, posts, xDays, now }) 词典加权
//   - matchesCriteria(classification, criteria, { name, headline })
//   - parseFacebookTime / isWithinWindow 仅支持测试与页面常见的 ISO / 相对时间
//
// 不依赖浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。

export const LEAD_TYPES = Object.freeze(['dealer', 'importer', 'buyer_intent']);
export const MIN_CONFIDENCE_DEFAULT = 0.6;
export const X_DAYS_DEFAULT = 30;
export const SIGNALS_PER_PERSON = 5;

const DAY_MS = 24 * 60 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 60 * 60 * 1000;

export class CriteriaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CriteriaError';
  }
}

export function cleanInline(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/​/g, '').replace(/\s+/g, ' ').trim();
}

export function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/​/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round4(value) {
  return Math.round(clamp01(value) * 10000) / 10000;
}

function truncate(value, max) {
  const text = cleanInline(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

const UNIT_MS = Object.freeze({
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, 秒: 1000,
  m: 60 * 1000, min: 60 * 1000, mins: 60 * 1000, minute: 60 * 1000,
  minutes: 60 * 1000, 分钟: 60 * 1000, 分: 60 * 1000,
  h: 60 * 60 * 1000, hr: 60 * 60 * 1000, hrs: 60 * 60 * 1000,
  hour: 60 * 60 * 1000, hours: 60 * 60 * 1000, 小时: 60 * 60 * 1000,
  d: DAY_MS, day: DAY_MS, days: DAY_MS, 天: DAY_MS, 日: DAY_MS,
  w: 7 * DAY_MS, week: 7 * DAY_MS, weeks: 7 * DAY_MS, 周: 7 * DAY_MS,
  mo: 30 * DAY_MS, mos: 30 * DAY_MS, month: 30 * DAY_MS, months: 30 * DAY_MS,
  个月: 30 * DAY_MS,
  y: 365 * DAY_MS, yr: 365 * DAY_MS, yrs: 365 * DAY_MS, year: 365 * DAY_MS,
  years: 365 * DAY_MS, 年: 365 * DAY_MS,
});

/** 解析 ISO 时间与常见相对时间；解析不了返回 null，绝不臆测。 */
export function parseFacebookTime(raw, now = new Date()) {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw !== 'string') return null;
  const text = cleanInline(raw);
  if (text === '') return null;
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) return null;

  if (/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(text)) {
    const absolute = new Date(text);
    if (!Number.isNaN(absolute.getTime())) return absolute;
  }
  const lower = text.toLowerCase();
  if (/^(?:just now|now|刚刚)$/.test(lower)) return new Date(base.getTime());
  if (/^(?:yesterday|昨天)(?:\s|$)/.test(lower)) {
    return new Date(base.getTime() - DAY_MS);
  }

  const cjk = lower.match(/(\d+)\s*(秒|分钟|分|小时|天|日|周|个月|年)\s*前/);
  if (cjk) {
    const ms = UNIT_MS[cjk[2]];
    if (ms) return new Date(base.getTime() - Number(cjk[1]) * ms);
  }
  const english = lower.match(
    /^(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|months?|mos?|years?|yrs?|y)\s*(?:ago)?$/,
  );
  if (english) {
    const ms = UNIT_MS[english[2]];
    if (ms) return new Date(base.getTime() - Number(english[1]) * ms);
  }
  return null;
}

export function isWithinWindow(rawPostedAt, xDays = X_DAYS_DEFAULT, now = new Date()) {
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) return false;
  const days = Number(xDays);
  if (!Number.isFinite(days) || days <= 0) return false;
  const date = rawPostedAt instanceof Date ? rawPostedAt : parseFacebookTime(rawPostedAt, base);
  if (!date || Number.isNaN(date.getTime())) return false;
  const lower = base.getTime() - days * DAY_MS;
  return date.getTime() >= lower && date.getTime() <= base.getTime() + FUTURE_TOLERANCE_MS;
}

/* ------------------------------------------------------------------ */
/* 词典                                                                 */
/* ------------------------------------------------------------------ */

const TERM_PATTERNS = new Map();

function termPattern(term) {
  let pattern = TERM_PATTERNS.get(term);
  if (!pattern) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`(^|[^a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    TERM_PATTERNS.set(term, pattern);
  }
  return pattern;
}

function findTerm(haystack, term) {
  if (typeof haystack !== 'string' || typeof term !== 'string' || term === '') return -1;
  if (/[㐀-鿿]/.test(term)) return haystack.indexOf(term);
  const match = termPattern(term).exec(haystack);
  if (!match) return -1;
  return match.index + match[1].length;
}

const DEALER_BIO_TERMS = Object.freeze([
  'car dealer', 'auto dealer', 'automobile dealer', 'vehicle dealer', 'car sales',
  'auto sales', 'automobile sales', 'vehicle sales', 'car lot', 'auto lot', 'car mart',
  'car showroom', 'auto showroom', 'showroom', 'car yard', 'auto yard', 'car stand',
  'autos', 'automobiles', 'motors', 'motor company', 'motors ltd', 'dealership',
  'car trading', 'auto trading', 'car business', 'auto business', 'car merchant',
  'tokunbo', 'foreign used', 'cars for sale', 'vehicles for sale', 'cars available',
  'dealer', '车商', '汽车经销商', '二手车商', '车行', '汽车销售', '卖车', '车源',
]);

const DEALER_POST_TERMS = Object.freeze([
  'for sale', 'selling', 'tokunbo', 'foreign used', 'brand new', 'cars available',
  'car available', 'available for sale', 'price', 'asking', 'stock', 'showroom',
  'test drive', 'trade in', 'finance available', 'car lot', 'dealer', '出售', '售车',
  '现货', '价格', '车源', '看车', '可分期',
]);

const IMPORTER_BIO_TERMS = Object.freeze([
  'importer', 'vehicle importer', 'car importer', 'auto importer', 'import business',
  'vehicle import', 'car import', 'auto import', 'importing cars', 'import cars',
  'clearing agent', 'clearing and forwarding', 'customs broker', 'customs clearance',
  'customs agent', 'shipping agent', 'shipping line', 'freight forwarder',
  'port clearance', 'container', 'roro', 'ro-ro', 'ro/ro', 'c&f', 'cnf',
  'import', '进口商', '进口', '清关', '报关', '货代', '海运',
]);

const IMPORTER_POST_TERMS = Object.freeze([
  'import', 'imported', 'container', 'roro', 'ro-ro', 'ro/ro', 'clearing', 'customs',
  'duty', 'port', 'shipping', 'freight', 'c&f', 'cnf', 'arriving', 'shipment',
  '进口', '清关', '报关', '到港', '集装箱',
]);

const INTENT_TERMS = Object.freeze([
  'looking for', 'look for', 'want to buy', 'wanna buy', 'want a car', 'need a car',
  'need cars', 'searching for', 'seeking', 'anyone selling', 'who is selling',
  'recommend a car', 'recommend', 'my budget', 'budget of', 'ready to buy',
  'interested in buying', 'interested in a car', 'planning to buy', 'in need of a car',
  'buy a car', 'purchase a car', 'dm me if', 'send me price', 'best price',
  'how much for', 'any car for sale', 'help me find',
  '想买', '求购', '找车', '谁有', '求推荐', '预算', '想入手', '打算买', '需要一台',
]);

const NEGATIVE_TERMS = Object.freeze([
  'job', 'hiring', 'vacancy', 'recruiting', 'mechanic', 'repair', 'repairs', 'panel beater',
  'car wash', 'wash', 'rent', 'rental', 'driver wanted', 'looking for driver',
  '招聘', '求职', '维修', '修理', '洗车', '出租', '司机',
]);

const NEGATION_PATTERNS = Object.freeze([
  /\b(?:not|never|no longer|isn'?t|aren'?t|don'?t|doesn'?t|didn'?t)\s+(?:really\s+|actually\s+)?(?:looking|buying|interested|want(?:ing)?|need)\b/i,
  /(?:不买|不想买|不感兴趣|没兴趣|不想要|不需要|买不起|不考虑|不找|暂不购买)/,
]);

function matchTerms(text, terms) {
  const matched = [];
  for (const term of terms) {
    if (findTerm(text, term) !== -1 && !matched.includes(term)) matched.push(term);
  }
  return matched;
}

function isNegated(text) {
  return NEGATION_PATTERNS.some((pattern) => pattern.test(text));
}

/* ------------------------------------------------------------------ */
/* 画像                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 对一个人做词典加权画像。输入 headline（简介/类别/职业）与近期帖子；
 * 输出 { leadType, confidence, signals, lastPostAt, postCount }。
 * leadType 为空字符串表示没有足够信号。
 */
export function classifyPerson({
  headline = '',
  posts = [],
  xDays = X_DAYS_DEFAULT,
  now = new Date(),
} = {}) {
  const bio = cleanInline(headline);
  const bioLower = bio.toLowerCase();
  const list = (Array.isArray(posts) ? posts : [])
    .map((post) => {
      const item = post && typeof post === 'object' && !Array.isArray(post) ? post : {};
      return {
        url: typeof item.url === 'string' ? item.url : null,
        text: cleanText(item.text),
        postedAt: item.postedAt ?? null,
      };
    })
    .filter((post) => post.text !== '');

  const recent = [];
  for (const post of list) {
    const date = post.postedAt instanceof Date ? post.postedAt : parseFacebookTime(post.postedAt, now);
    if (!date || !isWithinWindow(date, xDays, now)) continue;
    recent.push({ ...post, at: date });
  }
  recent.sort((a, b) => b.at.getTime() - a.at.getTime());

  const signals = [];
  const addSignal = (type, text, url, postedAt = null) => {
    const value = truncate(text, 200);
    if (!value) return;
    signals.push({
      type,
      text: value,
      url: url ?? null,
      postedAt: postedAt ? postedAt.toISOString() : null,
    });
  };

  const negatives = matchTerms(bioLower, NEGATIVE_TERMS);
  const penalty = Math.min(0.2, negatives.length * 0.1);

  const dealerBio = matchTerms(bioLower, DEALER_BIO_TERMS);
  const importerBio = matchTerms(bioLower, IMPORTER_BIO_TERMS);
  const intentBio = isNegated(bioLower) ? [] : matchTerms(bioLower, INTENT_TERMS);

  const dealerPosts = [];
  const importerPosts = [];
  const intentPosts = [];
  for (const post of recent) {
    const textLower = post.text.toLowerCase();
    const d = matchTerms(textLower, DEALER_POST_TERMS);
    const i = matchTerms(textLower, IMPORTER_POST_TERMS);
    const n = isNegated(textLower) ? [] : matchTerms(textLower, INTENT_TERMS);
    if (d.length) dealerPosts.push(post);
    if (i.length) importerPosts.push(post);
    if (n.length) intentPosts.push(post);
  }

  const dealerScore = clamp01(
    (dealerBio.length ? 0.55 + Math.min(0.15, (dealerBio.length - 1) * 0.05) : 0)
    + Math.min(0.36, dealerPosts.length * 0.12)
    - penalty,
  );
  const importerScore = clamp01(
    (importerBio.length ? 0.55 + Math.min(0.15, (importerBio.length - 1) * 0.05) : 0)
    + Math.min(0.36, importerPosts.length * 0.12)
    - penalty,
  );
  const intentScore = clamp01(
    (intentBio.length ? 0.5 : 0)
    + (intentPosts.length ? 0.6 + Math.min(0.3, (intentPosts.length - 1) * 0.08) : 0)
    - penalty,
  );

  const scores = { dealer: dealerScore, importer: importerScore, buyer_intent: intentScore };
  let leadType = '';
  let confidence = 0;
  for (const type of LEAD_TYPES) {
    if (scores[type] > confidence + 1e-9) {
      confidence = scores[type];
      leadType = type;
    }
  }
  if ((dealerScore >= 0.55 || importerScore >= 0.55) && leadType === 'buyer_intent') {
    leadType = importerScore > dealerScore ? 'importer' : 'dealer';
    confidence = Math.max(dealerScore, importerScore);
  }

  if (confidence < 0.35) {
    return {
      leadType: '',
      confidence: round4(confidence),
      signals: [],
      lastPostAt: recent[0]?.at?.toISOString() ?? null,
      postCount: recent.length,
    };
  }

  if (leadType === 'dealer' && dealerBio.length) addSignal('bio', bio, null);
  else if (leadType === 'importer' && importerBio.length) addSignal('bio', bio, null);
  else if (leadType === 'buyer_intent' && intentBio.length) addSignal('bio', bio, null);

  const evidence = leadType === 'dealer'
    ? dealerPosts
    : leadType === 'importer'
      ? importerPosts
      : intentPosts;
  for (const post of evidence) {
    addSignal('post', post.text, post.url, post.at);
    if (signals.length >= SIGNALS_PER_PERSON) break;
  }

  return {
    leadType,
    confidence: round4(confidence),
    signals: signals.slice(0, SIGNALS_PER_PERSON),
    lastPostAt: recent[0]?.at?.toISOString() ?? null,
    postCount: recent.length,
  };
}

/**
 * 是否满足条件：
 *   criteria.types          leadType 白名单
 *   criteria.minConfidence  最低置信度
 *   criteria.keywords       姓名 / 简介 / 证据原句里至少命中一个
 */
export function matchesCriteria(classification, criteria, { name = '', headline = '' } = {}) {
  if (!classification || !criteria) return false;
  if (!LEAD_TYPES.includes(classification.leadType)) return false;
  if (!criteria.types.includes(classification.leadType)) return false;
  if (!(Number(classification.confidence) >= Number(criteria.minConfidence))) return false;
  if (criteria.keywords.length > 0) {
    const haystack = [
      name,
      headline,
      ...(classification.signals ?? []).map((signal) => signal.text),
    ].filter(Boolean).join(' ').toLowerCase();
    if (!criteria.keywords.some((keyword) => haystack.includes(keyword.toLowerCase()))) {
      return false;
    }
  }
  return true;
}
