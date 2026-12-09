import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  MAX_REPORT_BYTES,
  buildPostSearchFilters,
  buildPostSearchUrl,
  canonicalRegion,
  computeDeadline,
  defaultListUrl,
  buildListUrl,
  extractContact,
  isChinaImportingBuyer,
  isFacebookHttpsUrl,
  looksLikeChinaExporter,
  isWithinWindow,
  looksLikeBuyerCard,
  normalizeCustomer,
  normalizeGroupUrl,
  normalizePageUrl,
  normalizeParams,
  parseCommentPermalink,
  parseFacebookTime,
  parseFeedPostPermalink,
  parsePostPermalink,
  parseProfileLink,
  pickFeedAuthorHref,
  sanitizeFacebookUrl,
  throttleDelayFor,
} from '../src/params.mjs';

function expectInputError(fn, message) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, 'invalid_params', message);
    return true;
  });
}

const NOW = new Date('2026-11-22T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

test('normalizeParams: documented defaults', () => {
  const params = normalizeParams();
  assert.equal(params.accountRef, 'facebook-main');
  assert.equal(params.source, 'both');
  assert.deepEqual(params.regions, []);
  assert.deepEqual(params.countries, []);
  assert.equal(params.xDays, 30);
  assert.equal(params.maxPeople, 200);
  assert.equal(params.maxDealers, 50);
  assert.equal(params.maxPostsPerDealer, 15);
  assert.equal(params.includeComments, true);
  assert.equal(params.maxCommentsPerPost, 15);
  assert.equal(params.minComments, 0);
  assert.equal(params.includeOwnPages, false);
  assert.deepEqual(params.pageUrls, []);
  assert.deepEqual(params.groupUrls, []);
  assert.deepEqual(params.profileUrls, []);
  assert.equal(params.exchangeRates.base, 'USD');
  assert.equal(params.exchangeRates.rates.NGN, 1500);
  assert.equal(params.dryRun, true);
  assert.equal(params.headless, false);
  assert.equal(params.timeoutMs, 1800000);
  assert.equal(params.minDelayMs, 1200);
  assert.equal(params.maxDelayMs, 2500);
  assert.equal(params.profilePauseMs, 8000);
  assert.equal(params.postPauseMs, 2000);
  assert.equal(params.commentPauseMs, 2000);
  assert.equal(params.longPauseEvery, 10);
  assert.equal(params.longPauseMs, 45000);
  assert.equal(params.maxProfilesPerHour, 60);
  assert.equal(params.profileDir, null);
});

test('normalizeParams: enums, ISO countries, region canonicalization and string lists', () => {
  assert.equal(normalizeParams({ source: 'friends' }).source, 'friends');
  assert.equal(normalizeParams({ source: ' FOLLOWING ' }).source, 'following');
  const groupOnly = normalizeParams({
    source: ' GROUP ',
    groupUrls: ['https://www.facebook.com/groups/273503030440267'],
  });
  assert.equal(groupOnly.source, 'group');
  assert.equal(groupOnly.skipLists, true);
  assert.deepEqual(normalizeParams({ countries: ['ng', 'gh'] }).countries, ['NG', 'GH']);
  assert.deepEqual(normalizeParams({ countries: 'NG, GH' }).countries, ['NG', 'GH']);
  assert.deepEqual(normalizeParams({ regions: ['west africa', 'EAST AFRICA'] }).regions, [
    'West Africa', 'East Africa',
  ]);
  assert.equal(canonicalRegion('unknown region'), 'unknown region');
  assert.equal(normalizeParams({ xDays: '30' }).xDays, 30);
  assert.equal(normalizeParams({ maxPeople: 500 }).maxPeople, 500);
  assert.equal(normalizeParams({ maxDealers: 100 }).maxDealers, 100);
  // group 不再要求 groupUrls：skill 会遍历账号自己的群组信息流。
  const group = normalizeParams({ source: 'group' });
  assert.equal(group.source, 'group');
  assert.deepEqual(group.groupUrls, []);
  assert.equal(group.skipLists, true);
});

test('normalizeParams: source=feed enables recommendation feed params', () => {
  const feed = normalizeParams({ source: ' FEED ' });
  assert.equal(feed.source, 'feed');
  // feed 只读推荐流，不展开关注/好友名单。
  assert.equal(feed.skipLists, true);
  assert.equal(feed.maxPosts, 50);
  assert.equal(feed.feedKind, 'home');
  // 信息流噪音大：feed 下 minComments 默认 3，显式传值仍以入参为准。
  assert.equal(feed.minComments, 3);
  assert.equal(normalizeParams({ source: 'feed', minComments: 0 }).minComments, 0);
  assert.equal(normalizeParams({ source: 'following' }).minComments, 0);
  assert.equal(normalizeParams({ source: 'feed', maxPosts: 200, feedKind: ' RELATED ' }).maxPosts, 200);
  assert.equal(normalizeParams({ source: 'feed', feedKind: 'related' }).feedKind, 'related');
});

test('normalizeParams: maxPosts/feedKind bounds', () => {
  for (const maxPosts of [0, 201, -1, 1.5]) expectInputError(() => normalizeParams({ maxPosts }));
  for (const feedKind of ['reels', 'suggested', 1]) {
    expectInputError(() => normalizeParams({ feedKind }));
  }
});

test('normalizeParams: source=search scans explicit pages only', () => {
  const page = normalizeParams({
    source: ' SEARCH ',
    pageUrls: ['https://www.facebook.com/AutoExportMei'],
    minComments: 3,
  });
  assert.equal(page.source, 'search');
  // search 不读关注/好友名单，只扫 pageUrls/profileUrls。
  assert.equal(page.skipLists, true);
  assert.deepEqual(page.pageUrls, ['https://www.facebook.com/AutoExportMei']);
  assert.equal(page.minComments, 3);
  expectInputError(() => normalizeParams({ minComments: -1 }));
  expectInputError(() => normalizeParams({ minComments: 10001 }));
});

test('normalizeParams: exporter countries and includeExporters are independent of target countries', () => {
  const params = normalizeParams({
    countries: ['NG'],
    exporterCountries: ['cn'],
    includeExporters: false,
  });
  assert.deepEqual(params.countries, ['NG']);
  assert.deepEqual(params.exporterCountries, ['CN']);
  assert.equal(params.includeExporters, false);

  const defaults = normalizeParams({});
  assert.deepEqual(defaults.exporterCountries, ['CN']);
  assert.equal(defaults.includeExporters, true);
  expectInputError(() => normalizeParams({ exporterCountries: ['CHN'] }));
});

test('normalizeParams: countries accepts the 52 export-target codes and caps at 100', () => {
  const codes = Array.from({ length: 52 }, (_, i) =>
    String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26)));
  assert.equal(normalizeParams({ countries: codes }).countries.length, 52);

  const tooMany = Array.from({ length: 101 }, (_, i) =>
    String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26)));
  expectInputError(() => normalizeParams({ countries: tooMany }));
});

