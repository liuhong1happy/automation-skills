// youtube.collect 的纯函数层：频道/视频 URL 校验、参数归一、视频/评论整形、
// xDays 窗口过滤、按 URL 去重与报告组装。
//
// 这里不 import 浏览器或 sidecar 内部模块，`node --test` 可以直接运行。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import path from 'node:path';

export const SITE = 'youtube.com';
export const DEFAULT_ACCOUNT_REF = 'youtube-main';

export const ALLOWED_HOSTS = Object.freeze([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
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

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const HANDLE = /^[A-Za-z0-9._-]{3,30}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{10,30}$/;
const CUSTOM_NAME = /^[A-Za-z0-9._-]{2,100}$/;
const CHANNEL_TABS = new Set(['videos', 'shorts', 'streams', 'playlists', 'about', 'featured', 'community']);

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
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

function channelFromSegments(segments) {
  const first = segments[0];
  if (!first) return null;

  if (first.startsWith('@')) {
    if (segments.length > 2) return null;
    const suffix = segments[1];
    if (suffix !== undefined && !CHANNEL_TABS.has(suffix)) return null;
    const handle = decodeSegment(first.slice(1));
    if (!handle || !HANDLE.test(handle)) return null;
    return {
      kind: 'handle',
      key: handle.toLowerCase(),
      url: `https://www.youtube.com/@${handle.toLowerCase()}`,
    };
  }

  if (first === 'channel') {
    if (segments.length < 2 || segments.length > 3) return null;
    if (segments.length === 3 && !CHANNEL_TABS.has(segments[2])) return null;
    const id = decodeSegment(segments[1]);
    if (!id || !CHANNEL_ID.test(id)) return null;
    return {
      kind: 'channel',
      key: id,
      url: `https://www.youtube.com/channel/${id}`,
    };
  }

  if (first === 'c' || first === 'user') {
    if (segments.length < 2 || segments.length > 3) return null;
    if (segments.length === 3 && !CHANNEL_TABS.has(segments[2])) return null;
    const name = decodeSegment(segments[1]);
    if (!name || !CUSTOM_NAME.test(name)) return null;
    return {
      kind: first,
      key: name.toLowerCase(),
      url: `https://www.youtube.com/${first}/${name.toLowerCase()}`,
    };
  }

  return null;
}

/** 视频 URL -> canonical watch URL；不是视频链接时返回 null。 */
export function normalizeVideoUrl(raw, base = 'https://www.youtube.com/') {
  if (!nonEmptyString(raw)) return null;
  let url;
  try {
    url = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.port !== '' && url.port !== '80' && url.port !== '443') return null;
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_HOST_SET.has(host)) return null;

  if (host === 'youtu.be') {
    const segments = url.pathname.split('/').filter(Boolean);
    const id = segments[0];
    if (!id || !VIDEO_ID.test(id)) return null;
    return `https://www.youtube.com/watch?v=${id}`;
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (url.pathname === '/watch' || url.pathname === '/watch/') {
    const id = url.searchParams.get('v');
    if (!id || !VIDEO_ID.test(id)) return null;
    return `https://www.youtube.com/watch?v=${id}`;
  }
  if (segments.length === 2 && segments[0] === 'shorts' && VIDEO_ID.test(segments[1])) {
    return `https://www.youtube.com/watch?v=${segments[1]}`;
  }
  return null;
}

export function videoIdFromUrl(raw) {
  const normalized = normalizeVideoUrl(raw);
  if (!normalized) return null;
  return normalized.split('v=')[1] ?? null;
}

/** 任意字符串 -> canonical 频道 URL；不是频道链接时返回 null。 */
export function normalizeChannelUrl(raw, base = 'https://www.youtube.com/') {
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
  if (url.hostname.toLowerCase() === 'youtu.be') return null;
  const channel = channelFromSegments(url.pathname.split('/').filter(Boolean));
  return channel ? channel.url : null;
}

export function channelKeyFromUrl(raw) {
  const normalized = normalizeChannelUrl(raw);
  if (!normalized) return null;
  const segments = new URL(normalized).pathname.split('/').filter(Boolean);
  if (segments[0]?.startsWith('@')) return segments[0].slice(1).toLowerCase();
  if (segments[0] === 'channel') return segments[1] ?? null;
  if (segments[0] === 'c' || segments[0] === 'user') return segments[1]?.toLowerCase() ?? null;
  return null;
}

export function dedupeVideoUrls(urls) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(urls) ? urls : []) {
    const normalized = normalizeVideoUrl(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * 解析采集目标。只接受两类地址：
 *   - 频道  https://www.youtube.com/@<handle>[/videos]、
 *           /channel/<UC...>、/c/<name>、/user/<name>
 *   - 视频  https://www.youtube.com/watch?v=<id>、/shorts/<id>、https://youtu.be/<id>
 * 主机白名单 youtube.com / www.youtube.com / m.youtube.com / youtu.be，必须 https。
 * @returns {{kind:'channel'|'video', url:string, handle:string, videosUrl?:string}}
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

  const videoUrl = normalizeVideoUrl(url.href);
  if (videoUrl) {
    const id = videoUrl.split('v=')[1];
    return { kind: 'video', handle: id, url: videoUrl };
  }

  if (url.hostname.toLowerCase() === 'youtu.be') {
    throw new InputError('url_not_allowed', `not a valid YouTube video id: ${url.pathname}`);
  }

  const channel = channelFromSegments(url.pathname.split('/').filter(Boolean));
  if (channel) {
    return {
      kind: 'channel',
      handle: channel.key,
      url: channel.url,
      videosUrl: `${channel.url}/videos`,
    };
  }

  throw new InputError(
    'url_not_allowed',
    'target must be a channel (https://www.youtube.com/@handle, /channel/<id>, /c/<name>, /user/<name>) '
      + 'or a video (https://www.youtube.com/watch?v=<id>)',
  );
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
 * 支持 ISO、`YYYY-M-D`、英文月份，以及 YouTube 的
 * "2 days ago" / "Streamed 3 years ago" / "Premiered Jan 5, 2024"。
 */
export function parsePostedAt(value, now = Date.now()) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return toIsoOrNull(new Date(value));
  }
  if (typeof value !== 'string') return null;

  let text = value.trim().replace(/\s+/g, ' ');
  if (text === '') return null;
  text = text.replace(/^(?:streamed|premiered|published|posted|started streaming)\s+/i, '');
  const lower = text.toLowerCase();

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

  const relative = lower.match(/^(?:about\s+)?(?:an?|one|\d+)\s*([a-z]+)(?:\s+ago)?$/)
    || lower.match(/^(\d+)\s*([smhdwy]|mo)\s*(?:ago)?$/);
  if (relative) {
    const amountText = lower.match(/^(?:about\s+)?(an?|one|\d+)/)?.[1]
      ?? lower.match(/^(\d+)/)?.[1]
      ?? '';
    const amount = amountText === 'a' || amountText === 'an' || amountText === 'one'
      ? 1
      : Number(amountText);
    const unitMs = UNIT_MS[relative[1]];
    if (Number.isFinite(amount) && amount >= 0 && unitMs) {
      return new Date(base - amount * unitMs).toISOString();
    }
  }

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

  const dayFirst = text.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})(?:\s+.*)?$/);
  if (dayFirst) {
    const day = Number(dayFirst[1]);
    const month = MONTHS[dayFirst[2].toLowerCase()];
    const year = Number(dayFirst[3]);
    if (month !== undefined && day >= 1 && day <= 31) {
      return toIsoOrNull(new Date(Date.UTC(year, month, day, 12, 0, 0)));
    }
  }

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
  const authorProfileUrl = normalizeChannelUrl(
    item.authorProfileUrl ?? item.channelUrl,
  );
  return {
    authorUid: stringOrNull(item.authorUid) ?? channelKeyFromUrl(authorProfileUrl),
    authorName: stringOrNull(item.authorName ?? item.author),
    authorProfileUrl,
    text: cleanText(item.text, COMMENT_TEXT_MAX),
    postedAt: cleanText(item.postedAt, 100),
    url: normalizeVideoUrl(item.videoUrl ?? item.url) ?? null,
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

  const authorProfileUrl = normalizeChannelUrl(
    item.authorProfileUrl ?? item.channelUrl,
  );
  const post = {
    url: normalizeVideoUrl(item.url),
    text: cleanText(item.text ?? item.title, POST_TEXT_MAX),
    postedAt: parsePostedAt(item.postedAt ?? item.publishedAt, now),
    authorUid: stringOrNull(item.authorUid) ?? channelKeyFromUrl(authorProfileUrl),
    authorName: stringOrNull(item.authorName ?? item.channelName),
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
  const url = normalizeVideoUrl(entry.url) ?? normalizeChannelUrl(entry.url) ?? null;
  if (text === '' && !url) return;
  const key = `${entry.type}|${text}|${url ?? ''}`;
  if (person.evidence.some((item) => `${item.type}|${item.text}|${item.url ?? ''}` === key)) {
    return;
  }
  person.evidence.push({ type: entry.type, text, url });
}

/** 频道作者 + 评论者聚合成 people[]，证据去重后最多 5 条。 */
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
    const profileUrl = normalizeChannelUrl(profileHint.profileUrl);
    const person = personFor({
      uid: profileHint.uid ?? channelKeyFromUrl(profileUrl),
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

/** 统一报告组装：normalize -> xDays -> 按 URL 去重 -> limit -> people。 */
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
      skipped.push({ stage: 'video', target: null, reason: 'empty_video' });
      continue;
    }
    if (isOutsideWindow(post.postedAt, xDays, now)) {
      outsideWindow += 1;
      skipped.push({ stage: 'video', target: post.url, reason: 'outside_window' });
      continue;
    }
    if (!post.postedAt) timeUnknown += 1;

    const key = post.url || `text:${post.authorUid ?? ''}|${post.text ?? ''}`;
    if (seen.has(key)) {
      duplicates += 1;
      skipped.push({ stage: 'video', target: post.url, reason: 'duplicate' });
      continue;
    }
    seen.add(key);
    kept.push(post);
  }

  const limited = kept.slice(0, maxItems);
  for (const post of kept.slice(maxItems)) {
    skipped.push({ stage: 'video', target: post.url, reason: 'limit_reached' });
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
        profileUrl: normalizeChannelUrl(profileHint.profileUrl),
      }
      : null,
    posts: limited,
    people,
    items: buildMarketItems(limited, { site: MARKET_SITE, titleFromText: true }),
    replies: buildMarketReplies(limited, { site: MARKET_SITE }),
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
 *   target          必填，频道 / 视频
 *   limit           默认 20，范围 1–50
 *   xDays           默认 30，范围 1–365
 *   includeComments 默认 false（仅 target=video 时读取评论）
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

// ---------------------------------------------------------------------------
// 统一市场信号映射（v0.3.1 ops.market_signal）：在保留既有输出字段的同时，
// 追加 items[]（帖子/视频 → 车辆与意向线索，低置信度标注）与 replies[]（评论）。
// ---------------------------------------------------------------------------

const MARKET_SITE = 'youtube';
const MARKET_BRANDS = [
  ['Toyota', ['toyota']], ['Lexus', ['lexus']], ['Honda', ['honda']],
  ['Mercedes-Benz', ['mercedes-benz', 'mercedes benz', 'mercedes', 'benz', 'merc']],
  ['BMW', ['bmw']], ['Audi', ['audi']], ['Volkswagen', ['volkswagen', 'vw']],
  ['Ford', ['ford']], ['Nissan', ['nissan']], ['Hyundai', ['hyundai']], ['Kia', ['kia']],
  ['Peugeot', ['peugeot']], ['Mitsubishi', ['mitsubishi']], ['Chevrolet', ['chevrolet', 'chevy']],
  ['Land Rover', ['land rover', 'landrover', 'range rover', 'rangerover']], ['Jeep', ['jeep']],
  ['Mazda', ['mazda']], ['Subaru', ['subaru']], ['Isuzu', ['isuzu']], ['Suzuki', ['suzuki']],
  ['Renault', ['renault']], ['Dacia', ['dacia']], ['Citroen', ['citroen', 'citroën']],
  ['Volvo', ['volvo']], ['Porsche', ['porsche']], ['Tesla', ['tesla']], ['GMC', ['gmc']],
  ['Dodge', ['dodge']], ['Chery', ['chery']], ['Geely', ['geely']], ['BYD', ['byd']],
  ['MG', ['mg']], ['Haval', ['haval']], ['Great Wall', ['great wall', 'gwm']],
  ['Changan', ['changan']], ['Jetour', ['jetour']], ['GAC', ['gac']], ['JAC', ['jac']],
  ['Foton', ['foton']], ['Sinotruk', ['sinotruk', 'howo']], ['Shacman', ['shacman']],
  ['Zeekr', ['zeekr']], ['XPeng', ['xpeng']], ['NIO', ['nio']],
];
const MARKET_MODEL_STOP = new Set([
  'for', 'sale', 'selling', 'sell', 'buy', 'buying', 'wanted', 'want', 'need', 'needed', 'urgent',
  'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap', 'clean', 'neat',
  'registered', 'tokunbo', 'foreign', 'nigerian', 'accident', 'free', 'direct', 'owner', 'with',
  'and', 'in', 'at', 'on', 'to', 'from', 'of', 'the', 'a', 'an', 'only', 'full', 'low', 'mileage',
  'automatic', 'manual', 'petrol', 'diesel', 'leather', 'papers', 'duty', 'cleared', 'car', 'cars',
  'vehicle', 'vehicles', 'suv', 'sedan', 'available', 'now', 'new', 'used', 'black', 'white',
  'silver', 'grey', 'gray', 'red', 'blue', 'green', 'yellow', 'brown', 'gold', 'orange', 'beige',
  'like', 'brand', 'very', 'hot', 'fresh', 'bank', 'loan', 'request', 'bulk', 'wholesale',
]);

function marketEscape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 从社交文案启发式解析 { brand, model, year }，不确定返回 null。 */
export function parseMarketVehicleFields(text) {
  const out = { brand: null, model: null, year: null };
  if (typeof text !== 'string' || text.trim() === '') return out;
  const clean = text.replace(/\s+/g, ' ').trim();
  const yearRe = /\b(19[7-9]\d|20[0-2]\d)\b/g;
  let ym;
  while ((ym = yearRe.exec(clean)) !== null) {
    const after = clean.slice(ym.index + ym[0].length, ym.index + ym[0].length + 8).toLowerCase();
    const before = ym.index > 0 ? clean[ym.index - 1] : '';
    if (before === '.' || before === ',' || before === '₦') continue;
    if (/^\s*(cc|km|kms|miles?|mi|hp|kw|litres?|liters?|l\b|m\b)\b/.test(after)) continue;
    if (Number(ym[0]) <= 2027) { out.year = Number(ym[0]); break; }
  }
  const lower = clean.toLowerCase();
  let best = null;
  for (const [brand, aliases] of MARKET_BRANDS) {
    for (const alias of aliases) {
      const re = new RegExp(`(^|[^a-z0-9])${marketEscape(alias)}(?![a-z0-9])`, 'i');
      const match = re.exec(lower);
      if (!match) continue;
      const index = match.index + match[1].length;
      if (!best || index < best.index || (index === best.index && alias.length > best.alias.length)) {
        best = { brand, index, alias };
      }
    }
  }
  if (!best) return out;
  out.brand = best.brand;
  let rest = clean.slice(best.index + best.alias.length).replace(/^[\s\-–—:.,]+/, '');
  rest = rest.split(/\s+[|–—]\s+|[|,;()[\]{}!?\n]/)[0] || '';
  const tokens = [];
  for (const rawToken of rest.split(/\s+/).filter(Boolean)) {
    const token = rawToken.replace(/^[-–—:]+|[-–—:]+$/g, '');
    if (token === '') continue;
    const lowered = token.toLowerCase().replace(/[.]+$/, '');
    if (MARKET_MODEL_STOP.has(lowered)) break;
    if (/^(19[7-9]\d|20[0-2]\d)$/.test(token)) continue;
    if (/^\d+(?:\.\d+)?(?:k|m)$/i.test(token)) break;
    if (!/[a-z0-9]/i.test(token)) break;
    tokens.push(token);
    if (tokens.length >= 3) break;
  }
  if (tokens.length > 0) out.model = tokens.join(' ');
  return out;
}

const MARKET_CURRENCY_TOKENS = [
  ['NGN', /₦|\bngn\b|\bnaira\b/i], ['LRD', /\blrd\b|l\$/i], ['GMD', /\bgmd\b|\bdalasis?\b/i],
  ['AOA', /\baoa\b|\bkz\b|\bkwanzas?\b/i], ['CDF', /\bcdf\b|\bfc\b|\bfrancs?\s+congolais\b/i],
  ['XOF', /\bxof\b/i], ['XAF', /\bxaf\b/i], ['EUR', /€|\beur\b|\beuros?\b/i],
  ['GBP', /£|\bgbp\b|\bpounds?\b/i], ['USD', /\busd\b|\bus\s?\$|\$|\bdollars?\b/i],
];
const MARKET_MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, b: 1e9 });

