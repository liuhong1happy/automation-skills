// nairaland.account_register 纯函数层：参数校验、profile 推导、本机口令选择、
// Nairaland 页面状态判断与链接校验。不 import 浏览器或 sidecar 内部模块。

export const SKILL_ID = 'nairaland.account_register';
export const CONFIRM_EMAIL_URL = 'https://www.nairaland.com/confirm_email';
export const SITE_HOSTS = ['www.nairaland.com', 'nairaland.com'];

export const TIMEOUT_DEFAULT_MS = 300000;
export const TIMEOUT_MIN_MS = 30000;
export const TIMEOUT_MAX_MS = 900000;

const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,20}$/;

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
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
}

export function normalizeEmail(raw, field = 'email') {
  if (!nonEmptyString(raw)) throw invalid(`${field} is required`);
  const email = raw.trim();
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    throw invalid(`${field} must be a valid email address`);
  }
  return email;
}

export function accountRefOf(email) {
  const local = String(email || '').trim().toLowerCase().split('@')[0] || 'main';
  const slug = local.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 96) || 'main';
  return `nairaland-${slug}`;
}

/** 校验确认链接只能是 https 的 nairaland.com/register，避免任意 URL。 */
export function validateConfirmUrl(raw) {
  if (!nonEmptyString(raw)) throw invalid('confirmUrl is required');
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw invalid('confirmUrl must be a valid URL');
  }
  if (url.protocol !== 'https:') throw invalid('confirmUrl must use https');
  if (!SITE_HOSTS.includes(url.hostname.toLowerCase())) {
    throw invalid('confirmUrl must point to nairaland.com');
  }
  if (!/^\/register\/?$/.test(url.pathname)) {
    throw invalid('confirmUrl must be a /register link');
  }
  if (!url.searchParams.get('email') || !url.searchParams.get('validcode')) {
    throw invalid('confirmUrl is missing email or validcode');
  }
  return url.toString();
}

/**
 * action: submit_email（发确认邮件）| complete（用 confirmUrl 完成注册）| register（缺省：
 *         confirmUrl 存在则 complete，否则 submit_email）
 * email: 注册邮箱（必填）
 * username: complete 时必填（3–20 位字母/数字/下划线）
 * password: complete 时可选；缺省从本机 ~/.ops/secrets/sites.json 读取
 * confirmUrl: complete 时必填（邮件里的 /register?email=...&validcode=... 链接）
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let action = nonEmptyString(input.action) ? input.action.trim().toLowerCase() : 'register';
  if (!['submit_email', 'complete', 'register', 'cdp_shot', 'cdp_click'].includes(action)) {
    throw invalid('action must be one of submit_email, complete, register, cdp_shot, cdp_click');
  }
  const cdpAction = action === 'cdp_shot' || action === 'cdp_click';
  const email = cdpAction
    ? (nonEmptyString(input.email) ? normalizeEmail(input.email) : '')
    : normalizeEmail(input.email);
  const confirmUrl = nonEmptyString(input.confirmUrl) ? validateConfirmUrl(input.confirmUrl) : '';
  if (action === 'register') action = confirmUrl ? 'complete' : 'submit_email';

  let username = '';
  if (nonEmptyString(input.username)) {
    username = input.username.trim();
    if (!USERNAME_PATTERN.test(username)) {
      throw invalid('username must be 3-20 letters, digits or underscore');
    }
  }
  if (action === 'complete' && !username) throw invalid('username is required to complete registration');
  if (action === 'complete' && !confirmUrl) throw invalid('confirmUrl is required for action=complete');

  const password = typeof input.password === 'string' ? input.password : '';
  if (password && (password.length < 6 || password.length > 64)) {
    throw invalid('password must be 6-64 characters');
  }

  const accountRef = nonEmptyString(input.accountRef) ? input.accountRef.trim() : (email ? accountRefOf(email) : '');
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }
  let x = null;
  let y = null;
  if (action === 'cdp_click') {
    x = asInteger(input.x, null, 'x');
    y = asInteger(input.y, null, 'y');
    if (x === null || y === null || x < 0 || y < 0 || x > 5000 || y > 5000) {
      throw invalid('x and y (page CSS coordinates) are required for cdp_click');
    }
  }
  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  const headless = typeof input.headless === 'boolean' ? input.headless : false;
  const leaveOpen = typeof input.leaveOpen === 'boolean' ? input.leaveOpen : true;
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
    TIMEOUT_MAX_MS,
  );
  return {
    action,
    email,
    username,
    password,
    confirmUrl,
    accountRef,
    x,
    y,
    dryRun,
    headless,
    leaveOpen,
    timeoutMs,
    profileDir: nonEmptyString(input.profileDir) && input.profileDir.startsWith('/') ? input.profileDir : null,
    artifactDir: nonEmptyString(input.artifactDir) && input.artifactDir.startsWith('/') ? input.artifactDir : null,
  };
}

/**
 * 从 sites.json 选口令：优先 nairaland-<username>、nairaland-<邮箱 localpart>、email/username 同名条目，
 * 其次扫描 username 与邮箱相同的条目。
 */
