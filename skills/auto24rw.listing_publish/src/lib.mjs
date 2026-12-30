// auto24rw.listing_publish 纯函数层：AUTO24.rw（auto24.rw，Next.js + GraphQL）卖车回电线索。
//
// 站点公开入口只有 https://auto24.rw/sell-car 的「Sell My Car Quickly」两步表单；
// 提交后走 GraphQL mutation CreateSellLead，由 AUTO24 电话联系卖家，不是公开车源广告。
// 站点第一步有限制：First Registration 选 Abroad 会直接提示
// "Auto24 cannot accept a vehicle that was first registered abroad."，
// 因此本 skill 只支持首次登记在卢旺达（Rwanda）的车辆。

export const SKILL_ID = 'auto24rw.listing_publish';
export const SITE = Object.freeze({
  site: 'auto24rw',
  name: 'AUTO24.rw',
  origin: 'https://auto24.rw',
  sellUrl: 'https://auto24.rw/sell-car',
  graphqlUrl: 'https://api.auto24.rw/graphql',
  defaultAccountRef: 'auto24rw-main',
});
export const TIMEOUT_DEFAULT_MS = 180000;
export const TIMEOUT_MIN_MS = 15000;
export const TIMEOUT_MAX_MS = 600000;
export const ACCOUNT_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class ParamError extends Error {
  constructor(code, message) { super(message); this.name = 'ParamError'; this.code = code; }
}
function invalid(message) { return new ParamError('invalid_params', message); }

export const FUEL_OPTIONS = Object.freeze({
  diesel: 'Diesel',
  petrol: 'Petrol',
  petrol_hybrid: 'Petrol hybrid',
  diesel_hybrid: 'Diesel hybrid',
  electric: 'Fully electric',
});

export const VEHICLE_TYPE_OPTIONS = Object.freeze({
  private: 'Private Vehicle',
  commercial: 'Commercial Vehicle',
});

export const OWNER_OPTIONS = Object.freeze({
  first_owner: '1st owner',
  second_owner: '2nd owner',
});

export const CIVILITY_OPTIONS = Object.freeze({ mr: 'Mr', mrs: 'Mrs' });

function normalizeEnum(raw, map, aliases = {}) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (map[key]) return key;
  for (const [alias, canonical] of Object.entries(aliases)) {
    if (alias.toLowerCase() === raw.trim().toLowerCase()) return canonical;
  }
  return null;
}

/**
 * 把手机号归一为站点可接受的国际格式（默认卢旺达 +250）。
 * 支持：+250788123456 / 250788123456 / 0788123456 / 788123456。
 * 其他国家号码必须以 + 开头，原样保留数字。
 */
export function normalizePhone(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalid('phone is required');
  const compact = raw.trim().replace(/[\s().-]/g, '');
  if (/^\+\d{8,15}$/.test(compact)) return compact;
  if (/^250\d{9}$/.test(compact)) return `+${compact}`;
  if (/^07\d{8}$/.test(compact)) return `+250${compact.slice(1)}`;
  if (/^7\d{8}$/.test(compact)) return `+250${compact}`;
  throw invalid('phone must be a Rwanda number (e.g. 0788123456 / +250788123456) or E.164 with +');
}


/** 中文/别名车型 → AUTO24.rw 站点车型标签（站点列表仅少量车型，先常见映射）。 */
export const MODEL_ALIASES = Object.freeze({
  '兰德酷路泽': 'LANDCRUISER',
  '陆地巡洋舰': 'LANDCRUISER',
  '普拉多': 'LANDCRUISER',
  '卡罗拉': 'COROLLA',
  '卡罗拉锐放': 'COROLLA CROSS',
  '凯美瑞': 'CAMRY',
  '海拉克斯': 'HILUX',
  '普锐斯': 'PRIUS',
  '锋兰达': 'FRONTLANDER',
  'rav4荣放': 'RAV4',
  '荣放': 'RAV4',
  '海豚': 'Dolphin',
  '元plus': 'ATTO3',
  '元up': 'YUAN UP',
  '宋plus': 'SongPlus',
  '途观': 'TIGUAN',
  '帕萨特': 'PASSAT',
  '途昂': 'TERAMONT',
  'id4crozz': 'i.D4 CROZZ',
  '哈弗初恋': 'Jolion',
  '初恋': 'Jolion',
});

export function resolveModelAlias(model) {
  const raw = String(model || '').trim();
  if (!raw) return raw;
  const norm = (v) => String(v || '').toLowerCase().replace(/[\s\-_()（）]+/g, '');
  const key = norm(raw);
  const entries = Object.entries(MODEL_ALIASES)
    .map(([alias, target]) => [norm(alias), target, alias])
    .sort((a, b) => b[0].length - a[0].length);
  for (const [aliasKey, target] of entries) {
    if (aliasKey && key === aliasKey) return target;
  }
  for (const [aliasKey, target] of entries) {
    if (aliasKey.length >= 2 && key.startsWith(aliasKey)) return target;
  }
  return raw;
}

