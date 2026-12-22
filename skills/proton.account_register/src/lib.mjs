// proton.account_register 的纯函数层：参数校验、用户名/邮箱推导、接口错误分类、本机口令选择。
// 不 import 浏览器或 sidecar 内部模块，可在 `node --test` 中直接单测。

export const SKILL_ID = 'proton.account_register';
export const SIGNUP_URL = 'https://account.proton.me/signup?plan=free&billing=12&currency=USD';
export const MAIL_URL = 'https://mail.proton.me/';

export const TIMEOUT_DEFAULT_MS = 300000;
export const TIMEOUT_MIN_MS = 30000;
export const TIMEOUT_MAX_MS = 900000;

const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,39}$/;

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

function asInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
}

export function normalizeUsername(raw) {
  if (!nonEmptyString(raw)) throw invalid('username is required');
  const username = raw.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username)) {
    throw invalid('username must be 3-40 chars: lowercase letters, digits, . _ - (start with letter/digit)');
  }
  return username;
}

export function emailOf(username) {
  return `${username}@proton.me`;
}

export function accountRefOf(username) {
  return `proton-${username.replace(/[^a-z0-9]+/g, '-')}`;
}

/**
 * 参数归一：
 *   username     必填，小写 3-40 位
 *   password     可选（后台表单传入）；留空时由 skill 从本机 ~/.ops/secrets/sites.json 读取
 *   accountRef   默认 proton-<username>
 *   dryRun       默认 true（只填表不提交）
 *   headless     默认 false
 *   timeoutMs    默认 300000，范围 30000..900000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const username = normalizeUsername(input.username);
  const password = typeof input.password === 'string' ? input.password : '';
  const accountRef = nonEmptyString(input.accountRef)
    ? input.accountRef.trim()
    : accountRefOf(username);
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }
  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  const headless = typeof input.headless === 'boolean' ? input.headless : false;
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
    TIMEOUT_MAX_MS,
  );
  return {
    username,
    password,
    accountRef,
    dryRun,
    headless,
    timeoutMs,
    profileDir: nonEmptyString(input.profileDir) && input.profileDir.startsWith('/') ? input.profileDir : null,
    artifactDir: nonEmptyString(input.artifactDir) && input.artifactDir.startsWith('/') ? input.artifactDir : null,
  };
}

/** 从本机 sites.json 选择口令：优先 proton-<username>，其次 proton（必须同用户名）。 */
export function pickSecret(secrets, username) {
  if (!secrets || typeof secrets !== 'object') return null;
  const candidates = [`proton-${username}`, username, 'proton'];
  for (const key of candidates) {
    const entry = secrets[key];
    if (!entry || typeof entry !== 'object') continue;
    const entryUser = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    if (entryUser && entryUser !== username) continue;
    if (typeof entry.password === 'string' && entry.password !== '') return entry.password;
  }
  return null;
}

/**
 * 把 Proton 注册接口响应分类：
 *   - 2xx → { ok: true }
 *   - 422/4xx 且 Code=2028 → rate_limited（网络被 Proton 反滥用拦截）
 *   - 其他含 "available"/"already"/"taken" → username_taken
 *   - 其余 → registration_failed（附 Error 文本，最多 300 字）
 */
export function classifySignupResponse(status, body) {
  let payload = body;
  if (typeof body === 'string') {
    try {
      payload = JSON.parse(body);
    } catch {
      payload = null;
    }
  }
  if (status >= 200 && status < 300) return { ok: true };
  const code = payload && typeof payload === 'object' ? Number(payload.Code) : null;
  const err = payload && typeof payload === 'object' && typeof payload.Error === 'string'
    ? payload.Error
    : '';
  const safeErr = err.slice(0, 300);
  if (code === 2028 || /abusive traffic|blocked any further signups/i.test(err)) {
    return {
      ok: false,
      code: 'rate_limited',
      message: `Proton 阻止了来自当前网络的注册（Code 2028）：${safeErr || 'potentially abusive traffic'}`,
    };
  }
  if (/not available|already|taken|unavailable|not allowed/i.test(err)) {
    return { ok: false, code: 'username_taken', message: `用户名不可用：${safeErr || status}` };
  }
  return {
    ok: false,
    code: 'registration_failed',
    message: `Proton 注册接口返回 ${status}：${safeErr || 'unknown error'}`,
  };
}

export function buildResult({
  accountRef,
  username,
  status,
  loggedIn = false,
  dryRun = false,
  nextStep = null,
  checkedAt,
} = {}) {
  return {
    accountRef: nonEmptyString(accountRef) ? accountRef : accountRefOf(username || ''),
    username: nonEmptyString(username) ? username : '',
    email: nonEmptyString(username) ? emailOf(username) : '',
    status: nonEmptyString(status) ? status : 'unknown',
    loggedIn: Boolean(loggedIn),
    dryRun: Boolean(dryRun),
    nextStep: nonEmptyString(nextStep) ? nextStep : null,
    checkedAt: nonEmptyString(checkedAt) ? checkedAt : new Date().toISOString(),
  };
}
