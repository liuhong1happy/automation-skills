// 本地术语表加载与硬判定（契约 §12）。
//
// - 术语只来自 skill 包内 data/vehicle_terms.json 与 data/buyer_terms.json；
// - 纯函数，不联网、不调 LLM；测试可直接传入 JSON 解析结果；
// - 无法判定时返回 kind=ignore / valid=false，由调用方只累计 ignoredCount。
//
// 本文件在 facebook.market_scan 与 facebook.audience_analyze 目录内各有一份
// （skill 自包含，禁止跨 skill import）。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findTerm, normalizeForMatch } from './country.mjs';

/* ------------------------------------------------------------------ */
/* 术语表加载                                                           */
/* ------------------------------------------------------------------ */

function flattenTerms(node, out) {
  if (typeof node === 'string') {
    const value = node.trim();
    if (value) out.push(value);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) flattenTerms(item, out);
    return out;
  }
  if (node && typeof node === 'object') {
    for (const value of Object.values(node)) flattenTerms(value, out);
  }
  return out;
}

function makeEntries(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    const text = raw.trim();
    if (!text) continue;
    const norm = normalizeForMatch(text);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push({ raw: text, norm });
  }
  return out;
}

/**
 * 明确卖家语境词（仍来自 data/vehicle_terms.json 的 trade 段，这里只做白名单筛选）。
 *   explicit  明确在售：for sale / selling / 出售 / 在售……
 *   inventory 库存/展厅：stock / showroom / 现货……疑问句里不当卖家语境。
 * 价格、可用性（available / in stock 询问）、里程/年款/车型等中性规格词刻意不在白名单里。
 */
const EXPLICIT_SALE_TERMS = Object.freeze([
  // en
  'for sale', 'on sale', 'sale', 'distress sale', 'selling', 'sell', 'sold', 'wholesale', 'wholesale price',
  // fr
  'à vendre', 'en vente', 'vends', 'vendu',
  // pt
  'à venda', 'vende-se', 'vendido',
  // ar
  'للبيع', 'معروض للبيع', 'بيع', 'مباع',
  // sw
  'inauzwa', 'kuuza', 'imeuzwa',
  // vi
  'bán', 'đang bán', 'đã bán',
  // id
  'dijual', 'jual', 'terjual',
  // th
  'ขาย', 'ขายแล้ว', 'พร้อมขาย',
  // ms
  'untuk dijual', 'dijual', 'jual', 'terjual',
  // ru
  'продается', 'продаю', 'продано',
  // uz
  'sotiladi', 'sotaman', 'sotildi',
  // kk
  'сатылады', 'сату', 'сатылды',
  // zh
  '出售', '售车', '在售', '已售', '批发', '批发价', '供货',
]);

const INVENTORY_TERMS = Object.freeze([
  // en
  'available', 'in stock', 'stock', 'showroom', 'dealership',
  // fr
  'disponible', 'en stock', 'stock', 'concession',
  // pt
  'disponível', 'em stock', 'estoque', 'loja',
  // ar
  'متوفر', 'في المخزون', 'معرض',
  // sw
  'inapatikana', 'stock', 'kituo',
  // vi
  'còn hàng', 'tồn kho', 'showroom',
  // id
  'tersedia', 'stok', 'showroom',
  // th
  'มีสินค้า', 'สต็อก', 'โชว์รูม',
  // ms
  'tersedia', 'stok', 'showroom',
  // ru
  'в наличии', 'на складе', 'автосалон',
  // uz
  'mavjud', 'omborda', 'salon',
  // kk
  'бар', 'қоймада', 'автосалон',
  // zh
  '有现车', '现货', '车源', '展厅',
]);

const EXPLICIT_SALE_NORMS = new Set(EXPLICIT_SALE_TERMS.map(normalizeForMatch));
const INVENTORY_NORMS = new Set(INVENTORY_TERMS.map(normalizeForMatch));

function assertTermDoc(doc, name) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`${name} must be a JSON object`);
  }
  if (Number(doc.schemaVersion) !== 1) {
    throw new Error(`${name} schemaVersion must be 1`);
  }
}

/**
 * 把两份术语 JSON 编译成匹配索引。纯函数，不读文件。
 * 结构：
 *   { brands, models, identityTerms, trade, condition, price,
 *     dealerRoles, importerRoles, negative,
 *     buyer: { strong: {price,availability,intent,procurement},
 *              weak: {contact,tradeMethod,generic},
 *              negative } }
 */
