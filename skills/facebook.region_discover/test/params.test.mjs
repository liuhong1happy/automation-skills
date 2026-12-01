import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  MAX_CANDIDATES_LIMIT,
  MAX_SEARCHES,
  TARGET_TYPES,
  buildQueries,
  buildResult,
  findTerm,
  inferCandidateType,
  languagesForCountry,
  matchPackedKeywords,
  normalizeCandidate,
  normalizeParams,
  parseGroupUrl,
  parseIdentityUrl,
  parseMemberCount,
  parseSearchUrl,
} from '../src/params.mjs';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

/* ------------------------------------------------------------------ */
/* 查询词生成                                                           */
/* ------------------------------------------------------------------ */

test('buildQueries: English country generates pages/people/group queries with city', () => {
  const queries = buildQueries({ countries: ['NG'], cities: ['Lagos'] });
  assert.equal(queries.length, 10);

  const first = queries[0];
  assert.equal(first.target, 'pages');
  assert.equal(first.term, 'car dealer');
  assert.equal(first.query, 'car dealer Lagos');
  assert.equal(first.url, 'https://www.facebook.com/search/pages/?q=car%20dealer%20Lagos');
  assert.equal(first.countryCode, 'NG');
  assert.equal(first.city, 'Lagos');
  assert.equal(first.language, 'en');
  assert.equal(first.groupId, null);

  assert.equal(queries[1].target, 'people');
  assert.equal(queries[1].term, 'auto dealer');
  assert.equal(queries[2].target, 'groups');
  assert.equal(queries[2].term, 'car dealers');
  assert.equal(queries[2].url, 'https://www.facebook.com/search/groups/?q=car%20dealers%20Lagos');
});

test('buildQueries: picks the French pack for Côte d’Ivoire', () => {
  const queries = buildQueries({ countries: ['CI'], cities: ['Abidjan'] });
  assert.equal(queries[0].language, 'fr');
  assert.equal(queries[0].term, 'concessionnaire automobile');
  assert.equal(queries[0].query, 'concessionnaire automobile Abidjan');
  assert.equal(
    queries[0].url,
    'https://www.facebook.com/search/pages/?q=concessionnaire%20automobile%20Abidjan',
  );
});

test('buildQueries: multilingual country emits both language packs in order', () => {
  assert.deepEqual(languagesForCountry('KZ'), ['ru', 'kk']);
  const queries = buildQueries({ countries: ['KZ'], cities: ['Almaty'] });
  assert.equal(queries[0].language, 'ru');
  assert.equal(queries[0].term, 'автодилер');
  assert.equal(queries[3].language, 'kk');
  assert.equal(queries[3].term, 'автокөлік дилері');
  assert.equal(queries[3].target, 'pages');
});

test('buildQueries: missing cities uses the English country name without inventing a city', () => {
  const queries = buildQueries({ countries: ['NG'] });
  assert.equal(queries[0].query, 'car dealer Nigeria');
  assert.equal(queries[0].city, null);
});

test('buildQueries: same query text across countries is deduped, first country wins', () => {
  const queries = buildQueries({ countries: ['NG', 'GH'], cities: ['Lagos'] });
  assert.equal(queries.length, 10);
  assert.equal(queries.every((query) => query.countryCode !== 'GH'), true);
});

test('buildQueries: user keywords take the primary slots', () => {
  const queries = buildQueries({
    countries: ['NG'],
    cities: ['Lagos'],
    keywords: ['Toyota Hilux', 'car importer'],
  });
  assert.equal(queries[0].target, 'pages');
  assert.equal(queries[0].term, 'Toyota Hilux');
  assert.equal(queries[1].target, 'people');
  assert.equal(queries[1].term, 'car importer');
  assert.equal(queries[2].target, 'groups');
  assert.equal(queries[2].term, 'Toyota Hilux');
});

test('buildQueries: explicit groups are searched first and skip generic group search', () => {
  const queries = buildQueries({
    countries: ['NG'],
    groups: ['https://www.facebook.com/groups/123456'],
    keywords: ['Toyota'],
  });
  assert.equal(queries[0].target, 'group');
  assert.equal(queries[0].groupId, '123456');
  assert.equal(
    queries[0].url,
    'https://www.facebook.com/groups/123456/search/?q=Toyota',
  );
  assert.equal(queries[0].countryCode, 'NG');
  assert.equal(queries.some((query) => query.target === 'groups'), false);
  assert.ok(queries.some((query) => query.target === 'pages'));
});

test('buildQueries: groups-only plan needs no country and rotates keywords', () => {
  const queries = buildQueries({
    groups: [
      'https://www.facebook.com/groups/111',
      'https://www.facebook.com/groups/222',
    ],
    keywords: ['Toyota', 'Honda'],
  });
  assert.equal(queries.length, 2);
  assert.equal(queries[0].target, 'group');
  assert.equal(queries[0].groupId, '111');
  assert.equal(queries[0].term, 'Toyota');
  assert.equal(queries[1].groupId, '222');
  assert.equal(queries[1].term, 'Honda');
  assert.equal(queries[0].countryCode, null);
  assert.equal(queries[0].language, 'en');
});

test('buildQueries: plan is capped at MAX_SEARCHES without duplicate keys', () => {
  const countries = ['NG', 'GH', 'ZA', 'ZM', 'BW'];
  const cities = Array.from({ length: 10 }, (_, index) => `City ${index + 1}`);
  const queries = buildQueries({ countries, cities });
  assert.equal(queries.length, MAX_SEARCHES);
  const keys = new Set(
    queries.map((query) => `${query.target}|${query.groupId ?? ''}|${query.query.toLowerCase()}`),
  );
  assert.equal(keys.size, queries.length);
});

