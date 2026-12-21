import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  ParamError,
  SITE_IDS,
  SITES,
  buildAfricarResult,
  getSiteConfig,
  inferRelationType,
  isAllowedAfricarHost,
  mergeDetailIntoCard,
  normalizeParams,
  parseAfricarUrl,
  parsePriceText,
  parseVehicleFields,
  siteKeyForHost,
  toAfricarItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

test('identity: id and version match the package', () => {
  assert.equal(id, 'africar.listing_collect');
  assert.equal(version, '0.2.0');
});

test('site config table covers all sixteen left-hand-drive country sites', () => {
  assert.deepEqual([...SITE_IDS], ['cargambia', 'carliberia', 'angolacar', 'carisowo', 'carmunu', 'carsugu', 'carsuq', 'cargebeya', 'gaadhi', 'carasigbe', 'carguinee', 'carkugura', 'fiarakodia', 'mobili', 'carisoko', 'voituresci']);
  assert.equal(SITES.cargambia.domain, 'cargambia.com');
  assert.equal(SITES.cargambia.lang, 'en');
  assert.equal(SITES.cargambia.currency, 'GMD');
  assert.equal(SITES.cargambia.countryCode, 'GM');
  assert.equal(SITES.cargambia.siteId, 'africar-cargambia');
  assert.equal(SITES.cargambia.accountRef, 'africar-cargambia');
  assert.equal(SITES.cargambia.defaultUrl, 'https://www.cargambia.com/en');

  assert.equal(SITES.carliberia.currency, 'LRD');
  assert.equal(SITES.carliberia.countryCode, 'LR');
  assert.equal(SITES.angolacar.lang, 'pt');
  assert.equal(SITES.angolacar.currency, 'AOA');
  assert.equal(SITES.angolacar.countryCode, 'AO');
  assert.equal(SITES.carisowo.lang, 'fr');
  assert.equal(SITES.carisowo.currency, 'XOF');
  assert.equal(SITES.carisowo.countryCode, 'BJ');
  assert.equal(SITES.carmunu.currency, 'XAF');
  assert.equal(SITES.carmunu.countryCode, 'CG');
  assert.equal(SITES.carmunu.siteId, 'africar-carmunu');
  assert.equal(SITES.carsugu.currency, 'XOF');
  assert.equal(SITES.carsugu.countryCode, 'BF');
  assert.equal(SITES.carsuq.currency, 'XAF');
  assert.equal(SITES.carsuq.countryCode, 'TD');
  assert.equal(SITES.cargebeya.currency, 'ETB');
  assert.equal(SITES.gaadhi.currency, 'USD');
  assert.equal(SITES.guinee, undefined);
  assert.equal(SITES.carguinee.currency, 'GNF');
  assert.equal(SITES.carkugura.currency, 'BIF');
  assert.equal(SITES.fiarakodia.currency, 'MGA');
  assert.equal(SITES.mobili.countryCode, 'ML');
  assert.equal(SITES.carisoko.currency, 'RWF');
  assert.equal(SITES.voituresci.domain, 'voitures.ci');
  assert.equal(SITES.voituresci.hostnames.includes('voitures.ci'), true);
  assert.equal(getSiteConfig('CARGAMBIA').key, 'cargambia');
  assert.equal(getSiteConfig('unknown'), null);
});

test('allowed hosts only cover the five official domains', () => {
  for (const host of ALLOWED_HOSTS) {
    assert.equal(isAllowedAfricarHost(host), true, host);
  }
  assert.equal(siteKeyForHost('www.cargambia.com'), 'cargambia');
  assert.equal(siteKeyForHost('carmunu.com'), 'carmunu');
  for (const host of ['evil.com', 'cargambia.com.evil.com', 'sub.cargambia.com', 'jiji.ng']) {
    assert.equal(isAllowedAfricarHost(host), false, host);
  }
});

