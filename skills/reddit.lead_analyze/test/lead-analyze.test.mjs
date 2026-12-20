import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  analyzeRedditLeads,
  classifyTexts,
  detectCountryInText,
  extractPrice,
  extractVehiclesFromText,
  extractYear,
  humanizeSubreddit,
  inferCountryForItems,
  inferLanguage,
  isBotOrDeletedAuthor,
  isPriceInquiry,
  matchPriceAskSignals,
  normalizeParams,
} from '../src/lib.mjs';
import {
  analyzeRedditLeads as skillAnalyze,
  execute,
  id as skillId,
  version as skillVersion,
} from '../src/skill.mjs';

test('classifyTexts 识别 buyer_intent / dealer / importer / procurement / buyer', () => {
  const buyer = classifyTexts(['Looking for a Toyota Camry 2015, my budget is $12,000. Where can I buy?']);
  assert.equal(buyer.leadType, 'buyer_intent');
  assert.ok(buyer.confidence >= 0.4);
  assert.ok(buyer.signals.includes('looking for'));
  assert.ok(buyer.signals.includes('budget'));

  const dealer = classifyTexts(['Toyota Camry 2015 for sale, price list available']);
  assert.equal(dealer.leadType, 'dealer');
  assert.ok(dealer.signals.includes('for sale'));
  assert.ok(dealer.signals.includes('price list'));

  const importer = classifyTexts(['We are importing cars and handle shipping and clearing agent']);
  assert.equal(importer.leadType, 'importer');
  assert.ok(importer.signals.includes('shipping'));

  const procurement = classifyTexts(['We do wholesale, bulk purchase, container and dealer price']);
  assert.equal(procurement.leadType, 'procurement');
  assert.ok(procurement.signals.includes('wholesale'));

  const ask = classifyTexts(['How much for the Toyota Camry?']);
  assert.equal(ask.leadType, 'buyer');
  assert.ok(ask.confidence >= 0.4);
  assert.ok(ask.signals.includes('how much'));

  const none = classifyTexts(['just saying hello to everyone']);
  assert.equal(none.leadType, '');
  assert.equal(none.confidence, 0);
  assert.deepEqual(none.signals, []);
});

test('matchPriceAskSignals / isPriceInquiry', () => {
  assert.ok(matchPriceAskSignals('How much?').includes('how much'));
  assert.ok(matchPriceAskSignals("What's the price?").includes('whats the price'));
  assert.ok(matchPriceAskSignals('Last price pls').includes('last price'));
  assert.ok(matchPriceAskSignals('DM price').includes('dm price'));

  assert.equal(isPriceInquiry('How much for the Camry?'), true);
  assert.equal(isPriceInquiry('DM price'), true);
  assert.equal(isPriceInquiry('Toyota Camry for sale, how much is okay'), false);
  assert.equal(isPriceInquiry('Nice car'), false);
});

test('extractPrice 支持币种符号/代码与 k/m 后缀', () => {
  assert.deepEqual(
    { price: extractPrice('₦1.2m').price, currency: extractPrice('₦1.2m').currency },
    { price: 1200000, currency: 'NGN' },
  );
  assert.equal(extractPrice('₦1.2m').raw.startsWith('₦1.2m'), true);
  assert.equal(extractPrice('$12,000').price, 12000);
  assert.equal(extractPrice('$12,000').currency, 'USD');
  assert.equal(extractPrice('USD 15k').price, 15000);
  assert.equal(extractPrice('NGN 1,250,000').price, 1250000);
  assert.equal(extractPrice('NGN 1,250,000').currency, 'NGN');
  assert.equal(extractPrice('GHS 50k').price, 50000);
  assert.equal(extractPrice('GHS 50k').currency, 'GHS');
  assert.equal(extractPrice('KES 1,500,000').price, 1500000);
  assert.equal(extractPrice('KES 1,500,000').currency, 'KES');
  assert.equal(extractPrice('ZAR 250,000').price, 250000);
  assert.equal(extractPrice('ZAR 250,000').currency, 'ZAR');
  assert.equal(extractPrice('£15,000').currency, 'GBP');
  assert.equal(extractPrice('€20,000').currency, 'EUR');
  assert.equal(extractPrice('1.5 million naira').price, 1500000);
  assert.equal(extractPrice('1.5 million naira').currency, 'NGN');
  assert.equal(extractPrice('12,000 USD').price, 12000);
  assert.equal(extractPrice('12,000 USD').currency, 'USD');
  assert.equal(extractPrice('my budget is 8000').price, 8000);
  assert.equal(extractPrice('my budget is 8000').currency, null);
  assert.equal(extractPrice('no money mentioned').price, null);
});