test('normalizeParams: rejects invalid enum/bounds/rhythm', () => {
  expectInputError(() => normalizeParams({ source: 'followers' }));
  for (const xDays of [0, 91, -1, 2.5, 'month']) expectInputError(() => normalizeParams({ xDays }));
  for (const maxPeople of [0, 501, -1, 1.5]) expectInputError(() => normalizeParams({ maxPeople }));
  for (const maxDealers of [0, 101, -1, 1.5]) expectInputError(() => normalizeParams({ maxDealers }));
  for (const maxPostsPerDealer of [0, 31, -1, 1.5]) {
    expectInputError(() => normalizeParams({ maxPostsPerDealer }));
  }
  for (const maxCommentsPerPost of [0, 31, -1, 1.5]) {
    expectInputError(() => normalizeParams({ maxCommentsPerPost }));
  }
  expectInputError(() => normalizeParams({ countries: ['NGA'] }));
  expectInputError(() => normalizeParams({ maxProfilesPerHour: 0 }));
  expectInputError(() => normalizeParams({ maxProfilesPerHour: 241 }));
  expectInputError(() => normalizeParams({ longPauseMs: 1000 }));
  expectInputError(() => normalizeParams({ minDelayMs: 3000, maxDelayMs: 2000 }));
  expectInputError(() => normalizeParams({ dryRun: 'false' }));
  expectInputError(() => normalizeParams({ headless: 0 }));
});

