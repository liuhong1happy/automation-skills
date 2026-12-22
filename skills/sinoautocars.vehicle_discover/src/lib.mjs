// sinoautocars.vehicle_discover 纯函数层：参数归一、目录接口响应解析与
// 标准化条目映射。所有站点差异集中在本文件常量里，换站点只需要复制一份 skill
// 包并改 API_BASE / DETAIL_BASE / SITE_ID。

export const SKILL_ID = 'sinoautocars.vehicle_discover';
export const SITE_ID = 'sinoautocars';
export const API_BASE = 'https://saasapi.tangpingtaoche.com/v1';
export const SEARCH_PATH = '/web/car/search';
export const DETAIL_BASE = 'https://www.sinoautocars.com';
export const DETAIL_PATH_PREFIX = '/en/vehicle/';

export const MAX_ITEMS_DEFAULT = 100;
export const MAX_ITEMS_MIN = 1;
export const MAX_ITEMS_MAX = 200;
export const TIMEOUT_DEFAULT = 30000;
export const TIMEOUT_MIN = 3000;
export const TIMEOUT_MAX = 120000;

export class ParamError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ParamError';
    this.code = 'invalid_params';
  }
}

function clampInt(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

export function normalizeParams(raw) {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new ParamError('params must be an object');
  }
  const input = raw ?? {};
  return {
    maxItems: clampInt(input.maxItems, MAX_ITEMS_DEFAULT, MAX_ITEMS_MIN, MAX_ITEMS_MAX),
    includePinned: typeof input.includePinned === 'boolean' ? input.includePinned : true,
    timeoutMs: clampInt(input.timeoutMs, TIMEOUT_DEFAULT, TIMEOUT_MIN, TIMEOUT_MAX),
  };
}

/**
 * 目录搜索请求体。orderBy 传枚举名字符串 DATE（传数字在生产接口上不生效）；
 * includePinned=false 时追加 recommendStatus=NO_TYPE，只取非置顶车源。
 */
export function buildSearchRequest({ maxItems, includePinned }) {
  const body = {
    page: 1,
    limit: maxItems,
    orderBy: 'DATE',
  };
  if (!includePinned) {
    body.recommendStatus = 'NO_TYPE';
  }
  return body;
}

function parseNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseCreatedAt(value) {
  if (typeof value !== 'string' || value.trim() === '') return 0;
  const iso = value.trim().replace(' ', 'T');
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}+08:00`;
  const t = Date.parse(withZone);
  return Number.isFinite(t) ? t : 0;
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function detailUrlForVin(vin) {
  const v = cleanString(vin);
  if (!v) return '';
  return `${DETAIL_BASE}${DETAIL_PATH_PREFIX}${encodeURIComponent(v)}`;
}

/** 把目录记录映射成统一的候选车源条目。字段名与 server 端 discover.Record 对齐。 */
export function toItem(raw) {
  const rec = raw && typeof raw === 'object' ? raw : {};
  const vin = cleanString(rec.vin);
  const price = parseNumber(rec.price);
  const exwPrice = parseNumber(rec.exwPrice);
  return {
    vin,
    url: detailUrlForVin(vin),
    title: cleanString(rec.saleType),
    brand: cleanString(rec.brand),
    saleType: cleanString(rec.saleType),
    price: price ?? 0,
    exwPrice: exwPrice !== null && exwPrice > 0 ? exwPrice : null,
    currency: 'CNY',
    createdTime: cleanString(rec.createdTime),
    status: cleanString(rec.status),
    mile: parseNumber(rec.mile) ?? 0,
    oilType: cleanString(rec.oilType),
    color: cleanString(rec.color),
    recommendStatus: cleanString(rec.recommendStatus),
    _createdAt: parseCreatedAt(rec.createdTime),
  };
}

/**
 * 解析目录接口响应并按上架时间倒序排列（接口默认会先把置顶车排在前面，
 * 这里本地再按 createdTime 排一次，保证真正「最新」的在前）。
 */
export function mapSearchResponse(payload, { maxItems } = {}) {
  const records = payload?.data?.records;
  if (!Array.isArray(records)) return [];
  const items = records
    .map(toItem)
    .filter((item) => item.vin !== '')
    .sort((a, b) => b._createdAt - a._createdAt)
    .map(({ _createdAt, ...item }) => item);
  if (typeof maxItems === 'number' && maxItems > 0) {
    return items.slice(0, maxItems);
  }
  return items;
}