test('extractYear 范围 1980..当前+1，且不把价格当年份', () => {
  assert.equal(extractYear('Toyota Camry 2015 for sale', { nowYear: 2026 }), 2015);
  assert.equal(extractYear('2027 model', { nowYear: 2026 }), 2027);
  assert.equal(extractYear('1979 model', { nowYear: 2026 }), null);
  assert.equal(extractYear('2028 model', { nowYear: 2026 }), null);
  assert.equal(extractYear('price is $2015 only', { nowYear: 2026 }), null);
  assert.equal(extractYear('no year here', { nowYear: 2026 }), null);
});

test('extractVehiclesFromText 品牌/型号/年款/价格/币种', () => {
  const camry = extractVehiclesFromText('Toyota Camry 2015 for sale at $12,000');
  assert.equal(camry.length, 1);
  assert.equal(camry[0].brand, 'Toyota');
  assert.equal(camry[0].model, 'Camry');
  assert.equal(camry[0].year, 2015);
  assert.equal(camry[0].price, 12000);
  assert.equal(camry[0].currency, 'USD');

  const alsvin = extractVehiclesFromText('Changan Alsvin V7 2022 ₦8.5m');
  assert.equal(alsvin[0].brand, 'Changan');
  assert.equal(alsvin[0].model, 'Alsvin V7');
  assert.equal(alsvin[0].year, 2022);
  assert.equal(alsvin[0].price, 8500000);
  assert.equal(alsvin[0].currency, 'NGN');

  const two = extractVehiclesFromText('Mercedes-Benz C300 2019 and Honda CR-V 2020');
  assert.equal(two.length, 2);
  assert.equal(two[0].brand, 'Mercedes');
  assert.equal(two[0].model, 'C300');
  assert.equal(two[0].year, 2019);
  assert.equal(two[1].brand, 'Honda');
  assert.equal(two[1].model, 'CR-V');
  assert.equal(two[1].year, 2020);

  const brands = [
    ['Toyota', 'Toyota Hilux 2021'],
    ['Honda', 'Honda Civic 2018'],
    ['Lexus', 'Lexus RX350 2020'],
    ['Nissan', 'Nissan X-Trail 2019'],
    ['Hyundai', 'Hyundai Elantra 2021'],
    ['Kia', 'Kia Sportage 2020'],
    ['Ford', 'Ford Ranger 2019'],
    ['GAC', 'GAC GS3 2022'],
    ['Chery', 'Chery Tiggo 8 2023'],
    ['BYD', 'BYD Atto 3 2024'],
    ['Geely', 'Geely Coolray 2022'],
    ['Haval', 'Haval H6 2023'],
    ['Great Wall', 'Great Wall Poer 2022'],
    ['Tank', 'Tank 300 2023'],
    ['MG', 'MG HS 2022'],
    ['Isuzu', 'Isuzu D-Max 2020'],
    ['Peugeot', 'Peugeot 3008 2021'],
    ['Volkswagen', 'Volkswagen Tiguan 2019'],
    ['BMW', 'BMW X5 2020'],
    ['Audi', 'Audi Q5 2019'],
    ['Mitsubishi', 'Mitsubishi Pajero 2018'],
    ['Suzuki', 'Suzuki Swift 2021'],
    ['Mazda', 'Mazda CX-5 2020'],
    ['Subaru', 'Subaru Forester 2019'],
  ];
  for (const [brand, text] of brands) {
    const extracted = extractVehiclesFromText(text);
    assert.equal(extracted.length >= 1, true, `no brand for ${text}`);
    assert.equal(extracted[0].brand, brand, `wrong brand for ${text}`);
  }

  assert.deepEqual(extractVehiclesFromText('I love my new car'), []);
  assert.deepEqual(extractVehiclesFromText(''), []);
});

