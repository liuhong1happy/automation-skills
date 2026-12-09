import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildTermSets,
  classifyInquiryText,
  classifyPostText,
} from '../src/params.mjs';
import { hasBuyerRequestSignal } from '../src/terms.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, '..', 'data');

async function loadTerms() {
  const [vehicle, buyer] = await Promise.all([
    readFile(path.join(DATA, 'vehicle_terms.json'), 'utf8').then(JSON.parse),
    readFile(path.join(DATA, 'buyer_terms.json'), 'utf8').then(JSON.parse),
  ]);
  return { vehicle, buyer, terms: buildTermSets(vehicle, buyer) };
}

const REQUIRED_LANGUAGES = ['en', 'fr', 'pt', 'ar', 'sw', 'vi', 'id', 'th', 'ms', 'ru', 'uz', 'kk', 'zh'];
const REQUIRED_CHINESE_BRANDS = [
  'BYD', 'Chery', 'Geely', 'GWM', 'Haval', 'Changan', 'DFSK', 'JAC',
  'Jetour', 'Omoda', 'Jaecoo', 'Wuling', 'GAC', 'Hongqi', 'Exeed', 'Tank',
  'MG', 'Zeekr', 'Li Auto', 'NIO', 'XPeng',
];

test('term files: multilingual coverage and required Chinese brands', async () => {
  const { vehicle, buyer, terms } = await loadTerms();
  for (const language of REQUIRED_LANGUAGES) {
    assert.ok(vehicle.languages.includes(language), `vehicle_terms missing ${language}`);
    assert.ok(buyer.languages.includes(language), `buyer_terms missing ${language}`);
  }
  for (const section of ['vehicleNouns', 'body', 'trade', 'condition', 'price', 'dealerRoles', 'importerRoles']) {
    assert.ok(vehicle[section], `vehicle_terms missing ${section}`);
    for (const language of REQUIRED_LANGUAGES) {
      assert.ok(Array.isArray(vehicle[section][language]), `${section}.${language} must be an array`);
      assert.ok(vehicle[section][language].length > 0, `${section}.${language} is empty`);
    }
  }
  for (const section of ['strong', 'weak']) {
    for (const category of Object.keys(buyer[section])) {
      for (const language of REQUIRED_LANGUAGES) {
        assert.ok(Array.isArray(buyer[section][category][language]), `${section}.${category}.${language}`);
        assert.ok(buyer[section][category][language].length > 0, `${section}.${category}.${language} empty`);
      }
    }
  }
  for (const brand of REQUIRED_CHINESE_BRANDS) {
    assert.ok(terms.brands.some((entry) => entry.name === brand), `missing brand ${brand}`);
  }
});

test('classifyPostText: vehicle sale posts are sell', async () => {
  const { terms } = await loadTerms();
  const result = classifyPostText('2019 Toyota Camry for sale, price N8,500,000, Lagos', terms);
  assert.equal(result.kind, 'sell');
  assert.equal(result.containsVehicle, true);
  assert.equal(result.isSale, true);
  assert.ok(result.matchedTerms.includes('for sale'));
  assert.ok(result.matchedTerms.includes('toyota'));
});

test('classifyPostText: wholesale listings stay sell, not procurement', async () => {
  const { terms } = await loadTerms();
  assert.equal(
    classifyPostText('2019 Toyota Camry with 10,000 km. Wholesale price: 60,000+ RMB.', terms).kind,
    'sell',
  );
  assert.equal(
    classifyPostText('2021 丰田凯美瑞 批发价 12 万，数量有限，现货，欢迎咨询', terms).kind,
    'sell',
  );
  assert.equal(
    classifyPostText('求购一批二手丰田，需要10台，请联系我们', terms).kind,
    'procure_intent',
  );
});

test('classifyPostText: pure vehicle photo, repair ad, news, job posts are ignored', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'Got my new car today',
    'Just washed my car, very clean',
    'Auto repair services available',
    'Toyota is my favourite brand',
    'My car is at the mechanic today',
    'Looking for a driver, good salary',
    'Nice weather today at the beach',
  ]) {
    const result = classifyPostText(text, terms);
    assert.equal(result.kind, 'ignore', text);
    assert.equal(result.isSale, false, text);
  }
});

