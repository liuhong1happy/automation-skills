// nairaland.board_collect 的纯函数：
//   - parseBoardUrl / normalizeUrlList：主机白名单 + 版块/搜索页 URL 校验
//   - normalizeParams：参数边界与默认值（url/urls、maxPages、maxItems、headless、timeoutMs）
//   - pickNextPageUrl：分页候选筛选（next / page+1，同站且未访问）
//   - toForumItem / buildBoardResult：统一市场信号 items[] 与输出形状
//   - 车辆字段/意向/时间/价格启发式（与其它市场采集 skill 同款简化实现）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SITE_ID = 'nairaland.com';
export const SIGNAL_SITE_ID = 'nairaland';
export const ALLOWED_HOSTS = Object.freeze(['www.nairaland.com', 'nairaland.com']);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

export const DEFAULT_ACCOUNT_REF = 'nairaland-main';
export const MAX_PAGES_MIN = 1;
export const MAX_PAGES_MAX = 10;
export const MAX_PAGES_DEFAULT = 1;
export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 100;
export const MAX_ITEMS_DEFAULT = 30;
export const TIMEOUT_MIN_MS = 30000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 180000;
export const MAX_URLS = 20;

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

export function isAllowedNairalandHost(hostname) {
  return typeof hostname === 'string' && ALLOWED_HOST_SET.has(hostname.toLowerCase());
}

/**
 * 版块/搜索页 URL：允许 nairaland.com / www.nairaland.com 的 http(s) 绝对地址；
 * 拒绝帖子详情页（/<数字>/<slug>）与其它主机/凭据/非默认端口。
 */
export function parseBoardUrl(raw) {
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
  if (!isAllowedNairalandHost(url.hostname)) {
    throw new ParamError(
      'url_not_allowed',
      `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`,
    );
  }
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length >= 1 && /^\d+$/.test(segments[0])) {
    throw new ParamError(
      'url_not_allowed',
      'thread page is not supported; pass a board or search listing URL (e.g. /autos)',
    );
  }
  return {
    url: url.href,
    hostname: url.hostname.toLowerCase(),
    pathname: url.pathname,
  };
}

function normalizeUrlList(input) {
  const urls = [];
  const seen = new Set();
  const push = (raw) => {
    const parsed = parseBoardUrl(raw);
    if (seen.has(parsed.url)) return;
    seen.add(parsed.url);
    urls.push(parsed.url);
  };
  if (input.url !== undefined && input.url !== null && input.url !== '') push(input.url);
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) {
      throw new ParamError('invalid_params', 'urls must be an array of nairaland.com URLs');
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

/**
 * 参数归一：
 *   url          版块/搜索页（与 urls 至少一个；提供 urls 时可省略）
 *   urls         可选数组，最多 20 个版块/搜索页
 *   maxPages     每个入口最多翻页数，默认 1，1..10
 *   maxItems     最多条目，默认 30，1..100
 *   headless     默认 false（Nairaland 需要真实/有头 profile 过 Cloudflare）
 *   timeoutMs    默认 180000，30000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const urls = normalizeUrlList(input);
  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  if (input.accountRef !== undefined && !nonEmptyString(input.accountRef)) {
    throw new ParamError('invalid_params', 'accountRef must be a non-empty string');
  }
  let profileDir = null;
  if (input.profileDir !== undefined && input.profileDir !== null && input.profileDir !== '') {
    if (typeof input.profileDir !== 'string' || !input.profileDir.startsWith('/')) {
      throw new ParamError('invalid_params', 'profileDir must be an absolute path');
    }
    profileDir = input.profileDir;
  }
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
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    headless: input.headless === undefined ? false : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
    accountRef: nonEmptyString(input.accountRef) ? input.accountRef.trim() : DEFAULT_ACCOUNT_REF,
    profileDir,
    proxy,
  };
}

function canonicalUrl(raw) {
  if (!nonEmptyString(raw)) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!isAllowedNairalandHost(url.hostname)) return null;
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid|ref$)/i.test(key)) url.searchParams.delete(key);
  }
  url.hostname = url.hostname.toLowerCase();
  return url.href;
}

function pageInfo(raw) {
  const key = canonicalUrl(raw);
  if (!key) return null;
  const url = new URL(key);
  const segments = url.pathname.split('/').filter(Boolean);
  let page = 1;
  let pathSegments = segments;
  if (segments.length >= 2 && /^\d+$/.test(segments[segments.length - 1])) {
    page = Number(segments[segments.length - 1]);
    pathSegments = segments.slice(0, -1);
  }
  const query = new URLSearchParams(url.search);
  for (const param of ['p', 'page']) {
    if (query.has(param) && /^\d+$/.test(query.get(param) || '')) {
      page = Number(query.get(param));
      query.delete(param);
    }
  }
  const queryText = query.toString();
  const base = `${url.origin}${pathSegments.length ? `/${pathSegments.join('/')}` : ''}${queryText ? `?${queryText}` : ''}`;
  return { key, base, page };
}

/**
 * 从页面收集的候选链接中挑选下一页：
 *   1) rel 含 next 或文案是 next/›/»/→；
 *   2) 与当前页同一个版块/搜索条件、页码恰好 +1；
 * 只接受 nairaland.com 主机与未访问过的 URL。
 */
export function pickNextPageUrl(currentUrl, candidates, visited = []) {
  const current = pageInfo(currentUrl);
  if (!current) return null;
  const seen = new Set(Array.isArray(visited) ? visited.map(canonicalUrl).filter(Boolean) : []);
  seen.add(current.key);

  const normalized = [];
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const entry = typeof raw === 'string' ? { href: raw, text: '', rel: '' } : (raw || {});
    const href = typeof entry.href === 'string' ? entry.href : '';
    if (!href) continue;
    let resolved;
    try {
      resolved = new URL(href, current.key).href;
    } catch {
      continue;
    }
    const info = pageInfo(resolved);
    if (!info) continue;
    const text = String(entry.text ?? '').replace(/\s+/g, ' ').trim();
    const rel = String(entry.rel ?? '').toLowerCase();
    normalized.push({ ...info, text, rel });
  }

  for (const entry of normalized) {
    if (seen.has(entry.key)) continue;
    if (/\bnext\b/.test(entry.rel)) return entry.key;
    if (/^(next|next page|more|›|»|→|>>)$/i.test(entry.text)) return entry.key;
  }
  for (const entry of normalized) {
    if (seen.has(entry.key)) continue;
    if (entry.base === current.base && entry.page === current.page + 1) return entry.key;
  }
  return null;
}

