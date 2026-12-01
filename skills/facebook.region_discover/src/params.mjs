// facebook.region_discover 的纯函数层：
//   - normalizeParams       参数默认值与边界
//   - buildQueries          按国家/城市/语言包生成搜索计划
//   - parseGroupUrl         指定群组 URL 归一
//   - parseSearchUrl        Facebook 搜索地址解析
//   - parseIdentityUrl      主页/个人/群组链接归一
//   - normalizeCandidate    候选归一（抽不到的字段为 null，不臆造）
//   - buildResult           去重、排序、限量后的固定输出
//
// 这里不 import 浏览器、网络或 sidecar 内部模块，`node --test` 可直接覆盖。
// 抛出的 InputError 带业务错误码，由 src/skill.mjs 转成 ctx.sdk.SkillError。

import path from 'node:path';

export const SKILL_ID = 'facebook.region_discover';
export const SITE = 'facebook.com';
export const DEFAULT_ACCOUNT_REF = 'facebook-main';

export const MAX_CANDIDATES_DEFAULT = 100;
export const MAX_CANDIDATES_LIMIT = 300;
export const MAX_GROUPS_DEFAULT = 20;
export const MAX_GROUPS_LIMIT = 50;

export const MIN_DELAY_DEFAULT = 3000;
export const MIN_DELAY_MIN = 1000;
export const MIN_DELAY_MAX = 60000;
export const MAX_DELAY_DEFAULT = 8000;
export const MAX_DELAY_MAX = 60000;
export const PAGE_PAUSE_DEFAULT = 2000;
export const PAGE_PAUSE_MIN = 500;
export const PAGE_PAUSE_MAX = 15000;

export const TIMEOUT_DEFAULT = 900000;
export const TIMEOUT_MIN = 60000;
// sidecar 外层执行上限 1,800,000 ms；更大的值会被静默截断。
export const TIMEOUT_MAX = 1800000;

export const MAX_COUNTRIES = 50;
export const MAX_CITIES = 30;
export const MAX_KEYWORDS = 20;
export const MAX_TERM_LENGTH = 80;
export const MAX_QUERY_TEXT = 200;
/** 单次计划的搜索页上限，防止参数组合把时间预算撑爆。 */
export const MAX_SEARCHES = 60;

/** 搜索目标：groups / pages / people，默认三类全开。 */
export const TARGET_TYPES = Object.freeze(['groups', 'pages', 'people']);
export const TARGET_TYPES_DEFAULT = TARGET_TYPES;
export const MEMBER_COUNT_MAX = 1000000000;

export const CANDIDATE_TYPES = Object.freeze(['dealer', 'importer', 'group', 'unknown']);
export const CANDIDATE_SOURCES = Object.freeze(['query', 'group']);
export const KEYWORDS_PER_CANDIDATE = 10;
export const SKIPPED_LIMIT = 200;
export const DEADLINE_RESERVE_MS = 20000;

/** 参数/URL 校验失败。execute 会把它转换成 ctx.sdk.SkillError。 */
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

function urlNotAllowed(message) {
  return new InputError('url_not_allowed', message);
}

