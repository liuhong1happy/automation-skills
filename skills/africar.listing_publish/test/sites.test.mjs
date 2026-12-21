import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SITES,
  SITE_IDS,
  buildSiteUrls,
  isAllowedSiteHost,
  resolveSiteConfig,
  siteIds,
} from '../src/sites.mjs';
import { InputError } from '../src/errors.mjs';
import { id, version } from '../src/skill.mjs';

const codeIs = (code) => (error) => error instanceof InputError && error.code === code;

test('identity: id and version match the package', () => {
  assert.equal(id, 'africar.listing_publish');
  assert.equal(version, '0.3.1');
});

test('21 个 AfriCar / CarYange 站点全部登记，且顺序稳定', () => {
  assert.deepEqual(siteIds(), [
    'cargambia',
    'carliberia',
    'angolacar',
    'carisowo',
    'carmunu',
    'carsugu',
    'carsuq',
    'cargebeya',
    'gaadhi',
    'carasigbe',
    'carguinee',
    'carkugura',
    'fiarakodia',
    'mobili',
    'carisoko',
    'voituresci',
    'carghana',
    'carsierraleone',
    'carniger',
    'carcameroun',
    'caryange',
  ]);
  assert.equal(SITE_IDS.length, 21);
  assert.equal(Object.keys(SITES).length, 21);
});

test('站点解析：域名 / 语言 / 本币与文档一致', () => {
  const expected = {
    cargambia: { host: 'www.cargambia.com', lang: 'en', currency: 'GMD' },
    carliberia: { host: 'www.carliberia.com', lang: 'en', currency: 'LRD' },
    angolacar: { host: 'www.angolacar.com', lang: 'pt', currency: 'AOA' },
    carisowo: { host: 'www.carisowo.com', lang: 'fr', currency: 'XOF' },
    carmunu: { host: 'www.carmunu.com', lang: 'en', currency: 'XAF' },
  };
  for (const [key, want] of Object.entries(expected)) {
    const config = resolveSiteConfig(key);
    assert.equal(config.site, key);
    assert.equal(config.hostname, want.host);
    assert.equal(config.lang, want.lang);
    assert.equal(config.currency, want.currency);
    assert.equal(config.origin, `https://${want.host}`);
    assert.equal(config.accountRef, `africar-${key}`);
  }
});

test('价格区间：Gambia / Munu 是实测值，其余是估算并标记', () => {
  const gambia = resolveSiteConfig('cargambia');
  assert.equal(gambia.priceMin, 5539);
  assert.equal(gambia.priceMax, 16619577);
  assert.equal(gambia.priceRangeVerified, true);

  const munu = resolveSiteConfig('carmunu');
  assert.equal(munu.priceMin, 66934);
  assert.equal(munu.priceMax, 200803212);
  assert.equal(munu.priceRangeVerified, true);

  for (const key of ['carliberia', 'angolacar', 'carisowo']) {
    const config = resolveSiteConfig(key);
    assert.equal(config.priceRangeVerified, false, `${key} should be estimated`);
    assert.ok(config.priceMin >= 1);
    assert.ok(config.priceMax > 1000000, `${key} max should be in local-currency millions`);
  }

  for (const config of Object.values(SITES)) {
    assert.ok(Number.isInteger(config.priceMin) && config.priceMin > 0);
    assert.ok(Number.isInteger(config.priceMax));
    assert.ok(config.priceMax > config.priceMin, `${config.site} min < max`);
  }
});

test('城市列表：默认城市在列表内，文档点名的城市都在', () => {
  assert.equal(resolveSiteConfig('cargambia').defaultCity, 'Banjul');
  assert.equal(resolveSiteConfig('carliberia').defaultCity, 'Monrovia');
  assert.equal(resolveSiteConfig('angolacar').defaultCity, 'Luanda');
  assert.equal(resolveSiteConfig('carisowo').defaultCity, 'Cotonou');
  assert.equal(resolveSiteConfig('carmunu').defaultCity, 'Brazzaville');

  for (const config of Object.values(SITES)) {
    assert.ok(config.cities.includes(config.defaultCity), `${config.site} default city listed`);
    assert.ok(config.cities.length >= 5);
  }
  assert.ok(resolveSiteConfig('cargambia').cities.includes('Serekunda'));
  assert.ok(resolveSiteConfig('cargambia').cities.includes('Bakau'));
  assert.ok(resolveSiteConfig('carmunu').cities.includes('Pointe-Noire'));
  assert.ok(resolveSiteConfig('carmunu').cities.includes('Dolisie'));
});

test('site 参数大小写不敏感，未知/空值报 invalid_params', () => {
  assert.equal(resolveSiteConfig(' CarGambia ').site, 'cargambia');
  for (const bad of ['autosandcartalk', 'drccars', '', '   ', null, 42]) {
    assert.throws(() => resolveSiteConfig(bad), codeIs('invalid_params'), `reject ${bad}`);
  }
});

test('主机白名单：只允许该站的 www 与裸域，防子域/后缀欺骗', () => {
  const config = resolveSiteConfig('cargambia');
  assert.equal(isAllowedSiteHost(config, 'www.cargambia.com'), true);
  assert.equal(isAllowedSiteHost(config, 'cargambia.com'), true);
  assert.equal(isAllowedSiteHost(config, 'WWW.CARGAMBIA.COM'), true);
  for (const bad of [
    'evil.cargambia.com',
    'cargambia.com.evil.test',
    'carliberia.com',
    'cargambia.co',
    '',
    null,
  ]) {
    assert.equal(isAllowedSiteHost(config, bad), false, `reject host ${bad}`);
  }
});

test('站点 URL：dashboard / ads/new / vehicle_listings / congratulation', () => {
  const gambia = buildSiteUrls(resolveSiteConfig('cargambia'));
  assert.equal(gambia.base, 'https://www.cargambia.com/en');
  assert.equal(gambia.dashboard, 'https://www.cargambia.com/en/dashboard');
  assert.equal(gambia.form, 'https://www.cargambia.com/en/ads/new');
  assert.equal(
    gambia.publicListing('3159'),
    'https://www.cargambia.com/en/vehicle_listings/3159',
  );
  assert.equal(
    gambia.congratulation('3159'),
    'https://www.cargambia.com/en/congratulation?id=3159',
  );

  assert.equal(
    buildSiteUrls(resolveSiteConfig('angolacar')).form,
    'https://www.angolacar.com/pt/ads/new',
  );
  assert.equal(
    buildSiteUrls(resolveSiteConfig('carisowo')).dashboard,
    'https://www.carisowo.com/fr/dashboard',
  );
  // CarMunu 的 /en 与 /fr 同 id 都可访问；skill 统一用配置里的 /en。
  assert.equal(
    buildSiteUrls(resolveSiteConfig('carmunu')).publicListing('9470'),
    'https://www.carmunu.com/en/vehicle_listings/9470',
  );
});
