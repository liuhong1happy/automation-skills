import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildCollectResult,
  buildCommentsUrl,
  buildNewListingUrl,
  buildOldListingUrl,
  buildOldPostUrl,
  buildSearchUrl,
  detectBlockedContent,
  filterPostsByWindow,
  flattenCommentTree,
  isCreatedWithinWindow,
  mapRedditComment,
  mapRedditPost,
  matchKeywords,
  normalizeAuthor,
  normalizeParams,
  normalizeSubredditName,
  parseCommentsPayload,
  parseListingPayload,
  parseRedditUrl,
  selectPostsFromRaw,
} from '../src/lib.mjs';
import { id as skillId, version as skillVersion, parseListingPayload as skillParseListing } from '../src/skill.mjs';

const NOW = Date.parse('2026-12-20T00:00:00Z');
const NOW_SEC = Math.floor(NOW / 1000);
const DAY = 86400;

function rawPost(overrides = {}) {
  return {
    kind: 't3',
    data: {
      id: 'abc123',
      name: 't3_abc123',
      subreddit: 'Nigeria',
      title: 'Looking for a Toyota Camry 2015 under budget',
      selftext: 'I want to buy a clean used car. My budget is $12,000.',
      author: 'Buyer_One',
      created_utc: NOW_SEC - DAY,
      score: 12,
      num_comments: 3,
      permalink: '/r/Nigeria/comments/abc123/looking_for_a_toyota/',
      ...overrides,
    },
  };
}

test('normalizeSubredditName / parseSubredditList 归一与去重', () => {
  assert.equal(normalizeSubredditName('Nigeria'), 'Nigeria');
  assert.equal(normalizeSubredditName('r/ghana'), 'ghana');
  assert.equal(normalizeSubredditName('/r/Kenya/'), 'Kenya');
  assert.equal(normalizeSubredditName('https://www.reddit.com/r/Cars/new/'), 'Cars');
  assert.equal(normalizeSubredditName('r/CarTalk/search'), 'CarTalk');
  assert.equal(normalizeSubredditName('bad name'), null);
  assert.equal(normalizeSubredditName('r/'), null);
  assert.equal(normalizeSubredditName(''), null);
  assert.equal(normalizeSubredditName(123), null);

  assert.deepEqual(
    normalizeParams({ subreddits: ['Nigeria', 'r/nigeria', '/r/ghana/'] }).subreddits,
    ['Nigeria', 'ghana'],
  );
  assert.throws(
    () => normalizeParams({ subreddits: ['bad name'] }),
    (error) => error instanceof ParamError && error.code === 'invalid_params',
  );
});

