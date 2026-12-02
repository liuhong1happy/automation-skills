// Execute-level coverage for facebook.vehicle_scan with a mock SDK.
// No browser, no network, no LLM.

import test from 'node:test';
import assert from 'node:assert/strict';

import { execute } from '../src/skill.mjs';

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
        const card = cards.find((item) => Array.isArray(item.hrefs) && item.hrefs.includes(currentUrl));
        if (!card) return null;
        return {
          text: card.text ?? null,
          authorHref: card.authorHref ?? null,
          authorName: card.authorName ?? null,
          postedAt: card.postedAt ?? null,
        };
      }
      if (name === 'extractGroupInfo') return opts.groupInfo ?? null;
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
    press: (...args) => writes.push({ method: 'keyboard.press', args }),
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

function comment(profileSlug, uid, name, text, { hoursAgo = 1, commentHref = null } = {}) {
  return {
    ariaLabel: `Comment by ${name}`,
    anchors: [{ href: `/${profileSlug}`, text: name }],
    comment: text,
    postedAt: recentIso(hoursAgo),
    userId: uid,
    commentHref,
  };
}

const GROUP_URL = 'https://www.facebook.com/groups/123456';
const SELL_URL = 'https://www.facebook.com/groups/123456/posts/9001';
const NOISE_URL = 'https://www.facebook.com/groups/123456/posts/9002';
const PHOTO_URL = 'https://www.facebook.com/groups/123456/posts/9003';

function groupCards() {
  return [
    {
      text: '2019 Toyota Camry for sale, price N8,500,000, 45,000km',
      hrefs: [SELL_URL],
      authorHref: '/alphamotors',
      authorName: 'Alpha Motors',
      postedAt: recentIso(),
      commentCount: 4,
    },
    {
      text: 'We are hiring a cashier for our restaurant',
      hrefs: [NOISE_URL],
      authorHref: '/carfan',
      authorName: 'Car Fan',
      postedAt: recentIso(),
      commentCount: 0,
    },
    {
      text: null,
      hrefs: [PHOTO_URL],
      authorHref: '/carfan',
      authorName: 'Car Fan',
      postedAt: recentIso(),
      commentCount: 2,
    },
  ];
}

test('execute: group scan reports every opened post and inquiry comments', async () => {
  const harness = makeHarness({
    feedPostsFor: (url) => (url.includes('/groups/123456') ? groupCards() : []),
    commentsFor: (url) => {
      if (url !== SELL_URL) return [];
      return [
        comment('john.buyer', '9001', 'John Buyer', 'How much is this car?', { commentHref: `${SELL_URL}?comment_id=777` }),
        comment('nice.guy', '9002', 'Nice Guy', 'Nice ride'),
      ];
    },
  });

  const report = await execute({
    params: {
      source: 'group',
      groupUrls: [GROUP_URL],
      includeComments: true,
      maxCommentsPerPost: 5,
    },
    ctx: harness.ctx,
  });

  assert.deepEqual(Object.keys(report), [
    'site', 'sourceMode', 'posts', 'inquiries', 'counts', 'skipped', 'tookMs',
  ]);
  assert.equal(report.site, 'facebook.com');
  assert.equal(report.sourceMode, 'group');
  assert.equal(report.posts.length, 3);
  assert.deepEqual(report.counts, { posts: 3, inquiries: 1, skipped: 0 });
  assert.deepEqual(report.skipped, []);

  const sell = report.posts.find((entry) => entry.url === SELL_URL);
  assert.equal(sell.text.startsWith('2019 Toyota Camry'), true);
  assert.equal(sell.postedAt.length > 0, true);
  assert.deepEqual(sell.group, {
    id: '123456',
    url: GROUP_URL,
    name: '',
  });
  assert.equal(sell.author.name, 'Alpha Motors');
  assert.equal(sell.author.profileUrl, 'https://www.facebook.com/alphamotors');
  // 卡片可见评论数 4 优先；抽到 2 条不会把它改小。
  assert.equal(sell.commentCount, 4);
  assert.equal(sell.dealerType, 'dealer');
  assert.equal(sell.dict.brand, 'Toyota');
  assert.equal(sell.dict.model, 'Camry');
  assert.equal(sell.dict.year, 2019);
  assert.equal(sell.dict.price, 8500000);
  assert.equal(sell.dict.priceText, 'N8,500,000');
  assert.equal(sell.dict.currency, 'NGN');
  assert.equal(sell.dict.condition, 'unknown');

  // 无车型的招聘帖仍然上报，dict 是固定空形状，不伪造车型。
  const noise = report.posts.find((entry) => entry.url === NOISE_URL);
  assert.ok(noise);
  assert.equal(noise.dict.brand, '');
  assert.equal(noise.dict.model, '');
  assert.equal(noise.dict.year, null);
  assert.equal(noise.dict.price, null);
  assert.equal(noise.dict.condition, 'unknown');

  // 图片帖正文为空也要上报。
  const photo = report.posts.find((entry) => entry.url === PHOTO_URL);
  assert.ok(photo);
  assert.equal(photo.text, '');
  assert.equal(photo.dict.brand, '');

  assert.equal(report.inquiries.length, 1);
  const [inquiry] = report.inquiries;
  assert.equal(inquiry.postUrl, SELL_URL);
  assert.equal(inquiry.commentUrl, `${SELL_URL}?comment_id=777`);
  assert.equal(inquiry.text, 'How much is this car?');
  assert.equal(inquiry.author.name, 'John Buyer');
  assert.equal(inquiry.author.profileUrl, 'https://www.facebook.com/john.buyer');
  assert.ok(inquiry.matchedTerms.length > 0);
  assert.ok(inquiry.confidence > 0.6 && inquiry.confidence <= 0.9);
  assert.equal(inquiry.postedAt.length > 0, true);
});