test('normalizeParams: timeout is clamped to the 1.8M ms sidecar cap', () => {
  assert.equal(normalizeParams({ timeoutMs: 1800000 }).timeoutMs, 1800000);
  assert.equal(normalizeParams({ timeoutMs: 3600000 }).timeoutMs, 1800000);
  assert.equal(normalizeParams({ timeoutMs: 1000 }).timeoutMs, 60000);
  expectInputError(() => normalizeParams({ timeoutMs: 'soon' }));
});

test('normalizeParams: page/group URL filtering requires facebook.com https', () => {
  const params = normalizeParams({
    pageUrls: [
      'https://www.facebook.com/johnautos',
      'https://facebook.com/dealerlagos',
    ],
    groupUrls: [
      'https://www.facebook.com/groups/123456',
      'https://www.facebook.com/share/g/abcDEF',
    ],
  });
  assert.deepEqual(params.pageUrls, [
    'https://www.facebook.com/johnautos',
    'https://www.facebook.com/dealerlagos',
  ]);
  assert.deepEqual(params.groupUrls, [
    'https://www.facebook.com/groups/123456',
    'https://www.facebook.com/share/g/abcDEF',
  ]);

  expectInputError(() => normalizeParams({ pageUrls: ['http://www.facebook.com/dealer'] }));
  expectInputError(() => normalizeParams({ pageUrls: ['https://evil.example.com/dealer'] }));
  expectInputError(() => normalizeParams({ groupUrls: ['https://www.facebook.com/groups/123/posts/456'] }));
  assert.equal(normalizePageUrl('https://m.facebook.com/dealer'), 'https://www.facebook.com/dealer');
  assert.equal(normalizePageUrl('https://www.facebook.com/me'), null);
  assert.equal(normalizeGroupUrl('https://facebook.com/groups/123'), 'https://www.facebook.com/groups/123');
  assert.equal(normalizeGroupUrl('https://www.facebook.com/photo/?fbid=1'), null);
});

test('normalizeParams: profileUrls normalize, dedupe and require facebook.com https', () => {
  const params = normalizeParams({
    profileUrls: [
      'https://www.facebook.com/johnautos',
      'https://m.facebook.com/johnautos',
      'https://www.facebook.com/profile.php?id=100012345',
      'https://facebook.com/people/John-Autos/1000999',
    ],
  });
  assert.deepEqual(params.profileUrls, [
    'https://www.facebook.com/johnautos',
    'https://www.facebook.com/profile.php?id=100012345',
    'https://www.facebook.com/profile.php?id=1000999',
  ]);

  expectInputError(() => normalizeParams({ profileUrls: ['http://www.facebook.com/dealer'] }));
  expectInputError(() => normalizeParams({ profileUrls: ['https://evil.example.com/dealer'] }));
  expectInputError(() => normalizeParams({ profileUrls: ['https://www.facebook.com/me'] }));
  expectInputError(() => normalizeParams({ profileUrls: ['https://www.facebook.com/groups/123'] }));
  expectInputError(() => normalizeParams({ profileUrls: ['https://www.facebook.com/dealer/posts/1'] }));

  const tooMany = Array.from({ length: 201 }, (_, i) => `https://www.facebook.com/dealer${i}`);
  expectInputError(() => normalizeParams({ profileUrls: tooMany }));
});

test('URL helpers: sanitize only facebook.com https, preserve post/photo links', () => {
  assert.equal(isFacebookHttpsUrl('https://www.facebook.com/john'), true);
  assert.equal(isFacebookHttpsUrl('http://www.facebook.com/john'), false);
  assert.equal(isFacebookHttpsUrl('https://evil.com/john'), false);
  assert.equal(sanitizeFacebookUrl('https://m.facebook.com/john?x=1'), 'https://www.facebook.com/john?x=1');
  assert.equal(sanitizeFacebookUrl('http://www.facebook.com/john'), null);
  assert.equal(sanitizeFacebookUrl('https://evil.com/john'), null);
  assert.equal(parsePostPermalink('https://www.facebook.com/john/posts/123'), 'https://www.facebook.com/john/posts/123');
  assert.equal(parsePostPermalink('https://www.facebook.com/groups/1/posts/2'), null);
});

