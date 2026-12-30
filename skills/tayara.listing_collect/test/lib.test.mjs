import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  ParamError,
  SITE,
  buildTayaraResult,
  extractNextData,
  inferRelationType,
  isChallengeHtml,
  normalizeParams,
  parsePostedAt,
  parsePriceText,
  parseTayaraNextData,
  parseTayaraUrl,
  parseVehicleFields,
  toTayaraItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const page1Json = JSON.parse(fixture('tayara_page1.json'));

function htmlWithNextData(data) {
  return `<!DOCTYPE html><html><head><title>Tayara</title></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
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
    ensureProfileDir: () => '/tmp/tayara-profile',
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
    return new Response(out.body, { status: out.status ?? 200, headers: out.headers ?? { 'content-type': 'text/html' } });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('identity: id and version match the package', () => {
  assert.equal(id, 'tayara.listing_collect');
  assert.equal(version, '0.1.0');
});

test('site config for Tunisia', () => {
  assert.equal(SITE.site, 'tayara');
  assert.equal(SITE.countryCode, 'TN');
  assert.equal(SITE.currency, 'TND');
  assert.equal(SITE.language, 'fr');
  assert.equal(SITE.defaultUrl, 'https://www.tayara.tn/listing/c/vehicules/voitures/');
});

test('parseTayaraUrl allows tayara listing pages and rejects others', () => {
  const parsed = parseTayaraUrl('https://tayara.tn/listing/c/vehicules/voitures/?page=2');
  assert.equal(parsed.url, 'https://www.tayara.tn/listing/c/vehicules/voitures/?page=2');
  assert.equal(parseTayaraUrl('https://www.tayara.tn/listing?query=kia').config.site, 'tayara');
  for (const bad of [
    '',
    'not a url',
    'ftp://www.tayara.tn/listing/c/vehicules/voitures/',
    'https://evil.com/listing/c/vehicules/voitures/',
    'https://www.tayara.tn/item/6b350dae6e3f411b92148c30/',
    'https://www.tayara.tn/',
    'https://user:pass@www.tayara.tn/listing/c/vehicules/voitures/',
    'https://www.tayara.tn:8443/listing/c/vehicules/voitures/',
  ]) {
    assert.throws(() => parseTayaraUrl(bad), (err) => err instanceof ParamError && err.code === 'url_not_allowed', bad);
  }
});

test('normalizeParams defaults, clamping and url/urls', () => {
  const p = normalizeParams({});
  assert.deepEqual(p.urls, ['https://www.tayara.tn/listing/c/vehicules/voitures/']);
  assert.equal(p.maxItems, 20);
  assert.equal(p.maxPages, 1);
  assert.equal(p.headless, true);
  assert.equal(p.timeoutMs, 120000);
  assert.equal(p.accountRef, 'tayara-main');

  assert.equal(normalizeParams({ maxItems: 999 }).maxItems, 200);
  assert.equal(normalizeParams({ maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ maxPages: 99 }).maxPages, 20);
  assert.equal(normalizeParams({ timeoutMs: 1 }).timeoutMs, 5000);

  const p2 = normalizeParams({
    url: 'https://www.tayara.tn/listing/c/vehicules/voitures/?page=1',
    urls: ['https://www.tayara.tn/listing/c/vehicules/voitures/?page=1', 'https://www.tayara.tn/listing/c/vehicules/voitures/?query=dacia'],
  });
  assert.equal(p2.urls.length, 2);
  assert.throws(() => normalizeParams({ headless: 1 }), (err) => err.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: 'x' }), (err) => err.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ urls: Array.from({ length: 21 }, () => 'https://www.tayara.tn/listing/c/vehicules/voitures/') }),
    (err) => err.code === 'invalid_params',
  );
  assert.throws(() => normalizeParams({ url: 'https://www.tayara.tn/item/abc/' }), (err) => err.code === 'url_not_allowed');
});

test('extractNextData and parseTayaraNextData on real payload', () => {
  const data = extractNextData(htmlWithNextData(page1Json));
  const payload = parseTayaraNextData(data);
  assert.equal(payload.hits.length, 4);
  assert.equal(payload.totalHits, 6062);
  assert.equal(payload.pageNum, 1);
  assert.equal(payload.offset, 0);
  assert.equal(parseTayaraNextData({ props: { pageProps: {} } }), null);
  assert.equal(parseTayaraNextData(null), null);
  assert.equal(extractNextData('<html></html>'), null);
  assert.equal(extractNextData('<script id="__NEXT_DATA__">{bad</script>'), undefined);
});

test('toTayaraItem maps a real listing to the unified signal', () => {
  const hit = page1Json.props.pageProps.searchedListingsAction.newHits[0];
  const item = toTayaraItem(hit, { pageUrl: 'https://www.tayara.tn/listing/c/vehicules/voitures/', totalHits: 6062 });
  assert.equal(item.site, 'tayara');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, 'https://www.tayara.tn/item/6b350dae6e3f411b92148c30/');
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.countryCode, 'TN');
  assert.equal(item.language, 'fr');
  assert.equal(item.title, 'Dacia sandero essence+gas');
  assert.equal(item.text, 'Dacia sandero essence+gas\nA vendre dacia sandero tres propre telphone 97883078');
  assert.equal(item.brand, 'Dacia');
  assert.equal(item.model, 'sandero essence+gas');
  assert.equal(item.year, null);
  assert.equal(item.price, 44800);
  assert.equal(item.currency, 'TND');
  assert.equal(item.authorName, 'Publinet Ons');
  assert.equal(item.authorUrl, null);
  assert.equal(item.postedAt, '2026-12-30T13:57:02.000Z');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.confidence, 0.8);
  assert.equal(item.raw.governorate, 'Sousse');
  assert.equal(item.raw.delegation, 'Khzema');
  assert.equal(item.raw.totalHits, 6062);
});

test('toTayaraItem keeps numeric price as-is, maps 0 to null, extracts year', () => {
  const hits = page1Json.props.pageProps.searchedListingsAction.newHits;
  const cheap = toTayaraItem(hits[1]);
  assert.equal(cheap.price, 19.5);
  assert.equal(cheap.currency, 'TND');
  assert.equal(cheap.brand, 'Audi');

  const free = toTayaraItem(hits[2]);
  assert.equal(free.price, null);
  assert.equal(free.currency, null);
  assert.equal(free.brand, 'Seat');
  assert.equal(free.model, 'Ibiza');

  const kia = toTayaraItem(hits[3]);
  assert.equal(kia.brand, 'Kia');
  assert.equal(kia.model, 'rio');
  assert.equal(kia.year, 2017);
  assert.equal(kia.price, 35600);
});

test('price, vehicle, time, condition and relation helpers', () => {
  assert.deepEqual(parsePriceText(44800, { defaultCurrency: 'TND' }), { amount: 44800, currency: 'TND' });
  assert.deepEqual(parsePriceText(0, { defaultCurrency: 'TND' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('44 800 DT', { defaultCurrency: 'TND' }), { amount: 44800, currency: 'TND' });
  assert.deepEqual(parsePriceText('Négociable', { defaultCurrency: 'TND' }), { amount: null, currency: null });
  assert.equal(parseVehicleFields('Peugeot 301').brand, 'Peugeot');
  assert.equal(parseVehicleFields('Peugeot 301').year, null);
  assert.equal(parsePostedAt('2026-12-30T13:57:02.000Z'), '2026-12-30T13:57:02.000Z');
  assert.equal(parsePostedAt('hier'), null);
  assert.equal(inferRelationType('Je cherche une voiture occasion').relationType, 'buy');
  assert.equal(inferRelationType('Achat en gros de véhicules').relationType, 'procurement');
  assert.equal(inferRelationType('Une voiture TOYOTA C-HR').relationType, 'sell');
  assert.equal(isChallengeHtml('<title>Just a moment...</title>'), true);
  assert.equal(isChallengeHtml('<html>ok</html>'), false);
});

test('buildTayaraResult shape', () => {
  assert.deepEqual(buildTayaraResult({ items: [] }), { site: 'tayara', items: [], count: 0, totalCount: null, pagesFetched: 0 });
  const built = buildTayaraResult({ items: [{ site: 'tayara' }], totalCount: 6062, pagesFetched: 1 });
  assert.equal(built.count, 1);
  assert.equal(built.totalCount, 6062);
  assert.equal(built.pagesFetched, 1);
});

test('execute rejects disallowed URL / bad params without fetching', async () => {
  const ctx = makeCtx();
  await withFetch(async () => { throw new Error('should not fetch'); }, async (calls) => {
    await assert.rejects(
      () => execute({ params: { url: 'https://evil.com/listing/c/vehicules/voitures/' }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'url_not_allowed',
    );
    await assert.rejects(
      () => execute({ params: { maxPages: 'x', headless: 'y' }, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'invalid_params',
    );
    assert.equal(calls.length, 0);
  });
});

test('execute collects page and paginates with ?page=N', async () => {
  const ctx = makeCtx();
  const html = htmlWithNextData(page1Json);
  await withFetch(async () => ({ body: html }), async (calls) => {
    const out = await execute({ params: { maxItems: 50, maxPages: 2 }, ctx });
    assert.equal(out.site, 'tayara');
    assert.equal(out.count, 4);
    assert.equal(out.totalCount, 6062);
    assert.equal(out.pagesFetched, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://www.tayara.tn/listing/c/vehicules/voitures/');
    assert.match(calls[1].url, /\?page=2$/);
  });
});

test('execute respects maxItems and stops on new page without new ids', async () => {
  const ctx = makeCtx();
  const html = htmlWithNextData(page1Json);
  await withFetch(async () => ({ body: html }), async (calls) => {
    const out = await execute({ params: { maxItems: 2, maxPages: 5 }, ctx });
    assert.equal(out.count, 2);
    assert.equal(calls.length, 1);
  });
});

test('execute returns count=0 for a valid empty result page', async () => {
  const ctx = makeCtx();
  const empty = {
    ...page1Json,
    props: { pageProps: { searchedListingsAction: { newHits: [], totalHitsCount: 0, pageNum: 1, offset: 0 } } },
  };
  await withFetch(async () => ({ body: htmlWithNextData(empty) }), async () => {
    const out = await execute({ params: { maxItems: 10 }, ctx });
    assert.equal(out.count, 0);
    assert.equal(out.items.length, 0);
    assert.equal(out.totalCount, 0);
  });
});

test('execute raises selector_timeout on changed layout and rate_limited on 429', async () => {
  const ctx = makeCtx();
  await withFetch(async () => ({ body: '<html><body>changed</body></html>' }), async () => {
    await assert.rejects(
      () => execute({ params: {}, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'selector_timeout',
    );
  });
  await withFetch(async () => ({ status: 429, body: 'slow' }), async () => {
    await assert.rejects(
      () => execute({ params: {}, ctx }),
      (err) => err.name === 'SkillError' && err.code === 'rate_limited',
    );
  });
});
