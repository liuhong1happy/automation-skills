import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  buildLeadResult,
  classifyCarSale,
  classifyIntent,
  computeDeadline,
  extractCarFields,
  extractLocation,
  extractModel,
  extractPrice,
  isWithinWindow,
  mergeRepliers,
  normalizeLeadPost,
  normalizeParams,
  normalizeReplier,
  normalizeUser,
  parseFacebookTime,
  shouldReportCommentsUnavailable,
} from '../src/params.mjs';

const NOW = new Date('2026-11-21T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function expectInputError(fn, message) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, 'invalid_params', message);
    return true;
  });
}

test('normalizeParams: applies documented defaults', () => {
  const params = normalizeParams();
  assert.equal(params.accountRef, 'facebook-main');
  assert.equal(params.windowDays, 3);
  assert.equal(params.maxUsers, 20);
  assert.equal(params.maxPostsPerUser, 10);
  assert.equal(params.includeRepliers, true);
  assert.equal(params.headless, false);
  assert.equal(params.timeoutMs, 600000);
  assert.equal(params.profileDir, null);
});

test('normalizeParams: windowDays accepts 1..7 and integer strings', () => {
  assert.equal(normalizeParams({ windowDays: 1 }).windowDays, 1);
  assert.equal(normalizeParams({ windowDays: 7 }).windowDays, 7);
  assert.equal(normalizeParams({ windowDays: '5' }).windowDays, 5);
});

test('normalizeParams: rejects out-of-range windowDays', () => {
  for (const windowDays of [0, 8, -1, 2.5, 'week', true]) {
    expectInputError(() => normalizeParams({ windowDays }), `windowDays=${windowDays}`);
  }
});

test('normalizeParams: maxUsers and maxPostsPerUser boundaries are inclusive', () => {
  assert.equal(normalizeParams({ maxUsers: 1 }).maxUsers, 1);
  assert.equal(normalizeParams({ maxUsers: 100 }).maxUsers, 100);
  assert.equal(normalizeParams({ maxUsers: '20' }).maxUsers, 20);
  assert.equal(normalizeParams({ maxPostsPerUser: 1 }).maxPostsPerUser, 1);
  assert.equal(normalizeParams({ maxPostsPerUser: 50 }).maxPostsPerUser, 50);
});

test('normalizeParams: rejects out-of-range maxUsers / maxPostsPerUser', () => {
  for (const maxUsers of [0, 101, -1, 1.5, 'many']) {
    expectInputError(() => normalizeParams({ maxUsers }), `maxUsers=${maxUsers}`);
  }
  for (const maxPostsPerUser of [0, 51, -1, 2.5, 'many']) {
    expectInputError(() => normalizeParams({ maxPostsPerUser }), `maxPostsPerUser=${maxPostsPerUser}`);
  }
});

test('normalizeParams: booleans must be real booleans', () => {
  assert.equal(normalizeParams({ includeRepliers: false }).includeRepliers, false);
  assert.equal(normalizeParams({ headless: true }).headless, true);
  expectInputError(() => normalizeParams({ includeRepliers: 'true' }));
  expectInputError(() => normalizeParams({ headless: 0 }));
});

test('normalizeParams: clamps timeoutMs to 60000..1800000', () => {
  assert.equal(normalizeParams({ timeoutMs: 1 }).timeoutMs, 60000);
  assert.equal(normalizeParams({ timeoutMs: 9999999 }).timeoutMs, 1800000);
  assert.equal(normalizeParams({ timeoutMs: 900000 }).timeoutMs, 900000);
  assert.equal(normalizeParams({ timeoutMs: '600000' }).timeoutMs, 600000);
  expectInputError(() => normalizeParams({ timeoutMs: 'soon' }));
});