export function maskPhone(phone) {
  const raw = String(phone || '');
  if (raw.length <= 4) return raw ? '***' : '';
  return `${raw.slice(0, 4)}***${raw.slice(-2)}`;
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const make = typeof input.make === 'string' ? input.make.trim() : '';
  if (!make) throw invalid('make is required');
  if (make.length > 60) throw invalid('make is too long');

  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (!model) throw invalid('model is required');
  if (model.length > 80) throw invalid('model is too long');

  const year = Number(input.year);
  const currentYear = new Date().getFullYear();
  if (!Number.isInteger(year) || year < 1986 || year > currentYear) {
    throw invalid(`year must be an integer between 1986 and ${currentYear}`);
  }

  const mileageKm = Number(input.mileageKm);
  if (!Number.isInteger(mileageKm) || mileageKm < 0 || mileageKm > 1000000) {
    throw invalid('mileageKm must be an integer between 0 and 1000000');
  }

  const licensePlate = typeof input.licensePlate === 'string' ? input.licensePlate.trim() : '';
  if (!licensePlate) throw invalid('licensePlate is required (the site rejects submissions without a plate)');
  if (licensePlate.length > 20) throw invalid('licensePlate is too long (max 20)');
  if (!/^[A-Za-z0-9 -]+$/.test(licensePlate)) throw invalid('licensePlate may only contain letters, digits, spaces and hyphens');

  const trimValue = typeof input.trim === 'string' ? input.trim.trim() : '';
  if (trimValue.length > 80) throw invalid('trim is too long (max 80)');

  let fuelKey = normalizeEnum(input.fuel || 'petrol', FUEL_OPTIONS, {
    'petrol hybrid': 'petrol_hybrid',
    'diesel hybrid': 'diesel_hybrid',
    'hybrid': 'petrol_hybrid',
    'phev': 'petrol_hybrid',
    'plug in hybrid': 'petrol_hybrid',
    'fully electric': 'electric',
    'ev': 'electric',
    'essence': 'petrol',
    'gazole': 'diesel',
  });
  if (!fuelKey) throw invalid('fuel must be one of diesel, petrol, petrol_hybrid, diesel_hybrid, electric');

  let vehicleTypeKey = normalizeEnum(input.vehicleType || 'private', VEHICLE_TYPE_OPTIONS, {
    'private vehicle': 'private',
    'commercial vehicle': 'commercial',
  });
  if (!vehicleTypeKey) throw invalid('vehicleType must be private or commercial');

  let ownerKey = normalizeEnum(input.owners || 'first_owner', OWNER_OPTIONS, {
    '1st owner': 'first_owner',
    '2nd owner': 'second_owner',
    'first': 'first_owner',
    'second': 'second_owner',
  });
  if (!ownerKey) throw invalid('owners must be first_owner or second_owner');

  let titleKey = normalizeEnum(input.title || 'mr', CIVILITY_OPTIONS);
  if (!titleKey) throw invalid('title must be mr or mrs');

  if (typeof input.firstRegistration === 'string' && input.firstRegistration.trim() !== ''
    && input.firstRegistration.trim().toLowerCase() !== 'rwanda') {
    throw new ParamError(
      'unsupported_vehicle',
      'AUTO24.rw 只接受首次登记在卢旺达（Rwanda）的车辆；First Registration=Abroad 会被站点直接拒绝',
    );
  }

  const firstName = typeof input.firstName === 'string' ? input.firstName.trim() : '';
  if (!firstName) throw invalid('firstName is required');
  if (firstName.length > 60) throw invalid('firstName is too long');
  const lastName = typeof input.lastName === 'string' ? input.lastName.trim() : '';
  if (!lastName) throw invalid('lastName is required');
  if (lastName.length > 60) throw invalid('lastName is too long');
  const city = typeof input.city === 'string' ? input.city.trim() : '';
  if (!city) throw invalid('city is required');
  if (city.length > 60) throw invalid('city is too long');

  const email = typeof input.email === 'string' ? input.email.trim() : '';
  if (!email || !EMAIL_RE.test(email) || email.length > 254) throw invalid('email must be a valid email address');

  const phone = normalizePhone(input.phone);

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

  return {
    make, model, year, mileageKm, licensePlate, trim: trimValue, vin,
    fuel: fuelKey, fuelLabel: FUEL_OPTIONS[fuelKey],
    vehicleType: vehicleTypeKey, vehicleTypeLabel: VEHICLE_TYPE_OPTIONS[vehicleTypeKey],
    owners: ownerKey, ownerLabel: OWNER_OPTIONS[ownerKey],
    title: titleKey, titleLabel: CIVILITY_OPTIONS[titleKey],
    firstRegistration: 'rwanda',
    firstName, lastName, city, email, phone,
    accountRef, headless, dryRun, timeoutMs, artifactDir,
  };
}

/** 构造站点实际提交给 CreateSellLead 的 input（仅用于预览/测试，不包含密码）。 */
export function buildSellLeadInput(options) {
  const digits = String(options.phone || '').replace(/^\+/, '');
  const code = digits.startsWith('250') ? '250' : digits.slice(0, 1);
  const number = digits.startsWith('250') ? digits.slice(3) : digits.slice(1);
  return {
    vehicleType: options.vehicleType,
    makeName: options.make.toLowerCase(),
    makeModelName: options.model,
    trim: options.trim || undefined,
    year: String(options.year),
    licensePlateNum: options.licensePlate,
    mileage: String(options.mileageKm),
    fuelType: options.fuelLabel,
    firstRegistration: 'rwanda',
    numOfOwner: options.ownerLabel,
    civility: options.titleLabel,
    city: options.city,
    fullName: `${options.firstName} ${options.lastName}`.trim(),
    email: options.email,
    phoneNumber: { code, number },
  };
}

export function buildResult({
  action = 'publish', status, dryRun = false, make = '', model = '', year = null,
  leadId = null, message = '', phone = '', nextStep = null, checkedAt,
} = {}) {
  return {
    site: 'auto24rw',
    action,
    status: status || 'unknown',
    dryRun: Boolean(dryRun),
    make: make || '',
    model: model || '',
    year: year ?? null,
    leadId: leadId || null,
    message: message || '',
    phoneMasked: maskPhone(phone),
    nextStep: nextStep || null,
    checkedAt: checkedAt || new Date().toISOString(),
  };
}