test('buildQueries: non-Latin queries are percent-encoded', () => {
  const queries = buildQueries({ countries: ['EG'], cities: ['Cairo'] });
  assert.equal(queries[0].term, 'معرض سيارات');
  assert.equal(queries[0].url.includes(' '), false);
  assert.match(queries[0].url, /^https:\/\/www\.facebook\.com\/search\/pages\/\?q=/);
});

/* ------------------------------------------------------------------ */
/* 搜索 URL 解析                                                        */
/* ------------------------------------------------------------------ */

test('parseSearchUrl: canonicalizes pages/people/groups searches', () => {
  assert.deepEqual(
    parseSearchUrl('https://www.facebook.com/search/pages/?q=car%20dealer%20Lagos'),
    {
      target: 'pages',
      query: 'car dealer Lagos',
      url: 'https://www.facebook.com/search/pages/?q=car%20dealer%20Lagos',
      groupId: null,
    },
  );
  assert.deepEqual(
    parseSearchUrl('https://m.facebook.com/search/people?q=Toyota'),
    {
      target: 'people',
      query: 'Toyota',
      url: 'https://www.facebook.com/search/people/?q=Toyota',
      groupId: null,
    },
  );
  assert.equal(
    parseSearchUrl('https://facebook.com/search/groups/?q=car%20dealers').target,
    'groups',
  );
});

test('parseSearchUrl: parses in-group search URLs', () => {
  assert.deepEqual(
    parseSearchUrl('https://www.facebook.com/groups/123456/search/?q=car%20dealer'),
    {
      target: 'group',
      query: 'car dealer',
      url: 'https://www.facebook.com/groups/123456/search/?q=car%20dealer',
      groupId: '123456',
    },
  );
});

