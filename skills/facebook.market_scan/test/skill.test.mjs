// Execute-level coverage for facebook.market_scan with a mock SDK.
// No browser, no network, no LLM.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  execute, exporterAllowed, isBrowserClosedError, commentHeaderName, stripCommentHeader, version,
} from '../src/skill.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_SOURCE = path.join(SKILL_DIR, 'src', 'skill.mjs');

class FakeSkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

class FakeAbortError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}

const WRITE_METHODS = [
  'click', 'dblclick', 'fill', 'type', 'press', 'tap', 'submit', 'check',
  'uncheck', 'selectOption', 'hover', 'dragAndDrop', 'setInputFiles',
];

const DEFAULT_SESSION = Object.freeze({
  hasFeed: true,
  checkpoint: false,
  loginForm: false,
  loginText: false,
  unavailable: false,
  blocked: false,
  emptyList: false,
});

function recentIso(hoursAgo = 2) {
  return new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();
}

function slugOf(url) {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
  } catch {
    return '';
  }
}

function makeHarness(opts = {}) {
  const calls = [];
  const writes = [];
  const logs = [];
  const progressUpdates = [];
  let currentUrl = 'about:blank';
  let listKind = null;
  const postRounds = new Map();

  const page = {
    async goto(url) {
      calls.push({ kind: 'goto', url });
      currentUrl = opts.loginWall ? 'https://www.facebook.com/login?next=%2Fme' : url;
      try {
        const pathname = new URL(currentUrl).pathname;
        if (pathname.endsWith('/following')) listKind = 'following';
        else if (pathname.endsWith('/friends')) listKind = 'friends';
        else listKind = null;
      } catch {
        listKind = null;
      }
    },
    url() {
      return currentUrl;
    },
    async waitForSelector() {
      calls.push({ kind: 'waitForSelector' });
    },
    async evaluate(fn, arg) {
      const name = typeof fn === 'function' ? fn.name : '';
      calls.push({ kind: 'evaluate', name });
      if (name === 'extractListCandidates') {
        return opts.listCandidates ? opts.listCandidates(listKind) : [];
      }
      if (name === 'extractProfileHeader') {
        return opts.headerFor ? opts.headerFor(currentUrl) : { name: null, headline: '', links: [] };
      }
      if (name === 'extractProfilePosts') {
        const round = postRounds.get(currentUrl) ?? 0;
        postRounds.set(currentUrl, round + 1);
        return opts.postsFor ? opts.postsFor(currentUrl, round, arg) : [];
      }
      if (name === 'extractFeedPosts') {
        return opts.feedPostsFor ? opts.feedPostsFor(currentUrl) : [];
      }
      if (name === 'extractPostPage') {
        const cards = opts.feedPostsFor ? opts.feedPostsFor(currentUrl) : [];
        const card = cards.find((item) => Array.isArray(item.hrefs) && item.hrefs.includes(currentUrl))
          ?? cards.find((item) => Array.isArray(item.hrefs) && item.hrefs.some((href) => currentUrl.includes(href)));
        if (!card) return null;
        return {
          text: card.pageText ?? card.text ?? null,
          authorHref: card.pageAuthorHref ?? card.authorHref ?? null,
          authorName: card.authorName ?? null,
          postedAt: card.postedAt ?? null,
        };
      }
      if (name === 'extractReelLinks') {
        return opts.reelLinksFor ? opts.reelLinksFor(currentUrl) : [];
      }
      if (name === 'extractReelPost') {
        return opts.reelPostFor ? opts.reelPostFor(currentUrl) : null;
      }
      if (name === 'openReelComments') {
        return opts.openReelComments ? opts.openReelComments(currentUrl) : true;
      }
      if (name === 'extractReelCommentThread') {
        if (opts.reelCommentThreadFor) {
          const thread = opts.reelCommentThreadFor(currentUrl);
          if (thread) return thread;
        }
        const comments = opts.reelCommentsFor ? opts.reelCommentsFor(currentUrl) : [];
        return { comments, visibleCount: comments.length };
      }
      if (name === 'extractSelfPageLinks') return opts.selfPages ?? [];
      if (name === 'extractGroupHeader') return opts.groupHeader ?? { name: null, text: '' };
      if (name === 'expandMoreComments') return false;
      if (name === 'extractCommentThread') {
        if (opts.commentThreadFor) {
          const thread = opts.commentThreadFor(currentUrl);
          if (thread) return thread;
        }
        const comments = opts.commentsFor ? opts.commentsFor(currentUrl) : [];
        return { comments, visibleCount: comments.length };
      }
      const source = String(fn);
      if (/loginForm|checkpoint|emptyList/.test(source)) {
        return typeof opts.session === 'function' ? opts.session(currentUrl) : (opts.session ?? DEFAULT_SESSION);
      }
      if (/scrollHeight/.test(source)) return 4000;
      if (/scrollBy/.test(source)) return undefined;
      return undefined;
    },
  };
  for (const method of WRITE_METHODS) {
    page[method] = (...args) => writes.push({ method, args });
  }
  page.keyboard = {
    // ArrowDown 只是 Reels 翻页，不是输入；其它按键仍按写操作记录。
    press: (...args) => {
      if (args[0] === 'ArrowDown') calls.push({ kind: 'key', key: 'ArrowDown' });
      else writes.push({ method: 'keyboard.press', args });
    },
    down: (...args) => writes.push({ method: 'keyboard.down', args }),
    up: (...args) => writes.push({ method: 'keyboard.up', args }),
  };

  const handle = {
    page,
    async close() {
      calls.push({ kind: 'close' });
    },
  };

  const sdk = {
    SkillError: FakeSkillError,
    AbortError: FakeAbortError,
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
    ensureProfileDir: () => '/tmp/fake-facebook-profile',
    launchChrome: () => Promise.resolve(handle),
  };

  const ctx = {
    sdk,
    signal: new AbortController().signal,
    timeoutMs: 600000,
    log: (level, message) => logs.push({ level, message: String(message) }),
    progress: (percent, note) => progressUpdates.push({ percent, note: String(note) }),
  };

  return { ctx, calls, writes, logs, progressUpdates, page };
}

