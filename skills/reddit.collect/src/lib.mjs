// reddit.collect 的纯函数层（只读采集，不发帖/评论/投票/私信）：
//   - 参数归一：子版块名、关键词、排序、时间窗、数量边界、URL 白名单
//   - URL 构造：new.json / search.json / comments/<id>.json
//   - raw_json 映射：帖子、评论树扁平化、关键词匹配、xDays 过滤
//   - 输出整形
//
// 本文件不 import 浏览器或 sidecar 内部模块，`node --test` 可直接覆盖。
// 参数错误用 ParamError('invalid_params' | 'url_not_allowed') 表达，
// 由 src/skill.mjs 转换成 ctx.sdk.SkillError。

export const SITE = 'reddit';
export const SITE_ORIGIN = 'https://www.reddit.com';
export const OLD_ORIGIN = 'https://old.reddit.com';
export const ALLOWED_HOSTS = Object.freeze(['reddit.com', 'www.reddit.com', 'old.reddit.com']);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

export const DEFAULT_ACCOUNT_REF = 'reddit-main';

export const SORTS = Object.freeze(['new', 'relevance']);
export const X_DAYS_DEFAULT = 7;
export const X_DAYS_MIN = 1;
export const X_DAYS_MAX = 90;
export const MAX_POSTS_DEFAULT = 100;
export const MAX_POSTS_MIN = 1;
export const MAX_POSTS_MAX = 300;
export const MAX_COMMENTS_DEFAULT = 20;
export const MAX_COMMENTS_MIN = 1;
export const MAX_COMMENTS_MAX = 100;
export const TIMEOUT_DEFAULT_MS = 180000;
export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;

export const SKIPPED_LIMIT = 200;
export const LISTING_PAGE_LIMIT = 100;
export const MAX_LISTING_PAGES = 10;
export const MAX_BODY_CHARS = 20000;

const DAY_SECONDS = 24 * 60 * 60;
/** 允许少量时钟偏差 / 时区误差的未来时间（秒）。 */
const FUTURE_TOLERANCE_SECONDS = 3600;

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

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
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

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw invalid(`${name} must be a boolean`);
  return value;
}

function asStringArray(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid(`${name} must be an array of strings`);
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') throw invalid(`${name} must be an array of strings`);
    const trimmed = item.trim();
    if (trimmed !== '') out.push(trimmed);
  }
  return out;
}