test('parseSearchUrl: rejects wrong paths, hosts, protocols and empty queries', () => {
  expectInputError(() => parseSearchUrl('http://www.facebook.com/search/pages/?q=x'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://evil.com/search/pages/?q=x'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://www.facebook.com/search/pages/extra/?q=x'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://www.facebook.com/search/?q=x'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://www.facebook.com/search/pages/'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://www.facebook.com/search/pages/?q='), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://www.facebook.com:8443/search/pages/?q=x'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://u:p@www.facebook.com/search/pages/?q=x'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://www.facebook.com/groups/feed/search/?q=x'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://www.facebook.com/marketplace/?q=x'), 'url_not_allowed');
  expectInputError(() => parseSearchUrl('https://www.facebook.com/search/pages/?q=' + 'x'.repeat(201)), 'url_not_allowed');
});

test('parseSearchUrl: missing/invalid input is invalid_params', () => {
  expectInputError(() => parseSearchUrl(undefined), 'invalid_params');
  expectInputError(() => parseSearchUrl('   '), 'invalid_params');
  expectInputError(() => parseSearchUrl(42), 'invalid_params');
});

test('parseGroupUrl: canonicalizes group URLs and rejects non-group paths', () => {
  assert.deepEqual(parseGroupUrl('https://www.facebook.com/groups/123456/'), {
    groupId: '123456',
    groupUrl: 'https://www.facebook.com/groups/123456',
  });
  assert.deepEqual(parseGroupUrl('https://m.facebook.com/groups/My_Group.01?ref=bookmarks'), {
    groupId: 'My_Group.01',
    groupUrl: 'https://www.facebook.com/groups/My_Group.01',
  });
  expectInputError(() => parseGroupUrl('https://www.facebook.com/share/g/AbCd'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/123/members'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/feed'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('http://www.facebook.com/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://evil.com/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl(undefined), 'invalid_params');
});

/* ------------------------------------------------------------------ */
/* 身份链接解析                                                         */
/* ------------------------------------------------------------------ */

test('parseIdentityUrl: profiles, people paths and groups', () => {
  assert.deepEqual(parseIdentityUrl('https://www.facebook.com/profile.php?id=1000012345'), {
    kind: 'profile',
    uid: '1000012345',
    url: 'https://www.facebook.com/profile.php?id=1000012345',
  });
  assert.deepEqual(
    parseIdentityUrl('https://www.facebook.com/people/John-Autos/1000012345/'),
    {
      kind: 'profile',
      uid: '1000012345',
      url: 'https://www.facebook.com/profile.php?id=1000012345',
    },
  );
  assert.deepEqual(parseIdentityUrl('https://www.facebook.com/groups/123456/'), {
    kind: 'group',
    uid: '123456',
    url: 'https://www.facebook.com/groups/123456',
  });
  assert.equal(parseIdentityUrl('https://www.facebook.com/profile.php?id=123&sk=about'), null);
});

test('parseIdentityUrl: single-segment slugs depend on the search hint', () => {
  assert.deepEqual(parseIdentityUrl('https://www.facebook.com/ABC-Motors', 'pages'), {
    kind: 'page',
    uid: 'ABC-Motors',
    url: 'https://www.facebook.com/ABC-Motors',
  });
  assert.deepEqual(parseIdentityUrl('https://www.facebook.com/john.autos', 'people'), {
    kind: 'profile',
    uid: 'john.autos',
    url: 'https://www.facebook.com/john.autos',
  });
  assert.equal(parseIdentityUrl('https://www.facebook.com/john.autos', 'groups'), null);
});

test('parseIdentityUrl: rejects reserved, post, external and malformed links', () => {
  assert.equal(parseIdentityUrl('https://www.facebook.com/marketplace'), null);
  assert.equal(parseIdentityUrl('https://www.facebook.com/john.autos/posts/123456'), null);
  assert.equal(parseIdentityUrl('https://evil.com/john.autos'), null);
  assert.equal(parseIdentityUrl('https://www.facebook.com/photo.php?fbid=123'), null);
  assert.equal(parseIdentityUrl('javascript:alert(1)'), null);
  assert.equal(parseIdentityUrl(undefined), null);
});

test('parseIdentityUrl: follows /l.php redirect targets', () => {
  const href = `https://www.facebook.com/l.php?u=${encodeURIComponent('https://www.facebook.com/john.autos')}`;
  assert.deepEqual(parseIdentityUrl(href, 'people'), {
    kind: 'profile',
    uid: 'john.autos',
    url: 'https://www.facebook.com/john.autos',
  });
});

/* ------------------------------------------------------------------ */
/* 候选归一                                                             */
/* ------------------------------------------------------------------ */

test('normalizeCandidate: profile URL and missing signals stay null', () => {
  const candidate = normalizeCandidate(
    { profileUrl: 'https://www.facebook.com/profile.php?id=1000012345', name: 'John Autos' },
    {
      target: 'people',
      countryCode: 'ng',
      city: ' Lagos ',
      evidenceUrl: 'https://www.facebook.com/search/people/?q=auto%20dealer%20Lagos',
      source: 'query',
    },
  );
  assert.equal(candidate.uid, '1000012345');
  assert.equal(candidate.name, 'John Autos');
  assert.equal(candidate.profileUrl, 'https://www.facebook.com/profile.php?id=1000012345');
  assert.equal(candidate.pageUrl, null);
  assert.equal(candidate.candidateType, 'unknown');
  assert.equal(candidate.countryCode, 'NG');
  assert.equal(candidate.city, 'Lagos');
  assert.deepEqual(candidate.matchedKeywords, []);
  assert.equal(candidate.source, 'query');
  assert.equal(candidate.confidence, 0.7);
});

test('normalizeCandidate: infers dealer / importer from visible text', () => {
  const dealer = normalizeCandidate(
    { pageUrl: 'https://www.facebook.com/lagosautodealer', name: 'Lagos Auto Dealer' },
    { target: 'pages', countryCode: 'NG', city: 'Lagos' },
  );
  assert.equal(dealer.candidateType, 'dealer');
  assert.equal(dealer.uid, 'lagosautodealer');
  assert.equal(dealer.pageUrl, 'https://www.facebook.com/lagosautodealer');
  assert.equal(dealer.profileUrl, null);
  assert.deepEqual(dealer.matchedKeywords, ['auto dealer']);
  assert.equal(dealer.confidence, 0.9);

  const importer = normalizeCandidate(
    { name: 'Car Importer Ltd' },
    { target: 'people' },
  );
  assert.equal(importer.candidateType, 'importer');
  assert.deepEqual(importer.matchedKeywords, ['car importer']);
});

test('normalizeCandidate: group URL wins over text and stores group in pageUrl', () => {
  const candidate = normalizeCandidate(
    { groupUrl: 'https://www.facebook.com/groups/123456', name: 'Cars for Sale Lagos' },
    {
      target: 'groups',
      evidenceUrl: 'https://www.facebook.com/search/groups/?q=cars%20for%20sale%20Lagos',
    },
  );
  assert.equal(candidate.uid, '123456');
  assert.equal(candidate.profileUrl, null);
  assert.equal(candidate.pageUrl, 'https://www.facebook.com/groups/123456');
  assert.equal(candidate.candidateType, 'group');
  assert.deepEqual(candidate.matchedKeywords, ['cars for sale']);
  assert.equal(candidate.confidence, 0.8);
});

test('normalizeCandidate: href-only candidates still resolve identity', () => {
  const page = normalizeCandidate({ href: 'https://www.facebook.com/ABC-Motors' }, { target: 'pages' });
  assert.equal(page.name, null);
  assert.equal(page.uid, 'ABC-Motors');
  assert.equal(page.pageUrl, 'https://www.facebook.com/ABC-Motors');
  assert.equal(page.candidateType, 'unknown');

  const person = normalizeCandidate({ href: 'https://www.facebook.com/john.autos' }, { target: 'people' });
  assert.equal(person.profileUrl, 'https://www.facebook.com/john.autos');
  assert.equal(person.pageUrl, null);
});

test('normalizeCandidate: empty candidates are dropped, name-only candidates kept', () => {
  assert.equal(normalizeCandidate({}), null);
  assert.equal(normalizeCandidate(null), null);

  const nameOnly = normalizeCandidate({ name: 'ABC Motors' });
  assert.equal(nameOnly.uid, null);
  assert.equal(nameOnly.profileUrl, null);
  assert.equal(nameOnly.pageUrl, null);
  assert.equal(nameOnly.candidateType, 'unknown');
  assert.equal(nameOnly.confidence, 0.15);
});

test('normalizeCandidate: matchedKeywords only contains visible terms and caps at 10', () => {
  const keywords = [
    'car dealer', 'auto dealer', 'cars for sale', 'used cars', 'car showroom',
    'car importer', 'vehicle importer', 'import cars', 'car import', 'car dealers',
    'auto trading', 'vendeur de voitures',
  ];
  const candidate = normalizeCandidate(
    {
      name: keywords.slice(0, 4).join(' '),
      text: keywords.slice(4).join(' '),
      matchedKeywords: keywords,
    },
    { target: 'pages', keywords: ['not-present-term'] },
  );
  assert.equal(candidate.matchedKeywords.length, 10);
  assert.equal(candidate.matchedKeywords.includes('not-present-term'), false);
});

test('normalizeCandidate: explicit valid type is kept; invalid type is ignored', () => {
  assert.equal(
    normalizeCandidate({ name: 'ABC', candidateType: 'importer' }).candidateType,
    'importer',
  );
  assert.equal(
    normalizeCandidate({ name: 'ABC', candidateType: 'wheelbarrow' }).candidateType,
    'unknown',
  );
  assert.equal(
    normalizeCandidate({ name: 'Car Dealers in Lagos' }, { target: 'groups' }).candidateType,
    'group',
  );
});

test('normalizeCandidate: source, country validation, evidence URL and confidence clamp', () => {
  const candidate = normalizeCandidate(
    {
      name: 'Car Dealer Auto Dealer Cars for Sale Used Cars Car Showroom',
      profileUrl: 'https://www.facebook.com/profile.php?id=1000012345',
      evidenceUrl: 'https://evil.com/not-facebook',
    },
    {
      target: 'people',
      source: 'group',
      countryCode: 'Nigeria',
      city: 'Lagos',
    },
  );
  assert.equal(candidate.source, 'group');
  assert.equal(candidate.countryCode, null);
  assert.equal(candidate.city, 'Lagos');
  assert.equal(candidate.evidenceUrl, null);
  assert.equal(candidate.candidateType, 'dealer');
  assert.equal(candidate.confidence, 0.99);
});

/* ------------------------------------------------------------------ */
/* 结果整形                                                             */
/* ------------------------------------------------------------------ */

function makeCandidate(overrides = {}) {
  return {
    uid: 'u1',
    name: 'A',
    profileUrl: 'https://www.facebook.com/profile.php?id=1000001',
    pageUrl: null,
    candidateType: 'dealer',
    countryCode: 'NG',
    city: null,
    matchedKeywords: [],
    evidenceUrl: null,
    source: 'query',
    confidence: 0.5,
    ...overrides,
  };
}

test('buildResult: fixed output shape and derived count', () => {
  const result = buildResult({
    countries: ['NG'],
    cities: ['Lagos'],
    maxCandidates: 100,
    searched: 2,
    groupsScanned: 1,
    candidates: [makeCandidate()],
    skipped: [{ stage: 'search', target: 'hash', reason: 'search_empty' }],
    tookMs: 1234,
  });
  assert.deepEqual(Object.keys(result), [
    'site', 'countries', 'cities', 'maxCandidates', 'searched', 'groupsScanned',
    'candidates', 'candidateCount', 'candidateUrls', 'skipped', 'tookMs',
  ]);
  assert.equal(result.site, 'facebook.com');
  assert.equal(result.candidateCount, 1);
  assert.equal(result.searched, 2);
  assert.equal(result.groupsScanned, 1);
  assert.deepEqual(result.candidateUrls, ['https://www.facebook.com/profile.php?id=1000001']);
});

test('buildResult: dedupes by identity URL and merges keywords, keeping higher confidence', () => {
  const result = buildResult({
    candidates: [
      makeCandidate({ name: 'Old Name', confidence: 0.5, matchedKeywords: ['car dealer'] }),
      makeCandidate({ name: 'New Name', confidence: 0.8, matchedKeywords: ['used cars'] }),
    ],
  });
  assert.equal(result.candidateCount, 1);
  const kept = result.candidates[0];
  assert.equal(kept.name, 'New Name');
  assert.equal(kept.confidence, 0.8);
  assert.deepEqual(kept.matchedKeywords, ['car dealer', 'used cars']);
});

test('buildResult: sorts by confidence desc, then name asc with null last', () => {
  const result = buildResult({
    candidates: [
      makeCandidate({ uid: 'low', name: 'Alpha', profileUrl: 'https://www.facebook.com/a1', confidence: 0.5 }),
      makeCandidate({ uid: 'high', name: 'Beta', profileUrl: 'https://www.facebook.com/b1', confidence: 0.9 }),
      makeCandidate({ uid: 'mid', name: 'Gamma', profileUrl: 'https://www.facebook.com/c1', confidence: 0.7 }),
      makeCandidate({ uid: 'nameless', name: null, profileUrl: 'https://www.facebook.com/d1', confidence: 0.7 }),
    ],
  });
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.uid),
    ['high', 'mid', 'nameless', 'low'],
  );
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.name),
    ['Beta', 'Gamma', null, 'Alpha'],
  );
});

test('buildResult: respects maxCandidates and clamps to the hard limit', () => {
  const candidates = Array.from({ length: 5 }, (_, index) => makeCandidate({
    uid: `u${index}`,
    profileUrl: `https://www.facebook.com/profile.php?id=100000${index}`,
    confidence: 0.9 - index * 0.1,
  }));
  const result = buildResult({ candidates, maxCandidates: 2 });
  assert.equal(result.candidateCount, 2);
  assert.equal(result.maxCandidates, 2);

  const clamped = buildResult({ candidates, maxCandidates: 999 });
  assert.equal(clamped.maxCandidates, MAX_CANDIDATES_LIMIT);
});

test('buildResult: normalizes raw candidates and drops empty ones', () => {
  const result = buildResult({
    candidates: [
      { profileUrl: 'https://www.facebook.com/lagosautodealer', name: 'Lagos Auto Dealer' },
      {},
      null,
    ],
  });
  assert.equal(result.candidateCount, 1);
  assert.equal(result.candidates[0].candidateType, 'dealer');
});

test('buildResult: skipped entries are deduped, sorted and capped at 200', () => {
  const skipped = [
    { stage: 'search', target: 'b', reason: 'search_empty' },
    { stage: 'search', target: 'b', reason: 'search_empty' },
    { stage: 'group', target: 'a', reason: 'search_unavailable' },
    { stage: 'search', target: 'a', reason: 'search_failed' },
  ];
  const result = buildResult({ skipped });
  assert.deepEqual(result.skipped.map((entry) => `${entry.stage}|${entry.target}`), [
    'group|a', 'search|a', 'search|b',
  ]);

  const many = Array.from({ length: 250 }, (_, index) => ({
    stage: 'search',
    target: `hash-${index}`,
    reason: 'search_empty',
  }));
  assert.equal(buildResult({ skipped: many }).skipped.length, 200);
});

test('buildResult: negative counters become zero', () => {
  const result = buildResult({ searched: -3, groupsScanned: -1, tookMs: -5 });
  assert.equal(result.searched, 0);
  assert.equal(result.groupsScanned, 0);
  assert.equal(result.tookMs, 0);
});

/* ------------------------------------------------------------------ */
/* candidateUrls（pipeline 交接给 facebook.market_scan）                */
/* ------------------------------------------------------------------ */

test('buildResult: candidateUrls is an empty array without candidates', () => {
  assert.deepEqual(buildResult({}).candidateUrls, []);
  assert.deepEqual(buildResult({ candidates: [] }).candidateUrls, []);
});

test('buildResult: candidateUrls keeps dealer/importer profiles in confidence order', () => {
  const result = buildResult({
    candidates: [
      makeCandidate({ uid: 'low', profileUrl: 'https://www.facebook.com/profile.php?id=3', confidence: 0.4 }),
      makeCandidate({ uid: 'high', profileUrl: 'https://www.facebook.com/profile.php?id=1', confidence: 0.9, candidateType: 'importer' }),
      makeCandidate({ uid: 'mid', profileUrl: 'https://www.facebook.com/profile.php?id=2', confidence: 0.6 }),
    ],
  });
  assert.deepEqual(result.candidateUrls, [
    'https://www.facebook.com/profile.php?id=1',
    'https://www.facebook.com/profile.php?id=2',
    'https://www.facebook.com/profile.php?id=3',
  ]);
});

test('buildResult: group/unknown and page-only candidates stay out of candidateUrls', () => {
  const result = buildResult({
    candidates: [
      makeCandidate({ uid: 'g1', candidateType: 'group', profileUrl: 'https://www.facebook.com/profile.php?id=7' }),
      makeCandidate({ uid: 'u1', candidateType: 'unknown', profileUrl: 'https://www.facebook.com/profile.php?id=8' }),
      makeCandidate({ uid: 'p1', candidateType: 'dealer', profileUrl: null, pageUrl: 'https://www.facebook.com/lagosautodealer' }),
      makeCandidate({ uid: 'ok', candidateType: 'dealer', profileUrl: 'https://www.facebook.com/profile.php?id=9' }),
    ],
  });
  assert.deepEqual(result.candidateUrls, ['https://www.facebook.com/profile.php?id=9']);
});

test('buildResult: candidateUrls dedupes repeated profile URLs', () => {
  const result = buildResult({
    candidates: [
      makeCandidate({ uid: 'a', name: 'A', profileUrl: 'https://www.facebook.com/profile.php?id=42', confidence: 0.9 }),
      makeCandidate({ uid: 'b', name: 'B', profileUrl: 'https://www.facebook.com/profile.php?id=42', confidence: 0.5 }),
    ],
  });
  assert.equal(result.candidateCount, 1);
  assert.deepEqual(result.candidateUrls, ['https://www.facebook.com/profile.php?id=42']);
});

test('buildResult: candidateUrls is truncated at maxCandidates after sorting', () => {
  const candidates = Array.from({ length: 4 }, (_, index) => makeCandidate({
    uid: `u${index}`,
    profileUrl: `https://www.facebook.com/profile.php?id=100000${index}`,
    confidence: 0.9 - index * 0.1,
  }));
  const result = buildResult({ candidates, maxCandidates: 2 });
  assert.equal(result.candidateUrls.length, 2);
  assert.deepEqual(result.candidateUrls, [
    'https://www.facebook.com/profile.php?id=1000000',
    'https://www.facebook.com/profile.php?id=1000001',
  ]);
});

test('buildResult: candidateUrls drops non-https, foreign-host and malformed URLs', () => {
  const result = buildResult({
    candidates: [
      makeCandidate({ uid: 'http', profileUrl: 'http://www.facebook.com/profile.php?id=1' }),
      makeCandidate({ uid: 'evil', profileUrl: 'https://evil.com/profile.php?id=2' }),
      makeCandidate({ uid: 'creds', profileUrl: 'https://u:p@www.facebook.com/profile.php?id=3' }),
      makeCandidate({ uid: 'port', profileUrl: 'https://www.facebook.com:8443/profile.php?id=4' }),
      makeCandidate({ uid: 'junk', profileUrl: 'not a url' }),
      makeCandidate({ uid: 'ok', profileUrl: 'https://m.facebook.com/profile.php?id=5' }),
    ],
  });
  assert.deepEqual(result.candidateUrls, ['https://m.facebook.com/profile.php?id=5']);
});

/* ------------------------------------------------------------------ */
/* 参数校验                                                             */
/* ------------------------------------------------------------------ */

test('normalizeParams: defaults for a minimal country request', () => {
  const normalized = normalizeParams({ countries: ['ng'] });
  assert.deepEqual(normalized.countries, ['NG']);
  assert.deepEqual(normalized.cities, []);
  assert.deepEqual(normalized.keywords, []);
  assert.deepEqual(normalized.groups, []);
  assert.equal(normalized.maxCandidates, 100);
  assert.equal(normalized.maxGroups, 20);
  assert.equal(normalized.headless, false);
  assert.equal(normalized.timeoutMs, 900000);
  assert.equal(normalized.minDelayMs, 3000);
  assert.equal(normalized.maxDelayMs, 8000);
  assert.equal(normalized.pagePauseMs, 2000);
  assert.equal(normalized.accountRef, 'facebook-main');
  assert.equal(normalized.profileDir, null);
});

test('normalizeParams: groups-only requests are valid', () => {
  const normalized = normalizeParams({
    groups: ['https://www.facebook.com/groups/42'],
  });
  assert.deepEqual(normalized.countries, []);
  assert.deepEqual(normalized.groups, ['https://www.facebook.com/groups/42']);
});

test('normalizeParams: requires at least one of countries / groups', () => {
  expectInputError(() => normalizeParams({}), 'invalid_params');
  expectInputError(() => normalizeParams({ cities: ['Lagos'] }), 'invalid_params');
});

test('normalizeParams: validates and dedupes countries, cities, keywords', () => {
  const normalized = normalizeParams({
    countries: ['ng', 'NG', 'gh'],
    cities: [' Lagos ', 'Lagos'],
    keywords: [' Toyota ', 'Toyota'],
  });
  assert.deepEqual(normalized.countries, ['NG', 'GH']);
  assert.deepEqual(normalized.cities, ['Lagos']);
  assert.deepEqual(normalized.keywords, ['Toyota']);

  expectInputError(() => normalizeParams({ countries: 'NG' }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: ['NGA'] }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: [42] }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: [''] }), 'invalid_params');
  expectInputError(
    () => normalizeParams({
      countries: Array.from(
        { length: 51 },
        (_, index) => String.fromCharCode(65 + Math.floor(index / 10)) + String(index % 10),
      ),
    }),
    'invalid_params',
  );
  expectInputError(() => normalizeParams({ countries: ['ng'], cities: Array.from({ length: 31 }, (_, i) => `c${i}`) }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: ['ng'], keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) }), 'invalid_params');
});