test('normalizeParams: accountRef and profileDir are validated', () => {
  assert.equal(normalizeParams({ accountRef: 'fb-alt' }).accountRef, 'fb-alt');
  assert.equal(normalizeParams({ accountRef: 'fb_main.2' }).accountRef, 'fb_main.2');
  assert.equal(normalizeParams({ profileDir: '/tmp/profile' }).profileDir, '/tmp/profile');
  expectInputError(() => normalizeParams({ accountRef: '' }));
  expectInputError(() => normalizeParams({ accountRef: 42 }));
  // Path characters must fail as invalid_params, before ensureProfileDir runs.
  expectInputError(() => normalizeParams({ accountRef: 'bad/name' }));
  expectInputError(() => normalizeParams({ accountRef: '../escape' }));
  expectInputError(() => normalizeParams({ accountRef: '.' }));
  expectInputError(() => normalizeParams({ accountRef: '..' }));
  expectInputError(() => normalizeParams({ accountRef: 'a'.repeat(65) }));
  expectInputError(() => normalizeParams({ profileDir: 'relative/profile' }));
});

test('computeDeadline: uses the smaller budget and reserves cleanup time', () => {
  const start = 1000;
  assert.equal(computeDeadline(start, 600000, null), start + 585000);
  assert.equal(computeDeadline(start, 600000, 120000), start + 105000);
  assert.equal(computeDeadline(start, 1800000, 1800000), start + 1785000);
  // 外部预算小于预留时压缩预留，至少留 1s 工作窗口，且不超过外部预算。
  assert.equal(computeDeadline(start, 600000, 10000), start + 1000);
  assert.equal(computeDeadline(start, 600000, 3000), start + 1000);
});

test('parseFacebookTime: parses ISO datetimes from <time datetime>', () => {
  const parsed = parseFacebookTime('2026-11-20T09:30:00.000Z', NOW);
  assert.ok(parsed instanceof Date);
  assert.equal(parsed.toISOString(), '2026-11-20T09:30:00.000Z');
});

test('parseFacebookTime: parses English relative labels', () => {
  assert.equal(parseFacebookTime('3 hrs ago', NOW).getTime(), NOW.getTime() - 3 * 3600000);
  assert.equal(parseFacebookTime('2d', NOW).getTime(), NOW.getTime() - 2 * DAY_MS);
  assert.equal(parseFacebookTime('5 mins', NOW).getTime(), NOW.getTime() - 5 * 60000);
  assert.equal(parseFacebookTime('just now', NOW).getTime(), NOW.getTime());
  assert.equal(parseFacebookTime('yesterday', NOW).getTime(), NOW.getTime() - DAY_MS);
});

test('parseFacebookTime: parses Chinese relative labels', () => {
  assert.equal(parseFacebookTime('3小时前', NOW).getTime(), NOW.getTime() - 3 * 3600000);
  assert.equal(parseFacebookTime('2天前', NOW).getTime(), NOW.getTime() - 2 * DAY_MS);
  assert.equal(parseFacebookTime('昨天 10:00', NOW).getTime(), NOW.getTime() - DAY_MS);
  assert.equal(parseFacebookTime('刚刚', NOW).getTime(), NOW.getTime());
});

test('parseFacebookTime: maps weekday labels to the most recent past weekday', () => {
  // 2026-11-21 是周六，最近的周一是 11-16。
  assert.equal(parseFacebookTime('Monday', NOW).toISOString(), '2026-11-16T12:00:00.000Z');
  assert.equal(parseFacebookTime('Saturday', NOW).toISOString(), '2026-11-14T12:00:00.000Z');
});

test('parseFacebookTime: parses month-name and D Month labels', () => {
  assert.equal(parseFacebookTime('12 November', NOW).toISOString(), '2026-11-12T12:00:00.000Z');
  assert.equal(parseFacebookTime('November 12', NOW).toISOString(), '2026-11-12T12:00:00.000Z');
  assert.equal(parseFacebookTime('12 Nov 2025', NOW).toISOString(), '2025-11-12T12:00:00.000Z');
  assert.equal(parseFacebookTime('12th November', NOW).toISOString(), '2026-11-12T12:00:00.000Z');
  assert.equal(parseFacebookTime('November 12th', NOW).toISOString(), '2026-11-12T12:00:00.000Z');
  assert.equal(parseFacebookTime('11月12日', NOW).toISOString(), '2026-11-12T12:00:00.000Z');
  assert.equal(parseFacebookTime('2025年11月12日', NOW).toISOString(), '2025-11-12T12:00:00.000Z');
});

test('parseFacebookTime: unknown input returns null instead of guessing', () => {
  assert.equal(parseFacebookTime('', NOW), null);
  assert.equal(parseFacebookTime(null, NOW), null);
  assert.equal(parseFacebookTime(42, NOW), null);
  assert.equal(parseFacebookTime('not a time', NOW), null);
});

