// AfriCar Group / CarYange 国家站配置（纯函数、无副作用）。
//
// 这些站是同一套 Rails + Next 前端、同一个运营方，表单完全一样
// （#listing-form-with-dropzone、两步、Parsley、Dropzone），只有
// 域名 / 语言 / 本币 / 城市列表 / 价格区间不同。
//
// 事实来源：ops/promotion/channels/africar-group-sites.md、congo-sites.md，
// 以及 ops/tools/pw/cg-fill8.mjs / cg-new-sites.mjs / cg-cf-pass.mjs / cg-verify.mjs。
//
// 价格区间取自 #price-input 的 data-autonumeric.maximumValue：
//   - CarGambia 5,539 – 16,619,577 GMD（2026-11-03 实测，已验证）；
//   - CarMunu  66,934 – 200,803,212 XAF（congo-sites.md 实测，已验证）；
//   - 其余三站没有抓过 maximumValue。同一套平台的四条本站上限都约等于
//     300,000 USD 按「站内汇率」折算（Gambia 16.6M/55.35、Ghana 3.12M/10.41、
//     Sierra Leone 4.32B/14,421、CarMunu 200.8M/668），所以这里按 300,000 USD
//     乘市场汇率给一个上界估计，标记 priceRangeVerified=false：
//     超出只告警不拒绝（拒绝可能误伤真实本币价），真正的保护是提交前读回
//     #price-input 的显示值，被 autoNumeric 截断就 invalid_params。

import { InputError, invalid } from './errors.mjs';

export const SKILL_ID = 'africar.listing_publish';
export const ACCOUNT_REF_PREFIX = 'africar-';

