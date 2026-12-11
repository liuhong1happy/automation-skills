// instagram.collect 的纯函数层：目标 URL 校验、参数归一、帖子/评论整形、
// xDays 窗口过滤、按 URL 去重与报告组装。
//
// 这里不 import 浏览器或 sidecar 内部模块，`node --test` 可以直接运行。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import path from 'node:path';

export const SITE = 'instagram.com';
export const DEFAULT_ACCOUNT_REF = 'instagram-main';

export const ALLOWED_HOSTS = Object.freeze([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
]);
const ALLOWED_HOST_SET = new Set(ALLOWED_HOSTS);

export const LIMIT_MIN = 1;
export const LIMIT_MAX = 50;
export const LIMIT_DEFAULT = 20;

export const XDAYS_MIN = 1;
export const XDAYS_MAX = 365;
export const XDAYS_DEFAULT = 30;

export const COMMENT_LIMIT_MIN = 1;
export const COMMENT_LIMIT_MAX = 30;
export const COMMENT_LIMIT_DEFAULT = 10;

export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 1800000;
export const TIMEOUT_DEFAULT = 900000;

export const POST_TEXT_MAX = 2000;
export const COMMENT_TEXT_MAX = 1000;
export const EVIDENCE_TEXT_MAX = 500;
export const EVIDENCE_MAX = 5;
export const SKIPPED_MAX = 200;

// /p/<shortcode> 与 /reel/<shortcode>；shortcode 是 base64url 风格。
const POST_CODE = /^[A-Za-z0-9_-]{5,32}$/;
const PROFILE_SLUG = /^[A-Za-z0-9._]{2,30}$/;
const HASHTAG = /^[\p{L}\p{N}_]{1,100}$/u;
// 这些是 Instagram 的功能路径，不是用户名。
const RESERVED_PROFILE_SLUGS = new Set([
  'about',
  'accounts',
  'api',
  'challenge',
  'developer',
  'direct',
  'directory',
  'emailsignup',
  'explore',
  'graphql',
  'help',
  'legal',
  'oauth',
  'p',
  'press',
  'privacy',
  'reel',
  'reels',
  's',
  'session',
  'static',
  'stories',
  'terms',
  'tv',
  'web',
]);

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new InputError(code, message);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function stringOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function cleanText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(/​/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text === '') return null;
  return text.length > max ? text.slice(0, max) : text;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw new InputError('invalid_params', `${name} must be a boolean`);
}

function asAccountRef(value) {
  if (value === undefined || value === null) return DEFAULT_ACCOUNT_REF;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InputError('invalid_params', 'accountRef must be a non-empty string');
  }
  return value.trim();
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new InputError('invalid_params', `${name} must be an absolute path`);
  }
  return value;
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function isProfileSlug(slug) {
  return typeof slug === 'string'
    && PROFILE_SLUG.test(slug)
    && !RESERVED_PROFILE_SLUGS.has(slug.toLowerCase());
}

function isHashtag(tag) {
  return typeof tag === 'string' && HASHTAG.test(tag);
}

/**
 * 解析采集目标。只接受两类地址：
 *   - 个人主页  https://www.instagram.com/<username>/
 *   - 话题页    https://www.instagram.com/explore/tags/<tag>/
 * 主机白名单 instagram.com / www.instagram.com / m.instagram.com，必须 https。
 * @returns {{kind:'profile'|'hashtag', url:string, handle:string}}
 */
