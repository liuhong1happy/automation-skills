// social.photo_publish 的纯函数层：平台/图片/文案校验、dryRun 门控与结果整形。
// 不启动浏览器，不读写文件，可在 `node --test` 中直接单测。

import path from 'node:path';

export const SKILL_ID = 'social.photo_publish';
export const PLATFORMS = Object.freeze(['instagram_feed']);
export const DEFAULT_ACCOUNT_REF = 'instagram-main';
export const TIMEOUT_DEFAULT = 300000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 900000;
export const IMAGE_MIN = 1;
export const IMAGE_MAX = 10;
export const CAPTION_MAX = 2200;
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const IMAGE_EXTENSIONS = Object.freeze(new Set(['.jpg', '.jpeg', '.png', '.webp']));
export const RESULT_STATUSES = Object.freeze(['dry_run', 'published', 'post_unknown', 'need_human']);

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

function urlNotAllowed(message) {
  return new InputError('url_not_allowed', message);
}

export function platformIds() {
  return [...PLATFORMS];
}

/** 平台名只接受 manifest 里的枚举，未知值直接拒绝。 */
export function normalizePlatform(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`platform is required (${PLATFORMS.join(' / ')})`);
  }
  const platform = value.trim();
  if (!PLATFORMS.includes(platform)) {
    throw invalid(`platform must be one of ${PLATFORMS.join(' / ')}`);
  }
  return platform;
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asInteger(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(n)) throw invalid(`${name} must be an integer`);
  return n;
}

function asAbsolutePath(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`${name} must be a non-empty absolute path`);
  }
  const raw = value.trim();
  if (raw.includes('\u0000')) throw invalid(`${name} must not contain NUL`);
  if (!path.isAbsolute(raw)) throw invalid(`${name} must be an absolute path`);
  return path.normalize(raw);
}

function asOptionalAbsolutePath(value, name) {
  if (value === undefined || value === null || value === '') return null;
  return asAbsolutePath(value, name);
}

/**
 * 1–10 张图片，去重后按原顺序保留。
 *
 * 两种来源都接受：
 *   - 本地绝对路径（jpg/jpeg/png/webp）；
 *   - https 公网地址（平台任务里车辆图片都是 CDN URL，执行时再下载）。
 */
export function normalizeImages(value) {
  const list = typeof value === 'string'
    ? value.split(',').map((item) => item.trim()).filter(Boolean)
    : value;
  if (!Array.isArray(list)) throw invalid('images must be an array of absolute paths or https URLs');
  if (list.length < IMAGE_MIN) throw invalid(`images requires at least ${IMAGE_MIN} file`);
  if (list.length > IMAGE_MAX) throw invalid(`images accepts at most ${IMAGE_MAX} files`);

  const seen = new Set();
  const images = [];
  for (const item of list) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw invalid('images[] must be a non-empty string');
    }
    const raw = item.trim();
    if (/^https:\/\//i.test(raw)) {
      let url;
      try {
        url = new URL(raw);
      } catch {
        throw invalid(`images[] is not a valid URL: ${raw}`);
      }
      if (url.username || url.password) throw invalid('images[] must not contain credentials');
      if (seen.has(url.href)) continue;
      seen.add(url.href);
      images.push(url.href);
      continue;
    }
    if (/^http:\/\//i.test(raw)) throw invalid('images[] must use https');
    const imagePath = asAbsolutePath(raw, 'images[]');
    const ext = path.extname(imagePath).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) {
      throw invalid(`images[] must be one of ${[...IMAGE_EXTENSIONS].join(' ')}`);
    }
    if (seen.has(imagePath)) continue;
    seen.add(imagePath);
    images.push(imagePath);
  }
  return images;
}

/** 是否是 https 图片地址（相对本地绝对路径）。 */
export function isRemoteImage(value) {
  return typeof value === 'string' && /^https:\/\//i.test(value);
}

/** 字符数按 code point 计算，emoji 不会被算成两个字符。 */
export function captionLength(value) {
  return [...String(value ?? '')].length;
}

