// account.check 的纯函数层：参数校验、登录态判定与结果整形。
// 不 import 浏览器 / sidecar 内部模块，可在 `node --test` 中直接单测。
//
// 判定只读 DOM 与 cookie 是否存在，绝不读取、记录或回传任何凭据：
//   - 登录墙（登录表单 / login、checkpoint 路径）→ loggedIn=false，不是错误；
//   - 退出链接 / 账号链接 → loggedIn=true；
//   - 只有 cookie 且页面有页头 → loggedIn=true，signal=cookie_only（弱信号）。

export const SKILL_ID = 'account.check';
// 与 sidecar account.probe 的默认探针页保持一致。
export const DEFAULT_SITE_URL = 'https://www.nairaland.com/';

export const TIMEOUT_DEFAULT_MS = 30000;
export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 60000;

const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** 参数错误：code 与 manifest 描述的错误码一致。 */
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

/**
 * 只接受 http(s) 绝对地址：拒绝 javascript:/data:/file: 等协议、带凭据的 URL。
 * 公网 / 内网判定由运行期的 ctx.sdk.assertPublicHttpUrl 负责（纯函数不做 DNS）。
 */
export function parseHttpUrl(raw, name = 'siteUrl') {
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

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

/**
 * 参数归一：
 *   accountRef  必填，A-Za-z0-9_-，最长 128（与 ensureProfileDir 一致）
 *   siteUrl     可选，默认 Nairaland 首页
 *   timeoutMs   默认 30000，5000..60000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  if (!nonEmptyString(input.accountRef)) {
    throw invalid('accountRef is required');
  }
  const accountRef = input.accountRef.trim();
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }

  const siteUrl = parseHttpUrl(input.siteUrl ?? DEFAULT_SITE_URL, 'siteUrl').href;
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
    TIMEOUT_MAX_MS,
  );

  return {
    accountRef,
    siteUrl,
    timeoutMs,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

/**
 * 把页面快照与「是否有 cookie」折算成登录态。
 * 顺序很重要：验证挑战 / 登录墙优先，绝不在登录墙上误报 loggedIn=true。
 *
 * @param {{challenge?: boolean, loginWall?: boolean, loginForm?: boolean,
 *   logoutLink?: boolean, accountLabel?: string|null, hasHeader?: boolean}} state
 * @param {boolean} hasCookies
 * @returns {{loggedIn: boolean, accountLabel: string|null,
 *   signal: 'challenge'|'login_wall'|'logout_link'|'account_link'|'cookie_only'|'anonymous'}}
 */
export function classifyAccountState(state, hasCookies = false) {
  const snapshot = state && typeof state === 'object' ? state : {};
  const label = nonEmptyString(snapshot.accountLabel) ? snapshot.accountLabel.trim() : null;

  if (snapshot.challenge) {
    return { loggedIn: false, accountLabel: null, signal: 'challenge' };
  }
  if (snapshot.loginWall || snapshot.loginForm) {
    return { loggedIn: false, accountLabel: null, signal: 'login_wall' };
  }
  if (snapshot.logoutLink) {
    return { loggedIn: true, accountLabel: label, signal: 'logout_link' };
  }
  if (label) {
    return { loggedIn: true, accountLabel: label, signal: 'account_link' };
  }
  if (hasCookies && snapshot.hasHeader) {
    return { loggedIn: true, accountLabel: null, signal: 'cookie_only' };
  }
  return { loggedIn: false, accountLabel: null, signal: 'anonymous' };
}

/**
 * 输出固定形状，保持足够小：不返回页面正文、cookie 名或 cookie 值。
 */
export function buildAccountResult({
  accountRef,
  siteUrl,
  loggedIn,
  accountLabel,
  signal,
  checkedAt,
} = {}) {
  return {
    accountRef: nonEmptyString(accountRef) ? accountRef.trim() : '',
    siteUrl: nonEmptyString(siteUrl) ? siteUrl : null,
    loggedIn: Boolean(loggedIn),
    accountLabel: nonEmptyString(accountLabel) ? accountLabel.trim() : null,
    checkedAt: nonEmptyString(checkedAt) ? checkedAt : new Date().toISOString(),
    signal: nonEmptyString(signal) ? signal : 'anonymous',
  };
}
