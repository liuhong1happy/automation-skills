// auto24.listing_publish 的纯函数层（无浏览器依赖，node --test 可直接跑）。

import { resolveSiteConfig, SITE_IDS, SITES } from './sites.mjs';

export { SITE_IDS, SITES, resolveSiteConfig };

export const SKILL_ID = 'auto24.listing_publish';

const MAX_STRING = 120;
const MAX_PHONE = 40;

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

export function invalid(message) {
  return new InputError('invalid_params', message);
}

const PHONE_COUNTRIES = Object.freeze({
  '+86': 'cn',
  '+225': 'ci',
  '+212': 'ma',
  '+221': 'sn',
  '+27': 'za',
  '+1': 'us',
  '+44': 'gb',
  '+33': 'fr',
  '+234': 'ng',
});

export function text(value, field, { required = false, max = MAX_STRING } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw invalid(`${field} is required`);
    return '';
  }
  if (typeof value !== 'string') throw invalid(`${field} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw invalid(`${field} is required`);
  if (trimmed.length > max) throw invalid(`${field} is too long (max ${max})`);
  return trimmed;
}

export function intValue(value, field, { min, max, required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw invalid(`${field} is required`);
    return null;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number)) {
    throw invalid(`${field} must be an integer`);
  }
  if (min !== undefined && number < min) throw invalid(`${field} must be >= ${min}`);
  if (max !== undefined && number > max) throw invalid(`${field} must be <= ${max}`);
  return number;
}

export function boolValue(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (/^(true|1|yes|on)$/i.test(value.trim())) return true;
    if (/^(false|0|no|off)$/i.test(value.trim())) return false;
  }
  return Boolean(value);
}

export function normalizeTransmission(raw) {
  const value = text(raw, 'transmission', { max: 40 }).toLowerCase();
  if (!value) return 'automatic';
  if (/^(auto|automatic|automatique|automatico|automático)$/.test(value)) return 'automatic';
  if (/^(manual|manuelle|manualna)$/.test(value)) return 'manual';
  throw invalid(`transmission must be automatic or manual (got ${raw})`);
}

export function normalizeFuel(raw) {
  const value = text(raw, 'fuel', { max: 40 }).toLowerCase();
  if (!value) return 'petrol';
  if (/^(petrol|gasoline|essence|gasolina|benzine)$/.test(value)) return 'petrol';
  if (/^(diesel|gasoil|gasóleo)$/.test(value)) return 'diesel';
  if (/^(hybrid|petrol hybrid)$/.test(value)) return 'hybrid';
  if (/^(phev|plug-?in|plug-?in hybrid)$/.test(value)) return 'phev';
  if (/^(electric|ev|electrique|électrique)$/.test(value)) return 'electric';
  if (/^(lpg|cng|other)$/.test(value)) return 'other';
  return 'other';
}

export function normalizeCondition(raw) {
  const value = text(raw, 'condition', { max: 40 }).toLowerCase();
  if (!value) return 'good';
  if (/^(excellent|new|neuf|nuevo|novo)$/.test(value)) return 'excellent';
  if (/^(good|used|import|occasion|usado|usado)$/.test(value)) return 'good';
  if (/^(average|fair|regular)$/.test(value)) return 'average';
  if (/^(damaged|damage|broken)$/.test(value)) return 'damaged';
  return 'good';
}

export function mileageRangeFor(mileageKm) {
  const km = Number(mileageKm);
  if (!Number.isFinite(km) || km < 0) throw invalid('mileageKm must be >= 0');
  if (km < 10000) return 'lt10k';
  if (km < 50000) return 'between10k50k';
  if (km < 100000) return 'between50k100k';
  return 'gt100k';
}

/** 从下拉选项中按里程区间挑选文本。 */
export function chooseMileageOption(options, mileageKm) {
  const bucket = mileageRangeFor(mileageKm);
  const list = Array.isArray(options) ? options.map((item) => String(item || '').trim()).filter(Boolean) : [];
  const match = (re) => list.find((item) => re.test(item.replace(/[\u00a0\u202f]/g, ' ')));
  let found = null;
  if (bucket === 'lt10k') found = match(/less than\s*10|moins de\s*10/i);
  else if (bucket === 'between10k50k') found = match(/between\s*10.*and\s*50|entre\s*10.*et\s*50/i);
  else if (bucket === 'between50k100k') found = match(/between\s*50.*and\s*100|entre\s*50.*et\s*100/i);
  else found = match(/more than\s*100|plus de\s*100/i);
  if (!found) throw invalid(`mileage option not found for ${mileageKm} km (bucket ${bucket}); options: ${list.join(' | ')}`);
  return found;
}

export function phonePrefix(nationalOrIntl, explicitCountry) {
  const raw = text(nationalOrIntl, 'phone', { required: true, max: MAX_PHONE }).replace(/[\s\-()]/g, '');
  if (!raw) throw invalid('phone is required');
  if (raw.startsWith('+')) {
    const codes = Object.keys(PHONE_COUNTRIES).sort((a, b) => b.length - a.length);
    const code = codes.find((candidate) => raw.startsWith(candidate));
    if (!code) throw invalid(`unsupported phone dial code: ${raw.slice(0, 4)}...`);
    const national = raw.slice(code.length);
    if (!/^\d{6,15}$/.test(national)) throw invalid('phone national number looks invalid');
    return { dialCode: code, iso: explicitCountry || PHONE_COUNTRIES[code], national, full: raw };
  }
  if (explicitCountry && /^[a-z]{2}$/i.test(explicitCountry)) {
    const iso = explicitCountry.toLowerCase();
    const entry = Object.entries(PHONE_COUNTRIES).find(([, value]) => value === iso);
    if (!entry) throw invalid(`unsupported phoneCountry: ${explicitCountry}`);
    if (!/^\d{6,15}$/.test(raw)) throw invalid('phone national number looks invalid');
    return { dialCode: entry[0], iso, national: raw, full: `${entry[0]}${raw}` };
  }
  if (/^0\d{6,14}$/.test(raw)) {
    // 本地格式需要站点默认国家码；由调用方（站点配置）补齐。
    return { dialCode: '', iso: '', national: raw, full: raw, local: true };
  }
  throw invalid('phone must include a dial code, e.g. +8613648091632');
}

export function maskPhone(full) {
  const raw = String(full || '');
  if (raw.length <= 4) return '****';
  return `${raw.slice(0, 3)}****${raw.slice(-3)}`;
}

export function normalizeParams(raw, options = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const now = options?.now instanceof Date ? options.now : new Date();
  let config;
  try {
    config = resolveSiteConfig(input.site);
  } catch (error) {
    throw invalid(error.message);
  }
  const make = text(input.make, 'make', { required: true, max: 80 });
  const model = text(input.model, 'model', { required: true, max: 100 });
  const year = intValue(input.year, 'year', { min: 1980, max: now.getUTCFullYear() + 1 });
  const mileageKm = intValue(input.mileageKm, 'mileageKm', { min: 0, max: 1_000_000 });
  const transmission = normalizeTransmission(input.transmission);
  const fuel = normalizeFuel(input.fuel);
  const condition = normalizeCondition(input.condition);
  const contactName = text(input.contactName, 'contactName', { max: 80 }) || '刘红';
  let parsedPhone;
  try {
    parsedPhone = phonePrefix(input.phone, input.phoneCountry);
  } catch (error) {
    throw invalid(error.message);
  }
  if (parsedPhone.local) {
    parsedPhone = {
      dialCode: config.defaultDialCode,
      iso: explicitIsoForConfig(config),
      national: parsedPhone.national,
      full: `${config.defaultDialCode}${parsedPhone.national}`,
    };
  }
  if (!parsedPhone.iso) parsedPhone.iso = explicitIsoForConfig(config);
  const dryRun = boolValue(input.dryRun, true);
  const accountRef = text(input.accountRef, 'accountRef', { max: 128 }) || config.accountRef;
  if (!/^[A-Za-z0-9_-]+$/.test(accountRef)) throw invalid('accountRef must match A-Za-z0-9_-');
  const artifactDir = text(input.artifactDir, 'artifactDir', { max: 500 });
  const timeoutMs = intValue(input.timeoutMs, 'timeoutMs', { min: 15000, max: 600000, required: false }) || 300000;
  return {
    site: config.site,
    config,
    make,
    model,
    year,
    mileageKm,
    mileageRange: mileageRangeFor(mileageKm),
    transmission,
    fuel,
    condition,
    contactName,
    phone: parsedPhone,
    dryRun,
    accountRef,
    artifactDir,
    timeoutMs,
  };
}

function explicitIsoForConfig(config) {
  if (!config) return '';
  return String(config.phoneCountry || '').toLowerCase();
}

export function maskName(name) {
  const value = String(name || '').trim();
  if (value.length <= 1) return '*';
  return `${value[0]}***`;
}

export function buildLeadPayload(normalized) {
  return {
    brandName: normalized.make,
    modelName: normalized.model,
    fuelType: normalized.fuel,
    transmission: normalized.transmission,
    condition: normalized.condition,
    mileage: normalized.mileageRange === 'lt10k' ? '0-10000'
      : normalized.mileageRange === 'between10k50k' ? '10000-50000'
        : normalized.mileageRange === 'between50k100k' ? '50000-100000'
          : '100000+',
    year: normalized.year,
    fullName: normalized.contactName,
    phoneNumber: { code: normalized.phone.dialCode, number: normalized.phone.national },
  };
}
