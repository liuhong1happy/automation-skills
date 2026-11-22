// vehicle.normalize 的纯函数层：把来源各异的车辆字段归一成稳定 JSON。
//
// 设计约束：
//   - 不联网、不读盘、不读时钟；同样的输入永远得到同样的输出，便于单测与重放。
//   - 字段缺失返回 null 并记 warning，不静默丢字段；完全没有可识别字段才抛
//     invalid_params。
//   - 币种换算只使用调用方显式传入的 exchangeRates（rates[币种] = 每 1 base 的
//     该币种数量），不做任何内置汇率或联网查询。
//   - 里程同时给 km 与 miles，两个方向都取整，避免下游反复换算。

export const SKILL_ID = 'vehicle.normalize';

export const MIN_YEAR = 1950;
export const MAX_YEAR = 2100;
export const KM_PER_MILE = 1.609344;

// ISO 4217 小数位。没列出的币种按 2 位处理。
export const CURRENCY_EXPONENTS = Object.freeze({
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
});

// 只有明确无歧义的符号才自动识别；"$" 默认 USD，但调用方传入 currency 时以参数为准。
export const SYMBOL_CURRENCIES = Object.freeze({
  $: 'USD',
  'US$': 'USD',
  USD$: 'USD',
  '€': 'EUR',
  '£': 'GBP',
  '¥': 'CNY',
  '￥': 'CNY',
  '₦': 'NGN',
  '₹': 'INR',
  '₽': 'RUB',
  '₵': 'GHS',
  'R$': 'BRL',
  KSh: 'KES',
  KSH: 'KES',
  CFA: 'XOF',
  FCFA: 'XOF',
  'F CFA': 'XOF',
});

export const TRANSMISSION_ALIASES = Object.freeze({
  automatic: ['automatic', 'auto', 'at', 'a/t', '自动', '自动挡', '自动变速'],
  manual: ['manual', 'man', 'mt', 'm/t', 'stick', 'stick shift', '手动', '手动挡'],
  cvt: ['cvt', '无级变速', '无级'],
  dct: ['dct', 'dsg', 'pdk', 'dual clutch', 'dual-clutch', '双离合'],
  amt: ['amt', '半自动'],
  other: ['other', '其他'],
});

export const FUEL_ALIASES = Object.freeze({
  petrol: ['petrol', 'gasoline', 'gas', 'benzine', 'essence', 'gasolina', '汽油', '燃油'],
  diesel: ['diesel', 'gasoil', 'gasóleo', 'gasoleo', '柴油'],
  hybrid: ['hybrid', 'hev', 'phev', 'plug-in hybrid', 'plug in hybrid', '混动', '混合动力', '插电混动'],
  electric: ['electric', 'ev', 'bev', 'battery', '电动', '纯电', '纯电动'],
  lpg: ['lpg', 'gpl', 'glp'],
  cng: ['cng', 'gnv', 'gnc'],
  other: ['other', '其他'],
});

export const BODY_ALIASES = Object.freeze({
  suv: ['suv', '4x4', '4 wheel drives & suvs', '4 discos de roda e suvs', '越野', '越野车'],
  sedan: ['sedan', 'saloon', 'berline', '轿车', '三厢', '三厢车'],
  hatchback: ['hatchback', 'hatch', '两厢', '两厢车'],
  pickup: ['pickup', 'pick-up', 'pick up', '皮卡'],
  coupe: ['coupe', 'coupé', '双门', '轿跑'],
  mpv: ['mpv', 'minivan', 'mini van', 'van', '商务车', '面包车'],
  wagon: ['wagon', 'estate', '旅行车'],
  convertible: ['convertible', 'cabriolet', '敞篷', '敞篷车'],
  crossover: ['crossover', '跨界', '跨界车'],
});

export const DRIVETRAIN_ALIASES = Object.freeze({
  fwd: ['fwd', 'front-wheel drive', 'front wheel drive', '2wd', '前驱', '前轮驱动'],
  rwd: ['rwd', 'rear-wheel drive', 'rear wheel drive', '后驱', '后轮驱动'],
  awd: ['awd', 'all-wheel drive', 'all wheel drive', '全时四驱'],
  '4wd': ['4wd', '4x4', 'four-wheel drive', 'four wheel drive', '分时四驱', '四驱'],
});

