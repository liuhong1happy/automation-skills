// autopartsforum.post 纯函数层：Auto Parts Forum（Invision Community）发主题帖。

export const SKILL_ID = 'autopartsforum.post';
export const SITE = Object.freeze({
  site: 'autopartsforum',
  name: 'Auto Parts Forum',
  origin: 'https://www.autopartsforum.com',
  submitUrl: 'https://www.autopartsforum.com/submit/',
  loginUrl: 'https://www.autopartsforum.com/login/',
  defaultAccountRef: 'autopartsforum-main',
});
export const DEFAULT_FORUM_ID = 42;
export const TIMEOUT_DEFAULT_MS = 180000;
export const TIMEOUT_MIN_MS = 15000;
export const TIMEOUT_MAX_MS = 900000;
export const TITLE_MAX = 150;
export const BODY_MAX = 8000;
export const ACCOUNT_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const FORUMS = Object.freeze({
  21: 'Help Finding The Right Auto Parts',
  20: 'General Auto Parts Discussion',
  34: 'Auto Parts Stores, Sellers & Suppliers',
  59: 'OE & OEM Auto Parts',
  24: 'Auto Parts Brands and Manufacturers',
  37: 'Auto Parts Training and Resources',
  38: 'Automotive Tools & Equipment',
  54: 'Used Auto Parts Forum',
  42: 'Auto Parts Classifieds',
  63: 'Automotive Aftermarket News',
  27: 'Automotive Brake Parts',
  28: 'Automotive Chassis, Steering & Suspension Parts',
  40: 'Automotive Heating, Cooling & AC Parts',
  29: 'Automotive Ignition, Battery & Electrical Parts',
  39: 'Automotive Engine & Drivetrain Parts',
  48: 'Automotive Wipers, Filters, Oil & Lubricants',
  22: 'Automotive Tires',
  26: 'Auto Body Parts & Accessories',
  43: 'Heavy Duty, Equipment, and Off-Highway Parts',
  65: '(EV) Electric Car and Truck Parts',
  53: 'General Automotive Discussion',
  41: 'Help With Car or Truck Repair',
  19: 'Modify Your Car or Truck',
  45: '4x4 Truck and Jeep Parts',
});

export const FORUM_ALIASES = Object.freeze({
  classifieds: 42,
  classified: 42,
  suppliers: 34,
  stores: 34,
  sellers: 34,
  general: 20,
  oem: 59,
  brands: 24,
  training: 37,
  tools: 38,
  used: 54,
  news: 63,
});

export class ParamError extends Error {
  constructor(code, message) { super(message); this.name = 'ParamError'; this.code = code; }
}
function invalid(message) { return new ParamError('invalid_params', message); }

export function normalizeForumId(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_FORUM_ID;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (FORUM_ALIASES[key]) return FORUM_ALIASES[key];
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 9999) throw invalid('forumId must be a positive integer or known alias (classifieds/suppliers/general/...)');
  return n;
}

export function forumName(id) {
  return FORUMS[id] || `Forum #${id}`;
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const rawTitle = typeof input.title === 'string' ? input.title : '';
  const title = rawTitle.replace(/\s+/g, ' ').trim();
  if (!title) throw invalid('title is required');
  if (title.length < 2) throw invalid('title must be at least 2 characters');
  if (title.length > TITLE_MAX) throw invalid(`title is too long (max ${TITLE_MAX})`);

  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (!body) throw invalid('body is required');
  if (body.length > BODY_MAX) throw invalid(`body is too long (max ${BODY_MAX})`);

  const forumId = normalizeForumId(input.forumId);

  let accountRef = typeof input.accountRef === 'string' && input.accountRef.trim() !== ''
    ? input.accountRef.trim()
    : SITE.defaultAccountRef;
  if (!ACCOUNT_REF_RE.test(accountRef)) throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  const headless = input.headless === true;

  let timeoutMs = TIMEOUT_DEFAULT_MS;
  if (input.timeoutMs !== undefined && input.timeoutMs !== null && input.timeoutMs !== '') {
    const n = Number(input.timeoutMs);
    if (!Number.isFinite(n)) throw invalid('timeoutMs must be a number');
    timeoutMs = Math.min(Math.max(Math.trunc(n), TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);
  }
  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  const artifactDir = typeof input.artifactDir === 'string' && input.artifactDir.trim() !== '' ? input.artifactDir.trim() : '';
  const vin = typeof input.vin === 'string' ? input.vin.trim() : '';
  if (vin.length > 64) throw invalid('vin is too long (max 64)');

  return { title, body, forumId, forumName: forumName(forumId), vin, accountRef, headless, dryRun, timeoutMs, artifactDir };
}

/** 从 ~/.ops/secrets/sites.json 的 site 凭据里取登录账号（不打印密码）。 */
export function pickCredentials(secrets, accountRef) {
  if (!secrets || typeof secrets !== 'object') return null;
  const ref = String(accountRef || '').trim();
  const candidates = [ref];
  if (ref === 'autopartsforum-main') candidates.push('autopartsforum');
  for (const key of candidates) {
    const entry = secrets[key];
    if (entry && typeof entry === 'object'
      && typeof entry.username === 'string' && entry.username.trim() !== ''
      && typeof entry.password === 'string' && entry.password !== '') {
      return { username: entry.username.trim(), password: entry.password };
    }
  }
  return null;
}

export function buildResult({
  status, dryRun = false, title = '', forumId = DEFAULT_FORUM_ID, forumNameText = '',
  topicUrl = null, topicId = null, moderationPending = false, nextStep = null, checkedAt,
} = {}) {
  return {
    site: 'autopartsforum',
    action: 'post',
    status: status || 'unknown',
    dryRun: Boolean(dryRun),
    title: title || '',
    forumId: forumId ?? null,
    forumName: forumNameText || forumName(forumId),
    topicUrl: topicUrl || null,
    topicId: topicId || null,
    moderationPending: Boolean(moderationPending),
    nextStep: nextStep || null,
    checkedAt: checkedAt || new Date().toISOString(),
  };
}