export function pickSecret(secrets, { email = '', username = '', accountRef = '' } = {}) {
  if (!secrets || typeof secrets !== 'object') return null;
  const targetEmail = String(email || '').trim().toLowerCase();
  const targetUser = String(username || '').trim().toLowerCase();
  const local = targetEmail.split('@')[0];
  const candidates = [
    accountRef,
    targetUser ? `nairaland-${targetUser}` : '',
    local ? `nairaland-${local}` : '',
    targetEmail,
    targetUser,
    'nairaland',
  ].filter(Boolean);
  for (const key of candidates) {
    const entry = secrets[key];
    if (!entry || typeof entry !== 'object') continue;
    const entryUser = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    const entryEmail = typeof entry.email === 'string' ? entry.email.trim().toLowerCase() : '';
    const userMatch = entryUser && (entryUser === targetEmail || (targetUser && entryUser === targetUser));
    const emailMatch = entryEmail && entryEmail === targetEmail;
    if ((entryUser || entryEmail) && !userMatch && !emailMatch) continue;
    if (typeof entry.password === 'string' && entry.password !== '') return entry.password;
  }
  for (const entry of Object.values(secrets)) {
    if (!entry || typeof entry !== 'object') continue;
    const entryEmail = typeof entry.email === 'string' ? entry.email.trim().toLowerCase() : '';
    const entryUser = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    if (targetEmail && (entryEmail === targetEmail || entryUser === targetEmail)) {
      if (typeof entry.password === 'string' && entry.password !== '') return entry.password;
    }
  }
  return null;
}

/** Cloudflare 挑战页判断（中/英文标题与正文）。 */
export function isChallengeText(text, title = '') {
  const all = `${title} ${text}`;
  return /正在进行安全验证|Just a moment|请稍候|Checking your browser|verify you are human|请验证您是真人|attention required|安全验证/i.test(all);
}

export function isEmailFormText(text) {
  return /Submit Your Email|verify your email address|Before you can join Nairaland/i.test(text);
}

export function isEmailSentText(text) {
  return /Please Check Your E-Mail|We have just sent you an e-mail/i.test(text);
}

export function isConfirmLinkInvalidText(text) {
  return /Email confirmation unsuccessful|confirmation unsuccessful|invalid.*validcode|expired/i.test(text);
}

export function isUsernameTakenText(text) {
  return /username.*(?:already|taken|exists|not available|unavailable|in use)|(?:already|taken).*username|this username is not available/i.test(text);
}

export function isRegisterSuccessText(text, username = '') {
  const hasLogout = /Logout|Sign Out|Log out|My Posts|Profile/i.test(text) && /Welcome/i.test(text);
  if (hasLogout) return true;
  if (username && new RegExp(`Welcome[,\\s]+${username.replace(/[^A-Za-z0-9_]/g, '')}`, 'i').test(text)) return true;
  return /Registration successful|Successfully registered|Welcome to Nairaland/i.test(text);
}

export function buildResult({
  accountRef,
  email,
  username = '',
  action,
  status,
  emailSent = false,
  loggedIn = false,
  dryRun = false,
  nextStep = null,
  checkedAt,
} = {}) {
  return {
    accountRef: nonEmptyString(accountRef) ? accountRef : '',
    email: nonEmptyString(email) ? email : '',
    username: nonEmptyString(username) ? username : '',
    action: nonEmptyString(action) ? action : '',
    status: nonEmptyString(status) ? status : 'unknown',
    emailSent: Boolean(emailSent),
    loggedIn: Boolean(loggedIn),
    dryRun: Boolean(dryRun),
    nextStep: nonEmptyString(nextStep) ? nextStep : null,
    checkedAt: nonEmptyString(checkedAt) ? checkedAt : new Date().toISOString(),
  };
}
