// skill: autosandcartalk.collect@0.1.0
//
// 只读采集：用 runner 注入的持久 Chrome profile 打开 Autos and Car Talk
// （XenForo 2）的版块页或搜索结果页，抽取帖子标题、链接、作者、发帖时间与摘要。
//
// 站点实测（ops/promotion/channels/autosandcartalk.md、ops/tools/pw/act-login.mjs）：
//   - 帖子行：.structItem；标题：.structItem-title a；
//   - 作者与发帖时间在 .structItem-parts（a.username / time[datetime]）；
//   - 空版块仍有 .blockMessage--empty，分类页是 .nodeList 而不是 .structItem。
// 因此能区分「0 条」与「页面结构不认识 / 走错页面」。
//
// 错误码：url_not_allowed / not_a_board_page / account_not_logged_in /
//         browser_launch_failed / page_load_timeout / selector_timeout / need_human。
// 取消：所有等待都包 abortable / 带 signal 的 sleep，AbortError 原样抛出。
//
// 除 id/version/execute 外导出的纯函数只服务于 test/*.test.mjs（契约 §6），
// 顶层没有任何副作用。

const SITE = 'autosandcartalk.com';
const ALLOWED_HOSTS = new Set(['autosandcartalk.com', 'www.autosandcartalk.com']);

const MAX_POSTS_MIN = 1;
const MAX_POSTS_MAX = 50;
const MAX_POSTS_DEFAULT = 20;
const TIMEOUT_MIN = 5000;
const TIMEOUT_MAX = 600000;
const TIMEOUT_DEFAULT = 180000;

const LIST_WAIT_TIMEOUT_MS = 20000;
// Cloudflare 挑战超过这个时间仍不放行就交回人工，不把 run 拖到超时。
const CHALLENGE_GRACE_MS = 15000;
const CHALLENGE_RE =
  /just a moment|checking your browser|verify you are human|attention required|pardon our interruption|ddos-guard/i;

/** 本地参数错误类：execute 里替换成 ctx.sdk.SkillError，单测里直接断言 code。 */
class SkillParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillParamError';
    this.code = code;
  }
}

function fail(ErrorImpl, code, message) {
  throw new ErrorImpl(code, message);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

/**
 * 只允许 autosandcartalk.com / www.autosandcartalk.com 的 http(s) 绝对地址。
 * @param {unknown} raw
 * @param {new (code: string, message: string) => Error} [ErrorImpl]
 * @returns {URL}
 */
export function parseBoardUrl(raw, ErrorImpl = SkillParamError) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail(ErrorImpl, 'url_not_allowed', 'boardUrl is required');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(ErrorImpl, 'url_not_allowed', 'boardUrl is not a valid absolute URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    fail(ErrorImpl, 'url_not_allowed', `unsupported protocol: ${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') {
    fail(ErrorImpl, 'url_not_allowed', 'boardUrl must not contain credentials');
  }
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) {
    fail(
      ErrorImpl,
      'url_not_allowed',
      `host not allowed: ${url.hostname}（允许：${[...ALLOWED_HOSTS].join(', ')}）`,
    );
  }
  return url;
}

/**
 * 参数归一：maxPosts 与 timeoutMs 夹到合法区间，headless 只认布尔值、默认 true。
 * @param {unknown} raw
 * @param {new (code: string, message: string) => Error} [ErrorImpl]
 */
export function normalizeParams(raw, ErrorImpl = SkillParamError) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const boardUrl = parseBoardUrl(input.boardUrl, ErrorImpl);
  return {
    boardUrl: boardUrl.href,
    maxPosts: clamp(parseIntOr(input.maxPosts, MAX_POSTS_DEFAULT), MAX_POSTS_MIN, MAX_POSTS_MAX),
    headless: typeof input.headless === 'boolean' ? input.headless : true,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT), TIMEOUT_MIN, TIMEOUT_MAX),
  };
}

/** 输出形状固定为 { site, boardUrl, posts[], count }；缺字段补 null。 */
export function buildCollectResult(boardUrl, posts = []) {
  const normalized = (Array.isArray(posts) ? posts : []).map((post) => ({
    url: post?.url ?? null,
    title: post?.title ?? null,
    author: post?.author ?? null,
    postedAt: post?.postedAt ?? null,
    excerpt: post?.excerpt ?? null,
  }));
  return {
    site: SITE,
    boardUrl,
    posts: normalized,
    count: normalized.length,
  };
}

