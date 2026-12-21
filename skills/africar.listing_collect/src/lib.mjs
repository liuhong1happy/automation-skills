// africar.listing_collect 的纯函数：
//   - SITES 五国站配置（域名/语言/本币/国家/默认 profile/默认列表页）
//   - parseAfricarUrl / normalizeParams（sites、urls、maxItemsPerSite、includeDetails 等）
//   - toAfricarItem / buildAfricarResult：统一市场信号 items[]（site="africar-<site>"）
//   - 页面内卡片/详情抽取函数（序列化进 Chrome）
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'africar.listing_collect';
export const SIGNAL_SITE_ROOT = 'africar';
export const DEFAULT_ACCOUNT_REF_PREFIX = 'africar-';
export const MAX_URLS = 30;

export const MAX_ITEMS_PER_SITE_MIN = 1;
export const MAX_ITEMS_PER_SITE_MAX = 50;
export const MAX_ITEMS_PER_SITE_DEFAULT = 20;

export const MAX_DETAILS_MIN = 0;
export const MAX_DETAILS_MAX = 50;
export const MAX_DETAILS_DEFAULT = 10;

export const TIMEOUT_MIN_MS = 5000;
export const TIMEOUT_MAX_MS = 600000;
export const TIMEOUT_DEFAULT_MS = 240000;

export const MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, b: 1e9 });

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

const SITE_DEFS = [
  {
    key: 'cargambia',
    domain: 'cargambia.com',
    lang: 'en',
    currency: 'GMD',
    countryCode: 'GM',
    country: 'The Gambia',
    cities: ['Banjul', 'Bakau', 'Serekunda', 'Brikama', 'Farafenni', 'Basse Santa Su', 'Soma', 'Janjanbureh', 'Kerewan', 'Mansakonko'],
  },
  {
    key: 'carliberia',
    domain: 'carliberia.com',
    lang: 'en',
    currency: 'LRD',
    countryCode: 'LR',
    country: 'Liberia',
    cities: ['Monrovia', 'Gbarnga', 'Kakata', 'Buchanan', 'Ganta', 'Harper', 'Zwedru', 'Voinjama', 'Greenville'],
  },
  {
    key: 'angolacar',
    domain: 'angolacar.com',
    lang: 'pt',
    currency: 'AOA',
    countryCode: 'AO',
    country: 'Angola',
    cities: ['Luanda', 'Benguela', 'Huambo', 'Lobito', 'Lubango', 'Cabinda', 'Malanje', 'Namibe', 'Soyo', 'Uíge'],
  },
  {
    key: 'carisowo',
    domain: 'carisowo.com',
    lang: 'fr',
    currency: 'XOF',
    countryCode: 'BJ',
    country: 'Benin',
    cities: ['Cotonou', 'Porto-Novo', 'Parakou', 'Djougou', 'Bohicon', 'Abomey', 'Natitingou', 'Lokossa', 'Ouidah'],
  },
  {
    key: 'carmunu',
    domain: 'carmunu.com',
    lang: 'en',
    currency: 'XAF',
    countryCode: 'CG',
    country: 'Republic of the Congo',
    cities: ['Brazzaville', 'Pointe-Noire', 'Dolisie', 'Nkayi', 'Owando', 'Ouesso', 'Impfondo', 'Gamboma'],
  },
  {
    key: 'carsugu',
    domain: 'carsugu.com',
    lang: 'fr',
    currency: 'XOF',
    countryCode: 'BF',
    country: 'Burkina Faso',
    cities: ['Ouagadougou', 'Bobo-Dioulasso', 'Koudougou', 'Banfora', 'Ouahigouya', 'Kaya', 'Tenkodogo', 'Fada N’Gourma', 'Dédougou', 'Dori'],
  },
  {
    key: 'carsuq',
    domain: 'carsuq.com',
    lang: 'fr',
    currency: 'XAF',
    countryCode: 'TD',
    country: 'Chad',
    cities: ['N’Djamena', 'Moundou', 'Sarh', 'Abéché', 'Kélo', 'Koumra', 'Pala', 'Am Timan', 'Bongor', 'Mongo'],
  },
  {
    key: 'cargebeya',
    domain: 'cargebeya.com',
    lang: 'en',
    currency: 'ETB',
    countryCode: 'ET',
    country: 'Ethiopia',
    cities: ['Addis Ababa', 'Dire Dawa', 'Adama', 'Bahir Dar', 'Hawassa', 'Mekelle', 'Gondar', 'Jimma', 'Dessie', 'Bishoftu'],
  },
  {
    key: 'gaadhi',
    domain: 'gaadhi.com',
    lang: 'en',
    currency: 'USD',
    countryCode: 'SO',
    country: 'Somalia',
    cities: ['Mogadishu', 'Hargeisa', 'Bosaso', 'Kismayo', 'Baidoa', 'Garowe', 'Beledweyne', 'Galkayo', 'Berbera', 'Merca'],
  },
  {
    key: 'carasigbe',
    domain: 'carasigbe.com',
    lang: 'fr',
    currency: 'XOF',
    countryCode: 'TG',
    country: 'Togo',
    cities: ['Lomé', 'Sokodé', 'Kara', 'Kpalimé', 'Atakpamé', 'Dapaong', 'Tsévié', 'Aného', 'Mango', 'Niamtougou'],
  },
  {
    key: 'carguinee',
    domain: 'carguinee.com',
    lang: 'fr',
    currency: 'GNF',
    countryCode: 'GN',
    country: 'Guinea',
    cities: ['Conakry', 'Nzérékoré', 'Kankan', 'Kindia', 'Labé', 'Boké', 'Guéckédou', 'Macenta', 'Kissidougou', 'Siguiri'],
  },
  {
    key: 'carkugura',
    domain: 'carkugura.com',
    lang: 'fr',
    currency: 'BIF',
    countryCode: 'BI',
    country: 'Burundi',
    cities: ['Bujumbura', 'Gitega', 'Ngozi', 'Rumonge', 'Muyinga', 'Ruyigi', 'Kayanza', 'Bururi', 'Makamba', 'Cibitoke'],
  },
  {
    key: 'fiarakodia',
    domain: 'fiarakodia.com',
    lang: 'fr',
    currency: 'MGA',
    countryCode: 'MG',
    country: 'Madagascar',
    cities: ['Antananarivo', 'Toamasina', 'Antsirabe', 'Fianarantsoa', 'Mahajanga', 'Toliara', 'Antsiranana', 'Morondava', 'Ambovombe', 'Sambava'],
  },
  {
    key: 'mobili',
    domain: 'mobili.ml',
    lang: 'fr',
    currency: 'XOF',
    countryCode: 'ML',
    country: 'Mali',
    cities: ['Bamako', 'Sikasso', 'Mopti', 'Ségou', 'Kayes', 'Koutiala', 'Gao', 'Tombouctou', 'Kidal', 'San'],
  },
  {
    key: 'carisoko',
    domain: 'carisoko.com',
    lang: 'en',
    currency: 'RWF',
    countryCode: 'RW',
    country: 'Rwanda',
    cities: ['Kigali', 'Huye', 'Musanze', 'Rubavu', 'Muhanga', 'Rusizi', 'Nyagatare', 'Karongi', 'Rwamagana', 'Gicumbi'],
  },
  {
    key: 'voituresci',
    domain: 'voitures.ci',
    lang: 'fr',
    currency: 'XOF',
    countryCode: 'CI',
    country: 'Côte d’Ivoire',
    cities: ['Abidjan', 'Bouaké', 'Yamoussoukro', 'Daloa', 'San-Pédro', 'Korhogo', 'Man', 'Gagnoa', 'Divo', 'Abengourou'],
  },
];