test('国家/语言推断', () => {
  assert.equal(detectCountryInText('I live in Lagos, Nigeria').countryCode, 'NG');
  assert.equal(detectCountryInText('Shipping to Accra Ghana').countryCode, 'GH');
  assert.equal(detectCountryInText('Nairobi pickup').countryCode, 'KE');
  assert.equal(detectCountryInText('Dar es Salaam port').countryCode, 'TZ');
  assert.equal(detectCountryInText('Johannesburg dealer').countryCode, 'ZA');
  assert.equal(detectCountryInText('Luanda Angola').countryCode, 'AO');
  assert.equal(detectCountryInText('Benin City, Nigeria').countryCode, 'NG');
  assert.equal(detectCountryInText('hello world'), null);
  assert.equal(humanizeSubreddit('SouthAfrica'), 'south africa');
  assert.equal(humanizeSubreddit('Cote_d_Ivoire'), 'cote d ivoire');

  assert.equal(
    inferCountryForItems([{ text: 'Looking for a car', subreddit: 'Nigeria' }]),
    'NG',
  );
  assert.equal(
    inferCountryForItems([{ text: 'I am in Accra', subreddit: 'Nigeria' }]),
    'GH',
  );
  assert.equal(
    inferCountryForItems([{ text: 'hello', subreddit: 'Cars' }], { defaultCountryCode: 'NG' }),
    'NG',
  );
  assert.equal(inferCountryForItems([{ text: 'hello', subreddit: 'Cars' }]), null);

  assert.equal(inferLanguage(['Looking for a car']), 'en');
  assert.equal(inferLanguage(['我在找车']), 'zh');
  assert.equal(inferLanguage(['je cherche une voiture au prix bas']), 'fr');
  assert.equal(inferLanguage(['ninatafuta gari bei nafuu']), 'sw');
  assert.equal(inferLanguage([]), 'en');
});

test('机器人/已删作者判定', () => {
  for (const name of ['[deleted]', '[removed]', 'AutoModerator', 'RemindMeBot', 'some_bot', '', null, undefined]) {
    assert.equal(isBotOrDeletedAuthor(name), true, `should skip ${name}`);
  }
  for (const name of ['u/Buyer_One', 'DealerOne', 'lagos_cars', 'botanist']) {
    assert.equal(isBotOrDeletedAuthor(name), false, `should keep ${name}`);
  }
});

function fixture() {
  return {
    posts: [
      {
        id: 't3_p1',
        subreddit: 'Nigeria',
        title: 'Toyota Camry 2015 for sale',
        body: 'Price ₦12m. Call me.',
        author: 'u/DealerOne',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/p1/x/',
        evidenceUrl: 'https://www.reddit.com/r/Nigeria/comments/p1/x/',
      },
      {
        id: 't3_p2',
        subreddit: 'Nigeria',
        title: 'Looking for Honda Accord 2018',
        body: 'My budget is $12,000. Where can I buy?',
        author: 'Buyer_One',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/p2/y/',
        evidenceUrl: 'https://www.reddit.com/r/Nigeria/comments/p2/y/',
      },
      {
        id: 't3_p3',
        subreddit: 'Nigeria',
        title: 'Honda Civic 2017 for sale',
        body: 'Clean tokunbo',
        author: 'DealerOne',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/p3/z/',
        evidenceUrl: 'https://www.reddit.com/r/Nigeria/comments/p3/z/',
      },
      {
        id: 't3_bot',
        subreddit: 'Nigeria',
        title: 'Auto post',
        body: 'for sale',
        author: 'AutoModerator',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/bot/auto/',
      },
      {
        id: 't3_del',
        subreddit: 'Nigeria',
        title: 'Looking for Toyota',
        body: 'budget 5000',
        author: '[deleted]',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/del/x/',
      },
    ],
    comments: [
      {
        id: 't1_c1',
        postId: 't3_p1',
        author: 'Asker',
        body: 'How much for the Toyota Camry 2015?',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/p1/x/c1/',
        evidenceUrl: 'https://www.reddit.com/r/Nigeria/comments/p1/x/c1/',
      },
      {
        id: 't1_c2',
        postId: 't3_p1',
        author: 'Procure_Boss',
        body: 'We import cars in containers, wholesale and dealer price only.',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/p1/x/c2/',
        evidenceUrl: 'https://www.reddit.com/r/Nigeria/comments/p1/x/c2/',
      },
      {
        id: 't1_c1',
        postId: 't3_p1',
        author: 'Other',
        body: 'duplicate comment id',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/p1/x/dup/',
      },
      {
        id: 't1_bot',
        postId: 't3_p1',
        author: 'RemindMeBot',
        body: 'I will remind you',
        permalink: 'https://www.reddit.com/r/Nigeria/comments/p1/x/bot/',
      },
    ],
  };
}

