// drccars.account_register 纯函数层：DRCCARS（www.drccars.com，Next.js + Supabase Auth）
export const SKILL_ID = 'drccars.account_register';
export const SITE = Object.freeze({
  site: 'drccars',
  name: 'DRCCARS',
  origin: 'https://www.drccars.com',
  supabaseUrl: 'https://xompnitfkbzemypknwbs.supabase.co',
  // Supabase 公开 anon key（与前端 bundle 相同的 publishable key，不是服务端密钥）
  anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InhvbXBuaXRma2J6ZW15cGtud2JzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE5MzkzODIsImV4cCI6MjA4NzUxNTM4Mn0._HCFJlWsS9rgfvOlNfKwE71J_9PxSyfehA96Wd5XNmU',
});
export const TIMEOUT_DEFAULT_MS = 120000;
export const ACCOUNT_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const TIMEOUT_MIN_MS = 15000;
export const TIMEOUT_MAX_MS = 600000;

export class ParamError extends Error {
  constructor(code, message) { super(message); this.name = 'ParamError'; this.code = code; }
}
function invalid(message) { return new ParamError('invalid_params', message); }
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalid('email is required');
  const email = raw.trim();
  if (!EMAIL_RE.test(email) || email.length > 254) throw invalid('email must be a valid email address');
  return email;
}

export function defaultNameForEmail(email) {
  const local = String(email || '').split('@')[0] || '';
  const words = local.replace(/[0-9]+/g, ' ').replace(/[._-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'DRCCARS User';
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** 校验 Supabase verify 链接（只允许 DRCCARS 项目的 /auth/v1/verify）。 */
export function normalizeVerifyUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (url.hostname.toLowerCase() !== new URL(SITE.supabaseUrl).hostname.toLowerCase()) return null;
  if (url.pathname !== '/auth/v1/verify') return null;
  if (!url.searchParams.get('token')) return null;
  return url.toString();
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let action = typeof input.action === 'string' && input.action.trim() !== '' ? input.action.trim().toLowerCase() : 'register';
  if (!['register', 'verify_email', 'resend_email', 'login', 'login_browser'].includes(action)) {
    throw invalid('action must be one of register, verify_email, resend_email, login, login_browser');
  }
  const email = normalizeEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  if (password && (password.length < 6 || password.length > 72)) throw invalid('password must be 6-72 characters');

  let name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : '';
  if (!name && action === 'register') name = defaultNameForEmail(email);
  if (name.length > 80) throw invalid('name is too long');

  const role = typeof input.role === 'string' && input.role.trim() !== '' ? input.role.trim().toLowerCase() : 'buyer';
  if (!['buyer', 'seller'].includes(role)) throw invalid('role must be buyer or seller');

  let phone = typeof input.phone === 'string' ? input.phone.trim().replace(/[^\d+]/g, '') : '';
  if (!phone && action === 'register') phone = '0812345678';
  if (phone && !/^\+?\d{6,15}$/.test(phone)) throw invalid('phone must be 6-15 digits');

  let verifyUrl = null;
  if (action === 'verify_email') {
    verifyUrl = normalizeVerifyUrl(input.verifyUrl);
    if (!verifyUrl) throw invalid('verify_email requires verifyUrl (Supabase /auth/v1/verify link from the email)');
  }

  let timeoutMs = TIMEOUT_DEFAULT_MS;
  if (input.timeoutMs !== undefined && input.timeoutMs !== null && input.timeoutMs !== '') {
    const n = Number(input.timeoutMs);
    if (!Number.isFinite(n)) throw invalid('timeoutMs must be a number');
    timeoutMs = Math.min(Math.max(Math.trunc(n), TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);
  }
  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  let accountRef = 'drccars-main';
  if (input.accountRef !== undefined) {
    if (typeof input.accountRef !== 'string' || !ACCOUNT_REF_RE.test(input.accountRef.trim())) {
      throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
    }
    accountRef = input.accountRef.trim();
  }
  const headless = input.headless === true;
  return { action, email, password, name, role, phone, verifyUrl, accountRef, headless, dryRun, timeoutMs };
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
  email, name = '', action, status, emailVerified = false, loggedIn = false, dryRun = false, nextStep = null, checkedAt,
} = {}) {
  return {
    site: 'drccars',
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