test('URL helpers: video/reel permalinks are kept as evidence links', () => {
  assert.equal(
    parsePostPermalink('https://www.facebook.com/AutoExportMei/videos/1155480855432297/'),
    'https://www.facebook.com/AutoExportMei/videos/1155480855432297',
  );
  assert.equal(parsePostPermalink('https://www.facebook.com/reel/1234567890'), 'https://www.facebook.com/reel/1234567890');
  assert.equal(
    parsePostPermalink('https://www.facebook.com/share/v/abc123/'),
    'https://www.facebook.com/share/v/abc123',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/watch/?v=1234567890&ref=x'),
    'https://www.facebook.com/watch/?v=1234567890',
  );
});

test('URL helpers: group feed multi_permalinks cards resolve to a post permalink', () => {
  assert.equal(
    parsePostPermalink('https://www.facebook.com/groups/123456/?multi_permalinks=789012&ref=share'),
    'https://www.facebook.com/groups/123456/posts/789012',
  );
  assert.equal(
    parseFeedPostPermalink('https://www.facebook.com/groups/123456/?multi_permalinks=789012'),
    'https://www.facebook.com/groups/123456/posts/789012',
  );
  // 没有 multi_permalinks 的群首页不是帖子链接。
  assert.equal(parsePostPermalink('https://www.facebook.com/groups/123456/'), null);
});

test('comment permalinks keep comment_id and drop tracking params', () => {
  assert.equal(
    parseCommentPermalink('https://www.facebook.com/groups/123/posts/456/?comment_id=789&__cft__[0]=abc'),
    'https://www.facebook.com/groups/123/posts/456?comment_id=789',
  );
  assert.equal(
    parseCommentPermalink('/john/posts/123?comment_id=9&reply_comment_id=10&__tn__=R'),
    'https://www.facebook.com/john/posts/123?comment_id=9&reply_comment_id=10',
  );
  assert.equal(
    parseCommentPermalink('https://www.facebook.com/permalink.php?story_fbid=1&id=2&comment_id=3&__cft__[0]=x'),
    'https://www.facebook.com/permalink.php?story_fbid=1&id=2&comment_id=3',
  );
  assert.equal(parseCommentPermalink('https://www.facebook.com/john/posts/123'), null);
  assert.equal(parseCommentPermalink('https://evil.com/john/posts/123?comment_id=1'), null);
});

test('group provenance survives report normalization', () => {
  const customer = normalizeCustomer({
    uid: '1001',
    name: 'Dealer',
    customerType: 'dealer',
    source: 'group',
    groupId: '273503030440267',
    groupUrl: 'https://www.facebook.com/groups/273503030440267/?ref=share',
    groupName: 'Car Dealers Ghana',
  });
  assert.equal(customer.groupId, '273503030440267');
  assert.equal(customer.groupUrl, 'https://www.facebook.com/groups/273503030440267');
  assert.equal(customer.groupName, 'Car Dealers Ghana');
  const noGroup = normalizeCustomer({ uid: '1002', customerType: 'buyer' });
  assert.equal(noGroup.groupId, null);
  assert.equal(noGroup.groupUrl, null);
  // 非 Facebook 群链接被丢弃。
  const bad = normalizeCustomer({
    uid: '1003', customerType: 'buyer', groupUrl: 'https://evil.example/groups/1', groupName: 'x',
  });
  assert.equal(bad.groupUrl, null);
  assert.equal(bad.groupId, null);
});

