import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  ParamError,
  SITE,
  buildMekinaApiUrl,
  buildMekinaPageUrl,
  buildMekinaResult,
  extractMekinaPage,
  inferRelationType,
  normalizeParams,
  parseMekinaUrl,
  parsePostedAt,
  parsePriceText,
  parseVehicleFields,
  toMekinaItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const page1Json = JSON.parse(fixture('mekina_page1.json'));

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
    ensureProfileDir: () => '/tmp/mekina-profile',
    launchChrome: async () => {
      throw new SkillError('browser_launch_failed', 'chrome disabled in tests');
    },
  };
}

function makeCtx(overrides = {}) {
  return { sdk: makeSdk(), signal: undefined, timeoutMs: 60000, log() {}, progress() {}, ...overrides };
}

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const out = await handler(String(url), init);
    if (out instanceof Response) return out;
    return new Response(out.body, {
      status: out.status ?? 200,
      headers: out.headers ?? { 'content-type': 'application/json' },
    });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('identity: id and version match the package', () => {
  assert.equal(id, 'mekina.listing_collect');
  assert.equal(version, '0.1.5');
});

test('site config for Ethiopia', () => {
  assert.equal(SITE.site, 'mekina');
  assert.equal(SITE.countryCode, 'ET');
  assert.equal(SITE.currency, 'ETB');
  assert.equal(SITE.language, 'en');
  assert.equal(SITE.defaultApiUrl, 'https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default');
  assert.equal(SITE.defaultPageUrl, 'https://www.mekina.net/cars/search');
});

test('parseMekinaUrl accepts API and search pages, converts to API URL', () => {
  const api = parseMekinaUrl('https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default');
  assert.equal(api.apiUrl, 'https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default');
  const page = parseMekinaUrl('https://mekina.net/cars/search?brand=toyota&page=2');
  assert.equal(page.apiUrl, 'https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default&brand=toyota');
  for (const bad of [
    '',
    'not a url',
    'ftp://www.mekina.net/api/cars/search',
    'https://evil.com/api/cars/search',
    'https://www.mekina.net/api/other',
    'https://www.mekina.net/cars/123',
    'https://user:pass@www.mekina.net/api/cars/search',
    'https://www.mekina.net:8443/api/cars/search',
  ]) {
    assert.throws(() => parseMekinaUrl(bad), (err) => err instanceof ParamError && err.code === 'url_not_allowed', bad);
  }
});

test('buildMekinaApiUrl / buildMekinaPageUrl keep filters and set paging', () => {
  assert.equal(
    buildMekinaApiUrl(new URLSearchParams('brand=toyota&page=5')),
    'https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default&brand=toyota',
  );
  assert.equal(
    buildMekinaPageUrl('https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default', 3),
    'https://www.mekina.net/api/cars/search?meta=1&page=3&pageSize=20&sortBy=default',
  );
});

test('normalizeParams defaults, clamping and urls', () => {
  const p = normalizeParams({});
  assert.deepEqual(p.urls, ['https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default']);
  assert.equal(p.maxItems, 20);
  assert.equal(p.maxPages, 1);
  assert.equal(p.headless, true);
  assert.equal(p.timeoutMs, 120000);
  assert.equal(p.accountRef, 'mekina-main');

  assert.equal(normalizeParams({ maxItems: 999 }).maxItems, 200);
  assert.equal(normalizeParams({ maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ maxPages: 99 }).maxPages, 20);
  assert.equal(normalizeParams({ timeoutMs: 1 }).timeoutMs, 5000);

  const p2 = normalizeParams({
    url: 'https://www.mekina.net/api/cars/search?brand=toyota',
    urls: ['https://www.mekina.net/api/cars/search?brand=toyota', 'https://www.mekina.net/cars/search?brand=toyota'],
  });
  assert.equal(p2.urls.length, 1);
  assert.match(p2.urls[0], /brand=toyota/);
  assert.throws(() => normalizeParams({ headless: 'yes' }), (err) => err.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: 'x' }), (err) => err.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ urls: Array.from({ length: 21 }, () => 'https://www.mekina.net/api/cars/search') }),
    (err) => err.code === 'invalid_params',
  );
  assert.throws(() => normalizeParams({ url: 'https://www.mekina.net/api/other' }), (err) => err.code === 'url_not_allowed');
});