function validateProfileDir(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw invalid('profileDir must be an absolute path');
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* 子版块 / 关键词                                                      */
/* ------------------------------------------------------------------ */

/**
 * 归一子版块名：去掉前缀 r/、/r/ 与首尾斜杠；只接受字母数字下划线。
 * 返回原大小写（Reddit 版块名大小写不敏感）。
 */
export function normalizeSubredditName(raw) {
  if (typeof raw !== 'string') return null;
  let name = raw.trim();
  if (name === '') return null;
  name = name.replace(/^https?:\/\/(?:www\.|old\.)?reddit\.com\//i, '');
  name = name.replace(/^\/?r\//i, '');
  name = name.replace(/^\/+|\/+$/g, '');
  // 只取第一段（允许传 /r/Nigeria/new 这样的路径）。
  name = name.split('/')[0];
  if (!/^[A-Za-z0-9_]{2,50}$/.test(name)) return null;
  return name;
}

/** 解析子版块列表：归一、去重（大小写不敏感），非法项抛 invalid_params。 */
export function parseSubredditList(raw) {
  const items = asStringArray(raw, 'subreddits');
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const name = normalizeSubredditName(item);
    if (!name) throw invalid(`invalid subreddit name: ${item}`);
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** 关键词列表：去空白、去重（大小写不敏感，保留首次写法）。 */
export function parseKeywordList(raw) {
  const items = asStringArray(raw, 'keywords');
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * 关键词匹配：大小写不敏感包含匹配，作用于 title + selftext（body）。
 * 返回命中的关键词原始写法（按输入顺序）；keywords 为空时返回 []。
 */
export function matchKeywords(text, keywords) {
  const list = Array.isArray(keywords) ? keywords : [];
  if (list.length === 0) return [];
  const haystack = String(text ?? '').toLowerCase();
  if (haystack === '') return [];
  const matched = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const needle = raw.trim().toLowerCase();
    if (needle === '' || seen.has(needle)) continue;
    if (haystack.includes(needle)) {
      seen.add(needle);
      matched.push(raw);
    }
  }
  return matched;
}

/* ------------------------------------------------------------------ */
/* URL 解析与构造                                                       */
/* ------------------------------------------------------------------ */

export function isAllowedRedditHost(hostname) {
  return typeof hostname === 'string' && ALLOWED_HOST_SET.has(hostname.toLowerCase());
}

/**
 * 解析用户传入的 Reddit URL：
 *   - 帖子：/r/<sub>/comments/<id>/... 或 /comments/<id>/...
 *   - 子版块：/r/<sub>/...（含 /new、/top、/search 等）
 * 返回 {kind:'post'|'subreddit', url, subreddit, postId?}；非法抛 url_not_allowed。
 */
export function parseRedditUrl(raw) {
  if (!nonEmptyString(raw)) throw new ParamError('url_not_allowed', 'url must be a non-empty string');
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
  if (!isAllowedRedditHost(url.hostname)) {
    throw new ParamError(
      'url_not_allowed',
      `host not allowed: ${url.hostname}（允许：${ALLOWED_HOSTS.join(', ')}）`,
    );
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    throw new ParamError('url_not_allowed', 'reddit url must point to a subreddit or post');
  }

  let subreddit = null;
  let rest = segments;
  if (segments[0].toLowerCase() === 'r') {
    if (segments.length < 2) throw new ParamError('url_not_allowed', 'missing subreddit in url');
    subreddit = normalizeSubredditName(segments[1]);
    if (!subreddit) throw new ParamError('url_not_allowed', `invalid subreddit in url: ${segments[1]}`);
    rest = segments.slice(2);
  }

  // 帖子：/r/<sub>/comments/<id> 或 /comments/<id>
  const commentsIndex = rest.findIndex((part) => part.toLowerCase() === 'comments');
  const postSegmentIndex = subreddit === null && segments[0].toLowerCase() === 'comments' ? 0 : commentsIndex;
  if (postSegmentIndex !== -1) {
    const idIndex = postSegmentIndex + 1;
    const postId = rest[idIndex] ?? (subreddit === null ? segments[idIndex] : null);
    if (!postId || !/^[A-Za-z0-9]{3,16}$/.test(postId)) {
      throw new ParamError('url_not_allowed', `invalid post id in url: ${raw}`);
    }
    return {
      kind: 'post',
      url: url.href,
      subreddit,
      postId,
      fullname: `t3_${postId}`,
    };
  }

  if (!subreddit) {
    throw new ParamError('url_not_allowed', 'reddit url must point to a subreddit or post');
  }
  return { kind: 'subreddit', url: url.href, subreddit };
}

export function parseRedditUrlList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid('urls must be an array of reddit URLs');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') throw invalid('urls must be an array of reddit URLs');
    const parsed = parseRedditUrl(item);
    const key = `${parsed.kind}|${parsed.subreddit ?? ''}|${parsed.postId ?? ''}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

/** xDays 对应 Reddit 搜索的 t 参数（hour/day/week/month/year/all）。 */
export function redditTimeRangeForDays(xDays) {
  const days = Number(xDays);
  if (!Number.isFinite(days) || days <= 1) return 'day';
  if (days <= 7) return 'week';
  if (days <= 31) return 'month';
  if (days <= 90) return 'year';
  return 'all';
}

function withQuery(base, params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `${base}?${query}` : base;
}

/** /r/<sub>/new.json?limit=100&raw_json=1[&after=...] */
export function buildNewListingUrl(subreddit, { limit = LISTING_PAGE_LIMIT, after = null } = {}) {
  const sub = normalizeSubredditName(subreddit);
  if (!sub) throw invalid(`invalid subreddit name: ${subreddit}`);
  return withQuery(`${SITE_ORIGIN}/r/${encodeURIComponent(sub)}/new.json`, {
    limit: clamp(parseIntOr(limit, LISTING_PAGE_LIMIT), 1, 100),
    raw_json: 1,
    after,
  });
}

function searchQueryFromKeywords(keywords) {
  const list = Array.isArray(keywords) ? keywords.filter((k) => typeof k === 'string' && k.trim()) : [];
  const parts = list.map((k) => {
    const trimmed = k.trim();
    return /\s/.test(trimmed) ? `"${trimmed.replace(/"/g, '')}"` : trimmed;
  });
  return parts.join(' OR ');
}

