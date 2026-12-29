// facebook.page_register 的纯函数层：参数校验、登录/风控文案识别、主页 URL 解析。
// 不 import 浏览器 / sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'facebook.page_register';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';
export const ACCOUNT_REF_MAX = 128;
export const PARAM_ERROR = 'invalid_params';

export const TIMEOUT_DEFAULT_MS = 300000;
export const TIMEOUT_MIN_MS = 30000;
export const TIMEOUT_MAX_MS = 900000;

const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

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

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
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

function asOptionalString(value, name, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`${name} must be at most ${max} characters`);
  return trimmed === '' ? null : trimmed;
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

export function parseWebsiteUrl(raw) {
  if (!nonEmptyString(raw)) return null;
  const text = raw.trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw invalid('website must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalid('website must use http/https');
  }
  if (!url.hostname) throw invalid('website must include a hostname');
  if (text.length > 500) throw invalid('website must be at most 500 characters');
  return url.href;
}

/**
 * 参数归一：
 *   pageName     必填，1–75 字符
 *   category     必填，1–80 字符（Facebook 类别下拉匹配文本）
 *   bio          可选，1–255 字符
 *   website      可选，http/https 绝对地址
 *   dryRun       默认 true：只填表预览，不点「继续」/不创建
 *   accountRef   默认 facebook-main
 *   headless     默认 false
 *   timeoutMs    默认 300000，范围 30000–900000
 *   artifactDir  runner 注入，绝对路径
 *   profileDir   可选绝对路径
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const pageName = asOptionalString(input.pageName, 'pageName', 75);
  if (!pageName) throw invalid('pageName is required');
  const category = asOptionalString(input.category, 'category', 80);
  if (!category) throw invalid('category is required');

  const bio = asOptionalString(input.bio, 'bio', 255);
  const website = parseWebsiteUrl(input.website);
  const dryRun = asBoolean(input.dryRun, true, 'dryRun');
  const headless = asBoolean(input.headless, false, 'headless');

  let accountRef = asOptionalString(input.accountRef, 'accountRef', ACCOUNT_REF_MAX) ?? DEFAULT_ACCOUNT_REF;
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }

  let timeoutMs = asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs');
  timeoutMs = Math.min(Math.max(timeoutMs, TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);

  const artifactDir = asOptionalAbsoluteDir(input.artifactDir, 'artifactDir');
  if (!artifactDir) throw invalid('artifactDir is required and must be an absolute path');
  const profileDir = asOptionalAbsoluteDir(input.profileDir, 'profileDir');

  return {
    pageName,
    category,
    bio,
    website,
    dryRun,
    accountRef,
    headless,
    timeoutMs,
    artifactDir,
    profileDir,
  };
}

/* ------------------------------------------------------------------ */
/* 登录/风控/成功状态识别                                               */
/* ------------------------------------------------------------------ */

export function isAuthPath(rawUrl) {
  let pathname = '';
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    pathname = String(rawUrl ?? '');
  }
  return /^\/(?:login(?:\.php)?|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(pathname);
}

const LOGIN_REQUIRED_PATTERNS = [
  /尚未登录/,
  /请登录后再继续/,
  /log in to continue/i,
  /you must log in/i,
  /you need to log in/i,
  /请先登录/,
];

export function matchLoginRequired(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of LOGIN_REQUIRED_PATTERNS) {
    if (pattern.test(text)) return pattern.source;
  }
  return null;
}