function dealerProfile(slug, { name = 'Alpha Motors', headline = 'Car dealer in Lagos, Nigeria | Tokunbo cars', postText, pageSlug } = {}) {
  return {
    name,
    headline,
    postText: postText ?? '2019 Toyota Camry for sale, price N8,500,000, 45,000km',
    pageUrl: pageSlug ? `https://www.facebook.com/${pageSlug}` : null,
    posts: [{
      url: `https://www.facebook.com/${slug}/posts/1`,
      text: postText ?? '2019 Toyota Camry for sale, price N8,500,000, 45,000km',
      postedAt: recentIso(),
    }],
  };
}

function profileHarness(profiles, listCandidates, extra = {}) {
  return makeHarness({
    listCandidates,
    headerFor: (url) => {
      const slug = slugOf(url);
      const profile = profiles[slug];
      if (!profile) return { name: null, headline: '', links: [] };
      return {
        name: profile.name,
        headline: profile.headline,
        links: profile.pageUrl
          ? [{ href: profile.pageUrl, text: `${profile.name} Page`, label: 'Page' }]
          : [],
      };
    },
    postsFor: (url, round) => {
      const slug = slugOf(url);
      const profile = profiles[slug];
      if (!profile || round > 0) return [];
      return profile.posts.map((post) => ({
        hrefs: [post.url, `https://www.facebook.com/${slug}`],
        links: [{ href: post.url, text: '' }, { href: `/${slug}`, text: profile.name }],
        text: post.text,
        postedAt: post.postedAt,
        commentCount: post.commentCount,
      }));
    },
    ...extra,
  });
}

function comment(profileSlug, uid, name, text, hoursAgo = 1) {
  return {
    ariaLabel: `Comment by ${name}`,
    anchors: [{ href: `/${profileSlug}`, text: name }],
    comment: text,
    postedAt: recentIso(hoursAgo),
    userId: uid,
  };
}

/* ------------------------------------------------------------------ */