function remainingMs(deadline, ErrorImpl) {
  const left = deadline - Date.now();
  if (left <= 0) fail(ErrorImpl, 'page_load_timeout', 'run timed out');
  return left;
}

function isAbort(error, sdk) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError) || error?.name === 'AbortError';
}

function resolveProfileDir(params, sdk, accountRef) {
  const injected = params?.profileDir;
  if (typeof injected === 'string' && injected.trim() !== '') return injected.trim();
  return sdk.ensureProfileDir(accountRef);
}

async function looksLikeChallenge(page) {
  try {
    const title = await page.title();
    if (CHALLENGE_RE.test(title)) return true;
    return await page.evaluate(() => Boolean(
      document.querySelector('#challenge-form, #cf-challenge-running, .cf-browser-verification'),
    ));
  } catch {
    // 页面正在跳转时读不到状态，下一轮再看。
    return false;
  }
}

/** Cloudflare 挑战宽限 CHALLENGE_GRACE_MS；仍不过就 need_human。 */
async function settleChallenge(page, { sdk, signal, ctx, deadline }) {
  const started = Date.now();
  while (await looksLikeChallenge(page)) {
    if (Date.now() - started >= CHALLENGE_GRACE_MS) {
      throw new sdk.SkillError(
        'need_human',
        `Cloudflare challenge still present after ${Math.round(CHALLENGE_GRACE_MS / 1000)}s`,
      );
    }
    ctx.log('info', 'cloudflare challenge in progress');
    await sdk.abortable(sdk.sleep(1000), signal);
    remainingMs(deadline, sdk.SkillError);
  }
}