test('execute: comments_unavailable is reported and never fabricated', async () => {
  const harness = makeHarness({
    feedPostsFor: (url) => (url.includes('/groups/123456') ? [groupCards()[0]] : []),
    commentThreadFor: () => ({ comments: [], visibleCount: 7 }),
  });

  const report = await execute({
    params: { source: 'group', groupUrls: [GROUP_URL], includeComments: true },
    ctx: harness.ctx,
  });

  assert.equal(report.posts.length, 1);
  assert.equal(report.inquiries.length, 0);
  assert.equal(report.counts.inquiries, 0);
  const unavailable = report.skipped.filter((entry) => entry.reason === 'comments_unavailable');
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0].stage, 'comments');
  assert.equal(unavailable[0].target, SELL_URL);
});

test('execute: batchKey is written only when supplied', async () => {
  const harness = makeHarness({
    feedPostsFor: (url) => (url.includes('/groups/123456') ? [groupCards()[0]] : []),
  });
  const report = await execute({
    params: {
      source: 'group',
      groupUrls: [GROUP_URL],
      includeComments: false,
      batchKey: 'scan-2026-12-02',
    },
    ctx: harness.ctx,
  });
  assert.equal(report.batchKey, 'scan-2026-12-02');
  assert.equal(report.inquiries.length, 0);
  assert.equal(report.posts.length, 1);
});

test('execute: maxPosts caps reported posts', async () => {
  const harness = makeHarness({
    feedPostsFor: (url) => (url.includes('/groups/123456') ? groupCards() : []),
  });
  const report = await execute({
    params: {
      source: 'group',
      groupUrls: [GROUP_URL],
      includeComments: false,
      maxPosts: 2,
    },
    ctx: harness.ctx,
  });
  assert.equal(report.posts.length, 2);
  assert.equal(report.counts.posts, 2);
  assert.ok(report.skipped.some((entry) => entry.reason === 'post_limit_reached'));
});

test('execute: missing year/price stay null in dict, never 0', async () => {
  const url = 'https://www.facebook.com/groups/123456/posts/9010';
  const harness = makeHarness({
    feedPostsFor: (target) => (target.includes('/groups/123456')
      ? [{
        text: 'Toyota Camry for sale, clean interior',
        hrefs: [url],
        authorHref: '/alphamotors',
        authorName: 'Alpha Motors',
        postedAt: recentIso(),
      }]
      : []),
  });
  const report = await execute({
    params: { source: 'group', groupUrls: [GROUP_URL], includeComments: false },
    ctx: harness.ctx,
  });
  assert.equal(report.posts.length, 1);
  assert.equal(report.posts[0].dict.brand, 'Toyota');
  assert.equal(report.posts[0].dict.model, 'Camry');
  assert.equal(report.posts[0].dict.year, null);
  assert.equal(report.posts[0].dict.price, null);
  assert.equal(report.posts[0].dict.priceText, '');
});

test('execute: following lists feed profile posts, including no-vehicle posts', async () => {
  const profileUrl = 'https://www.facebook.com/alphamotors';
  const p1 = 'https://www.facebook.com/alphamotors/posts/1';
  const p2 = 'https://www.facebook.com/alphamotors/posts/2';
  const harness = makeHarness({
    listCandidates: (kind) => (kind === 'following' ? [{ href: '/alphamotors', text: 'Alpha Motors' }] : []),
    headerFor: () => ({ name: 'Alpha Motors', headline: 'Car dealer in Lagos, Nigeria', links: [] }),
    postsFor: (url, round) => {
      if (new URL(url).pathname !== '/alphamotors' || round > 0) return [];
      return [
        {
          hrefs: [p1],
          text: '2019 Toyota Camry for sale, price N8,500,000',
          postedAt: recentIso(),
          commentCount: 1,
        },
        {
          hrefs: [p2],
          text: 'Happy new month to all our customers',
          postedAt: recentIso(),
          commentCount: 0,
        },
      ];
    },
    commentsFor: (url) => (url === p1
      ? [comment('john.buyer', '9001', 'John Buyer', 'Last price?')]
      : []),
  });

  const report = await execute({
    params: { source: 'following', maxPeople: 5, includeComments: true },
    ctx: harness.ctx,
  });

  assert.equal(report.sourceMode, 'following');
  assert.equal(report.posts.length, 2);
  assert.equal(report.posts[0].url, p1);
  assert.equal(report.posts[0].dict.brand, 'Toyota');
  assert.equal(report.posts[0].author.name, 'Alpha Motors');
  assert.equal(report.posts[0].group.id, '');
  assert.equal(report.posts[1].url, p2);
  assert.equal(report.posts[1].dict.brand, '');
  assert.equal(report.inquiries.length, 1);
  assert.equal(report.inquiries[0].text, 'Last price?');
});