export function parseTarget(raw) {
  if (!nonEmptyString(raw)) {
    throw new InputError('invalid_params', 'target is required');
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InputError('url_not_allowed', `target is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new InputError('url_not_allowed', 'target must use https');
  }
  if (url.username || url.password) {
    throw new InputError('url_not_allowed', 'target must not contain credentials');
  }
  if (url.port !== '' && url.port !== '443') {
    throw new InputError('url_not_allowed', `target port not allowed: ${url.port}`);
  }
  if (!ALLOWED_HOST_SET.has(url.hostname.toLowerCase())) {
    throw new InputError('url_not_allowed', `target host not allowed: ${url.hostname}`);
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 3 && segments[0] === 'explore' && segments[1] === 'tags') {
    const tag = decodeSegment(segments[2]);
    if (!isHashtag(tag)) {
      throw new InputError('url_not_allowed', `hashtag is not valid: ${segments[2]}`);
    }
    const normalized = tag.toLowerCase();
    return {
      kind: 'hashtag',
      handle: normalized,
      url: `https://www.instagram.com/explore/tags/${encodeURIComponent(normalized)}/`,
    };
  }

  if (segments.length === 1) {
    const slug = decodeSegment(segments[0]);
    if (!isProfileSlug(slug)) {
      throw new InputError('url_not_allowed', `target is not an Instagram profile: ${raw}`);
    }
    const username = slug.toLowerCase();
    return {
      kind: 'profile',
      handle: username,
      url: `https://www.instagram.com/${username}/`,
    };
  }

  throw new InputError(
    'url_not_allowed',
    'target must be a profile (https://www.instagram.com/<username>/) '
      + 'or a hashtag page (https://www.instagram.com/explore/tags/<tag>/)',
  );
}

/** 任意字符串 -> canonical 个人主页 URL；不是主页链接时返回 null。 */
export function normalizeProfileUrl(raw, base = 'https://www.instagram.com/') {
  if (!nonEmptyString(raw)) return null;
  let url;
  try {
    url = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.port !== '' && url.port !== '80' && url.port !== '443') return null;
  if (!ALLOWED_HOST_SET.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length !== 1) return null;
  const slug = decodeSegment(segments[0]);
  if (!isProfileSlug(slug)) return null;
  return `https://www.instagram.com/${slug.toLowerCase()}/`;
}

export function usernameFromProfileUrl(raw) {
  const normalized = normalizeProfileUrl(raw);
  if (!normalized) return null;
  return normalized.split('/').filter(Boolean).pop() ?? null;
}

/** 任意字符串 -> canonical 帖子 URL（/p/ 或 /reel/）；不是帖子链接时返回 null。 */
export function normalizePostUrl(raw, base = 'https://www.instagram.com/') {
  if (!nonEmptyString(raw)) return null;
  let url;
  try {
    url = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.port !== '' && url.port !== '80' && url.port !== '443') return null;
  if (!ALLOWED_HOST_SET.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length !== 2) return null;
  const kind = segments[0];
  if (kind !== 'p' && kind !== 'reel') return null;
  const code = decodeSegment(segments[1]);
  if (!code || !POST_CODE.test(code)) return null;
  return `https://www.instagram.com/${kind}/${code}/`;
}