test('execute: dealer + comment inquiry produces contract-shaped report', async () => {
  const profile = dealerProfile('alphamotors', { pageSlug: 'alphamotorspage' });
  const commentsFor = (url) => (url.includes('/alphamotors/posts/1')
    ? [comment('john.buyer', '9001', 'John Buyer', 'How much is this car?')]
    : []);
  const harness = profileHarness(
    { alphamotors: profile },
    (kind) => (kind === 'following' ? [{ href: '/alphamotors', text: 'Alpha Motors' }] : []),
    { commentsFor },
  );

  const report = await execute({
    params: {
      source: 'following',
      maxPeople: 5,
      maxCommentsPerPost: 5,
      includeComments: true,
    },
    ctx: harness.ctx,
  });

  assert.deepEqual(Object.keys(report), [
    'site', 'sourceMode', 'xDays', 'regions', 'countries', 'scanned',
    'counts', 'customers', 'review', 'blacklist', 'skipped', 'ignoredCount', 'tookMs',
  ]);
  assert.equal(report.site, 'facebook.com');
  assert.equal(report.sourceMode, 'following');
  assert.equal(report.scanned, 1);
  assert.equal(report.counts.people, 1);
  assert.equal(report.counts.dealers, 1);
  assert.equal(report.counts.buyers, 1);
  assert.equal(report.counts.listings, 1);
  assert.equal(report.counts.inquiries, 1);
  assert.equal(report.ignoredCount, 0);
  assert.deepEqual(report.skipped, []);

  const dealer = report.customers.find((entry) => entry.customerType === 'dealer');
  assert.equal(dealer.countryCode, 'NG');
  assert.equal(dealer.countryName, 'Nigeria');
  assert.equal(dealer.region, 'West Africa');
  assert.equal(dealer.city, 'Lagos');
  assert.equal(dealer.countrySource, 'profile_location');
  assert.equal(dealer.pageUrl, 'https://www.facebook.com/alphamotorspage');
  assert.equal(dealer.vehicles.length, 1);
  const sell = dealer.vehicles[0];
  assert.equal(sell.relationType, 'sell');
  assert.equal(sell.brand, 'Toyota');
  assert.equal(sell.model, 'Camry');
  assert.equal(sell.year, 2019);
  assert.equal(sell.price, 8500000);
  assert.equal(sell.currency, 'NGN');
  assert.equal(sell.mileageKm, 45000);
  assert.equal(sell.sourcePostUrl, 'https://www.facebook.com/alphamotors/posts/1');
  assert.match(sell.evidence, /\[hit: /);
  assert.deepEqual(Object.keys(dealer), [
    'uid', 'name', 'profileUrl', 'pageUrl', 'postUrl', 'customerType', 'segment',
    'countryCode', 'countryName', 'region', 'city', 'countrySource', 'countryConfidence',
    'groupId', 'groupUrl', 'groupName',
    'language', 'confidence', 'score', 'grade', 'source', 'isNew', 'socialAccounts',
    'contact', 'notes', 'tags', 'evidence', 'recentPosts',
    'postCount', 'totalComments', 'avgComments', 'maxComments',
    'lastPostAt', 'vehicles',
  ]);

  const buyer = report.customers.find((entry) => entry.customerType === 'buyer');
  assert.ok(buyer);
  assert.equal(buyer.uid, '9001');
  assert.equal(buyer.source, 'comment');
  assert.equal(buyer.vehicles.length, 1);
  assert.equal(buyer.vehicles[0].relationType, 'buy_intent');
  assert.equal(buyer.vehicles[0].targetPostUrl, 'https://www.facebook.com/alphamotors/posts/1');
  assert.equal(buyer.vehicles[0].brand, 'Toyota');
  assert.equal(buyer.vehicles[0].model, 'Camry');
  assert.match(buyer.vehicles[0].evidence, /how much/);
});

test('execute: dealer post comment counts aggregate to customer-level stats', async () => {
  const posts = [
    {
      url: 'https://www.facebook.com/rateautos/posts/1',
      text: '2019 Toyota Camry for sale, price N8,500,000, 45,000km',
      postedAt: recentIso(2),
      commentCount: 9,
    },
    {
      url: 'https://www.facebook.com/rateautos/posts/2',
      text: '2017 Honda Accord for sale, price N6,000,000, 80,000km',
      postedAt: recentIso(3),
      commentCount: null,
    },
    {
      url: 'https://www.facebook.com/rateautos/posts/3',
      text: '2020 Toyota RAV4 for sale, price N12,000,000, 30,000km',
      postedAt: recentIso(4),
      commentCount: 4,
    },
  ];
  const harness = profileHarness(
    { rateautos: { name: 'Rate Autos', headline: 'Car dealer in Lagos, Nigeria | Tokunbo cars', posts } },
    () => [{ href: '/rateautos', text: 'Rate Autos' }],
  );
  const report = await execute({
    params: { source: 'following', maxPeople: 5, includeComments: false },
    ctx: harness.ctx,
  });
  const dealer = report.customers.find((entry) => entry.customerType === 'dealer');
  assert.ok(dealer);
  assert.equal(dealer.postCount, 3);
  assert.equal(dealer.totalComments, 13);
  assert.equal(dealer.avgComments, 4.3);
  assert.equal(dealer.maxComments, 9);
});

test('execute: pure photo / repair ad is ignored, not skipped, no customer', async () => {
  const harness = profileHarness(
    {
      mechanic: {
        name: 'Mike Mechanic',
        headline: 'Mechanic | car repairs and car wash',
        posts: [{
          url: 'https://www.facebook.com/mechanic/posts/1',
          text: 'Auto repair services available',
          postedAt: recentIso(),
        }],
      },
    },
    () => [{ href: '/mechanic', text: 'Mike Mechanic' }],
  );
  const report = await execute({ params: { source: 'following', maxPeople: 5 }, ctx: harness.ctx });
  assert.equal(report.customers.length, 0);
  assert.deepEqual(report.skipped, []);
  assert.equal(report.ignoredCount, 2); // 1 post ignored + 1 无客户类型主页
});

test('execute: weak comment borrows the post vehicle context as a contact lead', async () => {
  const profile = dealerProfile('bravoautos', { name: 'Bravo Autos' });
  const harness = profileHarness(
    { bravoautos: profile },
    () => [{ href: '/bravoautos', text: 'Bravo Autos' }],
    {
      commentsFor: (url) => (url.includes('/bravoautos/posts/1')
        ? [comment('weak.buyer', '9002', 'Weak Buyer', 'PM me')]
        : []),
    },
  );
  const report = await execute({ params: { source: 'following', maxPeople: 5 }, ctx: harness.ctx });
  // 原帖是 Toyota Camry 在售帖：弱词 "PM me" 借原帖车辆上下文判为联系意向。
  const buyers = report.customers.filter((entry) => entry.customerType === 'buyer');
  assert.equal(buyers.length, 1);
  assert.equal(buyers[0].vehicles[0].commentText, 'PM me');
  assert.equal(report.counts.inquiries, 1);
});

test('execute: seller self-reply and negative comment are ignored', async () => {
  const profile = dealerProfile('charlie', { name: 'Charlie Cars' });
  const harness = profileHarness(
    { charlie: profile },
    () => [{ href: '/charlie', text: 'Charlie Cars' }],
    {
      commentsFor: (url) => (url.includes('/charlie/posts/1')
        ? [
          { ariaLabel: 'Comment by Charlie Cars', anchors: [{ href: '/charlie', text: 'Charlie Cars' }], comment: 'Thanks for your interest', postedAt: recentIso() },
          comment('no.buyer', '9003', 'No Buyer', 'Not interested'),
        ]
        : []),
    },
  );
  const report = await execute({ params: { source: 'following', maxPeople: 5 }, ctx: harness.ctx });
  assert.equal(report.customers.filter((entry) => entry.customerType === 'buyer').length, 0);
  assert.ok(report.ignoredCount >= 2);
});

test('execute: regions/countries filter drops non-matching profiles with skipped reason', async () => {
  const harness = profileHarness(
    { ghdealer: dealerProfile('ghdealer', { name: 'Ghana Dealer', headline: 'Car dealer in Accra, Ghana', postText: '2019 Toyota Camry for sale, price GHS 120,000' }) },
    () => [{ href: '/ghdealer', text: 'Ghana Dealer' }],
  );
  const report = await execute({
    params: { source: 'following', countries: ['NG'], maxPeople: 5 },
    ctx: harness.ctx,
  });
  assert.equal(report.customers.length, 0);
  assert.ok(report.skipped.some((entry) => entry.reason === 'country_unmatched'));
  assert.equal(report.countries[0], 'NG');
});

test('execute: explicit profileUrls are scanned as search, deduped, and priceUsd converted', async () => {
  const profile = dealerProfile('alphamotors');
  const harness = profileHarness(
    { alphamotors: profile },
    () => [{ href: '/alphamotors', text: 'Alpha Motors' }],
  );
  const report = await execute({
    params: {
      source: 'following',
      maxPeople: 5,
      profileUrls: ['https://m.facebook.com/alphamotors'],
      exchangeRates: { base: 'USD', rates: { NGN: 1500 } },
    },
    ctx: harness.ctx,
  });

  assert.equal(report.scanned, 1);
  assert.equal(report.customers.length, 1);
  const dealer = report.customers[0];
  assert.equal(dealer.profileUrl, 'https://www.facebook.com/alphamotors');
  assert.equal(dealer.source, 'search');
  assert.equal(dealer.vehicles[0].price, 8500000);
  assert.equal(dealer.vehicles[0].priceUsd, 5666.67);
});

test('execute: group sell post comments produce a buyer; pure photo post is never opened', async () => {
  const groupUrl = 'https://www.facebook.com/groups/123456';
  const sellUrl = 'https://www.facebook.com/groups/123456/posts/9001';
  const photoUrl = 'https://www.facebook.com/groups/123456/posts/9002';
  const commentReads = [];
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url.includes('/groups/123456')
      ? [
        {
          text: '2019 Toyota Camry for sale, price N8,500,000',
          hrefs: [sellUrl],
          authorHref: '/alphamotors',
          authorName: 'Alpha Motors',
          postedAt: recentIso(),
          commentCount: 4,
        },
        {
          text: 'Just washed my car today, so clean',
          hrefs: [photoUrl],
          authorHref: '/carfan',
          authorName: 'Car Fan',
          postedAt: recentIso(),
        },
      ]
      : []),
    commentsFor: (url) => {
      commentReads.push(url);
      return url === sellUrl
        ? [comment('john.buyer', '9001', 'John Buyer', 'How much is this car?')]
        : [];
    },
  });

  const report = await execute({
    params: {
      source: 'following',
      maxPeople: 5,
      groupUrls: [groupUrl],
      includeComments: true,
    },
    ctx: harness.ctx,
  });

  const buyer = report.customers.find((entry) => entry.customerType === 'buyer');
  assert.ok(buyer);
  assert.equal(buyer.source, 'comment');
  assert.equal(buyer.vehicles[0].relationType, 'buy_intent');
  assert.equal(buyer.vehicles[0].targetPostUrl, sellUrl);
  assert.equal(buyer.vehicles[0].brand, 'Toyota');
  assert.equal(buyer.vehicles[0].model, 'Camry');
  // 群组/信息流路径同样输出客户级评论聚合（W1-06）：只统计判定入客户的帖子。
  const feedDealer = report.customers.find((entry) => entry.customerType === 'dealer');
  assert.ok(feedDealer);
  assert.equal(feedDealer.postCount, 1);
  assert.equal(feedDealer.totalComments, 4);
  assert.equal(feedDealer.avgComments, 4);
  assert.equal(feedDealer.maxComments, 4);
  // 只有 sell 帖被打开读评论；纯晒车帖不读。
  assert.deepEqual(commentReads, [sellUrl]);
  assert.equal(harness.calls.some((call) => call.kind === 'goto' && call.url === photoUrl), false);
});