export function normalizeCaption(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid('caption must be a string');
  const caption = value.trim();
  if (captionLength(caption) > CAPTION_MAX) {
    throw invalid(`caption must be at most ${CAPTION_MAX} characters`);
  }
  return caption;
}

export function normalizeAccountRef(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_ACCOUNT_REF;
  if (typeof value !== 'string' || !ACCOUNT_REF_PATTERN.test(value.trim())) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128 chars)');
  }
  return value.trim();
}

export function normalizeSourceUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw urlNotAllowed('sourceUrl must be a string');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw urlNotAllowed('sourceUrl is not a valid URL');
  }
  if (url.protocol !== 'https:') throw urlNotAllowed('sourceUrl must use https');
  if (url.username || url.password) throw urlNotAllowed('sourceUrl must not contain credentials');
  return url.href;
}

/** dryRun 默认 true；只有显式 false 才允许提交。 */
export function shouldPublish(dryRun) {
  return dryRun === false;
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const platform = normalizePlatform(input.platform);
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  return {
    platform,
    images: normalizeImages(input.images),
    caption: normalizeCaption(input.caption),
    accountRef: normalizeAccountRef(input.accountRef),
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    sourceUrl: normalizeSourceUrl(input.sourceUrl),
    timeoutMs,
    profileDir: asOptionalAbsolutePath(input.profileDir, 'profileDir'),
    artifactDir: asOptionalAbsolutePath(input.artifactDir, 'artifactDir'),
  };
}

/**
 * 结果固定形状。dryRun 只带预览截图；发布成功才带 postUrl/verifiedBy。
 */
export function buildPublishResult({
  platform,
  dryRun,
  status,
  imageCount,
  captionLength: length,
  previewPath,
  postUrl,
  verifiedBy,
} = {}) {
  if (!PLATFORMS.includes(platform)) throw invalid(`unknown platform: ${platform}`);
  if (!RESULT_STATUSES.includes(status)) throw invalid(`unknown result status: ${status}`);
  const result = {
    platform,
    dryRun: Boolean(dryRun),
    status,
    imageCount: Math.max(0, Math.round(Number(imageCount) || 0)),
    captionLength: Math.max(0, Math.round(Number(length) || 0)),
  };
  if (typeof previewPath === 'string' && previewPath !== '') result.previewPath = previewPath;
  if (typeof postUrl === 'string' && postUrl !== '') result.postUrl = postUrl;
  if (typeof verifiedBy === 'string' && verifiedBy !== '') result.verifiedBy = verifiedBy;
  return result;
}

/** 点击发布之后的结果分类。未知一律 post_unknown，绝不退回 post_failed。 */
export function classifyOutcome({ dryRun = false, clicked = false, postUrl = null, successSignal = null } = {}) {
  if (!clicked) return dryRun ? 'dry_run' : 'not_clicked';
  if ((typeof postUrl === 'string' && postUrl !== '') || successSignal) return 'published';
  return 'post_unknown';
}

function parseHttpUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return url;
}

/** 成功页 URL 是否属于帖子/Reel。 */
export function isPostUrl(raw) {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  if (host !== 'instagram.com' && host !== 'www.instagram.com') return false;
  const pathname = url.pathname.replace(/\/+$/, '');
  return /^\/(?:p|reel|reels)\/[^/]+/.test(pathname);
}

export function cleanPostUrl(raw) {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** 登录墙判断（path 级）；body/密码框判断在 execute 里补。 */
export function isLoginPath(pathname) {
  if (typeof pathname !== 'string') return false;
  return /^\/(?:accounts\/login|accounts\/emailsignup|challenge|checkpoint|codeentry)(?:[/?#]|$)/i
    .test(pathname);
}

const LOGIN_TEXT = [/log in to instagram/i, /登录 instagram/i, /登录以继续/i];
const SUCCESS_TEXT = [/post (?:has been |was )?shared/i, /reel (?:has been |was )?shared/i, /已分享/];

export function matchesLoginText(text) {
  if (typeof text !== 'string') return false;
  return LOGIN_TEXT.some((pattern) => pattern.test(text));
}

export function matchesSuccessText(text) {
  if (typeof text !== 'string') return false;
  return SUCCESS_TEXT.some((pattern) => pattern.test(text));
}
