// facebook.group_collect 的纯函数层：URL 解析、参数归一与结果整形。
// 不依赖浏览器、网络或 sidecar 内部模块，可在 `node --test` 中直接单测。

import path from 'node:path';

export const SKILL_ID = 'facebook.group_collect';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';
export const MAX_POSTS_DEFAULT = 20;
export const MAX_POSTS_LIMIT = 50;
export const TIMEOUT_DEFAULT = 180000;
export const TIMEOUT_MIN = 30000;
export const TIMEOUT_MAX = 600000;
export const COMMENT_LIMIT = 5;

const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
const GROUP_PATH = /^\/groups\/([^/]+)\/?$/;
const SHARE_GROUP_PATH = /^\/share\/g\/([^/]+)\/?$/;
const SLUG_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
// 这些不是群组 ID，而是 Facebook 的群组功能页。
const RESERVED_GROUP_IDS = new Set([
  'feed',
  'joins',
  'discover',
  'create',
  'browse',
  'search',
  'your_groups',
  'notifications',
]);

/** 参数/URL 校验失败。execute 会把它转换成 ctx.sdk.SkillError。 */
export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

function invalid(message) {
  return new InputError('invalid_params', message);
}

function decodeSlug(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new InputError('url_not_allowed', `groupUrl contains invalid escaping: ${raw}`);
  }
}

/**
 * 解析群组地址。只接受：
 *   https://www.facebook.com/groups/<id>
 *   https://www.facebook.com/share/g/<id>
 * host 白名单：facebook.com / www.facebook.com / m.facebook.com。
 * 返回 canonical 的 groupUrl、groupId 与 kind（group / share）。纯函数。
 */
export function parseGroupUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalid('groupUrl is required');
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InputError('url_not_allowed', `groupUrl is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new InputError('url_not_allowed', 'groupUrl must use https');
  }
  if (url.username || url.password) {
    throw new InputError('url_not_allowed', 'groupUrl must not contain credentials');
  }
  const host = url.hostname.toLowerCase();
  if (!FACEBOOK_HOSTS.has(host)) {
    throw new InputError('url_not_allowed', `groupUrl host not allowed: ${url.hostname}`);
  }
  if (url.port && url.port !== '443') {
    throw new InputError('url_not_allowed', `groupUrl port not allowed: ${url.port}`);
  }

  const groupMatch = url.pathname.match(GROUP_PATH);
  if (groupMatch) {
    const groupId = decodeSlug(groupMatch[1]);
    if (!SLUG_PATTERN.test(groupId) || RESERVED_GROUP_IDS.has(groupId.toLowerCase())) {
      throw new InputError('url_not_allowed', `groupUrl is not a group URL: ${raw}`);
    }
    return {
      kind: 'group',
      groupId,
      groupUrl: `https://www.facebook.com/groups/${groupId}`,
    };
  }

  const shareMatch = url.pathname.match(SHARE_GROUP_PATH);
  if (shareMatch) {
    const groupId = decodeSlug(shareMatch[1]);
    if (!SLUG_PATTERN.test(groupId)) {
      throw new InputError('url_not_allowed', `groupUrl is not a share link: ${raw}`);
    }
    return {
      kind: 'share',
      groupId,
      groupUrl: `https://www.facebook.com/share/g/${groupId}`,
    };
  }

  throw new InputError(
    'url_not_allowed',
    `groupUrl must look like https://www.facebook.com/groups/<id> or /share/g/<id>: ${raw}`,
  );
}

function asInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asAccountRef(value) {
  if (value === undefined || value === null) return DEFAULT_ACCOUNT_REF;
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid('accountRef must be a non-empty string');
  }
  return value.trim();
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

/** 归一参数并应用默认值。maxPosts 越界报错，timeoutMs 越界按边界截断。 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const group = parseGroupUrl(input.groupUrl);

  const maxPosts = asInteger(input.maxPosts, MAX_POSTS_DEFAULT, 'maxPosts');
  if (maxPosts < 1 || maxPosts > MAX_POSTS_LIMIT) {
    throw invalid(`maxPosts must be between 1 and ${MAX_POSTS_LIMIT}`);
  }

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  return {
    groupUrl: group.groupUrl,
    groupId: group.groupId,
    kind: group.kind,
    maxPosts,
    includeComments: asBoolean(input.includeComments, false, 'includeComments'),
    headless: asBoolean(input.headless, true, 'headless'),
    timeoutMs,
    accountRef: asAccountRef(input.accountRef),
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

function stringOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** 单条帖子的字段整形：抽不到的字段统一给 null，评论最多保留前 5 条。 */
export function normalizePost(raw, includeComments = false) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const post = {
    url: stringOrNull(source.url),
    author: stringOrNull(source.author),
    text: stringOrNull(source.text),
    postedAt: stringOrNull(source.postedAt),
  };
  if (includeComments) {
    post.comments = Array.isArray(source.comments)
      ? source.comments.slice(0, COMMENT_LIMIT).map((comment) => {
          const item = comment && typeof comment === 'object' ? comment : {};
          return {
            author: stringOrNull(item.author),
            text: stringOrNull(item.text),
            postedAt: stringOrNull(item.postedAt),
          };
        })
      : [];
  }
  return post;
}

/** 输出结果固定形状，count 由 posts 长度推导。 */
export function buildCollectResult({ groupUrl, groupName = null, posts = [] } = {}) {
  const list = Array.isArray(posts) ? posts : [];
  return {
    site: 'facebook.com',
    groupUrl: stringOrNull(groupUrl),
    groupName: stringOrNull(groupName),
    posts: list,
    count: list.length,
  };
}