test('execute: source=feed keeps only vehicle posts and carries postUrl/profileUrl', async () => {
  const homeUrl = 'https://www.facebook.com/';
  const sellUrl = 'https://www.facebook.com/alphamotors/posts/5001';
  const noiseUrl = 'https://www.facebook.com/carfan/posts/5002';
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url === homeUrl
      ? [
        {
          text: '2019 Toyota Camry for sale, price N8,500,000',
          hrefs: [sellUrl],
          authorHref: '/alphamotors',
          authorName: 'Alpha Motors',
          postedAt: recentIso(),
          commentCount: 4,
        },
        {
          text: 'We are hiring a cashier for our restaurant',
          hrefs: [noiseUrl],
          authorHref: '/carfan',
          authorName: 'Car Fan',
          postedAt: recentIso(),
        },
      ]
      : []),
  });

  const report = await execute({
    params: { source: 'feed', includeComments: false },
    ctx: harness.ctx,
  });

  assert.equal(report.sourceMode, 'feed');
  const dealer = report.customers.find((entry) => entry.customerType === 'dealer');
  assert.ok(dealer);
  assert.equal(dealer.source, 'feed');
  assert.equal(dealer.profileUrl, 'https://www.facebook.com/alphamotors');
  assert.equal(dealer.postUrl, sellUrl);
  assert.equal(dealer.vehicles[0].sourcePostUrl, sellUrl);
  assert.ok(report.ignoredCount >= 1);
  // 非车辆帖只累计 ignoredCount，不打开永久链接、不进 skipped。
  assert.equal(harness.calls.some((call) => call.kind === 'goto' && call.url === noiseUrl), false);
  assert.equal(report.skipped.some((entry) => entry.reason === 'no_permalink'), false);
  // feed 不读关注/好友名单，也不做任何写操作。
  assert.equal(harness.calls.some((call) => (
    call.kind === 'goto' && /\/(?:me\/)?(?:following|friends)(?:[?#/]|$)/.test(call.url)
  )), false);
  assert.deepEqual(harness.writes, []);
});

test('execute: feed wanted card without permalink still becomes a procurement lead', async () => {
  const homeUrl = 'https://www.facebook.com/';
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url === homeUrl
      ? [
        {
          // 首页推荐流的群组卡片常常没有单帖 permalink，只链到群/主页。
          text: 'I buy Toyota Sienna old model even if the engine, i will buy. send what you have',
          hrefs: [],
          authorHref: '/sienna.buyer',
          authorName: 'Sienna Buyer',
          postedAt: recentIso(),
          commentCount: 12,
        },
        {
          // 非求购卡片没有 permalink 时仍按原逻辑记 no_permalink。
          text: 'We are hiring a cashier for our restaurant',
          hrefs: [],
          authorHref: '/carfan',
          authorName: 'Car Fan',
          postedAt: recentIso(),
        },
      ]
      : []),
  });

  const report = await execute({
    params: { source: 'feed', includeComments: false },
    ctx: harness.ctx,
  });

  const buyer = report.customers.find((entry) => entry.customerType === 'procurement');
  assert.ok(buyer);
  assert.equal(buyer.source, 'feed');
  assert.equal(buyer.profileUrl, 'https://www.facebook.com/sienna.buyer');
  assert.equal(buyer.postUrl, null);
  assert.match(buyer.evidence[0].text, /^\[card\] /);
  assert.equal(buyer.vehicles[0].relationType, 'procure_intent');
  assert.equal(typeof buyer.lastPostAt, 'string');
  // 只对非求购卡片记 no_permalink。
  assert.equal(report.skipped.filter((entry) => entry.reason === 'no_permalink').length, 1);
});

