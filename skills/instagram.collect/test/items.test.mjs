import assert from 'node:assert/strict';
import test from 'node:test';

import { finalizeCollect } from '../src/params.mjs';

const NOW = Date.UTC(2026, 11, 10);

test('finalizeCollect appends unified items[] and replies[] without removing existing fields', () => {
  const result = finalizeCollect({
    site: 'instagram.com',
    target: { kind: 'profile', url: 'https://www.instagram.com/toyotadealer/', handle: 'toyotadealer' },
    posts: [
      {
        url: 'https://www.instagram.com/p/AbCdEf123/',
        text: '2018 Toyota Camry for sale ₦5,500,000',
        postedAt: '2026-12-01T00:00:00Z',
        authorName: 'Dealer',
        authorProfileUrl: 'https://www.instagram.com/toyotadealer/',
        comments: [
          {
            authorName: 'Buyer',
            authorProfileUrl: 'https://www.instagram.com/buyer/',
            text: 'How much last price?',
            postedAt: '2026-12-02T00:00:00Z',
            url: 'https://www.instagram.com/p/AbCdEf123/',
          },
          {
            authorName: 'Buyer2',
            authorProfileUrl: 'https://www.instagram.com/buyer2/',
            text: 'I want to buy',
            postedAt: '2026-12-02T01:00:00Z',
            url: 'https://www.instagram.com/p/AbCdEf123/',
          },
        ],
      },
      {
        url: 'https://www.instagram.com/p/GhIjKl456/',
        text: 'Looking for a clean Toyota RAV4 2019',
        postedAt: '2026-12-03T00:00:00Z',
        authorName: 'Buyer',
        authorProfileUrl: 'https://www.instagram.com/buyer/',
      },
      {
        url: 'https://www.instagram.com/p/MnOpQr789/',
        text: 'Beautiful sunset in Lagos',
        postedAt: '2026-12-04T00:00:00Z',
        authorName: 'X',
        authorProfileUrl: 'https://www.instagram.com/x/',
      },
    ],
    limit: 10,
    xDays: 60,
    includeComments: true,
    maxComments: 5,
    now: NOW,
  });

  // Existing contract stays intact.
  assert.equal(result.site, 'instagram.com');
  assert.equal(result.count, 3);
  assert.equal(result.posts.length, 3);
  assert.equal(result.people.length, 4);

  // Unified items[].
  assert.equal(result.items.length, 3);
  const sell = result.items[0];
  assert.equal(sell.site, 'instagram');
  assert.equal(sell.sourceType, 'social_post');
  assert.equal(sell.url, 'https://www.instagram.com/p/AbCdEf123/');
  assert.equal(sell.authorName, 'Dealer');
  assert.equal(sell.authorUrl, 'https://www.instagram.com/toyotadealer/');
  assert.equal(sell.countryCode, null);
  assert.equal(sell.brand, 'Toyota');
  assert.equal(sell.model, 'Camry');
  assert.equal(sell.year, 2018);
  assert.equal(sell.price, 5500000);
  assert.equal(sell.currency, 'NGN');
  assert.equal(sell.relationType, 'sell');
  assert.ok(sell.confidence > 0.4 && sell.confidence <= 0.7);
  assert.equal(sell.evidenceUrl, sell.url);

  const buy = result.items[1];
  assert.equal(buy.relationType, 'buy');
  assert.equal(buy.brand, 'Toyota');
  assert.equal(buy.model, 'RAV4');
  assert.equal(buy.year, 2019);

  const neutral = result.items[2];
  assert.equal(neutral.brand, null);
  assert.equal(neutral.relationType, 'sell');
  assert.equal(neutral.confidence, 0.4);

  // Unified replies[].
  assert.equal(result.replies.length, 2);
  assert.equal(result.replies[0].site, 'instagram');
  assert.equal(result.replies[0].sourceType, 'comment');
  assert.equal(result.replies[0].postUrl, sell.url);
  assert.equal(result.replies[0].url, sell.url);
  assert.equal(result.replies[0].authorName, 'Buyer');
  assert.equal(result.replies[0].relationType, 'price_ask');
  assert.ok(result.replies[0].confidence > 0.5);
  assert.equal(result.replies[0].evidenceUrl, sell.url);
  assert.equal(result.replies[1].relationType, 'buy');
});

test('procurement keywords map to procurement; replies empty without comments', () => {
  const result = finalizeCollect({
    site: 'instagram.com',
    target: { kind: 'profile', url: 'https://www.instagram.com/dealer/', handle: 'dealer' },
    posts: [
      {
        url: 'https://www.instagram.com/p/AbCdEf123/',
        text: 'Need 20 units Toyota Highlander, wholesale import request',
        postedAt: '2026-12-01T00:00:00Z',
      },
    ],
    limit: 5,
    xDays: 60,
    includeComments: false,
    now: NOW,
  });
  assert.equal(result.items[0].relationType, 'procurement');
  assert.deepEqual(result.replies, []);
});
