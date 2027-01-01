// AUTO24（ci / ma / sn / za）站点配置（纯函数、无副作用）。
//
// 这 4 个站是同一套 React SPA（ant-select 表单），入口分别是
// /en/sell-car（ci/ma/sn）和 /sell-car（za）。表单是两步的
// 「Sell Your Car」回电线索（选择品牌/车型/年份/里程区间/变速箱/燃料/车况，
// 再填姓名 + 国际电话），不是公开车源广告。auto24.rw 是另一套 Next.js
// 表单且明确拒绝首次登记在海外的车辆，因此不在本 skill 支持范围。

export const SKILL_ID = 'auto24.listing_publish';

const SITE_LIST = [
  {
    site: 'auto24ci',
    name: 'AUTO24.ci',
    domain: 'auto24.ci',
    origin: 'https://auto24.ci',
    formPath: '/en/sell-car',
    apiOrigin: 'https://api.auto24.ci',
    country: 'CI',
    phoneCountry: 'ci',
    defaultDialCode: '+225',
  },
  {
    site: 'auto24ma',
    name: 'AUTO24.ma',
    domain: 'auto24.ma',
    origin: 'https://auto24.ma',
    formPath: '/vendre-voiture',
    apiOrigin: 'https://api.auto24.ma',
    country: 'MA',
    phoneCountry: 'ma',
    defaultDialCode: '+212',
  },
  {
    site: 'auto24sn',
    name: 'AUTO24.sn',
    domain: 'auto24.sn',
    origin: 'https://auto24.sn',
    formPath: '/en/sell-car',
    apiOrigin: 'https://api.auto24.sn',
    country: 'SN',
    phoneCountry: 'sn',
    defaultDialCode: '+221',
  },
  {
    site: 'auto24za',
    name: 'AUTO24.co.za',
    domain: 'auto24.co.za',
    origin: 'https://auto24.co.za',
    formPath: '/sell-car',
    apiOrigin: 'https://api.auto24.co.za',
    country: 'ZA',
    phoneCountry: 'za',
    defaultDialCode: '+27',
  },
];

function freezeSite(entry) {
  return Object.freeze({
    ...entry,
    hostnames: Object.freeze([entry.domain, `www.${entry.domain}`]),
    formUrl: `${entry.origin}${entry.formPath}`,
    accountRef: `auto24${entry.site.replace(/^auto24/, '')}-main`,
    submitUrl: `${entry.apiOrigin}/api/selling-cars`,
  });
}

export const SITES = Object.freeze(
  Object.fromEntries(SITE_LIST.map((entry) => [entry.site, freezeSite(entry)])),
);
export const SITE_IDS = Object.freeze(Object.keys(SITES));

export function resolveSiteConfig(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`site is required (one of: ${SITE_IDS.join(', ')})`);
  }
  const key = value.trim().toLowerCase();
  const config = SITES[key];
  if (!config) {
    throw new Error(`unsupported site: ${value} (one of: ${SITE_IDS.join(', ')})`);
  }
  return config;
}

export function siteIds() {
  return [...SITE_IDS];
}

export function isAllowedSiteHost(config, hostname) {
  return Boolean(config && typeof hostname === 'string'
    && config.hostnames.includes(hostname.toLowerCase()));
}