test('classifyPostText: price/availability questions without seller context are buy_intent', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'Toyota Camry 2015 what price?',
    'Toyota Camry 2015 still available?',
    'Toyota Camry 2015 is it available?',
    'Toyota Camry 2015 how much?',
    'Toyota Camry 2015 in stock?',
  ]) {
    const result = classifyPostText(text, terms);
    assert.equal(result.kind, 'buy_intent', text);
    assert.equal(result.isSale, false, text);
    assert.equal(result.isBuy, true, text);
  }

  // 强购买意图压过“车况”这类弱卖家证据：买家也会说 wants a used car。
  assert.equal(
    classifyPostText('A client wants 2015 Nigerian used Toyota Highlander. Send your picture and prize', terms).kind,
    'procure_intent',
  );
  assert.equal(
    classifyPostText('Highlander 2015 Needed today today please inbox me with price now. Asap', terms).kind,
    'procure_intent',
  );
  // 明确卖家语境仍然优先：车况、库存陈述、多车列表。
  assert.equal(classifyPostText('2017 Toyota Camry, tokunbo, 45,000km', terms).kind, 'sell');
  assert.equal(classifyPostText('Toyota Camry 2015 in stock, call us', terms).kind, 'sell');
  assert.equal(
    classifyPostText('Toyota Camry 2015, Honda Accord 2016, Lexus RX 2017', terms).kind,
    'sell',
  );
  // 买家列多个备选不算多车列表。
  assert.equal(
    classifyPostText('Looking for a 2015 Camry or a 2018 Accord', terms).kind,
    'procure_intent',
  );
});

test('classifyPostText: dealer listings with price/availability/phone stay sell', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'BYD SEALION O6 Price is negotiable WhatsApp: 055 999 2415 After-sale service also available',
    'S580 2023 model 218 million naira to doorstep BMW 760i 2024 model 230 million naira to doorstep Call or WhatsApp +971504962941',
    'Freshly Cleared 2021 Toyota Haice SuperGL GHC785,000 Automatic Transmission 3.5L Diesel Engine 13 Seater',
    'Lexus ES350 2008 Direct Toks With A Distress Sale Price: 9.5M Buyer Settle',
    '2021 Mercedes-Benz GLE 53 AMG SUV available now at Drip Cars NIG. car financing and swap available. inspection welcome before payment. enquiries: 0703',
  ]) {
    const result = classifyPostText(text, terms);
    assert.equal(result.kind, 'sell', text);
  }
  // 询价买家主要来自评论。
  assert.equal(classifyInquiryText('How much?', terms).valid, true);
});

test('classifyPostText: buyer posts with incidental "for sale" stay procurement', async () => {
  const { terms } = await loadTerms();
  assert.equal(
    classifyPostText('I need sienna bus to buy if you have sienna bus for sale post what you have very urgent Admin please approve it', terms).kind,
    'procure_intent',
  );
  assert.equal(
    classifyPostText('We need 10 units of Hilux, if you have them for sale send price', terms).kind,
    'procure_intent',
  );
});

test('classifyPostText: seller listings are not procurement just because of need/buy', async () => {
  const { terms } = await loadTerms();
  assert.equal(
    classifyPostText('Anyone Selling His Car Kindly WhatsApp 0729253461 or Inbox tuuze ASAP', terms).kind,
    'procure_intent',
  );
  for (const text of [
    'TOYOTA RAV4 2004 SHARP SYSTEM AC NOT CHILLING URGENT FUNDS NEEDED PRICE 2.6M NET BUYER SET',
    'Toyota RAV4 2008 model Engine Gear(needs attention) Ac NB: (Gear delays hence it needs fix) Price 3.2m',
    'Lexus Rx 330 in good condition with engine, gear and AC cooling well, buy and travel from owner, all car documents',
  ]) {
    assert.equal(classifyPostText(text, terms).kind, 'sell', text);
  }
});