export const CONDITION_ALIASES = Object.freeze({
  new: ['new', 'brand new', '全新', '新车'],
  used: [
    'used', 'second hand', 'secondhand', 'pre-owned', 'preowned',
    'tokunbo', 'foreign used', '二手', '二手车',
  ],
  import: ['import', 'importation', '进口'],
  demo: ['demo', 'demonstration', '展车'],
  salvage: ['salvage', 'damaged', '事故车'],
  certified: ['certified', 'certified pre-owned', 'cpo', '认证二手车'],
});

export const COLOR_ALIASES = Object.freeze({
  white: ['white', 'blanc', 'blanco', 'branco', 'branca', '白色'],
  black: ['black', 'noir', 'noire', 'negro', 'preto', 'preta', '黑色'],
  silver: ['silver', 'argent', 'plata', 'prata', 'prateado', '银色'],
  grey: ['grey', 'gray', 'gris', 'cinza', 'cinzento', 'cinzenta', '灰色'],
  red: ['red', 'rouge', 'rojo', 'vermelho', 'vermelha', '红色'],
  blue: ['blue', 'bleu', 'azul', '蓝色'],
  brown: ['brown', 'marron', 'marrom', '棕色', '褐色'],
  green: ['green', 'vert', 'verde', '绿色'],
  beige: ['beige', '米色'],
  gold: ['gold', 'or', 'dorado', 'dourado', '金色'],
  orange: ['orange', 'naranja', 'laranja', '橙色'],
  yellow: ['yellow', 'jaune', 'amarillo', 'amarelo', '黄色'],
  purple: ['purple', 'violet', 'morado', 'roxo', '紫色'],
});

// 常见品牌别名 -> 规范写法。未知品牌按词首字母大写处理。
const BRAND_ALIASES = new Map(Object.entries({
  toyota: 'Toyota',
  honda: 'Honda',
  nissan: 'Nissan',
  mazda: 'Mazda',
  mitsubishi: 'Mitsubishi',
  suzuki: 'Suzuki',
  subaru: 'Subaru',
  isuzu: 'Isuzu',
  lexus: 'Lexus',
  infiniti: 'Infiniti',
  acura: 'Acura',
  hyundai: 'Hyundai',
  kia: 'Kia',
  genesis: 'Genesis',
  ford: 'Ford',
  chevrolet: 'Chevrolet',
  chevy: 'Chevrolet',
  buick: 'Buick',
  cadillac: 'Cadillac',
  lincoln: 'Lincoln',
  jeep: 'Jeep',
  dodge: 'Dodge',
  ram: 'RAM',
  chrysler: 'Chrysler',
  tesla: 'Tesla',
  volkswagen: 'Volkswagen',
  vw: 'Volkswagen',
  audi: 'Audi',
  bmw: 'BMW',
  'mercedes-benz': 'Mercedes-Benz',
  mercedes: 'Mercedes-Benz',
  'mercedes benz': 'Mercedes-Benz',
  merc: 'Mercedes-Benz',
  benz: 'Mercedes-Benz',
  porsche: 'Porsche',
  peugeot: 'Peugeot',
  citroen: 'Citroën',
  citroën: 'Citroën',
  renault: 'Renault',
  volvo: 'Volvo',
  'land rover': 'Land Rover',
  landrover: 'Land Rover',
  'range rover': 'Land Rover',
  jaguar: 'Jaguar',
  'alfa romeo': 'Alfa Romeo',
  fiat: 'Fiat',
  mg: 'MG',
  roewe: 'Roewe',
  maxus: 'Maxus',
  byd: 'BYD',
  geely: 'Geely',
  chery: 'Chery',
  exeed: 'Exeed',
  jetour: 'Jetour',
  haval: 'Haval',
  tank: 'Tank',
  gwm: 'GWM',
  'great wall': 'GWM',
  greatwall: 'GWM',
  changan: 'Changan',
  omoda: 'Omoda',
  jaecoo: 'Jaecoo',
  hongqi: 'Hongqi',
  gac: 'GAC',
  jac: 'JAC',
  jmc: 'JMC',
  faw: 'FAW',
  dfsk: 'DFSK',
  dongfeng: 'Dongfeng',
  nio: 'NIO',
  xpeng: 'XPeng',
  'li auto': 'Li Auto',
  lixiang: 'Li Auto',
  zeekr: 'Zeekr',
  lynk: 'Lynk & Co',
  'lynk & co': 'Lynk & Co',
  avatr: 'Avatr',
  deepal: 'Deepal',
  aito: 'AITO',
  denza: 'Denza',
  leapmotor: 'Leapmotor',
  wuling: 'Wuling',
  baojun: 'Baojun',
  foton: 'Foton',
  sinotruk: 'Sinotruk',
  howo: 'HOWO',
  shacman: 'Shacman',
  yutong: 'Yutong',
  'king long': 'King Long',
  mini: 'MINI',
  smart: 'smart',
}));

