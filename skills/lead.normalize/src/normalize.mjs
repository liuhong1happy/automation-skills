// lead.normalize 的纯逻辑层：电话/邮箱/用户名归一、稳定指纹、去重分组。
//
// 设计要点：
//   - 电话做 E.164-ish 归一（支持 +、00、国家码、本地前导 0、ext 后缀），
//     没有国家码又无法推断时明确标 invalid，不猜国家；
//   - 邮箱只 trim + lowercase（不做 gmail 去点/去加号这类会改变身份的裁剪）；
//   - 用户名 trim、去 @、小写；缺 username 时可从 profileUrl 推导；
//   - 指纹 = sha256(`site|account|identityType:normalizedIdentity`)；
//   - 无效记录不丢弃，逐条带 reasons 返回，并给出显式计数。

import { createHash, createHmac } from 'node:crypto';
import { domainToASCII } from 'node:url';

export const SKILL_ID = 'lead.normalize';
export const MAX_RECORDS = 10000;

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

function invalid(message) {
  return new InputError('invalid_params', message);
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function firstNonEmpty(obj, keys) {
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function objValue(value, keys) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return firstNonEmpty(value, keys);
  }
  return value;
}

/** 去掉协议、路径、端口、www 前缀，统一小写；用于稳定指纹。 */
export function normalizeSite(value) {
  let text = asString(value).trim();
  if (text === '') return '';
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = new URL(text).hostname;
  } catch {
    // 保持原文本，下面按主机名启发式处理。
  }
  text = text
    .split('/')[0]
    .split('?')[0]
    .split('#')[0]
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
    .trim()
    .toLowerCase();
  return text.replace(/^www\./, '');
}

export function normalizeAccount(value) {
  return asString(value).trim();
}

function normalizeCountryCode(value) {
  if (value === undefined || value === null || value === '') return '';
  const text = String(value).trim().replace(/^\+/, '').replace(/\s+/g, '');
  if (!/^\d{1,3}$/.test(text)) {
    throw invalid('defaultCountryCode must be 1–3 digits');
  }
  return text;
}

// ITU E.164 国家码（1–3 位）。用于判断「国家码后的 0」是不是本地中继 0，
// 避免把 +1 202-555-0123 误读成 +12 25550123。
const COUNTRY_CALLING_CODES = new Set([
  1, 7, 20, 27, 30, 31, 32, 33, 34, 36, 39, 40, 41, 43, 44, 45, 46, 47, 48, 49,
  51, 52, 53, 54, 55, 56, 57, 58, 60, 61, 62, 63, 64, 65, 66, 81, 82, 84, 86,
  90, 91, 92, 93, 94, 95, 98,
  211, 212, 213, 216, 218, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229,
  230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244,
  245, 246, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 260, 261,
  262, 263, 264, 265, 266, 267, 268, 269, 290, 291, 297, 298, 299,
  350, 351, 352, 353, 354, 355, 356, 357, 358, 359, 370, 371, 372, 373, 374,
  375, 376, 377, 378, 380, 381, 382, 383, 385, 386, 387, 389, 420, 421, 423,
  500, 501, 502, 503, 504, 505, 506, 507, 508, 509, 590, 591, 592, 593, 594,
  595, 596, 597, 598, 599, 670, 672, 673, 674, 675, 676, 677, 678, 679, 680,
  681, 682, 683, 685, 686, 687, 688, 689, 690, 691, 692, 850, 852, 853, 855,
  856, 880, 886, 960, 961, 962, 963, 964, 965, 966, 967, 968, 970, 971, 972,
  973, 974, 975, 976, 977, 992, 993, 994, 995, 996, 998,
]);

/**
 * 没有 defaultCountryCode 时，处理 `+2340803...` 这类「国家码后仍带本地中继 0」
 * 的写法。只有在国家码确实位于 E.164 列表中、去掉 0 后仍是 7–15 位时才改写。
 * 意大利（+39）的 0 是号码本身的一部分，不做处理。
 */
function stripTrunkZeroAfterCountryCode(body) {
  for (const ccLength of [1, 2, 3]) {
    if (body.length <= ccLength + 6) continue;
    if (body[ccLength] !== '0') continue;
    const countryCode = Number(body.slice(0, ccLength));
    if (!COUNTRY_CALLING_CODES.has(countryCode)) continue;
    if (countryCode === 39) continue; // 意大利号码保留前导 0。
    const rest = body.slice(ccLength).replace(/^0+/, '');
    const candidate = `${body.slice(0, ccLength)}${rest}`;
    if (candidate.length < body.length && /^\d{7,15}$/.test(candidate)) return candidate;
  }
  return body;
}