test('analyzeRedditLeads 输出 people / vehicles / inquiries / counts / skipped', () => {
  const result = analyzeRedditLeads(fixture());
  assert.equal(result.platform, 'reddit');
  assert.deepEqual(result.counts, {
    people: 4,
    vehicles: 4,
    inquiries: 1,
  });

  const dealer = result.people.find((p) => p.uid === 'dealerone');
  assert.ok(dealer);
  assert.equal(dealer.username, 'DealerOne');
  assert.equal(dealer.name, 'DealerOne');
  assert.equal(dealer.platform, 'reddit');
  assert.equal(dealer.profileUrl, 'https://www.reddit.com/user/DealerOne');
  assert.equal(dealer.leadType, 'dealer');
  assert.equal(dealer.countryCode, 'NG');
  assert.equal(dealer.language, 'en');
  assert.deepEqual(dealer.postIds, ['t3_p1', 't3_p3']);
  assert.deepEqual(dealer.commentIds, []);
  assert.equal(dealer.evidenceUrls.length, 2);
  assert.equal(dealer.evidenceUrl, dealer.evidenceUrls[0]);
  assert.ok(dealer.signals.includes('for sale'));

  const buyer = result.people.find((p) => p.uid === 'buyer_one');
  assert.equal(buyer.leadType, 'buyer_intent');
  assert.equal(buyer.countryCode, 'NG');
  assert.ok(buyer.signals.includes('looking for'));
  assert.ok(buyer.signals.includes('budget'));

  const procurement = result.people.find((p) => p.uid === 'procure_boss');
  assert.equal(procurement.leadType, 'procurement');
  assert.equal(procurement.countryCode, 'NG');
  assert.deepEqual(procurement.commentIds, ['t1_c2']);

  const asker = result.people.find((p) => p.uid === 'asker');
  assert.equal(asker.leadType, 'buyer');
  assert.deepEqual(asker.commentIds, ['t1_c1']);
  assert.ok(asker.signals.includes('how much'));

  // people 按 confidence 降序、uid 升序。
  for (let i = 1; i < result.people.length; i += 1) {
    const prev = result.people[i - 1];
    const curr = result.people[i];
    assert.ok(
      prev.confidence > curr.confidence
      || (prev.confidence === curr.confidence && prev.uid.localeCompare(curr.uid) < 0),
      'people must be sorted',
    );
  }

  // vehicles
  const camry = result.vehicles.find((v) => v.brand === 'Toyota' && v.relationType === 'sell');
  assert.ok(camry);
  assert.equal(camry.model, 'Camry');
  assert.equal(camry.year, 2015);
  assert.equal(camry.price, 12000000);
  assert.equal(camry.currency, 'NGN');
  assert.equal(camry.author, 'DealerOne');
  assert.equal(camry.evidenceUrl, 'https://www.reddit.com/r/Nigeria/comments/p1/x/');
  assert.ok(camry.confidence > 0 && camry.confidence <= 1);

  const accord = result.vehicles.find((v) => v.brand === 'Honda' && v.model === 'Accord');
  assert.ok(accord);
  assert.equal(accord.year, 2018);
  assert.equal(accord.price, 12000);
  assert.equal(accord.currency, 'USD');
  assert.equal(accord.relationType, 'buy');
  assert.equal(accord.author, 'Buyer_One');

  const civic = result.vehicles.find((v) => v.brand === 'Honda' && v.model === 'Civic');
  assert.ok(civic);
  assert.equal(civic.relationType, 'sell');
  assert.equal(civic.price, null);
  assert.equal(civic.currency, null);

  const askCamry = result.vehicles.find((v) => v.relationType === 'price_ask');
  assert.ok(askCamry);
  assert.equal(askCamry.brand, 'Toyota');
  assert.equal(askCamry.author, 'Asker');

  // inquiries
  assert.deepEqual(result.inquiries, [{
    commentId: 't1_c1',
    postId: 't3_p1',
    author: 'Asker',
    text: 'How much for the Toyota Camry 2015?',
    evidenceUrl: 'https://www.reddit.com/r/Nigeria/comments/p1/x/c1/',
    priceHint: null,
  }]);

  // skipped
  const reasons = result.skipped.map((entry) => `${entry.stage}:${entry.target}:${entry.reason}`);
  assert.ok(reasons.includes('post:t3_bot:bot_or_deleted_author'));
  assert.ok(reasons.includes('post:t3_del:bot_or_deleted_author'));
  assert.ok(reasons.includes('comment:t1_bot:bot_or_deleted_author'));
  assert.ok(reasons.some((r) => r.startsWith('comment:t1_c1:duplicate')));
});