export function buildTermSets(vehicleDoc, buyerDoc) {
  assertTermDoc(vehicleDoc, 'vehicle_terms');
  assertTermDoc(buyerDoc, 'buyer_terms');

  const brands = (Array.isArray(vehicleDoc.brands) ? vehicleDoc.brands : [])
    .map((brand) => ({
      name: String(brand?.name ?? '').trim(),
      aliases: makeEntries(brand?.aliases),
    }))
    .filter((brand) => brand.name && brand.aliases.length > 0);

  const models = (Array.isArray(vehicleDoc.models) ? vehicleDoc.models : [])
    .map((model) => ({
      brand: String(model?.brand ?? '').trim(),
      name: String(model?.name ?? '').trim(),
      aliases: makeEntries(model?.aliases),
    }))
    .filter((model) => model.brand && model.name && model.aliases.length > 0);

  const vehicleNouns = makeEntries(flattenTerms(vehicleDoc.vehicleNouns, []));
  const body = makeEntries(flattenTerms(vehicleDoc.body, []));
  const trade = makeEntries(flattenTerms(vehicleDoc.trade, []));
  const condition = makeEntries(flattenTerms(vehicleDoc.condition, []));
  const price = makeEntries(flattenTerms(vehicleDoc.price, []));
  const dealerRoles = makeEntries(flattenTerms(vehicleDoc.dealerRoles, []));
  const importerRoles = makeEntries(flattenTerms(vehicleDoc.importerRoles, []));
  const negative = makeEntries(flattenTerms(vehicleDoc.negative, []));

  // 卖家语境只取 trade 里明确的「在售/库存」词；available/in stock 这类
  // 既可能是卖家挂牌也可能是买家询问，单列出来由 classifyPostText 结合问句判断。
  const sellerExplicit = makeEntries(
    trade.filter((entry) => EXPLICIT_SALE_NORMS.has(entry.norm)).map((entry) => entry.raw),
  );
  const sellerInventory = makeEntries(
    trade.filter((entry) => INVENTORY_NORMS.has(entry.norm)).map((entry) => entry.raw),
  );

  const brandTerms = makeEntries(brands.flatMap((brand) => brand.aliases.map((entry) => entry.raw)));
  const modelTerms = makeEntries(models.flatMap((model) => model.aliases.map((entry) => entry.raw)));

  const strong = buyerDoc.strong && typeof buyerDoc.strong === 'object' ? buyerDoc.strong : {};
  const weak = buyerDoc.weak && typeof buyerDoc.weak === 'object' ? buyerDoc.weak : {};
  const buyerStrong = {
    price: makeEntries(flattenTerms(strong.price, [])),
    availability: makeEntries(flattenTerms(strong.availability, [])),
    intent: makeEntries(flattenTerms(strong.intent, [])),
    procurement: makeEntries(flattenTerms(strong.procurement, [])),
  };
  const buyerWeak = {
    contact: makeEntries(flattenTerms(weak.contact, [])),
    tradeMethod: makeEntries(flattenTerms(weak.tradeMethod, [])),
    generic: makeEntries(flattenTerms(weak.generic, [])),
  };
  const buyerNegative = makeEntries(flattenTerms(buyerDoc.negative, []));

  return {
    languages: Array.isArray(vehicleDoc.languages) ? [...vehicleDoc.languages] : [],
    brands,
    models,
    vehicleNouns,
    body,
    trade,
    condition,
    price,
    dealerRoles,
    importerRoles,
    negative,
    // containsVehicle 只认可「车辆身份」术语：品牌/车型/车辆名词/车身。
    identityTerms: [...vehicleNouns, ...body, ...brandTerms, ...modelTerms],
    saleTerms: [...trade, ...condition],
    // 明确卖家语境（用于区分「在售」与「买家询价」）。
    sellerContext: { explicit: sellerExplicit, inventory: sellerInventory },
    buyer: {
      strong: buyerStrong,
      weak: buyerWeak,
      negative: buyerNegative,
    },
  };
}

/** 运行时从 skill 包内 data/ 目录加载术语（本地文件，不联网）。 */
export async function loadTermSets(metaUrl) {
  const skillDir = path.dirname(fileURLToPath(metaUrl));
  const dataDir = path.join(skillDir, '..', 'data');
  const [vehicleRaw, buyerRaw] = await Promise.all([
    readFile(path.join(dataDir, 'vehicle_terms.json'), 'utf8'),
    readFile(path.join(dataDir, 'buyer_terms.json'), 'utf8'),
  ]);
  return buildTermSets(JSON.parse(vehicleRaw), JSON.parse(buyerRaw));
}

/* ------------------------------------------------------------------ */
/* 匹配                                                                 */
/* ------------------------------------------------------------------ */

/** 匹配术语列表，返回命中的原始词（去重，保持词典顺序）。 */
export function matchTermList(rawText, entries) {
  const text = normalizeForMatch(rawText);
  if (text === '' || !Array.isArray(entries)) return [];
  const matched = [];
  for (const entry of entries) {
    if (findTerm(text, entry.norm) !== -1 && !matched.includes(entry.raw)) {
      matched.push(entry.raw);
    }
  }
  return matched;
}