test('parseAfricarUrl validates host/protocol/credentials and maps site', () => {
  const parsed = parseAfricarUrl('https://www.angolacar.com/pt/buy-cars?page=2');
  assert.equal(parsed.siteKey, 'angolacar');
  assert.equal(parsed.config.currency, 'AOA');
  assert.equal(parsed.url, 'https://www.angolacar.com/pt/buy-cars?page=2');

  assert.equal(parseAfricarUrl('https://carisowo.com/fr').siteKey, 'carisowo');

  for (const raw of [
    'https://evil.example/en',
    'https://www.cargambia.com.evil.example/en',
    'ftp://www.cargambia.com/en',
    'https://user:pass@www.cargambia.com/en',
    'https://www.cargambia.com:8443/en',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseAfricarUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('normalizeParams defaults to all sixteen sites with per-site profiles', () => {
  const defaults = normalizeParams({});
  assert.deepEqual(defaults.sites, [...SITE_IDS]);
  assert.equal(defaults.targets.length, 16);
  assert.equal(defaults.targets[0].siteId, 'africar-cargambia');
  assert.equal(defaults.targets[0].accountRef, 'africar-cargambia');
  assert.deepEqual(defaults.targets[0].urls, ['https://www.cargambia.com/en']);
  assert.equal(defaults.maxItemsPerSite, 20);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 240000);
  assert.equal(defaults.includeDetails, false);
  assert.equal(defaults.maxDetailsPerSite, 10);
});

test('normalizeParams clamps ranges and validates sites/urls', () => {
  const p = normalizeParams({
    sites: ['cargambia', 'carisowo'],
    maxItemsPerSite: 99,
    maxDetailsPerSite: 999,
    timeoutMs: 1,
    headless: false,
  });
  assert.deepEqual(p.sites, ['cargambia', 'carisowo']);
  assert.equal(p.maxItemsPerSite, 50);
  assert.equal(p.maxDetailsPerSite, 50);
  assert.equal(p.timeoutMs, 5000);
  assert.equal(p.headless, false);
  assert.equal(normalizeParams({ maxItemsPerSite: 0 }).maxItemsPerSite, 1);
  assert.equal(normalizeParams({ maxDetailsPerSite: -3 }).maxDetailsPerSite, 0);

  assert.throws(() => normalizeParams({ sites: ['nope'] }), (error) => error.code === 'invalid_params');
  assert.deepEqual(normalizeParams({ sites: 'cargambia,carliberia' }).sites, ['cargambia', 'carliberia']);
  assert.throws(() => normalizeParams({ headless: 'yes' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ includeDetails: 'yes' }), (error) => error.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ urls: 'https://www.cargambia.com/en' }),
    (error) => error.code === 'invalid_params',
  );
});

test('normalizeParams urls[] overrides defaults and scopes sites', () => {
  const urlsOnly = normalizeParams({
    urls: ['https://www.cargambia.com/en/ads/ad-toyota-rav4-banjul-3195', 'https://carmunu.com/en/ads/ad-kia-1'],
  });
  assert.deepEqual(urlsOnly.sites, ['cargambia', 'carmunu']);
  assert.equal(urlsOnly.targets.length, 2);
  assert.deepEqual(urlsOnly.targets[0].urls, ['https://www.cargambia.com/en/ads/ad-toyota-rav4-banjul-3195']);

  const explicit = normalizeParams({
    sites: ['cargambia'],
    urls: ['https://www.cargambia.com/en/buy-car-Toyota'],
  });
  assert.deepEqual(explicit.targets[0].urls, ['https://www.cargambia.com/en/buy-car-Toyota']);

  assert.throws(
    () => normalizeParams({ sites: ['cargambia'], urls: ['https://www.carmunu.com/en'] }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ urls: ['https://evil.example/en'] }),
    (error) => error.code === 'url_not_allowed',
  );
});

test('price parsing supports each site currency', () => {
  assert.deepEqual(parsePriceText('GMD 1,637,000', { defaultCurrency: 'GMD' }), { amount: 1637000, currency: 'GMD' });
  assert.deepEqual(parsePriceText('LRD 2,500,000', { defaultCurrency: 'LRD' }), { amount: 2500000, currency: 'LRD' });
  assert.deepEqual(parsePriceText('Kz 15.000.000', { defaultCurrency: 'AOA' }), { amount: 15000000, currency: 'AOA' });
  assert.deepEqual(parsePriceText('12 500 000 FCFA', { defaultCurrency: 'XOF' }), { amount: 12500000, currency: 'XOF' });
  assert.deepEqual(parsePriceText('12 500 000 FCFA', { defaultCurrency: 'XAF' }), { amount: 12500000, currency: 'XAF' });
  assert.deepEqual(parsePriceText('1,200,000', { defaultCurrency: 'XAF' }), { amount: 1200000, currency: 'XAF' });
  assert.deepEqual(parsePriceText('Birr 2,600,000', { defaultCurrency: 'ETB' }), { amount: 2600000, currency: 'ETB' });
  assert.deepEqual(parsePriceText('GNF 350 000 000', { defaultCurrency: 'GNF' }), { amount: 350000000, currency: 'GNF' });
  assert.deepEqual(parsePriceText('BIF 48 000 000', { defaultCurrency: 'BIF' }), { amount: 48000000, currency: 'BIF' });
  assert.deepEqual(parsePriceText('MGA 34 637 866', { defaultCurrency: 'MGA' }), { amount: 34637866, currency: 'MGA' });
  assert.deepEqual(parsePriceText('CFA 400 000', { defaultCurrency: 'XOF' }), { amount: 400000, currency: 'XOF' });
  assert.deepEqual(parsePriceText('US$ 12,000', { defaultCurrency: 'GMD' }), { amount: 12000, currency: 'USD' });
  assert.deepEqual(parsePriceText('Negotiable', { defaultCurrency: 'GMD' }), { amount: null, currency: 'GMD' });
  assert.deepEqual(parsePriceText('', { defaultCurrency: 'GMD' }), { amount: null, currency: null });
});

