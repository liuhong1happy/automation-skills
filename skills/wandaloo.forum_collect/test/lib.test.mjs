import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  ParamError,
  classifyWanted,
  decodeHtmlEntities,
  forumPageNumber,
  forumPageUrl,
  normalizeForumUrl,
  normalizeParams,
  parseForumPage,
  parseFrenchDate,
  parseVehicleFields,
  stripTags,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const fixture = readFileSync(new URL('./fixtures/forum_page5.html', import.meta.url), 'utf8');

function makeSdk() {
  class SkillError extends Error {
    constructor(code, message) { super(message); this.name = 'SkillError'; this.code = code; }
  }
  class AbortError extends Error {
    constructor(message = 'aborted') { super(message); this.name = 'AbortError'; this.code = 'aborted'; }
  }
  return {
    SkillError,
    AbortError,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    abortable: async (p) => p,
    assertPublicHttpUrl: async (url) => {
      const u = new URL(url);
      if (!u.hostname || u.protocol !== 'https:') throw new Error('bad url');
    },
  };
}

function makeCtx(fetchImpl, timeoutMs = 120000) {
  const sdk = makeSdk();
  const signal = new AbortController().signal;
  return { ctx: { sdk, signal, timeoutMs }, sdk };
}

async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    const result = await fetchImpl(String(url), init, calls.length);
    const status = result.status ?? 200;
    return {
      status,
      url: String(url),
      text: async () => result.body ?? '',
    };
  };
  try { return await fn(calls); } finally { globalThis.fetch = original; }
}

test('identity and site config', () => {
  assert.equal(id, 'wandaloo.forum_collect');
  assert.equal(version, '0.1.2');
});

test('normalizeForumUrl only allows forum pages', () => {
  assert.equal(normalizeForumUrl('https://wandaloo.com/forum/'), 'https://www.wandaloo.com/forum/');
  assert.equal(normalizeForumUrl('https://www.wandaloo.com/forum/5.html'), 'https://www.wandaloo.com/forum/5.html');
  assert.throws(() => normalizeForumUrl('https://www.wandaloo.com/occasion/'), ParamError);
  assert.throws(() => normalizeForumUrl('https://evil.com/forum/'), ParamError);
  assert.equal(normalizeForumUrl('http://www.wandaloo.com/forum/5.html'), 'https://www.wandaloo.com/forum/5.html');
  assert.equal(forumPageNumber('https://www.wandaloo.com/forum/5.html'), 5);
  assert.equal(forumPageNumber('https://www.wandaloo.com/forum/'), 1);
  assert.equal(forumPageUrl(1), 'https://www.wandaloo.com/forum/');
  assert.equal(forumPageUrl(6), 'https://www.wandaloo.com/forum/6.html');
});

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams({});
  assert.deepEqual(p.urls, ['https://www.wandaloo.com/forum/']);
  assert.equal(p.maxItems, 20);
  assert.equal(p.maxPages, 5);
  assert.equal(p.wantedOnly, true);
  assert.equal(p.headless, true);
  assert.equal(p.timeoutMs, 120000);
  const q = normalizeParams({ url: 'https://www.wandaloo.com/forum/20.html', maxItems: 999, maxPages: 0, wantedOnly: false, timeoutMs: 1 });
  assert.equal(q.urls[0], 'https://www.wandaloo.com/forum/20.html');
  assert.equal(q.maxItems, 200);
  assert.equal(q.maxPages, 1);
  assert.equal(q.wantedOnly, false);
  assert.equal(q.timeoutMs, 5000);
  assert.throws(() => normalizeParams({ urls: 'x' }), ParamError);
  assert.throws(() => normalizeParams({ wantedOnly: 'yes' }), ParamError);
});

test('HTML helpers and French dates', () => {
  assert.equal(decodeHtmlEntities('&amp; &#039; &eacute; &#x20AC;'), "& ' é €");
  assert.equal(stripTags('<div class="x">Bonjour<br>le monde</div>'), 'Bonjour le monde');
  assert.equal(parseFrenchDate('30 décembre 2026'), '2026-12-30T00:00:00.000Z');
  assert.equal(parseFrenchDate('1 février 2025'), '2025-02-01T00:00:00.000Z');
  assert.equal(parseFrenchDate('not a date'), null);
  const fields = parseVehicleFields('MAZDA CX-5 occasion 2019');
  assert.equal(fields.brand, 'Mazda');
  assert.equal(fields.model, 'CX-5');
  assert.equal(fields.year, 2019);
});

