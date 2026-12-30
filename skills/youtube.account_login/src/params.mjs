// youtube.account_login 纯函数：参数校验、Google 挑战/登录失败文案识别、登录态判定、频道信息解析。
// 不 import 浏览器或 sidecar 内部模块，node --test 可直接跑。

export const SKILL_ID = 'youtube.account_login';
export const DEFAULT_ACCOUNT_REF = 'youtube-main';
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
 *   action        check | login | logout | cdp_shot | cdp_act | cdp_close，默认 check
 *   email         可选 Google 账号邮箱（login 时必填，或从本地 secrets 读取）
 *   password      可选登录密码（不写日志/不返回；不传时从本地 secrets 读取）
 *   force         默认 false；已登录时是否清掉本地会话后强制重新登录
 *   leaveOpen     默认 false；遇到 need_human 时保留 Chrome 窗口供 cdp_shot/cdp_act 协作
 *   commands      cdp_act 的命令数组
 *   accountRef    默认 youtube-main
 *   headless      默认 false
 *   verifySeconds 默认 180，范围 0–600（有头模式遇到验证挑战时等待人工）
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
    commands,
    verifySeconds,
    timeoutMs,
    artifactDir,
    profileDir,
  };
}

function parseUrl(rawUrl) {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

export function isYoutubeUrl(rawUrl) {
  const url = parseUrl(rawUrl);
  if (!url) return false;
  return /(^|\.)youtube\.com$/i.test(url.hostname);
}

export function isGoogleAuthUrl(rawUrl) {
  const url = parseUrl(rawUrl);
  if (!url) return false;
  if (!/(^|\.)accounts\.google\.com$/i.test(url.hostname)) return false;
  return /^\/(?:ServiceLogin|signin|v3\/signin|AccountChooser|o\/oauth2|ServiceLogout|Logout|CheckCookie)/i.test(url.pathname);
}

export function isGoogleChallengeUrl(rawUrl) {
  const url = parseUrl(rawUrl);
  if (!url) return false;
  if (!/(^|\.)accounts\.google\.com$/i.test(url.hostname)) return false;
  if (/\/(?:accountchooser|twofactor|rejected)(?:\/|$)/i.test(url.pathname)) return true;
  // /v3/signin/challenge/pwd 是密码输入步骤本身，不算挑战；其余 challenge/* 视为挑战。
  const m = url.pathname.match(/\/challenge(?:\/([^/]+))?/i);
  if (!m) return false;
  return !m[1] || m[1].toLowerCase() !== 'pwd';
}

const CHALLENGE_PATTERNS = [
  /两步验证/,
  /2-?[Ss]tep Verification/,
  /验证您的身份/,
  /确认您的身份/,
  /Verify (?:it['’]?s|it is) you/i,
  /Verify your identity/i,
  /输入验证码/,
  /Enter the code/i,
  /输入您从身份验证器/,
  /使用您的身份验证器/,
  /Get a verification code/i,
  /获取验证码/,
  /passkey/i,
  /通行密钥/,
  /此浏览器或应用可能不安全/,
  /This browser or app may not be secure/i,
  /re-?captcha/i,
  /turnstile/i,
  /我不是机器人/,
  /I['’]?m not a robot/i,
  /选择一个账号/,
  /选择账号/,
  /Choose an account/i,
  /Check your phone/i,
  /查看您的手机/,
  /点按.*手机/,
  /Tap Yes on your phone/i,
  /安全验证/,
  /身份验证/,
  /We need to verify/i,
  /it['’]?s really you/i,
];

const LOGIN_ERROR_PATTERNS = [
  /找不到您的\s*Google\s*账号/,
  /Couldn['’]?t find your Google Account/i,
  /您输入的密码不正确/,
  /密码错误/,
  /Wrong password/i,
  /The password you entered is incorrect/i,
  /Enter a valid email or phone number/i,
  /请输入有效的电子邮件/,
  /Invalid email/i,
  /账号(?:已被)?停用/,
  /Your account has been disabled/i,
];

const RISK_PATTERNS = [
  /您的账号已被停用/i,
  /Your account has been (?:disabled|suspended|locked)/i,
  /账号(?:已被)?(?:停用|锁定|封禁)/,
  /Account (?:disabled|suspended|locked)/i,
  /Sorry, Google doesn['’]?t allow signing in/i,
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

/**
 * 登录态判定：头像/账号菜单 > Google 登录页 > 登录按钮 > google SID/SAPISID cookie。
 * 返回 'logged_in' | 'logged_out'。
 */
export function classifyYoutubeSession({
  onGoogleAuth = false,
  hasAvatar = false,
  hasAccountMenu = false,
  hasSignInButton = false,
  hasSid = false,
  hasSapisid = false,
} = {}) {
  if (hasAvatar || hasAccountMenu) return 'logged_in';
  if (onGoogleAuth) return 'logged_out';
  if (hasSignInButton) return 'logged_out';
  if (hasSid && hasSapisid) return 'logged_in';
  return 'logged_out';
}

export function parseChannelIdFromUrl(rawUrl) {
  let pathname = '';
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    pathname = String(rawUrl ?? '');
  }
  const m = pathname.match(/\/channel\/(UC[A-Za-z0-9_-]{10,})/);
  return m ? m[1] : null;
}

export function findChannelIdInLinks(links) {
  if (!Array.isArray(links)) return null;
  for (const link of links) {
    const id = parseChannelIdFromUrl(link);
    if (id) return id;
  }
  return null;
}

const GENERIC_CHANNEL_NAMES = [
  /^youtube studio$/i,
  /^youtube$/i,
  /^studio$/i,
  /^channel$/i,
  /^your channel$/i,
  /^channel content$/i,
  /^频道$/i,
  /^频道内容$/i,
  /^您的频道$/i,
  /^我的频道$/i,
];

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function stripStudioSuffix(value) {
  return cleanText(value)
    .replace(/\s*[-–—|]\s*YouTube Studio.*$/i, '')
    .replace(/\s*[-–—|]\s*YouTube.*$/i, '')
    .trim();
}

export function extractChannelName({ candidates = [], ogTitle = '', title = '' } = {}) {
  const all = [...(Array.isArray(candidates) ? candidates : []), ogTitle, title];
  for (const raw of all) {
    const value = stripStudioSuffix(raw);
    if (!value || value.length > 120) continue;
    if (GENERIC_CHANNEL_NAMES.some((re) => re.test(value))) continue;
    if (/@[\w.-]+/.test(value) && /gmail|googlemail/i.test(value)) continue;
    return value;
  }
  return null;
}

const GENERIC_ACCOUNT_NAMES = [
  /^账号$/i,
  /^帳戶$/i,
  /^account$/i,
  /^google\s*(?:账号|帳戶|account)$/i,
  /^头像$/i,
  /^avatar$/i,
  /^profile$/i,
  /^个人资料$/i,
];

export function extractAccountName({ avatarLabel = '', h1 = '', title = '' } = {}) {
  const candidates = [avatarLabel, h1, title];
  for (const raw of candidates) {
    const value = cleanText(raw)
      .replace(/^(?:Google\s*(?:账号|帳戶|Account))\s*[:：]\s*/i, '')
      .replace(/\s*[（(][^()（）]*@[^()（）]*[）)]\s*$/, '')
      .trim();
    if (!value || value.length > 120) continue;
    if (GENERIC_ACCOUNT_NAMES.some((re) => re.test(value))) continue;
    if (/^YouTube$/i.test(value)) continue;
    return value;
  }
  return null;
}
