import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFollowingTabUrl,
  filterProfileLinks,
  parseCommentAuthorName,
  parseCommentsFromHtml,
  parsePostPermalink,
  parseProfileLink,
} from '../src/params.mjs';

test('parseProfileLink: accepts vanity usernames and canonicalises to www', () => {
  assert.deepEqual(parseProfileLink('https://www.facebook.com/john.doe'), {
    profileUrl: 'https://www.facebook.com/john.doe',
    userId: 'john.doe',
  });
  assert.deepEqual(parseProfileLink('https://m.facebook.com/jane_doe/'), {
    profileUrl: 'https://www.facebook.com/jane_doe',
    userId: 'jane_doe',
  });
  assert.deepEqual(parseProfileLink('/john.doe?comment_id=1'), {
    profileUrl: 'https://www.facebook.com/john.doe',
    userId: 'john.doe',
  });
});

test('parseProfileLink: accepts profile.php and people URLs', () => {
  assert.deepEqual(parseProfileLink('https://facebook.com/profile.php?id=100012345'), {
    profileUrl: 'https://www.facebook.com/profile.php?id=100012345',
    userId: '100012345',
  });
  // /people/ 的 name 段可能是任意写法，统一归一到数字 ID 地址方便去重。
  assert.deepEqual(parseProfileLink('https://www.facebook.com/people/John-Doe/100012345/'), {
    profileUrl: 'https://www.facebook.com/profile.php?id=100012345',
    userId: '100012345',
  });
  assert.deepEqual(parseProfileLink('https://www.facebook.com/people/John%20Doe/100012345'), {
    profileUrl: 'https://www.facebook.com/profile.php?id=100012345',
    userId: '100012345',
  });
  assert.equal(parseProfileLink('https://www.facebook.com/profile.php'), null);
});

test('parseProfileLink: unwraps l.php redirect links', () => {
  const href = 'https://www.facebook.com/l.php?u=https%3A%2F%2Fwww.facebook.com%2Fjohn.doe';
  assert.deepEqual(parseProfileLink(href), {
    profileUrl: 'https://www.facebook.com/john.doe',
    userId: 'john.doe',
  });
});

test('parseProfileLink: rejects non-user links (groups/pages/photo/reel/watch)', () => {
  for (const href of [
    'https://www.facebook.com/groups/123',
    'https://www.facebook.com/groups/123/posts/456',
    'https://www.facebook.com/pages/Some-Page/123',
    'https://www.facebook.com/photo/?fbid=1',
    'https://www.facebook.com/photo.php?fbid=1',
    'https://www.facebook.com/reel/123',
    'https://www.facebook.com/reels/123',
    'https://www.facebook.com/watch/?v=123',
    'https://www.facebook.com/story.php?story_fbid=1',
    'https://www.facebook.com/marketplace/item/1',
    'https://www.facebook.com/hashtag/cars',
    'https://www.facebook.com/login',
    'https://www.facebook.com/me',
    'https://www.facebook.com/home.php',
    'https://www.facebook.com/following',
    'https://www.facebook.com/home',
    'https://www.facebook.com/comet',
    'https://www.facebook.com/stories',
    'https://www.facebook.com/profile.php?id=100012345&sk=followers',
    'https://www.facebook.com/profile.php?id=100012345&sk=following',
  ]) {
    assert.equal(parseProfileLink(href), null, href);
  }
});

test('parseProfileLink: rejects non-facebook hosts, credentials and junk', () => {
  assert.equal(parseProfileLink('https://evil.com/john.doe'), null);
  assert.equal(parseProfileLink('https://www.facebook.com.evil.com/john.doe'), null);
  assert.equal(parseProfileLink('https://user:pass@www.facebook.com/john.doe'), null);
  assert.equal(parseProfileLink('javascript:alert(1)'), null);
  assert.equal(parseProfileLink('not a url'), null);
  assert.equal(parseProfileLink(''), null);
  assert.equal(parseProfileLink(null), null);
});