test('normalizeParams: maxCandidates / maxGroups boundaries', () => {
  assert.equal(normalizeParams({ countries: ['NG'], maxCandidates: 1 }).maxCandidates, 1);
  assert.equal(normalizeParams({ countries: ['NG'], maxCandidates: 300 }).maxCandidates, 300);
  assert.equal(normalizeParams({ countries: ['NG'], maxCandidates: '150' }).maxCandidates, 150);
  for (const maxCandidates of [0, 301, -1, 2.5, 'abc', true]) {
    expectInputError(() => normalizeParams({ countries: ['NG'], maxCandidates }), 'invalid_params');
  }
  assert.equal(normalizeParams({ countries: ['NG'], maxGroups: 1 }).maxGroups, 1);
  assert.equal(normalizeParams({ countries: ['NG'], maxGroups: 50 }).maxGroups, 50);
  expectInputError(() => normalizeParams({ countries: ['NG'], maxGroups: 0 }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: ['NG'], maxGroups: 51 }), 'invalid_params');
});

test('normalizeParams: groups are parsed, deduped and capped by maxGroups', () => {
  const normalized = normalizeParams({
    countries: ['NG'],
    maxGroups: 2,
    groups: [
      'https://www.facebook.com/groups/42/',
      'https://m.facebook.com/groups/42',
      'https://www.facebook.com/groups/43',
    ].slice(0, 2),
  });
  assert.deepEqual(normalized.groups, ['https://www.facebook.com/groups/42']);

  expectInputError(
    () => normalizeParams({
      countries: ['NG'],
      maxGroups: 1,
      groups: ['https://www.facebook.com/groups/1', 'https://www.facebook.com/groups/2'],
    }),
    'invalid_params',
  );
  expectInputError(
    () => normalizeParams({ countries: ['NG'], groups: ['https://www.facebook.com/marketplace'] }),
    'url_not_allowed',
  );
  expectInputError(
    () => normalizeParams({ countries: ['NG'], groups: 'https://www.facebook.com/groups/1' }),
    'invalid_params',
  );
});