/** containsVehicle：只命中车辆身份术语（不含价格/交易词）。 */
export function matchVehicleTerms(rawText, terms) {
  if (!terms) return [];
  return matchTermList(rawText, terms.identityTerms);
}

/** isSalePost 的交易/车况/价格信号。 */
export function matchSaleTerms(rawText, terms) {
  if (!terms) return [];
  return [
    ...matchTermList(rawText, terms.saleTerms),
    ...matchTermList(rawText, terms.price),
  ];
}

/** 各类买家术语命中。 */
export function matchBuyerTerms(rawText, terms) {
  if (!terms) {
    return {
      strong: { price: [], availability: [], intent: [], procurement: [] },
      weak: { contact: [], tradeMethod: [], generic: [] },
      all: [],
    };
  }
  const strong = {
    price: matchTermList(rawText, terms.buyer.strong.price),
    availability: matchTermList(rawText, terms.buyer.strong.availability),
    intent: matchTermList(rawText, terms.buyer.strong.intent),
    procurement: matchTermList(rawText, terms.buyer.strong.procurement),
  };
  const weak = {
    contact: matchTermList(rawText, terms.buyer.weak.contact),
    tradeMethod: matchTermList(rawText, terms.buyer.weak.tradeMethod),
    generic: matchTermList(rawText, terms.buyer.weak.generic),
  };
  return {
    strong,
    weak,
    all: [
      ...strong.price, ...strong.availability, ...strong.intent, ...strong.procurement,
      ...weak.contact, ...weak.tradeMethod, ...weak.generic,
    ],
  };
}

/**
 * 多车列表启发式：至少 2 个不同品牌/车型，且至少 2 个年款。
 * 只作为「没有明确买家强词」时的卖家语境补充，避免把
 * "looking for 2015 Camry or 2018 Accord" 这类买家帖判成 sell。
 */
function looksLikeMultiVehicleList(rawText, terms) {
  const text = normalizeForMatch(rawText);
  if (!text || !Array.isArray(terms?.brands) || !Array.isArray(terms?.models)) return false;
  const countDistinct = (entries) => entries.filter(
    (entry) => entry.aliases.some((alias) => findTerm(text, alias.norm) !== -1),
  ).length;
  const identities = Math.max(countDistinct(terms.brands), countDistinct(terms.models));
  if (identities < 2) return false;
  const years = text.match(/\b(?:19[5-9]\d|20[0-2]\d)\b/g) ?? [];
  return years.length >= 2;
}

/* ------------------------------------------------------------------ */
/* 否定 / 无文字                                                        */
/* ------------------------------------------------------------------ */