/** 帖子 URL 去重键（统一 nairaland 主机、去尾斜杠/hash）。 */
export function topicKey(raw) {
  const url = canonicalUrl(raw);
  if (!url) return null;
  const parsed = new URL(url);
  return `https://www.nairaland.com${parsed.pathname.replace(/\/+$/, '')}`;
}

/** 追加 topics 到 target（去重 + maxItems 截断），返回新增条数。 */
export function mergeTopics(target, seen, rawTopics, maxItems) {
  if (!Array.isArray(target)) return 0;
  let added = 0;
  for (const raw of Array.isArray(rawTopics) ? rawTopics : []) {
    if (target.length >= maxItems) break;
    if (!raw || typeof raw !== 'object') continue;
    const url = canonicalUrl(raw.url);
    if (!url) continue;
    const key = topicKey(url);
    if (!key || seen.has(key)) continue;
    const title = nonEmptyString(raw.title) ? raw.title.replace(/\s+/g, ' ').trim() : null;
    if (!title) continue;
    seen.add(key);
    target.push({
      url,
      title,
      author: nonEmptyString(raw.author) ? raw.author.replace(/\s+/g, ' ').trim() : null,
      authorUrl: canonicalUrl(raw.authorUrl),
      postedAt: nonEmptyString(raw.postedAt) ? raw.postedAt.replace(/\s+/g, ' ').trim() : null,
      replies: Number.isFinite(Number(raw.replies)) && Number(raw.replies) >= 0 ? Math.trunc(Number(raw.replies)) : null,
      snippet: nonEmptyString(raw.snippet) ? raw.snippet.replace(/\s+/g, ' ').trim().slice(0, 500) : null,
    });
    added += 1;
  }
  return added;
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

const BUY_RE = /\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|look\s+for|in\s+need\s+of|need(?:ed|s)?|seeking|request(?:ing|ed)?|searching\s+for|who\s+has|anyone\s+selling|on\s+the\s+lookout|urgent(?:ly)?\s+need)\b|\b(recherche|ach(?:e|è)te|acheter|cherche|besoin\s+de|demande)\b|\b(procura|comprar|preciso\s+de|busco|necesito|compro)\b/i;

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



const textOrNull = (value) => (nonEmptyString(value) ? value.replace(/\s+/g, ' ').trim() : null);