/** 解析价格文本为 { amount, currency }（多币种/千分位/缩写倍数）。 */
export function parseMarketPriceText(raw, defaultCurrency = null) {
  if (raw === null || raw === undefined) return { amount: null, currency: null };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { amount: null, currency: null };
    return { amount: Math.round(raw), currency: defaultCurrency };
  }
  if (typeof raw !== 'string') return { amount: null, currency: null };
  const text = raw.trim();
  if (text === '') return { amount: null, currency: null };
  const lower = text.toLowerCase();
  let currency = null;
  for (const [cur, re] of MARKET_CURRENCY_TOKENS) {
    if (re.test(lower)) { currency = cur; break; }
  }
  if (!currency && /\bfcfa\b|\bcfa\b/i.test(lower)) currency = ['XAF', 'XOF'].includes(defaultCurrency) ? defaultCurrency : 'XOF';
  if (!currency) currency = defaultCurrency;
  const cleaned = lower
    .replace(/₦|naira|ngn|gmd|dalasis?|lrd|\bl\s?\$|aoa|\bkz\b|kwanzas?|cdf|fcfa|cfa|\bfc\b|xof|xaf|usd|\bus\s?\$|\$|dollars?|€|\beur\b|euros?|£|\bgbp\b|pounds?/g, ' ')
    .replace(/\bmilliards?\b|\bbillions?\b/g, 'b')
    .replace(/\bmillions?\b|\bmilh(?:ão|ões|ao|oes)\b/g, 'm')
    .replace(/\bmille\b|\bthousand\b|\bmil\b/g, 'k');
  const match = cleaned.match(/\d[\d\s.,]*\s*(?:[kmb]\b)?/);
  if (!match) return { amount: null, currency };
  let token = match[0].trim();
  let multiplier = 1;
  const mult = token.match(/([kmb])\s*$/);
  if (mult) { multiplier = MARKET_MULTIPLIERS[mult[1]]; token = token.slice(0, mult.index).trim(); }
  token = token.replace(/\s+/g, '').replace(/[.,]+$/, '');
  if (token === '' || !/\d/.test(token)) return { amount: null, currency };
  const hasComma = token.includes(',');
  const hasDot = token.includes('.');
  let normalized;
  if (hasComma && hasDot) {
    normalized = token.lastIndexOf(',') > token.lastIndexOf('.')
      ? token.replace(/\./g, '').replace(/,/g, '.')
      : token.replace(/,/g, '');
  } else if (hasComma) {
    normalized = /^\d{1,3}(,\d{3})+$/.test(token) || !/^\d+,\d{1,2}$/.test(token)
      ? token.replace(/,/g, '') : token.replace(',', '.');
  } else if (hasDot) {
    normalized = /^\d{1,3}(\.\d{3})+$/.test(token) ? token.replace(/\./g, '') : token;
  } else {
    normalized = token;
  }
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return { amount: null, currency };
  return { amount: Math.round(value * multiplier), currency };
}