const NEGATION_PATTERNS = Object.freeze([
  /\b(?:not|never|no longer|isn'?t|aren'?t|ain't|don'?t|doesn'?t|didn'?t|can'?t|cannot)\s+(?:really\s+|actually\s+)?(?:interested|buying|buy|looking|want(?:ing)?|need|afford)\b/i,
  /\bpas (?:intéressé|interesse|acheter)\b/i,
  /\bnão (?:estou interessado|quero comprar|compro)\b/i,
  /(?:غير مهتم|لا أريد الشراء|لا أشتري)/,
  /\b(?:sipendi|sitaki kununua|siwezi kumudu)\b/i,
  /\bkhông (?:quan tâm|muốn mua|mua|đủ tiền)\b/i,
  /\btidak (?:tertarik|mau beli|beli|mampu)\b/i,
  /ไม่(?:สนใจ|ซื้อ|ต้องการซื้อ|มีเงิน)/,
  /\btidak (?:berminat|mahu beli|beli|mampu)\b/i,
  /\bне (?:интересует|хочу покупать|покупаю|по карману)\b/i,
  /\b(?:qiziqmayman|sotib olmoqchi emasman|olmayman)\b/i,
  /\b(?:қызықпаймын|сатып алғым келмейді|алмаймын)\b/i,
  /(?:不买|不想买|不感兴趣|没兴趣|不想要|不需要|买不起|不考虑|不打算买|暂不购买)/,
]);

/** 否定句：命中返回 true，调用方必须 ignore。 */
export function isNegated(rawText) {
  const text = String(rawText ?? '');
  if (!text) return false;
  if (NEGATION_PATTERNS.some((pattern) => pattern.test(text))) return true;
  return false;
}

const NON_TEXT = /^[\s\p{P}\p{S}\p{Emoji_Presentation}]*$/u;

/** 纯表情/贴图/标点（没有任何字母或数字）→ 不可判定。 */
export function hasMeaningfulText(rawText) {
  const text = String(rawText ?? '');
  if (text.trim() === '') return false;
  if (!/[\p{L}\p{N}]/u.test(text)) return false;
  try {
    return !NON_TEXT.test(text);
  } catch {
    // 极旧 Node 不支持 Emoji_Presentation 时，字母/数字检测已经足够。
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* 求购信号                                                             */
/* ------------------------------------------------------------------ */

// 尼日利亚英语 / pidgin 的找车帖大多不写 "looking for"：常见
// "I buy Sienna … send what you have"、"Urgent need RAV4"、"Who get Camry"、
// "My client needs Hilux"。这里集中识别求购/找车句式，供
// classifyPostText 与 classifyInquiryText 共用（不要在多处重复正则）。
//
// 刻意不算求购：单独的 for sale / selling / price / available / DM / inbox；
// 自述在卖（i am selling / i sell / we sell / we are selling）由
// SELF_SELLING_RE 整体排除。
const BUYER_REQUEST_PATTERNS = Object.freeze([
  // 第一人称/请求式买卖：I buy / I will buy / I'll buy / I wan buy / I dey buy
  /\b(?:i|we)\s+(?:will\s+|would\s+|shall\s+|wan\s+|dey\s+)?buy\b/,
  /\bi['’]ll\s+buy\b/,
  // I need / I want / we need / we want
  /\b(?:i|we)\s+(?:really\s+)?(?:need|want)\b/,
  // I am looking for / I'm looking for / we are looking for
  /\b(?:i|we)\s+(?:am|are|'m|'re)\s+(?:looking|searching)\s+for\b/,
  /\b(?:am|are|dey|wan)\s+(?:looking|searching)\s+for\b/,
  // I'm looking to buy / Looking to buy
  /\blooking\s+to\s+buy\b/,
  // I'm in the market for a car
  /\bin\s+the\s+market\s+for\b/,
  // 泛找车：looking for / searching for / in search of
  /\b(?:looking|searching)\s+for\b/,
  /\bin\s+search\s+of\b/,
  // 问“谁在卖 / 有没有人在卖”：买家求购，不是卖家挂牌
  /\b(?:anybody|anyone|somebody|someone)\s+(?:is\s+)?selling\b/,
  /\bwho\s+(?:is\s+|be\s+|dey\s+)?selling\b/,
  // 紧急式：urgent need / urgent want / urgent looking for
  /\burgent(?:ly)?\s+(?:need|want|looking)\b/,
  // 缺货式：am in need of / i am in need of / in need of
  /\b(?:am\s+)?in\s+need\s+of\b/,
  // 代客求购：my client needs / customer needs
  /\b(?:my|our|the|a)\s+client\s+(?:needs|wants)\b/,
  /\bcustomer\s+(?:needs|wants)\b/,
  // 问“谁有车”：语义是求购，即使句尾带 for sale
  /\b(?:anybody|anyone|somebody|someone)\s+with\b/,
  /\bwho\s+(?:has|have|get|got|dey\s+sell)\b/,
  /\babeg\b[^.\n]{0,30}\b(?:who|get|has|want|need)\b/,
  // pidgin“我在找”：i dey find / dey find
  /\bi\s+dey\s+(?:find|look)\b/,
  /\bdey\s+find\b/,
  // “把你有货发来”：send what you have / drop pictures
  /\b(?:send|drop|show)\s+(?:me\s+)?(?:what\s+you\s+have|pictures?|photos?|pics?)\b/,
  // 让卖家把价格发来：inbox me with price / send your price
  /\binbox\s+me\s+with\s+(?:the\s+)?price\b/,
  /\bsend\s+(?:me\s+)?(?:your|ur)\s+price\b/,
  // 宽泛的 wanted / needed；"URGENT FUNDS NEEDED" 是卖家噪音，排除。
  /\bwanted\b/,
  /(?<!funds\s)(?<!fund\s)(?<!money\s)\bneeded\b/,
]);

// 自述在卖：i/we + 最多 3 个词 + sell/selling/sold
// （I am selling、I want to sell、I need to sell、we plan to sell）。
// 只认卖，不误伤 "I need to buy" / "I want to buy"。
const SELF_SELLING_RE = /\b(?:i|we)(?:['’](?:m|re|ll|ve|d))?\b(?:\s+\S+){0,3}\s+(?:selling|sell|sold)\b/i;

/**
 * 是否含有求购/找车信号（大小写不敏感）。
 * 只做句式识别，不判断车辆上下文；调用方仍需 containsVehicle / 否定 / 卖家自述。
 */
export function hasBuyerRequestSignal(rawText) {
  const text = normalizeForMatch(rawText);
  if (!text) return false;
  if (SELF_SELLING_RE.test(text)) return false;
  return BUYER_REQUEST_PATTERNS.some((pattern) => pattern.test(text));
}

/* ------------------------------------------------------------------ */
/* 发帖判定                                                             */
/* ------------------------------------------------------------------ */

/**
 * 发帖硬判定（契约 §12.2）：
 *   containsVehicle = 命中品牌/车型/车辆名词/车身；
 *   sell            = containsVehicle && 有明确卖家语境
 *                     （for sale/selling/出售/在售、车况、库存、多车列表）；
 *   procure_intent  = 采购强词；
 *   buy_intent      = 没有卖家语境，但命中买家强词（询价/可用性/购买意向/采购）
 *                     或弱词（DM/详情/位置等）。
 * 单独的价格/可用性不再算在售证据：没有卖家语境时它们归入买家询价。
 * 返回 { kind: sell|buy_intent|procure_intent|ignore, ... , matchedTerms }。
 */
const PRICE_CURRENCY_RE = /(?:[$€£₦¥]|\b(?:NGN|GHC|KES|TZS|UGX|USD|AED|SAR|VND|IDR|THB|MYR|PHP|KZT|UZS|RUB|CNY|XOF|XAF|ETB|ZAR|EGP|MAD)\s*\d|naira|cedis|shillings?|dollars?|dirhams?|rand|birr)/i;
const CONTACT_RE = /\b(?:call|whatsapp|whats app|contact|dm|inbox|message)\b|联系|致电/i;
const PHONE_RE = /\+?\d[\d\s().-]{6,}\d/;

/** 帖子里出现币种/金额才算“报价”，只出现 price 单词不算。 */
function hasPriceAmount(text) {
  if (!/\d/.test(text)) return false;
  return PRICE_CURRENCY_RE.test(text)
    || /\d+(?:[.,]\d+)?\s*(?:m|million|k)\b/i.test(text)
    // "Price: 65,000"、"ask price 8500"：有 price/asking 标签且紧跟金额。
    || /\b(?:price|asking)\b\s*[:=]?\s*[^\d\n]{0,4}\d/i.test(text);
}

/**
 * 评论区常见的「只回一个价」：1.2m / 1,300,000 / ₦4.5m / 800k。
 * 这不是询价句，但在车源帖下是明确还价，应算买家意向。
 * 返回金额原文或 null；带 "available/location/dm" 等额外词的卖家回复不算。
 */
export function matchPriceOffer(rawText) {
  const text = String(rawText ?? '')
    .replace(/(\d),(?=\d)/g, '$1')
    .replace(/[₦$]/g, ' ')
    .replace(/\b(?:ngn|usd|naira)\b/gi, ' ')
    .replace(/\b(?:last|final|offer|take|price)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  const match = /^(\d+(?:\.\d+)?)\s*(m|million|k|thousand)?\.?$/i.exec(text);
  return match ? `${match[1]}${match[2] ? match[2].toLowerCase() : ''}` : null;
}

/** 卖家常用 "Call/WhatsApp + 数字号码" 的成交方式。 */
function hasContactCTA(text) {
  return CONTACT_RE.test(text) && PHONE_RE.test(text);
}

export function classifyPostText(rawText, terms) {
  const text = String(rawText ?? '');
  const empty = {
    kind: 'ignore',
    containsVehicle: false,
    isSale: false,
    isBuy: false,
    isProcure: false,
    matchedTerms: [],
    reason: 'empty',
  };
  if (!terms) return { ...empty, reason: 'no_terms' };
  if (!hasMeaningfulText(text)) return { ...empty, reason: 'no_text' };

  const vehicle = matchVehicleTerms(text, terms);
  if (vehicle.length === 0) return { ...empty, reason: 'no_vehicle' };

  if (isNegated(text)) {
    return { ...empty, containsVehicle: true, matchedTerms: vehicle, reason: 'negated' };
  }

  const negative = matchTermList(text, terms.negative);
  const explicitSaleEarly = matchTermList(text, terms.sellerContext?.explicit ?? []);
  if (negative.length > 0) {
    // Sale listings often mention insurance/repair/driver; only treat negative
    // terms as disqualifying when there is no strong seller signal.
    const hasSaleOverride = explicitSaleEarly.length > 0 || hasPriceAmount(text) || hasContactCTA(text);
    if (!hasSaleOverride) {
      return {
        ...empty,
        containsVehicle: true,
        matchedTerms: [...vehicle, ...negative],
        reason: 'negative_context',
      };
    }
  }

  const buyer = matchBuyerTerms(text, terms);
  const tradeHits = matchTermList(text, terms.trade);
  const conditionHits = matchTermList(text, terms.condition);
  const priceHits = matchTermList(text, terms.price);
  const explicitSaleHits = explicitSaleEarly;
  const inventoryHits = matchTermList(text, terms.sellerContext?.inventory ?? []);

  // need/needs/buy/buying 单独出现时不是求购证据：车源帖也写
  // “URGENT FUNDS NEEDED”“Gear needs attention”“buy and drive”。
  const noisyIntent = new Set(['need', 'needs', 'needed', 'buy', 'buying', 'purchase', 'purchasing']);
  const buyerIntentHits = buyer.strong.intent.filter((term) => !noisyIntent.has(String(term).toLowerCase()));
  // 只有明确的求购/找车句式才算买家意图；统一用 hasBuyerRequestSignal，
  // 避免旧正则把卖家“Money needed today”当成求购。
  const buyRequest = hasBuyerRequestSignal(text);
  const procurementHits = buyer.strong.procurement
    .filter((term) => !noisyIntent.has(String(term).toLowerCase()));
  const isProcure = procurementHits.length > 0;
  // 帖子作者的买家证据只认「明确求购意图」（wants/looking for/需要）。
  // price/available 是车商挂牌的常用词：把它当买家证据会把
  // “BYD … Price is negotiable WhatsApp …” 这类在售帖误判成买家。
  const buyerStrong = [...buyerIntentHits, ...buyer.strong.procurement];

  // 明确的在售词（for sale/selling/出售）永远算卖家语境。车况词（used/
  // tokunbo/clean）、现车词与价格/电话是弱卖家证据：买家也会说 "wants a
  // used Highlander"，所以强购买意图会压过这些弱证据。问句（"how much?"、
  // "still available?"）是买家询价，不算卖家语境。
  const questionLike = /[?？]/.test(text);
  const multiVehicle = buyerStrong.length === 0 && looksLikeMultiVehicleList(text, terms);
  const strongBuyerIntent = buyerIntentHits.length > 0 || buyRequest;
  // “找车帖”句式（I buy … / Who get … / my client needs …）是唯一事实源，
  // 优先于句子里的 for sale 或结尾问号：这些是买家在问卖家，不是挂牌。
  const buyerRequest = buyRequest;
  const numericPrice = hasPriceAmount(text);
  const phoneCTA = hasContactCTA(text);
  // 求购帖（"I need sienna bus to buy ... for sale"、"Anyone Selling His Car"）
  // 里常夹带 for sale/selling；这是买家在问卖家，不是卖家挂牌。
  const firstPersonBuy = !questionLike && buyRequest && !SELF_SELLING_RE.test(text);
  // 带金额且自称 owner/distress/tokunbo 的帖子是车源挂牌，哪怕句子里有
  // “need money”；否则 "Distresse GL450 5.5m Owner need money" 会被当成求购。
  const sellerDistress = !questionLike
    && ((numericPrice
      && (/\b(?:owner|distress|distressed|tokunbo|duty paid|cleared|direct toks?|urv|accidented)\b/i.test(text)
        // “Money is needed … 8m”: 买家不会报卖价再喊缺钱，这是卖家急售。
        || /\b(?:money|funds?|cash)\s+(?:is\s+|are\s+)?(?:needed|required)\b/i.test(text)
        || /\bneed(?:s|ed)?\s+(?:money|funds?|cash)\b/i.test(text)))
      // “buy and travel/drive from owner, all car documents” 是卖家的成交话术。
      || (/\bowner\b/i.test(text) && /\bbuy and (?:travel|drive)\b/i.test(text)));
  const sellerContext = explicitSaleHits.length > 0
    || (!strongBuyerIntent && conditionHits.length > 0)
    || (!questionLike && !strongBuyerIntent && inventoryHits.length > 0)
    || (!questionLike && !strongBuyerIntent && (priceHits.length > 0 || numericPrice || phoneCTA))
    || multiVehicle;

  let kind = 'ignore';
  const reason = 'no_signal';
  if (sellerDistress) {
    kind = 'sell';
  } else if (buyerRequest) {
    // 求购/找车句式压过 for sale 与问号（"Who has RAV4 for sale?"、
    // "Abeg who get RAV4" 都是买家在找车）；自述在卖已被 hasBuyerRequestSignal 排除。
    kind = 'procure_intent';
  } else if (explicitSaleHits.length > 0 && !firstPersonBuy) {
    // 明确的在售词优先于“采购/批发”这类词典词：车商挂牌常写
    // “Wholesale price: 60,000 RMB”“批发价”，不能反向判成采购商。
    kind = 'sell';
  } else if (isProcure || firstPersonBuy) {
    kind = 'procure_intent';
  } else if (strongBuyerIntent) {
    // 发帖求购（wants/looking for/needed）是采购需求，归 procurement；
    // 车商帖评论里的 How much/last price 才是意向买家 buy_intent。
    kind = 'procure_intent';
  } else if (sellerContext) {
    // 车况/现车/价格/电话 → 车商在售。
    kind = 'sell';
  } else if (questionLike
    && (buyer.strong.price.length > 0 || buyer.strong.availability.length > 0 || inventoryHits.length > 0)) {
    // 问句形式的询价：how much / price? / still available? / in stock?
    kind = 'buy_intent';
  }
  // 只有弱买家词（DM/详情/位置等）而没有明确求购意图的帖子不判买家：
  // "DM for details" 更可能是车商广告；判定不了就 ignore。

  return {
    kind,
    containsVehicle: true,
    isSale: kind === 'sell',
    isBuy: kind === 'buy_intent',
    isProcure: kind === 'procure_intent',
    matchedTerms: [
      ...vehicle,
      ...explicitSaleHits,
      ...inventoryHits,
      ...tradeHits,
      ...conditionHits,
      ...priceHits,
      ...buyer.all,
    ],
    vehicleTerms: vehicle,
    saleTerms: [...explicitSaleHits, ...inventoryHits, ...tradeHits, ...conditionHits, ...priceHits],
    buyerTerms: buyer.all,
    reason: kind === 'ignore' ? reason : 'ok',
  };
}

/* ------------------------------------------------------------------ */
/* 回复判定                                                             */
/* ------------------------------------------------------------------ */

/**
 * 回复硬判定（契约 §12.2）：
 *   - 命中 buyer_terms 强词（价格/可售/购买意图/采购）→ 有效；
 *   - 弱词（DM/详情/位置/车况/WhatsApp）必须与车辆词或价格词同现；
 *   - 否定句、纯表情、无车辆上下文 → ignore。
 * context 可带原帖信息：{ postText, postVehicles }，用于给只有
 * "dm me / inbox me / chat me up / location" 的评论补足车辆上下文。
 * 返回 { valid, intent: buy|price_ask|availability|contact|other, matchedTerms }。
 */
export function classifyInquiryText(rawText, terms, context = {}) {
  const text = String(rawText ?? '');
  const empty = {
    valid: false,
    intent: 'other',
    matchedTerms: [],
    reason: 'empty',
  };
  if (!terms) return { ...empty, reason: 'no_terms' };
  if (!hasMeaningfulText(text)) return { ...empty, reason: 'no_text' };
  if (isNegated(text)) {
    return {
      ...empty,
      matchedTerms: matchTermList(text, terms.buyer.negative),
      reason: 'negated',
    };
  }

  const buyer = matchBuyerTerms(text, terms);
  const vehicleHits = matchVehicleTerms(text, terms);
  // 评论自身没有车型时，用原帖的车辆上下文判定“弱词是否在谈车”。
  const contextVehicleHits = (() => {
    if (Array.isArray(context?.postVehicles) && context.postVehicles.length > 0) {
      return context.postVehicles;
    }
    if (typeof context?.postText === 'string' && context.postText.trim()) {
      return matchVehicleTerms(context.postText, terms);
    }
    return [];
  })();

  // 车源帖下只回一个金额（1.2m / 1,300,000 / ₦4.5m）是明确还价，
  // 必须借原帖车辆上下文才成立，避免把别处聊价格当买家。
  const priceOffer = matchPriceOffer(text);
  if (priceOffer && contextVehicleHits.length > 0) {
    return { valid: true, intent: 'price_ask', matchedTerms: [priceOffer], reason: 'price_offer' };
  }
  // “1.2m available in Abuja / 4.5M dm to carry”：金额 + 地点/联系方式
  // 是卖家在报价，不是买家；买家说金额通常带 budget/my last。
  const sellerOffer = contextVehicleHits.length > 0
    && hasPriceAmount(text)
    && !/\bbudget\b/i.test(text)
    && /(?:\bavailable\b|\blocation\b|\bdm to carry\b|whatsapp|call\b|\+\d|\b0[789]\d{9}\b)/i.test(text);
  if (sellerOffer) {
    return { ...empty, reason: 'seller_listing' };
  }

  // 车商在求购帖下的“我有货/我私信你了/for sale”是卖家回复，不是意向买家。
  const sellerReply = /(?:\bi\s+(?:have|sent|am selling|sell)\b|\bi've sent\b|check your dm i sent|\bfor\s+sale\b|\bforsale\b|\bprice is\b|\bmy price\b|\bavailable for\b|\bi can offer\b)/i;
  if (sellerReply.test(text) && vehicleHits.length > 0) {
    return { ...empty, matchedTerms: vehicleHits, reason: 'seller_reply' };
  }
  // 评论本身就是一条带价格的车源（distress sale / tokunbo / duty paid / owner need money），
  // 不是询价买家；买家问价通常没有金额，或使用 budget。
  const sellerListing = vehicleHits.length > 0
    && hasPriceAmount(text)
    && /(?:owner|distress|selling|for sale|tokunbo|duty paid|registered|cleared|direct toks?|available for)/i.test(text)
    && !/[?？]/.test(text);
  if (sellerListing) {
    return { ...empty, matchedTerms: vehicleHits, reason: 'seller_listing' };
  }
  // 整段评论用帖子规则再判一次：带价格/车况/电话/“going for/urgent funds”
  // 的评论本身就是车源，不是询价。买家问价通常只有 How much/last price。
  const postVerdict = classifyPostText(text, terms);
  if (postVerdict.kind === 'sell' && !/\bbudget\b/i.test(text)) {
    return { ...empty, matchedTerms: vehicleHits, reason: 'seller_listing' };
  }

  let intent = 'other';
  let matchedTerms = [];
  if (buyer.strong.intent.length > 0 || buyer.strong.procurement.length > 0) {
    intent = 'buy';
    matchedTerms = [...buyer.strong.intent, ...buyer.strong.procurement];
  } else if (buyer.strong.price.length > 0) {
    intent = 'price_ask';
    matchedTerms = buyer.strong.price;
  } else if (buyer.strong.availability.length > 0) {
    intent = 'availability';
    matchedTerms = buyer.strong.availability;
  } else {
    const weak = [...buyer.weak.contact, ...buyer.weak.tradeMethod, ...buyer.weak.generic];
    // 只有弱词（dm me / inbox me / chat me up / location / send pictures）
    // 时，评论自身没有车型也可以借原帖上下文判定为联系意向。
    if (weak.length > 0 && (vehicleHits.length > 0 || contextVehicleHits.length > 0)) {
      intent = 'contact';
      matchedTerms = weak;
    }
  }

  return {
    valid: intent !== 'other',
    intent,
    matchedTerms,
    reason: intent !== 'other' ? 'ok' : (vehicleHits.length > 0 ? 'no_buyer_term' : 'weak_no_context'),
  };
}

/* ------------------------------------------------------------------ */
/* 人员画像（audience_analyze 复用）                                    */
/* ------------------------------------------------------------------ */

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round4(value) {
  return Math.round(clamp01(value) * 10000) / 10000;
}

/**
 * 用术语表做人员画像。只接受已按时间窗过滤的帖子。
 * 返回 { leadType, confidence, categoryScores, postAnalyses }；
 * leadType 为空字符串表示没有可判定信号。
 */
export function classifyPersonTerms({ headline = '', posts = [], terms } = {}) {
  const postList = (Array.isArray(posts) ? posts : [])
    .filter((post) => post && typeof post === 'object' && typeof post.text === 'string' && post.text.trim());

  const empty = {
    leadType: '',
    confidence: 0,
    categoryScores: { dealer: 0, importer: 0, buyer_intent: 0 },
    postAnalyses: [],
  };
  if (!terms) return empty;

  const bio = String(headline ?? '');
  const bioNegatives = matchTermList(bio, terms.negative);
  const penalty = Math.min(0.2, bioNegatives.length * 0.1);

  const dealerBio = matchTermList(bio, terms.dealerRoles);
  const importerBio = matchTermList(bio, terms.importerRoles);
  const bioAnalysis = classifyPostText(bio, terms);

  const postAnalyses = postList.map((post) => ({
    post,
    analysis: classifyPostText(post.text, terms),
    importerHits: matchTermList(post.text, terms.importerRoles),
  }));

  const salePosts = postAnalyses.filter((entry) => entry.analysis.kind === 'sell');
  const buyPosts = postAnalyses.filter((entry) => entry.analysis.kind === 'buy_intent');
  const procurePosts = postAnalyses.filter((entry) => entry.analysis.kind === 'procure_intent');
  const importerPosts = postAnalyses.filter((entry) => entry.importerHits.length > 0);

  const dealerScore = clamp01(
    (dealerBio.length ? 0.55 + Math.min(0.15, (dealerBio.length - 1) * 0.05) : 0)
    + Math.min(0.36, salePosts.length * 0.12)
    - penalty,
  );
  const importerScore = clamp01(
    (importerBio.length ? 0.55 + Math.min(0.15, (importerBio.length - 1) * 0.05) : 0)
    + Math.min(0.36, importerPosts.length * 0.12)
    - penalty,
  );
  const intentBio = bioAnalysis.kind === 'buy_intent' || bioAnalysis.kind === 'procure_intent';
  const intentScore = clamp01(
    (intentBio ? 0.5 : 0)
    + (buyPosts.length || procurePosts.length
      ? 0.6 + Math.min(0.3, (Math.max(buyPosts.length, procurePosts.length) - 1) * 0.08)
      : 0)
    - penalty,
  );

  const categoryScores = {
    dealer: round4(dealerScore),
    importer: round4(importerScore),
    buyer_intent: round4(intentScore),
  };

  let leadType = '';
  let confidence = 0;
  for (const type of ['dealer', 'importer', 'buyer_intent']) {
    const score = { dealer: dealerScore, importer: importerScore, buyer_intent: intentScore }[type];
    if (score > confidence + 1e-9) {
      confidence = score;
      leadType = type;
    }
  }
  if ((dealerScore >= 0.55 || importerScore >= 0.55) && leadType === 'buyer_intent') {
    leadType = importerScore > dealerScore ? 'importer' : 'dealer';
    confidence = Math.max(dealerScore, importerScore);
  }
  if (confidence < 0.35) {
    return { ...empty, categoryScores, postAnalyses };
  }

  return {
    leadType,
    confidence: round4(confidence),
    categoryScores,
    postAnalyses,
    dealerBio,
    importerBio,
    salePosts,
    buyPosts,
    procurePosts,
    importerPosts,
  };
}