test('classifyInquiryText: priced car listings in comments are not inquiries', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'RM 75800 LOAN/CASH Assalamualaikum wbt & Selamat Sejahtera Toyota Fortuner 2.7 SRZ 4x4 Year 2017 Price RM75800',
    'PRICE:1.7Million naira FOR MORE PICS YOU CAN CHAT ME Make: Honda Model: Accord Year:2005 Condition: Sound engine',
    '2014 Range Rover Vouge super sound untampered engine Price: 26M location: Abuja. Call/Dm 09039653346',
    'Neatly used Toyota Camry For details 08130635809 Automatic transmission Going forsale Ilorin Ac, gear and engine',
  ]) {
    assert.equal(classifyInquiryText(text, terms).valid, false, text);
  }
  assert.equal(classifyInquiryText('Last price', terms).valid, true);
  assert.equal(classifyInquiryText('Is it available am interested', terms).valid, true);
});

test('classifyPostText: wholesale price / power supply are not procurement', async () => {
  const { terms } = await loadTerms();
  const text = '2025 Leapmotor B10 510 "Enjoy" Edition with 10,000 km. Fully loaded, V2L (vehicle-to-load) external power supply. Wholesale price: 60,000+ RMB.';
  assert.equal(classifyPostText(text, terms).kind, 'sell');
});

test('classifyPostText: distress/owner listings with "need money" stay sell', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'Distresse Mercedes Benz GL450 2009 5.5m Owner need money asap',
    'Hyundai H1 Registered 2021 12 Seat Automatic transmission 2011 model with chilling AC Location Nsawam setilite Price: 65,000 negotiable Call : 0546019420',
    'Hyundai Getz Manual transmission Registered 2019 Price ¢23k Call 0241876499',
  ]) {
    assert.equal(classifyPostText(text, terms).kind, 'sell', text);
    assert.equal(classifyInquiryText(text, terms).valid, false, text);
  }
});

test('classifyPostText: buyer and procurement posts are recognized', async () => {
  const { terms } = await loadTerms();
  assert.equal(
    classifyPostText('Looking for a clean Corolla 2016, budget 8m, DM me', terms).kind,
    'procure_intent',
  );
  assert.equal(
    classifyPostText('我想买一台丰田凯美瑞，预算 8 万', terms).kind,
    'procure_intent',
  );
  assert.equal(
    classifyPostText('We buy in bulk, need 20 units of Toyota Hilux', terms).kind,
    'procure_intent',
  );
  assert.equal(
    classifyPostText('采购 20 台比亚迪宋 Plus，请联系', terms).kind,
    'procure_intent',
  );
});

test('classifyPostText: multilingual sale posts (fr/vi/id/th/ms/ru/ar/zh)', async () => {
  const { terms } = await loadTerms();
  const samples = [
    'Toyota Camry à vendre, prix 8 500 000',
    'Toyota Camry đang bán, giá tốt',
    'Toyota Camry dijual, harga 200 juta',
    'Toyota Camry ขายแล้ว ราคาดี',
    'Toyota Camry untuk dijual, harga rendah',
    'Toyota Camry продается, цена хорошая',
    'تويوتا كامري للبيع، السعر 8500000',
    '出售2019年丰田凯美瑞，价格18万',
  ];
  for (const text of samples) {
    const result = classifyPostText(text, terms);
    assert.equal(result.kind, 'sell', text);
    assert.equal(result.containsVehicle, true, text);
  }
});

test('classifyInquiryText: how much / availability / interested are valid inquiries', async () => {
  const { terms } = await loadTerms();
  const price = classifyInquiryText('How much is this car?', terms);
  assert.equal(price.valid, true);
  assert.equal(price.intent, 'price_ask');
  assert.ok(price.matchedTerms.includes('how much'));

  const availability = classifyInquiryText('Is it still available?', terms);
  assert.equal(availability.valid, true);
  assert.equal(availability.intent, 'availability');

  const intent = classifyInquiryText("I'm interested, please PM me", terms);
  assert.equal(intent.valid, true);
  assert.equal(intent.intent, 'buy');

  assert.equal(classifyInquiryText('多少钱？', terms).intent, 'price_ask');
  assert.equal(classifyInquiryText('还有吗', terms).intent, 'availability');
  assert.equal(classifyInquiryText('我要买，请联系我', terms).intent, 'buy');
});

