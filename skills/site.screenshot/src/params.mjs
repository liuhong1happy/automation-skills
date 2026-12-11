// site.screenshot 的纯函数层：URL / 参数校验与结果整形。
// 不 import 浏览器 / sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'site.screenshot';
export const DEFAULT_FULL_PAGE = true;
export const SCREENSHOT_FILE = 'screenshot.png';

export const WAIT_DEFAULT_MS = 1500;
export const WAIT_MIN_MS = 0;
export const WAIT_MAX_MS = 15000;

export const TIMEOUT_DEFAULT_MS = 60000;
export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 120000;

const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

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

/** 只接受 http(s) 绝对地址；拒绝 javascript:/data:/file: 与带凭据的 URL。 */
export function parseHttpUrl(raw, name = 'url') {
  if (!nonEmptyString(raw)) {
    throw invalid(`${name} is required`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ParamError('url_not_allowed', `${name} is not a valid absolute URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ParamError('url_not_allowed', `${name} must use http/https, got ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new ParamError('url_not_allowed', `${name} must not contain credentials`);
  }
  return url;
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

function asAbsoluteDir(value, name) {
  if (!nonEmptyString(value)) throw invalid(`${name} is required`);
  if (!value.startsWith('/')) throw invalid(`${name} must be an absolute path`);
  return value;
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

function asOptionalAccountRef(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!nonEmptyString(value)) throw invalid('accountRef must be a non-empty string');
  const accountRef = value.trim();
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }
  return accountRef;
}

/**
 * 参数归一：
 *   url          必填，只允许公网 http/https（运行期还会过 assertPublicHttpUrl）
 *   accountRef   可选；提供时复用该 profile，否则用匿名 web-guest profile
 *   fullPage     默认 true
 *   waitMs       默认 1500，0..15000
 *   artifactDir  runner 注入，必须绝对路径（截图落在这里）
 *   timeoutMs    默认 60000，5000..120000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  return {
    url: parseHttpUrl(input.url, 'url').href,
    accountRef: asOptionalAccountRef(input.accountRef),
    fullPage: asBoolean(input.fullPage, DEFAULT_FULL_PAGE, 'fullPage'),
    waitMs: Math.min(
      Math.max(asInteger(input.waitMs, WAIT_DEFAULT_MS, 'waitMs'), WAIT_MIN_MS),
      WAIT_MAX_MS,
    ),
    timeoutMs: Math.min(
      Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
      TIMEOUT_MAX_MS,
    ),
    artifactDir: asAbsoluteDir(input.artifactDir, 'artifactDir'),
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

/** 输出固定形状：只回路径与尺寸，不内联图片。 */
export function buildScreenshotResult({ path, width, height, title } = {}) {
  return {
    path: nonEmptyString(path) ? path : '',
    width: Number.isFinite(Number(width)) ? Math.max(0, Math.round(Number(width))) : 0,
    height: Number.isFinite(Number(height)) ? Math.max(0, Math.round(Number(height))) : 0,
    title: typeof title === 'string' ? title : '',
  };
}