test('execute: feed with only non-vehicle posts returns an empty report instead of no_data_found', async () => {
  const homeUrl = 'https://www.facebook.com/';
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url === homeUrl
      ? [{
        text: 'We are hiring a cashier for our restaurant',
        hrefs: ['https://www.facebook.com/market/posts/6001'],
        authorHref: '/market',
        authorName: 'Market',
        postedAt: recentIso(),
      }]
      : []),
  });

  const report = await execute({ params: { source: 'feed' }, ctx: harness.ctx });
  assert.equal(report.sourceMode, 'feed');
  assert.equal(report.customers.length, 0);
  assert.ok(report.ignoredCount >= 1);
});

test('execute: feedKind=related follows related post cards from a post page', async () => {
  const homeUrl = 'https://www.facebook.com/';
  const seedUrl = 'https://www.facebook.com/alphamotors/posts/5101';
  const relatedUrl = 'https://www.facebook.com/bravoautos/posts/5102';
  const seedCard = {
    text: '2019 Toyota Camry for sale, price N8,500,000',
    hrefs: [seedUrl],
    authorHref: '/alphamotors',
    authorName: 'Alpha Motors',
    postedAt: recentIso(),
  };
  const relatedCard = {
    text: '2018 Honda Accord for sale, price N9,000,000',
    hrefs: [relatedUrl],
    authorHref: '/bravoautos',
    authorName: 'Bravo Autos',
    postedAt: recentIso(),
  };
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => {
      if (url === homeUrl) return [seedCard];
      if (url === seedUrl) return [seedCard, relatedCard];
      return [];
    },
  });

  const report = await execute({
    params: { source: 'feed', feedKind: 'related', includeComments: false },
    ctx: harness.ctx,
  });

  const profiles = report.customers.map((entry) => entry.profileUrl).sort();
  assert.deepEqual(profiles, [
    'https://www.facebook.com/alphamotors',
    'https://www.facebook.com/bravoautos',
  ]);
  assert.ok(harness.calls.some((call) => call.kind === 'goto' && call.url === relatedUrl));
  assert.deepEqual(harness.writes, []);
});

test('execute: maxPosts caps the number of opened feed posts', async () => {
  const homeUrl = 'https://www.facebook.com/';
  const cards = Array.from({ length: 3 }, (_, index) => ({
    text: `201${index + 5} Toyota Camry for sale, price N8,500,000`,
    hrefs: [`https://www.facebook.com/dealer${index}/posts/520${index}`],
    authorHref: `/dealer${index}`,
    authorName: `Dealer ${index}`,
    postedAt: recentIso(),
  }));
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url === homeUrl ? cards : []),
  });

  const report = await execute({
    params: { source: 'feed', maxPosts: 2, includeComments: false },
    ctx: harness.ctx,
  });

  const opened = harness.calls.filter((call) => call.kind === 'goto' && /\/posts\/520\d$/.test(call.url));
  assert.equal(opened.length, 2);
  assert.equal(report.scanned, 2);
});

test('execute: login wall raises need_human and performs no write action', async () => {
  const harness = makeHarness({ loginWall: true, listCandidates: () => [] });
  await assert.rejects(
    execute({ params: { source: 'following' }, ctx: harness.ctx }),
    (error) => {
      assert.ok(error instanceof FakeSkillError, `expected SkillError, got ${error?.name}`);
      assert.equal(error.code, 'need_human');
      return true;
    },
  );
  assert.deepEqual(harness.writes, []);
});

test('execute: progress/logs never expose names or profile URLs', async () => {
  const name = 'Alpha Secret Dealer';
  const harness = profileHarness(
    { secretdealer: dealerProfile('secretdealer', { name }) },
    () => [{ href: '/secretdealer', text: name }],
  );
  const report = await execute({ params: { source: 'following', maxPeople: 5 }, ctx: harness.ctx });
  assert.equal(report.customers.length, 1);
  const lines = [
    ...harness.logs.map((entry) => entry.message),
    ...harness.progressUpdates.map((entry) => entry.note),
  ].join('\n');
  assert.equal(lines.includes(name), false, lines);
  assert.equal(lines.toLowerCase().includes('/secretdealer'), false, lines);
  assert.ok(harness.progressUpdates.some((entry) => /profile #1 \([0-9a-f]{10}\)/.test(entry.note)));
});

test('manifest.version matches the module version', async () => {
  const manifest = JSON.parse(await readFile(path.join(SKILL_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, version);
});

test('execute: feed posts outside xDays are excluded from customers and comments', async () => {
  const groupUrl = 'https://www.facebook.com/groups/123456';
  const oldUrl = 'https://www.facebook.com/groups/123456/posts/7001';
  const newUrl = 'https://www.facebook.com/groups/123456/posts/7002';
  const oldIso = new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString();
  const commentReads = [];
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url.includes('/groups/123456')
      ? [
        {
          text: '2018 Honda Accord for sale, price N9,000,000',
          hrefs: [oldUrl],
          authorHref: '/alphamotors',
          authorName: 'Alpha Motors',
          postedAt: oldIso,
        },
        {
          text: '2019 Toyota Camry for sale, price N8,500,000',
          hrefs: [newUrl],
          authorHref: '/alphamotors',
          authorName: 'Alpha Motors',
          postedAt: recentIso(),
        },
      ]
      : []),
    commentsFor: (url) => {
      commentReads.push(url);
      return [];
    },
  });

  const report = await execute({
    params: {
      source: 'following',
      maxPeople: 5,
      groupUrls: [groupUrl],
      includeComments: true,
      xDays: 30,
    },
    ctx: harness.ctx,
  });

  const dealer = report.customers.find((entry) => entry.customerType === 'dealer');
  assert.ok(dealer);
  assert.equal(dealer.vehicles.length, 1);
  assert.equal(dealer.vehicles[0].sourcePostUrl, newUrl);
  assert.deepEqual(commentReads, [newUrl]);
});

test('execute: post author commenting on their own sell post is not a buyer', async () => {
  const groupUrl = 'https://www.facebook.com/groups/123456';
  const sellUrl = 'https://www.facebook.com/groups/123456/posts/7100';
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url.includes('/groups/123456')
      ? [{
        text: '2019 Toyota Camry for sale, price N8,500,000',
        hrefs: [sellUrl],
        authorHref: '/alphamotors',
        authorName: 'Alpha Motors',
        postedAt: recentIso(),
      }]
      : []),
    commentsFor: (url) => (url === sellUrl
      ? [comment('alphamotors', '7700', 'Alpha Motors', 'How much is this car?')]
      : []),
  });

  const report = await execute({
    params: {
      source: 'following',
      maxPeople: 5,
      groupUrls: [groupUrl],
      includeComments: true,
    },
    ctx: harness.ctx,
  });

  assert.equal(report.customers.filter((entry) => entry.customerType === 'buyer').length, 0);
  assert.equal(report.counts.inquiries, 0);
  const dealer = report.customers.find((entry) => entry.customerType === 'dealer');
  assert.ok(dealer);
  assert.equal(dealer.vehicles.length, 1);
  assert.equal(dealer.vehicles[0].relationType, 'sell');
});