test('normalizeParams: rhythm params are bounded and ordered', () => {
  assert.equal(normalizeParams({ countries: ['NG'], minDelayMs: 1000 }).minDelayMs, 1000);
  assert.equal(normalizeParams({ countries: ['NG'], maxDelayMs: 60000 }).maxDelayMs, 60000);
  assert.equal(normalizeParams({ countries: ['NG'], pagePauseMs: 500 }).pagePauseMs, 500);
  assert.equal(normalizeParams({ countries: ['NG'], pagePauseMs: 15000 }).pagePauseMs, 15000);
  expectInputError(() => normalizeParams({ countries: ['NG'], minDelayMs: 999 }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: ['NG'], maxDelayMs: 60001 }), 'invalid_params');
  expectInputError(
    () => normalizeParams({ countries: ['NG'], minDelayMs: 9000, maxDelayMs: 8000 }),
    'invalid_params',
  );
  expectInputError(() => normalizeParams({ countries: ['NG'], pagePauseMs: 499 }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: ['NG'], pagePauseMs: 15001 }), 'invalid_params');
});

test('normalizeParams: booleans, timeout clamp, accountRef and profileDir', () => {
  assert.equal(normalizeParams({ countries: ['NG'], headless: true }).headless, true);
  expectInputError(() => normalizeParams({ countries: ['NG'], headless: 'true' }), 'invalid_params');

  assert.equal(normalizeParams({ countries: ['NG'], timeoutMs: 1 }).timeoutMs, 60000);
  assert.equal(normalizeParams({ countries: ['NG'], timeoutMs: 9999999 }).timeoutMs, 1800000);
  assert.equal(normalizeParams({ countries: ['NG'], timeoutMs: '240000' }).timeoutMs, 240000);
  expectInputError(() => normalizeParams({ countries: ['NG'], timeoutMs: 'soon' }), 'invalid_params');

  assert.equal(normalizeParams({ countries: ['NG'], accountRef: 'fb-alt' }).accountRef, 'fb-alt');
  assert.equal(normalizeParams({ countries: ['NG'], profileDir: '/tmp/profile' }).profileDir, '/tmp/profile');
  expectInputError(() => normalizeParams({ countries: ['NG'], accountRef: '' }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: ['NG'], accountRef: '!!' }), 'invalid_params');
  expectInputError(() => normalizeParams({ countries: ['NG'], profileDir: 'relative/profile' }), 'invalid_params');
});