/** /r/<sub>/search.json?q=...&restrict_sr=1&sort=...&t=...&limit=100&raw_json=1 */
export function buildSearchUrl(
  subreddit,
  { keywords = [], sort = 'new', xDays = X_DAYS_DEFAULT, limit = LISTING_PAGE_LIMIT, after = null } = {},
) {
  const sub = normalizeSubredditName(subreddit);
  if (!sub) throw invalid(`invalid subreddit name: ${subreddit}`);
  const sortValue = SORTS.includes(String(sort)) ? String(sort) : 'new';
  return withQuery(`${SITE_ORIGIN}/r/${encodeURIComponent(sub)}/search.json`, {
    q: searchQueryFromKeywords(keywords) || '*',
    restrict_sr: 1,
    sort: sortValue,
    t: redditTimeRangeForDays(xDays),
    limit: clamp(parseIntOr(limit, LISTING_PAGE_LIMIT), 1, 100),
    raw_json: 1,
    after,
  });
}

/** /comments/<id>.json?limit=...&raw_json=1 */
export function buildCommentsUrl(postId, { limit = MAX_COMMENTS_DEFAULT } = {}) {
  const raw = String(postId ?? '').trim().replace(/^t3_/i, '');
  if (!/^[A-Za-z0-9]{3,16}$/.test(raw)) throw invalid(`invalid post id: ${postId}`);
  return withQuery(`${SITE_ORIGIN}/comments/${encodeURIComponent(raw)}.json`, {
    limit: clamp(parseIntOr(limit, MAX_COMMENTS_DEFAULT), 1, 100),
    raw_json: 1,
  });
}

/** old.reddit 列表页（JSON 不可用时的 DOM 回退）。 */
export function buildOldListingUrl(
  subreddit,
  { keywords = [], sort = 'new', xDays = X_DAYS_DEFAULT } = {},
) {
  const sub = normalizeSubredditName(subreddit);
  if (!sub) throw invalid(`invalid subreddit name: ${subreddit}`);
  const hasKeywords = Array.isArray(keywords) && keywords.length > 0;
  if (!hasKeywords && sort !== 'relevance') {
    return `${OLD_ORIGIN}/r/${encodeURIComponent(sub)}/new/`;
  }
  return withQuery(`${OLD_ORIGIN}/r/${encodeURIComponent(sub)}/search`, {
    q: searchQueryFromKeywords(keywords) || '*',
    restrict_sr: 'on',
    sort: SORTS.includes(String(sort)) ? String(sort) : 'new',
    t: redditTimeRangeForDays(xDays),
  });
}

/** old.reddit 帖子页（评论 DOM 回退）。 */
export function buildOldPostUrl(postId, subreddit = null) {
  const raw = String(postId ?? '').trim().replace(/^t3_/i, '');
  if (!/^[A-Za-z0-9]{3,16}$/.test(raw)) throw invalid(`invalid post id: ${postId}`);
  if (subreddit) {
    const sub = normalizeSubredditName(subreddit);
    if (sub) return `${OLD_ORIGIN}/r/${encodeURIComponent(sub)}/comments/${encodeURIComponent(raw)}/`;
  }
  return `${OLD_ORIGIN}/comments/${encodeURIComponent(raw)}/`;
}

/* ------------------------------------------------------------------ */
/* 时间窗与作者                                                         */
/* ------------------------------------------------------------------ */

/** created_utc（秒）是否落在最近 xDays 天内。缺失/非法返回 false。 */
export function isCreatedWithinWindow(createdUtc, xDays = X_DAYS_DEFAULT, nowMs = Date.now()) {
  const created = Number(createdUtc);
  const days = Number(xDays);
  if (!Number.isFinite(created) || created <= 0) return false;
  if (!Number.isFinite(days) || days <= 0) return false;
  const nowSeconds = (Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()) / 1000;
  return created >= nowSeconds - days * DAY_SECONDS
    && created <= nowSeconds + FUTURE_TOLERANCE_SECONDS;
}