test('isWithinWindow: inclusive lower boundary and documented handles', () => {
  assert.equal(isWithinWindow(new Date(NOW.getTime() - 3 * DAY_MS), 3, NOW), true);
  assert.equal(isWithinWindow(new Date(NOW.getTime() - 3 * DAY_MS - 1000), 3, NOW), false);
  assert.equal(isWithinWindow('3 days ago', 3, NOW), true);
  assert.equal(isWithinWindow('4 days ago', 3, NOW), false);
  assert.equal(isWithinWindow('2 days ago', 1, NOW), false);
});

test('isWithinWindow: tolerance for clock skew, rejects older future dates', () => {
  assert.equal(isWithinWindow(new Date(NOW.getTime() + 60 * 60000), 3, NOW), true);
  assert.equal(isWithinWindow(new Date(NOW.getTime() + 2 * 3600000), 3, NOW), false);
});

test('isWithinWindow: null or unparsable timestamps do not pass', () => {
  assert.equal(isWithinWindow(null, 3, NOW), false);
  assert.equal(isWithinWindow('not a time', 3, NOW), false);
  assert.equal(isWithinWindow('2 days ago', 0, NOW), false);
});

test('classifyCarSale: recognises English car-sale posts', () => {
  const result = classifyCarSale('2015 Toyota Camry for sale, price N8,500,000 in Lagos');
  assert.equal(result.isCarSale, true);
  assert.ok(result.matchedKeywords.includes('toyota'));
  assert.ok(result.matchedKeywords.includes('camry'));
  assert.ok(result.categories.includes('price'));
});

test('classifyCarSale: recognises Nigerian dealer wording with condition/mileage', () => {
  const result = classifyCarSale('Clean foreign used Lexus RX 350, 2018, 45,000km, Abuja');
  assert.equal(result.isCarSale, true);
  assert.ok(result.matchedKeywords.includes('foreign used'));
  assert.ok(result.matchedKeywords.includes('45,000km'));
});

test('classifyCarSale: recognises Chinese car-sale posts', () => {
  const result = classifyCarSale('出售2019年丰田凯美瑞，价格18万，车在成都，跑了5万公里');
  assert.equal(result.isCarSale, true);
  assert.ok(result.matchedKeywords.includes('出售'));
  assert.ok(result.matchedKeywords.includes('18万'));
});

test('classifyCarSale: ignores posts without a strong trade signal', () => {
  assert.equal(classifyCarSale('Beautiful sunset at the beach').isCarSale, false);
  assert.equal(classifyCarSale('My car is at the mechanic today').isCarSale, false);
  assert.equal(classifyCarSale('Toyota is my favourite brand').isCarSale, false);
  assert.equal(classifyCarSale('').isCarSale, false);
});

test('classifyCarSale: rejects verified false positives from weak words', () => {
  for (const text of [
    'Got my new car today',
    'Just washed my car, very clean',
    'Used car market is slow',
    'Auto repair services available',
    'Swift delivery available nationwide',
    'The Odyssey concert, tickets available',
    'Wrangler jeans for sale',
    'Night patrol available',
    'Vogue magazine available',
  ]) {
    assert.equal(classifyCarSale(text).isCarSale, false, text);
  }
});

test('classifyCarSale: generic model names still work with a brand/year signal', () => {
  assert.equal(classifyCarSale('Jeep Wrangler 2019 for sale').isCarSale, true);
  assert.equal(classifyCarSale('Honda Odyssey 2018, N6.5m').isCarSale, true);
  assert.equal(classifyCarSale('Suzuki Swift 2019 for sale').isCarSale, true);
  assert.equal(classifyCarSale('Range Rover Vogue 2017 for sale').isCarSale, true);
});

test('extractCarFields: English model, Nigerian price and location', () => {
  assert.deepEqual(
    extractCarFields('2015 Toyota Camry going for N8,500,000 in Lagos'),
    { model: 'Toyota Camry', price: 'N8,500,000', location: 'Lagos' },
  );
});

test('extractCarFields: USD prices and Port Harcourt', () => {
  assert.deepEqual(
    extractCarFields('Lexus RX 350 2018, USD 12,800, Port Harcourt'),
    { model: 'Lexus RX 350', price: 'USD 12,800', location: 'Port Harcourt' },
  );
});

