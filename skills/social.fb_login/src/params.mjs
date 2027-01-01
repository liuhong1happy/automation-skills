// 参数归一与平台配置（纯函数，单测直接覆盖）。
export class InputError extends Error {
  constructor(message) {
    super(message);
    this.code = 'invalid_params';
  }
}

export const PLATFORMS = Object.freeze({
  instagram: Object.freeze({
    id: 'instagram',
    defaultAccountRef: 'instagram-main',
    loginUrl: 'https://www.instagram.com/',
    homeUrl: 'https://www.instagram.com/',
    cookies: Object.freeze(['sessionid']),
    facebookLoginText: /用 Facebook 登录|Log in with Facebook|Continue with Facebook|Login with Facebook/i,
    loggedInText: /新建帖子|New post|Your story|你的快拍|私信|Messages|Explore|探索/i,
    loginWallText: /登录 Instagram|Log in to Instagram|手机号、账号或邮箱|Phone number, username, or email/i,
  }),
  tiktok: Object.freeze({
    id: 'tiktok',
    defaultAccountRef: 'tiktok-main',
    loginUrl: 'https://www.tiktok.com/login',
    homeUrl: 'https://www.tiktok.com/',
    cookies: Object.freeze(['sessionid', 'sessionid_ss']),
    facebookLoginText: /使用 Facebook 登录|Continue with Facebook|Log in with Facebook|Login with Facebook/i,
    loggedInText: /上传|Upload|Profile|个人资料|For You|为你推荐|Following|关注/i,
    loginWallText: /登录 TikTok|Log in to TikTok|使用二维码登录|Log in with QR code/i,
  }),
});

export const AUTH_PATH_RE = /\/login|\/signin|\/sign_in|\/accounts\/login|\/accounts\/password\/reset/i;
export const TWO_STEP_PATH_RE = /two_step_verification|\/checkpoint\/|\/login\/checkpoint/i;
export const NO_ACCOUNT_RE = /未找到账户|Couldn't find your account|Couldn't find an account|couldn't find your account|找不到你的账户|找不到您的账户|No account found/i;
export const CHALLENGE_TEXT_RE = /进行人机身份验证|verify you are human|i'?m not a robot|请验证您是真人|正在进行安全验证|just a moment|temporarily blocked|we limit how often|unusual activity|操作过于频繁|账号已被限制|账号已被锁定|安全检查/i;

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const platform = String(input.platform || '').trim().toLowerCase();
  if (!platform || !PLATFORMS[platform]) throw new InputError('platform must be instagram or tiktok');

  const action = input.action === undefined || input.action === null || input.action === ''
    ? 'login'
    : String(input.action).trim().toLowerCase();
  if (action !== 'check' && action !== 'login') throw new InputError('action must be check or login');

  let accountRef = input.accountRef === undefined || input.accountRef === null || input.accountRef === ''
    ? PLATFORMS[platform].defaultAccountRef
    : String(input.accountRef).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(accountRef)) {
    throw new InputError('accountRef must match [A-Za-z0-9._-] and start with a letter or digit');
  }

  const opts = { platform, action, accountRef };
  if (input.email !== undefined && input.email !== null && input.email !== '') {
    if (typeof input.email !== 'string') throw new InputError('email must be a string');
    opts.email = input.email.trim();
  }
  if (input.password !== undefined && input.password !== null && input.password !== '') {
    if (typeof input.password !== 'string') throw new InputError('password must be a string');
    opts.password = input.password;
  }
  if (input.headless !== undefined && typeof input.headless !== 'boolean') throw new InputError('headless must be a boolean');
  opts.headless = input.headless === true;

  const verify = input.verifySeconds === undefined || input.verifySeconds === null ? 180 : Number(input.verifySeconds);
  if (!Number.isInteger(verify) || verify < 0 || verify > 600) throw new InputError('verifySeconds must be an integer 0-600');
  opts.verifySeconds = verify;

  const timeout = input.timeoutMs === undefined || input.timeoutMs === null ? 300000 : Number(input.timeoutMs);
  if (!Number.isFinite(timeout) || timeout < 30000 || timeout > 900000) throw new InputError('timeoutMs must be 30000-900000');
  opts.timeoutMs = timeout;
  return opts;
}

/** 判定「需要人工处理」的页面类型。返回 null 表示不是验证/拦截面。 */
export function classifyAuthPage({ url = '', text = '', hasCaptchaDom = false } = {}) {
  const t = String(text || '');
  if (TWO_STEP_PATH_RE.test(String(url || '')) || hasCaptchaDom || CHALLENGE_TEXT_RE.test(t)) {
    return 'challenge';
  }
  if (/password\/reset/i.test(String(url || '')) && NO_ACCOUNT_RE.test(t)) {
    return 'no_linked_account';
  }
  return null;
}

/** 通过 cookie 名判断平台登录态（sessionid 存在即视为已登录）。 */
export function hasPlatformSessionCookie(platform, cookies = []) {
  const names = new Set(PLATFORMS[platform]?.cookies || []);
  return (Array.isArray(cookies) ? cookies : []).some((c) => c && names.has(c.name) && String(c.value || '').trim() !== '');
}

export function isFacebookLoginUrl(url = '') {
  return /facebook\.com\/(?:login|oidc)|facebook\.com\/two_step_verification|facebook\.com\/checkpoint/i.test(String(url || ''));
}