export function cleanInline(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/​/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stringOrNull(value) {
  const text = cleanInline(typeof value === 'number' ? String(value) : value);
  return text === '' ? null : text;
}

function truncate(value, max) {
  const text = cleanInline(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round4(value) {
  return Math.round(clamp01(value) * 10000) / 10000;
}

/* ------------------------------------------------------------------ */
/* 国家档案与语言包                                                     */
/* ------------------------------------------------------------------ */

/**
 * 目标国家的英文名与搜索语言。语言包只覆盖需求约定的 12 种：
 * en / fr / pt / ar / sw / vi / id / th / ms / ru / uz / kk。
 * 未收录的国家按 en 处理；城市缺失时用英文国名作为地理限定词。
 * 国家码只做 2 位字母校验，不要求出现在这张表里。
 */
export const COUNTRY_PROFILES = Object.freeze({
  DZ: { name: 'Algeria', languages: ['ar', 'fr'] },
  AO: { name: 'Angola', languages: ['pt'] },
  BJ: { name: 'Benin', languages: ['fr'] },
  BW: { name: 'Botswana', languages: ['en'] },
  BF: { name: 'Burkina Faso', languages: ['fr'] },
  BI: { name: 'Burundi', languages: ['fr', 'en'] },
  CM: { name: 'Cameroon', languages: ['fr', 'en'] },
  CV: { name: 'Cape Verde', languages: ['pt'] },
  CF: { name: 'Central African Republic', languages: ['fr'] },
  TD: { name: 'Chad', languages: ['fr', 'ar'] },
  KM: { name: 'Comoros', languages: ['ar', 'fr'] },
  CG: { name: 'Congo', languages: ['fr'] },
  CD: { name: 'DR Congo', languages: ['fr', 'sw'] },
  CI: { name: "Côte d'Ivoire", languages: ['fr'] },
  DJ: { name: 'Djibouti', languages: ['fr', 'ar'] },
  EG: { name: 'Egypt', languages: ['ar'] },
  GQ: { name: 'Equatorial Guinea', languages: ['fr'] },
  ER: { name: 'Eritrea', languages: ['en', 'ar'] },
  SZ: { name: 'Eswatini', languages: ['en'] },
  ET: { name: 'Ethiopia', languages: ['en'] },
  GA: { name: 'Gabon', languages: ['fr'] },
  GM: { name: 'Gambia', languages: ['en'] },
  GH: { name: 'Ghana', languages: ['en'] },
  GN: { name: 'Guinea', languages: ['fr'] },
  GW: { name: 'Guinea-Bissau', languages: ['pt'] },
  KE: { name: 'Kenya', languages: ['en', 'sw'] },
  LS: { name: 'Lesotho', languages: ['en'] },
  LR: { name: 'Liberia', languages: ['en'] },
  LY: { name: 'Libya', languages: ['ar'] },
  MG: { name: 'Madagascar', languages: ['fr'] },
  MW: { name: 'Malawi', languages: ['en'] },
  ML: { name: 'Mali', languages: ['fr'] },
  MR: { name: 'Mauritania', languages: ['ar', 'fr'] },
  MU: { name: 'Mauritius', languages: ['en', 'fr'] },
  MA: { name: 'Morocco', languages: ['ar', 'fr'] },
  MZ: { name: 'Mozambique', languages: ['pt'] },
  NA: { name: 'Namibia', languages: ['en'] },
  NE: { name: 'Niger', languages: ['fr'] },
  NG: { name: 'Nigeria', languages: ['en'] },
  RW: { name: 'Rwanda', languages: ['en', 'fr'] },
  ST: { name: 'São Tomé and Príncipe', languages: ['pt'] },
  SN: { name: 'Senegal', languages: ['fr'] },
  SC: { name: 'Seychelles', languages: ['en', 'fr'] },
  SL: { name: 'Sierra Leone', languages: ['en'] },
  SO: { name: 'Somalia', languages: ['en', 'ar'] },
  ZA: { name: 'South Africa', languages: ['en'] },
  SS: { name: 'South Sudan', languages: ['en'] },
  SD: { name: 'Sudan', languages: ['ar', 'en'] },
  TZ: { name: 'Tanzania', languages: ['sw', 'en'] },
  TG: { name: 'Togo', languages: ['fr'] },
  TN: { name: 'Tunisia', languages: ['ar', 'fr'] },
  UG: { name: 'Uganda', languages: ['en', 'sw'] },
  ZM: { name: 'Zambia', languages: ['en'] },
  ZW: { name: 'Zimbabwe', languages: ['en'] },

  KZ: { name: 'Kazakhstan', languages: ['ru', 'kk'] },
  KG: { name: 'Kyrgyzstan', languages: ['ru', 'en'] },
  TJ: { name: 'Tajikistan', languages: ['ru'] },
  TM: { name: 'Turkmenistan', languages: ['ru'] },
  UZ: { name: 'Uzbekistan', languages: ['uz', 'ru'] },
  AZ: { name: 'Azerbaijan', languages: ['ru', 'en'] },
  GE: { name: 'Georgia', languages: ['ru', 'en'] },
  AM: { name: 'Armenia', languages: ['ru', 'en'] },
  RU: { name: 'Russia', languages: ['ru'] },
  UA: { name: 'Ukraine', languages: ['ru'] },
  BY: { name: 'Belarus', languages: ['ru'] },
  MD: { name: 'Moldova', languages: ['ru'] },
  MN: { name: 'Mongolia', languages: ['en', 'ru'] },

  VN: { name: 'Vietnam', languages: ['vi'] },
  ID: { name: 'Indonesia', languages: ['id'] },
  TH: { name: 'Thailand', languages: ['th'] },
  MY: { name: 'Malaysia', languages: ['ms'] },
  PH: { name: 'Philippines', languages: ['en'] },
  SG: { name: 'Singapore', languages: ['en'] },
  KH: { name: 'Cambodia', languages: ['en'] },
  LA: { name: 'Laos', languages: ['en', 'th'] },
  MM: { name: 'Myanmar', languages: ['en'] },
  BN: { name: 'Brunei', languages: ['ms', 'en'] },

  IN: { name: 'India', languages: ['en'] },
  PK: { name: 'Pakistan', languages: ['en'] },
  BD: { name: 'Bangladesh', languages: ['en'] },
  LK: { name: 'Sri Lanka', languages: ['en'] },
  NP: { name: 'Nepal', languages: ['en'] },

  SA: { name: 'Saudi Arabia', languages: ['ar'] },
  AE: { name: 'United Arab Emirates', languages: ['ar'] },
  QA: { name: 'Qatar', languages: ['ar'] },
  KW: { name: 'Kuwait', languages: ['ar'] },
  OM: { name: 'Oman', languages: ['ar'] },
  BH: { name: 'Bahrain', languages: ['ar'] },
  JO: { name: 'Jordan', languages: ['ar'] },
  IQ: { name: 'Iraq', languages: ['ar'] },
  SY: { name: 'Syria', languages: ['ar'] },
  LB: { name: 'Lebanon', languages: ['ar'] },
  YE: { name: 'Yemen', languages: ['ar'] },
  IL: { name: 'Israel', languages: ['en'] },
  TR: { name: 'Turkey', languages: ['en'] },
  IR: { name: 'Iran', languages: ['en', 'ar'] },

  BR: { name: 'Brazil', languages: ['pt'] },
  MX: { name: 'Mexico', languages: ['en'] },
  AR: { name: 'Argentina', languages: ['en'] },
  CL: { name: 'Chile', languages: ['en'] },
  CO: { name: 'Colombia', languages: ['en'] },
  PE: { name: 'Peru', languages: ['en'] },
  EC: { name: 'Ecuador', languages: ['en'] },
  BO: { name: 'Bolivia', languages: ['en'] },
  PY: { name: 'Paraguay', languages: ['en'] },
  UY: { name: 'Uruguay', languages: ['en'] },
  VE: { name: 'Venezuela', languages: ['en'] },
  DO: { name: 'Dominican Republic', languages: ['en'] },
  GT: { name: 'Guatemala', languages: ['en'] },
  HN: { name: 'Honduras', languages: ['en'] },
  SV: { name: 'El Salvador', languages: ['en'] },
  NI: { name: 'Nicaragua', languages: ['en'] },
  CR: { name: 'Costa Rica', languages: ['en'] },
  PA: { name: 'Panama', languages: ['en'] },
  CU: { name: 'Cuba', languages: ['en'] },
  HT: { name: 'Haiti', languages: ['fr'] },
  JM: { name: 'Jamaica', languages: ['en'] },
  TT: { name: 'Trinidad and Tobago', languages: ['en'] },
  BS: { name: 'Bahamas', languages: ['en'] },
  BB: { name: 'Barbados', languages: ['en'] },

  CN: { name: 'China', languages: ['en'] },
  HK: { name: 'Hong Kong', languages: ['en'] },
  TW: { name: 'Taiwan', languages: ['en'] },
  KR: { name: 'South Korea', languages: ['en'] },
  JP: { name: 'Japan', languages: ['en'] },
});

/**
 * 12 套语言包的查询词。dealer / importer / group 分别用于主页、个人与群组搜索，
 * 同时参与候选类型判定。词条保持短小，便于和城市名拼接。
 */
export const LANGUAGE_PACKS = Object.freeze({
  en: {
    dealer: ['car dealer', 'auto dealer', 'cars for sale', 'used cars', 'car showroom'],
    importer: ['car importer', 'vehicle importer', 'import cars', 'car import'],
    group: ['car dealers', 'cars for sale', 'auto trading'],
  },
  fr: {
    dealer: ['concessionnaire automobile', 'vendeur de voitures', 'voitures occasion', 'garage auto', 'showroom auto'],
    importer: ['importateur de voitures', 'importation véhicules', 'import auto'],
    group: ['vente voitures', 'concessionnaires auto', 'voitures occasion'],
  },
  pt: {
    dealer: ['concessionária de carros', 'revenda de veículos', 'carros usados', 'loja de carros', 'showroom de carros'],
    importer: ['importador de carros', 'importação de veículos', 'importar carros'],
    group: ['carros usados', 'revenda de carros', 'compra e venda de carros'],
  },
  ar: {
    dealer: ['معرض سيارات', 'تاجر سيارات', 'سيارات للبيع', 'سيارات مستعملة', 'صالة عرض سيارات'],
    importer: ['مستورد سيارات', 'استيراد سيارات', 'استيراد السيارات'],
    group: ['بيع وشراء السيارات', 'معارض السيارات', 'سيارات مستعملة'],
  },
  sw: {
    dealer: ['muuzaji wa magari', 'magari kwa mauzo', 'magari yaliyotumika', 'duka la magari', 'showroom ya magari'],
    importer: ['mwagizaji wa magari', 'kuagiza magari', 'uagizaji wa magari'],
    group: ['magari kwa mauzo', 'soko la magari', 'wanunuzi wa magari'],
  },
  vi: {
    dealer: ['đại lý ô tô', 'bán xe ô tô', 'xe ô tô cũ', 'showroom ô tô', 'mua bán ô tô'],
    importer: ['nhập khẩu ô tô', 'nhà nhập khẩu ô tô', 'nhập xe ô tô'],
    group: ['mua bán ô tô', 'xe ô tô cũ', 'hội mua bán xe'],
  },
  id: {
    dealer: ['dealer mobil', 'jual beli mobil', 'mobil bekas', 'showroom mobil', 'toko mobil'],
    importer: ['importir mobil', 'impor mobil', 'impor kendaraan'],
    group: ['jual beli mobil', 'mobil bekas', 'dealer mobil'],
  },
  th: {
    dealer: ['ตัวแทนจำหน่ายรถยนต์', 'ขายรถยนต์', 'รถมือสอง', 'โชว์รูมรถยนต์', 'ซื้อขายรถยนต์'],
    importer: ['ผู้นำเข้ารถยนต์', 'นำเข้ารถยนต์', 'นำเข้ารถ'],
    group: ['ซื้อขายรถมือสอง', 'ตลาดรถยนต์', 'รถมือสอง'],
  },
  ms: {
    dealer: ['pengedar kereta', 'jual beli kereta', 'kereta terpakai', 'showroom kereta', 'kedai kereta'],
    importer: ['pengimport kereta', 'import kereta', 'import kenderaan'],
    group: ['jual beli kereta', 'kereta terpakai', 'pengedar kereta'],
  },
  ru: {
    dealer: ['автодилер', 'продажа автомобилей', 'автомобили с пробегом', 'автосалон', 'автомобильный рынок'],
    importer: ['импортер автомобилей', 'импорт автомобилей', 'ввоз автомобилей'],
    group: ['продажа авто', 'автомобили с пробегом', 'автосалон'],
  },
  uz: {
    dealer: ['avtomobil dileri', 'avtomobil savdosi', 'ishlatilgan avtomobillar', 'avtosalon', 'avtomobil dokoni'],
    importer: ['avtomobil importchisi', 'avtomobil importi', 'import avtomobil'],
    group: ['avtomobil savdosi', 'ishlatilgan avtomobillar', 'avtosalon'],
  },
  kk: {
    dealer: ['автокөлік дилері', 'автокөлік сату', 'қолданылған автокөліктер', 'автосалон', 'автокөлік дүкені'],
    importer: ['автокөлік импорттаушы', 'автокөлік импорты', 'автокөлік әкелу'],
    group: ['автокөлік сату', 'қолданылған автокөліктер', 'автосалон'],
  },
});

export function countryName(code) {
  const key = String(code || '').toUpperCase();
  return COUNTRY_PROFILES[key]?.name ?? key ?? null;
}

export function languagesForCountry(code) {
  const key = String(code || '').toUpperCase();
  return COUNTRY_PROFILES[key]?.languages ?? ['en'];
}

/* ------------------------------------------------------------------ */
/* 参数归一                                                             */
/* ------------------------------------------------------------------ */

function asInteger(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asBoundedInteger(value, fallback, min, max, name) {
  const parsed = asInteger(value, fallback, name);
  if (parsed < min || parsed > max) {
    throw invalid(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

function asStringArray(value, { name, maxItems, maxLength = MAX_TERM_LENGTH, uppercase = false }) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid(`${name} must be an array of strings`);
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    if (typeof raw !== 'string') throw invalid(`${name} must contain only strings`);
    let text = cleanInline(raw);
    if (text === '') throw invalid(`${name} must not contain empty strings`);
    if (text.length > maxLength) {
      throw invalid(`${name} entries must be at most ${maxLength} characters`);
    }
    if (uppercase) text = text.toUpperCase();
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length > maxItems) {
      throw invalid(`${name} must contain at most ${maxItems} entries`);
    }
  }
  return out;
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

/**
 * targets：搜索目标子集，默认 ["groups","pages","people"]。
 * 只接受这三类，去重后保持用户给定顺序（便于查询计划稳定）。
 */
function asTargets(value, name = 'targets') {
  if (value === undefined || value === null) return [...TARGET_TYPES_DEFAULT];
  if (!Array.isArray(value)) throw invalid(`${name} must be an array of ${TARGET_TYPES.join(' / ')}`);
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw invalid(`${name} must contain only strings`);
    const item = raw.trim().toLowerCase();
    if (!TARGET_TYPES.includes(item)) {
      throw invalid(`${name} entries must be one of ${TARGET_TYPES.join(' / ')}`);
    }
    if (!out.includes(item)) out.push(item);
  }
  if (out.length === 0) throw invalid(`${name} must contain at least one of ${TARGET_TYPES.join(' / ')}`);
  return out;
}

const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
const GROUP_PATH = /^\/groups\/([^/]+)\/?$/;
const SLUG_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
const RESERVED_GROUP_IDS = new Set([
  'feed', 'joins', 'discover', 'create', 'browse', 'search', 'your_groups', 'notifications',
]);

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw urlNotAllowed(`contains invalid URL escaping: ${raw}`);
  }
}

function assertFacebookUrl(raw, name) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalid(`${name} is required`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw urlNotAllowed(`${name} is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') throw urlNotAllowed(`${name} must use https`);
  if (url.username || url.password) throw urlNotAllowed(`${name} must not contain credentials`);
  const host = url.hostname.toLowerCase();
  if (!FACEBOOK_HOSTS.has(host)) throw urlNotAllowed(`${name} host not allowed: ${url.hostname}`);
  if (url.port && url.port !== '443') throw urlNotAllowed(`${name} port not allowed: ${url.port}`);
  return url;
}

/**
 * 解析指定群组地址。只接受 https://www.facebook.com/groups/<id>。
 * /share/g/<code> 不是群组 ID，无法据此拼群组内搜索地址，因此拒绝。
 */
export function parseGroupUrl(raw) {
  const url = assertFacebookUrl(raw, 'groups[]');
  const match = url.pathname.match(GROUP_PATH);
  if (!match) {
    throw urlNotAllowed(
      'groups[] entries must look like https://www.facebook.com/groups/<id>',
    );
  }
  const groupId = decodeSegment(match[1]);
  if (!SLUG_PATTERN.test(groupId) || RESERVED_GROUP_IDS.has(groupId.toLowerCase())) {
    throw urlNotAllowed(`groups[] entry is not a group URL: ${raw}`);
  }
  return { groupId, groupUrl: `https://www.facebook.com/groups/${groupId}` };
}

/**
 * 参数归一：
 *   countries       ISO 2 位国家码，默认 []
 *   cities          城市名，默认 []
 *   keywords        自定义查询词，默认 []
 *   groups          指定群组 URL，默认 []；数量不得超过 maxGroups
 *   targets         搜索目标子集（groups/pages/people），默认三类
 *   maxCandidates   默认 100，1..300
 *   maxGroups       默认 20，1..50
 *   headless        默认 false
 *   timeoutMs       默认 900000，60000..1800000
 *   minDelayMs      默认 3000，1000..60000
 *   maxDelayMs      默认 8000，minDelayMs..60000
 *   pagePauseMs     默认 2000，500..15000
 *   accountRef      默认 facebook-main
 * countries / groups / keywords 至少给一个，否则没有可执行的搜索入口。
 * keywords 可以单独驱动（关键词原样使用，不翻译、不扩展）。
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const countries = asStringArray(input.countries, {
    name: 'countries', maxItems: MAX_COUNTRIES, maxLength: 2, uppercase: true,
  });
  for (const code of countries) {
    if (!/^[A-Z]{2}$/.test(code)) {
      throw invalid(`countries entries must be ISO 3166-1 alpha-2 codes: ${code}`);
    }
  }

  const cities = asStringArray(input.cities, { name: 'cities', maxItems: MAX_CITIES });
  const keywords = asStringArray(input.keywords, { name: 'keywords', maxItems: MAX_KEYWORDS });
  const targets = asTargets(input.targets);

  const maxCandidates = asBoundedInteger(
    input.maxCandidates, MAX_CANDIDATES_DEFAULT, 1, MAX_CANDIDATES_LIMIT, 'maxCandidates',
  );
  const maxGroups = asBoundedInteger(
    input.maxGroups, MAX_GROUPS_DEFAULT, 1, MAX_GROUPS_LIMIT, 'maxGroups',
  );

  if (input.groups !== undefined && input.groups !== null && !Array.isArray(input.groups)) {
    throw invalid('groups must be an array of Facebook group URLs');
  }
  const groupEntries = Array.isArray(input.groups) ? input.groups : [];
  if (groupEntries.length > maxGroups) {
    throw invalid(`groups must contain at most maxGroups (${maxGroups}) entries`);
  }
  const groups = [];
  const seenGroups = new Set();
  for (const entry of groupEntries) {
    const parsed = parseGroupUrl(entry);
    if (seenGroups.has(parsed.groupUrl)) continue;
    seenGroups.add(parsed.groupUrl);
    groups.push(parsed.groupUrl);
  }

  if (groups.length > 0 && !targets.includes('groups')) {
    throw invalid('targets must include "groups" when explicit groups are provided');
  }

  if (countries.length === 0 && groups.length === 0 && keywords.length === 0) {
    throw invalid('at least one of countries / groups / keywords is required');
  }

  const minDelayMs = asBoundedInteger(
    input.minDelayMs, MIN_DELAY_DEFAULT, MIN_DELAY_MIN, MIN_DELAY_MAX, 'minDelayMs',
  );
  const maxDelayMs = asBoundedInteger(
    input.maxDelayMs, MAX_DELAY_DEFAULT, MIN_DELAY_MIN, MAX_DELAY_MAX, 'maxDelayMs',
  );
  if (maxDelayMs < minDelayMs) {
    throw invalid('maxDelayMs must be greater than or equal to minDelayMs');
  }
  const pagePauseMs = asBoundedInteger(
    input.pagePauseMs, PAGE_PAUSE_DEFAULT, PAGE_PAUSE_MIN, PAGE_PAUSE_MAX, 'pagePauseMs',
  );

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  let accountRef = DEFAULT_ACCOUNT_REF;
  if (input.accountRef !== undefined && input.accountRef !== null) {
    if (typeof input.accountRef !== 'string' || input.accountRef.trim() === '') {
      throw invalid('accountRef must be a non-empty string');
    }
    accountRef = input.accountRef.trim();
    if (!/^(?=.*[A-Za-z0-9])[A-Za-z0-9._-]{1,64}$/.test(accountRef)) {
      throw invalid('accountRef must match [A-Za-z0-9._-]{1,64} and contain a letter or digit');
    }
  }

  return {
    countries,
    cities,
    keywords,
    groups,
    targets,
    maxCandidates,
    maxGroups,
    headless: asBoolean(input.headless, false, 'headless'),
    timeoutMs,
    minDelayMs,
    maxDelayMs,
    pagePauseMs,
    accountRef,
    profileDir: asOptionalAbsoluteDir(input.profileDir, 'profileDir'),
  };
}

/** 任务参数预算与 runner 注入预算取小，并预留清理时间。 */
export function computeDeadline(
  startedAt,
  requestedMs,
  ctxTimeoutMs = null,
  reserveMs = DEADLINE_RESERVE_MS,
) {
  const start = Number(startedAt);
  const requested = Number(requestedMs);
  const outer = Number(ctxTimeoutMs);
  const budget = Math.min(
    Number.isFinite(requested) && requested > 0 ? requested : TIMEOUT_DEFAULT,
    Number.isFinite(outer) && outer > 0 ? outer : Number.POSITIVE_INFINITY,
  );
  const reserve = Math.max(0, Number(reserveMs) || 0);
  const effectiveReserve = Math.min(reserve, Math.max(0, budget - 1000));
  const work = Math.max(0, budget - effectiveReserve);
  return (Number.isFinite(start) ? start : Date.now()) + work;
}

/* ------------------------------------------------------------------ */
/* 查询计划                                                             */
/* ------------------------------------------------------------------ */

function searchUrlFor(target, text, groupId = null) {
  const encoded = encodeURIComponent(text);
  if (target === 'group') {
    return `https://www.facebook.com/groups/${groupId}/search/?q=${encoded}`;
  }
  return `https://www.facebook.com/search/${target}/?q=${encoded}`;
}

function queryText(term, location) {
  const text = cleanInline(location ? `${term} ${location}` : term);
  return text.length <= MAX_QUERY_TEXT ? text : text.slice(0, MAX_QUERY_TEXT).trim();
}

function makeQuery({
  target, term, location, countryCode, city, language, groupId = null, verbatim = false,
}) {
  // 显式 keywords 原样使用，不追加城市/国名；语言包词条才拼地理限定词。
  const text = verbatim ? cleanInline(term) : queryText(term, location);
  if (!text) return null;
  const query = text.length <= MAX_QUERY_TEXT ? text : text.slice(0, MAX_QUERY_TEXT).trim();
  return {
    target,
    term,
    query,
    url: searchUrlFor(target, query, groupId),
    countryCode: countryCode ?? null,
    city: city ?? null,
    language,
    groupId,
  };
}

/**
 * 生成搜索计划（纯函数、确定性）：
 *   1. 显式 groups 优先，每群一条查询；有 keywords 时按群序号轮换，否则用语言包 group 词。
 *   2. 每个国家 × 城市（缺城市用英文国名）× 语言包：
 *      pages 用 keyword[0] 或语言包 dealer[0]，people 用 keyword[1] 或 dealer[1]，
 *      未指定群组时 groups 搜索用 group[0]。
 *   3. 剩余 keywords 与语言包词条作为补充查询（groups 补充剩余显式 keywords），
 *      直到 MAX_SEARCHES。
 * 同一 target + 查询文本只保留第一次出现（先出现的国家/城市作为归属）。
 */
export function buildQueries({
  countries = [],
  cities = [],
  keywords = [],
  groups = [],
  maxGroups = MAX_GROUPS_DEFAULT,
  targets = TARGET_TYPES_DEFAULT,
} = {}) {
  const list = [];
  const seen = new Set();
  const allowed = new Set(
    Array.isArray(targets) && targets.length ? targets : TARGET_TYPES_DEFAULT,
  );

  const add = (query) => {
    if (!query || list.length >= MAX_SEARCHES) return false;
    const key = `${query.target}|${query.groupId ?? ''}|${query.query.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    list.push(query);
    return true;
  };

  const safeCountries = Array.isArray(countries) ? countries : [];
  const safeCities = Array.isArray(cities) ? cities : [];
  const safeKeywords = Array.isArray(keywords) ? keywords : [];
  const safeGroups = Array.isArray(groups) ? groups.slice(0, maxGroups) : [];

  /* 1) 指定群组：群内搜索最先执行，保证用户显式目标不会被总上限挤掉。 */
  for (let index = 0; allowed.has('groups') && index < safeGroups.length; index += 1) {
    const parsed = parseGroupUrl(safeGroups[index]);
    const countryCode = safeCountries.length === 1 ? safeCountries[0] : null;
    const languages = countryCode ? languagesForCountry(countryCode) : ['en'];
    const term = safeKeywords.length
      ? safeKeywords[index % safeKeywords.length]
      : LANGUAGE_PACKS[languages[index % languages.length]].group[0];
    const location = safeCities.length === 1 ? safeCities[0] : null;
    add(makeQuery({
      target: 'group',
      term,
      location,
      countryCode,
      city: location,
      language: languages[index % languages.length],
      groupId: parsed.groupId,
      verbatim: safeKeywords.length > 0,
    }));
  }

  /* 2) 主页/个人/群组搜索的主查询。 */
  const locationsFor = (countryCode) => (
    safeCities.length
      ? safeCities
      : [countryName(countryCode) || countryCode]
  );

  const buckets = [];
  for (const countryCode of safeCountries) {
    const languages = languagesForCountry(countryCode);
    for (const location of locationsFor(countryCode)) {
      for (const language of languages) {
        buckets.push({
          countryCode,
          location,
          city: safeCities.length ? location : null,
          language,
        });
      }
    }
  }
  if (buckets.length === 0 && !(safeGroups.length > 0 && allowed.has('groups'))) {
    buckets.push({
      countryCode: null,
      location: safeCities[0] ?? null,
      city: safeCities[0] ?? null,
      language: 'en',
    });
  }

  for (const bucket of buckets) {
    const pack = LANGUAGE_PACKS[bucket.language] ?? LANGUAGE_PACKS.en;
    const pagesTerm = safeKeywords[0] ?? pack.dealer[0];
    const peopleTerm = safeKeywords[1] ?? safeKeywords[0] ?? pack.dealer[1] ?? pack.dealer[0];
    const groupTerm = safeKeywords[0] ?? pack.group[0];
    if (allowed.has('pages')) {
      add(makeQuery({
        target: 'pages',
        term: pagesTerm,
        location: bucket.location,
        countryCode: bucket.countryCode,
        city: bucket.city,
        language: bucket.language,
        verbatim: safeKeywords[0] !== undefined,
      }));
    }
    if (allowed.has('people')) {
      add(makeQuery({
        target: 'people',
        term: peopleTerm,
        location: bucket.location,
        countryCode: bucket.countryCode,
        city: bucket.city,
        language: bucket.language,
        verbatim: safeKeywords[1] !== undefined || safeKeywords[0] !== undefined,
      }));
    }
    if (allowed.has('groups') && safeGroups.length === 0) {
      add(makeQuery({
        target: 'groups',
        term: groupTerm,
        location: bucket.location,
        countryCode: bucket.countryCode,
        city: bucket.city,
        language: bucket.language,
        verbatim: safeKeywords[0] !== undefined,
      }));
    }
  }

  /* 3) 补充查询：剩余 keywords 原样使用，语言包词条才拼地理限定词。 */
  for (const bucket of buckets) {
    const pack = LANGUAGE_PACKS[bucket.language] ?? LANGUAGE_PACKS.en;
    if (allowed.has('pages')) {
      for (const term of safeKeywords.slice(1)) {
        add(makeQuery({
          target: 'pages',
          term,
          location: bucket.location,
          countryCode: bucket.countryCode,
          city: bucket.city,
          language: bucket.language,
          verbatim: true,
        }));
      }
      for (const term of pack.dealer.slice(1)) {
        add(makeQuery({
          target: 'pages',
          term,
          location: bucket.location,
          countryCode: bucket.countryCode,
          city: bucket.city,
          language: bucket.language,
        }));
      }
    }
    if (allowed.has('people')) {
      for (const term of safeKeywords.slice(2)) {
        add(makeQuery({
          target: 'people',
          term,
          location: bucket.location,
          countryCode: bucket.countryCode,
          city: bucket.city,
          language: bucket.language,
          verbatim: true,
        }));
      }
      for (const term of pack.dealer.slice(2)) {
        add(makeQuery({
          target: 'people',
          term,
          location: bucket.location,
          countryCode: bucket.countryCode,
          city: bucket.city,
          language: bucket.language,
        }));
      }
    }
    // 群组主查询只用了 keywords[0]；其余显式 keywords 逐条补成 group 搜索，
    // 否则 keywords 驱动群发现（§2.10.3 示例）只会搜第一个关键词。
    if (allowed.has('groups') && safeGroups.length === 0) {
      for (const term of safeKeywords.slice(1)) {
        add(makeQuery({
          target: 'groups',
          term,
          location: bucket.location,
          countryCode: bucket.countryCode,
          city: bucket.city,
          language: bucket.language,
          verbatim: true,
        }));
      }
    }
  }

  return list;
}

/* ------------------------------------------------------------------ */
/* URL 解析                                                             */
/* ------------------------------------------------------------------ */

/**
 * 解析 Facebook 搜索地址。只接受：
 *   https://www.facebook.com/search/pages/?q=<query>
 *   https://www.facebook.com/search/people/?q=<query>
 *   https://www.facebook.com/search/groups/?q=<query>
 *   https://www.facebook.com/groups/<id>/search/?q=<query>
 * 返回 canonical 的 url、target、query，群组搜索额外返回 groupId。
 */
export function parseSearchUrl(raw) {
  const url = assertFacebookUrl(raw, 'search URL');
  const query = cleanInline(url.searchParams.get('q') || '');
  if (!query) throw urlNotAllowed('search URL must contain a non-empty q parameter');
  if (query.length > MAX_QUERY_TEXT) {
    throw urlNotAllowed(`search query must be at most ${MAX_QUERY_TEXT} characters`);
  }

  const searchMatch = url.pathname.match(/^\/search\/(pages|people|groups)\/?$/);
  if (searchMatch) {
    const target = searchMatch[1];
    return {
      target,
      query,
      url: `https://www.facebook.com/search/${target}/?q=${encodeURIComponent(query)}`,
      groupId: null,
    };
  }

  const groupMatch = url.pathname.match(/^\/groups\/([^/]+)\/search\/?$/);
  if (groupMatch) {
    const groupId = decodeSegment(groupMatch[1]);
    if (!SLUG_PATTERN.test(groupId) || RESERVED_GROUP_IDS.has(groupId.toLowerCase())) {
      throw urlNotAllowed(`search URL is not a group search URL: ${raw}`);
    }
    return {
      target: 'group',
      query,
      url: `https://www.facebook.com/groups/${groupId}/search/?q=${encodeURIComponent(query)}`,
      groupId,
    };
  }

  throw urlNotAllowed(
    'search URL must be /search/pages/, /search/people/, /search/groups/ '
      + 'or /groups/<id>/search/',
  );
}

const NON_IDENTITY_SEGMENTS = new Set([
  'groups', 'pages', 'photo', 'photo.php', 'reel', 'reels', 'watch', 'story',
  'story.php', 'permalink.php', 'video', 'videos', 'marketplace', 'hashtag', 'events',
  'share', 'login', 'checkpoint', 'recover', 'two_step_verification', 'help',
  'policies', 'privacy', 'settings', 'notifications', 'messages', 'bookmarks',
  'gaming', 'fundraisers', 'live', 'memories', 'saved', 'friends', 'followers',
  'following', 'photos', 'albums', 'about', 'reviews', 'services', 'shop', 'ads',
  'business', 'developer', 'l.php', 'dialogs', 'plugins', 'search', 'find-friends',
  'notes', 'places', 'weather', 'offers', 'jobs', 'public', 'watchparty', 'music',
  'podcast', 'professional_dashboard', 'meta', 'terms', 'cookie', 'legal', 'payments',
  'feed', 'email', 'pokes', 'lists', 'n', 'media', 'community', 'home', 'comet',
  'stories',
]);

/**
 * 解析主页/个人/群组链接。
 *   /profile.php?id=<数字>       -> profile
 *   /people/<name>/<数字>        -> profile（归一为 profile.php?id=<数字>）
 *   /groups/<id>                 -> group
 *   /<slug>                      -> 按 kindHint 归为 page 或 profile（best-effort）
 * kindHint 取搜索类型：pages / people / groups / group。返回 null 表示不是身份链接。
 */
export function parseIdentityUrl(rawHref, kindHint = 'pages', baseUrl = 'https://www.facebook.com/') {
  if (typeof rawHref !== 'string' || rawHref.trim() === '') return null;
  let url;
  try {
    url = new URL(rawHref.trim(), baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!FACEBOOK_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.port && url.port !== '443' && url.port !== '80') return null;

  if (url.pathname === '/l.php') {
    const target = url.searchParams.get('u');
    return target ? parseIdentityUrl(target, kindHint, baseUrl) : null;
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  if (segments[0] === 'profile.php') {
    if (url.searchParams.get('sk')) return null;
    const id = url.searchParams.get('id');
    if (id && /^\d{3,}$/.test(id)) {
      return { kind: 'profile', uid: id, url: `https://www.facebook.com/profile.php?id=${id}` };
    }
    return null;
  }

  if (segments[0] === 'people') {
    if (segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
      const id = segments[2];
      return { kind: 'profile', uid: id, url: `https://www.facebook.com/profile.php?id=${id}` };
    }
    return null;
  }

  if (segments[0] === 'groups') {
    if (segments.length !== 2) return null;
    const groupId = decodeSegmentSafe(segments[1]);
    if (!groupId || !SLUG_PATTERN.test(groupId) || RESERVED_GROUP_IDS.has(groupId.toLowerCase())) {
      return null;
    }
    return { kind: 'group', uid: groupId, url: `https://www.facebook.com/groups/${groupId}` };
  }

  if (segments.length !== 1) return null;
  const slug = decodeSegmentSafe(segments[0]);
  if (!slug || !SLUG_PATTERN.test(slug)) return null;
  const lower = slug.toLowerCase();
  if (NON_IDENTITY_SEGMENTS.has(lower) || /\.(?:php|html?)$/i.test(lower)) return null;
  // 群组搜索结果只认 /groups/<id>；单段 vanity 路径无法证明是群组。
  if (kindHint === 'groups') return null;

  const kind = kindHint === 'pages'
    ? 'page'
    : kindHint === 'people' || kindHint === 'group'
      ? 'profile'
      : 'page';
  return { kind, uid: slug, url: `https://www.facebook.com/${slug}` };
}

function decodeSegmentSafe(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** 校验并归一任意 Facebook 地址；非法时返回 null。 */
export function normalizeFacebookUrl(rawHref, baseUrl = 'https://www.facebook.com/') {
  if (typeof rawHref !== 'string' || rawHref.trim() === '') return null;
  let url;
  try {
    url = new URL(rawHref.trim(), baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!FACEBOOK_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.port && url.port !== '443' && url.port !== '80') return null;
  return `https://www.facebook.com${url.pathname}${url.search}`;
}

/* ------------------------------------------------------------------ */
/* 候选词典匹配                                                         */
/* ------------------------------------------------------------------ */

const TERM_PATTERNS = new Map();

function latinTermPattern(term) {
  let pattern = TERM_PATTERNS.get(term);
  if (!pattern) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`(^|[^a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    TERM_PATTERNS.set(term, pattern);
  }
  return pattern;
}

/** 大小写不敏感的整词匹配；非拉丁文字按子串匹配。返回下标或 -1。 */
export function findTerm(haystack, term) {
  if (typeof haystack !== 'string' || typeof term !== 'string' || term === '') return -1;
  if (!/[A-Za-z0-9]/.test(term)) return haystack.indexOf(term);
  const match = latinTermPattern(term).exec(haystack);
  if (!match) return -1;
  return match.index + match[1].length;
}

function packs() {
  return Object.entries(LANGUAGE_PACKS);
}

/** 文本中命中的语言包词条（dealer/importer/group 全部），保持词典顺序。 */
export function matchPackedKeywords(text) {
  const haystack = typeof text === 'string' ? text : '';
  if (!haystack) return [];
  const out = [];
  for (const [, pack] of packs()) {
    for (const term of [...pack.dealer, ...pack.importer, ...pack.group]) {
      if (findTerm(haystack, term) !== -1 && !out.includes(term)) out.push(term);
    }
  }
  return out;
}

/**
 * 从卡片文本里解析群成员数（仅在明确出现 members 类词时取值，不猜）。
 * 支持：12,345 members / 1.2K members / 3 mil miembros / 1.5万成员 /
 * 1 234 membres / 1,2 тыс. участников。
 * 抽不到返回 null。
 */
export function parseMemberCount(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const pattern = /(\d[\d\s.,]*?)\s*(k|m|b|mil|thousand|тыс\.?|千|万)?\s*(?:members?|membres?|miembros?|mitglieder|участник\w*|成员)/i;
  const match = pattern.exec(text);
  if (!match) return null;

  let raw = match[1].replace(/\s+/g, '');
  if (!raw) return null;
  // 数位分隔符：1,234 / 1.234 / 1 234 / 12,5。两种分隔符同时出现时，
  // 最后出现的是小数分隔符，另一种是千分位；只有一种且后面正好 3 位按千分位处理。
  const comma = raw.lastIndexOf(',');
  const dot = raw.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) {
    const decimal = comma > dot ? ',' : '.';
    const thousands = decimal === ',' ? '.' : ',';
    raw = raw.split(thousands).join('').replace(decimal, '.');
  } else if (comma >= 0 || dot >= 0) {
    const sep = comma >= 0 ? ',' : '.';
    const parts = raw.split(sep);
    if (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3) {
      raw = parts.join('');
    } else {
      raw = parts.join('.');
    }
  }

  const base = Number(raw);
  if (!Number.isFinite(base) || base < 0) return null;
  const unit = (match[2] || '').toLowerCase();
  let multiplier = 1;
  if (unit === 'k' || unit === 'thousand' || unit === 'тыс' || unit === 'тыс.' || unit === '千') multiplier = 1e3;
  else if (unit === 'm') multiplier = 1e6;
  else if (unit === 'b') multiplier = 1e9;
  else if (unit === 'mil') multiplier = 1e3;
  else if (unit === '万') multiplier = 1e4;

  const count = Math.round(base * multiplier);
  if (!Number.isFinite(count) || count < 0) return null;
  return Math.min(MEMBER_COUNT_MAX, count);
}

/** 用全部语言包的 dealer / importer 词条判定候选类型。 */
export function inferCandidateType(text, { urlKind = null, target = 'pages' } = {}) {
  if (urlKind === 'group') return 'group';
  const haystack = typeof text === 'string' ? text : '';
  for (const [, pack] of packs()) {
    if (pack.importer.some((term) => findTerm(haystack, term) !== -1)) return 'importer';
  }
  for (const [, pack] of packs()) {
    if (pack.dealer.some((term) => findTerm(haystack, term) !== -1)) return 'dealer';
  }
  if (target === 'groups' || target === 'group') {
    for (const [, pack] of packs()) {
      if (pack.group.some((term) => findTerm(haystack, term) !== -1)) return 'group';
    }
  }
  return 'unknown';
}

/* ------------------------------------------------------------------ */
/* 候选归一                                                             */
/* ------------------------------------------------------------------ */

function asCountryCode(value) {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z]{2}$/.test(text) ? text : null;
}

/** 明确给出的 memberCount（整数）优先；非数字/负数返回 null。 */
function normalizeMemberCount(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) return null;
  return Math.min(MEMBER_COUNT_MAX, number);
}

function validCandidateType(value) {
  return CANDIDATE_TYPES.includes(String(value)) ? String(value) : null;
}

function identityOf(raw, kindHint) {
  const hint = kindHint || raw.kindHint || 'pages';
  const sources = [
    ['profileUrl', 'people'],
    ['pageUrl', 'pages'],
    ['groupUrl', 'groups'],
    ['href', hint],
    ['url', hint],
  ];
  for (const [field, fieldHint] of sources) {
    const value = raw[field];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const parsed = parseIdentityUrl(value, fieldHint);
    if (!parsed) continue;
    return {
      kind: parsed.kind,
      uid: parsed.uid,
      url: parsed.url,
      profileUrl: parsed.kind === 'profile' ? parsed.url : null,
      pageUrl: parsed.kind === 'page' ? parsed.url : null,
      groupUrl: parsed.kind === 'group' ? parsed.url : null,
    };
  }
  return { kind: null, uid: null, url: null, profileUrl: null, pageUrl: null, groupUrl: null };
}

/**
 * 单条候选归一。字段抽不到时一律 null / []，不做猜测：
 *   uid              链接里的数字 ID 或 slug；没有则为 null
 *   name             展示名；没有则为 null
 *   profileUrl       个人主页；公共主页候选为 null
 *   pageUrl          公共主页；群组候选存放大群地址；个人候选为 null
 *   candidateType    dealer / importer / group / unknown
 *   countryCode / city  来自查询上下文（不是从资料猜的）
 *   matchedKeywords  在 name + 简介/卡片文本中实际出现的词条
 *   evidenceUrl      触发这条候选的搜索页或群组页
 *   source           query / group
 *   confidence       基于可见证据的确定性启发式，0.01–0.99
 */
export function normalizeCandidate(raw, context = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const ctx = context && typeof context === 'object' && !Array.isArray(context) ? context : {};
  const hint = ctx.target || ctx.kindHint || 'pages';
  const identity = identityOf(input, hint);

  const name = truncate(input.name, 120) || null;
  const cardText = truncate(input.text ?? input.headline ?? '', 300);
  const combinedText = [name, cardText].filter(Boolean).join(' · ');

  const explicitType = validCandidateType(input.candidateType);
  let candidateType = explicitType
    ?? inferCandidateType(combinedText, { urlKind: identity.kind, target: hint });

  const matched = [];
  const pushKeyword = (value) => {
    const text = truncate(value, MAX_TERM_LENGTH);
    if (text && !matched.includes(text) && matched.length < KEYWORDS_PER_CANDIDATE) {
      matched.push(text);
    }
  };
  for (const keyword of Array.isArray(ctx.keywords) ? ctx.keywords : []) {
    if (typeof keyword === 'string' && findTerm(combinedText, keyword) !== -1) pushKeyword(keyword);
  }
  for (const keyword of Array.isArray(input.matchedKeywords) ? input.matchedKeywords : []) {
    if (typeof keyword === 'string' && findTerm(combinedText, keyword) !== -1) pushKeyword(keyword);
  }
  for (const keyword of matchPackedKeywords(combinedText)) pushKeyword(keyword);

  const countryCode = asCountryCode(ctx.countryCode ?? input.countryCode);
  const city = stringOrNull(ctx.city ?? input.city);
  const memberCount = candidateType === 'group'
    ? normalizeMemberCount(input.memberCount) ?? parseMemberCount(combinedText)
    : null;
  const source = CANDIDATE_SOURCES.includes(ctx.source)
    ? ctx.source
    : (input.source === 'group' ? 'group' : 'query');
  const evidenceUrl = normalizeFacebookUrl(ctx.evidenceUrl ?? input.evidenceUrl);
  const uid = stringOrNull(input.uid) ?? identity.uid ?? null;

  const hasIdentity = Boolean(identity.url);
  const hasName = Boolean(name);
  if (!hasIdentity && !hasName && !uid) return null;

  const profileUrl = identity.profileUrl;
  const pageUrl = identity.pageUrl ?? identity.groupUrl;

  let confidence = 0;
  if (hasIdentity) confidence += 0.45;
  if (hasName) confidence += 0.15;
  if (matched.length) confidence += Math.min(0.3, matched.length * 0.1);
  if (candidateType !== 'unknown') confidence += 0.1;
  if (countryCode) confidence += 0.05;
  if (city) confidence += 0.05;
  confidence = round4(Math.max(0.01, Math.min(0.99, confidence)));

  return {
    uid,
    name,
    profileUrl,
    pageUrl,
    candidateType,
    countryCode,
    city,
    memberCount,
    matchedKeywords: matched,
    evidenceUrl,
    source,
    confidence,
  };
}

export function candidateKey(candidate) {
  if (!candidate) return null;
  return candidate.profileUrl
    ?? candidate.pageUrl
    ?? (candidate.uid || candidate.name
      ? `${candidate.source}|${candidate.uid ?? candidate.name}`
      : null);
}

function mergeCandidate(existing, incoming) {
  const matchedKeywords = [...existing.matchedKeywords];
  for (const keyword of incoming.matchedKeywords) {
    if (!matchedKeywords.includes(keyword) && matchedKeywords.length < KEYWORDS_PER_CANDIDATE) {
      matchedKeywords.push(keyword);
    }
  }
  const winner = incoming.confidence > existing.confidence ? incoming : existing;
  const loser = winner === existing ? incoming : existing;
  const memberCounts = [existing.memberCount, incoming.memberCount]
    .filter((value) => Number.isFinite(value));
  return {
    ...winner,
    matchedKeywords,
    memberCount: memberCounts.length ? Math.max(...memberCounts) : null,
    uid: winner.uid ?? loser.uid,
    name: winner.name ?? loser.name,
    profileUrl: winner.profileUrl ?? loser.profileUrl,
    pageUrl: winner.pageUrl ?? loser.pageUrl,
    countryCode: winner.countryCode ?? loser.countryCode,
    city: winner.city ?? loser.city,
    evidenceUrl: winner.evidenceUrl ?? loser.evidenceUrl,
  };
}

function normalizeSkipped(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    stage: stringOrNull(item.stage),
    target: stringOrNull(item.target),
    reason: stringOrNull(item.reason),
  };
}

function nonNegativeInt(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.round(number));
}

function compareNullableText(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return String(a).localeCompare(String(b));
}

/** profileUrl 必须是合法的 https facebook.com 地址；否则无法交给后续 pipeline。 */
function isPlayableProfileUrl(value) {
  if (typeof value !== 'string' || value.trim() !== value || value === '') return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (!FACEBOOK_HOSTS.has(url.hostname.toLowerCase())) return false;
  if (url.port && url.port !== '443') return false;
  return true;
}

/**
 * 输出固定形状：
 *   { site, countries, cities, maxCandidates, searched, groupsScanned,
 *     candidates, candidateCount, candidateUrls, skipped, tookMs }
 *
 * candidates 按 confidence 降序，再按 name / uid 升序（null 排后），最多 maxCandidates；
 * 相同身份链接的候选合并 matchedKeywords，保留置信度更高的一条。
 * candidateUrls 是可直接传给 facebook.market_scan.profileUrls 的地址清单：
 * 只收 candidateType 为 dealer / importer 且 profileUrl 为合法 https facebook.com
 * 地址的候选，按 confidence 降序、URL 去重，最多 maxCandidates 条。
 * skipped 按 stage/target/reason 去重排序，最多 SKIPPED_LIMIT 条。
 */
export function buildResult({
  countries = [],
  cities = [],
  maxCandidates = MAX_CANDIDATES_DEFAULT,
  searched = 0,
  groupsScanned = 0,
  candidates = [],
  skipped = [],
  tookMs = 0,
} = {}) {
  const byKey = new Map();
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const candidate = raw && typeof raw === 'object' && 'confidence' in raw && 'candidateType' in raw
      ? raw
      : normalizeCandidate(raw);
    if (!candidate) continue;
    const key = candidateKey(candidate);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) byKey.set(key, mergeCandidate(existing, candidate));
    else byKey.set(key, candidate);
  }

  const limit = Math.min(
    MAX_CANDIDATES_LIMIT,
    Math.max(1, nonNegativeInt(maxCandidates, MAX_CANDIDATES_DEFAULT)),
  );
  const sorted = [...byKey.values()]
    .sort((a, b) => (
      b.confidence - a.confidence
      || compareNullableText(a.name, b.name)
      || compareNullableText(a.uid, b.uid)
      || compareNullableText(a.profileUrl ?? a.pageUrl, b.profileUrl ?? b.pageUrl)
    ))
    .slice(0, limit);

  const candidateUrls = [];
  const seenUrls = new Set();
  for (const candidate of sorted) {
    if (candidateUrls.length >= limit) break;
    if (candidate.candidateType !== 'dealer' && candidate.candidateType !== 'importer') continue;
    const url = candidate.profileUrl;
    if (!isPlayableProfileUrl(url) || seenUrls.has(url)) continue;
    seenUrls.add(url);
    candidateUrls.push(url);
  }

  const seenSkipped = new Set();
  const dedupedSkipped = [];
  for (const raw of Array.isArray(skipped) ? skipped : []) {
    const entry = normalizeSkipped(raw);
    if (!entry.stage && !entry.target && !entry.reason) continue;
    const key = `${entry.stage}|${entry.target}|${entry.reason}`;
    if (seenSkipped.has(key)) continue;
    seenSkipped.add(key);
    dedupedSkipped.push(entry);
  }
  dedupedSkipped.sort((a, b) => (
    String(a.stage).localeCompare(String(b.stage))
    || String(a.target).localeCompare(String(b.target))
    || String(a.reason).localeCompare(String(b.reason))
  ));

  return {
    site: SITE,
    countries: Array.isArray(countries) ? countries : [],
    cities: Array.isArray(cities) ? cities : [],
    maxCandidates: limit,
    searched: nonNegativeInt(searched, 0),
    groupsScanned: nonNegativeInt(groupsScanned, 0),
    candidates: sorted,
    candidateCount: sorted.length,
    candidateUrls,
    skipped: dedupedSkipped.slice(0, SKIPPED_LIMIT),
    tookMs: nonNegativeInt(tookMs, 0),
  };
}
