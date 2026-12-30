// autosandcartalk.account_register 纯函数层：Autos and Car Talk（XenForo）
export const SKILL_ID = 'autosandcartalk.account_register';
export const SITE = Object.freeze({
  site: 'autosandcartalk',
  name: 'Autos and Car Talk',
  origin: 'https://www.autosandcartalk.com',
  registerUrl: 'https://www.autosandcartalk.com/register',
  loginUrl: 'https://www.autosandcartalk.com/login',
  defaultAccountRef: 'autosandcartalk-main',
});
export const TIMEOUT_DEFAULT_MS = 300000;
export const TIMEOUT_MIN_MS = 15000;
export const TIMEOUT_MAX_MS = 900000;

export class ParamError extends Error {
  constructor(code, message) { super(message); this.name = 'ParamError'; this.code = code; }
}
function invalid(message) { return new ParamError('invalid_params', message); }
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[A-Za-z0-9_. -]{3,25}$/;
const ACCOUNT_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function normalizeEmail(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalid('email is required');
  const email = raw.trim();
  if (!EMAIL_RE.test(email) || email.length > 254) throw invalid('email must be a valid email address');
  return email;
}

export function normalizeVerifyUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (!/(^|\.)autosandcartalk\.com$/i.test(url.hostname)) return null;
  if (!/\/(?:account\/confirmation|account-confirmation|register|confirm|activate)/i.test(url.pathname)) return null;
  return url.toString();
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let action = typeof input.action === 'string' && input.action.trim() !== '' ? input.action.trim().toLowerCase() : 'register';
  if (!['register', 'verify_email', 'login'].includes(action)) {
    throw invalid('action must be one of register, verify_email, login');
  }
  const email = normalizeEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  if (password && (password.length < 8 || password.length > 72)) throw invalid('password must be 8-72 characters');

  let username = typeof input.username === 'string' ? input.username.trim() : '';
  if (!username && action === 'register') {
    const local = email.split('@')[0].replace(/[^A-Za-z0-9_.-]/g, '');
    username = local.slice(0, 20);
  }
  if (action === 'register' && !USERNAME_RE.test(username)) {
    throw invalid('username must be 3-25 chars: letters, digits, . _ - space');
  }

  let verifyUrl = null;
  if (action === 'verify_email') {
    verifyUrl = normalizeVerifyUrl(input.verifyUrl);
    if (!verifyUrl) throw invalid('verify_email requires verifyUrl (the confirmation link from the Autos and Car Talk email)');
  }

  const accountRef = typeof input.accountRef === 'string' && input.accountRef.trim() !== ''
    ? input.accountRef.trim()
    : SITE.defaultAccountRef;
  if (!ACCOUNT_REF_RE.test(accountRef)) throw invalid('accountRef must match A-Za-z0-9_- (max 128)');

  let timeoutMs = TIMEOUT_DEFAULT_MS;
  if (input.timeoutMs !== undefined && input.timeoutMs !== null && input.timeoutMs !== '') {
    const n = Number(input.timeoutMs);
    if (!Number.isFinite(n)) throw invalid('timeoutMs must be a number');
    timeoutMs = Math.min(Math.max(Math.trunc(n), TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);
  }
  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  const headless = typeof input.headless === 'boolean' ? input.headless : false;
  const autoCaptcha = typeof input.autoCaptcha === 'boolean' ? input.autoCaptcha : true;
  const artifactDir = typeof input.artifactDir === 'string' && input.artifactDir.trim() !== '' ? input.artifactDir.trim() : '';
  return { action, email, password, username, verifyUrl, accountRef, dryRun, headless, autoCaptcha, timeoutMs, artifactDir };
}

export function pickSecret(secrets, { email = '', username = '' } = {}) {
  if (!secrets || typeof secrets !== 'object') return null;
  const target = String(email || '').trim().toLowerCase();
  const local = target.split('@')[0];
  const user = String(username || '').trim().toLowerCase();
  const candidates = [`autosandcartalk-${local}`, target, user ? `autosandcartalk-${user}` : ''].filter(Boolean);
  for (const key of candidates) {
    const entry = secrets[key];
    if (entry && typeof entry === 'object' && typeof entry.password === 'string' && entry.password !== '') {
      const u = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
      if (!u || u === target || (user && u === user)) return entry.password;
    }
  }
  for (const entry of Object.values(secrets)) {
    if (!entry || typeof entry !== 'object') continue;
    const u = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    const e = typeof entry.email === 'string' ? entry.email.trim().toLowerCase() : '';
    if ((u === target || e === target || (user && (u === user || e === user))) && typeof entry.password === 'string' && entry.password !== '') return entry.password;
  }
  return null;
}

export function buildResult({ email, username = '', action, status, emailVerified = false, loggedIn = false, dryRun = false, nextStep = null, checkedAt } = {}) {
  return {
    site: 'autosandcartalk',
    email: email || '',
    username: username || '',
    action: action || '',
    status: status || 'unknown',
    emailVerified: Boolean(emailVerified),
    loggedIn: Boolean(loggedIn),
    dryRun: Boolean(dryRun),
    nextStep: nextStep || null,
    checkedAt: checkedAt || new Date().toISOString(),
  };
}
