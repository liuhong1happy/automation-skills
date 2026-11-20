// nairaland.reply 的纯逻辑：URL 校验、参数归一、提交结果整形。
// 不 import sidecar 内部模块；ParamError 由入口转成 ctx.sdk.SkillError。

export const SITE = 'nairaland.com';
export const ACCOUNT_DEFAULT = 'nairaland-main';
export const ALLOWED_HOSTS = new Set(['www.nairaland.com', 'nairaland.com']);

export const BODY_MIN = 1;
export const BODY_MAX = 5000;

export const TIMEOUT_MIN = 30000;
export const TIMEOUT_MAX = 600000;
export const TIMEOUT_DEFAULT = 180000;

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ParamError(code, message);
}

export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

function normalizeOptionalDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') fail('invalid_param', `${name} must be a string`);
  return value;
}

/** sourceUrl 只做记录，不访问；仍要求 http(s) 绝对地址。 */
export function normalizeSourceUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') fail('invalid_param', 'sourceUrl must be a string');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    fail('invalid_param', 'sourceUrl must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail('invalid_param', `sourceUrl must be http(s): ${value}`);
  }
  if (url.username || url.password) {
    fail('invalid_param', 'sourceUrl must not contain credentials');
  }
  return url.href;
}

// 与内置 nairaland.post 一致的限流/过载提示（含 Chrome 自动翻译后的中文）。
const RATE_LIMIT_PATTERNS = [
  /before submitting this post/i,
  /another post so soon/i,
  /(?:server|site) is (?:currently )?(?:under (?:heavy|high) load|overloaded|experiencing (?:a )?(?:heavy|high) load)/i,
  /请稍等片刻再提交此帖/,
  /服务器目前负载过高/,
  /服务器负载过高/,
  /服务器目前(?:负载|压力)(?:过|较)高/,
  /发帖(?:太|过)频/,
  /回帖(?:太|过)频/,
];

/**
 * 从页面可见文字里识别限流/过载提示，命中返回那一行（截断 200 字符）。
 * 纯函数，便于单测。
 * @param {string} text
 * @returns {string | null}
 */
export function matchRateLimitNotice(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RATE_LIMIT_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

/**
 * 只在错误/提示容器里找限流文案；帖子页有回复（UGC）时忽略整页文本，
 * 避免网友回复里的「before submitting this post」等文字被误判。
 * 纯函数，便于单测。
 */
export function selectNoticeText({ alertText = '', bodyText = '', hasFormFields = true } = {}) {
  const alerts = typeof alertText === 'string' ? alertText.trim() : '';
  if (alerts !== '') return alerts.slice(0, 4000);
  if (hasFormFields) return '';
  return typeof bodyText === 'string' ? bodyText.slice(0, 4000) : '';
}

/**
 * 只接受 `https://www.nairaland.com/<数字>/<slug>` 形式的帖子页。
 * 版块列表页（`/autos`、`/autos/2`）与相似域名都会被拒绝。
 */
export function parseThreadUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail('url_not_allowed', 'threadUrl is required');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail('url_not_allowed', `not a valid absolute URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail('url_not_allowed', `unsupported protocol: ${url.protocol}`);
  }
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    fail('url_not_allowed', `host not allowed: ${url.hostname}`);
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2 || segments.length > 3 || !/^\d+$/.test(segments[0])) {
    fail(
      'url_not_allowed',
      'threadUrl must look like https://www.nairaland.com/<id>/<slug>',
    );
  }
  if (segments.length === 3 && !/^\d+$/.test(segments[2])) {
    fail('url_not_allowed', 'threadUrl page segment must be numeric');
  }

  const id = segments[0];
  const slug = segments[1];
  if (!/^[^/?#]+$/.test(slug)) {
    fail('url_not_allowed', `thread slug not allowed: ${slug}`);
  }
  const baseUrl = `${url.origin}/${id}/${slug}`;
  return {
    id,
    slug,
    host,
    origin: url.origin,
    baseUrl,
    threadUrl: baseUrl,
  };
}

/** 判断跳转后的 URL 是否仍在同一个帖子下（允许 /<page> 与 #postId）。 */
export function threadPathMatches(rawUrl, thread) {
  try {
    const url = new URL(rawUrl);
    if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) return false;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length < 2) return false;
    return segments[0] === thread.id && segments[1] === thread.slug;
  } catch {
    return false;
  }
}

/** 提交后仍停在发帖/登录路径，说明结果不可信。 */
export function isReplyFormPath(rawUrl) {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return (
      pathname.includes('do_newpost')
      || pathname.includes('newreply')
      || pathname === '/login'
      || pathname.startsWith('/login/')
    );
  } catch {
    return true;
  }
}

/**
 * 参数归一。dryRun 默认 true，只有显式 false 才提交；正文按原始字符数校验
 * 1–5000，纯空白同样拒绝。
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const thread = parseThreadUrl(input.threadUrl);

  if (typeof input.body !== 'string') {
    fail('invalid_param', 'body is required');
  }
  if (input.body.length < BODY_MIN || input.body.length > BODY_MAX) {
    fail('invalid_param', `body must be ${BODY_MIN}-${BODY_MAX} characters`);
  }
  if (input.body.trim() === '') {
    fail('invalid_param', 'body must not be blank');
  }

  const dryRun = input.dryRun === undefined ? true : input.dryRun;
  if (typeof dryRun !== 'boolean') {
    fail('invalid_param', 'dryRun must be a boolean');
  }

  let vin = null;
  if (input.vin !== undefined && input.vin !== null && input.vin !== '') {
    if (typeof input.vin !== 'string' || input.vin.trim() === '') {
      fail('invalid_param', 'vin must be a non-empty string');
    }
    vin = input.vin.trim();
  }

  if (input.accountRef !== undefined) {
    if (typeof input.accountRef !== 'string' || input.accountRef.trim() === '') {
      fail('invalid_param', 'accountRef must be a non-empty string');
    }
  }
  const accountRef = typeof input.accountRef === 'string' && input.accountRef.trim() !== ''
    ? input.accountRef.trim()
    : ACCOUNT_DEFAULT;

  return {
    ...thread,
    body: input.body,
    dryRun,
    vin,
    sourceUrl: normalizeSourceUrl(input.sourceUrl),
    accountRef,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT), TIMEOUT_MIN, TIMEOUT_MAX),
    profileDir: normalizeOptionalDir(input.profileDir, 'profileDir'),
    artifactDir: normalizeOptionalDir(input.artifactDir, 'artifactDir'),
  };
}

/** 入口返回值：replyUrl 只在 dryRun=false 且确认成功后出现；sourceUrl 仅记录。 */
export function buildResult({ threadUrl, dryRun, replyUrl, sourceUrl }) {
  if (typeof threadUrl !== 'string' || threadUrl.trim() === '') {
    fail('invalid_param', 'threadUrl is required');
  }
  const result = { site: SITE, threadUrl, dryRun: Boolean(dryRun) };
  if (typeof replyUrl === 'string' && replyUrl.trim() !== '') {
    result.replyUrl = replyUrl;
  }
  if (typeof sourceUrl === 'string' && sourceUrl.trim() !== '') {
    result.sourceUrl = sourceUrl.trim();
  }
  return result;
}