/* ------------------------------------------------------------------ */
/* 词典匹配                                                             */
/* ------------------------------------------------------------------ */

test('findTerm and inferCandidateType use whole-word Latin matching', () => {
  assert.ok(findTerm('Lagos Auto Dealer', 'auto dealer') >= 0);
  assert.equal(findTerm('CarDealerLagos', 'car dealer'), -1);
  assert.ok(findTerm('معرض سيارات القاهرة', 'معرض سيارات') >= 0);
  assert.equal(inferCandidateType('Lagos Auto Dealer'), 'dealer');
  assert.equal(inferCandidateType('Car Importer Ltd'), 'importer');
  assert.equal(inferCandidateType('Cars for Sale'), 'dealer');
  assert.equal(inferCandidateType('Car Dealers', { target: 'groups' }), 'group');
  assert.equal(inferCandidateType('Random Shop'), 'unknown');
  assert.deepEqual(matchPackedKeywords('Car Importer Ltd'), ['car importer']);
});

/* ------------------------------------------------------------------ */
/* keywords-only / targets（§2.10.3）                                   */
/* ------------------------------------------------------------------ */

test('normalizeParams: keywords alone drive the search', () => {
  const normalized = normalizeParams({ keywords: ['Used Car Nigeria'] });
  assert.deepEqual(normalized.countries, []);
  assert.deepEqual(normalized.groups, []);
  assert.deepEqual(normalized.keywords, ['Used Car Nigeria']);
  assert.deepEqual(normalized.targets, [...TARGET_TYPES]);

  expectInputError(() => normalizeParams({}), 'invalid_params');
  expectInputError(() => normalizeParams({ cities: ['Lagos'] }), 'invalid_params');
});

