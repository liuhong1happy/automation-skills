// social.video_publish 的纯函数层：平台校验、路径/文案校验、dryRun 门控与结果整形。
// 不启动浏览器，不读写文件，可在 `node --test` 中直接单测。

import os from 'node:os';
import path from 'node:path';

import { PLATFORMS, PLATFORM_IDS } from './platforms/index.mjs';

export const SKILL_ID = 'social.video_publish';
// 运营终端的持久 profile 是同一个 facebook-main（已登录 facebook / tiktok /
// instagram / youtube），各平台默认都用它；需要分开登录时可显式传自定义 accountRef。
export const DEFAULT_ACCOUNT_REFS = Object.freeze({
  facebook_reels: 'facebook-main',
  tiktok: 'facebook-main',
  instagram_reels: 'facebook-main',
  youtube: 'facebook-main',
});
export const VISIBILITIES = Object.freeze(['public', 'unlisted', 'private']);
export const DEFAULT_ACCOUNT_REF = DEFAULT_ACCOUNT_REFS.facebook_reels;
export const TIMEOUT_DEFAULT = 300000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 900000;
export const CAPTION_MAX = 2200;
export const VIDEO_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const COVER_MAX_BYTES = 20 * 1024 * 1024;
export const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const COVER_EXTENSIONS = Object.freeze(new Set(['.jpg', '.jpeg', '.png', '.webp']));
export const RESULT_STATUSES = Object.freeze(['dry_run', 'published', 'post_unknown', 'need_human']);

const HOSTS = Object.freeze({
  facebook_reels: new Set(['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com']),
  tiktok: new Set(['tiktok.com', 'www.tiktok.com']),
  instagram_reels: new Set(['instagram.com', 'www.instagram.com']),
  youtube: new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']),
});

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
  return [...PLATFORM_IDS];
}

export function platformMeta(platform) {
  const config = PLATFORMS[platform];
  if (!config) return null;
  return {
    id: config.id,
    label: config.label,
    captionMax: config.captionMax,
    uploadUrl: config.uploadUrl,
  };
}

export function captionLimit(platform) {
  const config = PLATFORMS[platform];
  if (!config) throw invalid(`unknown platform: ${platform}`);
  return config.captionMax;
}

/** 平台名只接受 manifest 里的三个枚举，未知值直接拒绝。 */
export function normalizePlatform(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`platform is required (${PLATFORM_IDS.join(' / ')})`);
  }
  const platform = value.trim();
  if (!PLATFORMS[platform]) {
    throw invalid(`platform must be one of ${PLATFORM_IDS.join(' / ')}`);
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

export function validateVideoPath(value, platform) {
  const config = PLATFORMS[platform];
  if (!config) throw invalid(`unknown platform: ${platform}`);
  const videoPath = asAbsolutePath(value, 'videoPath');
  const ext = path.extname(videoPath).toLowerCase();
  if (!config.videoExtensions.includes(ext)) {
    throw invalid(`videoPath must be one of ${config.videoExtensions.join(' ')}`);
  }
  return videoPath;
}

export function validateCoverPath(value) {
  if (value === undefined || value === null || value === '') return null;
  const coverPath = asAbsolutePath(value, 'coverPath');
  if (!COVER_EXTENSIONS.has(path.extname(coverPath).toLowerCase())) {
    throw invalid(`coverPath must be one of ${[...COVER_EXTENSIONS].join(' ')}`);
  }
  return coverPath;
}

/** 字符数按 code point 计算，emoji 不会被算成两个字符。 */
export function captionLength(value) {
  return [...String(value ?? '')].length;
}

export function normalizeCaption(value, platform) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid('caption must be a string');
  const caption = value.trim();
  const limit = captionLimit(platform);
  if (captionLength(caption) > limit) {
    throw invalid(`caption must be at most ${limit} characters for ${platform}`);
  }
  return caption;
}

/**
 * accountRef 按平台取默认值，并拒绝把另一个平台的默认 profile 用错：
 * TikTok 用 facebook-main 只会打开一个未登录的 profile，应该明确报参数错误。
 */
/**
 * runner 会按 manifest 顶层的 accountRef 注入 profileDir（例如三个平台都是
 * facebook-main）。当调用方没有显式传 accountRef 时，如果注入目录是另一个平台的
 * 默认 profile，就用本平台默认值覆盖；自定义 profile 名则保留。
 */
export function resolveEffectiveAccountRef({ accountRef, profileDir, explicitAccountRef } = {}) {
  if (!profileDir || explicitAccountRef) return accountRef;
  return path.basename(profileDir) || accountRef;
}

export function normalizeAccountRef(value, platform) {
  const fallback = DEFAULT_ACCOUNT_REFS[platform];
  if (!fallback) throw invalid(`unknown platform: ${platform}`);
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !ACCOUNT_REF_PATTERN.test(value.trim())) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128 chars)');
  }
  const accountRef = value.trim();
  for (const [otherPlatform, otherRef] of Object.entries(DEFAULT_ACCOUNT_REFS)) {
    // 三个平台共用同一个默认 profile（facebook-main）时不冲突；
    // 只有“另一个平台独有”的默认 profile 才拒绝。
    if (otherPlatform !== platform && otherRef === accountRef && otherRef !== fallback) {
      throw invalid(
        `accountRef ${accountRef} belongs to ${otherPlatform}; `
          + `use ${fallback} for ${platform} or a custom ref`,
      );
    }
  }
  return accountRef;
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