test('profile/list helpers: canonical profile URLs and list fallbacks', () => {
  assert.deepEqual(parseProfileLink('https://m.facebook.com/people/John-Autos/100012345'), {
    profileUrl: 'https://www.facebook.com/profile.php?id=100012345',
    userId: '100012345',
  });
  // 群组卡片/帖子页的作者链接是 /groups/<gid>/user/<uid>/；不识别会丢掉整个群组产出。
  assert.deepEqual(parseProfileLink('/groups/837314968022775/user/61555875674144/'), {
    profileUrl: 'https://www.facebook.com/profile.php?id=61555875674144',
    userId: '61555875674144',
  });
  assert.equal(parseProfileLink('/groups/837314968022775/user/not-a-number/'), null);
  // Reels 作者链接带 sk=reels_tab：sk 只是标签页，不能因此丢掉作者。
  assert.deepEqual(
    parseProfileLink('/profile.php?id=100070843990037&sk=reels_tab&__cft__[0]=abc'),
    { profileUrl: 'https://www.facebook.com/profile.php?id=100070843990037', userId: '100070843990037' },
  );
  assert.equal(defaultListUrl('following'), 'https://www.facebook.com/me/following');
  assert.equal(defaultListUrl('friends'), 'https://www.facebook.com/me/friends');
  assert.equal(buildListUrl('https://www.facebook.com/profile.php?id=100012345', 'friends'),
    'https://www.facebook.com/profile.php?id=100012345&sk=friends');
});

test('computeDeadline / throttleDelayFor: budget and hourly throttle', () => {
  assert.equal(computeDeadline(1000, 1800000, null), 1000 + 1780000);
  assert.equal(computeDeadline(1000, 1800000, 120000), 1000 + 100000);
  assert.equal(computeDeadline(1000, 1800000, 10000), 1000 + 1000);

  const now = 1_800_000_000_000;
  assert.equal(throttleDelayFor([], now, 60), 0);
  assert.equal(throttleDelayFor([now - 1000], now, 60), 0);
  const starts = Array.from({ length: 5 }, (_, i) => now - (5 - i) * 60 * 1000);
  assert.equal(throttleDelayFor(starts, now, 5), starts[0] + 3600000 - now);
  assert.equal(throttleDelayFor([now - 3700000, now - 1000], now, 2), 0);
});

test('time helpers: ISO/relative parsing and window boundary', () => {
  assert.equal(parseFacebookTime('2026-11-20T09:30:00.000Z', NOW).toISOString(), '2026-11-20T09:30:00.000Z');
  assert.equal(parseFacebookTime('3 hrs ago', NOW).getTime(), NOW.getTime() - 3 * 3600000);
  assert.equal(parseFacebookTime('2天前', NOW).getTime(), NOW.getTime() - 2 * DAY_MS);
  assert.equal(parseFacebookTime('not a time', NOW), null);

  assert.equal(isWithinWindow(new Date(NOW.getTime() - 90 * DAY_MS), 90, NOW), true);
  assert.equal(isWithinWindow(new Date(NOW.getTime() - 90 * DAY_MS - 1), 90, NOW), false);
  assert.equal(isWithinWindow(null, 30, NOW), false);
});

test('extractContact: bare prices are not phones; labels and country codes are', () => {
  // "N12,000,000" 是价格，不是电话。
  assert.deepEqual(extractContact(['Toyota Camry for sale N12,000,000']), {
    phone: null, whatsapp: null, email: null,
  });
  assert.equal(extractContact(['Price 12,000,000']).phone, null);

  // 有电话标签的本地号码仍可收。
  assert.equal(extractContact(['Call 0803 123 4567']).phone, '08031234567');
  // 已知国家码前缀无需标签。
  assert.equal(extractContact(['+234 803 123 4567']).phone, '+2348031234567');
  // wa.me 链接仍识别为 WhatsApp。
  assert.equal(extractContact(['chat wa.me/2348031234567']).whatsapp, '+2348031234567');
});

test('report limits: contract constants', () => {
  assert.equal(MAX_REPORT_BYTES, 4 * 1024 * 1024);
});

test('isChinaImportingBuyer: foreign resellers sourcing from China are importers', () => {
  const lill = "Nous proposons des véhicules Jetour sur commande directe auprès de notre partenaire en Chine. "
    + "Nous accompagnons les clients de Yaoundé dans la commande et l'organisation de la livraison depuis la Chine.";
  assert.equal(isChinaImportingBuyer({ text: lill, countryCode: 'CM' }), true);
  // 中国作者是供货方，不是进口商。
  assert.equal(isChinaImportingBuyer({ text: lill, countryCode: 'CN' }), false);
  // 没有中国进货语境的本地车商不升级为进口商。
  assert.equal(isChinaImportingBuyer({ text: 'Toyota Camry for sale in Lagos', countryCode: 'NG' }), false);
  assert.equal(isChinaImportingBuyer({ text: 'import cars, delivery', countryCode: '' }), false);
});