test('extractCarFields: naira symbol and compact millions', () => {
  assert.deepEqual(
    extractCarFields('Honda CR-V 2019 ₦9.5m Abuja'),
    { model: 'Honda CR-V', price: '₦9.5m', location: 'Abuja' },
  );
});

test('extractCarFields: Chinese text', () => {
  assert.deepEqual(
    extractCarFields('出售2019年丰田凯美瑞，价格18万，车在成都，跑了5万公里'),
    { model: 'Toyota Camry', price: '18万', location: '成都' },
  );
});

test('extractCarFields: never invents missing fields', () => {
  assert.deepEqual(
    extractCarFields('Mercedes Benz GLE 2017, 15 million, Kano'),
    { model: 'Mercedes-Benz GLE', price: null, location: 'Kano' },
  );
  assert.deepEqual(
    extractCarFields('Toyota Camry 2019'),
    { model: 'Toyota Camry', price: null, location: null },
  );
  assert.deepEqual(
    extractCarFields('nothing useful here'),
    { model: null, price: null, location: null },
  );
});

test('extractCarFields: mileage comma numbers are not treated as prices', () => {
  assert.equal(extractPrice('2018 Lexus RX 350 with 45,000km mileage'), null);
  assert.equal(extractPrice('Toyota Camry 2019, 45,000 km'), null);
  assert.equal(extractPrice('Price 2,500,000 in Ibadan'), '2,500,000');
  assert.deepEqual(
    extractCarFields('Price 2,500,000 in Ibadan'),
    { model: null, price: '2,500,000', location: 'Ibadan' },
  );
});

test('extractPrice: Nigerian million shorthand "6.5m"', () => {
  assert.equal(extractPrice('Going for 6.5m in Lagos'), '6.5m');
  assert.equal(extractPrice('6.5M'), '6.5M');
  assert.equal(extractPrice('6.5m naira'), '6.5m naira');
  // 里程/距离不能被当成价格。
  assert.equal(extractPrice('6.5 miles away'), null);
  assert.equal(extractPrice('6.5 km covered'), null);
});

test('extractModel: canonicalises brand and model aliases', () => {
  assert.equal(extractModel('toyota rav 4 available'), 'Toyota RAV4');
  assert.equal(extractModel('benz c300 for sale'), 'Mercedes-Benz C300');
  assert.equal(extractModel('Honda CRV 2018'), 'Honda CR-V');
  assert.equal(extractModel('clean lexus rx350'), 'Lexus RX 350');
  assert.equal(extractModel('no car here'), null);
});

test('extractLocation: picks the earliest known Nigerian or Chinese city', () => {
  assert.equal(extractLocation('Location: Lagos State'), 'Lagos');
  assert.equal(extractLocation('available in Port Harcourt'), 'Port Harcourt');
  assert.equal(extractLocation('车在成都，可以看车'), '成都');
  assert.equal(extractLocation('somewhere else entirely'), null);
});

test('classifyIntent: buy beats ask and keeps matched keywords', () => {
  const result = classifyIntent("I'm interested, how much?");
  assert.equal(result.intent, 'buy');
  assert.ok(result.matchedKeywords.includes('interested'));
});

test('classifyIntent: detects asking for price/availability/contact', () => {
  for (const comment of [
    'How much is this car?',
    'Is it still available?',
    'PM me your price',
    '多少钱？',
    'Price?',
  ]) {
    assert.equal(classifyIntent(comment).intent, 'ask', comment);
  }
  assert.ok(classifyIntent('How much is this car?').matchedKeywords.includes('how much'));
  assert.ok(classifyIntent('多少钱？').matchedKeywords.includes('多少钱'));
});

test('classifyIntent: negations never count as buy', () => {
  for (const comment of [
    'Not interested',
    "I'm not buying",
    'No longer interested',
    'I am not ready to buy',
    "I don't want to buy",
    '我不买',
    '不感兴趣',
    '买不起',
  ]) {
    assert.notEqual(classifyIntent(comment).intent, 'buy', comment);
  }
  assert.equal(classifyIntent('Not interested').intent, 'other');
  assert.equal(classifyIntent("I'm not buying").intent, 'other');
  assert.equal(classifyIntent('我不买').intent, 'other');
});