/** 可见性目前只对 YouTube 生效；其它平台传了就是参数错误，避免误以为改到了隐私。 */
export function normalizeVisibility(value, platform) {
  if (value === undefined || value === null || value === '') return 'public';
  if (typeof value !== 'string') throw invalid('visibility must be a string');
  const visibility = value.trim().toLowerCase();
  if (!VISIBILITIES.includes(visibility)) {
    throw invalid(`visibility must be one of ${VISIBILITIES.join(' / ')}`);
  }
  if (platform !== 'youtube') {
    throw invalid(`visibility is only supported for youtube, not ${platform}`);
  }
  return visibility;
}

/** child 是否等于 parent 或位于 parent 目录内（两者都先 resolve）。 */
export function isPathInside(child, parent) {
  if (typeof child !== 'string' || typeof parent !== 'string' || !child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 运营终端 artifact 根目录：$OPS_HOME/artifacts（默认 ~/.ops/artifacts）。 */
export function opsArtifactsDir({ env = process.env, home = os.homedir() } = {}) {
  const opsHome = (env.OPS_HOME && env.OPS_HOME.trim()) || path.join(home, '.ops');
  return path.join(opsHome, 'artifacts');
}

/**
 * 发布成功后是否允许删除本地视频：只删 artifact 目录内（runner 注入的 artifactDir
 * 或 $OPS_HOME/artifacts 之下）的文件，避免误删用户传入的其它路径。
 */
export function shouldDeletePublishedVideo(videoPath, { artifactDir, env = process.env, home = os.homedir() } = {}) {
  if (typeof videoPath !== 'string' || !path.isAbsolute(videoPath)) return false;
  if (artifactDir && isPathInside(videoPath, artifactDir)) return true;
  return isPathInside(videoPath, opsArtifactsDir({ env, home }));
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
    videoPath: validateVideoPath(input.videoPath, platform),
    coverPath: validateCoverPath(input.coverPath),
    caption: normalizeCaption(input.caption, platform),
    accountRef: normalizeAccountRef(input.accountRef, platform),
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    visibility: normalizeVisibility(input.visibility, platform),
    sourceUrl: normalizeSourceUrl(input.sourceUrl),
    deleteVideoAfterPublish: asBoolean(input.deleteVideoAfterPublish, true, 'deleteVideoAfterPublish'),
    blockChineseVideo: asBoolean(input.blockChineseVideo, true, 'blockChineseVideo'),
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
  videoPath,
  captionLength: length,
  previewPath,
  postUrl,
  verifiedBy,
  coverPath,
  visibility,
  videoDeleted,
} = {}) {
  if (!PLATFORMS[platform]) throw invalid(`unknown platform: ${platform}`);
  if (!RESULT_STATUSES.includes(status)) throw invalid(`unknown result status: ${status}`);
  const result = {
    platform,
    dryRun: Boolean(dryRun),
    status,
    videoPath,
    captionLength: Math.max(0, Math.round(Number(length) || 0)),
  };
  if (typeof previewPath === 'string' && previewPath !== '') result.previewPath = previewPath;
  if (typeof postUrl === 'string' && postUrl !== '') result.postUrl = postUrl;
  if (typeof verifiedBy === 'string' && verifiedBy !== '') result.verifiedBy = verifiedBy;
  if (typeof coverPath === 'string' && coverPath !== '') result.coverPath = coverPath;
  if (typeof visibility === 'string' && visibility !== '') result.visibility = visibility;
  if (typeof videoDeleted === 'boolean') result.videoDeleted = videoDeleted;
  return result;
}

/**
 * 点击发布之后的结果分类。未知一律 post_unknown，绝不退回 post_failed。
 */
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

/** 成功页 URL 是否属于该平台的帖子/内容页。 */
export function isPostUrl(platform, raw) {
  const config = PLATFORMS[platform];
  const url = parseHttpUrl(raw);
  if (!config || !url) return false;
  const hosts = HOSTS[platform];
  if (!hosts || !hosts.has(url.hostname.toLowerCase())) return false;
  if (platform === 'facebook_reels') {
    // Facebook 的 watch 页把视频 id 放在 query 里。
    if (url.pathname.replace(/\/+$/, '') === '/watch' && url.searchParams.get('v')) return true;
  }
  if (platform === 'youtube') {
    // YouTube 的视频页是 /watch?v=<id>，短链是 youtu.be/<id>。
    if (url.pathname.replace(/\/+$/, '') === '/watch' && url.searchParams.get('v')) return true;
    if (url.hostname.toLowerCase() === 'youtu.be') {
      return /^\/[A-Za-z0-9_-]{6,}$/.test(url.pathname.replace(/\/+$/, ''));
    }
  }
  return config.successUrlPatterns.some((pattern) => pattern.test(url.pathname));
}

export function cleanPostUrl(raw) {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname === '/watch' && url.searchParams.get('v')) {
    return `${url.origin}/watch?v=${encodeURIComponent(url.searchParams.get('v'))}`;
  }
  return `${url.origin}${pathname}`;
}

/** 登录墙判断（path 级）；body/密码框判断在 execute 里补。 */
export function isLoginPath(platform, pathname) {
  const config = PLATFORMS[platform];
  if (!config || typeof pathname !== 'string') return false;
  return config.loginPathPatterns.some((pattern) => pattern.test(pathname));
}

/** 文案是否命中成功提示（纯函数，便于单测）。 */
export function matchesSuccessText(platform, text) {
  const config = PLATFORMS[platform];
  if (!config || typeof text !== 'string') return false;
  return config.successTextPatterns.some((pattern) => pattern.test(text));
}

/** 文案是否命中登录提示。 */
export function matchesLoginText(platform, text) {
  const config = PLATFORMS[platform];
  if (!config || typeof text !== 'string') return false;
  return config.loginTextPatterns.some((pattern) => pattern.test(text));
}
