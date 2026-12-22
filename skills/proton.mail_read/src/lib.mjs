// proton.mail_read 的纯函数层：参数校验、邮件 URL 判定、验证码/链接抽取与结果整形。
// 不 import 浏览器或 sidecar 内部模块，可在 `node --test` 中直接单测。

export const SKILL_ID = 'proton.mail_read';
export const MAIL_HOME = 'https://mail.proton.me/';
export const LOGIN_URL_PREFIX = 'https://account.proton.me/';

export const TIMEOUT_DEFAULT_MS = 120000;
export const TIMEOUT_MIN_MS = 15000;
export const TIMEOUT_MAX_MS = 600000;
export const MAX_ITEMS_DEFAULT = 10;
export const MAX_ITEMS_MAX = 50;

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
 *   accountRef  必填或默认 proton-main，A-Za-z0-9_-，最长 128
 *   query       可选搜索词（空 = 收件箱最近邮件）
 *   maxItems    默认 10，范围 1..50
 *   headless    默认 false（登录态在持久 profile；有头更稳）
 *   timeoutMs   默认 120000，范围 15000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const accountRef = nonEmptyString(input.accountRef) ? input.accountRef.trim() : 'proton-main';
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }
  const query = typeof input.query === 'string' ? input.query.trim().slice(0, 200) : '';
  const maxItemsRaw = asInteger(input.maxItems, MAX_ITEMS_DEFAULT, 'maxItems');
  const maxItems = Math.min(Math.max(maxItemsRaw, 1), MAX_ITEMS_MAX);
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
    TIMEOUT_MAX_MS,
  );
  const headless = typeof input.headless === 'boolean' ? input.headless : false;
  const includeBody = typeof input.includeBody === 'boolean' ? input.includeBody : true;
  return {
    accountRef,
    query,
    maxItems,
    headless,
    includeBody,
    timeoutMs,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

/** 当前页面是否在登录/验证墙（不是收件箱）。 */
export function isLoginWall(url, hasPasswordInput = false) {
  const raw = typeof url === 'string' ? url : '';
  let host = '';
  let path = '';
  try {
    const u = new URL(raw);
    host = u.hostname.toLowerCase();
    path = u.pathname.toLowerCase();
  } catch {
    return Boolean(hasPasswordInput);
  }
  if (host === 'account.proton.me') {
    if (/^\/(signup|login|signup-success|reset|forgot|verify)/.test(path)) return true;
    // account.proton.me 的 / 或 /u/0 也可能是登录跳转
    if (hasPasswordInput) return true;
  }
  if (/^\/(login|signin|sign-in|signup)\b/.test(path)) return true;
  return Boolean(hasPasswordInput);
}

/** 是否已经进入 Proton Mail 收件箱/邮件界面。 */
export function isMailboxUrl(url) {
  const raw = typeof url === 'string' ? url : '';
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (host !== 'mail.proton.me') return false;
    return Boolean(u.pathname.match(/^\/(u\/\d+\/)?(inbox|all-mail|search|starred|drafts|sent|archive|spam|trash|message)/));
  } catch {
    return false;
  }
}

/**
 * 从邮件正文抽取验证码与链接。
 * 验证码：6 位数字；或上下文（验证码/code/verification）附近的 4–8 位字母数字。
 * 链接：http(s) URL，去掉末尾标点，去重保序。
 */
export function extractCodesAndLinks(text) {
  const source = typeof text === 'string' ? text : '';
  const codes = [];
  const push = (value) => {
    const v = String(value).trim();
    if (v && !codes.includes(v)) codes.push(v);
  };

  const digitRe = /(?:^|[^\d])(\d{6})(?!\d)/g;
  let m;
  while ((m = digitRe.exec(source)) !== null) push(m[1]);

  const contextRe = /(?:验证码|校验码|确认码|code|verification|verify|otp|pin)[\s:：is]*([A-Za-z0-9]{4,8})/gi;
  while ((m = contextRe.exec(source)) !== null) {
    const token = m[1];
    if (/^\d+$/.test(token) && token.length < 4) continue;
    push(token);
  }

  const links = [];
  const urlRe = /https?:\/\/[^\s<>"'）)\]]+/g;
  while ((m = urlRe.exec(source)) !== null) {
    const clean = m[0].replace(/[.,;:!?]+$/g, '');
    if (clean && !links.includes(clean)) links.push(clean);
  }
  return { codes: codes.slice(0, 10), links: links.slice(0, 20) };
}

/** 从一段列表/正文文本猜主题、发件人、时间（失败字段为 null，不臆造）。 */
export function parseMailSummary(itemText) {
  const lines = String(itemText || '')
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return { subject: null, from: null, date: null };
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  const dateRe = /\b(?:\d{1,2}[:：]\d{2}|\d{1,2}\s+\w{3,9}|\w{3,9}\s+\d{1,2}|yesterday|ago|昨天|分钟前|小时前)\b/i;
  let from = null;
  let date = null;
  for (const line of lines) {
    if (!from && emailRe.test(line)) from = line.slice(0, 160);
    if (!date && dateRe.test(line)) date = line.slice(0, 60);
  }
  const subject = lines.find((line) => line !== from && line !== date) || lines[0] || null;
  return { subject, from, date };
}

export function buildMailResult({
  accountRef,
  query,
  loggedIn,
  emails,
  checkedAt,
  note,
} = {}) {
  const list = Array.isArray(emails) ? emails : [];
  return {
    accountRef: nonEmptyString(accountRef) ? accountRef.trim() : 'proton-main',
    query: nonEmptyString(query) ? query : '',
    loggedIn: Boolean(loggedIn),
    count: list.length,
    emails: list,
    checkedAt: nonEmptyString(checkedAt) ? checkedAt : new Date().toISOString(),
    ...(nonEmptyString(note) ? { note } : {}),
  };
}
