// facebook.account_login 纯函数：参数校验、登录/风控文案识别、profile 解析。
// 不 import 浏览器或 sidecar 内部模块，node --test 可直接跑。

export const SKILL_ID = 'facebook.account_login';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';
export const PARAM_ERROR = 'invalid_params';

export const TIMEOUT_DEFAULT_MS = 300000;
export const TIMEOUT_MIN_MS = 30000;
export const TIMEOUT_MAX_MS = 900000;
export const VERIFY_SECONDS_DEFAULT = 180;
export const VERIFY_SECONDS_MAX = 600;

const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

function invalid(message) {
  return new InputError(PARAM_ERROR, message);
}

function asOptionalString(value, name, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`${name} must be at most ${max} characters`);
  return trimmed === '' ? null : trimmed;
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asInteger(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) throw invalid(`${name} must be an absolute path`);
  return value;
}

/**
 * 参数归一：
 *   action        check | login | logout，默认 check
 *   email         可选登录邮箱（login 时必填，或从本地 secrets 读取）
 *   password      可选登录密码（不写日志/不返回；不传时从本地 secrets 读取）
 *   force         默认 false；已登录时是否清掉本地会话后强制重新登录
 *   accountRef    默认 facebook-main
 *   headless      默认 false
 *   verifySeconds 默认 180，范围 0–600（有头模式遇到验证码时等待人工）
 *   timeoutMs     默认 300000，范围 30000–900000
 *   artifactDir   runner 注入，绝对路径
 *   profileDir    可选绝对路径
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const actionRaw = typeof input.action === 'string' ? input.action.trim().toLowerCase() : 'check';
  if (!['check', 'login', 'logout', 'cdp_shot', 'cdp_act', 'cdp_close'].includes(actionRaw)) {
    throw invalid('action must be check, login, logout, cdp_shot, cdp_act or cdp_close');
  }
  const action = actionRaw;

  const email = asOptionalString(input.email, 'email', 200);
  if (email && !EMAIL_RE.test(email)) throw invalid('email is not a valid address');

  let password = null;
  if (input.password !== undefined && input.password !== null && input.password !== '') {
    if (typeof input.password !== 'string') throw invalid('password must be a string');
    if (input.password.length > 256) throw invalid('password is too long (max 256)');
    password = input.password;
  }

  let accountRef = asOptionalString(input.accountRef, 'accountRef', 128) ?? DEFAULT_ACCOUNT_REF;
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }

  const headless = asBoolean(input.headless, false, 'headless');
  const force = asBoolean(input.force, false, 'force');
  const leaveOpen = asBoolean(input.leaveOpen, false, 'leaveOpen');
  const autoCaptcha = asBoolean(input.autoCaptcha, true, 'autoCaptcha');

  let commands = [];
  if (input.commands !== undefined && input.commands !== null) {
    if (!Array.isArray(input.commands) || input.commands.length > 50) {
      throw invalid('commands must be an array of at most 50 strings');
    }
    commands = input.commands.map((cmd) => {
      if (typeof cmd !== 'string' || cmd.trim() === '') throw invalid('commands items must be non-empty strings');
      const t = cmd.trim();
      if (t.length > 5000) throw invalid('commands item is too long (max 5000)');
      return t;
    });
  }
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
    TIMEOUT_MAX_MS,
  );
  const verifySeconds = Math.min(
    Math.max(asInteger(input.verifySeconds, VERIFY_SECONDS_DEFAULT, 'verifySeconds'), 0),
    VERIFY_SECONDS_MAX,
  );

  const artifactDir = asOptionalAbsoluteDir(input.artifactDir, 'artifactDir');
  if (!artifactDir) throw invalid('artifactDir is required and must be an absolute path');
  const profileDir = asOptionalAbsoluteDir(input.profileDir, 'profileDir');

  return {
    action,
    email,
    password,
    accountRef,
    headless,
    force,
    leaveOpen,
    autoCaptcha,
    commands,
    verifySeconds,
    timeoutMs,
    artifactDir,
    profileDir,
  };
}

export function isAuthPath(rawUrl) {
  let pathname = '';
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    pathname = String(rawUrl ?? '');
  }
  return /^\/(?:login(?:\.php)?|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(pathname);
}

export function isTwoStepPath(rawUrl) {
  let pathname = '';
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    pathname = String(rawUrl ?? '');
  }
  return /^\/(?:two_step_verification|checkpoint|recover)(?:[/?#]|$)/i.test(pathname);
}

const CHALLENGE_PATTERNS = [
  /进行人机身份验证/,
  /verify you are human/i,
  /确认你是人类/,
  /security check/i,
  /安全检查/,
  /验证你的身份/,
  /re-?captcha/i,
  /turnstile/i,
  /输入你看到的字符/,
  /enter the code/i,
  /unusual activity/i,
  /we need to verify/i,
];

const LOGIN_ERROR_PATTERNS = [
  /你输入的密码不正确/,
  /密码错误/,
  /The password that you(?:'|’)?ve entered is incorrect/i,
  /Incorrect password/i,
  /The email address or mobile number that you entered isn't connected/i,
  /找不到你的账号/,
  /邮箱地址或手机号码不正确/,
  /Invalid username or password/i,
  /登录信息无效/,
  /邮箱或手机号错误/,
];

const RISK_PATTERNS = [
  /temporarily (?:restricted|blocked|suspended)/i,
  /account has been (?:locked|disabled)/i,
  /your account is locked/i,
  /操作过于频繁/,
  /暂时无法使用/,
  /账号已被锁定/,
];

export function matchChallenge(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of CHALLENGE_PATTERNS) {
    if (pattern.test(text)) return pattern.source;
  }
  return null;
}

export function matchLoginError(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of LOGIN_ERROR_PATTERNS) {
    if (pattern.test(text)) return pattern.source;
  }
  return null;
}

export function matchRisk(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RISK_PATTERNS) {
    if (pattern.test(text)) return pattern.source;
  }
  return null;
}

export function parseProfileUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { profileUrl: null, profileId: null };
  }
  if (!/(^|\.)facebook\.com$/i.test(url.hostname)) {
    return { profileUrl: null, profileId: null };
  }
  const profileUrl = `${url.origin}${url.pathname}${url.search}`;
  let profileId = null;
  if (url.pathname === '/profile.php') {
    profileId = url.searchParams.get('id') || null;
  } else {
    const m = url.pathname.match(/^\/(\d{3,})\/?$/);
    if (m) profileId = m[1];
  }
  return { profileUrl, profileId };
}

export function extractProfileName({ h1, ogTitle, title } = {}) {
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const candidates = [
    clean(h1),
    clean(ogTitle),
    clean(title).replace(/\s*\|\s*Facebook\s*$/i, ''),
  ].filter(Boolean);
  return candidates.find((v) => !/^(?:Facebook|登录 Facebook|Log in to Facebook)$/i.test(v)) || null;
}