test('filterProfileLinks: dedupes by profile URL and drops non-user links', () => {
  const filtered = filterProfileLinks([
    { href: '/john.doe', text: ' John Doe ' },
    { href: '/john.doe?x=1', text: 'Duplicate' },
    { href: '/groups/1', text: 'Group' },
    { href: '/profile.php?id=10000042', text: 'Jane' },
    { href: '/jane_doe', text: 'Follow' },
  ]);

  assert.equal(filtered.length, 3);
  assert.deepEqual(filtered[0], {
    name: 'John Doe',
    profileUrl: 'https://www.facebook.com/john.doe',
    userId: 'john.doe',
  });
  assert.deepEqual(filtered[1], {
    name: 'Jane',
    profileUrl: 'https://www.facebook.com/profile.php?id=10000042',
    userId: '10000042',
  });
  // "Follow" 是 UI 文案，不能当作用户名。
  assert.equal(filtered[2].name, null);
  assert.equal(filtered[2].profileUrl, 'https://www.facebook.com/jane_doe');
});

test('filterProfileLinks: tolerates strings and non-array input', () => {
  assert.deepEqual(filterProfileLinks(['/alice', '/alice', '/bob']).map((entry) => entry.userId), [
    'alice', 'bob',
  ]);
  assert.deepEqual(filterProfileLinks(null), []);
  assert.deepEqual(filterProfileLinks('nope'), []);
});

test('filterProfileLinks: excludes the logged-in account itself', () => {
  const filtered = filterProfileLinks(
    ['/me', '/dealer', '/profile.php?id=100012345'],
    undefined,
    { excludeProfileUrls: ['https://www.facebook.com/dealer'] },
  );
  assert.deepEqual(filtered.map((entry) => entry.profileUrl), [
    'https://www.facebook.com/profile.php?id=100012345',
  ]);
});

test('buildFollowingTabUrl: builds the right tab URL per profile type', () => {
  assert.equal(
    buildFollowingTabUrl('https://www.facebook.com/john.doe'),
    'https://www.facebook.com/john.doe/following',
  );
  assert.equal(
    buildFollowingTabUrl('https://www.facebook.com/profile.php?id=100012345'),
    'https://www.facebook.com/profile.php?id=100012345&sk=following',
  );
  // people 链接会先归一成数字主页，再拼 sk=following。
  assert.equal(
    buildFollowingTabUrl('https://www.facebook.com/people/John-Doe/100012345'),
    'https://www.facebook.com/profile.php?id=100012345&sk=following',
  );
  assert.equal(buildFollowingTabUrl('not a profile'), null);
  assert.equal(buildFollowingTabUrl(null), null);
});

test('parsePostPermalink: picks post permalinks and ignores profile links', () => {
  assert.equal(
    parsePostPermalink('/john.doe/posts/12345?__cft__=abc'),
    'https://www.facebook.com/john.doe/posts/12345',
  );
  assert.equal(parsePostPermalink('/posts/12345'), 'https://www.facebook.com/posts/12345');
  assert.equal(parsePostPermalink('/share/p/abcDEF'), 'https://www.facebook.com/share/p/abcDEF');
  assert.equal(
    parsePostPermalink('/story.php?story_fbid=1&id=2'),
    'https://www.facebook.com/story.php?story_fbid=1&id=2',
  );
  assert.equal(parsePostPermalink('/john.doe'), null);
  assert.equal(parsePostPermalink('/john.doe/photo?fbid=1'), null);
  assert.equal(parsePostPermalink('https://evil.com/john.doe/posts/1'), null);
});

test('parsePostPermalink: accepts photo-based listing permalinks', () => {
  assert.equal(
    parsePostPermalink('/photo/?fbid=123'),
    'https://www.facebook.com/photo/?fbid=123',
  );
  assert.equal(
    parsePostPermalink('/photo.php?fbid=1&set=a.2&id=3&__tn__=x'),
    'https://www.facebook.com/photo.php?fbid=1&set=a.2&id=3',
  );
  assert.equal(
    parsePostPermalink('/dealer/photos/a.123/456?type=3'),
    'https://www.facebook.com/dealer/photos/a.123/456',
  );
  assert.equal(parsePostPermalink('/photo/'), null);
  assert.equal(parsePostPermalink('/photo.php?set=a.2'), null);
});