/**
 * E.164-ish 电话归一。
 * @param {unknown} raw
 * @param {string} defaultCountryCode 纯数字国家码，如 "234"
 */
export function normalizePhone(raw, defaultCountryCode = '') {
  const original = typeof raw === 'number' ? String(raw) : raw;
  const rawText = asString(original).trim();
  if (rawText === '') {
    return { raw: '', e164: null, national: null, valid: false, reason: 'empty' };
  }

  let text = rawText
    .replace(/^tel:\s*/i, '')
    .replace(/\s*(?:ext\.?|extension|转|x)\s*\d+\s*$/i, '')
    // +234 (0)803... / +44（0）20...：去掉国家码后的本地中继 0。
    .replace(/^(\+?\d{1,3})\s*[（(]\s*0\s*[)）]/, '$1');
  text = text.replace(/[^\d+]/g, '');

  let hasPlus = text.startsWith('+');
  let digits = hasPlus ? text.slice(1) : text;
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
    hasPlus = true;
  }

  if (!/^\d+$/.test(digits) || digits === '') {
    return { raw: rawText, e164: null, national: digits || null, valid: false, reason: 'invalid_characters' };
  }

  let national = digits;
  let e164 = null;
  let reason = null;

  if (hasPlus) {
    let body = digits;
    // +2340803...（国家码后仍带本地中继 0）→ +234803...
    if (defaultCountryCode && body.startsWith(defaultCountryCode)) {
      const rest = body.slice(defaultCountryCode.length);
      if (rest.startsWith('0')) body = defaultCountryCode + rest.replace(/^0+/, '');
    } else if (!defaultCountryCode) {
      // 没给国家码时也要收敛，否则同一号码会得到两个指纹。
      body = stripTrunkZeroAfterCountryCode(body);
    }
    e164 = `+${body}`;
  } else if (defaultCountryCode) {
    let local = digits.replace(/^0+/, '');
    if (local === '') local = digits;
    if (local.startsWith(defaultCountryCode) && local.length > defaultCountryCode.length + 5) {
      // 已带国家码但后面仍跟本地中继 0：2340803... -> 234803...
      // 意大利（+39）的前导 0 是号码本身，不剥离。
      let rest = local.slice(defaultCountryCode.length);
      if (rest.startsWith('0') && defaultCountryCode !== '39') {
        rest = rest.replace(/^0+/, '');
      }
      local = `${defaultCountryCode}${rest}`;
      e164 = `+${local}`;
    } else {
      e164 = `+${defaultCountryCode}${local}`;
    }
    national = local;
  } else {
    reason = 'missing_country_code';
  }

  if (e164) {
    const body = e164.slice(1);
    if (!/^[1-9]\d{6,14}$/.test(body)) {
      reason = body.length < 7 ? 'too_short' : body.length > 15 ? 'too_long' : 'invalid_format';
      e164 = null;
    }
  }

  return {
    raw: rawText,
    e164,
    national,
    valid: e164 !== null,
    reason: e164 !== null ? null : (reason ?? 'invalid_format'),
  };
}

export function normalizeEmail(raw) {
  const rawText = asString(raw).trim();
  if (rawText === '') {
    return { raw: '', normalized: null, valid: false, reason: 'empty' };
  }

  const lowered = rawText.toLowerCase();
  if (/\s/.test(lowered) || lowered.split('@').length !== 2) {
    return { raw: rawText, normalized: null, valid: false, reason: 'invalid_format' };
  }

  const [local, rawDomain] = lowered.split('@');
  if (
    local === ''
    || local.length > 64
    || local.startsWith('.')
    || local.endsWith('.')
    || local.includes('..')
  ) {
    return { raw: rawText, normalized: null, valid: false, reason: 'invalid_format' };
  }

  let domain;
  try {
    domain = domainToASCII(rawDomain).toLowerCase();
  } catch {
    return { raw: rawText, normalized: null, valid: false, reason: 'invalid_format' };
  }
  if (
    domain === ''
    || domain.startsWith('.')
    || domain.endsWith('.')
    || domain.includes('..')
    || !domain.includes('.')
  ) {
    return { raw: rawText, normalized: null, valid: false, reason: 'invalid_format' };
  }

  const normalized = `${local}@${domain}`;
  if (normalized.length > 254) {
    return { raw: rawText, normalized: null, valid: false, reason: 'too_long' };
  }

  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  const emailRe = new RegExp(
    `^[a-z0-9.!#$%&'*+/=?^_\`{|}~-]+@${label}(?:\\.${label})+$`,
  );
  if (!emailRe.test(normalized)) {
    return { raw: rawText, normalized: null, valid: false, reason: 'invalid_format' };
  }
  const tld = domain.split('.').pop();
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]{2,})$/.test(tld)) {
    return { raw: rawText, normalized: null, valid: false, reason: 'invalid_format' };
  }

  return { raw: rawText, normalized, valid: true, reason: null };
}