test('looksLikeChinaExporter: Chinese exporters are exempt from the blacklist', () => {
  assert.equal(looksLikeChinaExporter({ countryCode: 'CN', texts: [] }), true);
  assert.equal(looksLikeChinaExporter({ texts: ['二手车出口，广州现车'] }), true);
  assert.equal(
    looksLikeChinaExporter({ texts: ['Guangzhou used car exporter, low price'] }),
    true,
  );
  assert.equal(
    looksLikeChinaExporter({ texts: ['Toyota Camry for sale in Lagos'] }),
    false,
  );
  assert.equal(looksLikeChinaExporter({ countryCode: 'NG', texts: ['import from china'] }), false);
});

test('normalizeParams: exporter is a first-class customer type', () => {
  const customer = normalizeCustomer({
    uid: 'exporter-1',
    profileUrl: 'https://www.facebook.com/AutoExportMei',
    customerType: 'exporter',
    segment: 'b2b',
    confidence: 0.8,
    vehicles: [],
  });
  assert.equal(customer.customerType, 'exporter');
  assert.equal(customer.segment, 'b2b');
});

test('normalizeParams: sources selects multiple surfaces, dedupes and validates', () => {
  const multi = normalizeParams({ sources: ['feed', 'reels', 'FEED'] });
  assert.deepEqual(multi.sources, ['feed', 'reels']);
  assert.deepEqual(multi.surfaces, ['feed', 'reels']);
  // 含 feed 面时沿用 feed 的 minComments 默认值。
  assert.equal(multi.minComments, 3);
  // 含任一名单面时才读关注/好友名单。
  assert.equal(normalizeParams({ sources: ['following'] }).skipLists, false);
  assert.equal(normalizeParams({ sources: ['group', 'feed'] }).skipLists, true);
  // 空数组回退到 source；source 保持向后兼容。
  assert.deepEqual(normalizeParams({ sources: [] }).surfaces, ['both']);
  assert.deepEqual(normalizeParams({ source: 'friends' }).surfaces, ['friends']);
  assert.deepEqual(normalizeParams({ source: 'FEED' }).surfaces, ['feed']);

  expectInputError(() => normalizeParams({ sources: ['followers'] }));
  expectInputError(() => normalizeParams({ sources: [1] }));
  // 7 个面超过 1–6 上限（全为合法值）。
  expectInputError(() => normalizeParams({
    sources: ['following', 'friends', 'both', 'group', 'search', 'feed', 'reels'],
  }));
});

test('normalizeParams: reels surface URL/limit params', () => {  const defaults = normalizeParams({ sources: ['reels'] });
  assert.equal(defaults.reelsUrl, 'https://www.facebook.com/reels/');
  assert.deepEqual(defaults.reelUrls, []);
  assert.equal(defaults.maxReels, 30);

  const params = normalizeParams({
    reelsUrl: 'https://www.facebook.com/reel/999',
    reelUrls: [
      'https://www.facebook.com/reel/123',
      'https://facebook.com/reels/456',
      'https://www.facebook.com/reel/123/',
    ],
  });
  assert.equal(params.reelsUrl, 'https://www.facebook.com/reel/999/');
  assert.deepEqual(params.reelUrls, [
    'https://www.facebook.com/reel/123/',
    'https://www.facebook.com/reel/456/',
  ]);

  expectInputError(() => normalizeParams({ reelUrls: ['https://www.facebook.com/watch/?v=1'] }));
  expectInputError(() => normalizeParams({ reelUrls: ['https://evil.example.com/reel/1'] }));
  expectInputError(() => normalizeParams({ reelsUrl: 'https://www.facebook.com/watch/?v=1' }));
  expectInputError(() => normalizeParams({ reelsUrl: 'http://www.facebook.com/reels/' }));
  for (const maxReels of [0, 101, -1, 1.5]) expectInputError(() => normalizeParams({ maxReels }));
});