/** 去重并只保留合法帖子 URL，供滚动阶段收集链接用。 */
export function dedupePostUrls(urls) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(urls) ? urls : []) {
    const normalized = normalizePostUrl(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

const UNIT_MS = Object.freeze({
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60000,
  min: 60000,
  mins: 60000,
  minute: 60000,
  minutes: 60000,
  h: 3600000,
  hr: 3600000,
  hrs: 3600000,
  hour: 3600000,
  hours: 3600000,
  d: 86400000,
  day: 86400000,
  days: 86400000,
  w: 604800000,
  week: 604800000,
  weeks: 604800000,
  mo: 2592000000,
  mos: 2592000000,
  month: 2592000000,
  months: 2592000000,
  y: 31536000000,
  yr: 31536000000,
  yrs: 31536000000,
  year: 31536000000,
  years: 31536000000,
});

const MONTHS = Object.freeze({
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
});

function toIsoOrNull(date) {
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * 把页面上的时间文本归一成 ISO 字符串；无法解析时返回 null。
 * 支持 ISO / `YYYY-M-D`、英文月份（"January 5, 2024"、"5 Jan 2024"）、
 * 相对时间（"2 hours ago"、"3d ago"、"yesterday"、"just now"）。
 */
export function parsePostedAt(value, now = Date.now()) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return toIsoOrNull(new Date(value));
  }
  if (typeof value !== 'string') return null;

  let text = value.trim().replace(/\s+/g, ' ');
  if (text === '') return null;
  const lower = text.toLowerCase();

  // ISO 8601 / YYYY-MM-DD。
  if (/^\d{4}-\d{1,2}-\d{1,2}(?:[T\s].*)?$/.test(text)) {
    const isoDashed = text.replace(
      /^(\d{4})-(\d{1,2})-(\d{1,2})/,
      (_, y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    );
    return toIsoOrNull(new Date(isoDashed));
  }

  const base = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();

  if (/^(just now|now|today)$/i.test(text)) return new Date(base).toISOString();
  if (/^yesterday$/i.test(text)) return new Date(base - 86400000).toISOString();

  // "2 hours ago" / "an hour ago" / "1d ago" / "3w".
  const relative = lower.match(
    /^(?:about\s+)?(?:an?|one|\d+)\s*([a-z]+)(?:\s+ago)?$/,
  ) || lower.match(/^(\d+)\s*([smhdwy]|mo)\s*(?:ago)?$/);
  if (relative) {
    const amountText = lower.match(/^(?:about\s+)?(an?|one|\d+)/)?.[1]
      ?? lower.match(/^(\d+)/)?.[1]
      ?? '';
    const amount = amountText === 'a' || amountText === 'an' || amountText === 'one'
      ? 1
      : Number(amountText);
    const unit = relative[1];
    const unitMs = UNIT_MS[unit];
    if (Number.isFinite(amount) && amount >= 0 && unitMs) {
      return new Date(base - amount * unitMs).toISOString();
    }
  }

  // "on January 5, 2024" / "January 5, 2024" / "Jan 5, 2024 10:30 AM".
  const absolute = text
    .replace(/^(?:on|posted|published|streamed|premiered)\s+/i, '')
    .match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(?:\s+.*)?$/);
  if (absolute) {
    const month = MONTHS[absolute[1].toLowerCase()];
    const day = Number(absolute[2]);
    const year = Number(absolute[3]);
    if (month !== undefined && day >= 1 && day <= 31) {
      return toIsoOrNull(new Date(Date.UTC(year, month, day, 12, 0, 0)));
    }
  }

  // "5 January 2024".
  const dayFirst = text.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})(?:\s+.*)?$/);
  if (dayFirst) {
    const day = Number(dayFirst[1]);
    const month = MONTHS[dayFirst[2].toLowerCase()];
    const year = Number(dayFirst[3]);
    if (month !== undefined && day >= 1 && day <= 31) {
      return toIsoOrNull(new Date(Date.UTC(year, month, day, 12, 0, 0)));
    }
  }

  // 最后尝试原生解析（例如完整 RFC 日期）；失败返回 null，不臆造时间。
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** postedAt 可解析且早于 now - xDays 时返回 true；未知时间不判为过期。 */
export function isOutsideWindow(postedAt, xDays, now = Date.now()) {
  if (!postedAt) return false;
  if (!Number.isFinite(xDays) || xDays <= 0) return false;
  const timestamp = Date.parse(postedAt);
  if (!Number.isFinite(timestamp)) return false;
  return timestamp < now - xDays * 86400000;
}

export function normalizeComment(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const authorProfileUrl = normalizeProfileUrl(
    item.authorProfileUrl ?? item.profileUrl ?? item.url,
  );
  return {
    authorUid: stringOrNull(item.authorUid) ?? usernameFromProfileUrl(authorProfileUrl),
    authorName: stringOrNull(item.authorName ?? item.author),
    authorProfileUrl,
    text: cleanText(item.text, COMMENT_TEXT_MAX),
    postedAt: cleanText(item.postedAt, 100),
    url: normalizePostUrl(item.postUrl ?? item.url) ?? null,
  };
}

export function normalizePost(raw, options = {}) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const includeComments = Boolean(options.includeComments);
  const maxComments = clamp(
    parseIntOr(options.maxComments, COMMENT_LIMIT_DEFAULT),
    COMMENT_LIMIT_MIN,
    COMMENT_LIMIT_MAX,
  );
  const now = options.now ?? Date.now();

  const authorProfileUrl = normalizeProfileUrl(
    item.authorProfileUrl ?? item.profileUrl,
  );
  const post = {
    url: normalizePostUrl(item.url),
    text: cleanText(item.text ?? item.caption, POST_TEXT_MAX),
    postedAt: parsePostedAt(item.postedAt ?? item.takenAt, now),
    authorUid: stringOrNull(item.authorUid) ?? usernameFromProfileUrl(authorProfileUrl),
    authorName: stringOrNull(item.authorName ?? item.author),
    authorProfileUrl,
  };

  if (includeComments) {
    post.comments = (Array.isArray(item.comments) ? item.comments : [])
      .slice(0, maxComments)
      .map(normalizeComment)
      .filter((comment) => comment.authorUid || comment.authorProfileUrl || comment.text);
  }

  return post;
}