test('execute: profile owner self-comment is not a buyer on the personal path', async () => {
  const profile = dealerProfile('charlie', { name: 'Charlie Cars' });
  const harness = profileHarness(
    { charlie: profile },
    () => [{ href: '/charlie', text: 'Charlie Cars' }],
    {
      commentsFor: (url) => (url.includes('/charlie/posts/1')
        ? [comment('charlie', '7800', 'Charlie Cars', 'How much is this car?')]
        : []),
    },
  );
  const report = await execute({ params: { source: 'following', maxPeople: 5 }, ctx: harness.ctx });
  assert.equal(report.customers.filter((entry) => entry.customerType === 'buyer').length, 0);
  assert.equal(report.counts.inquiries, 0);
  const dealer = report.customers.find((entry) => entry.customerType === 'dealer');
  assert.ok(dealer);
  assert.equal(dealer.vehicles.length, 1);
});

test('execute: visible comment count with zero extracted records comments_unavailable', async () => {
  const groupUrl = 'https://www.facebook.com/groups/123456';
  const sellUrl = 'https://www.facebook.com/groups/123456/posts/7200';
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url.includes('/groups/123456')
      ? [{
        text: '2019 Toyota Camry for sale, price N8,500,000',
        hrefs: [sellUrl],
        authorHref: '/alphamotors',
        authorName: 'Alpha Motors',
        postedAt: recentIso(),
      }]
      : []),
    commentThreadFor: (url) => (url === sellUrl ? { comments: [], visibleCount: 3 } : null),
  });

  const report = await execute({
    params: {
      source: 'following',
      maxPeople: 5,
      groupUrls: [groupUrl],
      includeComments: true,
    },
    ctx: harness.ctx,
  });

  assert.ok(report.skipped.some((entry) => entry.reason === 'comments_unavailable'));
});

test('execute: feed author falls back from a group card link to the post page author', async () => {
  const homeUrl = 'https://www.facebook.com/';
  const postUrl = 'https://www.facebook.com/groups/123456/posts/8001';
  const card = {
    text: '2019 Toyota Camry for sale, price N8,500,000',
    hrefs: [postUrl],
    authorHref: '/groups/123456',
    pageAuthorHref: '/groups/123456/user/61555875674144/',
    authorName: 'Group Member',
    postedAt: recentIso(),
  };
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url === homeUrl || url === postUrl ? [card] : []),
  });

  const report = await execute({ params: { source: 'feed', includeComments: false }, ctx: harness.ctx });
  const dealer = report.customers.find((entry) => entry.customerType === 'dealer');
  assert.ok(dealer);
  // 卡片作者是群链接（parseProfileLink 返回 null），必须回退到帖子页作者。
  assert.equal(dealer.profileUrl, 'https://www.facebook.com/profile.php?id=61555875674144');
});

test('execute: short buyer card opens the permalink even without vehicle terms', async () => {
  const homeUrl = 'https://www.facebook.com/';
  const postUrl = 'https://www.facebook.com/buyerpage/posts/8101';
  const card = {
    text: 'Send what you have',
    pageText: 'I buy Toyota Camry, budget N9,000,000',
    hrefs: [postUrl],
    authorHref: '/buyerpage',
    authorName: 'Buyer Page',
    postedAt: recentIso(),
  };
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url === homeUrl || url === postUrl ? [card] : []),
  });

  const report = await execute({ params: { source: 'feed', includeComments: false }, ctx: harness.ctx });
  assert.ok(harness.calls.some((call) => call.kind === 'goto' && call.url === postUrl));
  // 打开全文后 "I buy …" 判为 procurement：作者作为求购方入客户表。
  const lead = report.customers.find((entry) => entry.profileUrl === 'https://www.facebook.com/buyerpage');
  assert.ok(lead);
  assert.equal(lead.customerType, 'procurement');
});