test('pickFeedAuthorHref: prefers a parseable card author, falls back to the post page', () => {
  // 卡片是群链接、帖子页是群成员：用帖子页作者。
  assert.equal(
    pickFeedAuthorHref('/groups/123456', '/groups/123456/user/61555875674144/'),
    'https://www.facebook.com/profile.php?id=61555875674144',
  );
  // 两者都是人：优先卡片作者。
  assert.equal(pickFeedAuthorHref('/alice', '/bob'), 'https://www.facebook.com/alice');
  // 都不可解析：null。
  assert.equal(pickFeedAuthorHref('/groups/123456', '/pages/somepage'), null);
  assert.equal(pickFeedAuthorHref(null, null), null);
});

test('looksLikeBuyerCard: recognizes short buyer cards without the term tables', () => {
  for (const text of [
    'I buy clean Toyota',
    'We buy used cars',
    'Urgent need of an SUV',
    'Anybody with a Camry?',
    'Anyone with a bus',
    'Who has a Hilux',
    'Who get Corolla',
    'I dey find car',
    'Looking for a Lexus',
    'Searching for Toyota parts',
    'My client needs 2 units',
    'Send what you have',
  ]) {
    assert.equal(looksLikeBuyerCard(text), true, text);
  }
  for (const text of [
    '2019 Toyota Camry for sale',
    'Nice car, so clean',
    'We are hiring a cashier',
    '',
    null,
  ]) {
    assert.equal(looksLikeBuyerCard(text), false, String(text));
  }
});

test('normalizeParams: search_posts surface requires and validates keywords', () => {
  const single = normalizeParams({
    source: ' SEARCH_POSTS ',
    postSearchKeywords: ['RAV4', 'toyota sienna'],
  });
  assert.equal(single.source, 'search_posts');
  assert.deepEqual(single.surfaces, ['search_posts']);
  assert.deepEqual(single.postSearchKeywords, ['RAV4', 'toyota sienna']);
  assert.equal(single.maxPostsPerKeyword, 10);
  // 不读关注/好友名单。
  assert.equal(single.skipLists, true);

  const multi = normalizeParams({
    sources: ['feed', 'search_posts'],
    postSearchKeywords: ['hilux'],
  });
  assert.deepEqual(multi.surfaces, ['feed', 'search_posts']);
  assert.deepEqual(multi.postSearchKeywords, ['hilux']);

  // 含 search_posts 但关键词为空：invalid_params，并给出明确提示。
  assert.throws(
    () => normalizeParams({ sources: ['search_posts'] }),
    (error) => {
      assert.ok(error instanceof InputError);
      assert.equal(error.code, 'invalid_params');
      assert.match(error.message, /postSearchKeywords/);
      return true;
    },
  );
  assert.throws(() => normalizeParams({ source: 'search_posts', postSearchKeywords: [] }),
    (error) => error instanceof InputError && /postSearchKeywords/.test(error.message));

  // 不跑 search_posts 时允许为空。
  assert.deepEqual(normalizeParams({ source: 'feed' }).postSearchKeywords, []);

  // 关键词数量/长度上限。
  const tooMany = Array.from({ length: 21 }, (_, i) => `keyword ${i}`);
  expectInputError(() => normalizeParams({ sources: ['search_posts'], postSearchKeywords: tooMany }));
  expectInputError(() => normalizeParams({
    sources: ['search_posts'],
    postSearchKeywords: ['x'.repeat(81)],
  }));
  assert.equal(normalizeParams({
    sources: ['search_posts'],
    postSearchKeywords: ['x'.repeat(80)],
  }).postSearchKeywords[0].length, 80);

  // maxPostsPerKeyword 边界与默认值。
  assert.equal(normalizeParams({ sources: ['search_posts'], postSearchKeywords: ['a'], maxPostsPerKeyword: 1 })
    .maxPostsPerKeyword, 1);
  assert.equal(normalizeParams({ sources: ['search_posts'], postSearchKeywords: ['a'], maxPostsPerKeyword: 30 })
    .maxPostsPerKeyword, 30);
  for (const maxPostsPerKeyword of [0, 31, -1, 1.5]) {
    expectInputError(() => normalizeParams({ maxPostsPerKeyword }));
  }

  // postSearchSinceDays 默认跟随 xDays，边界 1–90。
  const defaults = normalizeParams({ sources: ['search_posts'], postSearchKeywords: ['a'] });
  assert.equal(defaults.postSearchSinceDays, defaults.xDays);
  assert.equal(defaults.postSearchSinceDays, 30);
  assert.equal(normalizeParams({ xDays: 14, sources: ['search_posts'], postSearchKeywords: ['a'] })
    .postSearchSinceDays, 14);
  assert.equal(normalizeParams({ sources: ['search_posts'], postSearchKeywords: ['a'], postSearchSinceDays: 7 })
    .postSearchSinceDays, 7);
  assert.equal(normalizeParams({ sources: ['search_posts'], postSearchKeywords: ['a'], postSearchSinceDays: 1 })
    .postSearchSinceDays, 1);
  assert.equal(normalizeParams({ sources: ['search_posts'], postSearchKeywords: ['a'], postSearchSinceDays: 90 })
    .postSearchSinceDays, 90);
  for (const postSearchSinceDays of [0, 91, -1, 1.5, 'week']) {
    expectInputError(() => normalizeParams({ postSearchSinceDays }));
  }
});

