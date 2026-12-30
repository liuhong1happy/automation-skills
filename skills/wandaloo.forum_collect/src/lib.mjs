// wandaloo.forum_collect 纯函数：
//   - 站点配置（wandaloo.com/forum，MA/fr）
//   - URL 校验 / 翻页 URL 构造 / 参数归一化
//   - Wandaloo 论坛 SSR 评论解析（wl-cm-item）
//   - 法语日期解析、HTML 实体解码、车型/品牌启发式、求购意向判定
//   - 统一市场信号 items[] 组装
//
// 不 import 浏览器或 sidecar 内部模块，node --test 可直接跑。

export const SKILL_ID = 'wandaloo.forum_collect';
export const SITE_ROOT = 'wandaloo';
export const SITE_ORIGIN = 'https://www.wandaloo.com';
export const DEFAULT_FORUM_URL = 'https://www.wandaloo.com/forum/';
export const ALLOWED_HOSTS = Object.freeze(['www.wandaloo.com', 'wandaloo.com']);
export const COUNTRY_CODE = 'MA';
export const LANGUAGE = 'fr';

export const MAX_URLS = 20;
export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 200;
export const MAX_ITEMS_DEFAULT = 20;
export const MAX_PAGES_MIN = 1;
export const MAX_PAGES_MAX = 100;
export const MAX_PAGES_DEFAULT = 5;
export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 120000;
export const MAX_TEXT_LENGTH = 4000;

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Math.trunc(Number(value));
  return fallback;
}

function textOrNull(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).replace(/\s+/g, ' ').trim();
  return s === '' ? null : s;
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', laquo: '«', raquo: '»',
  eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', acirc: 'â', ccedil: 'ç',
  ocirc: 'ô', ucirc: 'û', ugrave: 'ù', icirc: 'î', iuml: 'ï', uuml: 'ü',
  Eacute: 'É', Agrave: 'À', Ccedil: 'Ç', Ocirc: 'Ô', Ucirc: 'Û', Icirc: 'Î',
  deg: '°', euro: '€', pound: '£', copy: '©', reg: '®', trade: '™',
  times: '×', middot: '·', bull: '•', ndash: '–', mdash: '—',
};

export function decodeHtmlEntities(input) {
  if (typeof input !== 'string') return '';
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return match; }
      }
      return match;
    }
    const value = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return value ?? match;
  });
}

export function stripTags(html) {
  if (typeof html !== 'string') return '';
  const withBreaks = html.replace(/<br\s*\/?>/gi, ' ').replace(/<\/(?:p|div|li|span)>/gi, ' ');
  const noTags = withBreaks.replace(/<[^>]*>/g, ' ');
  return decodeHtmlEntities(noTags).replace(/\s+/g, ' ').trim();
}

export function isAllowedForumHost(hostname) {
  return ALLOWED_HOSTS.includes(String(hostname || '').toLowerCase().replace(/\.$/, ''));
}