function usernameFromProfileUrl(url) {
  const text = asString(url).trim();
  if (text === '') return '';
  try {
    const parsed = new URL(text);
    const id = parsed.searchParams.get('id');
    if (id && /^\d{1,32}$/.test(id)) return `id:${id}`;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length > 0) {
      let last = segments[segments.length - 1];
      try {
        last = decodeURIComponent(last);
      } catch {
        // 保留未解码的原始段。
      }
      // /people/Name/123 与 profile.php?id=123 使用同一身份写法，避免同一人
      // 在采集与加好友链路里得到不同 username。
      if (/^\d{1,32}$/.test(last)) return `id:${last}`;
      return last;
    }
  } catch {
    // 不是 URL，按纯用户名处理。
  }
  return '';
}

/** 用户名归一：trim、去前导 @、小写；空值时可从 profileUrl 推导。 */
export function normalizeUsername(raw, profileUrl = '') {
  let text = asString(raw).trim();
  const rawText = text;
  if (text === '' && profileUrl) text = usernameFromProfileUrl(profileUrl);
  if (text === '') {
    return { raw: rawText, normalized: null, valid: false, reason: 'empty' };
  }

  text = text.replace(/^@+/, '').trim();
  if (/^https?:\/\//i.test(text)) {
    text = usernameFromProfileUrl(text) || text;
  }
  text = text.replace(/\/+$/, '');
  const normalized = text.toLowerCase();
  const valid = /^(?:[a-z0-9._-]{1,64}|id:\d{1,32})$/.test(normalized);
  return {
    raw: rawText || text,
    normalized: valid ? normalized : null,
    valid,
    reason: valid ? null : 'invalid_format',
  };
}

/**
 * 稳定指纹。identity 不存在时返回 null。
 *
 * 输入用 JSON 数组编码，而不是 `site|account|type:value` 拼接：后者里 site/account
 * 含分隔符时会产生碰撞（site='a|b',account='c' 与 site='a',account='b|c'）。
 *
 * 有 tenant secret 时用 HMAC-SHA-256；没有时退回普通 SHA-256。普通 SHA-256 对
 * 电话/邮箱这类低熵身份可被离线枚举，指纹若单独导出/共享应始终使用 HMAC。
 */