test('normalizeParams: targets subset is validated and deduped', () => {
  assert.deepEqual(
    normalizeParams({ keywords: ['cars'], targets: ['GROUPS'] }).targets,
    ['groups'],
  );
  assert.deepEqual(
    normalizeParams({ keywords: ['cars'], targets: ['pages', 'people', 'pages'] }).targets,
    ['pages', 'people'],
  );
  expectInputError(() => normalizeParams({ keywords: ['cars'], targets: [] }), 'invalid_params');
  expectInputError(() => normalizeParams({ keywords: ['cars'], targets: ['videos'] }), 'invalid_params');
  expectInputError(() => normalizeParams({ keywords: ['cars'], targets: 'groups' }), 'invalid_params');
  expectInputError(
    () => normalizeParams({
      keywords: ['cars'],
      targets: ['pages'],
      groups: ['https://www.facebook.com/groups/42'],
    }),
    'invalid_params',
  );
});

test('buildQueries: keywords-only with targets=["groups"] plans group searches only', () => {
  const queries = buildQueries({ keywords: ['Used Car Nigeria'], targets: ['groups'] });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].target, 'groups');
  assert.equal(queries[0].term, 'Used Car Nigeria');
  assert.equal(queries[0].query, 'Used Car Nigeria');
  assert.equal(queries[0].countryCode, null);
  assert.equal(queries[0].city, null);
  assert.equal(queries[0].url, 'https://www.facebook.com/search/groups/?q=Used%20Car%20Nigeria');
});

test('buildQueries: every explicit keyword drives a group search (not only keywords[0])', () => {
  const queries = buildQueries({
    keywords: ['Used Car Nigeria', 'cars for sale Lagos', 'auto dealers Abuja'],
    targets: ['groups'],
  });
  assert.deepEqual(
    queries.map((query) => query.query),
    ['Used Car Nigeria', 'cars for sale Lagos', 'auto dealers Abuja'],
  );
  assert.equal(queries.every((query) => query.target === 'groups'), true);
});

test('buildQueries: keywords are used verbatim (no translation or expansion)', () => {
  const queries = buildQueries({
    keywords: ['二手车 拉各斯', 'car dealers Lagos'],
    targets: ['pages'],
  });
  // 前两条主查询原样使用显式关键词；后续补充词来自英文语言包，不是关键词翻译。
  assert.deepEqual(
    queries.slice(0, 2).map((query) => query.term),
    ['二手车 拉各斯', 'car dealers Lagos'],
  );
  assert.equal(queries[0].target, 'pages');
  assert.equal(queries[1].target, 'pages');
  assert.equal(queries.every((query) => query.target === 'pages'), true);
});