const EXTRACT_POSTS = () => {
  const clean = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const absolute = (href) => {
    try {
      return new URL(href, window.location.href).href;
    } catch {
      return null;
    }
  };
  const seen = new Set();
  const items = [];

  for (const row of document.querySelectorAll('.structItem')) {
    const anchor = row.querySelector('.structItem-title a[href], a[href*="/threads/"]');
    const url = anchor ? absolute(anchor.getAttribute('href')) : null;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const authorEl = row.querySelector('.structItem-parts a.username') ?? row.querySelector('a.username');
    const timeEl = row.querySelector('.structItem-parts time[datetime]') ?? row.querySelector('time[datetime]');
    const minor = row.querySelector('.structItem-minor') ?? row.querySelector('.structItem-preview');
    items.push({
      url,
      title: clean(anchor.textContent),
      author: authorEl ? clean(authorEl.textContent) : null,
      postedAt: timeEl ? (timeEl.getAttribute('datetime') || clean(timeEl.textContent)) : null,
      excerpt: minor ? (clean(minor.textContent)?.slice(0, 300) ?? null) : null,
    });
  }

  // 布局漂移兜底：没有 .structItem 时按帖子链接抽标题，其余字段留 null。
  if (items.length === 0) {
    for (const anchor of document.querySelectorAll('a[href*="/threads/"]')) {
      const url = absolute(anchor.getAttribute('href'));
      if (!url || seen.has(url)) continue;
      let pathname;
      try {
        pathname = new URL(url).pathname;
      } catch {
        continue;
      }
      if (!/^\/threads\/[^/]+\.\d+\/?$/.test(pathname)) continue;
      const title = clean(anchor.textContent);
      if (!title) continue;
      seen.add(url);
      items.push({ url, title, author: null, postedAt: null, excerpt: null });
    }
  }

  return {
    finalUrl: window.location.href,
    pageTitle: document.title,
    listFound: Boolean(document.querySelector(
      '.js-threadList, .structItemContainer, .structItem, .blockMessage--empty, .block--messages, '
        + '.blockMessage, .no-results',
    )),
    categoryPage: Boolean(document.querySelector('.nodeList, .block--category, .categoryList')),
    loginWall: /\/login\/?$/.test(window.location.pathname)
      || Boolean(document.querySelector('input[name="password"]')),
    errorText: [...document.querySelectorAll('.blockMessage--error, .formRow .error, .js-error')]
      .map((element) => (element.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' | '),
    items,
  };
};

export const id = 'autosandcartalk.collect';
export const version = '0.1.0';

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, log: Function, progress: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  const { boardUrl, maxPosts, headless, timeoutMs } = normalizeParams(params, sdk.SkillError);
  const { signal } = ctx;
  const deadline = Date.now() + timeoutMs;
  const accountRef = typeof params?.accountRef === 'string' && params.accountRef.trim() !== ''
    ? params.accountRef.trim()
    : 'autosandcartalk-main';

  // 采集任意 URL 前的 SSRF 兜底；host 白名单已在 normalizeParams 校验。
  await sdk.assertPublicHttpUrl(boardUrl);

  let close = null;

  try {
    const profileDir = resolveProfileDir(params, sdk, accountRef);
    ctx.log('info', `launching chrome (headless=${headless}, profile=${profileDir})`);
    ctx.progress(5, 'launching browser');

    const launchPromise = sdk.launchChrome({ profileDir, headless });
    // abort 先于 launch 结算时，launch 之后仍会返回一个实例，需要补关。
    launchPromise.then(
      (late) => {
        if (signal?.aborted) Promise.resolve(late?.close?.()).catch(() => {});
      },
      () => {},
    );

    let launched;
    try {
      launched = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }
    close = typeof launched?.close === 'function' ? launched.close.bind(launched) : null;

    const context = launched?.context;
    const page = launched?.page
      ?? context?.pages?.()[0]
      ?? (context ? await sdk.abortable(context.newPage(), signal) : null);
    if (!page) {
      throw new sdk.SkillError('browser_launch_failed', 'launchChrome returned no page');
    }

    ctx.log('info', 'browser ready');
    ctx.progress(15, 'browser ready');

    if (page.url() !== boardUrl) {
      try {
        await sdk.abortable(
          page.goto(boardUrl, { waitUntil: 'domcontentloaded', timeout: remainingMs(deadline, sdk.SkillError) }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
      }
    }

    // 重定向后仍必须是白名单站点，避免被带去第三方登录页。
    parseBoardUrl(page.url(), sdk.SkillError);

    ctx.progress(40, 'waiting for cloudflare');
    await settleChallenge(page, { sdk, signal, ctx, deadline });

    ctx.progress(60, 'waiting for thread list');
    try {
      await sdk.abortable(
        page.waitForSelector(
          '.structItem, .js-threadList, .blockMessage, .no-results, .block--messages',
          { state: 'attached', timeout: Math.min(remainingMs(deadline, sdk.SkillError), LIST_WAIT_TIMEOUT_MS) },
        ),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'selector_timeout',
        `thread list did not appear: ${error?.message ?? error}`,
      );
    }

    ctx.progress(80, 'extracting posts');
    let pageData;
    try {
      pageData = await sdk.abortable(page.evaluate(EXTRACT_POSTS), signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('page_load_timeout', `failed to extract posts: ${error?.message ?? error}`);
    }

    const posts = (pageData?.items ?? []).filter((post) => post.url && post.title).slice(0, maxPosts);

    if (posts.length === 0) {
      // 区分「真的 0 条」与「结构不认识 / 走错页面」，不静默返回空。
      if (pageData?.loginWall) {
        throw new sdk.SkillError('account_not_logged_in', `account ${accountRef} is not logged in`);
      }
      if (pageData?.categoryPage) {
        throw new sdk.SkillError(
          'not_a_board_page',
          'boardUrl points to a category page; pass a forum board or search results URL',
        );
      }
      if (pageData?.errorText) {
        throw new sdk.SkillError(
          'selector_timeout',
          `page returned an error instead of a thread list: ${pageData.errorText}`,
        );
      }
      if (!pageData?.listFound) {
        throw new sdk.SkillError(
          'selector_timeout',
          'no recognizable thread list on the page; site layout may have changed',
        );
      }
      ctx.log('info', 'board page loaded with zero threads');
    }

    ctx.progress(100, 'done');
    ctx.log('info', `extracted ${posts.length} post(s) from ${pageData?.finalUrl ?? boardUrl}`);

    return buildCollectResult(boardUrl, posts);
  } finally {
    if (close) {
      try {
        await close();
      } catch {
        // close 失败不影响结果。
      }
    }
  }
}
