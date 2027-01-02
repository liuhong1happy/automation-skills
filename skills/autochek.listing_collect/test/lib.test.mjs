import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  ParamError,
  SITES,
  applyDetailToItem,
  buildAutochekResult,
  extractNextData,
  inferRelationType,
  isChallengeHtml,
  normalizeParams,
  parseAutochekNextData,
  parseAutochekUrl,
  parsePostedAt,
  parsePriceText,
  parseProductJsonLd,
  parseVehicleFields,
  toAutochekItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const page1Json = JSON.parse(fixture('autochek_ng_page1.json'));
const detailHtml = fixture('autochek_detail.html');

function htmlWithNextData(data) {
  return `<!DOCTYPE html><html><head><title>Autochek</title></head><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
}

function makeSdk() {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }
  class AbortError extends Error {
    constructor(message = 'aborted') {
      super(message);
      this.name = 'AbortError';
      this.code = 'aborted';
    }
  }
  return {
    SkillError,
    AbortError,
    sleep: async () => {},
    abortable: (promise) => promise,
    assertPublicHttpUrl: async (url) => url,
    ensureProfileDir: () => '/tmp/autochek-profile',
    launchChrome: async () => {
      throw new SkillError('browser_launch_failed', 'chrome disabled in tests');
    },
  };
}

function makeCtx(overrides = {}) {
  return {
    sdk: makeSdk(),
    signal: undefined,
    timeoutMs: 60000,
    log() {},
    progress() {},
    ...overrides,
  };
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const out = await handler(String(url), init);
    if (out instanceof Response) return out;
    return new Response(out.body, { status: out.status ?? 200, headers: out.headers ?? { 'content-type': 'text/html' } });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('identity: id and version match the package', () => {
  assert.equal(id, 'autochek.listing_collect');
  assert.equal(version, '0.1.3');
});

test('site config covers 6 left-hand-drive countries with currencies', () => {
  assert.deepEqual(Object.keys(SITES), ['ng', 'gh', 'ci', 'sn', 'ma', 'eg']);
  assert.equal(SITES.ng.currency, 'NGN');
  assert.equal(SITES.gh.currency, 'GHS');
  assert.equal(SITES.ci.currency, 'XOF');
  assert.equal(SITES.sn.currency, 'XOF');
  assert.equal(SITES.ma.currency, 'MAD');
  assert.equal(SITES.eg.currency, 'EGP');
  assert.equal(SITES.ci.lang, 'fr');
  assert.equal(SITES.ng.defaultUrl, 'https://www.autochek.africa/ng/cars-for-sale');
  assert.equal(SITES.ng.siteId, 'autochek');
  assert.deepEqual(ALLOWED_HOSTS, ['autochek.africa', 'www.autochek.africa']);
});

test('parseAutochekUrl accepts LHD country pages and normalizes host', () => {
  const parsed = parseAutochekUrl('https://autochek.africa/ng/cars-for-sale?page_number=2');
  assert.equal(parsed.siteKey, 'ng');
  assert.equal(parsed.url, 'https://www.autochek.africa/ng/cars-for-sale?page_number=2');
  assert.equal(parseAutochekUrl('https://www.autochek.africa/gh/cars-for-sale').siteKey, 'gh');
  assert.equal(parseAutochekUrl('https://www.autochek.africa/ci/cars-for-sale').siteKey, 'ci');
});

test('parseAutochekUrl rejects other hosts, RHD countries and bad URLs', () => {
  for (const bad of [
    '',
    'not a url',
    'ftp://www.autochek.africa/ng/cars-for-sale',
    'https://evil.com/ng/cars-for-sale',
    'https://www.autochek.africa/ug/cars-for-sale',
    'https://www.autochek.africa/ke/cars-for-sale',
    'https://www.autochek.africa/cars-for-sale',
    'https://user:pass@www.autochek.africa/ng/cars-for-sale',
    'https://www.autochek.africa:8443/ng/cars-for-sale',
  ]) {
    assert.throws(() => parseAutochekUrl(bad), (err) => err instanceof ParamError && err.code === 'url_not_allowed', bad);
  }
});

test('normalizeParams defaults and clamping', () => {
  const p = normalizeParams({});
  assert.deepEqual(p.sites, ['ng', 'gh', 'ci']);
  assert.equal(p.maxItems, 20);
  assert.equal(p.maxPages, 1);
  assert.equal(p.headless, true);
  assert.equal(p.detailFallback, true);
  assert.equal(p.timeoutMs, 120000);
  assert.equal(p.accountRef, 'autochek-main');
  assert.equal(p.targets.length, 3);
  assert.equal(p.targets[0].urls[0], 'https://www.autochek.africa/ng/cars-for-sale');

  assert.equal(normalizeParams({ maxItems: 999 }).maxItems, 200);
  assert.equal(normalizeParams({ maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ maxPages: 99 }).maxPages, 20);
  assert.equal(normalizeParams({ timeoutMs: 1 }).timeoutMs, 5000);
  assert.equal(normalizeParams({ headless: false }).headless, false);
});

test('normalizeParams url/urls/sites handling', () => {
  const p = normalizeParams({ url: 'https://www.autochek.africa/gh/cars-for-sale' });
  assert.deepEqual(p.sites, ['gh']);
  assert.equal(p.targets.length, 1);

  const p2 = normalizeParams({
    url: 'https://www.autochek.africa/gh/cars-for-sale',
    urls: ['https://www.autochek.africa/gh/cars-for-sale', 'https://www.autochek.africa/ci/cars-for-sale?page_number=2'],
  });
  assert.deepEqual(p2.sites, ['gh', 'ci']);
  assert.equal(p2.targets[0].urls.length, 1);
  assert.equal(p2.targets[1].urls[0], 'https://www.autochek.africa/ci/cars-for-sale?page_number=2');

  assert.throws(
    () => normalizeParams({ sites: ['ng'], url: 'https://www.autochek.africa/gh/cars-for-sale' }),
    (err) => err.code === 'invalid_params',
  );
  assert.throws(() => normalizeParams({ sites: ['zz'] }), (err) => err.code === 'invalid_params');
  assert.throws(() => normalizeParams({ headless: 'yes' }), (err) => err.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: 'x' }), (err) => err.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ urls: Array.from({ length: 21 }, () => 'https://www.autochek.africa/ng/cars-for-sale') }),
    (err) => err.code === 'invalid_params',
  );
  assert.throws(() => normalizeParams({ url: 'https://www.autochek.africa/ug/cars-for-sale' }), (err) => err.code === 'url_not_allowed');
});

test('extractNextData handles real html, missing and corrupt payloads', () => {
  const html = htmlWithNextData(page1Json);
  const data = extractNextData(html);
  assert.equal(data.props.pageProps.cars.result.length, 3);
  assert.equal(extractNextData('<html><body>no data</body></html>'), null);
  assert.equal(extractNextData('<script id="__NEXT_DATA__">not-json</script>'), undefined);
  assert.equal(extractNextData(''), null);
});

test('parseAutochekNextData extracts cars, pagination and locale', () => {
  const payload = parseAutochekNextData(page1Json);
  assert.equal(payload.cars.length, 3);
  assert.equal(payload.total, 8435);
  assert.equal(payload.currentPage, 1);
  assert.equal(payload.pageSize, 23);
  assert.equal(payload.currency, 'NGN');
  assert.equal(payload.language, 'en');
  assert.equal(payload.countryCode, 'NG');
  assert.equal(payload.pageUrl, '/ng/cars-for-sale');
  assert.equal(parseAutochekNextData({ page: '/welcome', props: { pageProps: {} } }), null);
  assert.equal(parseAutochekNextData(null), null);
});

test('parseProductJsonLd extracts Product offer from real detail html', () => {
  const detail = parseProductJsonLd(detailHtml);
  assert.equal(detail.brand, 'Hyundai');
  assert.equal(detail.year, 2013);
  assert.equal(detail.price, 8500000);
  assert.equal(detail.currency, 'NGN');
  assert.match(detail.name, /Hyundai Sonata/);
  assert.equal(detail.url, 'https://autochek.africa/ng/cars-for-sale/hyundai/sonata/ODGh07kbm');
  assert.equal(parseProductJsonLd('<html></html>'), null);
});

test('toAutochekItem maps a real NG listing', () => {
  const car = page1Json.props.pageProps.cars.result[0];
  const item = toAutochekItem(car, SITES.ng, { pageUrl: 'https://www.autochek.africa/ng/cars-for-sale', pageCurrency: 'NGN', total: 8435 });
  assert.equal(item.site, 'autochek');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, 'https://www.autochek.africa/ng/cars-for-sale/hyundai/sonata/ODGh07kbm');
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.countryCode, 'NG');
  assert.equal(item.language, 'en');
  assert.equal(item.title, 'Hyundai Sonata');
  assert.equal(item.text, 'Hyundai Sonata\nCar is in a good condition');
  assert.equal(item.brand, 'Hyundai');
  assert.equal(item.model, 'Sonata');
  assert.equal(item.year, 2013);
  assert.equal(item.price, 8500000);
  assert.equal(item.currency, 'NGN');
  assert.equal(item.condition, 'used');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.confidence, 0.85);
  assert.equal(item.postedAt, '2026-12-30T13:37:38.636Z');
  assert.equal(item.authorName, null);
  assert.equal(item.raw.site, 'ng');
  assert.equal(item.raw.sellingCondition, 'foreign');
  assert.equal(item.raw.totalCount, 8435);
});

test('toAutochekItem maps CI listing without websiteUrl using brand/model/id URL', () => {
  const car = page1Json.props.pageProps.cars.result[2];
  const item = toAutochekItem(car, SITES.ci, { pageUrl: 'https://www.autochek.africa/ci/cars-for-sale', pageCurrency: 'XOF' });
  assert.equal(item.url, 'https://www.autochek.africa/ci/cars-for-sale/toyota/starlet/axjD1iObw');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Starlet');
  assert.equal(item.year, 2026);
  assert.equal(item.price, 10338983);
  assert.equal(item.currency, 'XOF');
  assert.equal(item.condition, 'new');
  assert.equal(item.countryCode, 'CI');
  assert.equal(item.language, 'fr');
});

test('applyDetailToItem fills missing fields without overwriting', () => {
  const partial = {
    site: 'autochek', sourceType: 'listing', url: null, evidenceUrl: null,
    title: 'Hyundai Sonata', brand: null, model: null, year: null, price: null, currency: null,
    raw: { resolvedFromDetail: false },
  };
  const detail = parseProductJsonLd(detailHtml);
  const filled = applyDetailToItem(partial, detail);
  assert.equal(filled.brand, 'Hyundai');
  assert.equal(filled.year, 2013);
  assert.equal(filled.price, 8500000);
  assert.equal(filled.currency, 'NGN');
  assert.equal(filled.url, 'https://www.autochek.africa/ng/cars-for-sale/hyundai/sonata/ODGh07kbm');
  assert.equal(filled.raw.resolvedFromDetail, true);
  assert.equal(filled.title, 'Hyundai Sonata');
});

test('parsePriceText handles numeric, currency strings and junk', () => {
  assert.deepEqual(parsePriceText(8500000, { defaultCurrency: 'NGN' }), { amount: 8500000, currency: 'NGN' });
  assert.deepEqual(parsePriceText(0, { defaultCurrency: 'NGN' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('₦8,500,000', { defaultCurrency: 'NGN' }), { amount: 8500000, currency: 'NGN' });
  assert.deepEqual(parsePriceText('10.3 million CFA', { defaultCurrency: 'XOF' }), { amount: 10300000, currency: 'XOF' });
  assert.deepEqual(parsePriceText('Contact seller', { defaultCurrency: 'NGN' }), { amount: null, currency: null });
});

test('parseVehicleFields / parsePostedAt / relation / condition helpers', () => {
  assert.deepEqual(parseVehicleFields('2013 Hyundai Sonata foreign used'), { brand: 'Hyundai', model: 'Sonata', year: 2013 });
  assert.equal(parseVehicleFields('TOYOTA Camry').brand, 'Toyota');
  assert.equal(parseVehicleFields('Benz E-Class 2018').brand, 'Mercedes-Benz');
  assert.equal(parsePostedAt('2026-12-30T13:37:38.636Z'), '2026-12-30T13:37:38.636Z');
  assert.equal(parsePostedAt(Date.parse('2026-12-30T13:37:38.636Z')), '2026-12-30T13:37:38.636Z');
  assert.equal(parsePostedAt(Math.floor(Date.parse('2026-12-30T13:37:38.636Z') / 1000)), '2026-12-30T13:37:38.000Z');
  assert.equal(parsePostedAt('soon'), null);
  assert.equal(inferRelationType('Looking for a Toyota Corolla under 5M').relationType, 'buy');
  assert.equal(inferRelationType('Wanted: clean Kia Rio').relationType, 'buy');
  assert.equal(inferRelationType('Bulk wholesale fleet order available').relationType, 'procurement');
  assert.equal(inferRelationType('Hyundai Sonata 2013').relationType, 'sell');
  assert.equal(isChallengeHtml('<title>Attention Required! | Cloudflare</title>'), true);
  assert.equal(isChallengeHtml('<html><body>normal</body></html>'), false);
});

test('buildAutochekResult shape', () => {
  const empty = buildAutochekResult({ items: [], perSite: [] });
  assert.deepEqual(empty, { site: 'autochek', items: [], count: 0, perSite: [] });
  const built = buildAutochekResult({
    items: [{ site: 'autochek' }],
    perSite: [{ siteKey: 'ng', countryCode: 'NG', language: 'en', currency: 'NGN', url: 'u', count: 1, totalCount: 8435, status: 'ok' }],
  });
  assert.equal(built.count, 1);
  assert.equal(built.perSite[0].count, 1);
  assert.equal(built.perSite[0].totalCount, 8435);
});

test('execute rejects disallowed URL and bad params before any network call', async () => {
  const ctx = makeCtx();
  await withFetch(async () => { throw new Error('should not fetch'); }, async (calls) => {
    await assert.rejects(
      () => execute({ params: { url: 'https://evil.com/ng/cars-for-sale' }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'url_not_allowed',
    );
    await assert.rejects(
      () => execute({ params: { sites: ['zz'] }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'invalid_params',
    );
    assert.equal(calls.length, 0);
  });
});

test('execute collects NG page via HTTP fetch and respects maxItems', async () => {
  const ctx = makeCtx();
  const html = htmlWithNextData(page1Json);
  await withFetch(async () => ({ body: html }), async (calls) => {
    const out = await execute({ params: { sites: ['ng'], maxItems: 2 }, ctx });
    assert.equal(out.site, 'autochek');
    assert.equal(out.count, 2);
    assert.equal(out.items.length, 2);
    assert.equal(out.items[0].site, 'autochek');
    assert.equal(out.perSite.length, 1);
    assert.equal(out.perSite[0].status, 'ok');
    assert.equal(out.perSite[0].count, 2);
    assert.equal(out.perSite[0].totalCount, 8435);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://www.autochek.africa/ng/cars-for-sale');
  });
});

test('execute paginates with page_number and stops when no new items', async () => {
  const ctx = makeCtx();
  const page1 = htmlWithNextData(page1Json);
  const page2Json = {
    ...page1Json,
    props: { pageProps: { ...page1Json.props.pageProps, cars: { ...page1Json.props.pageProps.cars, pagination: { total: 8435, currentPage: 2, pageSize: 23 } } } },
  };
  await withFetch(async (url) => ({ body: url.includes('page_number=2') ? htmlWithNextData(page2Json) : page1 }), async (calls) => {
    const out = await execute({ params: { sites: ['ng'], maxItems: 50, maxPages: 3 }, ctx });
    assert.equal(out.count, 3);
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /page_number=2/);
  });
});

test('execute returns count=0 for a valid empty result page', async () => {
  const ctx = makeCtx();
  const emptyJson = {
    ...page1Json,
    props: { pageProps: { ...page1Json.props.pageProps, cars: { result: [], pagination: { total: 0, currentPage: 1, pageSize: 23 } } } },
  };
  await withFetch(async () => ({ body: htmlWithNextData(emptyJson) }), async () => {
    const out = await execute({ params: { sites: ['ng'] }, ctx });
    assert.equal(out.count, 0);
    assert.equal(out.items.length, 0);
    assert.equal(out.perSite[0].status, 'ok');
  });
});

test('execute raises selector_timeout on changed layout and /welcome redirect', async () => {
  const ctx = makeCtx();
  await withFetch(async () => ({ body: '<html><body>totally different page</body></html>' }), async () => {
    await assert.rejects(
      () => execute({ params: { sites: ['ng'] }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'selector_timeout',
    );
  });
  const welcome = JSON.parse(fixture('autochek_welcome.json'));
  await withFetch(async () => ({ body: htmlWithNextData(welcome) }), async () => {
    await assert.rejects(
      () => execute({ params: { sites: ['sn'] }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'selector_timeout' && /welcome/.test(err.message),
    );
  });
});

test('execute maps HTTP 429 to rate_limited', async () => {
  const ctx = makeCtx();
  await withFetch(async () => ({ status: 429, body: 'slow down' }), async () => {
    await assert.rejects(
      () => execute({ params: { sites: ['ng'] }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'rate_limited',
    );
  });
});

test('execute detailFallback fills fields from Product JSON-LD when list lacks them', async () => {
  const ctx = makeCtx();
  const missingCar = {
    id: 'ODGh07kbm', title: 'Hyundai Sonata', year: null, sellingCondition: null,
    marketplacePrice: 0, websiteUrl: 'https://autochek.africa/ng/cars-for-sale/hyundai/sonata/ODGh07kbm',
    marketplaceVisibleDate: null, summary: null,
  };
  const pageJson = {
    ...page1Json,
    props: { pageProps: { ...page1Json.props.pageProps, cars: { result: [missingCar], pagination: { total: 1, currentPage: 1, pageSize: 23 } } } },
  };
  await withFetch(async (url) => {
    if (url.includes('/cars-for-sale/hyundai/sonata/ODGh07kbm')) return { body: detailHtml };
    return { body: htmlWithNextData(pageJson) };
  }, async (calls) => {
    const out = await execute({ params: { sites: ['ng'] }, ctx });
    assert.equal(out.count, 1);
    assert.equal(out.items[0].price, 8500000);
    assert.equal(out.items[0].currency, 'NGN');
    assert.equal(out.items[0].brand, 'Hyundai');
    assert.equal(out.items[0].year, 2013);
    assert.equal(calls.length, 2);
  });
});
