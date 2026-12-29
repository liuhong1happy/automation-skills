// auto24.account_register 纯函数层：站点配置、参数校验、验证 token 抽取与结果组装。
// AUTO24 ci / ma / sn / za 四站共用同一套 React SPA + API（/api/auth/*）。

export const SKILL_ID = 'auto24.account_register';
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

function invalid(message) {
  return new ParamError('invalid_params', message);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const SITE_DEFS = [
  { site: 'auto24ci', name: 'AUTO24.ci', country: 'CI', origin: 'https://auto24.ci', apiOrigin: 'https://api.auto24.ci', defaultCode: '+225' },
  { site: 'auto24ma', name: 'AUTO24.ma', country: 'MA', origin: 'https://auto24.ma', apiOrigin: 'https://api.auto24.ma', defaultCode: '+212' },
  { site: 'auto24sn', name: 'AUTO24.sn', country: 'SN', origin: 'https://auto24.sn', apiOrigin: 'https://api.auto24.sn', defaultCode: '+221' },
  { site: 'auto24za', name: 'AUTO24.co.za', country: 'ZA', origin: 'https://auto24.co.za', apiOrigin: 'https://api.auto24.co.za', defaultCode: '+27' },
];

export const SITES = Object.freeze(
  Object.fromEntries(
    SITE_DEFS.map((d) => [d.site, Object.freeze({
      ...d,
      apiBase: `${d.apiOrigin}/api`,
      registerPath: '/auth/register',
      loginPath: '/auth/login',
      verifyEmailPath: '/auth/verify-email',
      resendEmailPath: '/auth/get-email-verification-token',
    })]),
  ),
);
export const SITE_IDS = Object.freeze(Object.keys(SITES));

export function resolveSite(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`site is required (one of: ${SITE_IDS.join(', ')})`);
  }
  const key = value.trim().toLowerCase();
  const config = SITES[key];
  if (!config) throw invalid(`unsupported site: ${value} (one of: ${SITE_IDS.join(', ')})`);
  return config;
}

export function normalizeEmail(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalid('email is required');
  const email = raw.trim();
  if (!EMAIL_RE.test(email) || email.length > 254) throw invalid('email must be a valid email address');
  return email;
}

export function defaultNameForEmail(email) {
  const local = String(email || '').split('@')[0] || '';
  const words = local.replace(/[0-9]+/g, ' ').replace(/[._-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'Auto24 User';
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** 从确认链接 / JWT 中抽取 token；兼容旧链接里的 /undefined/user/<token> 写法。 */
export function extractVerifyToken(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw) return null;
  if (JWT_RE.test(raw)) return raw;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (JWT_RE.test(parts[i])) return parts[i];
  }
  const q = url.searchParams.get('token');
  if (q && JWT_RE.test(q)) return q;
  return null;
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const config = resolveSite(input.site);

  let action = typeof input.action === 'string' && input.action.trim() !== '' ? input.action.trim().toLowerCase() : 'register';
  if (!['register', 'verify_email', 'resend_email', 'login'].includes(action)) {
    throw invalid('action must be one of register, verify_email, resend_email, login');
  }
  const email = normalizeEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  if (password && (password.length < 8 || password.length > 64)) {
    throw invalid('password must be 8-64 characters');
  }

  let name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : '';
  if (!name && action === 'register') name = defaultNameForEmail(email);
  if (name.length > 80) throw invalid('name is too long');

  const phoneCode = typeof input.phoneCode === 'string' && input.phoneCode.trim() !== ''
    ? input.phoneCode.trim()
    : config.defaultCode;
  if (!/^\+\d{1,4}$/.test(phoneCode)) throw invalid('phoneCode must look like +225');
  let phone = typeof input.phone === 'string' ? input.phone.trim().replace(/[\s-]/g, '') : '';
  if (action === 'register') {
    if (!/^\d{6,15}$/.test(phone)) throw invalid('phone is required for register (6-15 digits)');
  }

  let token = '';
  if (action === 'verify_email') {
    const fromUrl = typeof input.verifyUrl === 'string' ? extractVerifyToken(input.verifyUrl) : null;
    const fromToken = typeof input.token === 'string' ? extractVerifyToken(input.token) : null;
    token = fromUrl || fromToken || '';
    if (!token) throw invalid('verify_email requires verifyUrl or token (the JWT from the email link)');
  }

  let timeoutMs = TIMEOUT_DEFAULT_MS;
  if (input.timeoutMs !== undefined && input.timeoutMs !== null && input.timeoutMs !== '') {
    const n = Number(input.timeoutMs);
    if (!Number.isFinite(n)) throw invalid('timeoutMs must be a number');
    timeoutMs = Math.min(Math.max(Math.trunc(n), TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);
  }
  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  return { config, site: config.site, action, email, password, name, phoneCode, phone, token, dryRun, timeoutMs };
}

export function pickSecret(secrets, { email = '' } = {}) {
  if (!secrets || typeof secrets !== 'object') return null;
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;
  for (const entry of Object.values(secrets)) {
    if (!entry || typeof entry !== 'object') continue;
    const u = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    const e = typeof entry.email === 'string' ? entry.email.trim().toLowerCase() : '';
    if ((u === target || e === target) && typeof entry.password === 'string' && entry.password !== '') return entry.password;
  }
  return null;
}

export function buildResult({
  site,
  email,
  name = '',
  action,
  status,
  emailVerified = false,
  phoneNumberVerified = false,
  loggedIn = false,
  dryRun = false,
  nextStep = null,
  checkedAt,
} = {}) {
  return {
    site: site || '',
    email: email || '',
    name: name || '',
    action: action || '',
    status: status || 'unknown',
    emailVerified: Boolean(emailVerified),
    phoneNumberVerified: Boolean(phoneNumberVerified),
    loggedIn: Boolean(loggedIn),
    dryRun: Boolean(dryRun),
    nextStep: nextStep || null,
    checkedAt: checkedAt || new Date().toISOString(),
  };
}