const BRAND_ACRONYMS = new Set([
  'BMW', 'BYD', 'GMC', 'MG', 'GAC', 'JAC', 'JMC', 'FAW', 'DFSK',
  'GWM', 'NIO', 'XPENG', 'AITO', 'RAM', 'MINI', 'SUV', 'RV', 'EV',
]);

/** 参数校验失败。execute 会把它转换成 ctx.sdk.SkillError。 */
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

function isBlank(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/** 统一破折号、不换行空格与多余空白。 */
export function normalizeText(value) {
  return String(value ?? '')
    .replace(/[‐-―−﹘﹣－]/g, '-')
    .replace(/[   ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleCaseWord(word) {
  if (word === '') return word;
  if (BRAND_ACRONYMS.has(word.toUpperCase())) return word.toUpperCase();
  return word[0].toUpperCase() + word.slice(1).toLowerCase();
}

function titleCase(text) {
  return text
    .split(/(\s+|(?<=[A-Za-z])-|-(?=[A-Za-z]))/)
    .map((part) => (/^[A-Za-z]/.test(part) ? titleCaseWord(part) : part))
    .join('');
}

/** 品牌别名 -> 规范写法；未知品牌做词首字母大写（保留连字符分段）。 */
export function canonicalBrand(value) {
  const text = normalizeText(value);
  if (text === '') return null;
  const key = text.toLowerCase();
  if (BRAND_ALIASES.has(key)) return BRAND_ALIASES.get(key);
  return titleCase(text);
}

/** 车型：统一破折号与空白，保留原始大小写（CR–V / CR-V / CRV 不强行合并）。 */
export function canonicalModel(value) {
  const text = normalizeText(value);
  if (text === '') return null;
  return text.replace(/\s*-\s*/g, '-');
}

/** 币种符号/代码 -> ISO 代码；无法识别返回 null。 */
export function normalizeCurrency(value) {
  if (isBlank(value)) return null;
  const raw = String(value).trim();
  if (SYMBOL_CURRENCIES[raw]) return SYMBOL_CURRENCIES[raw];
  const upper = raw.toUpperCase();
  if (SYMBOL_CURRENCIES[upper]) return SYMBOL_CURRENCIES[upper];
  const letters = upper.replace(/[^A-Z]/g, '');
  if (/^[A-Z]{3}$/.test(letters)) return letters;
  return null;
}

/** 从任意文本里找币种代码或符号（"USD 12,800" / "$12,800" / "R$ 50,000"）。 */
export function currencyFromText(value) {
  if (isBlank(value)) return null;
  const text = String(value).trim();
  const upper = text.toUpperCase();
  // 先匹配更长的符号，避免 "R$" 被 "$"（USD）抢先命中。
  const symbols = Object.entries(SYMBOL_CURRENCIES)
    .sort(([left], [right]) => right.length - left.length);
  for (const [symbol, code] of symbols) {
    if (upper.includes(symbol.toUpperCase())) return code;
  }
  const match = upper.match(/\b[A-Z]{3}\b/);
  return match ? match[0] : null;
}

export function currencyExponent(code) {
  return CURRENCY_EXPONENTS[code] ?? 2;
}

/**
 * 解析金额。支持数字、千分位、欧洲式逗号小数、k/m 后缀（12.5k / 8m）。
 * 无法解析抛 invalid_params（调用方通常转成 warning）。
 */
export function parseAmount(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw invalid('amount must be a non-negative number');
    return value;
  }
  if (typeof value !== 'string') throw invalid('amount must be a number or string');
  let text = value.trim();
  if (text === '') throw invalid('amount is empty');

  let multiplier = 1;
  if (/万/.test(text)) {
    multiplier *= 10_000;
    text = text.replace(/万/g, '');
  }
  const suffix = text.match(/([kKmM])$/);
  if (suffix && /\d/.test(text)) {
    multiplier *= suffix[1].toLowerCase() === 'k' ? 1000 : 1_000_000;
    text = text.slice(0, suffix.index);
  }

  text = text.replace(/[^\d.,]/g, '');
  if (!/\d/.test(text)) throw invalid('amount has no digits');

  const lastComma = text.lastIndexOf(',');
  const lastDot = text.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) {
      // 12.800,50 -> 12800.50
      text = text.replace(/\./g, '').replace(',', '.');
    } else {
      // 12,800.50 -> 12800.50
      text = text.replace(/,/g, '');
    }
  } else if (lastComma >= 0) {
    const parts = text.split(',');
    const looksThousands = parts.length > 2
      || (parts.length === 2 && parts[1].length === 3 && parts[0].length >= 1 && parts[0].length <= 3);
    text = looksThousands ? parts.join('') : text.replace(',', '.');
  } else if (lastDot >= 0) {
    const parts = text.split('.');
    if (parts.length > 2) {
      text = parts.join('');
    } else if (parts[1].length === 3 && parts[0].length >= 1 && parts[0].length <= 3) {
      // "12.800" 在车价语境里几乎都是千分位。
      text = parts.join('');
    }
  }

  const amount = Number(text);
  if (!Number.isFinite(amount) || amount < 0) throw invalid('amount is not a finite number');
  return amount * multiplier;
}

/** 不依赖 locale 的金额格式化：USD 12,800.00 / XOF 8,500,000。 */
export function formatMoney(amount, code) {
  const exponent = currencyExponent(code);
  const fixed = Number(amount).toFixed(exponent);
  const [integer, fraction] = fixed.split('.');
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return exponent > 0 ? `${code} ${grouped}.${fraction}` : `${code} ${grouped}`;
}

function normalizeUnit(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (/^(mi|mile|miles|英里)$/.test(text)) return 'mi';
  if (/^(km|kilometer|kilometers|kilometre|kilometres|公里|千米)$/.test(text)) return 'km';
  return null;
}

/**
 * 解析里程，返回 { value, unit }；"4.5万公里"、"44,000 miles" 都能处理。
 * 无法解析抛 invalid_params。
 */
export function parseMileage(value, unitHint) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw invalid('mileage must be a non-negative number');
    return { value, unit: normalizeUnit(unitHint) ?? 'km' };
  }
  if (typeof value !== 'string') throw invalid('mileage must be a number or string');
  let text = value.trim();
  if (text === '') throw invalid('mileage is empty');

  let unit = normalizeUnit(unitHint);
  let multiplier = 1;

  if (/万\s*(公里|千米)/.test(text)) {
    unit = 'km';
    multiplier = 10_000;
    text = text.replace(/万\s*(公里|千米)/g, '');
  } else if (/万\s*英里/.test(text)) {
    unit = 'mi';
    multiplier = 10_000;
    text = text.replace(/万\s*英里/g, '');
  }

  const detected = text.match(/\b(miles|mile|mi|kilometers|kilometer|kilometres|kilometre|km)\b/i)
    // 没有空格时（70,000mi）上面的 \b 匹配不到，按结尾后缀再判一次。
    ?? text.match(/(miles|mile|mi|kilometers|kilometer|kilometres|kilometre|km)\s*$/i);
  if (detected) {
    unit = normalizeUnit(detected[1]);
    text = text.replace(detected[0], '');
  }
  if (!unit) unit = 'km';

  const kilo = text.match(/([kK])\s*$/);
  if (kilo) {
    multiplier *= 1000;
    text = text.slice(0, kilo.index);
  }

  text = text.replace(/[^\d.,]/g, '');
  if (!/\d/.test(text)) throw invalid('mileage has no digits');
  const lastComma = text.lastIndexOf(',');
  const lastDot = text.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) {
    text = lastComma > lastDot
      ? text.replace(/\./g, '').replace(',', '.')
      : text.replace(/,/g, '');
  } else if (lastComma >= 0) {
    const parts = text.split(',');
    text = (parts.length > 2 || (parts.length === 2 && parts[1].length === 3))
      ? parts.join('')
      : text.replace(',', '.');
  } else if (lastDot >= 0) {
    const parts = text.split('.');
    if (parts.length > 2) text = parts.join('');
    else if (parts[1].length === 3) text = parts.join('');
  }

  const number = Number(text);
  if (!Number.isFinite(number) || number < 0) throw invalid('mileage is not a finite number');
  return { value: number * multiplier, unit };
}