test('classifyInquiryText: negations, weak-only, emoji and non-buyer chatter are ignored', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'Not interested',
    "I'm not buying",
    'No longer interested',
    '我不买',
    '买不起',
    'PM me',
    'Details?',
    'Contact me',
    '👍👍🔥',
    'Nice car',
    'Beautiful weather today',
  ]) {
    const result = classifyInquiryText(text, terms);
    assert.equal(result.valid, false, text);
    assert.equal(result.intent, 'other', text);
  }

  const weakWithContext = classifyInquiryText('Where is the car?', terms);
  assert.equal(weakWithContext.valid, true);
  assert.equal(weakWithContext.intent, 'contact');

  assert.equal(classifyInquiryText('Check your DM I sent you a direct Tokunbo 2015 Highlander', terms).valid, false);
  assert.equal(classifyInquiryText('Distresse Mercedes Benz GL450 2009 5.5m Owner need money asap', terms).valid, false);
  assert.equal(classifyInquiryText('I have Toks for 19.5', terms).valid, false);
  const weakWithPrice = classifyInquiryText('PM me your price', terms);
  assert.equal(weakWithPrice.valid, true);
  assert.equal(weakWithPrice.intent, 'price_ask');
});

test('classification is deterministic and uses only local term tables', async () => {
  const { terms } = await loadTerms();
  const args = ['Toyota Camry 2016 for sale, price N8.5m'];
  const first = classifyPostText(...args, terms);
  const second = classifyPostText(...args, terms);
  assert.deepEqual(first, second);
  assert.ok(first.matchedTerms.length > 0);
});

test('hasBuyerRequestSignal: recognizes Nigerian English / pidgin buyer posts', () => {
  for (const text of [
    'I buy toyata Sienna old model even if the engine, i will buy',
    'we buy used cars',
    'I will buy Toyota Camry',
    "I'll buy it today",
    'I wan buy RAV4',
    'I dey buy cars',
    'I need a clean Toyota',
    'I want Toyota Sienna',
    'I need to buy a Toyota',
    'I want to buy a Toyota RAV4',
    'we need 10 units',
    'we want Hilux',
    'I am looking for RAV4',
    "I'm looking for Camry",
    'we are looking for Hilux',
    'Urgent need Toyota RAV4',
    'urgent want a Camry',
    'urgent looking for Hilux',
    'Am in need of a Camry',
    'I am in need of a car',
    'in need of Toyota parts',
    'my client needs Hilux',
    'my client wants Camry',
    'our client needs 5 units',
    'customer needs a car',
    'Anybody with Toyota RAV4',
    'Anyone with a Camry',
    'Who has RAV4',
    'Who have Lexus',
    'who get Camry',
    'who got Corolla',
    'Abeg who get RAV4',
    'who dey sell Hilux',
    'Anyone selling Toyota RAV4',
    'Anybody selling a clean Camry',
    'Somebody selling RAV4',
    'Who is selling Toyota RAV4',
    "I'm looking to buy a Toyota RAV4",
    'Looking to buy RAV4',
    "I'm in the market for a Toyota RAV4",
    'I need someone who has a Toyota RAV4',
    'looking for a Camry',
    'searching for Hilux',
    'in search of RAV4',
    'wanted Toyota Camry',
    'needed Toyota Hilux',
    'send what you have',
    'send me what you have',
  ]) {
    assert.equal(hasBuyerRequestSignal(text), true, text);
  }
});

test('hasBuyerRequestSignal: seller vocabulary and self-selling are not buyer signals', () => {
  for (const text of [
    'Toyota Camry for sale',
    'Toyota Camry selling fast',
    'price negotiable',
    'available now',
    'DM for details',
    'inbox me',
    'I am selling my Toyota Camry',
    'I sell cars',
    'we sell Toyota parts',
    'we are selling this car',
    'I want to sell my Camry',
    'I need to sell my Hilux urgently',
    'We need to sell our Hilux',
    'we plan to sell our cars',
    'URGENT FUNDS NEEDED',
    'funds needed urgently',
    'money needed today',
  ]) {
    assert.equal(hasBuyerRequestSignal(text), false, text);
  }
});

