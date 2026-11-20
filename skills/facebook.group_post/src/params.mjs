// facebook.group_post 的纯函数层：URL 解析、参数归一与结果整形。
// 不依赖浏览器、网络或 sidecar 内部模块，可在 `node --test` 中直接单测。

import path from 'node:path';

export const SKILL_ID = 'facebook.group_post';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';
export const BODY_MIN = 1;
export const BODY_MAX = 20000;
export const IMAGE_MAX = 10;
export const TIMEOUT_DEFAULT = 180000;
export const TIMEOUT_MIN = 30000;
export const TIMEOUT_MAX = 600000;
export const VIN_MAX = 64;

const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
const GROUP_PATH = /^\/groups\/([^/]+)\/?$/;
const SHARE_GROUP_PATH = /^\/share\/g\/([^/]+)\/?$/;
const SLUG_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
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
 * 纯函数，便于单测。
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

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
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

function validateBody(value) {
  if (typeof value !== 'string') throw invalid('body is required');
  if (value.length < BODY_MIN || value.length > BODY_MAX) {
    throw invalid(`body must be ${BODY_MIN}-${BODY_MAX} characters`);
  }
  if (value.trim() === '') throw invalid('body must not be blank');
  return value;
}

/** 图片只接受 https 绝对地址，最多 10 条；主机与 SSRF 校验在 execute 里做。 */
function validateImageUrls(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid('imageUrls must be an array');
  if (value.length > IMAGE_MAX) throw invalid(`imageUrls must contain at most ${IMAGE_MAX} items`);
  const urls = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw invalid('imageUrls items must be non-empty strings');
    }
    let url;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new InputError('url_not_allowed', `imageUrls item is not a valid URL: ${raw}`);
    }
    if (url.protocol !== 'https:') {
      throw new InputError('url_not_allowed', `imageUrls item must use https: ${raw}`);
    }
    if (url.username || url.password) {
      throw new InputError('url_not_allowed', 'imageUrls item must not contain credentials');
    }
    if (!url.hostname) {
      throw new InputError('url_not_allowed', `imageUrls item has no host: ${raw}`);
    }
    urls.push(url.href);
  }
  return urls;
}

function validateVin(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid('vin must be a string');
  const trimmed = value.trim().toUpperCase();
  if (trimmed === '') throw invalid('vin must not be blank when provided');
  if (trimmed.length > VIN_MAX) throw invalid(`vin must be at most ${VIN_MAX} characters`);
  return trimmed;
}

/** sourceUrl 只做记录，不访问；仍要求 http(s) 绝对地址。 */
function validateSourceUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw invalid('sourceUrl must be a string');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid('sourceUrl must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalid(`sourceUrl must be http(s): ${value}`);
  }
  if (url.username || url.password) {
    throw invalid('sourceUrl must not contain credentials');
  }
  return url.href;
}

// 群组发帖被限流 / 临时限制 / 维护时的页面提示（含中文界面）。
const RATE_LIMIT_PATTERNS = [
  /temporarily (?:restricted|blocked) from posting/i,
  /you(?:'| a)re posting too (?:fast|frequently)/i,
  /we limit how often you can (?:post|comment)/i,
  /you (?:can(?:'|no)t|are unable to) post (?:in this group )?(?:right now|at this time)/i,
  /this group is temporarily unavailable/i,
  /performing maintenance/i,
  /你(?:暂时|已被)?被?限制发帖/,
  /你发帖(?:太|过)频繁/,
  /限制了?你可以发帖的频率/,
  /此群组暂时不可用/,
];

/**
 * 从页面可见文字里识别限流/限制/维护提示，命中返回那一行（截断 200 字符）。
 * 纯函数，便于单测。
 * @param {string} text
 * @returns {string | null}
 */
export function matchRateLimitNotice(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RATE_LIMIT_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

/**
 * 只在错误/提示容器里找限流文案；有 feed/编辑器时忽略整页 UGC 文本，
 * 避免群友帖子里的「temporarily unavailable」被误判成限流。
 * 纯函数，便于单测。
 */
export function selectNoticeText({ alertText = '', bodyText = '', hasFormFields = true } = {}) {
  const alerts = typeof alertText === 'string' ? alertText.trim() : '';
  if (alerts !== '') return alerts.slice(0, 4000);
  if (hasFormFields) return '';
  return typeof bodyText === 'string' ? bodyText.slice(0, 4000) : '';
}

/** 归一参数并应用默认值。dryRun 默认 true，只有显式 false 才会提交。 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const group = parseGroupUrl(input.groupUrl);

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  return {
    groupUrl: group.groupUrl,
    groupId: group.groupId,
    kind: group.kind,
    body: validateBody(input.body),
    imageUrls: validateImageUrls(input.imageUrls),
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    vin: validateVin(input.vin),
    sourceUrl: validateSourceUrl(input.sourceUrl),
    accountRef: asAccountRef(input.accountRef),
    timeoutMs,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: asOptionalAbsoluteDir(input.artifactDir, 'artifactDir'),
  };
}

/**
 * 输出固定形状：dryRun 时只回 `{ site, groupUrl, dryRun }`，提交成功才带 postUrl。
 * 拿不到 postUrl 时调用方必须抛 need_human，而不是把结果当成失败。
 */
export function buildPostResult({ groupUrl, dryRun, postUrl, sourceUrl } = {}) {
  const result = {
    site: 'facebook.com',
    groupUrl: typeof groupUrl === 'string' ? groupUrl : null,
    dryRun: Boolean(dryRun),
  };
  if (typeof postUrl === 'string' && postUrl !== '') {
    result.postUrl = postUrl;
  }
  if (typeof sourceUrl === 'string' && sourceUrl !== '') {
    result.sourceUrl = sourceUrl;
  }
  return result;
}