/** 校验 Wandaloo 论坛 URL：只允许 /forum/ 或 /forum/<数字>.html。 */
export function normalizeForumUrl(raw) {
  if (!nonEmptyString(raw)) throw new ParamError('url_not_allowed', 'url must be a non-empty string');
  let url;
  try { url = new URL(raw.trim()); } catch { throw new ParamError('url_not_allowed', `not a valid absolute URL: ${raw}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ParamError('url_not_allowed', `unsupported protocol: ${url.protocol}`);
  if (url.username || url.password) throw new ParamError('url_not_allowed', 'url must not contain credentials');
  if (url.port !== '') throw new ParamError('url_not_allowed', `non-default port not allowed: ${url.port}`);
  if (!isAllowedForumHost(url.hostname)) throw new ParamError('url_not_allowed', `host not allowed: ${url.hostname}`);
  const path = url.pathname.replace(/\/{2,}/g, '/');
  if (!/^\/forum(?:\/(?:\d+\.html)?)?$/i.test(path)) {
    throw new ParamError('url_not_allowed', `path must be /forum/ or /forum/<page>.html: ${url.pathname}`);
  }
  url.protocol = 'https:';
  url.hostname = 'www.wandaloo.com';
  url.hash = '';
  if (path === '/forum' || path === '/forum/') url.pathname = '/forum/';
  return url.href;
}

export function forumPageNumber(urlStr) {
  const normalized = normalizeForumUrl(urlStr);
  const m = /\/forum\/(\d+)\.html$/i.exec(new URL(normalized).pathname);
  return m ? Number.parseInt(m[1], 10) : 1;
}

/** 构造第 N 页 URL；第 1 页用 /forum/，其余 /forum/N.html。 */
export function forumPageUrl(pageNumber) {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) throw new ParamError('invalid_params', `invalid page number: ${pageNumber}`);
  return pageNumber === 1 ? DEFAULT_FORUM_URL : `${SITE_ORIGIN}/forum/${pageNumber}.html`;
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.headless !== undefined && typeof input.headless !== 'boolean') throw new ParamError('invalid_params', 'headless must be a boolean');
  if (input.wantedOnly !== undefined && typeof input.wantedOnly !== 'boolean') throw new ParamError('invalid_params', 'wantedOnly must be a boolean');
  const urls = [];
  const addUrl = (u) => {
    const normalized = normalizeForumUrl(u);
    if (!urls.includes(normalized)) urls.push(normalized);
  };
  if (input.url !== undefined && input.url !== null) addUrl(input.url);
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) throw new ParamError('invalid_params', 'urls must be an array of URLs');
    if (input.urls.length > MAX_URLS) throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    for (const u of input.urls) addUrl(u);
  }
  if (urls.length === 0) urls.push(DEFAULT_FORUM_URL);
  return {
    urls,
    maxItems: clamp(parseIntOr(input.maxItems, MAX_ITEMS_DEFAULT), MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    maxPages: clamp(parseIntOr(input.maxPages, MAX_PAGES_DEFAULT), MAX_PAGES_MIN, MAX_PAGES_MAX),
    wantedOnly: input.wantedOnly === undefined ? true : input.wantedOnly,
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
  };
}

const MONTHS = {
  janvier: 1, fevrier: 2, 'février': 2, mars: 3, avril: 4, mai: 5, juin: 6,
  juillet: 7, aout: 8, 'août': 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12, 'décembre': 12,
};

/** 解析 Wandaloo 法语日期，如 "30 décembre 2026" → ISO；失败返回 null。 */
export function parseFrenchDate(text) {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!clean) return null;
  if (/aujourd['’]hui/.test(clean)) {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  }
  const m = /(\d{1,2})\s+([a-zàâçéèêëîïôûùüÿœ]+)\s+(\d{4})/i.exec(clean);
  if (!m) return null;
  const month = MONTHS[m[2]];
  const day = Number.parseInt(m[1], 10);
  const year = Number.parseInt(m[3], 10);
  if (!month || day < 1 || day > 31 || year < 2000 || year > 2100) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

const BRAND_TABLE = [
  ['Toyota', ['toyota']], ['Renault', ['renault']], ['Peugeot', ['peugeot']],
  ['Dacia', ['dacia']], ['Volkswagen', ['volkswagen', 'vw']], ['Hyundai', ['hyundai']],
  ['Kia', ['kia']], ['Ford', ['ford']], ['Fiat', ['fiat']], ['Citroen', ['citroen', 'citroën']],
  ['Mercedes-Benz', ['mercedes-benz', 'mercedes', 'benz']], ['BMW', ['bmw']], ['Audi', ['audi']],
  ['BYD', ['byd']], ['MG', ['mg']], ['Chery', ['chery']], ['Geely', ['geely']],
  ['Changan', ['changan']], ['Haval', ['haval']], ['Great Wall', ['great wall', 'gwm']],
  ['Jetour', ['jetour']], ['Omoda', ['omoda']], ['Jaecoo', ['jaecoo']], ['Exeed', ['exeed']],
  ['XPeng', ['xpeng']], ['Leapmotor', ['leapmotor']], ['Deepal', ['deepal']], ['Zeekr', ['zeekr']],
  ['Honda', ['honda']], ['Nissan', ['nissan']], ['Mazda', ['mazda']], ['Suzuki', ['suzuki']],
  ['Mitsubishi', ['mitsubishi']], ['Seat', ['seat']], ['Skoda', ['skoda', 'škoda']],
  ['Cupra', ['cupra']], ['Opel', ['opel']], ['Jeep', ['jeep']], ['Land Rover', ['land rover', 'landrover']],
  ['Volvo', ['volvo']], ['Porsche', ['porsche']], ['Tesla', ['tesla']], ['DFSK', ['dfsk']],
  ['BAIC', ['baic']], ['Soueast', ['soueast']], ['Lepas', ['lepas']], ['Denza', ['denza']],
  ['Seres', ['seres']], ['Lynk & Co', ['lynk & co', 'lynk']], ['Hyptec', ['hyptec']], ['GAC', ['gac']],
];

/** 从车辆上下文/文本提取品牌车型（仅用于辅助字段）。 */
export function parseVehicleFields(text) {
  const out = { brand: null, model: null, year: null };
  if (typeof text !== 'string' || text.trim() === '') return out;
  const clean = text.replace(/\s+/g, ' ').trim();
  const lower = clean.toLowerCase();
  let best = null;
  for (const [brand, aliases] of BRAND_TABLE) {
    for (const alias of aliases) {
      const idx = lower.indexOf(alias);
      if (idx < 0) continue;
      if (idx === 0 || /[^a-z0-9]/.test(lower[idx - 1])) {
        if (!best || idx < best.index || (idx === best.index && alias.length > best.alias.length)) {
          best = { brand, index: idx, alias };
        }
      }
    }
  }
  if (best) {
    out.brand = best.brand;
    const rest = clean.slice(best.index + best.alias.length).replace(/^[\s\-–—:.,]+/, '');
    const token = rest.split(/[\s,;|]+/)[0]?.replace(/^[-–—:]+|[-–—:.]+$/g, '');
    if (token && /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(token) && !/^(occasion|neuve?|voiture|auto|actu|prix)$/i.test(token)) {
      out.model = token;
    }
  }
  const ym = /\b(19[8-9]\d|20[0-2]\d)\b/.exec(clean);
  if (ym) out.year = Number.parseInt(ym[1], 10);
  return out;
}

const PROCUREMENT_RE = /\b(grossiste|en\s+gros|importation|commande\s+en\s+gros|flotte|parc\s+auto|plusieurs\s+(?:unités?|voitures?|véhicules?)|bulk|wholesale|fleet|import\s+order|quantité\s+importante)\b/i;

const BUY_PATTERNS = [
  /\bje\s+(?:cherche|recherche)\b/i,
  /\bje\s+(?:veux|souhaite|voudrais|aimerais|compte|envisage|pense|hésite|hesite)\s+(?:acheter|acquérir|prendre|une?\s+voiture)\b/i,
  /\b(?:je\s+)?(?:souhaite|souhaiterais|voudrais|veux|aimerais)\s+(?:avoir\s+)?vos\s+(?:avis|conseils?).*\bachat\b/i,
  /\b(?:cherche|recherche)\s+(?:une?|un|des)\s+(?:voiture|véhicule|occasion|neuve?|mod[eè]le|renault|peugeot|dacia|toyota|hyundai|vw|volkswagen|byd|kia|ford)\b/i,
  /\b(?:où|ou)\s+(?:acheter|trouver|peut[- ]on\s+acheter)\b/i,
  /\b(?:besoin|demande)\s+(?:d['’]une?\s+)?(?:voiture|véhicule|prix|devis|offre)\b/i,
  /\b(?:looking\s+for|wanted|want\s+to\s+buy|need\s+to\s+buy|seeking|wtb|anyone\s+selling|where\s+can\s+i\s+buy)\b/i,
  /\bqui\s+a\s+.{0,50}\b(?:à\s+vendre|a\s+vendre|dispo(?:nible)?)\b/i,
  /\b(?:prix|tarif|devis|offre)\b.{0,30}\b(?:pour|d['’]une?)\b.{0,20}\b(?:voiture|véhicule)\b/i,
];

export function classifyWanted(text) {
  const body = String(text || '');
  if (PROCUREMENT_RE.test(body)) return { relationType: 'procurement', confidence: 0.75, wanted: true };
  for (const re of BUY_PATTERNS) {
    if (re.test(body)) return { relationType: 'buy', confidence: 0.75, wanted: true };
  }
  return { relationType: 'sell', confidence: 0.5, wanted: false };
}

export function parseForumItem(itemHtml, { pageUrl, pageNumber }) {
  const html = typeof itemHtml === 'string' ? itemHtml : '';
  const idMatch = /data-idcomment=["']([^"']+)["']/i.exec(html) || /data-id=["'](\d+)["']/i.exec(html);
  const commentId = idMatch ? idMatch[1] : null;
  const ctxMatch = /<div[^>]*class=["'][^"']*\bwl-cm-context\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(html);
  const vehicleContext = ctxMatch ? stripTags(ctxMatch[1]) || null : null;
  const nameMatch = /<span[^>]*class=["'][^"']*\bwl-cm-name\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(html);
  const authorName = nameMatch ? stripTags(nameMatch[1]) || null : null;
  const timeMatch = /<span[^>]*class=["'][^"']*\bwl-cm-time\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(html);
  const dateText = timeMatch ? stripTags(timeMatch[1]) || null : null;
  const textMatch = /<div[^>]*class=["'][^"']*\bwl-cm-text\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(html);
  const text = textMatch ? stripTags(textMatch[1]).slice(0, MAX_TEXT_LENGTH) : '';
  const moodMatch = /<span[^>]*class=["'][^"']*\bwl-cm-emo\b[^"']*["'][^>]*title=["']([^"']+)["']/i.exec(html);
  const mood = moodMatch ? decodeHtmlEntities(moodMatch[1]) : null;
  const likeMatch = /id=["']nbre-like-\d+["'][^>]*>\s*(\d+)/i.exec(html);
  const unlikeMatch = /id=["']nbre-unlike-\d+["'][^>]*>\s*(\d+)/i.exec(html);
  const likes = likeMatch ? Number.parseInt(likeMatch[1], 10) : 0;
  const dislikes = unlikeMatch ? Number.parseInt(unlikeMatch[1], 10) : 0;
  const postedAt = parseFrenchDate(dateText);
  const relation = classifyWanted(text);
  const vehicle = parseVehicleFields([vehicleContext, text].filter(Boolean).join(' '));
  const item = {
    site: SITE_ROOT,
    sourceType: 'forum_post',
    url: pageUrl,
    postedAt,
    authorName,
    authorUrl: null,
    countryCode: COUNTRY_CODE,
    language: LANGUAGE,
    text: text || null,
    title: vehicleContext ? `${vehicleContext}${authorName ? ` · ${authorName}` : ''}` : (authorName ? `${authorName} · Wandaloo 论坛` : 'Wandaloo 论坛'),
    brand: vehicle.brand,
    model: vehicle.model,
    year: vehicle.year,
    price: null,
    currency: null,
    condition: null,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: pageUrl,
    raw: {
      commentId,
      vehicleContext,
      pageNumber,
      pageUrl,
      dateText,
      mood,
      likes,
      dislikes,
      wanted: relation.wanted,
    },
  };
  return { item, wanted: relation.wanted, commentId, text };
}

export function parseForumPage(html, { pageUrl, pageNumber }) {
  const source = typeof html === 'string' ? html : '';
  const blocked = /just a moment|attention required|verify you are human|cloudflare|access denied|captcha|challenge-platform/i.test(source.slice(0, 6000));
  const hasCommentList = /class=["'][^"']*\bcomment-list\b/i.test(source);
  const comments = [];
  const re = /<li[^>]*class=["'][^"']*\bwl-cm-item\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = re.exec(source))) {
    const parsed = parseForumItem(m[1], { pageUrl, pageNumber });
    if (parsed.item.text || parsed.item.authorName) comments.push(parsed);
  }
  return { blocked, hasCommentList, comments };
}

export function buildWandalooForumResult({ items = [], pagesFetched = 0, scannedComments = 0 } = {}) {
  return {
    site: SITE_ROOT,
    items,
    count: items.length,
    pagesFetched: Number.isFinite(Number(pagesFetched)) ? Math.trunc(Number(pagesFetched)) : 0,
    scannedComments: Number.isFinite(Number(scannedComments)) ? Math.trunc(Number(scannedComments)) : 0,
  };
}