/** 归一帖子 ISO 时间是否在 xDays 窗口内。 */
export function isPostedAtWithinWindow(postedAt, xDays = X_DAYS_DEFAULT, nowMs = Date.now()) {
  if (typeof postedAt !== 'string' || postedAt.trim() === '') return false;
  const ms = Date.parse(postedAt);
  if (!Number.isFinite(ms)) return false;
  const days = Number(xDays);
  if (!Number.isFinite(days) || days <= 0) return false;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return ms >= now - days * DAY_SECONDS * 1000 && ms <= now + FUTURE_TOLERANCE_SECONDS * 1000;
}

/** 按 xDays 过滤已映射的帖子（保留窗口内帖子）。 */
export function filterPostsByWindow(posts, { xDays = X_DAYS_DEFAULT, nowMs = Date.now() } = {}) {
  return (Array.isArray(posts) ? posts : [])
    .filter((post) => post && isPostedAtWithinWindow(post.postedAt, xDays, nowMs));
}

/** 归一 Reddit 作者；[deleted]/[removed]/空 => null（匿名/已删）。 */
export function normalizeAuthor(raw) {
  if (typeof raw !== 'string') return null;
  let name = raw.trim();
  name = name.replace(/^\/?u\//i, '');
  if (name === '' || /^\[(?:deleted|removed)\]$/i.test(name)) return null;
  return name;
}

export function authorProfileUrl(author) {
  const name = normalizeAuthor(author);
  if (!name) return null;
  return `${SITE_ORIGIN}/user/${encodeURIComponent(name)}`;
}

/** 把 Reddit permalink 归一为 www.reddit.com 绝对地址。 */
export function absoluteRedditPermalink(raw) {
  if (!nonEmptyString(raw)) return null;
  const text = raw.trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (!isAllowedRedditHost(url.hostname)) return null;
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return `${SITE_ORIGIN}${url.pathname}${url.search}${url.hash}`;
    } catch {
      return null;
    }
  }
  const path = text.startsWith('/') ? text : `/${text}`;
  return `${SITE_ORIGIN}${path}`;
}

function finiteNumberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isoFromEpochSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/* ------------------------------------------------------------------ */
/* raw_json 映射                                                        */
/* ------------------------------------------------------------------ */

function textOrEmpty(value) {
  if (typeof value !== 'string') return '';
  return value;
}