test('classifyIntent: generic ask terms need car/price context', () => {
  assert.equal(classifyIntent('PM me').intent, 'other');
  assert.equal(classifyIntent('Details?').intent, 'other');
  assert.equal(classifyIntent('Contact me').intent, 'other');
  assert.equal(classifyIntent('Where are you?').intent, 'other');
  assert.equal(classifyIntent('Where is the car?').intent, 'ask');
  assert.equal(classifyIntent('PM me your price').intent, 'ask');
  assert.equal(classifyIntent("What's the condition of the car?").intent, 'ask');
});

test('classifyIntent: Chinese and English buying intent', () => {
  assert.equal(classifyIntent('我要买，请联系我').intent, 'buy');
  assert.equal(classifyIntent('想要这台车').intent, 'buy');
  assert.equal(classifyIntent('Serious buyer here').intent, 'buy');
});

test('classifyIntent: unrelated comments are other', () => {
  assert.deepEqual(classifyIntent('Nice car'), { intent: 'other', matchedKeywords: [] });
  assert.deepEqual(classifyIntent(''), { intent: 'other', matchedKeywords: [] });
  assert.equal(classifyIntent('Beautiful weather today').intent, 'other');
});

test('normalizeReplier: computes intent when absent and keeps explicit intent', () => {
  const computed = normalizeReplier({
    userId: ' 42 ',
    profileUrl: ' https://www.facebook.com/john.doe ',
    name: ' John ',
    comment: '多少钱？',
  });
  assert.deepEqual(computed, {
    userId: '42',
    profileUrl: 'https://www.facebook.com/john.doe',
    name: 'John',
    comment: '多少钱？',
    intent: 'ask',
    matchedKeywords: ['多少钱', '多少'],
    sourcePostUrl: null,
    car: null,
  });

  const explicit = normalizeReplier({
    name: 'Jane',
    comment: 'thanks',
    intent: 'buy',
    matchedKeywords: ['want to buy'],
  });
  assert.equal(explicit.intent, 'buy');
  assert.deepEqual(explicit.matchedKeywords, ['want to buy']);

  assert.deepEqual(normalizeReplier(null), {
    userId: null,
    profileUrl: null,
    name: null,
    comment: null,
    intent: 'other',
    matchedKeywords: [],
    sourcePostUrl: null,
    car: null,
  });
});

test('normalizeLeadPost: extracts car fields from text when car is absent', () => {
  assert.deepEqual(
    normalizeLeadPost({ url: ' u ', text: 'Honda CR-V 2019 ₦9.5m Abuja', postedAt: ' t ' }),
    {
      url: 'u',
      text: 'Honda CR-V 2019 ₦9.5m Abuja',
      postedAt: 't',
      car: { model: 'Honda CR-V', price: '₦9.5m', location: 'Abuja' },
    },
  );
});

test('normalizeUser: missing arrays become empty and nulls are preserved', () => {
  assert.deepEqual(normalizeUser({}), {
    name: null,
    profileUrl: null,
    posts: [],
    repliers: [],
  });
  const user = normalizeUser({ name: ' Dealer ', posts: 'not-an-array', repliers: null });
  assert.equal(user.name, 'Dealer');
  assert.deepEqual(user.posts, []);
  assert.deepEqual(user.repliers, []);
});

