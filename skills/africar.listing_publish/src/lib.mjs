// africar.listing_publish 的纯函数层：
//   - 标签/别名匹配（燃料、颜色、车身、驱动、车况、变速箱、驱动形式，多语言）
//   - 车型名归一（CarGambia 写 CR-V，其余三站写 en dash 的 CR–V）
//   - 本币价格校验（绝不静默换算）
//   - 电话参数与 intl-tel-input 回显校验（Kaadol 的国码重复 bug）
//   - 限流/维护提示识别（英/法/葡）
//   - 提交结果分类（published / pending_review / post_unknown）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

import path from 'node:path';

import { InputError, invalid } from './errors.mjs';
import {
  SITE_IDS,
  buildSiteUrls,
  isAllowedSiteHost,
  resolveSiteConfig,
} from './sites.mjs';

export { InputError, SITE_IDS, buildSiteUrls, isAllowedSiteHost, resolveSiteConfig };

export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 5000;
export const MAKE_MAX = 60;
export const MODEL_MAX = 60;
export const COLOR_MAX = 40;
export const CITY_MAX = 80;
export const MILEAGE_MAX = 1000000;
export const YEAR_MIN = 1980;
export const VIN_MAX = 64;

// 站点实测：单张图片 >5 MB 直接 422（{"pictures.url":["is too big ..."]}），
// 且一次最多 4 张。
export const IMAGE_MIN = 1;
export const IMAGE_MAX = 4;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_EXTENSIONS = Object.freeze(new Set(['.jpg', '.jpeg', '.png', '.webp']));

export const TIMEOUT_DEFAULT_MS = 300000;
export const TIMEOUT_MIN_MS = 60000;
export const TIMEOUT_MAX_MS = 900000;

export const DEFAULT_DRIVE = 'left';
export const DEFAULT_CONDITION = 'import';
export const DEFAULT_TRANSMISSION = 'automatic';
export const DEFAULT_CONTACT_NAME = 'SinoAutoCars';

export const ACCOUNT_REF_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// E.164：+、1–15 位数字、不以 0 开头。站点接受 +86。
export const PHONE_RE = /^\+[1-9]\d{6,14}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// 文本归一与选项匹配
// ---------------------------------------------------------------------------

/**
 * 统一破折号与空白：CR–V（U+2013 en dash）、CR—V（em dash）、CR−V（minus）、
 * 不换行空格都归成 ASCII '-' 与普通空格。车型选择器与回查都用它。
 */