test('classifyWanted detects buy and procurement but not ordinary reviews', () => {
  assert.equal(classifyWanted('Bonjour, je souhaiterais avoir vos avis et conseils pour l\'achat d\'une première voiture').relationType, 'buy');
  assert.equal(classifyWanted('Je cherche une Toyota Corolla diesel à Casablanca').relationType, 'buy');
  assert.equal(classifyWanted('Bonjour, je souhaite acheter une voiture automatique').relationType, 'buy');
  assert.equal(classifyWanted('Bonjour, on cherche une flotte de 20 voitures, commande en gros').relationType, 'procurement');
  assert.equal(classifyWanted('Franchement, une voiture qui démarre vers 18 000 $ en Chine...').relationType, 'sell');
});

test('parseForumPage parses real Wandaloo comment HTML', () => {
  const page = parseForumPage(fixture, { pageUrl: 'https://www.wandaloo.com/forum/5.html', pageNumber: 5 });
  assert.equal(page.blocked, false);
  assert.equal(page.hasCommentList, true);
  assert.equal(page.comments.length, 2);
  const wanted = page.comments.find((c) => c.wanted);
  assert.ok(wanted);
  assert.equal(wanted.item.site, 'wandaloo');
  assert.equal(wanted.item.sourceType, 'forum_post');
  assert.equal(wanted.item.countryCode, 'MA');
  assert.equal(wanted.item.language, 'fr');
  assert.equal(wanted.item.relationType, 'buy');
  assert.match(wanted.item.text, /souhaiterais/);
  assert.equal(wanted.item.postedAt, '2026-12-14T00:00:00.000Z');
  assert.ok(wanted.item.raw.commentId);
  assert.ok(wanted.item.raw.vehicleContext);
  assert.equal(wanted.item.raw.pageNumber, 5);
});

test('execute returns wanted posts only by default and supports all comments', async () => {
  await withFetch(async () => ({ body: fixture }), async (calls) => {
    const { ctx } = makeCtx();
    const out = await execute({ params: { maxItems: 10, maxPages: 3 }, ctx });
    assert.equal(out.site, 'wandaloo');
    assert.equal(out.count, 1);
    assert.equal(out.pagesFetched, 1);
    assert.equal(out.scannedComments, 2);
    assert.equal(out.items[0].relationType, 'buy');
    assert.equal(calls[0], 'https://www.wandaloo.com/forum/');
  });
  await withFetch(async () => ({ body: fixture }), async () => {
    const { ctx } = makeCtx();
    const out = await execute({ params: { maxItems: 10, wantedOnly: false, maxPages: 1 }, ctx });
    assert.equal(out.count, 2);
  });
});

test('execute maps blocked pages, 429, bad HTML and non-forum structures', async () => {
  const { ctx } = makeCtx();
  await withFetch(async () => ({ body: '<html><title>Big sales</title><body>no</body></html>' }), async () => {
    await assert.rejects(() => execute({ params: {}, ctx }), (e) => e.name === 'SkillError' && e.code === 'selector_timeout');
  });
  await withFetch(async () => ({ status: 429, body: 'slow' }), async () => {
    await assert.rejects(() => execute({ params: {}, ctx }), (e) => e.name === 'SkillError' && e.code === 'rate_limited');
  });
  await withFetch(async () => ({ status: 403, body: 'blocked' }), async () => {
    await assert.rejects(() => execute({ params: {}, ctx }), (e) => e.name === 'SkillError' && e.code === 'need_human');
  });
  await withFetch(async () => ({ body: '<html><title>Just a moment...</title><body>Checking your browser</body></html>' }), async () => {
    await assert.rejects(() => execute({ params: {}, ctx }), (e) => e.name === 'SkillError' && e.code === 'need_human');
  });
});
