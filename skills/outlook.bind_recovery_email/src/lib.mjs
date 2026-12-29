// outlook.bind_recovery_email 的纯函数层：参数校验、profile/账号名推导、
// 本机口令选择、Microsoft 页面状态判断与验证码抽取。
// 不 import 浏览器或 sidecar 内部模块，可在 `node --test` 中直接单测。

export const SKILL_ID = 'outlook.bind_recovery_email';
export const LOGIN_URL = 'https://login.live.com/';
export const SECURITY_URL = 'https://account.live.com/proofs/Manage';
export const PASSWORD_CHANGE_URL = 'https://account.live.com/password/Change';
export const GMAIL_URL = 'https://mail.google.com/mail/u/0/';
export const DEFAULT_BACKUP_EMAIL = 'liuhong1.happy@gmail.com';
export const DEFAULT_GMAIL_PROFILES = ['gmail-main', 'youtube-main'];
export const GMAIL_SEARCH_QUERY = 'from:microsoft newer_than:1d';

export const TIMEOUT_DEFAULT_MS = 600000;
export const TIMEOUT_MIN_MS = 30000;
export const TIMEOUT_MAX_MS = 1800000;

const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_PATTERN = /^\d{4,10}$/;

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

export function normalizeEmail(raw, field) {
  if (!nonEmptyString(raw)) throw invalid(`${field} is required`);
  const email = raw.trim();
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    throw invalid(`${field} must be a valid email address`);
  }
  return email;
}

/** 由邮箱推导持久 Chrome profile 名：outlook-<localpart 小写，非字母数字替换为 ->。 */
export function accountRefOf(email) {
  const local = String(email || '').trim().toLowerCase().split('@')[0] || 'main';
  const slug = local.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 96) || 'main';
  return `outlook-${slug}`;
}

/**
 * 参数归一：
 *   email         必填（要绑定备用邮箱的 Hotmail/Outlook 账号）
 *   password      可选（当前口令）；留空时从本机 ~/.ops/secrets/sites.json 读取
 *   backupEmail   默认 liuhong1.happy@gmail.com，必须与 email 不同
 *   newPassword   可选：绑定完成后把账号口令改为该值（8–16 位，Microsoft 上限 16）
 *   code          可选：人工提供验证码（不读 Gmail）
 *   gmailProfile  可选：读取验证码用的持久 profile；留空按 gmail-main → youtube-main 依次尝试
 *   accountRef    默认 outlook-<localpart>
 *   dryRun        默认 true（只检查登录与绑定状态，不发送验证码、不改密）
 *   headless      默认 false
 *   timeoutMs     默认 600000，范围 30000..1800000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const email = normalizeEmail(input.email, 'email');
  const password = typeof input.password === 'string' ? input.password : '';

  const backupEmail = nonEmptyString(input.backupEmail)
    ? normalizeEmail(input.backupEmail, 'backupEmail')
    : DEFAULT_BACKUP_EMAIL;
  if (backupEmail.toLowerCase() === email.toLowerCase()) {
    throw invalid('backupEmail must be different from email');
  }

  let newPassword = '';
  if (input.newPassword !== undefined && input.newPassword !== null && input.newPassword !== '') {
    if (typeof input.newPassword !== 'string') throw invalid('newPassword must be a string');
    newPassword = input.newPassword;
    if (newPassword.length < 8 || newPassword.length > 16) {
      throw invalid('newPassword must be 8-16 characters (Microsoft account password limit)');
    }
  }

  let code = '';
  if (input.code !== undefined && input.code !== null && input.code !== '') {
    code = String(input.code).trim();
    if (!CODE_PATTERN.test(code)) throw invalid('code must be 4-10 digits');
  }

  const accountRef = nonEmptyString(input.accountRef)
    ? input.accountRef.trim()
    : accountRefOf(email);
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }

  let gmailProfile = '';
  if (nonEmptyString(input.gmailProfile)) {
    gmailProfile = input.gmailProfile.trim();
    if (!ACCOUNT_REF_PATTERN.test(gmailProfile)) {
      throw invalid('gmailProfile must match A-Za-z0-9_- (max 128)');
    }
  }

  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  const headless = typeof input.headless === 'boolean' ? input.headless : false;
  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
    TIMEOUT_MAX_MS,
  );

  return {
    email,
    password,
    backupEmail,
    newPassword,
    code,
    accountRef,
    gmailProfile,
    dryRun,
    headless,
    timeoutMs,
    profileDir: nonEmptyString(input.profileDir) && input.profileDir.startsWith('/') ? input.profileDir : null,
    artifactDir: nonEmptyString(input.artifactDir) && input.artifactDir.startsWith('/') ? input.artifactDir : null,
  };
}

/**
 * 从本机 ~/.ops/secrets/sites.json 选择口令：
 *   优先 accountRef 与 outlook-<localpart> 等键（username 必须与 email 一致），
 *   其次扫描 username 与 email 相同的条目（忽略大小写）。
 */