/** 单条版块帖子 → 统一市场信号 item。 */
export function toForumItem(topic) {
  const raw = topic && typeof topic === 'object' ? topic : {};
  const url = canonicalUrl(raw.url);
  const title = textOrNull(raw.title);
  const snippet = textOrNull(raw.snippet);
  const text = [title, snippet].filter(Boolean).join(' — ').slice(0, 2000) || null;
  const haystack = `${title ?? ''} ${snippet ?? ''}`.trim();
  const vehicle = parseVehicleFields(haystack);
  const price = extractPrice(haystack, { defaultCurrency: 'NGN' });
  const relation = inferRelationType(haystack);
  return {
    site: SIGNAL_SITE_ID,
    sourceType: 'forum_post',
    url,
    postedAt: parsePostedAt(raw.postedAt),
    authorName: textOrNull(raw.author),
    authorUrl: canonicalUrl(raw.authorUrl),
    countryCode: 'NG',
    language: 'en',
    text,
    title,
    brand: vehicle.brand,
    model: vehicle.model,
    year: vehicle.year,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition: detectCondition(haystack),
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url,
    raw: {
      replies: Number.isFinite(Number(raw.replies)) ? Math.trunc(Number(raw.replies)) : null,
      snippet,
      postedAtText: textOrNull(raw.postedAt),
    },
  };
}

/** 输出形状：{ site, boardUrl, urls, items, count, pagesFetched }。 */
export function buildBoardResult(input = {}) {
  const urls = Array.isArray(input.urls)
    ? input.urls.map(canonicalUrl).filter(Boolean)
    : (canonicalUrl(input.boardUrl) ? [canonicalUrl(input.boardUrl)] : []);
  const topics = Array.isArray(input.topics) ? input.topics : [];
  const items = topics.map(toForumItem);
  return {
    site: SITE_ID,
    boardUrl: urls[0] ?? canonicalUrl(input.boardUrl) ?? null,
    urls,
    items,
    count: items.length,
    pagesFetched: Number.isFinite(Number(input.pagesFetched)) ? Math.max(0, Math.trunc(Number(input.pagesFetched))) : 0,
  };
}

/**
 * 页面内执行的版块/搜索列表抽取（序列化进 Chrome，自包含）。
 * 返回 { topics, nextCandidates, listFound, emptyHint, blocked }。
 */
