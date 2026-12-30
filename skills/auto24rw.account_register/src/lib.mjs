// auto24rw.account_register 纯函数层：AUTO24.rw（Next.js + GraphQL）注册/验证/登录。
// 与 auto24 ci/ma/sn/za（REST）不同：GraphQL endpoint https://api.auto24.rw/graphql，
// 登录必须带请求头 user-role: client；密码需 8+ 位且含大小写、数字、特殊字符。

export const SKILL_ID = 'auto24rw.account_register';
export const SITE = Object.freeze({
  site: 'auto24rw',
  name: 'AUTO24.rw',
  country: 'RW',
  origin: 'https://auto24.rw',
  apiOrigin: 'https://api.auto24.rw',
  graphqlUrl: 'https://api.auto24.rw/graphql',
  defaultCode: '250',
});
export const TIMEOUT_DEFAULT_MS = 120000;
export const TIMEOUT_MIN_MS = 15000;
export const TIMEOUT_MAX_MS = 600000;

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}
function invalid(message) { return new ParamError('invalid_params', message); }
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalid('email is required');
  const email = raw.trim();
  if (!EMAIL_RE.test(email) || email.length > 254) throw invalid('email must be a valid email address');
  return email;
}

export function isStrongPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 64) return false;
  return /[a-z]/.test(pw) && /[A-Z]/.test(pw) && /[0-9]/.test(pw) && /[^A-Za-z0-9]/.test(pw);
}

/** 从 https://auto24.rw/email-verify/<token> 链接中抽 token。 */
export function extractVerifyUrlToken(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw) return null;
  if (/^[A-Za-z0-9_-]{16,}$/.test(raw)) return raw;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (!/(^|\.)auto24\.rw$/i.test(url.hostname)) return null;
  const m = url.pathname.match(/\/email-verify\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

export function normalizeVerifyUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (!/(^|\.)auto24\.rw$/i.test(url.hostname)) return null;
  if (!/^\/email-verify\/[A-Za-z0-9_-]+$/.test(url.pathname)) return null;
  return url.toString();
}

export function defaultNameForEmail(email) {
  const local = String(email || '').split('@')[0] || '';
  const words = local.replace(/[0-9]+/g, ' ').replace(/[._-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'Auto24 User';
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/**
 * action: register | verify_email | resend_email | login（默认 register）
 * phoneCode/phone：register 必填；phoneCode 默认 250（卢旺达）
 * verifyUrl/token：verify_email 必填
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let action = typeof input.action === 'string' && input.action.trim() !== '' ? input.action.trim().toLowerCase() : 'register';
  if (!['register', 'verify_email', 'resend_email', 'login'].includes(action)) {
    throw invalid('action must be one of register, verify_email, resend_email, login');
  }
  const email = normalizeEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  if (password && (password.length < 8 || password.length > 64)) throw invalid('password must be 8-64 characters');

  let name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : '';
  if (!name && action === 'register') name = defaultNameForEmail(email);
  if (name.length > 80) throw invalid('name is too long');

  const phoneCode = typeof input.phoneCode === 'string' && input.phoneCode.trim() !== ''
    ? input.phoneCode.trim().replace(/^\+/, '')
    : SITE.defaultCode;
  if (!/^\d{1,4}$/.test(phoneCode)) throw invalid('phoneCode must be digits like 250');
  let phone = typeof input.phone === 'string' ? input.phone.trim().replace(/[\s-]/g, '') : '';
  if (action === 'register' && !/^\d{6,15}$/.test(phone)) throw invalid('phone is required for register (6-15 digits)');

  let verifyUrl = null;
  let token = null;
  if (action === 'verify_email') {
    verifyUrl = normalizeVerifyUrl(input.verifyUrl);
    if (!verifyUrl && typeof input.token === 'string') {
      const t = extractVerifyUrlToken(input.token);
      if (t) {
        token = t;
        verifyUrl = `https://auto24.rw/email-verify/${t}`;
      }
    }
    if (!verifyUrl) throw invalid('verify_email requires verifyUrl (https://auto24.rw/email-verify/<token>)');
  }

  let timeoutMs = TIMEOUT_DEFAULT_MS;
  if (input.timeoutMs !== undefined && input.timeoutMs !== null && input.timeoutMs !== '') {
    const n = Number(input.timeoutMs);
    if (!Number.isFinite(n)) throw invalid('timeoutMs must be a number');
    timeoutMs = Math.min(Math.max(Math.trunc(n), TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);
  }
  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  return { action, email, password, name, phoneCode, phone, verifyUrl, token, dryRun, timeoutMs };
}

/** 优先 auto24rw-<localpart> 条目，其次同用户名的条目。 */
export function pickSecret(secrets, { email = '' } = {}) {
  if (!secrets || typeof secrets !== 'object') return null;
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;
  const local = target.split('@')[0];
  for (const key of [`auto24rw-${local}`, target]) {
    const entry = secrets[key];
    if (entry && typeof entry === 'object' && typeof entry.password === 'string' && entry.password !== '') {
      const u = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
      if (!u || u === target) return entry.password;
    }
  }
  for (const entry of Object.values(secrets)) {
    if (!entry || typeof entry !== 'object') continue;
    const u = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    const e = typeof entry.email === 'string' ? entry.email.trim().toLowerCase() : '';
    if ((u === target || e === target) && typeof entry.password === 'string' && entry.password !== '') return entry.password;
  }
  return null;
}

export function buildResult({
  email, name = '', action, status, emailVerified = false, loggedIn = false, dryRun = false, nextStep = null, checkedAt,
} = {}) {
  return {
    site: 'auto24rw',
    email: email || '',
    name: name || '',
    action: action || '',
    status: status || 'unknown',
    emailVerified: Boolean(emailVerified),
    loggedIn: Boolean(loggedIn),
    dryRun: Boolean(dryRun),
    nextStep: nextStep || null,
    checkedAt: checkedAt || new Date().toISOString(),
  };
}