function freezeSite(def) {
  const origin = `https://www.${def.domain}`;
  return Object.freeze({
    ...def,
    siteId: `${SIGNAL_SITE_ROOT}-${def.key}`,
    origin,
    hostnames: Object.freeze([`www.${def.domain}`, def.domain]),
    accountRef: `${DEFAULT_ACCOUNT_REF_PREFIX}${def.key}`,
    defaultUrl: `${origin}/${def.lang}`,
    fallbackListingUrl: `${origin}/${def.lang}/vehicle_listings`,
    cities: Object.freeze([...def.cities]),
  });
}

export const SITES = Object.freeze(Object.fromEntries(SITE_DEFS.map((def) => [def.key, freezeSite(def)])));
export const SITE_IDS = Object.freeze(Object.keys(SITES));
export const ALL_SITE_IDS = SITE_IDS;
export const ALLOWED_HOSTS = Object.freeze(SITE_DEFS.flatMap((def) => [`www.${def.domain}`, def.domain]));

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export function getSiteConfig(key) {
  if (typeof key !== 'string') return null;
  return SITES[key.trim().toLowerCase()] ?? null;
}

export function siteKeyForHost(hostname) {
  if (typeof hostname !== 'string') return null;
  const host = hostname.toLowerCase();
  for (const id of SITE_IDS) {
    if (SITES[id].hostnames.includes(host)) return id;
  }
  return null;
}

export function isAllowedAfricarHost(hostname) {
  return siteKeyForHost(hostname) !== null;
}

/**
 * 校验 AfriCar 网址：只允许五个国家站域名（www 与裸域），http(s)，无凭据/端口。
 * 返回 { siteKey, config, url }。
 */
export function parseAfricarUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ParamError('url_not_allowed', 'url must be a non-empty string');
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ParamError('url_not_allowed', `not a valid absolute URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ParamError('url_not_allowed', `unsupported protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new ParamError('url_not_allowed', 'url must not contain credentials');
  }
  if (url.port !== '') {
    throw new ParamError('url_not_allowed', `non-default port not allowed: ${url.port}`);
  }
  const siteKey = siteKeyForHost(url.hostname);
  if (!siteKey) {
    throw new ParamError(
      'url_not_allowed',
      `host not allowed: ${url.hostname}（允许：${SITE_IDS.join(', ')} 的官方域名）`,
    );
  }
  return { siteKey, config: SITES[siteKey], url: url.href };
}

function normalizeSites(input) {
  if (input === undefined || input === null) return [...SITE_IDS];
  let list;
  if (typeof input === 'string') list = input.split(',').map((item) => item.trim()).filter(Boolean);
  else if (Array.isArray(input)) list = input;
  else throw new ParamError('invalid_params', 'sites must be an array of site ids');
  if (list.length === 0) return [...SITE_IDS];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new ParamError('invalid_params', 'sites entries must be non-empty strings');
    }
    const key = raw.trim().toLowerCase();
    if (!SITES[key]) {
      throw new ParamError('invalid_params', `unknown site: ${raw}（可选：${SITE_IDS.join(', ')}）`);
    }
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * 参数归一：
 *   sites              数组，默认五站全选
 *   urls               可选：覆盖默认列表页；按主机归属到对应站点；未传 sites 时只采集 urls 涉及的站点
 *   maxItemsPerSite    默认 20，1..50
 *   includeDetails     默认 false；true 时打开前 maxDetailsPerSite 条详情页补全描述/车况/卖家
 *   maxDetailsPerSite  默认 10，0..50
 *   headless           默认 true
 *   timeoutMs          默认 240000，5000..600000
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (input.sites !== undefined && input.sites !== null && !Array.isArray(input.sites) && typeof input.sites !== 'string') {
    throw new ParamError('invalid_params', 'sites must be an array');
  }
  const explicitSites = input.sites !== undefined && input.sites !== null;
  const selectedSites = normalizeSites(input.sites);

  if (input.headless !== undefined && typeof input.headless !== 'boolean') {
    throw new ParamError('invalid_params', 'headless must be a boolean');
  }
  if (input.includeDetails !== undefined && typeof input.includeDetails !== 'boolean') {
    throw new ParamError('invalid_params', 'includeDetails must be a boolean');
  }

  const urlMap = new Map();
  let urlSiteKeys = [];
  if (input.urls !== undefined && input.urls !== null) {
    if (!Array.isArray(input.urls)) {
      throw new ParamError('invalid_params', 'urls must be an array of URLs');
    }
    if (input.urls.length > MAX_URLS) {
      throw new ParamError('invalid_params', `urls supports at most ${MAX_URLS} URLs`);
    }
    for (const rawUrl of input.urls) {
      const parsed = parseAfricarUrl(rawUrl);
      if (explicitSites && !selectedSites.includes(parsed.siteKey)) {
        throw new ParamError(
          'invalid_params',
          `url belongs to ${parsed.siteKey}, which is not in sites (${selectedSites.join(', ')})`,
        );
      }
      const list = urlMap.get(parsed.siteKey) ?? [];
      if (!list.includes(parsed.url)) list.push(parsed.url);
      urlMap.set(parsed.siteKey, list);
      if (!urlSiteKeys.includes(parsed.siteKey)) urlSiteKeys.push(parsed.siteKey);
    }
  }

  const targetSiteKeys = (!explicitSites && urlSiteKeys.length > 0) ? urlSiteKeys : selectedSites;
  const targets = targetSiteKeys.map((key) => ({
    key,
    siteId: SITES[key].siteId,
    accountRef: SITES[key].accountRef,
    urls: urlMap.get(key)?.length ? urlMap.get(key) : [SITES[key].defaultUrl],
  }));

  return {
    sites: targetSiteKeys,
    targets,
    maxItemsPerSite: clamp(parseIntOr(input.maxItemsPerSite, MAX_ITEMS_PER_SITE_DEFAULT), MAX_ITEMS_PER_SITE_MIN, MAX_ITEMS_PER_SITE_MAX),
    includeDetails: input.includeDetails === undefined ? false : input.includeDetails,
    maxDetailsPerSite: clamp(parseIntOr(input.maxDetailsPerSite, MAX_DETAILS_DEFAULT), MAX_DETAILS_MIN, MAX_DETAILS_MAX),
    headless: input.headless === undefined ? true : input.headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT_MS), TIMEOUT_MIN_MS, TIMEOUT_MAX_MS),
  };
}