test('buildPostSearchFilters: encodes last N days as rp_creation_time Base64', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const filters = buildPostSearchFilters({ sinceDays: 7, now });
  assert.equal(typeof filters, 'string');
  assert.ok(filters.length > 0);
  assert.doesNotMatch(filters, /=/);

  const outer = JSON.parse(Buffer.from(filters, 'base64').toString('utf8'));
  const envelope = JSON.parse(outer.rp_creation_time);
  assert.equal(envelope.name, 'creation_time');
  const args = JSON.parse(envelope.args);
  assert.equal(args.end_day, '2026-12-10');
  assert.equal(args.start_day, '2026-12-03');
  assert.equal(args.start_year, '2026');
  assert.equal(args.end_year, '2026');
  assert.equal(args.start_month, '2026-12');
  assert.equal(args.end_month, '2026-12');

  // sinceDays 缺失/非法时不生成过滤器。
  for (const sinceDays of [undefined, null, 0, -1, 1.5, 'week']) {
    assert.equal(buildPostSearchFilters({ sinceDays, now }), null);
  }
});

test('buildPostSearchUrl: encodes spaces, Chinese and Arabic keywords', () => {
  assert.equal(
    buildPostSearchUrl('toyota rav4'),
    'https://www.facebook.com/search/posts/?q=toyota%20rav4',
  );
  assert.equal(
    buildPostSearchUrl('丰田 RAV4'),
    'https://www.facebook.com/search/posts/?q=%E4%B8%B0%E7%94%B0%20RAV4',
  );
  assert.equal(
    buildPostSearchUrl('سيارة'),
    'https://www.facebook.com/search/posts/?q=%D8%B3%D9%8A%D8%A7%D8%B1%D8%A9',
  );
  // 前后空白会被裁剪，但保留中间空格。
  assert.equal(
    buildPostSearchUrl('  urgent hilux  '),
    'https://www.facebook.com/search/posts/?q=urgent%20hilux',
  );
  // 空/纯空白/非字符串返回 null。
  for (const value of ['', '   ', null, undefined, 42, {}, []]) {
    assert.equal(buildPostSearchUrl(value), null);
  }
});

test('buildPostSearchUrl: sinceDays adds epa=FILTERS and filters, omitted keeps old URL', () => {
  const now = new Date('2026-12-10T12:00:00Z');

  // 不传 sinceDays：保持旧行为，不带 filters。
  assert.equal(
    buildPostSearchUrl('I need Toyota'),
    'https://www.facebook.com/search/posts/?q=I%20need%20Toyota',
  );

  // 传 sinceDays：追加 epa=FILTERS 与 filters，关键词仍正确编码。
  const url = buildPostSearchUrl('I need Toyota', { sinceDays: 7, now });
  assert.ok(url.startsWith('https://www.facebook.com/search/posts/?q=I%20need%20Toyota&'));
  assert.match(url, /[?&]epa=FILTERS(?:&|$)/);
  assert.match(url, /[?&]filters=[A-Za-z0-9+/]+/);
  const filters = new URL(url).searchParams.get('filters');
  assert.equal(filters, buildPostSearchFilters({ sinceDays: 7, now }));
});
