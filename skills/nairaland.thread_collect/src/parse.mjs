// nairaland.thread_collect 的纯逻辑：URL 校验、参数归一、抽取结果整形。
//
// 这里刻意不 import sidecar 内部模块（安装目录不在 sidecar 包里），也不接触
// ctx.sdk；入口 skill.mjs 负责把 ParamError 转成 ctx.sdk.SkillError。
// 所有函数都是纯函数，可直接在 node --test 里覆盖。

export const SITE = 'nairaland.com';
export const ACCOUNT_DEFAULT = 'nairaland-main';

/** 只允许 Nairaland 自己的主机；子域/相似域名一律拒绝。 */
export const ALLOWED_HOSTS = new Set(['www.nairaland.com', 'nairaland.com']);

export const MAX_REPLIES_MIN = 1;
export const MAX_REPLIES_MAX = 500;
export const MAX_REPLIES_DEFAULT = 100;

export const TIMEOUT_MIN = 30000;
export const TIMEOUT_MAX = 600000;
export const TIMEOUT_DEFAULT = 180000;

/** 带业务错误码的纯函数错误；入口会转成 ctx.sdk.SkillError。 */
export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ParamError(code, message);
}

export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

function cleanInline(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 解析帖子页地址，只接受形如 `https://www.nairaland.com/<数字>/<slug>` 的 URL。
 *
 * 版块列表页（`/autos`、`/autos/2`）第一段不是数字，会被拒绝；主机必须精确
 * 命中白名单，`nairaland.com.evil.com` 之类不会被 `startsWith` 放行。
 * 可选的第 3 段数字分页会被识别为 startPage，但输出统一归一到第一页。
 *
 * @returns {{id: string, slug: string, host: string, origin: string, baseUrl: string,
 *            url: string, startPage: number}}
 */
export function parseThreadUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail('url_not_allowed', 'url is required');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail('url_not_allowed', `not a valid absolute URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail('url_not_allowed', `unsupported protocol: ${url.protocol}`);
  }
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    fail('url_not_allowed', `host not allowed: ${url.hostname}`);
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2 || segments.length > 3 || !/^\d+$/.test(segments[0])) {
    fail(
      'url_not_allowed',
      'thread url must look like https://www.nairaland.com/<id>/<slug>',
    );
  }
  if (segments.length === 3 && !/^\d+$/.test(segments[2])) {
    fail(
      'url_not_allowed',
      'thread url page segment must be numeric: /<id>/<slug>/<page>',
    );
  }

  const id = segments[0];
  const slug = segments[1];
  if (!/^[^/?#]+$/.test(slug)) {
    fail('url_not_allowed', `thread slug not allowed: ${slug}`);
  }
  const basePath = `/${id}/${slug}`;
  const baseUrl = `${url.origin}${basePath}`;
  return {
    id,
    slug,
    host,
    origin: url.origin,
    baseUrl,
    url: baseUrl,
    startPage: segments.length === 3 ? Number(segments[2]) : 1,
  };
}

/** 第 1 页是 baseUrl，其余为 `/<id>/<slug>/<n>`。 */
export function buildPageUrl(baseUrl, pageNumber) {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    fail('invalid_param', 'pageNumber must be a positive integer');
  }
  return pageNumber === 1 ? baseUrl : `${baseUrl}/${pageNumber}`;
}

function normalizeOptionalDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') fail('invalid_param', `${name} must be a string`);
  return value;
}

/**
 * 参数归一。maxReplies 用 clamp 而不是报错（与内置版块采集的 limit 行为一致），
 * 布尔参数类型不对则明确报 invalid_param，避免静默按默认值跑。
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const thread = parseThreadUrl(input.url);

  const maxReplies = clamp(
    parseIntOr(input.maxReplies, MAX_REPLIES_DEFAULT),
    MAX_REPLIES_MIN,
    MAX_REPLIES_MAX,
  );

  const includeText = input.includeText === undefined ? true : input.includeText;
  if (typeof includeText !== 'boolean') {
    fail('invalid_param', 'includeText must be a boolean');
  }

  const headless = input.headless === undefined ? true : input.headless;
  if (typeof headless !== 'boolean') {
    fail('invalid_param', 'headless must be a boolean');
  }

  if (input.accountRef !== undefined) {
    if (typeof input.accountRef !== 'string' || input.accountRef.trim() === '') {
      fail('invalid_param', 'accountRef must be a non-empty string');
    }
  }
  const accountRef = typeof input.accountRef === 'string' && input.accountRef.trim() !== ''
    ? input.accountRef.trim()
    : ACCOUNT_DEFAULT;

  return {
    ...thread,
    maxReplies,
    includeText,
    headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT), TIMEOUT_MIN, TIMEOUT_MAX),
    accountRef,
    profileDir: normalizeOptionalDir(input.profileDir, 'profileDir'),
    artifactDir: normalizeOptionalDir(input.artifactDir, 'artifactDir'),
  };
}

/**
 * 第一页的第一条是原帖（进 thread.body），其余才是回复。
 * 单独抽出来便于单测：原帖不能混进 replies。
 */
export function splitThreadPosts(rawPosts) {
  if (!Array.isArray(rawPosts)) {
    fail('invalid_param', 'posts must be an array');
  }
  return { first: rawPosts[0] ?? null, replies: rawPosts.slice(1) };
}

/** 把页面里抽出的单条回复整形；includeText=false 时不带 text 字段。 */
export function parseReplies(rawPosts, includeText = true) {
  if (!Array.isArray(rawPosts)) {
    fail('invalid_param', 'replies must be an array');
  }
  if (typeof includeText !== 'boolean') {
    fail('invalid_param', 'includeText must be a boolean');
  }

  const seenIds = new Set();
  const seenText = new Set();
  const replies = [];
  for (const item of rawPosts) {
    if (!item || typeof item !== 'object') continue;

    const author = cleanInline(item.author) || null;
    const postedAt = cleanInline(item.postedAt) || null;
    const text = cleanText(item.text);
    // 正文和作者都抽不到，说明不是帖子节点，直接跳过。
    if (text === '' && author === null) continue;

    const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : null;
    const textKey = `txt:${author ?? ''}|${postedAt ?? ''}|${text}`;
    // 同一个帖子在不同页可能一次带 id、一次不带，两者任一命中都视为重复。
    if ((id !== null && seenIds.has(id)) || seenText.has(textKey)) continue;
    if (id !== null) seenIds.add(id);
    seenText.add(textKey);

    const reply = { author, postedAt };
    if (includeText) reply.text = text;
    replies.push(reply);
  }
  return replies;
}

/** 主题元信息整形；includeText=true 时带 body（抽不到给 null）。 */
export function parseThreadMeta(raw, includeText = true) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const meta = {
    title: cleanInline(input.title) || null,
    author: cleanInline(input.author) || null,
    postedAt: cleanInline(input.postedAt) || null,
    board: cleanInline(input.board) || null,
  };
  if (includeText) {
    meta.body = cleanText(input.body) || null;
  }
  return meta;
}

/**
 * 组装入口返回值：
 * `{ site, thread:{url,title,author,postedAt,board,body?}, replies:[...], count }`
 * 回复按 maxReplies 截断，count 是截断后的实际条数（0 条是有效结果）。
 */
export function buildResult({ url, meta, replies, includeText = true, maxReplies = MAX_REPLIES_MAX }) {
  if (typeof url !== 'string' || url.trim() === '') {
    fail('invalid_param', 'result url is required');
  }
  const limit = clamp(parseIntOr(maxReplies, MAX_REPLIES_MAX), 0, MAX_REPLIES_MAX);
  const normalized = parseReplies(Array.isArray(replies) ? replies : [], includeText);
  const list = normalized.slice(0, limit);
  return {
    site: SITE,
    thread: { url, ...parseThreadMeta(meta, includeText) },
    replies: list,
    count: list.length,
  };
}