test('execute: sources combines feed and reels, marks sourceMode mixed, and reads reel comments', async () => {
  const homeUrl = 'https://www.facebook.com/';
  const reelsUrl = 'https://www.facebook.com/reels/';
  const reelUrl = 'https://www.facebook.com/reel/111/';
  const feedUrl = 'https://www.facebook.com/feeddealer/posts/8201';
  const harness = makeHarness({
    listCandidates: () => [],
    feedPostsFor: (url) => (url === homeUrl || url === feedUrl
      ? [{
        text: '2019 Toyota Camry for sale, price N8,500,000',
        hrefs: [feedUrl],
        authorHref: '/feeddealer',
        authorName: 'Feed Dealer',
        postedAt: recentIso(),
      }]
      : []),
    reelLinksFor: (url) => (url === reelsUrl ? [reelUrl] : []),
    reelPostFor: (url) => (url === reelUrl
      ? {
        authorHref: '/reelguy',
        authorName: 'Reel Guy',
        caption: '2020 Toyota Camry for sale, price N8,000,000',
        // Reels 常取不到时间：应使用观测时间并标 [observed-time]。
        postedAt: null,
        commentCount: 2,
      }
      : null),
    openReelComments: () => true,
    reelCommentsFor: (url) => (url === reelUrl
      ? [comment('reel.buyer', '9901', 'Reel Buyer', 'How much is this car?')]
      : []),
  });

  const report = await execute({
    params: { sources: ['feed', 'reels'], includeComments: true },
    ctx: harness.ctx,
  });

  assert.equal(report.sourceMode, 'mixed');
  const feedDealer = report.customers.find((entry) => entry.profileUrl === 'https://www.facebook.com/feeddealer');
  assert.equal(feedDealer.source, 'feed');
  const reelDealer = report.customers.find((entry) => entry.profileUrl === 'https://www.facebook.com/reelguy');
  assert.ok(reelDealer);
  assert.equal(reelDealer.source, 'reels');
  assert.equal(reelDealer.postUrl, reelUrl);
  assert.match(reelDealer.evidence[0].text, /^\[observed-time\] /);
  // 时间取不到时 lastPostAt 用观测时间兜底（否则服务端线索闸门会丢掉 Reels 客户），
  // 但 evidence 明确标 [observed-time]，不冒充发帖时间。
  assert.equal(typeof reelDealer.lastPostAt, 'string');
  assert.ok(Number.isFinite(Date.parse(reelDealer.lastPostAt)));
  const reelBuyer = report.customers.find((entry) => entry.customerType === 'buyer');
  assert.ok(reelBuyer);
  assert.equal(reelBuyer.source, 'comment');
  assert.equal(reelBuyer.postUrl, reelUrl);
  assert.equal(typeof reelBuyer.lastPostAt, 'string');
  assert.deepEqual(harness.writes, []);
});

test('execute: reels distinguishes unavailable reel and unreadable comments', async () => {
  const missingUrl = 'https://www.facebook.com/reel/222/';
  const hardUrl = 'https://www.facebook.com/reel/333/';
  const harness = makeHarness({
    listCandidates: () => [],
    reelPostFor: (url) => {
      if (url === missingUrl) return null;
      if (url === hardUrl) {
        return {
          authorHref: '/harddealer',
          authorName: 'Hard Dealer',
          caption: '2018 Honda Accord for sale, price N9,000,000',
          postedAt: recentIso(),
          commentCount: 5,
        };
      }
      return null;
    },
    openReelComments: () => false,
  });

  const report = await execute({
    params: { sources: ['reels'], reelUrls: [missingUrl, hardUrl], includeComments: true },
    ctx: harness.ctx,
  });

  assert.equal(report.sourceMode, 'reels');
  assert.ok(report.skipped.some((entry) => entry.reason === 'reel_unavailable'));
  // 页面显示 5 条评论但打不开评论区：记 comments_unavailable，不伪装成 0。
  assert.ok(report.skipped.some((entry) => entry.reason === 'comments_unavailable'));
  assert.equal(report.customers.filter((entry) => entry.profileUrl === 'https://www.facebook.com/harddealer').length, 1);
});