export function fingerprintOf(site, account, identity, secret = '') {
  if (!identity || typeof identity.value !== 'string' || identity.value === '') return null;
  const input = JSON.stringify([site, account, identity.type, identity.value]);
  if (typeof secret === 'string' && secret !== '') {
    return createHmac('sha256', secret).update(input, 'utf8').digest('hex');
  }
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function fingerprintSchemeOf(secret) {
  return typeof secret === 'string' && secret !== '' ? 'hmac-sha256' : 'sha256';
}

const CONSUMED_KEYS = new Set([
  'site', 'platform', 'host',
  'account', 'accountRef', 'account_ref', 'accountId', 'account_id', 'channel',
  'source', 'sourceUrl', 'source_url', 'first_source_url', 'sourceType', 'source_type',
  'phone', 'phoneNumber', 'phone_number', 'mobile', 'tel', 'whatsapp',
  'countryCode', 'country_code',
  'email', 'mail',
  'username', 'userName', 'handle',
  'profileUrl', 'profile_url', 'profile',
  'name', 'displayName', 'display_name',
  'externalUserId', 'external_user_id', 'userId', 'user_id',
  'kind', 'region', 'language',
  'intentScore', 'intent_score', 'grade', 'status',
  'firstSeenAt', 'first_seen_at', 'lastSeenAt', 'last_seen_at',
]);

function emptyErrors() {
  return { raw: '', normalized: null, e164: null, national: null, valid: false, reason: 'empty' };
}

function normalizeRecord(record, defaults, index) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return {
      index,
      valid: false,
      fingerprint: null,
      identity: null,
      site: defaults.defaultSite,
      account: defaults.defaultAccount,
      source: '',
      phone: emptyErrors(),
      email: emptyErrors(),
      username: emptyErrors(),
      name: '',
      profileUrl: '',
      externalUserId: '',
      kind: '',
      region: '',
      language: '',
      intentScore: null,
      grade: '',
      status: '',
      firstSeenAt: null,
      lastSeenAt: null,
      reasons: ['not_an_object'],
      extra: null,
    };
  }

  const siteRaw = firstNonEmpty(record, ['site', 'platform', 'host']);
  const site = normalizeSite(siteRaw) || defaults.defaultSite;
  const account = normalizeAccount(
    firstNonEmpty(record, ['account', 'accountRef', 'account_ref', 'accountId', 'account_id', 'channel']),
  ) || defaults.defaultAccount;
  const source = asString(
    firstNonEmpty(record, ['source', 'sourceUrl', 'source_url', 'first_source_url', 'sourceType', 'source_type']),
  ).trim();

  const profileUrl = asString(firstNonEmpty(record, ['profileUrl', 'profile_url', 'profile'])).trim();
  let countryCode = defaults.defaultCountryCode;
  let countryCodeError = false;
  const recordCountryCode = firstNonEmpty(record, ['countryCode', 'country_code']);
  if (recordCountryCode !== undefined) {
    try {
      countryCode = normalizeCountryCode(recordCountryCode) || defaults.defaultCountryCode;
    } catch {
      countryCodeError = true;
    }
  }

  const phoneRaw = objValue(
    firstNonEmpty(record, ['phone', 'phoneNumber', 'phone_number', 'mobile', 'tel', 'whatsapp']),
    ['e164', 'raw', 'number', 'phone'],
  );
  const emailRaw = objValue(
    firstNonEmpty(record, ['email', 'mail']),
    ['normalized', 'email', 'raw'],
  );
  const usernameRaw = objValue(
    firstNonEmpty(record, ['username', 'userName', 'handle']),
    ['normalized', 'username', 'raw'],
  );

  const phone = normalizePhone(phoneRaw, countryCode);
  const email = normalizeEmail(emailRaw);
  const username = normalizeUsername(usernameRaw, profileUrl);

  const externalUserId = asString(
    firstNonEmpty(record, ['externalUserId', 'external_user_id', 'userId', 'user_id']),
  ).trim();

  let identity = null;
  if (phone.valid) identity = { type: 'phone', value: phone.e164 };
  else if (email.valid) identity = { type: 'email', value: email.normalized };
  else if (username.valid) identity = { type: 'username', value: username.normalized };
  else if (externalUserId !== '') identity = { type: 'external_user_id', value: externalUserId };
  else if (source !== '') identity = { type: 'source', value: source };

  const reasons = [];
  if (countryCodeError) reasons.push('countryCode_invalid');
  if (phone.raw !== '' && !phone.valid) reasons.push(`phone_${phone.reason}`);
  if (email.raw !== '' && !email.valid) reasons.push(`email_${email.reason}`);
  if ((username.raw !== '' || profileUrl !== '') && !username.valid) {
    reasons.push(`username_${username.reason}`);
  }
  if (!identity) reasons.push('missing_identity');

  // null 原型：`__proto__` / `constructor` 等键只作为普通数据保存，不会污染原型。
  const extra = Object.create(null);
  for (const [key, value] of Object.entries(record)) {
    if (!CONSUMED_KEYS.has(key)) extra[key] = value;
  }

  return {
    index,
    valid: identity !== null,
    fingerprint: fingerprintOf(site, account, identity, defaults.fingerprintSecret),
    identity,
    site,
    account,
    source,
    phone,
    email,
    username,
    name: asString(firstNonEmpty(record, ['name', 'displayName', 'display_name'])).trim(),
    profileUrl,
    externalUserId,
    kind: asString(record.kind).trim(),
    region: asString(record.region).trim(),
    language: asString(record.language).trim(),
    intentScore: Number.isFinite(record.intentScore)
      ? record.intentScore
      : Number.isFinite(record.intent_score) ? record.intent_score : null,
    grade: asString(record.grade).trim(),
    status: asString(record.status).trim(),
    firstSeenAt: firstNonEmpty(record, ['firstSeenAt', 'first_seen_at']) ?? null,
    lastSeenAt: firstNonEmpty(record, ['lastSeenAt', 'last_seen_at']) ?? null,
    reasons,
    extra: defaults.includeExtra ? extra : null,
  };
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw invalid(`${name} must be a boolean`);
  return value;
}