test('analyzeRedditLeads includeDealers / minConfidence / defaultCountryCode / 原始字符串', () => {
  const noDealers = analyzeRedditLeads({ ...fixture(), includeDealers: false });
  assert.equal(noDealers.people.some((p) => p.leadType === 'dealer'), false);
  assert.ok(noDealers.skipped.some((entry) => entry.reason === 'dealers_excluded'));
  // dealer 的车辆仍保留。
  assert.ok(noDealers.vehicles.some((v) => v.author === 'DealerOne' && v.relationType === 'sell'));

  const strict = analyzeRedditLeads({ ...fixture(), minConfidence: 0.9 });
  assert.equal(strict.counts.people, 0);
  assert.ok(strict.skipped.some((entry) => entry.reason === 'low_confidence'));

  const withDefault = analyzeRedditLeads({
    defaultCountryCode: 'NG',
    posts: [{
      id: 't3_x',
      subreddit: 'Cars',
      author: 'X',
      title: 'Looking for Toyota Camry',
      body: 'budget 5000',
      permalink: 'https://www.reddit.com/r/Cars/comments/x/a/',
    }],
  });
  assert.equal(withDefault.people[0].countryCode, 'NG');

  const noDefault = analyzeRedditLeads({
    posts: [{
      id: 't3_x',
      subreddit: 'Cars',
      author: 'X',
      title: 'Looking for Toyota Camry',
      body: 'budget 5000',
      permalink: 'https://www.reddit.com/r/Cars/comments/x/a/',
    }],
  });
  assert.equal(noDefault.people[0].countryCode, null);

  // 字符串输入不崩溃；缺失作者记 skipped，乱序/缺字段降级为 null。
  const loose = analyzeRedditLeads({
    posts: ['some raw post text'],
    comments: [{ author: 'u/Someone', body: 'How much?', id: 't1_z', postId: 't3_x' }],
  });
  assert.equal(loose.people.length, 1);
  assert.equal(loose.people[0].uid, 'someone');
  assert.equal(loose.people[0].username, 'Someone');
  assert.equal(loose.inquiries[0].commentId, 't1_z');
  assert.equal(loose.inquiries[0].postId, 't3_x');
  assert.ok(loose.vehicles.length === 0);
  assert.ok(loose.skipped.some((entry) => entry.reason === 'missing_author'));
});

test('vehicles 按 (brand,model,year,price,evidenceUrl) 去重', () => {
  const result = analyzeRedditLeads({
    posts: [{
      id: 't3_dup',
      subreddit: 'Nigeria',
      author: 'Dealer',
      title: 'Toyota Camry 2015 $12,000 Toyota Camry for sale',
      body: '',
      evidenceUrl: 'https://www.reddit.com/r/Nigeria/comments/dup/a/',
    }],
  });
  const camries = result.vehicles.filter((v) => v.brand === 'Toyota' && v.model === 'Camry');
  assert.equal(camries.length, 1);
});

test('参数校验与 skill 入口', async () => {
  assert.throws(
    () => normalizeParams({ minConfidence: 'abc' }),
    (error) => error instanceof ParamError && error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ includeDealers: 'yes' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ defaultCountryCode: 'nigeria' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ posts: 123 }),
    (error) => error.code === 'invalid_params',
  );

  assert.equal(skillId, 'reddit.lead_analyze');
  assert.equal(skillVersion, '0.1.0');
  assert.equal(typeof skillAnalyze, 'function');

  class FakeSkillError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  const ctx = { sdk: { SkillError: FakeSkillError } };
  const out = await execute({ params: { posts: [], comments: [] }, ctx });
  assert.deepEqual(out, {
    platform: 'reddit',
    people: [],
    vehicles: [],
    inquiries: [],
    counts: { people: 0, vehicles: 0, inquiries: 0 },
    skipped: [],
  });

  await assert.rejects(
    () => execute({ params: { minConfidence: 'bad' }, ctx }),
    (error) => error instanceof FakeSkillError && error.code === 'invalid_params',
  );
});