test('static: the only click in the skill is the read-only comment expander', async () => {
  const source = await readFile(SKILL_SOURCE, 'utf8');
  for (const pattern of [
    /\.dblclick\s*\(/,
    /\.fill\s*\(/,
    /\.type\s*\(/,
    /\.submit\s*\(/,
    /page\.click\s*\(/,
  ]) {
    assert.equal(pattern.test(source), false, `skill.mjs contains a write-capable call: ${pattern}`);
  }
  // 键盘只允许 Reels 的只读翻页 ArrowDown；不能输入文本、不能按回车提交。
  const presses = source.match(/\.press\s*\(/g) ?? [];
  assert.equal(presses.length, 1);
  assert.match(source, /keyboard\.press\('ArrowDown'\)/);
  // 允许的点击只有只读展开：评论「查看更多评论」、正文「… 展开」与 Reels 评论弹窗。
  const clicks = source.match(/\.click\s*\(/g) ?? [];
  assert.equal(clicks.length, 3);
  assert.match(source, /element\.click\(\)/);
  for (const fn of ['expandMoreComments', 'expandSeeMore', 'openReelComments']) {
    assert.ok(source.includes(`function ${fn}()`), `${fn} must exist`);
  }
});

test('isBrowserClosedError only matches browser/context disconnects', () => {
  assert.equal(
    isBrowserClosedError(new Error('page.goto: Target page, context or browser has been closed')),
    true,
  );
  assert.equal(isBrowserClosedError(new Error('Browser has disconnected!')), true);
  assert.equal(isBrowserClosedError(new Error('browser process exited')), true);
  assert.equal(isBrowserClosedError(new Error('page load timeout')), false);
  assert.equal(isBrowserClosedError(undefined), false);
});

test('exporterAllowed honours includeExporters and exporterCountries', () => {
  assert.equal(exporterAllowed({ includeExporters: true, exporterCountries: ['CN'] }, { countryCode: 'CN' }), true);
  assert.equal(exporterAllowed({ includeExporters: false, exporterCountries: ['CN'] }, { countryCode: 'CN' }), false);
  assert.equal(exporterAllowed({ includeExporters: true, exporterCountries: ['CN'] }, { countryCode: 'NG' }), false);
  assert.equal(exporterAllowed({ includeExporters: true, exporterCountries: [] }, { countryCode: 'NG' }), true);
  assert.equal(exporterAllowed({ includeExporters: true, exporterCountries: ['CN'] }, { countryCode: null }), true);
});

test('execute: search_posts finds buyer posts, card leads and dedupes postUrl across keywords', async () => {
  const searchKeywordOf = (url) => {
    try {
      const parsed = new URL(url);
      if (parsed.pathname !== '/search/posts/') return null;
      return parsed.searchParams.get('q');
    } catch {
      return null;
    }
  };
  const buyerPostUrl = 'https://www.facebook.com/buyer1/posts/101';
  const noisePostUrl = 'https://www.facebook.com/noise/posts/103';

  const buyerPost = {
    text: 'I buy Toyota RAV4, budget N9,000,000',
    pageText: 'I buy Toyota RAV4, budget N9,000,000',
    hrefs: [buyerPostUrl],
    authorHref: '/buyer1',
    authorName: 'Buyer One',
    postedAt: recentIso(),
  };
  const buyerCardNoPermalink = {
    // 搜索结果卡片没有单帖 permalink，只链到群/主页。
    text: 'I buy Toyota Sienna old model even if the engine, i will buy. send what you have',
    hrefs: [],
    authorHref: '/sienna.buyer',
    authorName: 'Sienna Buyer',
    postedAt: recentIso(),
    commentCount: 7,
  };
  const noiseCard = {
    text: 'We are hiring a cashier for our restaurant',
    hrefs: [noisePostUrl],
    authorHref: '/noise',
    authorName: 'Noise Page',
    postedAt: recentIso(),
  };
  // 搜索页的「搜索结果」标题/导航条：没有正文也没有 permalink。
  const navCard = { text: null, hrefs: [] };

  const cardsByUrl = (url) => {
    if (url === buyerPostUrl) return [buyerPost];
    if (url === noisePostUrl) return [noiseCard];
    const keyword = searchKeywordOf(url);
    if (keyword === 'RAV4') return [buyerPost, buyerCardNoPermalink, noiseCard, navCard];
    if (keyword === 'Sienna') return [buyerPost, buyerCardNoPermalink];
    return [];
  };
  const harness = makeHarness({ listCandidates: () => [], feedPostsFor: cardsByUrl });

  const report = await execute({
    params: {
      sources: ['search_posts'],
      postSearchKeywords: ['RAV4', 'Sienna'],
      includeComments: false,
    },
    ctx: harness.ctx,
  });

  assert.equal(report.sourceMode, 'search_posts');

  const buyer = report.customers.find((entry) => entry.profileUrl === 'https://www.facebook.com/buyer1');
  assert.ok(buyer);
  assert.equal(buyer.source, 'search_posts');
  assert.equal(buyer.postUrl, buyerPostUrl);
  assert.notEqual(buyer.customerType, 'dealer');

  // 无 permalink 的求购卡片按正文出 [card] 线索。
  const cardLead = report.customers.find((entry) => entry.profileUrl === 'https://www.facebook.com/sienna.buyer');
  assert.ok(cardLead);
  assert.equal(cardLead.source, 'search_posts');
  assert.equal(cardLead.postUrl, null);
  assert.match(cardLead.evidence[0].text, /^\[card\] /);
  assert.equal(cardLead.vehicles[0].relationType, 'procure_intent');

  // 同一 postUrl 跨关键词只打开一次。
  assert.equal(
    harness.calls.filter((call) => call.kind === 'goto' && call.url === buyerPostUrl).length,
    1,
  );
  // 无关帖不打开。
  assert.equal(harness.calls.some((call) => call.kind === 'goto' && call.url === noisePostUrl), false);
  // 纯导航卡片只累计 ignore。
  assert.ok(report.ignoredCount >= 1);
  // search_posts 不读关注/好友名单，也不做任何写操作。
  assert.equal(harness.calls.some((call) => (
    call.kind === 'goto' && /\/(?:me\/)?(?:following|friends)(?:[?#/]|$)/.test(call.url)
  )), false);
  assert.deepEqual(harness.writes, []);

  // 每个关键词都带时间过滤器（默认跟随 xDays=30），避免搜索结果返回旧帖。
  const searchGotos = harness.calls.filter((call) => (
    call.kind === 'goto' && call.url.startsWith('https://www.facebook.com/search/posts/')
  ));
  assert.equal(searchGotos.length, 2);
  for (const call of searchGotos) {
    const url = new URL(call.url);
    assert.equal(url.searchParams.get('epa'), 'FILTERS');
    assert.ok(url.searchParams.get('filters'));
  }
});


test('stripCommentHeader: removes author and timestamp noise from comment evidence', () => {
  assert.equal(
    stripCommentHeader('Michael Elenwo · 2026年12月9日周三18:37 7小时 Send a DM to my WhatsApp number 08032897398', 'Michael Elenwo'),
    'Send a DM to my WhatsApp number 08032897398',
  );
  assert.equal(
    stripCommentHeader('Chimezie El-Nathan · 2026年12月9日周三18:57 7小时 Pls if u have 2009-2011 Corolla, drop videos', 'Chimezie El-Nathan'),
    'Pls if u have 2009-2011 Corolla, drop videos',
  );
  assert.equal(stripCommentHeader('How much?', null), 'How much?');
  // 不知道作者名时仍能剥掉「名字 · 日期」头部，并从中解析出作者名。
  assert.equal(
    stripCommentHeader('Moserano Willykenny · 2026年12月10日周四02:02 16分钟 Is this item still available?', null),
    'Is this item still available?',
  );
  assert.equal(commentHeaderName('Moserano Willykenny · 2026年12月10日周四02:02 16分钟 Is this item still available?'), 'Moserano Willykenny');
  assert.equal(commentHeaderName('How much?'), null);
});
