// web.form_fill 的纯函数层：URL / 字段校验与结果整形。
// 不 import 浏览器 / sidecar 内部模块，`node --test` 可直接跑。
//
// 本 skill 只填字段，永不提交：
//   - submit=true 在参数校验阶段直接拒绝（invalid_params），连浏览器都不会启动；
//   - 提交属于各站点自己的 publish skill。

export const SKILL_ID = 'web.form_fill';
export const MAX_FIELDS = 100;
export const FIELD_TYPES = Object.freeze(['text', 'select', 'checkbox']);

export const TIMEOUT_DEFAULT_MS = 60000;
export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 120000;

const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FIELD_TYPE_SET = new Set(FIELD_TYPES);
const CHECKED_PATTERN = /^(?:true|1|yes|on|checked)$/i;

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

/** 只接受 http(s) 绝对地址；拒绝 javascript:/data:/file: 与带凭据的 URL。 */
export function parseHttpUrl(raw, name = 'url') {
  if (!nonEmptyString(raw)) {
    throw invalid(`${name} is required`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ParamError('url_not_allowed', `${name} is not a valid absolute URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ParamError('url_not_allowed', `${name} must use http/https, got ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new ParamError('url_not_allowed', `${name} must not contain credentials`);
  }
  return url;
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

function asOptionalAccountRef(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!nonEmptyString(value)) throw invalid('accountRef must be a non-empty string');
  const accountRef = value.trim();
  if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }
  return accountRef;
}

/**
 * 字段归一：
 *   {selector, value, type?}，type 默认 text，可选 text / select / checkbox。
 *   checkbox 的 value 统一成 boolean（true/1/yes/on/checked 视为勾选）。
 */
export function normalizeFields(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('fields must be a non-empty array');
  }
  if (raw.length > MAX_FIELDS) {
    throw invalid(`fields must contain at most ${MAX_FIELDS} entries`);
  }

  return raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw invalid(`fields[${index}] must be an object`);
    }
    if (!nonEmptyString(item.selector)) {
      throw invalid(`fields[${index}].selector is required`);
    }
    const type = item.type === undefined || item.type === null || item.type === ''
      ? 'text'
      : item.type;
    if (!FIELD_TYPE_SET.has(type)) {
      throw invalid(`fields[${index}].type must be one of ${FIELD_TYPES.join('/')}`);
    }
    if (!Object.prototype.hasOwnProperty.call(item, 'value')) {
      throw invalid(`fields[${index}].value is required`);
    }

    let value;
    if (type === 'checkbox') {
      if (typeof item.value === 'boolean') {
        value = item.value;
      } else if (typeof item.value === 'string') {
        value = CHECKED_PATTERN.test(item.value.trim());
      } else if (typeof item.value === 'number') {
        value = item.value !== 0;
      } else {
        throw invalid(`fields[${index}].value must be boolean or string for checkbox`);
      }
    } else {
      if (typeof item.value !== 'string' && typeof item.value !== 'number') {
        throw invalid(`fields[${index}].value must be a string or number`);
      }
      value = String(item.value);
    }

    return { selector: item.selector.trim(), value, type };
  });
}

/**
 * submit 只接受缺省 / false。任何 true 都硬拒绝：提交属于站点专属 publish skill。
 */
export function normalizeSubmit(value) {
  if (value === undefined || value === null || value === false) return false;
  if (value === true) {
    throw new ParamError(
      'invalid_params',
      'submit=true is refused: web.form_fill only fills fields; '
        + 'submission belongs to a site-specific publish skill',
    );
  }
  throw invalid('submit must be a boolean');
}

/**
 * 参数归一：
 *   url        必填，公网 http/https
 *   fields     必填，1..100 个 {selector, value, type?}
 *   accountRef 可选；提供时复用该 profile
 *   submit     永远为 false；传 true 直接 invalid_params
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  // 先判 submit：无论 fields 是否合法，submit=true 都立刻拒绝。
  const submit = normalizeSubmit(input.submit);

  return {
    url: parseHttpUrl(input.url, 'url').href,
    fields: normalizeFields(input.fields),
    submit,
    accountRef: asOptionalAccountRef(input.accountRef),
    timeoutMs: Math.min(
      Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
      TIMEOUT_MAX_MS,
    ),
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

/** 输出固定形状：填成功数量 + 未找到/未填成功的 selector 列表。 */
export function buildFormFillResult({ url, filled, missing } = {}) {
  return {
    url: nonEmptyString(url) ? url : null,
    filled: Number.isFinite(Number(filled)) ? Math.max(0, Math.round(Number(filled))) : 0,
    missing: Array.isArray(missing) ? missing.filter((value) => typeof value === 'string') : [],
  };
}