test('extractMekinaPage parses data + meta and tolerates alternate shapes', () => {
  const page = extractMekinaPage(page1Json);
  assert.equal(page.cars.length, 2);
  assert.equal(page.total, 324);
  assert.equal(page.page, 1);
  assert.equal(page.pageSize, 20);
  assert.equal(page.totalPages, 17);

  assert.equal(extractMekinaPage([{ id: 1 }]).cars.length, 1);
  assert.equal(extractMekinaPage({ cars: [{ id: 1 }], pagination: { total: 5, currentPage: 2, pageSize: 10 } }).page, 2);
  assert.equal(extractMekinaPage({ results: [], meta: { totalCount: 0 } }).total, 0);
  assert.equal(extractMekinaPage({ data: { items: [{ id: 9 }], total: 77 } }).total, 77);
  assert.equal(extractMekinaPage({ data: { items: [{ id: 9 }], total: 77 } }).cars.length, 1);
  assert.equal(extractMekinaPage({ data: { cars: [] }, meta: { total: 0 } }).cars.length, 0);
  assert.equal(extractMekinaPage({ message: 'unexpected' }), null);
  assert.equal(extractMekinaPage(null), null);
  assert.equal(extractMekinaPage('oops'), null);
});

test('toMekinaItem maps fixture item with brand/model objects', () => {
  const car = page1Json.data[0];
  const item = toMekinaItem(car, { apiUrl: SITE.defaultApiUrl, page: 1, total: 324 });
  assert.equal(item.site, 'mekina');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, 'https://www.mekina.net/cars/toyota-corolla-2015-10231');
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.countryCode, 'ET');
  assert.equal(item.language, 'en');
  assert.equal(item.title, 'Toyota Corolla 2015');
  assert.equal(item.text, 'Toyota Corolla 2015\nClean Toyota Corolla, first owner, full option.');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Corolla');
  assert.equal(item.year, 2015);
  assert.equal(item.price, 1850000);
  assert.equal(item.currency, 'ETB');
  assert.equal(item.condition, 'used');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.confidence, 0.85);
  assert.equal(item.postedAt, '2026-12-29T09:15:00.000Z');
  assert.equal(item.authorName, 'Bole Motors');
  assert.equal(item.raw.city, 'Addis Ababa');
  assert.equal(item.raw.mileage, 120000);
  assert.equal(item.raw.totalCount, 324);
});

test('toMekinaItem maps fixture item with string brand/price and epoch seconds', () => {
  const car = page1Json.data[1];
  const item = toMekinaItem(car, { apiUrl: SITE.defaultApiUrl, page: 1 });
  assert.equal(item.url, 'https://www.mekina.net/cars/hyundai-tucson-2018-10232');
  assert.equal(item.raw.slug, 'hyundai-tucson-2018-10232');
  assert.equal(item.brand, 'Hyundai');
  assert.equal(item.model, 'Tucson');
  assert.equal(item.year, 2018);
  assert.equal(item.price, 2750000);
  assert.equal(item.currency, 'ETB');
  assert.equal(item.authorName, 'Sara Tesfaye');
  assert.equal(item.postedAt, '2026-12-30T10:57:38.000Z');
  assert.equal(item.raw.city, 'Adama');
});

test('toMekinaItem handles url field, unknown price, buy relation and missing fields', () => {
  const car = {
    id: 7,
    title: 'Wanted: Toyota Vitz 2012',
    url: 'https://mekina.net/cars/toyota-vitz-7',
    price: 0,
    year: 2012,
    description: 'Looking for a clean Vitz, will pay cash.',
  };
  const item = toMekinaItem(car, { apiUrl: 'https://www.mekina.net/api/cars/search?page=1' });
  assert.equal(item.url, 'https://www.mekina.net/cars/toyota-vitz-7');
  assert.equal(item.price, null);
  assert.equal(item.currency, null);
  assert.equal(item.relationType, 'buy');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.year, 2012);
  assert.equal(item.evidenceUrl, item.url);

  const bare = toMekinaItem({ id: 8 }, { apiUrl: 'https://www.mekina.net/api/cars/search?page=1' });
  assert.equal(bare.url, null);
  assert.equal(bare.evidenceUrl, 'https://www.mekina.net/api/cars/search?page=1');
  assert.equal(bare.title, null);
  assert.equal(bare.price, null);
  assert.equal(bare.currency, null);
});