/** 把里程统一成整数 km/miles 两个口径。 */
export function canonicalMileage(parsed) {
  const value = Math.round(parsed.value);
  if (parsed.unit === 'mi') {
    return { value, unit: 'mi', km: Math.round(value * KM_PER_MILE), miles: value };
  }
  return { value, unit: 'km', km: value, miles: Math.round(value / KM_PER_MILE) };
}

/** 年份：从文本中取第一个 19xx/20xx；越界返回 null 并由调用方记 warning。 */
export function parseYear(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return null;
    return value >= MIN_YEAR && value <= MAX_YEAR ? value : null;
  }
  if (typeof value !== 'string') return null;
  const match = value.match(/\b(19\d{2}|20\d{2})\b/);
  if (!match) return null;
  const year = Number(match[1]);
  return year >= MIN_YEAR && year <= MAX_YEAR ? year : null;
}

function normalizeEnum(value, aliases, field, warnings) {
  if (isBlank(value)) return null;
  const raw = String(value).trim();
  const key = normalizeText(raw).toLowerCase();
  for (const [canonical, list] of Object.entries(aliases)) {
    if (list.includes(key)) return canonical;
  }
  // 允许 "Automatic Transmission" 这类带后缀的写法。
  for (const [canonical, list] of Object.entries(aliases)) {
    if (list.some((alias) => alias.length >= 3 && key.startsWith(`${alias} `))) return canonical;
  }
  warnings.push({
    field,
    code: `unknown_${field}`,
    message: `unrecognized ${field}: ${raw}`,
  });
  return null;
}