test('parseCommentAuthorName: strips the relative-time suffix', () => {
  assert.equal(parseCommentAuthorName('Comment by John Doe 2 hrs ago'), 'John Doe');
  assert.equal(parseCommentAuthorName('Comment by Jane Smith'), 'Jane Smith');
  assert.equal(parseCommentAuthorName('Comment by Bob yesterday'), 'Bob');
  assert.equal(parseCommentAuthorName('something else'), null);
  assert.equal(parseCommentAuthorName(null), null);
});

const COMMENT_POST_HTML = `
<div role="article" aria-label="Post by Dealer">
  <div data-ad-preview="message" dir="auto">Toyota Camry 2015 for sale N8,500,000 Lagos</div>
  <div role="article" aria-label="Comment by John Doe">
    <a href="/john.doe?comment_id=1"><span>John Doe</span></a>
    <div dir="auto">How much is this car?</div>
    <a href="/john.doe/posts/1"><time datetime="2026-11-20T10:00:00.000Z">2h</time></a>
  </div>
  <div role="article" aria-label="Comment by Jane Smith">
    <a href="https://www.facebook.com/profile.php?id=100012345"><span>Jane Smith</span></a>
    <div dir="auto">I'm interested, please PM me</div>
    <div role="article" aria-label="Comment by John Doe">
      <a href="/john.doe"><span>John Doe</span></a>
      <div dir="auto">Reply to Jane, not a top-level comment</div>
    </div>
  </div>
</div>`;

test('parseCommentsFromHtml: extracts top-level comment authors, links and text', () => {
  const comments = parseCommentsFromHtml(COMMENT_POST_HTML);
  assert.equal(comments.length, 2);
  assert.deepEqual(comments[0], {
    name: 'John Doe',
    profileUrl: 'https://www.facebook.com/john.doe',
    comment: 'How much is this car?',
    postedAt: '2026-11-20T10:00:00.000Z',
  });
  assert.deepEqual(comments[1], {
    name: 'Jane Smith',
    profileUrl: 'https://www.facebook.com/profile.php?id=100012345',
    comment: "I'm interested, please PM me",
    postedAt: null,
  });
});

test('parseCommentsFromHtml: nested replies are not treated as top-level comments', () => {
  const comments = parseCommentsFromHtml(COMMENT_POST_HTML);
  assert.equal(comments.length, 2);
  assert.equal(comments.some((comment) => /Reply to Jane/.test(comment.comment ?? '')), false);
});

test('parseCommentsFromHtml: comments-only markup is supported', () => {
  const html = `
    <div role="article" aria-label="Comment by Alice">
      <a href="/alice"><div dir="auto">Alice</div></a>
      <div dir="auto">Price?</div>
    </div>`;
  assert.deepEqual(parseCommentsFromHtml(html), [{
    name: 'Alice',
    profileUrl: 'https://www.facebook.com/alice',
    comment: 'Price?',
    postedAt: null,
  }]);
});

test('parseCommentsFromHtml: falls back to anchor text when aria-label is absent', () => {
  const html = '<div role="article"><a href="/bob"><span>Bob</span></a><div dir="auto">How much?</div></div>';
  assert.deepEqual(parseCommentsFromHtml(html), [{
    name: 'Bob',
    profileUrl: 'https://www.facebook.com/bob',
    comment: 'How much?',
    postedAt: null,
  }]);
});

test('parseCommentsFromHtml: skips UI text and author names inside anchors', () => {
  const html = `
    <div role="article" aria-label="Comment by Cara">
      <a href="/cara"><div dir="auto">Cara</div></a>
      <div dir="auto">Like</div>
      <div dir="auto">Is this still available?</div>
    </div>`;
  const [comment] = parseCommentsFromHtml(html);
  assert.equal(comment.name, 'Cara');
  assert.equal(comment.comment, 'Is this still available?');
});

test('parseCommentsFromHtml: empty markup returns an empty array', () => {
  assert.deepEqual(parseCommentsFromHtml(''), []);
  assert.deepEqual(parseCommentsFromHtml('<div>no comments</div>'), []);
});