test('buildQueries: targets limits pages/people/groups independently', () => {
  const pagesOnly = buildQueries({ countries: ['NG'], cities: ['Lagos'], targets: ['pages'] });
  assert.ok(pagesOnly.length > 0);
  assert.equal(pagesOnly.every((query) => query.target === 'pages'), true);

  const groupsOnly = buildQueries({ countries: ['NG'], cities: ['Lagos'], targets: ['groups'] });
  assert.ok(groupsOnly.length > 0);
  assert.equal(groupsOnly.every((query) => query.target === 'groups'), true);
  assert.equal(groupsOnly[0].query, 'car dealers Lagos');

  const peopleOnly = buildQueries({ keywords: ['Toyota'], targets: ['people'] });
  assert.ok(peopleOnly.length > 0);
  assert.equal(peopleOnly.every((query) => query.target === 'people'), true);
  assert.equal(peopleOnly[0].term, 'Toyota');
});

test('buildQueries: explicit groups still rotate keywords and skip generic group search', () => {
  const queries = buildQueries({
    groups: [
      'https://www.facebook.com/groups/111',
      'https://www.facebook.com/groups/222',
    ],
    keywords: ['Toyota', 'Honda'],
    targets: ['groups'],
  });
  assert.deepEqual(queries.map((query) => `${query.groupId}:${query.term}`), [
    '111:Toyota',
    '222:Honda',
  ]);
});

/* ------------------------------------------------------------------ */
/* 群成员数（§2.10.3 群组候选额外输出）                                 */
/* ------------------------------------------------------------------ */

test('parseMemberCount: parses localized member counts without guessing', () => {
  assert.equal(parseMemberCount('1.2K members'), 1200);
  assert.equal(parseMemberCount('12,345 Members'), 12345);
  assert.equal(parseMemberCount('1 234 membres'), 1234);
  assert.equal(parseMemberCount('1,234 membres'), 1234);
  assert.equal(parseMemberCount('3 mil miembros'), 3000);
  assert.equal(parseMemberCount('2M members'), 2000000);
  assert.equal(parseMemberCount('1.5万成员'), 15000);
  assert.equal(parseMemberCount('1,2 тыс. участников'), 1200);
  assert.equal(parseMemberCount('No members here'), null);
  assert.equal(parseMemberCount('Toyota Camry'), null);
  assert.equal(parseMemberCount(''), null);
  assert.equal(parseMemberCount(null), null);
  assert.equal(parseMemberCount(undefined), null);
});

test('normalizeCandidate: group candidates carry memberCount, others stay null', () => {
  const group = normalizeCandidate(
    {
      groupUrl: 'https://www.facebook.com/groups/123456',
      name: 'Used Cars Nigeria',
      text: '1.2K members · Public group',
    },
    { target: 'groups', countryCode: 'NG' },
  );
  assert.equal(group.candidateType, 'group');
  assert.equal(group.memberCount, 1200);
  assert.deepEqual(group.matchedKeywords.includes('used cars'), true);
  assert.equal(group.countryCode, 'NG');

  const explicit = normalizeCandidate(
    { groupUrl: 'https://www.facebook.com/groups/42', name: 'Auto Traders', memberCount: 321 },
    { target: 'groups' },
  );
  assert.equal(explicit.memberCount, 321);

  const dealer = normalizeCandidate(
    { profileUrl: 'https://www.facebook.com/profile.php?id=100001', name: 'Dealer 2K members' },
    { target: 'people' },
  );
  assert.equal(dealer.memberCount, null);

  const unknownGroup = normalizeCandidate(
    { groupUrl: 'https://www.facebook.com/groups/9', name: 'Cars' },
    { target: 'groups' },
  );
  assert.equal(unknownGroup.memberCount, null);
});

test('buildResult: merged group candidates keep the larger memberCount', () => {
  const result = buildResult({
    candidates: [
      makeCandidate({
        uid: 'g1',
        candidateType: 'group',
        profileUrl: null,
        pageUrl: 'https://www.facebook.com/groups/77',
        memberCount: 100,
        confidence: 0.6,
      }),
      makeCandidate({
        uid: 'g1',
        candidateType: 'group',
        profileUrl: null,
        pageUrl: 'https://www.facebook.com/groups/77',
        memberCount: 500,
        confidence: 0.8,
      }),
    ],
  });
  assert.equal(result.candidateCount, 1);
  assert.equal(result.candidates[0].memberCount, 500);
});

test('buildQueries: explicit keywords are not suffixed with country/city', () => {
  const keywordDriven = buildQueries({
    countries: ['NG'],
    cities: ['Lagos'],
    keywords: ['Used Car Nigeria'],
    targets: ['groups'],
  });
  assert.equal(keywordDriven[0].term, 'Used Car Nigeria');
  assert.equal(keywordDriven[0].query, 'Used Car Nigeria');
  assert.equal(
    keywordDriven[0].url,
    'https://www.facebook.com/search/groups/?q=Used%20Car%20Nigeria',
  );

  const packDriven = buildQueries({ countries: ['NG'], cities: ['Lagos'], targets: ['groups'] });
  assert.equal(packDriven[0].term, 'car dealers');
  assert.equal(packDriven[0].query, 'car dealers Lagos');
});