/** 把 reddit 帖子 thing/data 映射为输出形状。抽不到给 null / 空串。 */
export function mapRedditPost(raw, { keywords = [] } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const rawId = typeof data.id === 'string' ? data.id.trim() : '';
  const fullname = typeof data.name === 'string' && /^t3_/i.test(data.name)
    ? `t3_${data.name.slice(3)}`
    : (rawId ? `t3_${rawId}` : null);
  if (!fullname) return null;

  const subredditRaw = typeof data.subreddit === 'string'
    ? data.subreddit
    : (typeof data.subreddit_name_prefixed === 'string'
      ? data.subreddit_name_prefixed.replace(/^r\//i, '')
      : null);
  const subreddit = subredditRaw ? (normalizeSubredditName(subredditRaw) ?? subredditRaw) : null;
  const title = textOrEmpty(data.title);
  const body = textOrEmpty(data.selftext);
  const author = normalizeAuthor(data.author);
  const permalink = absoluteRedditPermalink(data.permalink)
    ?? (rawId ? `${SITE_ORIGIN}/comments/${rawId}/` : null);
  const matchedKeywords = matchKeywords(`${title}\n${body}`, keywords);

  return {
    id: fullname,
    subreddit,
    title,
    body,
    author,
    authorUrl: author ? authorProfileUrl(author) : null,
    postedAt: isoFromEpochSeconds(data.created_utc),
    score: finiteNumberOrNull(data.score),
    commentCount: finiteNumberOrNull(data.num_comments),
    permalink,
    evidenceUrl: permalink,
    matchedKeywords,
  };
}

/** 把 reddit 评论 thing/data 映射为输出形状；depth 由扁平化时给出。 */
export function mapRedditComment(raw, { postId = null, depth = 0 } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const rawId = typeof data.id === 'string' ? data.id.trim() : '';
  const fullname = typeof data.name === 'string' && /^t1_/i.test(data.name)
    ? `t1_${data.name.slice(3)}`
    : (rawId ? `t1_${rawId}` : null);
  if (!fullname) return null;

  const author = normalizeAuthor(data.author);
  // 评论没有 permalink 时保留 null，绝不臆造一个不可访问的评论链接。
  const permalink = absoluteRedditPermalink(data.permalink);
  const parentId = typeof data.parent_id === 'string' && data.parent_id.trim() !== ''
    ? data.parent_id.trim()
    : (typeof data.link_id === 'string' && data.link_id.trim() !== '' ? data.link_id.trim() : postId);
  const resolvedPostId = postId
    ?? (typeof data.link_id === 'string' && /^t3_/i.test(data.link_id) ? data.link_id : null);

  return {
    id: fullname,
    postId: resolvedPostId,
    parentId: parentId ?? resolvedPostId,
    author,
    authorUrl: author ? authorProfileUrl(author) : null,
    body: textOrEmpty(data.body),
    postedAt: isoFromEpochSeconds(data.created_utc),
    score: finiteNumberOrNull(data.score),
    permalink,
    evidenceUrl: permalink,
    depth: Number.isFinite(Number(depth)) ? Math.max(0, Math.trunc(Number(depth))) : 0,
  };
}

/**
 * 扁平化评论树（深度优先），最多保留 maxComments 条。
 * 跳过 kind='more' 占位节点；已删/已移除作者 map 成 author=null。
 *
 * @param {Array} children Reddit Listing children
 * @param {{postId?: string, maxComments?: number, depth?: number}} options
 * @returns {Array} 映射后的评论数组
 */
export function flattenCommentTree(children, { postId = null, maxComments = MAX_COMMENTS_DEFAULT, depth = 0 } = {}) {
  const limit = clamp(parseIntOr(maxComments, MAX_COMMENTS_DEFAULT), 1, MAX_COMMENTS_MAX);
  const out = [];
  const walk = (nodes, level) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (out.length >= limit) return;
      if (!node || typeof node !== 'object') continue;
      if (node.kind === 'more') continue;
      const data = node.data && typeof node.data === 'object' ? node.data : node;
      if (!data || typeof data !== 'object') continue;
      const comment = mapRedditComment(node, { postId, depth: level });
      if (comment) out.push(comment);
      if (out.length >= limit) return;
      const replies = data.replies;
      const replyChildren = replies && typeof replies === 'object'
        ? replies.data?.children
        : null;
      if (Array.isArray(replyChildren) && replyChildren.length > 0) {
        walk(replyChildren, level + 1);
      }
    }
  };
  walk(children, Math.max(0, Math.trunc(Number(depth) || 0)));
  return out;
}

/**
 * 解析 listing JSON payload：
 *   { kind:'Listing', data:{ children:[...], after } } 或直接 data 对象
 * 返回 { rawPosts, after, rawCount }。
 */
export function parseListingPayload(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const data = root.data && typeof root.data === 'object' ? root.data : root;
  if (data.error || data.message && !Array.isArray(data.children)) {
    return { rawPosts: [], after: null, rawCount: 0, error: true };
  }
  const children = Array.isArray(data.children) ? data.children : [];
  const rawPosts = children.filter((node) => {
    if (!node || typeof node !== 'object') return false;
    if (node.kind === 't3') return true;
    if (node.kind && node.kind !== 't3') return false;
    const childData = node.data && typeof node.data === 'object' ? node.data : node;
    return typeof childData.id === 'string' || (typeof childData.name === 'string' && /^t3_/i.test(childData.name));
  });
  return {
    rawPosts,
    after: typeof data.after === 'string' && data.after !== '' ? data.after : null,
    rawCount: children.length,
    error: false,
  };
}

/** 从 comments payload（长度 2 的数组）取出评论 Listing children。 */
export function extractCommentChildren(payload) {
  if (Array.isArray(payload)) {
    for (let index = payload.length - 1; index >= 0; index -= 1) {
      const part = payload[index];
      if (!part || typeof part !== 'object') continue;
      if (Array.isArray(part.data?.children)) return part.data.children;
      if (part.kind === 'Listing' || Array.isArray(part.children)) return part.children ?? [];
    }
    return [];
  }
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.data?.children)) return payload.data.children;
    if (Array.isArray(payload.children)) return payload.children;
  }
  return [];
}

/** 从 comments payload 的 post listing 部分取出帖子 data（可能不存在）。 */
export function extractPostFromCommentsPayload(payload) {
  if (!Array.isArray(payload)) return null;
  const first = payload[0];
  const children = first?.data?.children;
  if (!Array.isArray(children)) return null;
  for (const node of children) {
    if (node?.kind === 't3' || node?.data?.id) return node;
  }
  return null;
}

