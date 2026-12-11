// proxy.check 的纯函数层：参数校验、探针响应解析与结果整形。
// 不 import 浏览器 / sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'proxy.check';
export const DEFAULT_PROBE_URL = 'https://ifconfig.co/json/';

export const TIMEOUT_DEFAULT_MS = 20000;
export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 60000;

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
export function parseHttpUrl(raw, name = 'probeUrl') {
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

/**
 * 参数归一：
 *   expectedCountry  可选 ISO-2，大小写不敏感，统一转大写
 *   probeUrl         默认 https://ifconfig.co/json/
 *   timeoutMs        默认 20000，5000..60000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let expectedCountry = null;
  if (input.expectedCountry !== undefined && input.expectedCountry !== null && input.expectedCountry !== '') {
    if (typeof input.expectedCountry !== 'string' || !/^[A-Za-z]{2}$/.test(input.expectedCountry.trim())) {
      throw invalid('expectedCountry must be a 2-letter ISO country code');
    }
    expectedCountry = input.expectedCountry.trim().toUpperCase();
  }

  return {
    expectedCountry,
    probeUrl: parseHttpUrl(input.probeUrl ?? DEFAULT_PROBE_URL, 'probeUrl').href,
    timeoutMs: Math.min(
      Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'), TIMEOUT_MIN_MS),
      TIMEOUT_MAX_MS,
    ),
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

function stringOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 解析探针页正文。期望 JSON 对象（ipinfo.io/json 形如
 * {"ip":"1.2.3.4","country":"US",...}）；也容忍正文里夹带说明文字，
 * 取第一个 { 到最后一个 } 再解析。拿不到 ip 与 country 视为失败，
 * 不静默返回空结果。
 */
export function parseProbeBody(body) {
  if (typeof body !== 'string' || body.trim() === '') {
    throw new ParamError('probe_parse_failed', 'probe returned an empty body');
  }

  const text = body.trim();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        data = JSON.parse(text.slice(start, end + 1));
      } catch {
        data = null;
      }
    }
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ParamError('probe_parse_failed', 'probe body is not a JSON object');
  }

  const ip = stringOrNull(data.ip ?? data.query);
  let country = stringOrNull(data.country ?? data.country_code ?? data.countryCode ?? data.country_iso);
  if (country !== null && !/^[A-Za-z]{2}$/.test(country)) {
    country = null;
  }
  country = country === null ? null : country.toUpperCase();

  if (!ip && !country) {
    throw new ParamError('probe_parse_failed', 'probe body has neither ip nor country');
  }

  return { ip, country };
}

/**
 * 输出固定形状。expectedCountry 为空时 matches=null（只报告，不判定）。
 * IP 是探测目的本身，因此原样返回。
 */
export function buildProxyResult({ ip, country, expectedCountry = null } = {}) {
  const normalizedCountry = nonEmptyString(country) ? country.trim().toUpperCase() : null;
  const expected = nonEmptyString(expectedCountry) ? expectedCountry.trim().toUpperCase() : null;
  return {
    ip: nonEmptyString(ip) ? ip.trim() : null,
    country: normalizedCountry,
    matches: expected === null ? null : normalizedCountry === expected,
  };
}