function pick(source, keys) {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null && source[key] !== '') return source[key];
  }
  return undefined;
}

function parseRates(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const base = normalizeCurrency(raw.base) ?? (raw.base === undefined ? 'USD' : null);
  const table = raw.rates && typeof raw.rates === 'object' && !Array.isArray(raw.rates)
    ? raw.rates
    : raw;
  if (!base) return null;
  const rates = {};
  for (const [code, rate] of Object.entries(table)) {
    if (code === 'base' || code === 'rates') continue;
    const currency = normalizeCurrency(code);
    const number = Number(rate);
    if (!currency || !Number.isFinite(number) || number <= 0) continue;
    rates[currency] = number;
  }
  if (Object.keys(rates).length === 0) return null;
  if (rates[base] === undefined) rates[base] = 1;
  return { base, rates };
}

function pushMissing(missing, field, value) {
  if (value === null || value === undefined) missing.push(field);
}

/**
 * 主归一函数。
 *
 * @param {object} raw 扁平字段或 { vehicle: {...}, ... } 包装
 * @param {{targetCurrency?: string, targetMileageUnit?: string, exchangeRates?: object}} [options]
 * @returns {{ok: true, vehicle: object, conversions: object, warnings: object[], missing: string[]}}
 */
export function normalizeVehicle(raw, options = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('vehicle must be an object');
  }
  const source = raw.vehicle && typeof raw.vehicle === 'object' && !Array.isArray(raw.vehicle)
    ? { ...raw.vehicle, ...raw }
    : raw;

  const warnings = [];
  const missing = [];

  const hasAny = [
    'brand', 'make', 'manufacturer', 'model', 'modelName', 'trim', 'variant', 'version',
    'year', 'modelYear', 'yearOfManufacture',
    'price', 'priceAmount', 'amount', 'currency', 'priceCurrency', 'currencyCode',
    'mileage', 'mileageValue', 'odometer', 'km', 'miles',
    'vin', 'chassis', 'chassisNumber', 'title', 'heading',
    'transmission', 'gearbox', 'transmissionType',
    'fuelType', 'fuel', 'fuel_type', 'bodyType', 'body', 'body_type',
    'drivetrain', 'drive', 'driveType', 'condition', 'conditionType',
    'color', 'colour', 'exteriorColor',
  ].some((key) => !isBlank(source[key]));
  if (!hasAny) throw invalid('no recognizable vehicle fields in input');

  const brand = canonicalBrand(pick(source, ['brand', 'make', 'manufacturer']));
  const model = canonicalModel(pick(source, ['model', 'modelName']));
  const trim = normalizeText(pick(source, ['trim', 'variant', 'version'])) || null;
  const year = parseYear(pick(source, ['year', 'modelYear', 'yearOfManufacture']));
  if (year === null && !isBlank(pick(source, ['year', 'modelYear', 'yearOfManufacture']))) {
    warnings.push({
      field: 'year',
      code: 'unparseable_year',
      message: `year must be ${MIN_YEAR}-${MAX_YEAR}`,
    });
  }

  // ---- 价格与币种 ----
  let currency = normalizeCurrency(pick(source, ['currency', 'priceCurrency', 'currencyCode']));
  const rawPrice = pick(source, ['price', 'priceAmount', 'amount']);
  let price = null;
  if (!isBlank(rawPrice)) {
    let amount = null;
    try {
      amount = parseAmount(rawPrice);
    } catch (error) {
      warnings.push({ field: 'price', code: 'unparseable_price', message: error.message });
    }
    const embedded = currencyFromText(rawPrice);
    if (!currency && embedded) currency = embedded;
    else if (currency && embedded && embedded !== currency) {
      warnings.push({
        field: 'currency',
        code: 'currency_mismatch',
        message: `price text says ${embedded} but currency param is ${currency}; using ${currency}`,
      });
    }
    if (amount !== null) {
      if (!currency) {
        currency = 'USD';
        warnings.push({
          field: 'currency',
          code: 'currency_assumed',
          message: 'currency missing; assuming USD',
        });
      }
      price = {
        amount,
        currency,
        exponent: currencyExponent(currency),
        minor: Math.round(amount * (10 ** currencyExponent(currency))),
        text: formatMoney(amount, currency),
      };
    }
  } else if (currency) {
    warnings.push({
      field: 'price',
      code: 'missing_price',
      message: `currency ${currency} provided without a price`,
    });
  }

  // ---- 里程 ----
  const mileageKey = ['mileage', 'mileageValue', 'odometer', 'km', 'miles']
    .find((key) => !isBlank(source[key]));
  let mileage = null;
  if (mileageKey) {
    const hint = mileageKey === 'km' ? 'km' : mileageKey === 'miles' ? 'mi' : pick(source, ['mileageUnit', 'unit']);
    try {
      mileage = canonicalMileage(parseMileage(source[mileageKey], hint));
    } catch (error) {
      warnings.push({ field: 'mileage', code: 'unparseable_mileage', message: error.message });
    }
  }

  // ---- 枚举 ----
  const transmission = normalizeEnum(
    pick(source, ['transmission', 'gearbox', 'transmissionType']),
    TRANSMISSION_ALIASES,
    'transmission',
    warnings,
  );
  const fuelType = normalizeEnum(
    pick(source, ['fuelType', 'fuel', 'fuel_type']),
    FUEL_ALIASES,
    'fuelType',
    warnings,
  );
  const bodyType = normalizeEnum(
    pick(source, ['bodyType', 'body', 'body_type']),
    BODY_ALIASES,
    'bodyType',
    warnings,
  );
  const drivetrain = normalizeEnum(
    pick(source, ['drivetrain', 'drive', 'driveType']),
    DRIVETRAIN_ALIASES,
    'drivetrain',
    warnings,
  );
  const condition = normalizeEnum(
    pick(source, ['condition', 'conditionType']),
    CONDITION_ALIASES,
    'condition',
    warnings,
  );
  const color = normalizeEnum(
    pick(source, ['color', 'colour', 'exteriorColor']),
    COLOR_ALIASES,
    'color',
    warnings,
  );

  // ---- VIN / 标题 ----
  let vin = normalizeText(pick(source, ['vin', 'chassis', 'chassisNumber'])).toUpperCase().replace(/\s+/g, '');
  if (vin === '') vin = null;
  else if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) {
    warnings.push({
      field: 'vin',
      code: 'vin_not_17_chars',
      message: 'VIN is not a 17-character ISO 3779 value; kept as-is',
    });
  }

  const providedTitle = normalizeText(pick(source, ['title', 'heading']));
  const titleParts = [year, brand, model, trim].filter((part) => part !== null && part !== undefined && part !== '');
  const title = providedTitle || (titleParts.length > 0 ? titleParts.join(' ') : null);

  // ---- 缺失字段（只列核心几项，可选字段不刷屏） ----
  pushMissing(missing, 'brand', brand);
  pushMissing(missing, 'model', model);
  pushMissing(missing, 'year', year);
  pushMissing(missing, 'price', price);
  pushMissing(missing, 'mileage', mileage);

  // ---- 换算 ----
  const conversions = { price: null, mileage: null };

  const targetCurrency = normalizeCurrency(options.targetCurrency);
  if (targetCurrency && price) {
    if (targetCurrency === price.currency) {
      conversions.price = {
        from: price.currency,
        to: targetCurrency,
        rate: 1,
        amount: price.amount,
        text: formatMoney(price.amount, targetCurrency),
        applied: false,
      };
    } else {
      const table = parseRates(options.exchangeRates);
      const fromRate = table?.rates[price.currency];
      const toRate = table?.rates[targetCurrency];
      if (!table || fromRate === undefined || toRate === undefined) {
        warnings.push({
          field: 'exchangeRates',
          code: 'missing_exchange_rate',
          message: `no rate for ${price.currency} -> ${targetCurrency}; pass exchangeRates `
            + '({ base, rates }) to convert',
        });
      } else {
        const rate = toRate / fromRate;
        const amount = price.amount * rate;
        conversions.price = {
          from: price.currency,
          to: targetCurrency,
          rate,
          amount,
          text: formatMoney(amount, targetCurrency),
          applied: true,
        };
      }
    }
  } else if (targetCurrency && !price) {
    warnings.push({
      field: 'targetCurrency',
      code: 'no_price_to_convert',
      message: `targetCurrency ${targetCurrency} ignored because price is missing`,
    });
  }

  const targetMileageUnit = mileage ? normalizeUnit(options.targetMileageUnit) : null;
  if (options.targetMileageUnit && !targetMileageUnit) {
    warnings.push({
      field: 'targetMileageUnit',
      code: 'invalid_mileage_unit',
      message: 'targetMileageUnit must be km or mi',
    });
  }
  if (targetMileageUnit && mileage) {
    conversions.mileage = {
      from: mileage.unit,
      to: targetMileageUnit,
      value: targetMileageUnit === 'mi' ? mileage.miles : mileage.km,
      applied: targetMileageUnit !== mileage.unit,
    };
  }

  return {
    ok: true,
    vehicle: {
      brand,
      model,
      trim,
      year,
      title,
      price,
      mileage,
      transmission,
      fuelType,
      bodyType,
      drivetrain,
      color,
      condition,
      vin,
    },
    conversions,
    warnings,
    missing,
  };
}

/** 从 execute 参数里取出车辆字段与换算选项。 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const vehicle = input.vehicle && typeof input.vehicle === 'object' && !Array.isArray(input.vehicle)
    ? { ...input.vehicle, ...input }
    : input;
  return {
    vehicle,
    targetCurrency: input.targetCurrency ?? null,
    targetMileageUnit: input.targetMileageUnit ?? null,
    exchangeRates: input.exchangeRates ?? null,
  };
}

export function buildNormalizeResult(result) {
  return {
    ok: true,
    vehicle: result.vehicle,
    conversions: result.conversions,
    warnings: result.warnings,
    missing: result.missing,
  };
}