// ---------------------------------------------------------------------------
// 统一市场信号（items[] / replies[]）字段启发式
// ---------------------------------------------------------------------------

const BRAND_TABLE = [
  ['Toyota', ['toyota']],
  ['Lexus', ['lexus']],
  ['Honda', ['honda']],
  ['Mercedes-Benz', ['mercedes-benz', 'mercedes benz', 'mercedes', 'benz', 'merc']],
  ['BMW', ['bmw']],
  ['Audi', ['audi']],
  ['Volkswagen', ['volkswagen', 'vw']],
  ['Ford', ['ford']],
  ['Nissan', ['nissan']],
  ['Hyundai', ['hyundai']],
  ['Kia', ['kia']],
  ['Peugeot', ['peugeot']],
  ['Mitsubishi', ['mitsubishi']],
  ['Chevrolet', ['chevrolet', 'chevy']],
  ['Land Rover', ['land rover', 'landrover', 'range rover', 'rangerover']],
  ['Jeep', ['jeep']],
  ['Mazda', ['mazda']],
  ['Subaru', ['subaru']],
  ['Isuzu', ['isuzu']],
  ['Suzuki', ['suzuki']],
  ['Renault', ['renault']],
  ['Dacia', ['dacia']],
  ['Citroen', ['citroen', 'citroën']],
  ['Opel', ['opel', 'vauxhall']],
  ['Volvo', ['volvo']],
  ['Porsche', ['porsche']],
  ['Tesla', ['tesla']],
  ['Cadillac', ['cadillac']],
  ['GMC', ['gmc']],
  ['Dodge', ['dodge']],
  ['Chrysler', ['chrysler']],
  ['Infiniti', ['infiniti']],
  ['Acura', ['acura']],
  ['Chery', ['chery']],
  ['Geely', ['geely']],
  ['BYD', ['byd']],
  ['MG', ['mg']],
  ['Haval', ['haval']],
  ['Great Wall', ['great wall', 'gwm']],
  ['Changan', ['changan']],
  ['DFSK', ['dfsk']],
  ['Jetour', ['jetour']],
  ['Omoda', ['omoda']],
  ['Jaecoo', ['jaecoo']],
  ['GAC', ['gac']],
  ['Dongfeng', ['dongfeng']],
  ['JAC', ['jac']],
  ['Foton', ['foton']],
  ['Sinotruk', ['sinotruk', 'howo']],
  ['Shacman', ['shacman']],
  ['FAW', ['faw']],
  ['Maxus', ['maxus']],
  ['Lifan', ['lifan']],
  ['Hongqi', ['hongqi']],
  ['Tank', ['tank']],
  ['Zeekr', ['zeekr']],
  ['XPeng', ['xpeng']],
  ['NIO', ['nio']],
  ['Hino', ['hino']],
  ['Scania', ['scania']],
];