const SITE_LIST = [
  {
    site: 'cargambia',
    hostname: 'www.cargambia.com',
    origin: 'https://www.cargambia.com',
    lang: 'en',
    currency: 'GMD',
    country: 'The Gambia',
    countryIso: 'gm',
    priceMin: 5539,
    priceMax: 16619577,
    priceRangeVerified: true,
    priceNote: 'data-autonumeric maximumValue 16,619,577 GMD（2026-11-03 实测）',
    defaultCity: 'Banjul',
    cities: [
      'Banjul', 'Bakau', 'Serekunda', 'Brikama', 'Farafenni',
      'Basse Santa Su', 'Soma', 'Janjanbureh', 'Kerewan', 'Mansakonko',
    ],
  },
  {
    site: 'carliberia',
    hostname: 'www.carliberia.com',
    origin: 'https://www.carliberia.com',
    lang: 'en',
    currency: 'LRD',
    country: 'Liberia',
    countryIso: 'lr',
    priceMin: 1,
    priceMax: 51075300,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 市场汇率 170.251 估算',
    defaultCity: 'Monrovia',
    cities: [
      'Monrovia', 'Gbarnga', 'Kakata', 'Buchanan', 'Ganta',
      'Harper', 'Zwedru', 'Voinjama', 'Greenville',
    ],
  },
  {
    site: 'angolacar',
    hostname: 'www.angolacar.com',
    origin: 'https://www.angolacar.com',
    lang: 'pt',
    currency: 'AOA',
    country: 'Angola',
    countryIso: 'ao',
    priceMin: 1,
    priceMax: 282456900,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 市场汇率 941.523 估算',
    defaultCity: 'Luanda',
    cities: [
      'Luanda', 'Benguela', 'Huambo', 'Lobito', 'Lubango',
      'Cabinda', 'Malanje', 'Namibe', 'Soyo', 'Uíge',
    ],
  },
  {
    site: 'carisowo',
    hostname: 'www.carisowo.com',
    origin: 'https://www.carisowo.com',
    lang: 'fr',
    currency: 'XOF',
    country: 'Benin',
    countryIso: 'bj',
    priceMin: 1,
    priceMax: 175786200,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 市场汇率 585.954 估算',
    defaultCity: 'Cotonou',
    cities: [
      'Cotonou', 'Porto-Novo', 'Parakou', 'Djougou', 'Bohicon',
      'Abomey', 'Natitingou', 'Lokossa', 'Ouidah',
    ],
  },
  {
    site: 'carmunu',
    hostname: 'www.carmunu.com',
    origin: 'https://www.carmunu.com',
    lang: 'en',
    currency: 'XAF',
    country: 'Republic of the Congo',
    countryIso: 'cg',
    priceMin: 66934,
    priceMax: 200803212,
    priceRangeVerified: true,
    priceNote: 'price range 66,934 – 200,803,212 XAF（congo-sites.md 实测）',
    defaultCity: 'Brazzaville',
    cities: [
      'Brazzaville', 'Pointe-Noire', 'Dolisie', 'Nkayi', 'Owando',
      'Ouesso', 'Impfondo', 'Gamboma',
    ],
  },
  {
    site: 'carsugu',
    hostname: 'www.carsugu.com',
    origin: 'https://www.carsugu.com',
    lang: 'fr',
    currency: 'XOF',
    country: 'Burkina Faso',
    countryIso: 'bf',
    priceMin: 1,
    priceMax: 180000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 600 估算',
    defaultCity: 'Ouagadougou',
    cities: ['Ouagadougou', 'Bobo-Dioulasso', 'Koudougou', 'Banfora', 'Ouahigouya', 'Kaya', 'Tenkodogo', 'Fada N’Gourma', 'Dédougou', 'Dori'],
  },
  {
    site: 'carsuq',
    hostname: 'www.carsuq.com',
    origin: 'https://www.carsuq.com',
    lang: 'fr',
    currency: 'XAF',
    country: 'Chad',
    countryIso: 'td',
    priceMin: 1,
    priceMax: 180000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 600 估算',
    defaultCity: 'N’Djamena',
    cities: ['N’Djamena', 'Moundou', 'Sarh', 'Abéché', 'Kélo', 'Koumra', 'Pala', 'Am Timan', 'Bongor', 'Mongo'],
  },
  {
    site: 'cargebeya',
    hostname: 'www.cargebeya.com',
    origin: 'https://www.cargebeya.com',
    lang: 'en',
    currency: 'ETB',
    country: 'Ethiopia',
    countryIso: 'et',
    priceMin: 1,
    priceMax: 46500000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 155 估算',
    defaultCity: 'Addis Ababa',
    cities: ['Addis Ababa', 'Dire Dawa', 'Adama', 'Bahir Dar', 'Hawassa', 'Mekelle', 'Gondar', 'Jimma', 'Dessie', 'Bishoftu'],
  },
  {
    site: 'gaadhi',
    hostname: 'www.gaadhi.com',
    origin: 'https://www.gaadhi.com',
    lang: 'en',
    currency: 'USD',
    country: 'Somalia',
    countryIso: 'so',
    priceMin: 1,
    priceMax: 300000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 1 估算',
    defaultCity: 'Mogadishu',
    cities: ['Mogadishu', 'Hargeisa', 'Bosaso', 'Kismayo', 'Baidoa', 'Garowe', 'Beledweyne', 'Galkayo', 'Berbera', 'Merca'],
  },
  {
    site: 'carasigbe',
    hostname: 'www.carasigbe.com',
    origin: 'https://www.carasigbe.com',
    lang: 'fr',
    currency: 'XOF',
    country: 'Togo',
    countryIso: 'tg',
    priceMin: 1,
    priceMax: 180000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 600 估算',
    defaultCity: 'Lomé',
    cities: ['Lomé', 'Sokodé', 'Kara', 'Kpalimé', 'Atakpamé', 'Dapaong', 'Tsévié', 'Aného', 'Mango', 'Niamtougou'],
  },
  {
    site: 'carguinee',
    hostname: 'www.carguinee.com',
    origin: 'https://www.carguinee.com',
    lang: 'fr',
    currency: 'GNF',
    country: 'Guinea',
    countryIso: 'gn',
    priceMin: 1,
    priceMax: 2580000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 8600 估算',
    defaultCity: 'Conakry',
    cities: ['Conakry', 'Nzérékoré', 'Kankan', 'Kindia', 'Labé', 'Boké', 'Guéckédou', 'Macenta', 'Kissidougou', 'Siguiri'],
  },
  {
    site: 'carkugura',
    hostname: 'www.carkugura.com',
    origin: 'https://www.carkugura.com',
    lang: 'fr',
    currency: 'BIF',
    country: 'Burundi',
    countryIso: 'bi',
    priceMin: 1,
    priceMax: 870000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 2900 估算',
    defaultCity: 'Bujumbura',
    cities: ['Bujumbura', 'Gitega', 'Ngozi', 'Rumonge', 'Muyinga', 'Ruyigi', 'Kayanza', 'Bururi', 'Makamba', 'Cibitoke'],
  },
  {
    site: 'fiarakodia',
    hostname: 'www.fiarakodia.com',
    origin: 'https://www.fiarakodia.com',
    lang: 'fr',
    currency: 'MGA',
    country: 'Madagascar',
    countryIso: 'mg',
    priceMin: 1,
    priceMax: 1350000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 4500 估算',
    defaultCity: 'Antananarivo',
    cities: ['Antananarivo', 'Toamasina', 'Antsirabe', 'Fianarantsoa', 'Mahajanga', 'Toliara', 'Antsiranana', 'Morondava', 'Ambovombe', 'Sambava'],
  },
  {
    site: 'mobili',
    hostname: 'www.mobili.ml',
    origin: 'https://www.mobili.ml',
    lang: 'fr',
    currency: 'XOF',
    country: 'Mali',
    countryIso: 'ml',
    priceMin: 1,
    priceMax: 180000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 600 估算',
    defaultCity: 'Bamako',
    cities: ['Bamako', 'Sikasso', 'Mopti', 'Ségou', 'Kayes', 'Koutiala', 'Gao', 'Tombouctou', 'Kidal', 'San'],
  },
  {
    site: 'carisoko',
    hostname: 'www.carisoko.com',
    origin: 'https://www.carisoko.com',
    lang: 'en',
    currency: 'RWF',
    country: 'Rwanda',
    countryIso: 'rw',
    priceMin: 1,
    priceMax: 405000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 1350 估算',
    defaultCity: 'Kigali',
    cities: ['Kigali', 'Huye', 'Musanze', 'Rubavu', 'Muhanga', 'Rusizi', 'Nyagatare', 'Karongi', 'Rwamagana', 'Gicumbi'],
  },
  {
    site: 'voituresci',
    hostname: 'voitures.ci',
    origin: 'https://voitures.ci',
    lang: 'fr',
    currency: 'XOF',
    country: 'Côte d’Ivoire',
    countryIso: 'ci',
    priceMin: 1,
    priceMax: 180000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 600 估算',
    defaultCity: 'Abidjan',
    cities: ['Abidjan', 'Bouaké', 'Yamoussoukro', 'Daloa', 'San-Pédro', 'Korhogo', 'Man', 'Gagnoa', 'Divo', 'Abengourou'],
  },
  {
    site: 'carghana',
    hostname: 'www.carghana.com',
    origin: 'https://www.carghana.com',
    lang: 'en',
    currency: 'GHS',
    country: 'Ghana',
    countryIso: 'gh',
    priceMin: 1,
    priceMax: 4500000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 15 估算',
    defaultCity: 'Accra',
    cities: ['Accra', 'Kumasi', 'Tamale', 'Takoradi', 'Cape Coast', 'Tema', 'Koforidua', 'Sunyani', 'Ho', 'Bolgatanga'],
  },
  {
    site: 'carsierraleone',
    hostname: 'www.carsierraleone.com',
    origin: 'https://www.carsierraleone.com',
    lang: 'en',
    currency: 'SLL',
    country: 'Sierra Leone',
    countryIso: 'sl',
    priceMin: 1,
    priceMax: 6600000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 22000 估算',
    defaultCity: 'Freetown',
    cities: ['Freetown', 'Bo', 'Kenema', 'Makeni', 'Koidu', 'Lunsar', 'Port Loko', 'Waterloo'],
  },
  {
    site: 'carniger',
    hostname: 'www.carniger.com',
    origin: 'https://www.carniger.com',
    lang: 'fr',
    currency: 'XOF',
    country: 'Niger',
    countryIso: 'ne',
    priceMin: 1,
    priceMax: 180000000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 600 估算',
    defaultCity: 'Niamey',
    cities: ['Niamey', 'Zinder', 'Maradi', 'Agadez', 'Tahoua', 'Dosso', 'Diffa', 'Tillabéri', 'Arlit'],
  },
  {
    site: 'carcameroun',
    hostname: 'www.carcameroun.com',
    origin: 'https://www.carcameroun.com',
    lang: 'fr',
    currency: 'USD',
    country: 'Cameroon',
    countryIso: 'cm',
    priceMin: 1,
    priceMax: 300000,
    priceRangeVerified: true,
    priceNote: '站内价格字段实为 USD 口径（#price-input data-autonumeric.maximumValue=300000，页面误标 FCFA，站上其它车也按 USD 数值显示）',
    defaultCity: 'Douala',
    cities: ['Douala', 'Yaoundé', 'Garoua', 'Bamenda', 'Bafoussam', 'Maroua', 'Ngaoundéré', 'Bertoua', 'Kribi', 'Limbe'],
  },
  {
    site: 'caryange',
    hostname: 'www.caryange.com',
    origin: 'https://www.caryange.com',
    lang: 'en',
    currency: 'NAD',
    country: 'Namibia',
    countryIso: 'na',
    priceMin: 1,
    priceMax: 5400000,
    priceRangeVerified: false,
    priceNote: '未抓取 maximumValue；按平台 300,000 USD 上限 × 近似汇率 18 估算',
    defaultCity: 'Windhoek',
    cities: ['Windhoek', 'Walvis Bay', 'Swakopmund', 'Oshakati', 'Rundu', 'Katima Mulilo', 'Tsumeb', 'Otjiwarongo', 'Keetmanshoop'],
  },
];