test('parseRedditUrl 只放行 Reddit 主机上的子版块/帖子 URL', () => {
  assert.deepEqual(parseRedditUrl('https://www.reddit.com/r/Nigeria/new/'), {
    kind: 'subreddit',
    url: 'https://www.reddit.com/r/Nigeria/new/',
    subreddit: 'Nigeria',
  });
  assert.equal(parseRedditUrl('https://old.reddit.com/r/Cars/').subreddit, 'Cars');

  const post = parseRedditUrl('https://www.reddit.com/r/Nigeria/comments/abc123/my_title/?utm=1');
  assert.equal(post.kind, 'post');
  assert.equal(post.subreddit, 'Nigeria');
  assert.equal(post.postId, 'abc123');
  assert.equal(post.fullname, 't3_abc123');

  const barePost = parseRedditUrl('https://reddit.com/comments/xyz789/');
  assert.equal(barePost.kind, 'post');
  assert.equal(barePost.postId, 'xyz789');
  assert.equal(barePost.subreddit, null);

  for (const bad of [
    'https://evil.example/r/Nigeria/',
    'https://redd.it/abc123',
    'https://www.reddit.com/user/someone',
    'https://www.reddit.com/u/someone',
    'ftp://www.reddit.com/r/Nigeria',
    'https://user:pass@www.reddit.com/r/Nigeria',
    'https://www.reddit.com:8443/r/Nigeria',
    'https://www.reddit.com/r/Nigeria/comments/!!/x',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(
      () => parseRedditUrl(bad),
      (error) => error instanceof ParamError && error.code === 'url_not_allowed',
      `should reject ${bad}`,
    );
  }

  assert.throws(
    () => normalizeParams({ urls: ['https://evil.example/r/Nigeria'] }),
    (error) => error.code === 'url_not_allowed',
  );
  assert.throws(
    () => normalizeParams({}),
    (error) => error.code === 'invalid_params',
  );
});

test('build URL 函数：new/search/comments/old.reddit', () => {
  assert.equal(
    buildNewListingUrl('Nigeria', { limit: 100 }),
    'https://www.reddit.com/r/Nigeria/new.json?limit=100&raw_json=1',
  );
  assert.match(
    buildNewListingUrl('Nigeria', { after: 't3_zzz' }),
    /after=t3_zzz/,
  );

  const search = new URL(buildSearchUrl('ghana', {
    keywords: ['buy car', 'toyota'],
    sort: 'relevance',
    xDays: 7,
    limit: 100,
  }));
  assert.equal(search.pathname, '/r/ghana/search.json');
  assert.equal(search.searchParams.get('q'), '"buy car" OR toyota');
  assert.equal(search.searchParams.get('restrict_sr'), '1');
  assert.equal(search.searchParams.get('sort'), 'relevance');
  assert.equal(search.searchParams.get('t'), 'week');
  assert.equal(search.searchParams.get('limit'), '100');
  assert.equal(search.searchParams.get('raw_json'), '1');

  assert.equal(new URL(buildSearchUrl('Kenya', { xDays: 1 })).searchParams.get('t'), 'day');
  assert.equal(new URL(buildSearchUrl('Kenya', { xDays: 30 })).searchParams.get('t'), 'month');
  assert.equal(new URL(buildSearchUrl('Kenya', { xDays: 90 })).searchParams.get('t'), 'year');

  assert.equal(
    buildCommentsUrl('t3_abc123', { limit: 20 }),
    'https://www.reddit.com/comments/abc123.json?limit=20&raw_json=1',
  );
  assert.equal(
    buildCommentsUrl('abc123', { limit: 5 }),
    'https://www.reddit.com/comments/abc123.json?limit=5&raw_json=1',
  );
  assert.throws(() => buildCommentsUrl('bad id'), ParamError);

  assert.equal(
    buildOldListingUrl('Nigeria'),
    'https://old.reddit.com/r/Nigeria/new/',
  );
  assert.match(
    buildOldListingUrl('Nigeria', { keywords: ['used car'], sort: 'new', xDays: 7 }),
    /^https:\/\/old\.reddit\.com\/r\/Nigeria\/search\?/,
  );
  assert.equal(
    buildOldPostUrl('t3_abc123', 'Nigeria'),
    'https://old.reddit.com/r/Nigeria/comments/abc123/',
  );
  assert.equal(
    buildOldPostUrl('abc123'),
    'https://old.reddit.com/comments/abc123/',
  );
});

test('关键词匹配与对象归一', () => {
  assert.deepEqual(matchKeywords('Toyota Camry for sale', ['camry', 'HONDA']), ['camry']);
  assert.deepEqual(matchKeywords('Toyota Camry', []), []);
  assert.deepEqual(matchKeywords('', ['camry']), []);
  assert.deepEqual(matchKeywords('A used CAR', ['Used', 'used']), ['Used']);

  assert.equal(normalizeAuthor('u/Buyer_One'), 'Buyer_One');
  assert.equal(normalizeAuthor('[deleted]'), null);
  assert.equal(normalizeAuthor('[removed]'), null);
  assert.equal(normalizeAuthor(''), null);
  assert.equal(normalizeAuthor(null), null);
});

test('xDays 时间窗过滤与 selectPostsFromRaw', () => {
  assert.equal(isCreatedWithinWindow(NOW_SEC - DAY, 7, NOW), true);
  assert.equal(isCreatedWithinWindow(NOW_SEC - 8 * DAY, 7, NOW), false);
  assert.equal(isCreatedWithinWindow(null, 7, NOW), false);

  const mapped = mapRedditPost(rawPost());
  assert.equal(filterPostsByWindow([mapped], { xDays: 7, nowMs: NOW }).length, 1);
  assert.equal(filterPostsByWindow([mapped], { xDays: 1, nowMs: NOW + 2 * DAY * 1000 }).length, 0);

  const oldPost = rawPost({ id: 'old1', name: 't3_old1', created_utc: NOW_SEC - 30 * DAY });
  const noMatch = rawPost({ id: 'nm1', name: 't3_nm1', title: 'Random chat', selftext: 'hello' });
  const fresh = rawPost({ id: 'new1', name: 't3_new1', title: 'Honda Civic 2018', selftext: 'selling' });

  const selected = selectPostsFromRaw(
    [rawPost(), oldPost, noMatch, fresh],
    { xDays: 7, keywords: ['toyota', 'honda'], maxPosts: 5, nowMs: NOW },
  );
  assert.deepEqual(selected.posts.map((post) => post.id), ['t3_abc123', 't3_new1']);
  assert.deepEqual(selected.posts[0].matchedKeywords, ['toyota']);
  assert.deepEqual(selected.posts[1].matchedKeywords, ['honda']);
  assert.ok(selected.skipped.some((entry) => entry.reason === 'keyword_mismatch'));

  const capped = selectPostsFromRaw(
    [rawPost(), fresh],
    { xDays: 7, keywords: [], maxPosts: 1, nowMs: NOW },
  );
  assert.equal(capped.posts.length, 1);
  assert.equal(capped.truncated, true);
});

test('mapRedditPost 输出字段与已删作者', () => {
  const post = mapRedditPost(rawPost(), { keywords: ['toyota', 'camry', 'honda'] });
  assert.deepEqual(post, {
    id: 't3_abc123',
    subreddit: 'Nigeria',
    title: 'Looking for a Toyota Camry 2015 under budget',
    body: 'I want to buy a clean used car. My budget is $12,000.',
    author: 'Buyer_One',
    authorUrl: 'https://www.reddit.com/user/Buyer_One',
    postedAt: new Date((NOW_SEC - DAY) * 1000).toISOString(),
    score: 12,
    commentCount: 3,
    permalink: 'https://www.reddit.com/r/Nigeria/comments/abc123/looking_for_a_toyota/',
    evidenceUrl: 'https://www.reddit.com/r/Nigeria/comments/abc123/looking_for_a_toyota/',
    matchedKeywords: ['toyota', 'camry'],
  });

  const deleted = mapRedditPost(rawPost({ author: '[deleted]', selftext: '' }));
  assert.equal(deleted.author, null);
  assert.equal(deleted.authorUrl, null);

  const missing = mapRedditPost({ data: { id: 'x1', subreddit: 'Cars', title: 't' } });
  assert.equal(missing.author, null);
  assert.equal(missing.postedAt, null);
  assert.equal(missing.score, null);
  assert.equal(missing.commentCount, null);
  assert.equal(missing.permalink, 'https://www.reddit.com/comments/x1/');

  assert.equal(mapRedditPost(null), null);
  assert.equal(mapRedditPost({ data: {} }), null);
});

test('flattenCommentTree 扁平化、depth、已删作者、跳过 more 与数量上限', () => {
  const children = [
    {
      kind: 't1',
      data: {
        id: 'c1',
        name: 't1_c1',
        parent_id: 't3_abc123',
        author: 'userA',
        body: 'How much?',
        created_utc: NOW_SEC - 100,
        score: 5,
        permalink: '/r/Nigeria/comments/abc123/t/c1/',
        replies: {
          data: {
            children: [
              {
                kind: 't1',
                data: {
                  id: 'c2',
                  name: 't1_c2',
                  parent_id: 't1_c1',
                  author: '[deleted]',
                  body: '[removed]',
                  created_utc: NOW_SEC - 90,
                  score: 1,
                  permalink: '/r/Nigeria/comments/abc123/t/c2/',
                  replies: { data: { children: [{ kind: 'more', data: { id: 'm1' } }] } },
                },
              },
            ],
          },
        },
      },
    },
    { kind: 'more', data: { id: 'more1' } },
    {
      kind: 't1',
      data: {
        id: 'c3',
        name: 't1_c3',
        parent_id: 't3_abc123',
        author: 'userB',
        body: 'DM me',
        created_utc: NOW_SEC - 50,
        score: 0,
        permalink: '/r/Nigeria/comments/abc123/t/c3/',
      },
    },
  ];

  const flat = flattenCommentTree(children, { postId: 't3_abc123', maxComments: 20 });
  assert.equal(flat.length, 3);
  assert.deepEqual(flat.map((c) => c.id), ['t1_c1', 't1_c2', 't1_c3']);
  assert.deepEqual(flat.map((c) => c.depth), [0, 1, 0]);
  assert.equal(flat[0].postId, 't3_abc123');
  assert.equal(flat[0].parentId, 't3_abc123');
  assert.equal(flat[0].authorUrl, 'https://www.reddit.com/user/userA');
  assert.equal(flat[1].parentId, 't1_c1');
  assert.equal(flat[1].author, null);
  assert.equal(flat[1].authorUrl, null);
  assert.equal(flat[2].evidenceUrl, 'https://www.reddit.com/r/Nigeria/comments/abc123/t/c3/');

  const limited = flattenCommentTree(children, { postId: 't3_abc123', maxComments: 2 });
  assert.equal(limited.length, 2);

  const comment = mapRedditComment({ data: { id: 'c9', author: 'x', body: 'hi' } }, { postId: 't3_abc123', depth: 2 });
  assert.equal(comment.id, 't1_c9');
  assert.equal(comment.depth, 2);
  assert.equal(comment.parentId, 't3_abc123');
});

test('parseListingPayload / parseCommentsPayload 解析 raw_json', () => {
  const listing = {
    kind: 'Listing',
    data: {
      after: 't3_next',
      children: [
        rawPost(),
        { kind: 't1', data: { id: 'skip' } },
      ],
    },
  };
  const parsed = parseListingPayload(listing);
  assert.equal(parsed.rawPosts.length, 1);
  assert.equal(parsed.after, 't3_next');
  assert.equal(parsed.error, false);

  assert.equal(parseListingPayload({ data: { children: [] } }).after, null);
  assert.equal(parseListingPayload({ error: 404, message: 'Not Found' }).error, true);

  const commentsPayload = [
    { kind: 'Listing', data: { children: [rawPost()] } },
    {
      kind: 'Listing',
      data: {
        children: [{
          kind: 't1',
          data: { id: 'c1', name: 't1_c1', parent_id: 't3_abc123', author: 'u1', body: 'price?', created_utc: NOW_SEC - 10, permalink: '/r/Nigeria/comments/abc123/t/c1/' },
        }],
      },
    },
  ];
  const comments = parseCommentsPayload(commentsPayload, { postId: 't3_abc123', maxComments: 20 });
  assert.equal(comments.length, 1);
  assert.equal(comments[0].id, 't1_c1');
  assert.equal(comments[0].postId, 't3_abc123');
});

test('normalizeParams 默认值与边界', () => {
  const defaults = normalizeParams({ subreddits: ['Nigeria'] });
  assert.deepEqual(defaults.subreddits, ['Nigeria']);
  assert.deepEqual(defaults.urls, []);
  assert.deepEqual(defaults.keywords, []);
  assert.equal(defaults.sort, 'new');
  assert.equal(defaults.xDays, 7);
  assert.equal(defaults.maxPosts, 100);
  assert.equal(defaults.includeComments, true);
  assert.equal(defaults.maxCommentsPerPost, 20);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 180000);
  assert.equal(defaults.accountRef, 'reddit-main');
  assert.equal(defaults.profileDir, null);

  assert.equal(normalizeParams({ subreddits: ['abc'], xDays: 0 }).xDays, 1);
  assert.equal(normalizeParams({ subreddits: ['abc'], xDays: 999 }).xDays, 90);
  assert.equal(normalizeParams({ subreddits: ['abc'], maxPosts: 0 }).maxPosts, 1);
  assert.equal(normalizeParams({ subreddits: ['abc'], maxPosts: 999 }).maxPosts, 300);
  assert.equal(normalizeParams({ subreddits: ['abc'], maxCommentsPerPost: 0 }).maxCommentsPerPost, 1);
  assert.equal(normalizeParams({ subreddits: ['abc'], maxCommentsPerPost: 999 }).maxCommentsPerPost, 100);
  assert.equal(normalizeParams({ subreddits: ['abc'], timeoutMs: 1 }).timeoutMs, 5000);
  assert.equal(normalizeParams({ subreddits: ['abc'], timeoutMs: 9999999 }).timeoutMs, 600000);
  assert.equal(normalizeParams({ subreddits: ['abc'], sort: 'RELEVANCE' }).sort, 'relevance');
  assert.equal(normalizeParams({ subreddits: ['abc'], includeComments: false }).includeComments, false);
  assert.equal(normalizeParams({ urls: ['https://www.reddit.com/r/Cars/new/'] }).urls.length, 1);

  assert.throws(() => normalizeParams({ subreddits: ['abc'], sort: 'hot' }), (e) => e.code === 'invalid_params');
  assert.throws(() => normalizeParams({ subreddits: ['abc'], headless: 'yes' }), (e) => e.code === 'invalid_params');
  assert.throws(() => normalizeParams({ subreddits: ['abc'], profileDir: 'rel/path' }), (e) => e.code === 'invalid_params');
  assert.throws(() => normalizeParams({ subreddits: ['abc'], accountRef: 'a/b' }), (e) => e.code === 'invalid_params');
  assert.throws(() => normalizeParams({ subreddits: 'Nigeria' }), (e) => e.code === 'invalid_params');
});