function addEvidence(person, entry) {
  if (!person || person.evidence.length >= EVIDENCE_MAX) return;
  const text = cleanText(entry.text, EVIDENCE_TEXT_MAX) ?? '';
  const url = normalizePostUrl(entry.url) ?? normalizeProfileUrl(entry.url) ?? null;
  if (text === '' && !url) return;
  const key = `${entry.type}|${text}|${url ?? ''}`;
  if (person.evidence.some((item) => `${item.type}|${item.text}|${item.url ?? ''}` === key)) {
    return;
  }
  person.evidence.push({ type: entry.type, text, url });
}

/**
 * 把帖子作者与评论者聚合成 people[]：
 *   { uid, profileUrl, name, evidence:[{type:'post'|'comment'|'profile',text,url}] }
 * 同一人按 profileUrl / uid / name 合并，证据去重后最多 5 条。
 */
export function buildPeople(posts, profileHint = null) {
  const index = new Map();
  const people = [];

  const personFor = ({ uid, profileUrl, name }) => {
    const key = profileUrl || (uid ? `uid:${uid.toLowerCase()}` : null)
      || (name ? `name:${name.toLowerCase()}` : null);
    if (!key) return null;
    let person = index.get(key);
    if (!person) {
      person = {
        uid: uid ?? null,
        profileUrl: profileUrl ?? null,
        name: name ?? null,
        evidence: [],
      };
      index.set(key, person);
      people.push(person);
    } else {
      if (!person.uid && uid) person.uid = uid;
      if (!person.profileUrl && profileUrl) person.profileUrl = profileUrl;
      if (!person.name && name) person.name = name;
    }
    return person;
  };

  if (profileHint) {
    const profileUrl = normalizeProfileUrl(profileHint.profileUrl);
    const person = personFor({
      uid: profileHint.uid ?? usernameFromProfileUrl(profileUrl),
      profileUrl,
      name: stringOrNull(profileHint.name),
    });
    if (person) {
      if (profileHint.bio) {
        addEvidence(person, { type: 'profile', text: profileHint.bio, url: profileUrl });
      } else if (person.name) {
        addEvidence(person, { type: 'profile', text: person.name, url: profileUrl });
      }
    }
  }

  for (const post of Array.isArray(posts) ? posts : []) {
    const author = personFor({
      uid: post.authorUid,
      profileUrl: post.authorProfileUrl,
      name: post.authorName,
    });
    if (author) addEvidence(author, { type: 'post', text: post.text, url: post.url });

    for (const comment of Array.isArray(post.comments) ? post.comments : []) {
      const commenter = personFor({
        uid: comment.authorUid,
        profileUrl: comment.authorProfileUrl,
        name: comment.authorName,
      });
      if (commenter) {
        addEvidence(commenter, {
          type: 'comment',
          text: comment.text,
          url: comment.url ?? post.url,
        });
      }
    }
  }

  return people.filter((person) => person.evidence.length > 0);
}