function freezeSite(entry) {
  return Object.freeze({
    ...entry,
    hostnames: Object.freeze([entry.hostname, entry.hostname.replace(/^www\./, '')]),
    cities: Object.freeze([...entry.cities]),
    accountRef: `${ACCOUNT_REF_PREFIX}${entry.site}`,
  });
}

export const SITES = Object.freeze(
  Object.fromEntries(SITE_LIST.map((entry) => [entry.site, freezeSite(entry)])),
);

export const SITE_IDS = Object.freeze(Object.keys(SITES));

/** site 参数归一：只接受 manifest 枚举里的五个 id。 */
export function resolveSiteConfig(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`site is required（可选：${SITE_IDS.join(', ')}）`);
  }
  const key = value.trim().toLowerCase();
  const config = SITES[key];
  if (!config) {
    throw invalid(`site must be one of: ${SITE_IDS.join(', ')}（got ${value}）`);
  }
  return config;
}

export function siteIds() {
  return [...SITE_IDS];
}

export function isAllowedSiteHost(config, hostname) {
  if (!config || typeof hostname !== 'string') return false;
  return config.hostnames.includes(hostname.toLowerCase());
}

/**
 * 站点 URL 表。入口：/<lang>/sales/new 会跳到 /ads/new，直接走 /ads/new；
 * 公开广告页统一是 /<lang>/vehicle_listings/<id>（CarMunu 的 /fr 同 id 也通）。
 */
export function buildSiteUrls(config) {
  if (!config) throw new InputError('invalid_params', 'site config is required');
  const base = `${config.origin}/${config.lang}`;
  return Object.freeze({
    base,
    dashboard: `${base}/dashboard`,
    form: `${base}/ads/new`,
    signIn: `${base}/users/sign_in?type=email`,
    congratulation(id) {
      return `${base}/congratulation?id=${encodeURIComponent(String(id))}`;
    },
    publicListing(id) {
      return `${base}/vehicle_listings/${encodeURIComponent(String(id))}`;
    },
  });
}

/** 卖家中心「已登录」判断用的链接：这些站点的退出链接是 sign_out。 */
export const SIGN_OUT_HREF_PATTERN = /sign[_-]?out|log[_-]?out|deconnexion|déconnexion|sair|cerrar sesi[oó]n/i;