export function pickSecret(secrets, email, accountRef = '') {
  if (!secrets || typeof secrets !== 'object') return null;
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;
  const local = target.split('@')[0];
  const candidates = [
    accountRef,
    `outlook-${local}`,
    `outlook-${target}`,
    target,
    'outlook',
    'hotmail',
  ].filter(Boolean);
  for (const key of candidates) {
    const entry = secrets[key];
    if (!entry || typeof entry !== 'object') continue;
    const entryUser = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    if (entryUser && entryUser !== target) continue;
    if (typeof entry.password === 'string' && entry.password !== '') return entry.password;
  }
  for (const entry of Object.values(secrets)) {
    if (!entry || typeof entry !== 'object') continue;
    const entryUser = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    if (entryUser !== target) continue;
    if (typeof entry.password === 'string' && entry.password !== '') return entry.password;
  }
  return null;
}

/** Microsoft 安全代码邮件里显示的脱敏地址：So**2@hotmail.com。 */
export function maskEmail(email) {
  const raw = String(email || '').trim();
  const at = raw.lastIndexOf('@');
  if (at <= 0) return raw;
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1).toLowerCase();
  if (local.length <= 2) return `${local.slice(0, 1)}**@${domain}`;
  return `${local.slice(0, 2)}**${local.slice(-1)}@${domain}`;
}

/** 从邮件正文/页面文本抽取安全代码（优先带「安全代码 / security code」上下文）。 */
export function extractCode(text) {
  const body = String(text || '');
  const explicit = body.match(/(?:安全代码|安全驗證碼|安全性驗證碼|一次性代码|驗證碼|security\s*code|verification\s*code|code)[：:\s]*([0-9]{4,8})/i);
  if (explicit) return explicit[1];
  const standalone = body.match(/\b([0-9]{6})\b/);
  return standalone ? standalone[1] : null;
}

// --- Microsoft 帐户页面状态判断（中/英文界面） ---------------------------------

export function isPasskeyPrompt(text, url = '') {
  return /fido\/create/i.test(url)
    || /正在设置密钥|Setting up your passkey|setting up passkey/i.test(text);
}

export function isStaySignedIn(text) {
  return /保持登录|Stay signed in/i.test(text);
}

export function hasUsePasswordOption(text) {
  return /使用密码|Use your password/i.test(text);
}

export function isLoginWall(text) {
  return /电子邮件或电话号码|Email or phone|输入你的密码|Enter your password/i.test(text);
}

export function isLoginError(text) {
  return /帐户或密码不正确|账户或密码不正确|密码不正确|密码错误|Your account or password is incorrect|That password is incorrect|account has been locked|帐户已被锁定|账户已被锁定|尝试次数过多|Too many (?:failed|attempts)/i.test(text);
}

export function isInterruptPage(text, url = '') {
  return /interrupt\/credentialaction/i.test(url)
    || /帮助保护你的帐户|Help protect your account/i.test(text)
    || /添加电子邮件地址，以便|Add an email address so/i.test(text);
}

export function isProofsPage(text, url = '') {
  if (!/account\.live\.com\/proofs\/Manage/i.test(url)) return false;
  return true;
}

export function isProofsPageText(text) {
  return /证明你的身份的方法|Ways to prove who you are|管理 Microsoft 帐户的登录和验证方法|Manage how you sign in/i.test(text);
}

export function isCodePage(text) {
  return /输入你的代码|Enter your code|输入我们发送到|Enter the code we sent/i.test(text);
}

export function isCodeRejected(text) {
  return /代码不正确|此代码无效|该代码无效|代码已过期|Incorrect code|code is incorrect|code is invalid|code has expired|code.*expired/i.test(text);
}

export function hasAddOption(text) {
  return /添加另一种登录帐户的方式|Add a way to sign in|添加登录方式|Add sign-in method|添加一种登录方式/i.test(text);
}

export function isBackupBound(proofsText, backupEmail) {
  const target = String(backupEmail || '').trim().toLowerCase();
  if (!target) return false;
  return String(proofsText || '').toLowerCase().includes(target);
}

export function buildResult({
  accountRef,
  email,
  backupEmail,
  status,
  alreadyBound = false,
  passwordChanged = false,
  codeSource = null,
  dryRun = false,
  nextStep = null,
  checkedAt,
} = {}) {
  return {
    accountRef: nonEmptyString(accountRef) ? accountRef : '',
    email: nonEmptyString(email) ? email : '',
    backupEmail: nonEmptyString(backupEmail) ? backupEmail : '',
    status: nonEmptyString(status) ? status : 'unknown',
    alreadyBound: Boolean(alreadyBound),
    passwordChanged: Boolean(passwordChanged),
    codeSource: codeSource === 'gmail' || codeSource === 'param' ? codeSource : null,
    dryRun: Boolean(dryRun),
    nextStep: nonEmptyString(nextStep) ? nextStep : null,
    checkedAt: nonEmptyString(checkedAt) ? checkedAt : new Date().toISOString(),
  };
}