function normalizeSkipped(skipped) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(skipped) ? skipped : []) {
    const item = raw && typeof raw === 'object' ? raw : {};
    const stage = stringOrNull(item.stage) ?? 'unknown';
    const target = stringOrNull(item.target);
    const reason = stringOrNull(item.reason);
    if (!reason) continue;
    const key = `${stage}|${target ?? ''}|${reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ stage, target, reason });
  }
  out.sort((a, b) => `${a.stage}|${a.target ?? ''}|${a.reason}`
    .localeCompare(`${b.stage}|${b.target ?? ''}|${b.reason}`));
  return out.slice(0, SKIPPED_MAX);
}

function normalizeTargetOutput(target) {
  if (!target || typeof target !== 'object') return null;
  return {
    kind: stringOrNull(target.kind),
    url: nonEmptyString(target.url) ? target.url : null,
    handle: stringOrNull(target.handle),
  };
}

/**
 * 统一报告组装（纯函数）：
 * normalize -> xDays 过滤 -> 按 URL 去重 -> limit 截断 -> people 聚合。
 * 0 条是有效结果（count=0），与失败（抛错）区分。
 */
export function finalizeCollect(input = {}) {
  const {
    site = SITE,
    accountRef = null,
    target = null,
    profileHint = null,
    posts = [],
    limit = LIMIT_DEFAULT,
    xDays = XDAYS_DEFAULT,
    includeComments = false,
    maxComments = COMMENT_LIMIT_DEFAULT,
    now = Date.now(),
  } = input;

  const maxItems = clamp(parseIntOr(limit, LIMIT_DEFAULT), LIMIT_MIN, LIMIT_MAX);
  const rawPosts = Array.isArray(posts) ? posts : [];
  const skipped = [];
  const seen = new Set();
  const kept = [];
  let duplicates = 0;
  let outsideWindow = 0;
  let timeUnknown = 0;

  for (const raw of rawPosts) {
    const post = normalizePost(raw, { includeComments, maxComments, now });
    if (!post.url && !post.text) {
      skipped.push({ stage: 'post', target: null, reason: 'empty_post' });
      continue;
    }
    if (isOutsideWindow(post.postedAt, xDays, now)) {
      outsideWindow += 1;
      skipped.push({ stage: 'post', target: post.url, reason: 'outside_window' });
      continue;
    }
    if (!post.postedAt) timeUnknown += 1;

    const key = post.url || `text:${post.authorUid ?? ''}|${post.text ?? ''}`;
    if (seen.has(key)) {
      duplicates += 1;
      skipped.push({ stage: 'post', target: post.url, reason: 'duplicate' });
      continue;
    }
    seen.add(key);
    kept.push(post);
  }

  const limited = kept.slice(0, maxItems);
  for (const post of kept.slice(maxItems)) {
    skipped.push({ stage: 'post', target: post.url, reason: 'limit_reached' });
  }

  let commentsRead = 0;
  for (const post of limited) commentsRead += (post.comments?.length ?? 0);

  const people = buildPeople(limited, profileHint);

  return {
    site,
    accountRef: accountRef ?? null,
    target: normalizeTargetOutput(target),
    profile: profileHint
      ? {
        name: stringOrNull(profileHint.name),
        bio: cleanText(profileHint.bio, EVIDENCE_TEXT_MAX),
        profileUrl: normalizeProfileUrl(profileHint.profileUrl),
      }
      : null,
    posts: limited,
    people,
    count: limited.length,
    peopleCount: people.length,
    skipped: normalizeSkipped(skipped),
    stats: {
      postsSeen: rawPosts.length,
      duplicates,
      outsideWindow,
      timeUnknown,
      commentsRead,
      limitReached: kept.length > limited.length,
    },
  };
}

/**
 * 参数归一：
 *   target          必填，个人主页 / 话题页
 *   limit           默认 20，范围 1–50
 *   xDays           默认 30，范围 1–365
 *   includeComments 默认 false
 *   maxComments     默认 10，范围 1–30
 *   headless        默认 true
 *   timeoutMs       默认 900000，范围 60000–1800000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const target = parseTarget(input.target);

  return {
    target,
    limit: clamp(parseIntOr(input.limit, LIMIT_DEFAULT), LIMIT_MIN, LIMIT_MAX),
    xDays: clamp(parseIntOr(input.xDays, XDAYS_DEFAULT), XDAYS_MIN, XDAYS_MAX),
    includeComments: asBoolean(input.includeComments, false, 'includeComments'),
    maxComments: clamp(
      parseIntOr(input.maxComments, COMMENT_LIMIT_DEFAULT),
      COMMENT_LIMIT_MIN,
      COMMENT_LIMIT_MAX,
    ),
    headless: asBoolean(input.headless, true, 'headless'),
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT), TIMEOUT_MIN, TIMEOUT_MAX),
    accountRef: asAccountRef(input.accountRef),
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

export { cleanText, stringOrNull };