const MODEL_STOP_WORDS = new Set([
  'for', 'sale', 'selling', 'sell', 'sellng', 'buy', 'buying', 'wanted', 'want', 'need', 'needed',
  'urgent', 'urgently', 'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap',
  'clean', 'neat', 'registered', 'tokunbo', 'foreign', 'nigerian', 'accident', 'free', 'direct',
  'owner', 'firstbody', 'first', 'body', 'with', 'and', 'in', 'at', 'on', 'to', 'from', 'of',
  'the', 'a', 'an', 'only', 'full', 'low', 'mileage', 'automatic', 'manual', 'petrol', 'diesel',
  'leather', 'tin', 'papers', 'custom', 'duty', 'cleared', 'car', 'cars', 'vehicle', 'vehicles',
  'suv', 'sedan', 'available', 'now', 'new', 'used', 'black', 'white', 'silver', 'grey', 'gray',
  'red', 'blue', 'green', 'yellow', 'brown', 'gold', 'orange', 'beige', 'blue', 'ash', 'wine',
  'like', 'brand', 'very', 'hot', 'fresh', 'bank', 'loan', 'request', 'bulk', 'wholesale',
]);

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findAliasIndex(lowerText, alias) {
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(alias)}(?![a-z0-9])`, 'i');
  const match = re.exec(lowerText);
  if (!match) return -1;
  return match.index + match[1].length;
}

/**
 * 从标题/正文启发式抽取 { brand, model, year }，不确定就给 null。
 * 例："2015 Toyota Highlander" -> { brand: "Toyota", model: "Highlander", year: 2015 }
 *     "2022 Mercedes-Benz C300 4MATIC" -> { brand: "Mercedes-Benz", model: "C300 4MATIC", year: 2022 }
 */
export function parseVehicleFields(text) {
  const out = { brand: null, model: null, year: null };
  if (typeof text !== 'string' || text.trim() === '') return out;
  const clean = text.replace(/\s+/g, ' ').trim();

  // 年款：1970–2027；跳过 2000cc / 1800km 之类的数值，不把价格里的年份当车款。
  const yearRe = /\b(19[7-9]\d|20[0-2]\d)\b/g;
  let ym;
  while ((ym = yearRe.exec(clean)) !== null) {
    const after = clean.slice(ym.index + ym[0].length, ym.index + ym[0].length + 8).toLowerCase();
    const before = ym.index > 0 ? clean[ym.index - 1] : '';
    if (before === '.' || before === ',' || before === '₦') continue;
    if (/^\s*(cc|km|kms|miles?|mi|hp|kw|litres?|liters?|l\b|m\b)\b/.test(after)) continue;
    const year = Number(ym[0]);
    if (year <= 2027) {
      out.year = year;
      break;
    }
  }

  const lower = clean.toLowerCase();
  let best = null;
  for (const [brand, aliases] of BRAND_TABLE) {
    for (const alias of aliases) {
      const index = findAliasIndex(lower, alias);
      if (index < 0) continue;
      if (!best || index < best.index || (index === best.index && alias.length > best.alias.length)) {
        best = { brand, index, alias };
      }
    }
  }
  if (!best) return out;
  out.brand = best.brand;

  let rest = clean.slice(best.index + best.alias.length);
  rest = rest.replace(/^[\s\-–—:.,]+/, '');
  // 在常见分隔符处截断（如 "|", ",", "(", " - "）。
  rest = rest.split(/\s+[|–—]\s+|[|,;()[\]{}!?\n]/)[0] || '';
  const tokens = rest.split(/\s+/).filter(Boolean);
  const modelTokens = [];
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^[-–—:]+|[-–—:]+$/g, '');
    if (token === '') continue;
    const lowered = token.toLowerCase().replace(/[.]+$/, '');
    if (MODEL_STOP_WORDS.has(lowered)) break;
    if (/^(19[7-9]\d|20[0-2]\d)$/.test(token)) continue;
    if (/^\d+(?:\.\d+)?(?:k|m)$/i.test(token)) break;
    if (!/[a-z0-9]/i.test(token)) break;
    modelTokens.push(token);
    if (modelTokens.length >= 3) break;
  }
  if (modelTokens.length > 0) {
    out.model = modelTokens.join(' ').replace(/^[-–—:]+|[-–—:]+$/g, '') || null;
  }
  return out;
}

const CONDITIONS = [
  ['new', /\b(brand[\s-]?new|neuf|neuve|novo|nova|zero[\s-]?km|0[\s-]?km)\b/i],
  ['used', /\b(used|occasion|tokunbo|foreign\s+used|nigerian\s+used|second[\s-]?hand|usado|usada|seminovo|pre[\s-]?owned|registered)\b/i],
];

export function detectCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const [value, re] of CONDITIONS) {
    if (re.test(text)) return value;
  }
  return null;
}

const PROCUREMENT_RE = /\b(bulk|wholesale|wholesaler|procurement|procure|tender|fleet\s+order|container\s+order|large\s+quantit(?:y|ies)|in\s+quantit(?:y|ies)|sourcing|en\s+gros|grosso|atacado)\b|\b(?:need|needed|want|wanted|looking\s+for|seeking|request(?:ing)?)\b[^.!?\n]{0,40}\b(?:\d+\s*(?:units?|cars?|vehicles?|pieces?)|units?|quantity|bulk|wholesale|suppliers?|containers?)\b|\b(?:\d+\s*)?(?:units?|pieces?|quantity)\b[^.!?\n]{0,25}\b(?:needed|wanted|required)\b|\b(?:supplier|suppliers|supply)\b[^.!?\n]{0,20}\b(?:needed|wanted|required|seeking|looking)\b|\b(?:import|importer|importing|importation)\b[^.!?\n]{0,25}\b(?:request|needed|wanted|looking|want|need)\b|\b(?:need|want|looking|seeking|request)\b[^.!?\n]{0,25}\b(?:import|importer|importing|importation)\b/i;

const BUY_RE = /\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|look\s+for|in\s+need\s+of|need(?:ed|s)?|seeking|request(?:ing|ed)?|searching\s+for|who\s+has|anyone\s+selling|on\s+the\s+lookout|urgent(?:ly)?\s+need)\b|\b(recherche|achat|ach(?:e|è)te|acheter|cherche|besoin\s+de|demande)\b|\b(procura|comprar|preciso\s+de|busco|necesito|compro)\b/i;

const SELL_EXPLICIT_RE = /\b(for\s+sale|on\s+sale|selling|available\s+for|price|à\s+vendre|a\s+vendre|vends?|venda|vende-se|venta|se\s+vende)\b|₦|\bngn\b|\bgmd\b|\blrd\b|\bkz\b|\bfcfa\b|\bcdf\b|\busd\b|\$/i;

const PRICE_ASK_RE = /\b(how\s+much|what(?:'s|\s+is)?\s+(?:the\s+|your\s+)?(?:last\s+|final\s+|asking\s+)?price|last\s+price|final\s+price|best\s+price|asking\s+price|price\s+(?:please|pls|plz|abeg)|pm\s+price|dm\s+price)\b|\bprice\s*\?|\bprice\b[^.!?\n]{0,15}\?|\?[^.!?\n]{0,15}\bprice\b|\b(combien|quel\s+est\s+le\s+prix|dernier\s+prix|prix\s*\?)\b|\b(quanto\s+custa|qual\s+o\s+pre[çc]o|pre[çc]o\s*\?)\b/i;

function sanitizeIntentText(text) {
  return String(text)
    .replace(/\bno need\b|\bneeds? nothing\b|\bnot needed\b/gi, ' ')
    .replace(/\bneed(?:s|ed)?\s+(?:urgent\s+)?(?:sale|selling|money|cash)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 意向归类：procurement > buy > sell（默认）。
 * 返回 { relationType, confidence }；confidence 0–1。
 */
export function inferRelationType(text, options = {}) {
  const defaultType = options.defaultType ?? 'sell';
  const social = Boolean(options.social);
  const base = options.baseConfidence ?? (social ? 0.4 : 0.55);
  if (typeof text !== 'string' || text.trim() === '') {
    return { relationType: defaultType, confidence: base };
  }
  const cleaned = sanitizeIntentText(text);
  if (PROCUREMENT_RE.test(cleaned)) {
    return { relationType: 'procurement', confidence: social ? 0.72 : 0.82 };
  }
  if (BUY_RE.test(cleaned)) {
    return { relationType: 'buy', confidence: social ? 0.7 : 0.78 };
  }
  if (SELL_EXPLICIT_RE.test(cleaned)) {
    return { relationType: 'sell', confidence: social ? 0.68 : 0.8 };
  }
  return { relationType: defaultType, confidence: base };
}

/** 评论/回复的意向：询价 > 采购 > 求购 > 卖家回复（sell）。 */
export function inferReplyRelationType(text, options = {}) {
  const isSeller = Boolean(options.isSeller);
  if (typeof text === 'string' && text.trim() !== '') {
    const cleaned = sanitizeIntentText(text);
    if (PRICE_ASK_RE.test(cleaned)) {
      return { relationType: 'price_ask', confidence: 0.8 };
    }
    if (PROCUREMENT_RE.test(cleaned)) {
      return { relationType: 'procurement', confidence: 0.76 };
    }
    if (BUY_RE.test(cleaned)) {
      return { relationType: 'buy', confidence: 0.75 };
    }
    if (isSeller) {
      return { relationType: 'sell', confidence: 0.75 };
    }
  }
  if (isSeller) return { relationType: 'sell', confidence: 0.75 };
  return { relationType: 'sell', confidence: 0.4 };
}

const UNIT_MS = Object.freeze({
  second: 1000, seconds: 1000, sec: 1000, secs: 1000, seconde: 1000, secondes: 1000, segundo: 1000, segundos: 1000,
  minute: 60000, minutes: 60000, min: 60000, mins: 60000, heure: 3600000, heures: 3600000, hora: 3600000, horas: 3600000,
  hour: 3600000, hours: 3600000, hr: 3600000, hrs: 3600000,
  day: 86400000, days: 86400000, jour: 86400000, jours: 86400000, dia: 86400000, dias: 86400000,
  week: 604800000, weeks: 604800000, semaine: 604800000, semaines: 604800000, semana: 604800000, semanas: 604800000,
  month: 2592000000, months: 2592000000, mois: 2592000000, mês: 2592000000, mes: 2592000000,
  year: 31536000000, years: 31536000000, an: 31536000000, ans: 31536000000, annee: 31536000000, année: 31536000000, ano: 31536000000, anos: 31536000000,
});

const MONTHS = Object.freeze({
  jan: 0, january: 0, janvier: 0, january: 0,
  feb: 1, february: 1, fevrier: 1, février: 1, fevereiro: 1,
  mar: 2, march: 2, mars: 2, marco: 2, março: 2,
  apr: 3, april: 3, avril: 3, abril: 3,
  may: 4, mai: 4, maio: 4,
  jun: 5, june: 5, juin: 5, junho: 5,
  jul: 6, july: 6, juillet: 6, julho: 6,
  aug: 7, august: 7, aout: 7, août: 7, agosto: 7,
  sep: 8, sept: 8, september: 8, septembre: 8, setembro: 8,
  oct: 9, october: 9, octobre: 9, outubro: 9,
  nov: 10, november: 10, novembre: 10, novembro: 10,
  dec: 11, december: 11, decembre: 11, décembre: 11, dezembro: 11,
});

function isoOrNull(date) {
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * 把页面上的时间文本归一成 ISO 字符串；无法解析返回 null。
 * 支持 ISO、英文/法文/葡文月份、Today/Yesterday、x ago / il y a x / há x。
 */
export function parsePostedAt(value, options = {}) {
  const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return isoOrNull(new Date(value));
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const lower = text.toLowerCase();

  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const normalized = text.replace(
      /^(\d{4})-(\d{1,2})-(\d{1,2})/,
      (_, y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    );
    const parsed = Date.parse(normalized.replace(' ', 'T'));
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }

  const nowDate = new Date(nowMs);
  if (/^(just now|now|today|aujourd'hui|hoje)$/i.test(text)) return nowDate.toISOString();
  if (/^(yesterday|hier|ontem)$/i.test(text)) return new Date(nowMs - 86400000).toISOString();

  const timeOnly = lower.match(/^(today|yesterday|hier|ontem)\s+(?:at\s+)?(\d{1,2}):(\d{2})/);
  if (timeOnly) {
    const offsetDays = /today/.test(timeOnly[1]) ? 0 : 1;
    const base = new Date(nowMs - offsetDays * 86400000);
    base.setUTCHours(Number(timeOnly[2]), Number(timeOnly[3]), 0, 0);
    return base.toISOString();
  }

  const relEn = lower.match(/^(?:about\s+|over\s+|environ\s+)?(?:an?|one|un|une|\d+)\s*([a-zà-ÿ]+)(?:\s+ago)?$/);
  if (relEn) {
    const amountMatch = lower.match(/(?:an?|one|un|une|\d+)/);
    const amountText = amountMatch?.[0] ?? '';
    const amount = ['a', 'an', 'one', 'un', 'une'].includes(amountText) ? 1 : Number(amountText);
    const unit = relEn[1].replace(/s$/, '');
    const unitMs = UNIT_MS[relEn[1]] ?? UNIT_MS[unit] ?? UNIT_MS[`${unit}s`];
    if (Number.isFinite(amount) && amount >= 0 && unitMs) {
      return new Date(nowMs - amount * unitMs).toISOString();
    }
  }

  const relPhrase = lower.match(/(\d+)\s*([a-zà-ÿ]+)\s*(?:ago|atrás|atras)\b/);
  if (relPhrase) {
    const unitMs = UNIT_MS[relPhrase[2]] ?? UNIT_MS[relPhrase[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relPhrase[1]) * unitMs).toISOString();
  }
  const relFr = lower.match(/il y a\s+(\d+)\s*([a-zà-ÿ]+)/);
  if (relFr) {
    const unitMs = UNIT_MS[relFr[2]] ?? UNIT_MS[relFr[2].replace(/s$/, '')];
    if (unitMs) return new Date(nowMs - Number(relFr[1]) * unitMs).toISOString();
  }

  // 英文/法文月名：Jan 02, 2026 / on Jan 02, 2026 / Jan 02（缺年份取当年，未来则回退一年）
  const monthFirst = lower.match(/\b([a-zà-ÿ]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/);
  const dayFirst = !monthFirst
    ? lower.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-zà-ÿ]{3,9})\.?\s+(\d{4})?\b/)
    : null;
  let month;
  let day;
  let year;
  if (monthFirst && MONTHS[monthFirst[1]] !== undefined) {
    month = MONTHS[monthFirst[1]];
    day = Number(monthFirst[2]);
    year = monthFirst[3] ? Number(monthFirst[3]) : null;
  } else if (dayFirst && MONTHS[dayFirst[2]] !== undefined) {
    day = Number(dayFirst[1]);
    month = MONTHS[dayFirst[2]];
    year = dayFirst[3] ? Number(dayFirst[3]) : null;
  }
  if (month !== undefined && day >= 1 && day <= 31) {
    if (year === null) {
      const currentYear = nowDate.getUTCFullYear();
      let candidate = Date.UTC(currentYear, month, day, 12, 0, 0);
      if (candidate > nowMs + 2 * 86400000) candidate = Date.UTC(currentYear - 1, month, day, 12, 0, 0);
      return new Date(candidate).toISOString();
    }
    return new Date(Date.UTC(year, month, day, 12, 0, 0)).toISOString();
  }

  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

const PRICE_CURRENCY_TOKENS = [
  ['NGN', /₦|\bngn\b|\bnaira\b/i],
  ['LRD', /\blrd\b|l\$/i],
  ['GMD', /\bgmd\b|\bdalasis?\b/i],
  ['AOA', /\baoa\b|\bkz\b|\bkwanzas?\b/i],
  ['CDF', /\bcdf\b|\bfc\b|\bfrancs?\s+congolais\b/i],
  ['XOF', /\bxof\b/i],
  ['XAF', /\bxaf\b/i],
  ['ETB', /\betb\b|\bbirr\b|\bbr\b/i],
  ['GNF', /\bgnf\b|\bfg\b|\bfrancs?\s+guin[ée]ens?\b/i],
  ['BIF', /\bbif\b|\bfbu\b|\bfrancs?\s+burundais\b/i],
  ['MGA', /\bmga\b|\bar\b/i],
  ['RWF', /\brwf\b|\brf\b|\bfrw\b/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
  ['GBP', /£|\bgbp\b|\bpounds?\b/i],
  ['USD', /\busd\b|\bus\s?\$|\$|\bdollars?\b/i],
];

function detectPriceCurrency(text, defaultCurrency) {
  const lower = String(text).toLowerCase();
  for (const [currency, re] of PRICE_CURRENCY_TOKENS) {
    if (re.test(lower)) return currency;
  }
  if (/\bfcfa\b|\bcfa\b/i.test(lower)) {
    if (defaultCurrency === 'XAF' || defaultCurrency === 'XOF') return defaultCurrency;
    return 'XOF';
  }
  return defaultCurrency ?? null;
}

/**
 * 解析价格文本为 { amount, currency }，支持多国币种与千分位/小数写法：
 *   "₦1,250,000" / "GMD 1,637,000" / "1.200.000 FCFA" / "US$6,800" / "Kz 15 000 000"
 * 未给币种时使用 defaultCurrency；完全解析不出数字时 amount=null。
 */
export function parsePriceText(raw, options = {}) {
  const defaultCurrency = options.defaultCurrency ?? null;
  if (raw === null || raw === undefined) return { amount: null, currency: null };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { amount: null, currency: null };
    return { amount: Math.round(raw), currency: defaultCurrency };
  }
  if (typeof raw !== 'string') return { amount: null, currency: null };
  const text = raw.trim();
  if (text === '') return { amount: null, currency: null };

  const currency = detectPriceCurrency(text, defaultCurrency);
  const cleaned = text
    .toLowerCase()
    .replace(/₦|naira|ngn|gmd|dalasis?|lrd|\bl\s?\$|aoa|\bkz\b|kwanzas?|cdf|fcfa|cfa|\bfc\b|xof|xaf|etb|birr|\bbr\b|gnf|francs?\s+guin[ée]ens?|bif|fbu|mga|\bar\b|rwf|\brf\b|frw|usd|\bus\s?\$|\$|dollars?|€|\beur\b|euros?|£|\bgbp\b|pounds?/gi, ' ')
    .replace(/\bmilliards?\b|\bbillions?\b/g, 'b')
    .replace(/\bmillions?\b|\bmilh(?:ão|ões|ao|oes)\b/g, 'm')
    .replace(/\bmille\b|\bthousand\b|\bmil\b/g, 'k');

  const numMatch = cleaned.match(/\d[\d\s.,]*\s*(?:[kmb]\b)?/);
  if (!numMatch) return { amount: null, currency };
  let token = numMatch[0].trim();
  let multiplier = 1;
  const multMatch = token.match(/([kmb])\s*$/);
  if (multMatch) {
    multiplier = MULTIPLIERS[multMatch[1]];
    token = token.slice(0, multMatch.index).trim();
  }
  token = token.replace(/\s+/g, '').replace(/[.,]+$/, '');
  if (token === '' || !/\d/.test(token)) return { amount: null, currency };

  const hasComma = token.includes(',');
  const hasDot = token.includes('.');
  let normalized;
  if (hasComma && hasDot) {
    if (token.lastIndexOf(',') > token.lastIndexOf('.')) {
      normalized = token.replace(/\./g, '').replace(/,/g, '.');
    } else {
      normalized = token.replace(/,/g, '');
    }
  } else if (hasComma) {
    if (/^\d{1,3}(,\d{3})+$/.test(token)) normalized = token.replace(/,/g, '');
    else if (/^\d+,\d{1,2}$/.test(token)) normalized = token.replace(',', '.');
    else normalized = token.replace(/,/g, '');
  } else if (hasDot) {
    if (/^\d{1,3}(\.\d{3})+$/.test(token)) normalized = token.replace(/\./g, '');
    else normalized = token;
  } else {
    normalized = token;
  }

  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return { amount: null, currency };
  const amount = value * multiplier;
  if (!Number.isFinite(amount)) return { amount: null, currency };
  return { amount: Math.round(amount), currency };
}

const CURRENCY_SNIPPET_RE = /₦|NGN|Naira|GMD|Dalasis?|LRD|L\$|AOA|\bKz\b|Kwanza(?:s)?|XOF|XAF|FCFA|CFA|CDF|\bFC\b|ETB|Birr|GNF|BIF|MGA|RWF|USD|US\$|\$|EUR|€|GBP|£/i;

/**
 * 从整段标题/正文里找价格（尽量命中带币种符号、price 关键字或千分位/缩写倍数的数），
 * 避免把年款当价格。返回 { amount, currency }。
 */
export function extractPrice(raw, options = {}) {
  const defaultCurrency = options.defaultCurrency ?? null;
  if (typeof raw !== 'string' || raw.trim() === '') return { amount: null, currency: null };
  const text = raw.replace(/\s+/g, ' ');
  const cur = '(?:₦|NGN|Naira|GMD|Dalasis?|LRD|L\\$|AOA|Kz|Kwanza(?:s)?|XOF|XAF|FCFA|CFA|CDF|FC|ETB|Birr|GNF|BIF|MGA|RWF|USD|US\\$|\\$|EUR|€|GBP|£)';
  const num = '(\\d[\\d.,]*\\s*(?:[kKmMbB]|million|mille|milliard|billion)\\b)?';
  const numRequired = '(\\d[\\d.,]*(?:\\s*(?:[kKmMbB]|million|mille|milliard|billion)\\b)?)';
  const patterns = [
    { re: new RegExp(`${cur}\\s*${numRequired}`, 'i'), withCurrency: true },
    { re: new RegExp(`${numRequired}\\s*${cur}`, 'i'), withCurrency: true },
  ];
  for (const { re } of patterns) {
    const match = text.match(re);
    if (!match) continue;
    const parsed = parsePriceText(match[0], { defaultCurrency });
    if (parsed.amount !== null) return parsed;
  }
  const keyword = text.match(
    /(?:price|prix|pre[çc]o|cost|asking)\s*[:\-]?\s*(\d[\d\s.,]*(?:\s*(?:[kKmMbB]|million|thousand|mille)\b)?)/i,
  );
  if (keyword) {
    const parsed = parsePriceText(keyword[1], { defaultCurrency });
    if (parsed.amount !== null) return parsed;
  }
  const grouped = text.match(/\b(\d+(?:[.,]\d{3})+(?:[.,]\d{1,2})?)\b/);
  if (grouped) {
    const parsed = parsePriceText(grouped[1], { defaultCurrency });
    if (parsed.amount !== null && parsed.amount >= 100) return parsed;
  }
  const abbreviated = text.match(/\b(\d+(?:\.\d+)?\s*(?:[kKmM]|million|thousand)\b)/);
  if (abbreviated) {
    const parsed = parsePriceText(abbreviated[1], { defaultCurrency });
    if (parsed.amount !== null) return parsed;
  }
  return { amount: null, currency: null };
}



const textOrNull = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed === '' ? null : trimmed;
};

function absoluteUrl(raw, config) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (config && !config.hostnames.includes(url.hostname.toLowerCase())) return null;
    return url.href;
  } catch {
    return null;
  }
}

function normalizeConditionText(raw, haystack) {
  const source = `${raw ?? ''} ${haystack ?? ''}`;
  if (!raw) return detectCondition(haystack);
  if (/^(new|neuf|neuve|novo|nova|brand[\s-]?new)$/i.test(raw.trim())) return 'new';
  if (/^(used|occasion|usado|usada|second[\s-]?hand|tokunbo)$/i.test(raw.trim())) return 'used';
  if (/\b(import|imported|importation|importe)\b/i.test(raw.trim())) {
    const detected = detectCondition(haystack);
    return detected ?? 'import';
  }
  return detectCondition(source);
}

/**
 * 单条卡片/详情 → 统一市场信号 item（site = "africar-<site>"）。
 * card: { url, title, priceText, city, year, brand, model, sellerName, postedAt, description, condition, mileage }
 */
export function toAfricarItem(card, config) {
  const raw = card && typeof card === 'object' ? card : {};
  const site = config?.siteId ? config : SITES[config?.key] ?? SITES.cargambia;
  const url = absoluteUrl(raw.url, site);
  const title = textOrNull(raw.title);
  const description = textOrNull(raw.description);
  const haystack = [title, description].filter(Boolean).join(' — ');
  const vehicle = parseVehicleFields(title ?? description ?? '');
  const fallbackVehicle = parseVehicleFields(description ?? '');
  const priceRaw = raw.priceText ?? raw.price ?? null;
  const price = typeof priceRaw === 'number'
    ? { amount: Number.isFinite(priceRaw) && priceRaw >= 0 ? Math.round(priceRaw) : null, currency: site.currency }
    : parsePriceText(priceRaw, { defaultCurrency: site.currency });
  const relation = inferRelationType(haystack);
  const explicitYear = Number.isFinite(Number(raw.year)) && Number(raw.year) >= 1970 && Number(raw.year) <= 2027
    ? Math.trunc(Number(raw.year))
    : null;
  const brand = textOrNull(raw.brand) ?? vehicle.brand ?? fallbackVehicle.brand;
  const model = textOrNull(raw.model) ?? vehicle.model ?? fallbackVehicle.model;
  const condition = normalizeConditionText(raw.condition, haystack);
  const postedAt = parsePostedAt(raw.postedAt);
  return {
    site: site.siteId,
    sourceType: 'listing',
    url,
    postedAt,
    authorName: textOrNull(raw.sellerName),
    authorUrl: null,
    countryCode: site.countryCode,
    language: site.lang,
    text: description ?? title,
    title,
    brand,
    model,
    year: explicitYear ?? vehicle.year ?? fallbackVehicle.year,
    price: price.amount,
    currency: price.amount === null ? null : price.currency,
    condition,
    relationType: relation.relationType,
    confidence: relation.confidence,
    evidenceUrl: url,
    raw: {
      site: site.key,
      domain: site.domain,
      city: textOrNull(raw.city),
      mileage: textOrNull(raw.mileage),
      priceText: textOrNull(typeof raw.priceText === 'string' ? raw.priceText : String(raw.priceText ?? '')) ?? null,
      conditionText: textOrNull(raw.condition),
      sellerName: textOrNull(raw.sellerName),
      postedAtText: textOrNull(raw.postedAt),
    },
  };
}

/** 详情页结果合并进已有卡片（只补非空字段）。 */
export function mergeDetailIntoCard(card, detail) {
  const base = card && typeof card === 'object' ? { ...card } : {};
  const extra = detail && typeof detail === 'object' ? detail : {};
  for (const key of ['description', 'sellerName', 'condition', 'city', 'postedAt', 'priceText', 'title']) {
    if (textOrNull(extra[key]) && !textOrNull(base[key])) base[key] = textOrNull(extra[key]);
  }
  if (!base.description && textOrNull(extra.description)) base.description = textOrNull(extra.description);
  return base;
}

/** 输出形状：{ site:'africar', items, count, perSite }。 */
export function buildAfricarResult(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const perSite = (Array.isArray(input.perSite) ? input.perSite : []).map((entry) => ({
    site: entry?.site ?? null,
    siteKey: entry?.siteKey ?? null,
    domain: entry?.domain ?? null,
    countryCode: entry?.countryCode ?? null,
    language: entry?.language ?? null,
    currency: entry?.currency ?? null,
    url: entry?.url ?? null,
    count: Number.isFinite(Number(entry?.count)) ? Math.max(0, Math.trunc(Number(entry.count))) : 0,
    status: entry?.status ?? 'ok',
    ...(entry?.error ? { error: { code: entry.error.code ?? 'unknown', message: entry.error.message ?? '' } } : {}),
  }));
  return {
    site: SIGNAL_SITE_ROOT,
    items,
    count: items.length,
    perSite,
  };
}

/**
 * 页面内：抽取 AfriCar 列表页的广告卡片（序列化进 Chrome，自包含）。
 * 实测结构（cargambia/carliberia/carmunu）：.sm-ad-card > .ad-description-car
 * 内含 .ad-model / .ad-price .price-wrap / .ad-city / .mileage-wrapper。
 * 返回 { cards, blocked, emptyHint, hasListingDom, finalUrl }。
 */
export function extractCardsFromPage(config = {}) {
  const allowedHosts = Array.isArray(config.allowedHosts) ? config.allowedHosts.map((h) => h.toLowerCase()) : [];
  const clean = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const abs = (href) => {
    if (typeof href !== 'string' || href.trim() === '') return null;
    try {
      const url = new URL(href, location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      if (allowedHosts.length && !allowedHosts.includes(url.hostname.toLowerCase())) return null;
      return url.href;
    } catch {
      return null;
    }
  };
  const pick = (root, selectors) => {
    for (const selector of selectors) {
      const el = root.querySelector(selector);
      if (el) return el;
    }
    return null;
  };
  const bodyText = (document.body?.innerText || '').slice(0, 6000);
  const blocked = /just a moment|checking your browser|verify you are human|attention required|cf-challenge|ddos-guard/i
    .test(`${document.title || ''} ${bodyText.slice(0, 800)}`);
  const emptyHint = /no (ads?|adverts?|results?|listings?)|nothing (was )?found|0 (ads?|results?)|aucune annonce|aucun résultat|nenhum anúncio|sem anúncios|não há anúncios|não foram encontrados/i.test(bodyText);

  const anchors = new Set();
  for (const el of document.querySelectorAll('.sm-ad-card[href], a.sm-ad-card[href], .ad-description-car a[href]')) {
    anchors.add(el);
  }
  for (const anchor of document.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') || '';
    if (/\/(ads\/ad-|ads\/|vehicle_listings\/|listings\/)/i.test(href)) anchors.add(anchor);
  }

  const seen = new Set();
  const cards = [];
  for (const anchor of anchors) {
    const hrefAnchor = anchor.matches('a[href]') ? anchor : anchor.querySelector('a[href]') ?? anchor.closest('a[href]');
    const href = hrefAnchor?.getAttribute('href');
    const url = abs(href);
    if (!url) continue;
    let pathname = '';
    try { pathname = new URL(url).pathname; } catch { continue; }
    if (!/\/(ads\/|vehicle_listings\/|listings\/)/i.test(pathname)) continue;
    if (seen.has(url)) continue;
    seen.add(url);

    let card = anchor.closest('.own-grid, .sm-ad-card, article, li, [class*="ad-card" i], [class*="listing-card" i], [class*="card" i]')
      ?? anchor.parentElement;
    if (card && !card.querySelector('.ad-model, .ad-price, h1, h2, h3, img')) card = anchor.parentElement ?? anchor;

    const modelEl = pick(card, ['.ad-model', '[class*="ad-model" i]', '[class*="title" i]', 'h1', 'h2', 'h3', 'h4']);
    const priceEl = pick(card, ['.ad-price', '.price-wrap', '[class*="price" i]']);
    const cityEl = pick(card, ['.ad-city', '[class*="city" i]', '[class*="location" i]']);
    const mileageEl = pick(card, ['.mileage-wrapper', '[class*="mileage" i]']);
    const sellerEl = pick(card, ['.lead_user_name', '[class*="seller" i]', '[class*="dealer" i]', '[class*="owner" i]']);
    const descEl = pick(card, ['.ad-description', '.description', '[class*="description" i]', '[class*="excerpt" i]']);
    const timeEl = card?.querySelector('time[datetime], time, [datetime], [class*="date" i], [class*="time" i]');
    const img = card?.querySelector('img');
    const cardText = clean(card?.innerText ?? card?.textContent ?? '') ?? '';
    const mileageMatch = cardText.match(/\b\d[\d,.\s]{1,12}\s?km\b/i);
    const titleFromModel = clean(modelEl?.textContent) ?? clean(modelEl?.getAttribute('title'))
      ?? clean(img?.getAttribute('title')) ?? clean(hrefAnchor?.textContent);
    const priceText = clean(priceEl?.textContent);
    const cityText = clean(cityEl?.textContent) ?? clean(cityEl?.getAttribute('title'));
    const cityClean = cityText ? cityText.replace(/^.*?(?=[A-Za-zÀ-ÿ])/, '') : null;

    cards.push({
      url,
      title: titleFromModel,
      priceText,
      city: cityClean,
      year: null,
      brand: null,
      model: null,
      sellerName: clean(sellerEl?.textContent),
      postedAt: timeEl ? (timeEl.getAttribute('datetime') || clean(timeEl.textContent)) : null,
      description: clean(descEl?.textContent)?.slice(0, 1000) ?? null,
      condition: null,
      mileage: clean(mileageEl?.textContent) ?? (mileageMatch ? clean(mileageMatch[0]) : null),
    });
  }

  const hasListingDom = cards.length > 0 || Boolean(document.querySelector('.sm-ad-card, .ad-description-car, [class*="listing" i], [class*="ads-list" i]'));
  return { cards, blocked, emptyHint, hasListingDom, finalUrl: location.href };
}

/**
 * 页面内：抽取 AfriCar 广告详情页（序列化进 Chrome，自包含）。
 * 返回 { title, description, condition, city, sellerName, postedAt, priceText, text }。
 */
export function extractDetailFromPage() {
  const clean = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const cleanMultiline = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    return text === '' ? null : text;
  };
  const bodyText = cleanMultiline(document.body?.innerText ?? '') ?? '';
  const headingTitle = clean(document.querySelector('h1')?.textContent);
  let description = null;
  for (const el of document.querySelectorAll('h1, h2, h3, h4, h5, .title, [class*="heading" i]')) {
    const label = clean(el.textContent) ?? '';
    if (!/^(description|descri[çc][ãa]o|about|à propos|d[ée]tails|detalhes)$/i.test(label)) continue;
    const next = el.nextElementSibling;
    if (next) description = cleanMultiline(next.innerText ?? next.textContent);
    if (!description && el.parentElement) {
      description = cleanMultiline(el.parentElement.innerText)?.replace(label, '').trim() ?? null;
    }
    if (description) break;
  }
  if (!description) {
    const el = document.querySelector('#ad-description, .ad-description, [class*="ad-details" i], .description, [class*="description" i]:not(.ad-description-car)');
    if (el) description = cleanMultiline(el.innerText ?? el.textContent);
  }
  const cityEl = document.querySelector('.ad-city, [class*="city" i], [class*="location" i]');
  const sellerEl = document.querySelector('[class*="seller" i], [class*="dealer" i], [class*="owner" i], [class*="posted-by" i]');
  const timeEl = document.querySelector('.ad-created-border, time[datetime], time, [datetime], [class*="created" i]');
  let postedAt = null;
  if (timeEl) {
    const dt = timeEl.getAttribute?.('datetime');
    const text = clean(timeEl.textContent) ?? '';
    const dateMatch = text.match(/(?:created|cr[ée][ée]e?|criado|criada|publi[ée]e?|posted)\s*(?:on|le|em)?\s*[:：]?\s*([A-Za-zÀ-ÿ]{3,9}\.?\s+\d{1,2}(?:,?\s*\d{4})?)/i)
      ?? text.match(/([A-Za-zÀ-ÿ]{3,9}\.?\s+\d{1,2}(?:,?\s*\d{4})?)/);
    postedAt = (dt && clean(dt)) || (dateMatch ? clean(dateMatch[1]) : null);
  }
  const priceEl = document.querySelector('.ad-price, .price-wrap, [class*="price" i]');
  let condition = null;
  const condMatch = bodyText.match(/\b(brand[\s-]?new|new|used|neuf|neuve|occasion|novo|nova|usado|usada|import|imported|importe|importation)\b/i);
  if (condMatch) condition = condMatch[1];
  const title = headingTitle || clean(document.querySelector('.ad-model, [class*="ad-model" i]')?.textContent);
  return {
    title,
    description: description ? description.slice(0, 4000) : null,
    condition,
    city: clean(cityEl?.textContent) ?? clean(cityEl?.getAttribute('title')),
    sellerName: clean(sellerEl?.textContent)?.slice(0, 120) ?? null,
    postedAt,
    priceText: clean(priceEl?.textContent),
    text: bodyText.slice(0, 6000),
  };
}