/** 从文案里找价格（优先带币种符号/price 关键字/千分位或缩写倍数，避免把年款当价格）。 */
export function extractMarketPrice(raw, defaultCurrency = null) {
  if (typeof raw !== 'string' || raw.trim() === '') return { amount: null, currency: null };
  const text = raw.replace(/\s+/g, ' ');
  const cur = '(?:₦|NGN|Naira|GMD|Dalasis?|LRD|L\\$|AOA|Kz|Kwanza(?:s)?|XOF|XAF|FCFA|CFA|CDF|FC|USD|US\\$|\\$|EUR|€|GBP|£)';
  const num = '(\\d[\\d.,]*(?:\\s*(?:[kKmMbB]|million|mille|milliard|billion)\\b)?)';
  for (const re of [new RegExp(`${cur}\\s*${num}`, 'i'), new RegExp(`${num}\\s*${cur}`, 'i')]) {
    const match = text.match(re);
    if (!match) continue;
    const parsed = parseMarketPriceText(match[0], defaultCurrency);
    if (parsed.amount !== null) return parsed;
  }
  const keyword = text.match(/(?:price|prix|pre[çc]o|cost|asking)\s*[:\-]?\s*(\d[\d\s.,]*(?:\s*(?:[kKmMbB]|million|thousand|mille)\b)?)/i);
  if (keyword) {
    const parsed = parseMarketPriceText(keyword[1], defaultCurrency);
    if (parsed.amount !== null) return parsed;
  }
  const grouped = text.match(/\b(\d+(?:[.,]\d{3})+(?:[.,]\d{1,2})?)\b/);
  if (grouped) {
    const parsed = parseMarketPriceText(grouped[1], defaultCurrency);
    if (parsed.amount !== null && parsed.amount >= 100) return parsed;
  }
  const abbreviated = text.match(/\b(\d+(?:\.\d+)?\s*(?:[kKmM]|million|thousand)\b)/);
  if (abbreviated) {
    const parsed = parseMarketPriceText(abbreviated[1], defaultCurrency);
    if (parsed.amount !== null) return parsed;
  }
  return { amount: null, currency: null };
}