export function normalizeText(value) {
  return String(value ?? '')
    .replace(/[‐-―−﹘﹣－]/g, '-')
    .replace(/[   ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 去掉所有非字母数字，用于「CR-V / CRV / cr v」这类比较。 */
export function stripPunctuation(value) {
  return normalizeText(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** 车型名比较：忽略大小写、破折号种类与空格（CR–V === CR-V === CRV）。 */
export function modelNameMatches(a, b) {
  const left = normalizeText(a).toLowerCase();
  const right = normalizeText(b).toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  const leftStripped = stripPunctuation(left);
  return leftStripped !== '' && leftStripped === stripPunctuation(right);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 在 <select> 的 options 里按别名找一项。返回匹配的 option 或 null。
 * options: [{ value, text }]（value 为空的 placeholder 永远不匹配）
 *
 * 顺序：规范化全等 → 去标点全等 → 词边界包含（"SUV" 命中 "4 discos de roda e SUVs"）。
 */
export function matchOption(options, aliases, { contains = true } = {}) {
  const list = Array.isArray(options) ? options : [];
  const usable = list.filter((option) => option && String(option.value ?? '') !== '');
  const wanted = (Array.isArray(aliases) ? aliases : [aliases])
    .map((alias) => normalizeText(alias).toLowerCase())
    .filter(Boolean);
  if (wanted.length === 0) return null;

  const normalizedText = (option) => normalizeText(option.text).toLowerCase();
  let hit = usable.find((option) => wanted.includes(normalizedText(option)));
  if (hit) return hit;

  const strippedWanted = wanted.map(stripPunctuation).filter(Boolean);
  hit = usable.find((option) => strippedWanted.includes(stripPunctuation(normalizedText(option))));
  if (hit) return hit;

  if (!contains) return null;
  hit = usable.find((option) => {
    const text = normalizedText(option);
    // 允许英文复数：SUV 命中 "4 discos de roda e SUVs"。
    return wanted.some((alias) => new RegExp(
      `(^|[^a-z0-9])${escapeRegExp(alias)}(s)?([^a-z0-9]|$)`,
    ).test(text));
  });
  return hit ?? null;
}

// ---------------------------------------------------------------------------
// 多语言下拉选项别名（按标签文字选，绝不按 id / 顺序）
// ---------------------------------------------------------------------------

// 部分中国品牌在非洲站没有独立品牌项：先按母品牌匹配，再退回 other。
export const BRAND_FALLBACK_ALIASES = Object.freeze({
  tank: Object.freeze(['great wall', 'gwm', 'haval']),
  // 极氪（Zeekr）在非洲站品牌库通常没有独立项，先找 Zeekr，再退回母公司 Geely。
  '极氪': Object.freeze(['zeekr', 'geely']),
  zeekr: Object.freeze(['geely']),
  // 鸿蒙智行/尚界（SAIC + Huawei）2026 新款，非洲站品牌库没有独立项；
  // 退回 SAIC 旗下已有的 MG，再把具体型号留在标题和正文里。
  hima: Object.freeze(['mg', 'geely', 'byd']),
  shangjie: Object.freeze(['mg', 'geely', 'byd']),
  '鸿蒙智行': Object.freeze(['mg', 'geely', 'byd']),
  '尚界': Object.freeze(['mg', 'geely', 'byd']),
});

// 站点品牌库没有该品牌时的通用兜底（大多数非洲站有 these 中的前几个）。
export const GENERIC_BRAND_FALLBACKS = Object.freeze(['other', 'mg', 'byd', 'geely', 'changan', 'great wall', 'haval', 'chery', 'toyota']);

// 主推车型在部分国家站车型库里缺失时（如 Tank 300 不在老版 Great Wall/Haval 列表里）：
// 精确匹配和 other 都失败后，按此表选同源近似车型；具体型号仍写在标题和正文里。
// 按 `<make> <model>` 小写归一作为键，值为按优先级排列的别名。
export const MODEL_FALLBACK_ALIASES = Object.freeze({
  'tank 300': Object.freeze(['hover h5', 'hover h6', 'hover h3', 'h9', 'h6']),
  // 极氪 9X 在非洲站 Geely 车型库里没有对应项，回退到同品牌 SUV 车型 Atlas；
  // 具体型号仍保留在标题和正文中。
  'zeekr 9x': Object.freeze(['atlas']),
  'zeekr 9x 2026款': Object.freeze(['atlas']),
  // 鸿蒙智行 尚界Z7 退回 MG 后的近似 SUV 型号；具体型号仍写在标题和正文里。
  'hima 尚界z7': Object.freeze(['rx5', 'zs', 'gs']),
  'hima 尚界z7 2026款': Object.freeze(['rx5', 'zs', 'gs']),
  'hima 尚界z7 2026款 max+': Object.freeze(['rx5', 'zs', 'gs']),
  'hima shangjie z7': Object.freeze(['rx5', 'zs', 'gs']),
});

export const FUEL_ALIASES = Object.freeze({
  petrol: Object.freeze(['petrol', 'gasoline', 'gasolina', 'essence', 'benzine', 'benzina']),
  diesel: Object.freeze(['diesel', 'gasoleo', 'gasóleo', 'gasoil', 'gazole']),
  hybrid: Object.freeze(['hybrid', 'hybride', 'híbrido', 'hibrido']),
  electric: Object.freeze(['electric', 'électrique', 'electrique', 'elétrico', 'eletrico', 'ev']),
  lpg: Object.freeze(['lpg', 'gpl', 'glp']),
  cng: Object.freeze(['cng', 'gnv', 'gnc', 'gas natural', 'gás natural']),
});

export const COLOR_ALIASES = Object.freeze({
  white: Object.freeze(['white', 'blanc', 'blanco', 'branco', 'branca']),
  black: Object.freeze(['black', 'noir', 'noire', 'negro', 'preto', 'preta']),
  silver: Object.freeze(['silver', 'argent', 'plata', 'prata', 'prateado']),
  grey: Object.freeze(['grey', 'gray', 'gris', 'cinza', 'cinzento', 'cinzenta']),
  red: Object.freeze(['red', 'rouge', 'rojo', 'vermelho', 'vermelha']),
  blue: Object.freeze(['blue', 'bleu', 'blu', 'azul']),
  brown: Object.freeze(['brown', 'marron', 'marrón', 'marrom', 'castanho', 'castanha']),
  green: Object.freeze(['green', 'vert', 'verde']),
  beige: Object.freeze(['beige']),
  gold: Object.freeze(['gold', 'or', 'dorado', 'dourado', 'ouro']),
  orange: Object.freeze(['orange', 'naranja', 'laranja']),
  yellow: Object.freeze(['yellow', 'jaune', 'amarillo', 'amarelo']),
});

export const BODY_ALIASES = Object.freeze({
  suv: Object.freeze([
    'suv', 'suvs', '4 wheel drives & suvs', '4 wheel drive & suv',
    '4 discos de roda e suvs', 'jipe', '4x4',
  ]),
  sedan: Object.freeze(['sedan', 'saloon', 'berline', 'berlina', '4 portas']),
  hatchback: Object.freeze(['hatchback', 'compact', 'citadine', 'hatch']),
  pickup: Object.freeze(['pickup', 'pick-up', 'picape', 'camioneta', 'caminhonete']),
  coupe: Object.freeze(['coupe', 'coupé']),
  mpv: Object.freeze(['mpv', 'van', 'minivan', 'monovolume', 'monospace']),
  wagon: Object.freeze(['wagon', 'estate', 'sw', 'break']),
});

export const DRIVE_ALIASES = Object.freeze({
  left: Object.freeze(['left', 'left hand drive', 'left-hand drive', 'lhd', 'gauche', 'esquerda']),
  right: Object.freeze(['right', 'right hand drive', 'right-hand drive', 'rhd', 'droite', 'direita']),
});

export const CONDITION_ALIASES = Object.freeze({
  import: Object.freeze(['import', 'importation', 'imported', 'importado', 'importada', 'used import']),
  used: Object.freeze(['used', 'occasion', 'usado', 'usada', 'segunda mano']),
  new: Object.freeze(['new', 'brand new', 'neuf', 'neuve', 'novo', 'nuevo']),
});

export const TRANSMISSION_ALIASES = Object.freeze({
  automatic: Object.freeze(['automatic', 'automatique', 'automático', 'automatico', 'auto', 'at', 'cvt']),
  manual: Object.freeze(['manual', 'manuelle', 'manuell', 'mt']),
});

export const DRIVETRAIN_ALIASES = Object.freeze({
  fwd: Object.freeze(['front wheel drive', 'front-wheel drive', 'fwd', '2wd', '4x2', 'traction avant', 'dianteira']),
  rwd: Object.freeze(['rear wheel drive', 'rear-wheel drive', 'rwd', 'traction arrière', 'traseira']),
  awd: Object.freeze(['four wheel drive', '4 wheel drive', '4wd', 'awd', '4x4', 'intégrale', 'integral', 'tração integral']),
});

function findCanonicalKey(table, value) {
  const text = normalizeText(value).toLowerCase();
  if (!text) return null;
  if (Object.prototype.hasOwnProperty.call(table, text)) return text;
  for (const [key, aliases] of Object.entries(table)) {
    if (aliases.some((alias) => normalizeText(alias).toLowerCase() === text)) return key;
  }
  return null;
}

/** 枚举归一：接受别名（大小写不敏感），返回规范 key；必填时不做兜底猜测。 */
export function normalizeEnum(value, table, name, fallback = null) {
  if (value === undefined || value === null || String(value).trim() === '') {
    if (fallback !== null) return fallback;
    throw invalid(`${name} is required（可选：${Object.keys(table).join(', ')}）`);
  }
  const key = findCanonicalKey(table, value);
  if (!key) {
    throw invalid(`${name} must be one of: ${Object.keys(table).join(', ')}（got ${value}）`);
  }
  return key;
}

/**
 * 某个字段值在页面下拉里可能出现的所有文案。
 * 颜色允许自定义（下拉里会有 Metallic、Pearl 之类），未知颜色原样参与匹配。
 */
export function optionAliases(field, value) {
  if (field === 'fuel') {
    const key = normalizeEnum(value, FUEL_ALIASES, 'fuel');
    return [...FUEL_ALIASES[key]];
  }
  if (field === 'bodyType') {
    const key = findCanonicalKey(BODY_ALIASES, value);
    return key ? [...BODY_ALIASES[key]] : [normalizeText(value)];
  }
  if (field === 'color') {
    const key = findCanonicalKey(COLOR_ALIASES, value);
    return key ? [...COLOR_ALIASES[key]] : [normalizeText(value)];
  }
  if (field === 'drive') {
    const key = normalizeEnum(value, DRIVE_ALIASES, 'drive');
    return [...DRIVE_ALIASES[key]];
  }
  if (field === 'condition') {
    const key = normalizeEnum(value, CONDITION_ALIASES, 'condition');
    return [...CONDITION_ALIASES[key]];
  }
  if (field === 'transmission') {
    const key = normalizeEnum(value, TRANSMISSION_ALIASES, 'transmission');
    return [...TRANSMISSION_ALIASES[key]];
  }
  if (field === 'drivetrain') {
    const key = normalizeEnum(value, DRIVETRAIN_ALIASES, 'drivetrain');
    return [...DRIVETRAIN_ALIASES[key]];
  }
  throw invalid(`unknown option field: ${field}`);
}

// 站点的单选框 id（cg-fill8.mjs 实测）。条件/驱动在多数站一致；
// 找不到 id 时 skill.mjs 会退回按标签文字选，所以这里只作为首选。
export const CAR_TYPE_RADIO_ID = 'listing_car_type_car';
export const CONDITION_RADIO_IDS = Object.freeze({
  import: Object.freeze(['listing_condition_import_listing']),
  used: Object.freeze(['listing_condition_used_listing']),
  new: Object.freeze(['listing_condition_new_listing']),
});
export const DRIVE_RADIO_IDS = Object.freeze({
  left: Object.freeze(['listing_wheel_left']),
  right: Object.freeze(['listing_wheel_right']),
});
export const TRANSMISSION_RADIO_IDS = Object.freeze({
  automatic: Object.freeze(['listing_gear_type_automatic']),
  manual: Object.freeze(['listing_gear_type_manual']),
});

// ---------------------------------------------------------------------------
// 价格（本币整数，绝不换算）
// ---------------------------------------------------------------------------

const KNOWN_CURRENCY_CODES = new Set([
  'GMD', 'LRD', 'AOA', 'XOF', 'XAF', 'USD', 'EUR', 'GBP', 'NGN', 'GHS',
  'SLL', 'CDF', 'CNY', 'RMB', 'ZAR', 'KES', 'CAD', 'AUD', 'JPY', 'INR',
]);
const CURRENCY_SYMBOLS = /[$€£¥₹₦₵₣]/;

/**
 * price 参数归一为「该站本币的整数金额」。
 *
 * - 数字直接取整（必须是整数）；
 * - 字符串允许千位分隔（1,097,000 / 1.097.000 / 1 097 000）和本币代码前缀；
 * - 出现别的币种（USD / $ / EUR / 非本站本币代码）直接 invalid_params：
 *   skill 不会自动换算，调用方必须自己换成本币再传。
 * - 已验证区间的站（CarGambia / CarMunu）超界即拒绝；未验证的站只返回 warning。
 */
export function normalizeLocalPrice(raw, config) {
  if (!config || typeof config !== 'object') throw invalid('site config is required');
  const { currency } = config;

  if (raw === null || raw === undefined || raw === '') {
    throw invalid(`price is required（${currency}，本币整数）`);
  }

  let amount;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      throw invalid(`price must be a whole number of ${currency}`);
    }
    amount = raw;
  } else if (typeof raw === 'string') {
    const text = normalizeText(raw);
    if (text === '') throw invalid(`price is required（${currency}，本币整数）`);

    if (CURRENCY_SYMBOLS.test(text)) {
      throw invalid(
        `price must be in ${currency}, not a symbol-prefixed amount（${text}）; `
          + 'convert to the local price yourself — this skill never converts currency',
      );
    }
    for (const match of text.match(/[A-Za-z]{3}/g) ?? []) {
      const code = match.toUpperCase();
      if (!KNOWN_CURRENCY_CODES.has(code)) continue;
      if (code !== currency) {
        throw invalid(
          `price must be in ${currency}, got ${code}; `
            + 'convert to the local price yourself — this skill never converts currency',
        );
      }
    }

    const plain = text.replace(/[A-Za-z]/g, '').replace(/[\s'’]/g, '');
    if (!/^[\d.,]+$/.test(plain)) {
      throw invalid(`price must be a number in ${currency}（got ${raw}）`);
    }
    const fraction = plain.match(/[.,](\d{1,2})$/);
    if (fraction && plain.replace(/[.,]/g, '').length > fraction[1].length) {
      throw invalid(`price must be a whole number in ${currency}（no decimals）`);
    }
    const digits = plain.replace(/[.,]/g, '');
    if (!/^\d+$/.test(digits)) {
      throw invalid(`price must be a number in ${currency}（got ${raw}）`);
    }
    amount = Number(digits);
  } else {
    throw invalid('price must be a number or a numeric string');
  }

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw invalid(`price must be a positive integer in ${currency}`);
  }

  const { priceMin, priceMax, priceRangeVerified } = config;
  let warning = null;
  if (priceRangeVerified) {
    if (amount < priceMin || amount > priceMax) {
      throw invalid(
        `price must be ${priceMin}–${priceMax} ${currency} on ${config.site}（site price range）`,
      );
    }
  } else if (amount < (priceMin ?? 1) || amount > (priceMax ?? Number.MAX_SAFE_INTEGER)) {
    warning = `price ${amount} ${currency} is outside the estimated range `
      + `${priceMin}–${priceMax}; the site may truncate it`;
  }

  return { amount, currency, warning };
}

/**
 * 解析 autoNumeric 回显的价格文本：1,097,000 / 1.097.000 / 1 097 000,00 → 1097000。
 * 最后一个分隔符后只有 1–2 位数字时视为小数，其余视为千位分隔。
 */
export function parseDisplayedPrice(text) {
  const raw = normalizeText(text).replace(/[^\d.,]/g, '');
  if (raw === '' || !/^[\d.,]+$/.test(raw)) return null;
  const lastSeparator = Math.max(raw.lastIndexOf(','), raw.lastIndexOf('.'));
  const tail = lastSeparator >= 0 ? raw.slice(lastSeparator + 1) : '';
  let normalized;
  if (lastSeparator >= 0 && tail.length > 0 && tail.length <= 2 && /^\d+$/.test(tail)) {
    normalized = `${raw.slice(0, lastSeparator).replace(/[.,]/g, '')}.${tail}`;
  } else {
    normalized = raw.replace(/[.,]/g, '');
  }
  const value = Number(normalized);
  if (!Number.isFinite(value)) return null;
  return Math.round(value);
}

// ---------------------------------------------------------------------------
// 电话
// ---------------------------------------------------------------------------

/** 电话参数：国际格式，允许空格/括号/连字符，归一成 +<digits>。 */
export function normalizePhone(raw) {
  if (typeof raw !== 'string') {
    throw invalid('phone is required（international format, e.g. +8613648091632）');
  }
  const compact = raw.replace(/[\s()\-.]/g, '');
  if (!PHONE_RE.test(compact)) {
    throw invalid(
      'phone must be an international number like +8613648091632 '
        + '（7–15 digits, country code with +, 0 not allowed as the first digit）',
    );
  }
  return compact;
}

/**
 * intl-tel-input 回显校验（Kaadol 的 bug：填 +86… 后回显成 +220 +86…）。
 * 输入与页面显示只比数字；完全相等才算通过。
 */
export function checkRenderedPhone(input, rendered) {
  const wanted = String(input ?? '').replace(/\D/g, '');
  const shown = String(rendered ?? '').replace(/\D/g, '');
  if (wanted === '') return { ok: false, reason: 'empty_input' };
  if (shown === '') return { ok: false, reason: 'empty_rendered' };
  if (wanted === shown) return { ok: true, reason: 'match' };
  if (shown.length > wanted.length && shown.endsWith(wanted)) {
    return { ok: false, reason: 'prefixed', extra: shown.slice(0, shown.length - wanted.length) };
  }
  if (shown.includes(wanted)) return { ok: false, reason: 'embedded' };
  return { ok: false, reason: 'mismatch' };
}

// ---------------------------------------------------------------------------
// 图片
// ---------------------------------------------------------------------------

/** 图片项：https URL 或绝对本地路径（jpg/jpeg/png/webp）。 */
export function parseImageItem(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalid('imageUrls items must be non-empty strings');
  }
  const value = raw.trim();
  if (/^https?:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new InputError('url_not_allowed', `imageUrls item is not a valid URL: ${raw}`);
    }
    if (url.protocol !== 'https:') {
      throw new InputError('url_not_allowed', `imageUrls item must use https: ${raw}`);
    }
    if (url.username || url.password) {
      throw new InputError('url_not_allowed', 'imageUrls item must not contain credentials');
    }
    return { kind: 'url', url: url.href };
  }
  if (path.isAbsolute(value)) {
    if (!IMAGE_EXTENSIONS.has(path.extname(value).toLowerCase())) {
      throw invalid(`local image must be jpg/jpeg/png/webp: ${value}`);
    }
    return { kind: 'path', path: value };
  }
  throw invalid(`imageUrls item must be an https URL or an absolute local path: ${value}`);
}

function validateImageUrls(value) {
  if (!Array.isArray(value)) {
    throw invalid('imageUrls must be an array of 1–4 https URLs or absolute local paths');
  }
  if (value.length < IMAGE_MIN || value.length > IMAGE_MAX) {
    throw invalid(`imageUrls must contain ${IMAGE_MIN}–${IMAGE_MAX} items（站点最多 4 张）`);
  }
  return value.map(parseImageItem);
}

// ---------------------------------------------------------------------------
// 提示识别
// ---------------------------------------------------------------------------

// 限流 / 临时限制 / 维护（英/法/葡，含中文）。命中说明这次确定没发出去或结果不确定。
const RATE_LIMIT_PATTERNS = [
  /too many (?:requests|attempts|posts|listings|ads)/i,
  /you(?:'| a)ve reached (?:the|your) (?:limit|maximum)/i,
  /(?:posting|listing) (?:limit|quota) (?:reached|exceeded)/i,
  /temporarily (?:unavailable|blocked|restricted|disabled)/i,
  /(?:please )?try again (?:later|in a (?:few|couple)|shortly)/i,
  /under maintenance|down for maintenance/i,
  /undergoing maintenance|maintenance (?:in progress|work)/i,
  /service (?:temporarily )?unavailable/i,
  /trop de (?:requêtes|demandes|publications|annonces)/i,
  /vous avez atteint (?:la|votre) limite/i,
  /limite de (?:publication|annonces?) atteinte/i,
  /veuillez (?:réessayer|patienter)/i,
  /réessayez plus tard/i,
  /(?:site|service) en maintenance/i,
  /momentanément indisponible/i,
  /muitas (?:solicitações|tentativas|publicações|anúncios)/i,
  /atingiu o limite/i,
  /limite de (?:publicação|anúncios) atingido/i,
  /tente (?:novamente|mais tarde)/i,
  /em manutenção/i,
  /temporariamente indisponível/i,
  /请求(?:过于|太)频繁/,
  /稍后再试|请稍后重试/,
  /网站维护|系统维护/,
];

/**
 * 从页面可见文字里识别限流/维护提示，命中返回那一行（截断 200 字符）。
 */
export function matchRateLimitNotice(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RATE_LIMIT_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

// 游客投稿被退回登录页时的提示：说明未登录，统一按 need_human 处理。
const LOGIN_WALL_PATTERNS = [
  /already posted on our website/i,
  /please sign in/i,
  /already (?:have an account|registered)/i,
  /vous avez déjà posté/i,
  /veuillez vous connecter/i,
  /identifiez-vous/i,
  /já publicou/i,
  /já existe/i,
  /por favor entr(?:e|ar)/i,
  /faça login/i,
  /inicie sessão/i,
];

export function matchLoginWallNotice(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of LOGIN_WALL_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 提交结果
// ---------------------------------------------------------------------------

/**
 * 解析公开广告页：https://www.cargambia.com/en/vehicle_listings/3159
 * 站点 host 白名单来自 config，语言段允许 en/fr/pt（同 id 换语言也可访问）。
 */
export function parseListingUrl(config, raw) {
  if (!config || typeof raw !== 'string' || raw === '') return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!isAllowedSiteHost(config, url.hostname)) return null;
  const match = url.pathname.match(/^\/([a-z]{2})\/vehicle_listings\/(\d+)\/?$/i);
  if (!match) return null;
  return {
    id: match[2],
    lang: match[1].toLowerCase(),
    listingUrl: `${config.origin}/${match[1].toLowerCase()}/vehicle_listings/${match[2]}`,
  };
}

/**
 * 解析提交成功跳转页：/<lang>/congratulation?id=<id>
 * 这页文案写 "will be validated"，但四站实测提交即公开。
 */
export function parseCongratulationUrl(config, raw) {
  if (!config || typeof raw !== 'string' || raw === '') return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!isAllowedSiteHost(config, url.hostname)) return null;
  if (!/^\/[a-z]{2}\/congratulation\/?$/i.test(url.pathname)) return null;
  const id = url.searchParams.get('id');
  if (!/^\d+$/.test(id ?? '')) return null;
  return { id, lang: url.pathname.split('/')[1].toLowerCase() };
}

/**
 * 解析部分站点的推广选项页：/<lang>/annonces-verifiees-inspectees?listing_id=<id>
 * 提交后广告已创建，但需要在该页选择「AUCUNE OPTION」并点 PUBLIER 才正式发布。
 */
export function parseUpsellListingUrl(config, raw) {
  if (!config || typeof raw !== 'string' || raw === '') return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!isAllowedSiteHost(config, url.hostname)) return null;
  if (!/annonces-verifiees-inspectees/i.test(url.pathname)) return null;
  const id = url.searchParams.get('listing_id');
  if (!/^\d+$/.test(id ?? '')) return null;
  return { id };
}

/**
 * 点击提交后的结果分类（纯函数）：
 *   - 没点 → not_clicked（调用方按 post_failed 处理，还没提交，可重试）
 *   - 走了游客投稿 / 页面有提示 → post_unknown（可能已创建，交给人工）
 *   - /congratulation?id= → 公开页 200 则 published，否则 pending_review
 *   - 直接落在 /vehicle_listings/<id> → published
 *   - 其他 → post_unknown
 */
export function classifySubmitOutcome({
  clicked = false,
  listingId = null,
  viaCongratulation = false,
  publicReachable = false,
  guestPath = false,
  notice = null,
} = {}) {
  if (!clicked) return 'not_clicked';
  if (guestPath || notice) return 'post_unknown';
  if (listingId) {
    if (viaCongratulation) return publicReachable ? 'published' : 'pending_review';
    return 'published';
  }
  return 'post_unknown';
}

// ---------------------------------------------------------------------------
// 参数归一
// ---------------------------------------------------------------------------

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

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function validateText(value, name, min, max) {
  if (typeof value !== 'string') throw invalid(`${name} is required`);
  const trimmed = normalizeText(value);
  if (trimmed.length < min || trimmed.length > max) {
    throw invalid(`${name} must be ${min}–${max} characters`);
  }
  return trimmed;
}

/** 正文保留段落与换行，只去掉首尾空白；上限仍按字符数算。 */
function validateDescription(value) {
  if (typeof value !== 'string') throw invalid('description is required');
  const trimmed = value.replace(/\r\n/g, '\n').trim();
  if (trimmed === '') throw invalid('description must not be blank');
  if (trimmed.length > DESCRIPTION_MAX) {
    throw invalid(`description must be at most ${DESCRIPTION_MAX} characters`);
  }
  return trimmed;
}

function validateOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw invalid(`${name} must be an absolute path`);
  }
  return value;
}

function validateOptionalText(value, name, max) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const trimmed = normalizeText(value);
  if (trimmed === '') return null;
  if (trimmed.length > max) throw invalid(`${name} must be at most ${max} characters`);
  return trimmed;
}