test('mergeRepliers: excludes the seller and keeps strongest intent with post context', () => {
  const map = new Map();
  mergeRepliers(map, [
    { profileUrl: 'https://www.facebook.com/seller', name: 'Seller', comment: 'I am the seller' },
    { profileUrl: 'https://www.facebook.com/john', name: 'John', comment: 'How much?' },
  ], {
    sellerProfileUrl: 'https://www.facebook.com/seller',
    postUrl: 'https://www.facebook.com/seller/posts/1',
    car: { model: 'Toyota Camry', price: 'N8,500,000', location: 'Lagos' },
  });

  assert.equal(map.has('https://www.facebook.com/seller'), false);
  const john = map.get('https://www.facebook.com/john');
  assert.equal(john.intent, 'ask');
  assert.equal(john.sourcePostUrl, 'https://www.facebook.com/seller/posts/1');
  assert.deepEqual(john.car, { model: 'Toyota Camry', price: 'N8,500,000', location: 'Lagos' });

  // 同一用户第二条回复意向更强时替换，并把归属帖子更新为更强的这条。
  mergeRepliers(map, [
    { profileUrl: 'https://www.facebook.com/john', name: 'John', comment: "I'm interested" },
  ], {
    postUrl: 'https://www.facebook.com/seller/posts/2',
    car: { model: 'Lexus RX 350', price: null, location: null },
  });
  const updated = map.get('https://www.facebook.com/john');
  assert.equal(updated.intent, 'buy');
  assert.equal(updated.sourcePostUrl, 'https://www.facebook.com/seller/posts/2');
  assert.equal(updated.car.model, 'Lexus RX 350');

  // 较弱的意向不能覆盖已有强意向。
  mergeRepliers(map, [
    { profileUrl: 'https://www.facebook.com/john', name: 'John', comment: 'Nice car' },
  ], { postUrl: 'https://www.facebook.com/seller/posts/3' });
  assert.equal(map.get('https://www.facebook.com/john').intent, 'buy');
});

test('shouldReportCommentsUnavailable: only when visible > 0 and extracted = 0', () => {
  assert.equal(shouldReportCommentsUnavailable(5, 0), true);
  assert.equal(shouldReportCommentsUnavailable(1, 0), true);
  assert.equal(shouldReportCommentsUnavailable(0, 0), false);
  assert.equal(shouldReportCommentsUnavailable(5, 2), false);
  assert.equal(shouldReportCommentsUnavailable(null, 0), false);
});

test('buildLeadResult: dedupes skipped and prioritizes non-routine reasons', () => {
  const result = buildLeadResult({
    users: [],
    skipped: [
      { stage: 'post', target: 'a', reason: 'outside_window' },
      { stage: 'post', target: 'a', reason: 'outside_window' },
      { stage: 'repliers', target: 'b', reason: 'comments_unavailable' },
      { stage: 'post', target: 'c', reason: 'posted_at_unknown' },
    ],
  });
  assert.deepEqual(
    result.skipped.map((entry) => entry.reason),
    ['comments_unavailable', 'outside_window', 'posted_at_unknown'],
  );
  assert.equal(result.skipped.length, 3);
});

test('buildLeadResult: fixed key order, derived counts and totalLeads', () => {
  const result = buildLeadResult({
    users: [
      {
        name: 'Dealer',
        profileUrl: 'https://www.facebook.com/dealer',
        posts: [
          {
            url: 'https://www.facebook.com/dealer/posts/1',
            text: 'Toyota Camry for sale N8,500,000 Lagos',
            postedAt: '2026-11-20T10:00:00.000Z',
          },
        ],
        repliers: [
          { profileUrl: 'https://www.facebook.com/john.doe', name: 'John', comment: 'How much is this car?' },
          { profileUrl: 'https://www.facebook.com/jane', name: 'Jane', comment: 'Nice car' },
        ],
      },
    ],
    scannedUsers: 3,
    scannedPosts: 4,
    skipped: [{ stage: 'post', target: 'x', reason: 'outside_window' }],
    tookMs: 1234.6,
  });

  assert.deepEqual(Object.keys(result), [
    'users', 'scannedUsers', 'scannedPosts', 'totalLeads', 'skipped', 'tookMs',
  ]);
  assert.equal(result.scannedUsers, 3);
  assert.equal(result.scannedPosts, 4);
  assert.equal(result.totalLeads, 1);
  assert.equal(result.tookMs, 1235);
  assert.deepEqual(result.skipped, [{ stage: 'post', target: 'x', reason: 'outside_window' }]);
  assert.deepEqual(result.users[0].posts[0].car, {
    model: 'Toyota Camry',
    price: 'N8,500,000',
    location: 'Lagos',
  });
  assert.equal(result.users[0].repliers[0].intent, 'ask');
  assert.equal(result.users[0].repliers[1].intent, 'other');
});

test('buildLeadResult: empty input still returns the documented shape', () => {
  const result = buildLeadResult({});
  assert.deepEqual(result, {
    users: [],
    scannedUsers: 0,
    scannedPosts: 0,
    totalLeads: 0,
    skipped: [],
    tookMs: 0,
  });
});