export function detectMarketCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\b(brand[\s-]?new|neuf|neuve|novo|nova|zero[\s-]?km)\b/i.test(text)) return 'new';
  if (/\b(used|occasion|tokunbo|foreign\s+used|nigerian\s+used|second[\s-]?hand|usado|seminovo)\b/i.test(text)) return 'used';
  return null;
}

const MARKET_PROCUREMENT_RE = /\b(bulk|wholesale|wholesaler|procurement|procure|tender|fleet\s+order|container\s+order|large\s+quantit(?:y|ies)|in\s+quantit(?:y|ies)|sourcing|en\s+gros|grosso|atacado)\b|\b(?:need|needed|want|wanted|looking\s+for|seeking|request(?:ing)?)\b[^.!?\n]{0,40}\b(?:\d+\s*(?:units?|cars?|vehicles?|pieces?)|units?|quantity|bulk|wholesale|suppliers?|containers?)\b|\b(?:\d+\s*)?(?:units?|pieces?|quantity)\b[^.!?\n]{0,25}\b(?:needed|wanted|required)\b|\b(?:supplier|suppliers|supply)\b[^.!?\n]{0,20}\b(?:needed|wanted|required|seeking|looking)\b|\b(?:import|importer|importing|importation)\b[^.!?\n]{0,25}\b(?:request|needed|wanted|looking|want|need)\b|\b(?:need|want|looking|seeking|request)\b[^.!?\n]{0,25}\b(?:import|importer|importing|importation)\b/i;
const MARKET_BUY_RE = /\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|look\s+for|in\s+need\s+of|need(?:ed|s)?|seeking|request(?:ing|ed)?|searching\s+for|who\s+has|anyone\s+selling|on\s+the\s+lookout|urgent(?:ly)?\s+need)\b|\b(recherche|achat|ach(?:e|è)te|acheter|cherche|besoin\s+de|demande)\b|\b(procura|comprar|preciso\s+de|busco|necesito|compro)\b/i;
const MARKET_SELL_RE = /\b(for\s+sale|on\s+sale|selling|available\s+for|price|à\s+vendre|a\s+vendre|vends?|venda|vende-se|venta)\b|₦|\bngn\b|\bgmd\b|\blrd\b|\bkz\b|\bfcfa\b|\bcdf\b|\busd\b|\$/i;
const MARKET_PRICE_ASK_RE = /\b(how\s+much|what(?:'s|\s+is)?\s+(?:the\s+|your\s+)?(?:last\s+|final\s+|asking\s+)?price|last\s+price|final\s+price|best\s+price|asking\s+price|price\s+(?:please|pls|plz|abeg)|pm\s+price|dm\s+price)\b|\bprice\s*\?|\bprice\b[^.!?\n]{0,15}\?|\?[^.!?\n]{0,15}\bprice\b|\b(combien|quel\s+est\s+le\s+prix|dernier\s+prix|prix\s*\?)\b|\b(quanto\s+custa|qual\s+o\s+pre[çc]o|pre[çc]o\s*\?)\b/i;

function marketCleanIntent(text) {
  return String(text)
    .replace(/\bno need\b|\bneeds? nothing\b|\bnot needed\b/gi, ' ')
    .replace(/\bneed(?:s|ed)?\s+(?:urgent\s+)?(?:sale|selling|money|cash)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 社交文案意图（低置信度标注）：默认 sell 0.4，明确卖车 0.68，buy 0.7，procurement 0.72。 */
export function inferMarketRelation(text, options = {}) {
  const defaultType = options.defaultType ?? 'sell';
  if (typeof text !== 'string' || text.trim() === '') return { relationType: defaultType, confidence: 0.4 };
  const cleaned = marketCleanIntent(text);
  if (MARKET_PROCUREMENT_RE.test(cleaned)) return { relationType: 'procurement', confidence: 0.72 };
  if (MARKET_BUY_RE.test(cleaned)) return { relationType: 'buy', confidence: 0.7 };
  if (MARKET_SELL_RE.test(cleaned)) return { relationType: 'sell', confidence: 0.68 };
  return { relationType: defaultType, confidence: 0.4 };
}

/** 评论意图：询价 price_ask 0.75 > procurement 0.68 > buy 0.65 > sell 0.4。 */
export function inferMarketReplyRelation(text) {
  if (typeof text !== 'string' || text.trim() === '') return { relationType: 'sell', confidence: 0.4 };
  const cleaned = marketCleanIntent(text);
  if (MARKET_PRICE_ASK_RE.test(cleaned)) return { relationType: 'price_ask', confidence: 0.75 };
  if (MARKET_PROCUREMENT_RE.test(cleaned)) return { relationType: 'procurement', confidence: 0.68 };
  if (MARKET_BUY_RE.test(cleaned)) return { relationType: 'buy', confidence: 0.65 };
  return { relationType: 'sell', confidence: 0.4 };
}

export function buildMarketItems(posts, options = {}) {
  const site = options.site ?? MARKET_SITE;
  const sourceType = options.sourceType ?? 'video';
  const titleFromText = Boolean(options.titleFromText);
  const out = [];
  for (const post of Array.isArray(posts) ? posts : []) {
    if (!post || typeof post !== 'object') continue;
    const text = typeof post.text === 'string' ? post.text : '';
    if (!text && !post.url) continue;
    const vehicle = parseMarketVehicleFields(text);
    const price = extractMarketPrice(text, null);
    const relation = inferMarketRelation(text);
    out.push({
      site,
      sourceType,
      url: post.url ?? null,
      postedAt: post.postedAt ?? null,
      authorName: post.authorName ?? post.authorUid ?? null,
      authorUrl: post.authorProfileUrl ?? null,
      countryCode: null,
      language: null,
      text,
      title: titleFromText ? (text || null) : null,
      brand: vehicle.brand,
      model: vehicle.model,
      year: vehicle.year,
      price: price.amount,
      currency: price.amount === null ? null : price.currency,
      condition: detectMarketCondition(text),
      relationType: relation.relationType,
      confidence: relation.confidence,
      evidenceUrl: post.url ?? null,
      raw: {
        authorUid: post.authorUid ?? null,
      },
    });
  }
  return out;
}

export function buildMarketReplies(posts, options = {}) {
  const site = options.site ?? MARKET_SITE;
  const out = [];
  for (const post of Array.isArray(posts) ? posts : []) {
    if (!post || typeof post !== 'object') continue;
    for (const comment of Array.isArray(post.comments) ? post.comments : []) {
      if (!comment || typeof comment !== 'object') continue;
      const text = typeof comment.text === 'string' ? comment.text : '';
      if (!text && !comment.authorName && !comment.authorUid) continue;
      const relation = inferMarketReplyRelation(text);
      const commentUrl = comment.url ?? post.url ?? null;
      out.push({
        site,
        sourceType: 'comment',
        postUrl: post.url ?? null,
        url: commentUrl,
        authorName: comment.authorName ?? comment.authorUid ?? null,
        authorUrl: comment.authorProfileUrl ?? null,
        text,
        postedAt: parsePostedAt(comment.postedAt),
        relationType: relation.relationType,
        confidence: relation.confidence,
        evidenceUrl: commentUrl,
        raw: {
          authorUid: comment.authorUid ?? null,
        },
      });
    }
  }
  return out;
}