/** 解析 comments payload 为扁平评论数组。 */
export function parseCommentsPayload(payload, { postId = null, maxComments = MAX_COMMENTS_DEFAULT } = {}) {
  const children = extractCommentChildren(payload);
  return flattenCommentTree(children, { postId, maxComments });
}

/** DOM 回退得到的帖子对象 -> 输出形状（补齐 matchedKeywords）。 */
export function normalizeDomPost(raw, { keywords = [] } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  return mapRedditPost({
    kind: 't3',
    data: {
      id: raw.id ? String(raw.id).replace(/^t3_/i, '') : undefined,
      name: raw.name && /^t3_/i.test(raw.name) ? raw.name : (raw.id ? `t3_${String(raw.id).replace(/^t3_/i, '')}` : undefined),
      subreddit: raw.subreddit ?? null,
      title: raw.title ?? '',
      selftext: raw.selftext ?? raw.body ?? '',
      author: raw.author ?? null,
      created_utc: raw.created_utc ?? null,
      score: raw.score ?? null,
      num_comments: raw.num_comments ?? raw.commentCount ?? null,
      permalink: raw.permalink ?? null,
    },
  }, { keywords });
}

/** DOM 回退得到的评论对象 -> 输出形状。 */
export function normalizeDomComment(raw, { postId = null } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const rawId = raw.id
    ? String(raw.id).replace(/^t1_/i, '')
    : (raw.name ? String(raw.name).replace(/^t1_/i, '') : '');
  return mapRedditComment({
    kind: 't1',
    data: {
      id: rawId || undefined,
      name: rawId ? `t1_${rawId}` : undefined,
      author: raw.author ?? null,
      body: raw.body ?? '',
      created_utc: raw.created_utc ?? null,
      score: raw.score ?? null,
      permalink: raw.permalink ?? null,
      parent_id: raw.parentId ?? raw.parent_id ?? null,
      link_id: raw.postId ?? postId ?? null,
    },
  }, { postId, depth: Number(raw.depth) || 0 });
}

/* ------------------------------------------------------------------ */
/* 参数与结果                                                           */
/* ------------------------------------------------------------------ */

/**
 * 参数归一：
 *   subreddits           array<string>，与 urls 至少给一个
 *   urls                 array<reddit url>：子版块或帖子 URL
 *   keywords             array<string>，默认 []
 *   sort                 new | relevance，默认 new
 *   xDays                默认 7，1..90
 *   maxPosts             默认 100，1..300
 *   includeComments      默认 true
 *   maxCommentsPerPost   默认 20，1..100
 *   headless             默认 true
 *   timeoutMs            默认 180000，5000..600000
 *   accountRef           默认 reddit-main
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const subreddits = parseSubredditList(input.subreddits);
  const urls = parseRedditUrlList(input.urls);
  if (subreddits.length === 0 && urls.length === 0) {
    throw invalid('subreddits or urls is required');
  }
  const keywords = parseKeywordList(input.keywords);

  let sort = 'new';
  if (input.sort !== undefined && input.sort !== null) {
    if (typeof input.sort !== 'string') throw invalid('sort must be new or relevance');
    sort = input.sort.trim().toLowerCase();
    if (!SORTS.includes(sort)) throw invalid('sort must be new or relevance');
  }

  const xDays = clamp(parseIntOr(input.xDays, X_DAYS_DEFAULT), X_DAYS_MIN, X_DAYS_MAX);
  const maxPosts = clamp(parseIntOr(input.maxPosts, MAX_POSTS_DEFAULT), MAX_POSTS_MIN, MAX_POSTS_MAX);
  const maxCommentsPerPost = clamp(
    parseIntOr(input.maxCommentsPerPost, MAX_COMMENTS_DEFAULT),
    MAX_COMMENTS_MIN,
    MAX_COMMENTS_MAX,
  );
  const timeoutMs = clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS);

  let accountRef = DEFAULT_ACCOUNT_REF;
  if (input.accountRef !== undefined && input.accountRef !== null) {
    if (typeof input.accountRef !== 'string' || input.accountRef.trim() === '') {
      throw invalid('accountRef must be a non-empty string');
    }
    accountRef = input.accountRef.trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountRef)) {
      throw invalid('accountRef must match A-Za-z0-9_- (max 128 bytes)');
    }
  }

  return {
    subreddits,
    urls,
    keywords,
    sort,
    xDays,
    maxPosts,
    includeComments: asBoolean(input.includeComments, true, 'includeComments'),
    maxCommentsPerPost,
    headless: asBoolean(input.headless, true, 'headless'),
    timeoutMs,
    accountRef,
    profileDir: validateProfileDir(input.profileDir),
  };
}

/** 固定输出形状；0 帖/0 评论都返回 count=0，与失败用 throw 区分。 */
export function buildCollectResult({
  subreddits = [],
  posts = [],
  comments = [],
  truncated = false,
  skipped = [],
} = {}) {
  const safePosts = Array.isArray(posts) ? posts : [];
  const safeComments = Array.isArray(comments) ? comments : [];
  const seenSubs = new Set();
  const subOut = [];
  for (const raw of Array.isArray(subreddits) ? subreddits : []) {
    const name = normalizeSubredditName(raw);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenSubs.has(key)) continue;
    seenSubs.add(key);
    subOut.push(name);
  }
  return {
    site: SITE,
    subreddits: subOut,
    posts: safePosts,
    comments: safeComments,
    count: safePosts.length,
    postCount: safePosts.length,
    commentCount: safeComments.length,
    truncated: Boolean(truncated),
    skipped: (Array.isArray(skipped) ? skipped : []).slice(0, SKIPPED_LIMIT),
  };
}