test('buildCollectResult 固定形状，0 帖/0 评论 count=0', () => {
  const post = mapRedditPost(rawPost());
  const result = buildCollectResult({
    subreddits: ['Nigeria', 'r/nigeria', 'ghana'],
    posts: [post],
    comments: [],
    truncated: true,
    skipped: [{ stage: 'post', target: 't3_x', reason: 'keyword_mismatch' }],
  });
  assert.equal(result.site, 'reddit');
  assert.deepEqual(result.subreddits, ['Nigeria', 'ghana']);
  assert.equal(result.count, 1);
  assert.equal(result.postCount, 1);
  assert.equal(result.commentCount, 0);
  assert.equal(result.truncated, true);
  assert.equal(result.skipped.length, 1);

  const empty = buildCollectResult({ subreddits: ['Cars'] });
  assert.equal(empty.count, 0);
  assert.equal(empty.postCount, 0);
  assert.equal(empty.commentCount, 0);
  assert.deepEqual(empty.posts, []);
  assert.deepEqual(empty.comments, []);
  assert.equal(empty.truncated, false);
});

test('detectBlockedContent 区分验证码/登录墙/拦截', () => {
  assert.equal(detectBlockedContent('<h1>Whoa there, pardner!</h1>', 'https://www.reddit.com/r/x'), 'blocked');
  assert.equal(detectBlockedContent('<p>Verify you are human</p>', 'https://www.reddit.com/r/x'), 'captcha');
  assert.equal(detectBlockedContent('<form>Please log in to continue</form>', 'https://www.reddit.com/r/x'), 'login');
  assert.equal(detectBlockedContent('<html>ok</html>', 'https://www.reddit.com/login/'), 'login');
  assert.equal(detectBlockedContent('<html>normal</html>', 'https://www.reddit.com/r/x'), null);
});

test('skill 入口导出解析函数与元信息（不启动 Chrome）', () => {
  assert.equal(skillId, 'reddit.collect');
  assert.equal(skillVersion, '0.1.0');
  assert.equal(typeof skillParseListing, 'function');
  assert.equal(skillParseListing({ data: { children: [rawPost()] } }).rawPosts.length, 1);
});