export function extractTopicsFromPage() {
  const topicRe = /^\/(\d{5,})\/([^/?#]+)\/?$/;
  const abs = (href) => {
    try {
      const url = new URL(href, location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return url.href;
    } catch {
      return null;
    }
  };
  const clean = (value) => {
    if (value === null || value === undefined) return '';
    return String(value).replace(/\s+/g, ' ').trim();
  };
  const bodyText = (document.body?.innerText || '').slice(0, 8000);
  const pageTitle = document.title || '';
  const blocked = /just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard/i.test(`${pageTitle} ${bodyText.slice(0, 1000)}`);
  const emptyHint = /no (topic|topics|result|results|post|posts) (found|matched)|nothing (was )?found|0 (results|topics|posts)|no results/i.test(bodyText);

  const reservedPaths = new Set(['', 'search', 'new', 'login', 'register', 'recent', 'trending', 'politics', 'autos', 'romance', 'jobs', 'nairaland']);
  const anchors = [...document.querySelectorAll('a[href]')].filter((anchor) => {
    const href = anchor.getAttribute('href') || '';
    let pathname = href;
    try {
      pathname = new URL(href, location.href).pathname;
    } catch {
      return false;
    }
    return topicRe.test(pathname);
  });

  const seen = new Set();
  const topics = [];
  for (const anchor of anchors) {
    const url = abs(anchor.getAttribute('href'));
    if (!url) continue;
    let pathname;
    try {
      pathname = new URL(url).pathname;
    } catch {
      continue;
    }
    const match = topicRe.exec(pathname);
    if (!match) continue;
    const topicUrl = `https://www.nairaland.com/${match[1]}/${match[2]}`;
    if (seen.has(topicUrl)) continue;
    const title = clean(anchor.textContent) || clean(anchor.getAttribute('title'));
    if (!title || title.length < 2) continue;
    seen.add(topicUrl);

    let row = anchor.closest('tr, li, article, [class*="topic" i], [class*="row" i], [class*="post" i]');
    if (!row) {
      row = anchor.parentElement;
      for (let depth = 0; depth < 3 && row?.parentElement && row.parentElement !== document.body; depth += 1) {
        row = row.parentElement;
      }
    }
    if (row) {
      const nestedTopics = [...row.querySelectorAll('a[href]')].filter((a) => topicRe.test((() => {
        try { return new URL(a.getAttribute('href') || '', location.href).pathname; } catch { return ''; }
      })()));
      if (nestedTopics.length > 1) {
        row = anchor.closest('td, .topic, [class*="topic" i]') || anchor.parentElement;
      }
    }
    const rowText = clean(row?.innerText ?? row?.textContent ?? '');

    // 作者：优先 /username 形状的主页链接，其次 "by X" 文本。
    let author = null;
    let authorUrl = null;
    if (row) {
      for (const link of row.querySelectorAll('a[href]')) {
        if (link === anchor) continue;
        const href = link.getAttribute('href') || '';
        let pathname;
        try {
          pathname = new URL(href, location.href).pathname;
        } catch {
          continue;
        }
        const seg = pathname.replace(/^\/+|\/+$/g, '');
        if (!/^[A-Za-z0-9._-]{2,40}$/.test(seg)) continue;
        if (reservedPaths.has(seg.toLowerCase())) continue;
        const name = clean(link.textContent);
        if (!name) continue;
        author = name;
        authorUrl = abs(href);
        break;
      }
    }
    if (!author) {
      const byMatch = rowText.match(/\bby\s+([A-Za-z0-9._-]{2,40})/i);
      if (byMatch) author = byMatch[1];
    }

    // 时间：time/datetime 元素，或文本里的日期/相对时间。
    let postedAt = null;
    if (row) {
      const timeEl = row.querySelector('time[datetime], time, [datetime], [class*="date" i], [class*="time" i], span.s');
      if (timeEl) {
        const dt = timeEl.getAttribute('datetime');
        const text = clean(timeEl.textContent);
        const dateMatch = text.match(/(?:\d{1,2}:\d{2}\s*(?:am|pm)?\s*)?(?:on\s+)?(?:today|yesterday|[A-Z][a-z]{2,8}\.?\s+\d{1,2}(?:,?\s*\d{4})?)/i);
        postedAt = (dt && clean(dt)) || (dateMatch ? clean(dateMatch[0]) : null);
      }
    }
    if (!postedAt) {
      const dateMatch = rowText.match(/(?:\d{1,2}:\d{2}\s*(?:am|pm)?\s*)?(?:on\s+)?(?:today|yesterday|[A-Z][a-z]{2,8}\.?\s+\d{1,2}(?:,?\s*\d{4})?)/i);
      if (dateMatch) postedAt = clean(dateMatch[0]);
    }
    if (postedAt) postedAt = postedAt.replace(/^on\s+/i, '').trim() || null;

    // 回复数：显式文案或计数元素。
    let replies = null;
    const replyText = rowText.match(/\b(\d+)\s*(?:repl(?:y|ies)|comments?|posts?)\b/i);
    if (replyText) {
      replies = Number(replyText[1]);
    } else if (row) {
      const el = row.querySelector('[class*="reply" i], [class*="comment-count" i], [class*="count" i]');
      if (el) {
        const num = clean(el.textContent).match(/\d+/);
        if (num) replies = Number(num[0]);
      }
    }

    // 摘要：常见摘要容器，否则取行文本去掉标题/作者后的剩余部分。
    let snippet = null;
    if (row) {
      const snEl = row.querySelector('.snippet, [class*="snippet" i], [class*="excerpt" i], [class*="preview" i], [class*="summary" i], .body');
      if (snEl) snippet = clean(snEl.textContent) || null;
      if (!snippet) {
        let rest = rowText.replace(title, ' ').replace(/\s+/g, ' ').trim();
        if (author) rest = rest.replace(new RegExp(`\\bby\\s+${author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'), ' ');
        if (postedAt) rest = rest.replace(postedAt, ' ');
        rest = rest.replace(/\b\d+\s*(?:repl(?:y|ies)|comments?|posts?)\b/gi, ' ').replace(/\s+/g, ' ').trim();
        if (rest && rest.length >= 12) snippet = rest.slice(0, 300);
      }
    }

    topics.push({ url: topicUrl, title, author, authorUrl, postedAt, replies, snippet });
  }

  // 分页候选：同站链接，带 rel/next 文案/页码/分页查询参数。
  const nextCandidates = [];
  const seenHrefs = new Set();
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href');
    if (!href || seenHrefs.has(href)) continue;
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      continue;
    }
    if (url.hostname.toLowerCase() !== location.hostname.toLowerCase()) continue;
    const text = clean(anchor.textContent) || clean(anchor.getAttribute('aria-label')) || clean(anchor.getAttribute('title'));
    const rel = anchor.getAttribute('rel') || '';
    const isPager = /next|prev|›|»|«|→|\b\d{1,3}\b/i.test(text) || /next|prev/i.test(rel)
      || /[?&](?:p|page)=\d+/i.test(url.href)
      || /\/\d+\/?$/.test(url.pathname)
      || /\/search\b/i.test(url.pathname);
    if (!isPager) continue;
    if (text.length > 16 && !/next/i.test(`${text} ${rel}`)) continue;
    seenHrefs.add(href);
    nextCandidates.push({ href: url.href, text: text.slice(0, 24), rel });
    if (nextCandidates.length >= 60) break;
  }

  const listFound = topics.length > 0
    || emptyHint
    || Boolean(document.querySelector('table, .board, [class*="board" i], form[action*="search"], .search-results'));

  return { topics, nextCandidates, listFound, emptyHint, blocked, finalUrl: location.href };
}