/**
 * 判断 HTML/页面文本是否被登录墙/验证码/网络拦截挡住。
 * 只对非 JSON 的 HTML 或导航后的页面文本调用，避免帖子正文误判。
 * 返回 'blocked' | 'captcha' | 'login' | null。
 */
export function detectBlockedContent(text, url = '') {
  const raw = String(text ?? '').slice(0, 6000).toLowerCase();
  const urlText = String(url ?? '').toLowerCase();
  try {
    const parsed = new URL(urlText);
    if (/^\/(?:login|account\/login|register)/.test(parsed.pathname)) return 'login';
  } catch {
    // url 可能为空/相对路径，忽略。
  }
  if (/whoa there, pardner|you have been blocked|request blocked|blocked by reddit|access denied|your request has been blocked/.test(raw)) {
    return 'blocked';
  }
  if (/verify you are human|are you a robot|i am not a robot|recaptcha|hcaptcha|enter the characters you see|captcha/.test(raw)) {
    return 'captcha';
  }
  if (/please log in to continue|log in to continue|sign in to continue|you must be logged in|login required|please log in|sign in to reddit/.test(raw)) {
    return 'login';
  }
  return null;
}

export function blockedMessage(kind) {
  if (kind === 'captcha') return 'Reddit 返回人机验证（captcha），请人工打开 reddit-main profile 处理后重试';
  if (kind === 'login') return 'Reddit 显示登录墙/登录拦截，请在 reddit-main profile 中人工处理后重试';
  return 'Reddit 拦截了本次访问（网络/风控受限），请稍后人工确认后重试';
}

/** 把原始帖子列表按 xDays + keywords 过滤并映射（纯函数，单测用）。 */
export function selectPostsFromRaw(rawPosts, {
  xDays = X_DAYS_DEFAULT,
  keywords = [],
  maxPosts = MAX_POSTS_DEFAULT,
  nowMs = Date.now(),
} = {}) {
  const out = [];
  const skipped = [];
  const limit = clamp(parseIntOr(maxPosts, MAX_POSTS_DEFAULT), MAX_POSTS_MIN, MAX_POSTS_MAX);
  let truncated = false;
  for (const raw of Array.isArray(rawPosts) ? rawPosts : []) {
    const data = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
    if (!isCreatedWithinWindow(data?.created_utc, xDays, nowMs)) continue;
    const post = mapRedditPost(raw, { keywords });
    if (!post) continue;
    if (Array.isArray(keywords) && keywords.length > 0 && post.matchedKeywords.length === 0) {
      if (skipped.length < SKIPPED_LIMIT) {
        skipped.push({ stage: 'post', target: post.id, reason: 'keyword_mismatch' });
      }
      continue;
    }
    if (out.length >= limit) {
      truncated = true;
      break;
    }
    out.push(post);
  }
  return { posts: out, skipped, truncated };
}
