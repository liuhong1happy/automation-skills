// AfriCar Group 20 个国家站 + CarYange 配置（纯函数、无副作用），供登录自检复用。
//
// 21 个站是同一套 Rails + Next 前端、同一个运营方，注册表单完全一样：
//   /<lang>/users/sign_up?type=email
//   form#new_user → POST /<lang>/users
//   user[name] / user[email] / user[phone] / user[password] /
//   user[password_confirmation] / user[newsletter] / user[terms]
// 注册成功后直接 302 到 /<lang>/dashboard（“Signé avec succès.”），无需邮箱激活；
// 若个别站开启 Devise confirmable 要求确认邮件，skill 会用 Gmail 网页登录态 profile
// 读取确认邮件并点击激活链接。
//
// 事实来源：automation-sites/sites/<site>/site.json（homepage 登录页）与
// africar.listing_collect/src/lib.mjs 的 SITE_DEFS。

export const SKILL_ID = 'africar.account_login';
export const ACCOUNT_REF_PREFIX = 'africar-';

const SITE_DEFS = [
  { key: 'cargambia', domain: 'cargambia.com', origin: 'https://www.cargambia.com', lang: 'en', name: 'CarGambia', countryCode: 'GM' },
  { key: 'carliberia', domain: 'carliberia.com', origin: 'https://www.carliberia.com', lang: 'en', name: 'CarLiberia', countryCode: 'LR' },
  { key: 'angolacar', domain: 'angolacar.com', origin: 'https://www.angolacar.com', lang: 'pt', name: 'AngolaCar', countryCode: 'AO' },
  { key: 'carisowo', domain: 'carisowo.com', origin: 'https://www.carisowo.com', lang: 'fr', name: 'CarIsowo', countryCode: 'BJ' },
  { key: 'carmunu', domain: 'carmunu.com', origin: 'https://www.carmunu.com', lang: 'en', name: 'CarMunu', countryCode: 'CG' },
  { key: 'carsugu', domain: 'carsugu.com', origin: 'https://www.carsugu.com', lang: 'fr', name: 'CarSugu', countryCode: 'BF' },
  { key: 'carsuq', domain: 'carsuq.com', origin: 'https://www.carsuq.com', lang: 'fr', name: 'CarSuq', countryCode: 'TD' },
  { key: 'cargebeya', domain: 'cargebeya.com', origin: 'https://www.cargebeya.com', lang: 'en', name: 'CarGebeya', countryCode: 'ET' },
  { key: 'gaadhi', domain: 'gaadhi.com', origin: 'https://www.gaadhi.com', lang: 'en', name: 'Gaadhi', countryCode: 'SO' },
  { key: 'carasigbe', domain: 'carasigbe.com', origin: 'https://www.carasigbe.com', lang: 'fr', name: 'CarAsigbe', countryCode: 'TG' },
  { key: 'carguinee', domain: 'carguinee.com', origin: 'https://www.carguinee.com', lang: 'fr', name: 'CarGuinee', countryCode: 'GN' },
  { key: 'carkugura', domain: 'carkugura.com', origin: 'https://www.carkugura.com', lang: 'fr', name: 'CarKugura', countryCode: 'BI' },
  { key: 'fiarakodia', domain: 'fiarakodia.com', origin: 'https://www.fiarakodia.com', lang: 'fr', name: 'Fiarakodia', countryCode: 'MG' },
  { key: 'mobili', domain: 'mobili.ml', origin: 'https://www.mobili.ml', lang: 'fr', name: 'Mobili', countryCode: 'ML' },
  { key: 'carisoko', domain: 'carisoko.com', origin: 'https://www.carisoko.com', lang: 'en', name: 'CarIsoko', countryCode: 'RW' },
  { key: 'voituresci', domain: 'voitures.ci', origin: 'https://voitures.ci', lang: 'fr', name: 'Voitures.ci', countryCode: 'CI' },
  { key: 'carghana', domain: 'carghana.com', origin: 'https://www.carghana.com', lang: 'en', name: 'CarGhana', countryCode: 'GH' },
  { key: 'carsierraleone', domain: 'carsierraleone.com', origin: 'https://www.carsierraleone.com', lang: 'en', name: 'CarSierraLeone', countryCode: 'SL' },
  { key: 'carniger', domain: 'carniger.com', origin: 'https://www.carniger.com', lang: 'fr', name: 'CarNiger', countryCode: 'NE' },
  { key: 'carcameroun', domain: 'carcameroun.com', origin: 'https://www.carcameroun.com', lang: 'fr', name: 'CarCameroun', countryCode: 'CM' },
  { key: 'caryange', domain: 'caryange.com', origin: 'https://www.caryange.com', lang: 'en', name: 'CarYange', countryCode: 'NA' },
];

function freezeSite(def) {
  const siteId = `${ACCOUNT_REF_PREFIX}${def.key}`;
  return Object.freeze({
    ...def,
    siteId,
    accountRef: siteId,
    hostnames: Object.freeze([def.domain, `www.${def.domain}`]),
    signInUrl: `${def.origin}/${def.lang}/users/sign_in?type=email`,
    signUpUrl: `${def.origin}/${def.lang}/users/sign_up?type=email`,
    passwordResetUrl: `${def.origin}/${def.lang}/users/password/new`,
    dashboardUrl: `${def.origin}/${def.lang}/dashboard`,
    homeUrl: `${def.origin}/${def.lang}`,
  });
}

export const SITES = Object.freeze(Object.fromEntries(SITE_DEFS.map((def) => [def.key, freezeSite(def)])));
export const SITE_IDS = Object.freeze(Object.keys(SITES));
export const ALL_SITE_IDS = SITE_IDS;

export function getSiteConfig(key) {
  if (typeof key !== 'string') return null;
  const normalized = key.trim().toLowerCase();
  if (normalized === 'voitures.ci') return SITES.voituresci;
  return SITES[normalized] ?? null;
}

export function siteKeyForHost(hostname) {
  if (typeof hostname !== 'string') return null;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  for (const id of SITE_IDS) {
    if (SITES[id].hostnames.includes(host)) return id;
  }
  return null;
}