test('relation inference detects wanted/recherche/achat/procura buying ads', () => {
  assert.equal(inferRelationType('2023 Toyota Land Cruiser').relationType, 'sell');
  assert.equal(inferRelationType('Wanted: Toyota RAV4 2021').relationType, 'buy');
  assert.equal(inferRelationType('Recherche Toyota Corolla 2018').relationType, 'buy');
  assert.equal(inferRelationType('Achat véhicule Toyota Hilux').relationType, 'buy');
  assert.equal(inferRelationType('Procura-se Toyota Hilux 2019').relationType, 'buy');
  assert.equal(inferRelationType('Buying used Honda CR-V').relationType, 'buy');
  assert.equal(inferRelationType('We need 10 units Toyota Corolla, wholesale').relationType, 'procurement');
});

test('vehicle parsing from card titles', () => {
  assert.deepEqual(parseVehicleFields('2023 Toyota Land Cruiser'), {
    brand: 'Toyota',
    model: 'Land Cruiser',
    year: 2023,
  });
  assert.deepEqual(parseVehicleFields('2022 Toyota RAV4'), {
    brand: 'Toyota',
    model: 'RAV4',
    year: 2022,
  });
  assert.deepEqual(parseVehicleFields('Suzuki Jimny'), {
    brand: 'Suzuki',
    model: 'Jimny',
    year: null,
  });
});

test('toAfricarItem maps unified fields per site', () => {
  const config = SITES.cargambia;
  const item = toAfricarItem({
    url: 'https://www.cargambia.com/en/ads/ad-toyota-rav4-banjul-banjul-3195',
    title: '2022 Toyota RAV4',
    priceText: 'GMD 745,000',
    city: 'Banjul',
    sellerName: 'Ada Motors',
    postedAt: 'December 11',
  }, config);
  assert.equal(item.site, 'africar-cargambia');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, 'https://www.cargambia.com/en/ads/ad-toyota-rav4-banjul-banjul-3195');
  assert.equal(item.countryCode, 'GM');
  assert.equal(item.language, 'en');
  assert.equal(item.authorName, 'Ada Motors');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'RAV4');
  assert.equal(item.year, 2022);
  assert.equal(item.price, 745000);
  assert.equal(item.currency, 'GMD');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.raw.city, 'Banjul');
  assert.equal(item.raw.site, 'cargambia');

  const wanted = toAfricarItem({
    url: 'https://www.carisowo.com/fr/ads/ad-x-1',
    title: 'Recherche Toyota Corolla 2018',
    priceText: '12 500 000 FCFA',
  }, SITES.carisowo);
  assert.equal(wanted.site, 'africar-carisowo');
  assert.equal(wanted.language, 'fr');
  assert.equal(wanted.countryCode, 'BJ');
  assert.equal(wanted.relationType, 'buy');
  assert.equal(wanted.price, 12500000);
  assert.equal(wanted.currency, 'XOF');

  // 非本征域名链接不采纳。
  const offsite = toAfricarItem({
    url: 'https://evil.example/en/ads/ad-1',
    title: 'Toyota Camry',
  }, config);
  assert.equal(offsite.url, null);
});

test('mergeDetailIntoCard fills missing fields from detail page', () => {
  const merged = mergeDetailIntoCard(
    { title: 'Toyota RAV4', priceText: 'GMD 745,000', description: null },
    { description: 'Clean used car', condition: 'used', city: 'Banjul', sellerName: 'Ada' },
  );
  assert.equal(merged.description, 'Clean used car');
  assert.equal(merged.condition, 'used');
  assert.equal(merged.city, 'Banjul');
  assert.equal(merged.sellerName, 'Ada');
  assert.equal(merged.priceText, 'GMD 745,000');
});

test('buildAfricarResult returns per-site summary and count', () => {
  const item = toAfricarItem({ url: 'https://www.cargambia.com/en/ads/ad-x-1', title: '2015 Toyota Camry' }, SITES.cargambia);
  const result = buildAfricarResult({
    items: [item],
    perSite: [
      { site: 'africar-cargambia', siteKey: 'cargambia', domain: 'cargambia.com', countryCode: 'GM', language: 'en', currency: 'GMD', url: SITES.cargambia.defaultUrl, count: 1, status: 'ok' },
      { site: 'africar-carmunu', siteKey: 'carmunu', domain: 'carmunu.com', countryCode: 'CG', language: 'en', currency: 'XAF', url: SITES.carmunu.defaultUrl, count: 0, status: 'error', error: { code: 'need_human', message: 'challenge' } },
    ],
  });
  assert.equal(result.site, 'africar');
  assert.equal(result.count, 1);
  assert.equal(result.perSite.length, 2);
  assert.equal(result.perSite[1].error.code, 'need_human');

  const empty = buildAfricarResult({ items: [], perSite: [] });
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.items, []);
});

test('execute rejects disallowed urls before launching Chrome', async () => {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  let launched = false;
  const sdk = {
    SkillError,
    AbortError: class AbortError extends Error {},
    assertPublicHttpUrl: async () => {},
    ensureProfileDir: () => '/tmp/profile',
    launchChrome: async () => {
      launched = true;
      throw new Error('must not launch');
    },
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
  };
  await assert.rejects(
    execute({
      params: { urls: ['https://evil.example/en'] },
      ctx: { sdk, signal: new AbortController().signal, log() {}, progress() {} },
    }),
    (error) => error.code === 'url_not_allowed',
  );
  assert.equal(launched, false);
});