test('price, vehicle, time and relation helpers', () => {
  assert.deepEqual(parsePriceText(1850000, { defaultCurrency: 'ETB' }), { amount: 1850000, currency: 'ETB' });
  assert.deepEqual(parsePriceText(0, { defaultCurrency: 'ETB' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('2,750,000 ETB', { defaultCurrency: 'ETB' }), { amount: 2750000, currency: 'ETB' });
  assert.deepEqual(parsePriceText('1.5 million birr', { defaultCurrency: 'ETB' }), { amount: 1500000, currency: 'ETB' });
  assert.deepEqual(parsePriceText('Call for price', { defaultCurrency: 'ETB' }), { amount: null, currency: null });
  assert.deepEqual(parseVehicleFields('Toyota Corolla 2015'), { brand: 'Toyota', model: 'Corolla', year: 2015 });
  assert.equal(parsePostedAt('2026-12-29T09:15:00.000Z'), '2026-12-29T09:15:00.000Z');
  assert.equal(parsePostedAt('yesterday'), null);
  assert.equal(inferRelationType('Buying a clean Toyota Vitz').relationType, 'buy');
  assert.equal(inferRelationType('Bulk wholesale container').relationType, 'procurement');
});

test('buildMekinaResult shape', () => {
  assert.deepEqual(buildMekinaResult({ items: [] }), { site: 'mekina', items: [], count: 0, totalCount: null, pagesFetched: 0 });
  const built = buildMekinaResult({ items: [{ site: 'mekina' }], totalCount: 324, pagesFetched: 1 });
  assert.equal(built.count, 1);
  assert.equal(built.totalCount, 324);
});

test('execute rejects disallowed URL / bad params without fetching', async () => {
  const ctx = makeCtx();
  await withFetch(async () => { throw new Error('should not fetch'); }, async (calls) => {
    await assert.rejects(
      () => execute({ params: { url: 'https://evil.com/api/cars/search' }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'url_not_allowed',
    );
    await assert.rejects(
      () => execute({ params: { headless: 'nope' }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'invalid_params',
    );
    assert.equal(calls.length, 0);
  });
});

test('execute calls the public API over HTTP and paginates', async () => {
  const ctx = makeCtx();
  const pageJson = JSON.stringify(page1Json);
  await withFetch(async () => ({ body: pageJson }), async (calls) => {
    const out = await execute({ params: { maxItems: 50, maxPages: 2 }, ctx });
    assert.equal(out.site, 'mekina');
    assert.equal(out.count, 2);
    assert.equal(out.totalCount, 324);
    assert.equal(out.pagesFetched, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default');
    assert.equal(calls[1].url, 'https://www.mekina.net/api/cars/search?meta=1&page=2&pageSize=20&sortBy=default');
    assert.equal(out.items[0].site, 'mekina');
    assert.equal(out.items[0].countryCode, 'ET');
  });
});

test('execute respects maxItems and totalPages', async () => {
  const ctx = makeCtx();
  const pageJson = JSON.stringify(page1Json);
  await withFetch(async () => ({ body: pageJson }), async (calls) => {
    const out = await execute({ params: { maxItems: 1, maxPages: 5 }, ctx });
    assert.equal(out.count, 1);
    assert.equal(calls.length, 1);
  });

  const lastPage = JSON.parse(pageJson);
  lastPage.meta = { total: 2, page: 1, pageSize: 20, totalPages: 1 };
  await withFetch(async () => ({ body: JSON.stringify(lastPage) }), async (calls) => {
    const out = await execute({ params: { maxItems: 10, maxPages: 5 }, ctx });
    assert.equal(out.count, 2);
    assert.equal(calls.length, 1);
  });
});

test('execute returns count=0 for empty results', async () => {
  const ctx = makeCtx();
  const empty = { data: [], meta: { total: 0, page: 1, pageSize: 20, totalPages: 0 } };
  await withFetch(async () => ({ body: JSON.stringify(empty) }), async () => {
    const out = await execute({ params: {}, ctx });
    assert.equal(out.count, 0);
    assert.equal(out.items.length, 0);
    assert.equal(out.totalCount, 0);
    assert.equal(out.pagesFetched, 1);
  });
});

test('execute maps 429 to rate_limited and bad payloads to selector_timeout', async () => {
  const ctx = makeCtx();
  await withFetch(async () => ({ status: 429, body: 'slow down' }), async () => {
    await assert.rejects(
      () => execute({ params: {}, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'rate_limited',
    );
  });
  await withFetch(async () => ({ body: '<html><body>not json</body></html>' }), async () => {
    await assert.rejects(
      () => execute({ params: {}, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'selector_timeout',
    );
  });
  await withFetch(async () => ({ body: JSON.stringify({ message: 'changed shape' }) }), async () => {
    await assert.rejects(
      () => execute({ params: {}, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'selector_timeout',
    );
  });
});

test('execute maps Cloudflare 403 to need_human when browser fallback cannot launch', async () => {
  const ctx = makeCtx();
  const challenge = '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>blocked</body></html>';
  await withFetch(async () => ({ status: 403, body: challenge, headers: { 'content-type': 'text/html' } }), async () => {
    await assert.rejects(
      () => execute({ params: {}, ctx }),
      (err) => err.name === 'SkillError' && ['need_human', 'browser_launch_failed'].includes(err.code),
    );
  });
});

test('parses real API shape { vehicles:[{car:{id,attributes}}], total, pagination }', () => {
  const actual = {
    vehicles: [
      {
        car: {
          id: 18258,
          attributes: {
            title: 'BYD Leopard 3 Ultra',
            location: 'Addis Ababa',
            slug: 'byd-leopard-3-1798559111946',
            permalink: 'byd-leopard-3-1798559111946-18258',
            createdAt: '2026-12-29T15:45:12.012Z',
            car_publication_date: '2026-12-29T15:46:05.478Z',
            price: { price: 8770000, currency: 'ETB' },
            seller: { name: 'Level Cars', phone: '+251938716879' },
            car_ch: {
              year_made: '2025', fuel: 'Electric', transmission: 'Automatic', mileage: 0,
              brand: { data: { attributes: { name: 'BYD' } } },
              model: { data: { attributes: { name: 'Leopard' } } },
            },
          },
        },
        permalink: 'byd-leopard-3-1798559111946-18258',
      },
    ],
    total: 324,
    pagination: { page: 1, pageSize: 20, pageCount: 17 },
  };
  const page = extractMekinaPage(actual);
  assert.equal(page.cars.length, 1);
  assert.equal(page.total, 324);
  assert.equal(page.page, 1);
  assert.equal(page.pageSize, 20);
  assert.equal(page.totalPages, 17);
  const item = toMekinaItem(page.cars[0], { apiUrl: SITE.defaultApiUrl, page: 1, total: 324 });
  assert.equal(item.site, 'mekina');
  assert.equal(item.title, 'BYD Leopard 3 Ultra');
  assert.equal(item.brand, 'BYD');
  assert.equal(item.model, 'Leopard');
  assert.equal(item.year, 2025);
  assert.equal(item.price, 8770000);
  assert.equal(item.currency, 'ETB');
  assert.equal(item.countryCode, 'ET');
  assert.equal(item.url, 'https://www.mekina.net/cars/byd-leopard-3-1798559111946-18258');
  assert.equal(item.authorName, 'Level Cars');
  assert.equal(item.postedAt, '2026-12-29T15:46:05.478Z');
  assert.equal(item.raw.fuelType, 'Electric');
});