export function normalizeParams(params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw invalid('params must be an object');
  }
  const { records } = params;
  if (!Array.isArray(records)) throw invalid('records must be an array');
  if (records.length > MAX_RECORDS) {
    throw invalid(`records must have at most ${MAX_RECORDS} entries`);
  }

  let fingerprintSecret = '';
  if (params.fingerprintSecret !== undefined && params.fingerprintSecret !== null) {
    if (typeof params.fingerprintSecret !== 'string') {
      throw invalid('fingerprintSecret must be a string');
    }
    if (params.fingerprintSecret.length > 512) {
      throw invalid('fingerprintSecret must be at most 512 characters');
    }
    fingerprintSecret = params.fingerprintSecret;
  }

  return {
    records,
    defaultSite: normalizeSite(params.defaultSite),
    defaultAccount: normalizeAccount(params.defaultAccount),
    defaultCountryCode: normalizeCountryCode(params.defaultCountryCode),
    includeExtra: asBoolean(params.includeExtra, true, 'includeExtra'),
    fingerprintSecret,
  };
}

/**
 * 归一 + 去重。所有输入都会出现在 records 里；有效记录按指纹分组，
 * 每组第一条是 canonical lead，其余进 duplicateIndexes。
 */
export function normalizeLeads({
  records,
  defaultSite = '',
  defaultAccount = '',
  defaultCountryCode = '',
  includeExtra = true,
  fingerprintSecret = '',
}) {
  const defaults = {
    defaultSite,
    defaultAccount,
    defaultCountryCode,
    includeExtra,
    fingerprintSecret: typeof fingerprintSecret === 'string' ? fingerprintSecret : '',
  };
  const normalized = records.map((record, index) => normalizeRecord(record, defaults, index));

  const groups = new Map();
  for (const record of normalized) {
    if (!record.valid) continue;
    if (!groups.has(record.fingerprint)) groups.set(record.fingerprint, []);
    groups.get(record.fingerprint).push(record.index);
  }

  const leads = [];
  const duplicateGroups = [];
  for (const [fingerprint, indexes] of groups) {
    const first = normalized[indexes[0]];
    const sources = [...new Set(indexes.map((index) => normalized[index].source).filter(Boolean))];
    const lead = {
      ...first,
      duplicateCount: indexes.length - 1,
      firstIndex: indexes[0],
      indexes: [...indexes],
      sources,
    };
    leads.push(lead);
    if (indexes.length > 1) {
      duplicateGroups.push({
        fingerprint,
        canonicalIndex: indexes[0],
        duplicateIndexes: indexes.slice(1),
        count: indexes.length,
        sources,
      });
    }
  }

  const invalidReasons = {};
  for (const record of normalized) {
    for (const reason of record.reasons) {
      invalidReasons[reason] = (invalidReasons[reason] ?? 0) + 1;
    }
  }

  const counts = {
    total: normalized.length,
    valid: normalized.filter((record) => record.valid).length,
    invalid: normalized.filter((record) => !record.valid).length,
    unique: leads.length,
    duplicates: normalized.filter((record) => record.valid).length - leads.length,
    duplicateGroups: duplicateGroups.length,
    invalidPhone: normalized.filter((record) => record.phone.raw !== '' && !record.phone.valid).length,
    invalidEmail: normalized.filter((record) => record.email.raw !== '' && !record.email.valid).length,
    invalidUsername: normalized.filter((record) => record.username.raw !== '' && !record.username.valid).length,
    missingIdentity: normalized.filter((record) => record.reasons.includes('missing_identity')).length,
  };

  return {
    records: normalized,
    leads,
    duplicateGroups,
    counts,
    invalidReasons,
    fingerprintScheme: fingerprintSchemeOf(defaults.fingerprintSecret),
  };
}