const RISK_PATTERNS = [
  /temporarily (?:restricted|blocked|suspended)/i,
  /you(?:'| a)re posting too (?:fast|frequently)/i,
  /we limit how often you can (?:post|comment|like)/i,
  /action blocked/i,
  /automated (?:behavior|activity)/i,
  /unusual activity/i,
  /security check/i,
  /confirm your identity/i,
  /captcha/i,
  /checkpoint/i,
  /performing maintenance/i,
  /你(?:暂时|已被)?被?限制/,
  /操作已被阻止/,
  /异常活动/,
  /安全验证/,
  /验证码/,
  /账号被限制/,
  /需要验证身份/,
];

export function matchRiskControl(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RISK_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text.split(/\r?\n/).map((item) => item.trim()).find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

/** 找到匹配的类别选项：精确匹配优先，其次子串匹配（忽略大小写与多余空白）。 */
export function pickCategoryOption(options, wanted) {
  const list = (Array.isArray(options) ? options : [])
    .map((item) => String(item ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const target = String(wanted ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!target) return null;
  const lower = list.map((text) => ({ text, key: text.toLowerCase() }));
  const exact = lower.find((item) => item.key === target);
  if (exact) return exact.text;
  const contains = lower.find((item) => item.key.includes(target));
  if (contains) return contains.text;
  const reverse = lower.find((item) => item.key.length >= 3 && target.includes(item.key));
  return reverse ? reverse.text : null;
}

/** 从链接 / URL 中解析 Facebook 公共主页 id（/profile.php?id=... 或 /<slug>-<digits>）。 */

/** 解析创建页的公共主页名称校验错误（如 Facebook 拒绝大小写写法并给出建议名）。 */
export function extractNameValidationError(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const re = /名称\s*[“"]([^”"]+)[”"]\s*无效[^。]*。?\s*(?:我们建议使用\s*[“"]([^”"]+)[”"])?|输入公共主页名称(?:（必填）)?无效|名称[^。]{0,40}无效|name[^.]{0,40}invalid|invalid name/i;
  const match = text.match(re);
  if (!match) return null;
  const raw = match[0].replace(/\s+/g, ' ').trim().slice(0, 200);
  const suggested = text.match(/建议使用\s*[“"]([^”"]+)[”"]|we suggest[^“"]*[“"]([^”"]+)[”"]/i);
  return {
    message: raw,
    rejectedName: match[1] ? String(match[1]).trim() : null,
    suggestedName: suggested ? String(suggested[1] || suggested[2] || '').trim() || null : null,
  };
}

/** 识别 Facebook 临时创建限制（如「你近期创建的公共主页数量过多，请稍后再试」）。 */
export function extractCreationRateLimitError(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const match = text.match(/你近期创建的公共主页数量过多[^。]*。?|创建(?:的)?公共主页数量过多[^。]*。?|you(?:'ve| have) created too many (?:pages|profiles)[^.]*\.?|too many (?:pages|profiles) created recently[^.]*\.?/i);
  return match ? match[0].replace(/\s+/g, ' ').trim().slice(0, 200) : null;
}

export function extractPageId(raw) {
  const text = String(raw ?? '');
  const q = text.match(/[?&]id=(\d{5,})/);
  if (q) return q[1];
  const slug = text.match(/(?:facebook\.com)?\/(?:[^/?#]+\/)*([A-Za-z0-9._-]+-)?(\d{8,})(?:[/?#]|$)/);
  if (slug) return slug[2];
  const plain = text.match(/^(\d{8,})$/);
  return plain ? plain[1] : null;
}

export function pageUrlForId(pageId) {
  if (/^\d{3,}$/.test(String(pageId ?? ''))) return `https://www.facebook.com/profile.php?id=${pageId}`;
  return null;
}

/** 从页面锚点里找名称匹配的主页链接；返回 {pageId,url,name} 或 null。 */
export function findCreatedPage(anchors, pageName) {
  const wanted = String(pageName ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const list = Array.isArray(anchors) ? anchors : [];
  for (const item of list) {
    const href = String(item?.href ?? '');
    const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!href || !text) continue;
    if (!/facebook\.com/i.test(href) && !href.startsWith('/')) continue;
    if (wanted && text.toLowerCase() !== wanted) continue;
    const id = extractPageId(href);
    if (id) return { pageId: id, url: pageUrlForId(id), name: text };
    if (/^\/[A-Za-z0-9._-]+\/?$/.test(href) && !/^\/(?:pages|me|profile\.php|login|settings|help)\b/i.test(href)) {
      return { pageId: null, url: `https://www.facebook.com${href.replace(/\/+$/, '')}`, name: text };
    }
  }
  return null;
}

export function buildResult({ status, options, page = null, previewPath = null, screenshots = [], steps = [], message = null }) {
  return {
    status,
    pageName: options?.pageName ?? '',
    category: options?.category ?? '',
    bio: options?.bio ?? null,
    website: options?.website ?? null,
    accountRef: options?.accountRef ?? DEFAULT_ACCOUNT_REF,
    pageId: page?.pageId ?? null,
    pageUrl: page?.url ?? null,
    previewPath: previewPath ?? null,
    screenshots: Array.isArray(screenshots) ? screenshots : [],
    steps: Array.isArray(steps) ? steps : [],
    message: message ?? null,
  };
}


/* ------------------------------------------------------------------ */
/* 终端每日创建配额（按本地自然日、按 accountRef 持久化）               */
/* ------------------------------------------------------------------ */

export const DAILY_CREATE_LIMIT = 1;

/** 终端本地时区的自然日 YYYY-MM-DD。 */
export function localDateKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 归一化持久状态；只保留 created / unconfirmed 两种会占用当日额度的记录。
 * 最多保留最近 100 条，避免状态文件无限增长。
 */
export function normalizeDailyState(raw, accountRef = DEFAULT_ACCOUNT_REF) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawEntries = Array.isArray(input.entries) ? input.entries : [];
  const entries = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') continue;
    const date = typeof item.date === 'string' ? item.date : '';
    const status = item.status === 'created' || item.status === 'unconfirmed' ? item.status : null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !status) continue;
    entries.push({
      date,
      pageName: typeof item.pageName === 'string' ? item.pageName.slice(0, 80) : null,
      pageId: typeof item.pageId === 'string' ? item.pageId.slice(0, 64) : null,
      status,
      at: typeof item.at === 'string' ? item.at : null,
    });
  }
  return {
    version: 1,
    accountRef: typeof accountRef === 'string' && accountRef ? accountRef : DEFAULT_ACCOUNT_REF,
    entries: entries.slice(-100),
  };
}

export function countCreationsOn(state, dateKey) {
  const entries = Array.isArray(state?.entries) ? state.entries : [];
  return entries.filter((e) => e.date === dateKey && (e.status === 'created' || e.status === 'unconfirmed')).length;
}

export function recordCreation(state, entry) {
  const base = normalizeDailyState(state, state?.accountRef);
  const normalized = normalizeDailyState({ entries: [entry] }, base.accountRef).entries[0];
  if (!normalized) return base;
  return {
    ...base,
    entries: [...base.entries, normalized].slice(-100),
  };
}