function validateVin(value) {
  const vin = validateOptionalText(value, 'vin', VIN_MAX);
  return vin ? vin.toUpperCase() : null;
}

function validateSourceUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw invalid('sourceUrl must be a string');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid('sourceUrl must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalid(`sourceUrl must be http(s): ${value}`);
  }
  if (url.username || url.password) {
    throw invalid('sourceUrl must not contain credentials');
  }
  return url.href;
}

function validateAccountRef(value, config) {
  if (value === undefined || value === null || value === '') return config.accountRef;
  if (typeof value !== 'string' || !ACCOUNT_REF_PATTERN.test(value.trim())) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }
  return value.trim();
}

function maxYear(now = new Date()) {
  return now.getUTCFullYear() + 1;
}

/**
 * 参数归一。默认值：drive=left、condition=import、transmission=automatic、
 * dryRun=true、accountRef=africar-<site>。
 */
export function normalizeParams(raw, options = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const now = options?.now instanceof Date ? options.now : new Date();
  const config = resolveSiteConfig(input.site);

  const title = validateText(input.title, 'title', 1, TITLE_MAX);
  const description = validateDescription(input.description);

  const price = normalizeLocalPrice(input.price, config);

  const make = validateText(input.make, 'make', 1, MAKE_MAX);
  const model = validateText(input.model, 'model', 1, MODEL_MAX);

  const bodyType = validateText(input.bodyType, 'bodyType', 1, COLOR_MAX);
  const fuel = normalizeEnum(input.fuel, FUEL_ALIASES, 'fuel');

  const mileageKm = asInteger(input.mileageKm, null, 'mileageKm');
  if (mileageKm === null) throw invalid('mileageKm is required');
  if (mileageKm < 0 || mileageKm > MILEAGE_MAX) {
    throw invalid(`mileageKm must be 0–${MILEAGE_MAX}`);
  }

  const year = asInteger(input.year, null, 'year');
  if (year === null) throw invalid('year is required');
  if (year < YEAR_MIN || year > maxYear(now)) {
    throw invalid(`year must be ${YEAR_MIN}–${maxYear(now)}`);
  }

  const color = validateText(input.color, 'color', 1, COLOR_MAX);
  const city = validateText(input.city, 'city', 1, CITY_MAX);
  const cityKnown = config.cities.some(
    (known) => normalizeText(known).toLowerCase() === city.toLowerCase(),
  );

  const drive = normalizeEnum(input.drive, DRIVE_ALIASES, 'drive', DEFAULT_DRIVE);
  const condition = normalizeEnum(input.condition, CONDITION_ALIASES, 'condition', DEFAULT_CONDITION);
  const transmission = normalizeEnum(
    input.transmission,
    TRANSMISSION_ALIASES,
    'transmission',
    DEFAULT_TRANSMISSION,
  );
  const drivetrain = input.drivetrain === undefined || input.drivetrain === null
    || String(input.drivetrain).trim() === ''
    ? null
    : normalizeEnum(input.drivetrain, DRIVETRAIN_ALIASES, 'drivetrain');

  const phone = normalizePhone(input.phone);

  const contactName = validateOptionalText(input.contactName, 'contactName', 80)
    ?? DEFAULT_CONTACT_NAME;
  const contactEmail = validateOptionalText(input.contactEmail, 'contactEmail', 120);
  if (contactEmail && !EMAIL_RE.test(contactEmail)) {
    throw invalid(`contactEmail is not a valid email: ${contactEmail}`);
  }

  const imageUrls = validateImageUrls(input.imageUrls);

  const timeoutMs = clamp(
    asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs'),
    TIMEOUT_MIN_MS,
    TIMEOUT_MAX_MS,
  );

  let resumeListingId = null;
  if (input.resumeListingId !== undefined && input.resumeListingId !== null
    && String(input.resumeListingId).trim() !== '') {
    const rawResume = String(input.resumeListingId).trim();
    if (!/^\d+$/.test(rawResume)) throw invalid('resumeListingId must be digits');
    resumeListingId = rawResume;
  }

  return {
    site: config.site,
    config,
    title,
    description,
    price: price.amount,
    currency: price.currency,
    priceWarning: price.warning,
    make,
    model,
    bodyType,
    bodyAliases: optionAliases('bodyType', bodyType),
    fuel,
    mileageKm,
    year,
    color,
    colorAliases: optionAliases('color', color),
    drive,
    condition,
    transmission,
    drivetrain,
    city,
    cityKnown,
    phone,
    contactName,
    contactEmail,
    imageUrls,
    vin: validateVin(input.vin),
    sourceUrl: validateSourceUrl(input.sourceUrl),
    dryRun: asBoolean(input.dryRun, true, 'dryRun'),
    leaveOpen: asBoolean(input.leaveOpen, true, 'leaveOpen'),
    accountRef: validateAccountRef(input.accountRef, config),
    timeoutMs,
    profileDir: validateOptionalAbsoluteDir(input.profileDir, 'profileDir'),
    artifactDir: validateOptionalAbsoluteDir(input.artifactDir, 'artifactDir'),
    resumeListingId,
  };
}

/** 输出固定形状。dryRun 的 status 是 dry_run；提交后只有 published / pending_review。 */
export function buildResult({
  site,
  dryRun,
  status,
  listingUrl = null,
  listingId = null,
  title,
  price,
  currency,
  attachments = 0,
  postedAt = null,
  sourceUrl = null,
  previewPath = null,
} = {}) {
  const result = {
    site,
    dryRun: Boolean(dryRun),
    listingUrl,
    listingId,
    status,
    title,
    price,
    currency,
    attachments: Math.max(0, Math.round(Number(attachments) || 0)),
    postedAt,
  };
  if (typeof sourceUrl === 'string' && sourceUrl !== '') result.sourceUrl = sourceUrl;
  if (typeof previewPath === 'string' && previewPath !== '') result.previewPath = previewPath;
  return result;
}