test('classifyPostText: buyer request beats for sale and question marks', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'Who has Toyota RAV4 for sale?',
    'Abeg who get Toyota RAV4 for sale',
    'Anyone selling Toyota RAV4?',
    'Anybody selling a clean Camry',
    'Somebody selling RAV4',
    'Who is selling Toyota RAV4?',
    "I'm looking to buy a Toyota RAV4",
    'Looking to buy RAV4',
    "I'm in the market for a Toyota RAV4",
    'I need someone who has a Toyota RAV4',
    'Anyone with Toyota Corolla should DM me',
    'I dey find Toyota RAV4',
    'My client needs Toyota Hilux 2015',
    'I buy toyata Sienna old model even if the engine, i will buy. send what you have',
    'Urgent need Toyota RAV4 2010 model foreign use, location Ibadan only 08032798373',
  ]) {
    const result = classifyPostText(text, terms);
    assert.equal(result.kind, 'procure_intent', text);
    assert.equal(result.isProcure, true, text);
    assert.equal(result.isSale, false, text);
  }
});

test('classifyPostText: seller listings with price/condition stay sell without buyer signal', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'Toyota Sienna 2012 very clean, price 4.5m WhatsApp 0803',
    'I am selling my Toyota Camry 2013, price 6m',
    'I want to sell my Camry',
    'I need to sell my Hilux urgently',
    'We need to sell our Hilux',
    'URGENT FUNDS NEEDED, Toyota Corolla 2010 going for 3.5m',
  ]) {
    assert.equal(classifyPostText(text, terms).kind, 'sell', text);
  }
});

test('classifyInquiryText: weak-only comments borrow the post context', async () => {
  const { terms } = await loadTerms();
  // 没有原帖上下文时，只有弱词的评论仍不可判定。
  for (const text of ['dm me', 'inbox me', 'chat me up', 'location', 'send pictures']) {
    assert.equal(classifyInquiryText(text, terms).valid, false, text);
  }
  // 原帖带车型（postVehicles）或原帖文本命中车辆术语时，弱词判定为联系意向。
  for (const text of ['dm me', 'inbox me', 'chat me up', 'location', 'send pictures']) {
    const byVehicles = classifyInquiryText(text, terms, { postVehicles: ['Toyota RAV4'] });
    assert.equal(byVehicles.valid, true, text);
    assert.equal(byVehicles.intent, 'contact', text);
    assert.ok(byVehicles.matchedTerms.length > 0, text);

    const byPostText = classifyInquiryText(text, terms, { postText: 'Toyota Camry 2015 for sale' });
    assert.equal(byPostText.valid, true, text);
    assert.equal(byPostText.intent, 'contact', text);
  }
  // 原帖没有车辆线索时保持原行为。
  const noVehicle = classifyInquiryText('dm me', terms, { postText: 'Nice weather today' });
  assert.equal(noVehicle.valid, false);
  // 强词询价不受 context 影响。
  const price = classifyInquiryText('wetin be the price', terms, { postVehicles: ['Toyota RAV4'] });
  assert.equal(price.intent, 'price_ask');
});

test('classifyInquiryText: budget/quote requests are buyer inquiries', async () => {
  const { terms } = await loadTerms();
  for (const text of [
    'Send quote',
    'Quote?',
    'Kindly send quotation',
    'What is your budget?',
    'Pls what is your budget',
    '报价',
    '给个报价',
  ]) {
    const result = classifyInquiryText(text, terms);
    assert.equal(result.valid, true, text);
    assert.ok(['buy', 'price_ask', 'contact'].includes(result.intent), `${text} -> ${result.intent}`);
  }
});

test('classifyInquiryText: bare counter-offers on a car post are buyer price offers', async () => {
  const { terms } = await loadTerms();
  const context = { postText: 'Toyota Camry 2010 for sale, price 1.4m', postVehicles: [{ brand: 'Toyota', model: 'Camry' }] };
  for (const text of ['1.2m', '1.3m', '1,200,000', '₦1.2m last', '1.3M']) {
    const result = classifyInquiryText(text, terms, context);
    assert.equal(result.valid, true, text);
    assert.equal(result.intent, 'price_ask', text);
    assert.equal(result.reason, 'price_offer', text);
  }
  assert.equal(classifyInquiryText('1.2m', terms).valid, false);
  assert.equal(classifyInquiryText('1.2m available in Abuja', terms, context).valid, false);
});
