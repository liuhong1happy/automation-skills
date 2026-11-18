// skill: nairaland.thread_collect@0.1.0（市场 skill）
//
// 只读采集：用 runner 注入的真 Chrome 打开 Nairaland 帖子页，抽取主题与回复，
// 需要更多回复时按 `/<n+1>` 翻页，直到 maxReplies 或帖子末页。
//
// 约束（契约 07-market-skill-package.md）：
//   - 只用 ctx.sdk（launchChrome / SkillError / AbortError / abortable / sleep /
//     assertPublicHttpUrl / ensureProfileDir），不 import sidecar 内部模块；
//   - 模块顶层无副作用；浏览器句柄在 finally 里 close；
//   - Cloudflare 挑战超过 15s 抛 need_human，不把 run 挂到超时；
//   - 0 条回复是有效结果（count=0）；页面抽不到任何帖子才是 selector_timeout。
//
// 错误码：url_not_allowed / invalid_param / browser_launch_failed / page_load_timeout /
//         selector_timeout / need_human。

import {
  ParamError,
  buildPageUrl,
  buildResult,
  normalizeParams,
  splitThreadPosts,
} from './parse.mjs';

export const id = 'nairaland.thread_collect';
export const version = '0.1.0';

const POST_SELECTOR = 'td.postbody, div.postbody, .postbody, a[name]';
const NAV_TIMEOUT_MAX = 45000;
const POST_WAIT_TIMEOUT_MS = 20000;
const CHALLENGE_GRACE_MS = 15000;
const MAX_PAGES = 60;

const CHALLENGE_MARKER_SELECTOR =
  '#challenge-running, #challenge-stage, #challenge-form, .cf-browser-verification, #cf-please-wait';
const CHALLENGE_TITLE = /just a moment|attention required|请稍候|잠시만|un momento|安全验证|正在验证/i;
const CHALLENGE_TEXT =
  /正在进行安全验证|进行安全验证|正在验证您是否是真人|just a moment|checking your browser|verify you are human/i;

function toSkillError(sdk, error) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError) || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try {
    ctx.log?.(level, message);
  } catch {
    // 日志失败不影响采集。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress?.(pct, note);
  } catch {
    // 进度上报失败不影响采集。
  }
}

function remainingMs(deadline, sdk) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('page_load_timeout', 'run timed out');
  return left;
}

function defaultSleep(sdk) {
  return (ms) => (typeof sdk.sleep === 'function'
    ? sdk.sleep(ms)
    : new Promise((resolve) => setTimeout(resolve, ms)));
}

async function navigate(page, url, { deadline, signal, sdk }) {
  try {
    await sdk.abortable(
      page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remainingMs(deadline, sdk), NAV_TIMEOUT_MAX),
      }),
      signal,
    );
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
  }
}

/**
 * 在页面上下文里判断 Cloudflare 挑战是否还在。挑战页清掉后 <title> 可能还会残留
 * 「请稍等…」，所以按「DOM 标记 → 正文挑战文案 → 标题兜底」判断。
 */
async function stillChallenged(page, title, run) {
  try {
    const state = await run(
      page.evaluate((selector) => ({
        marker: Boolean(document.querySelector(selector)),
        text: (document.body?.innerText ?? '').slice(0, 400),
      }), CHALLENGE_MARKER_SELECTOR),
    );
    if (state.marker) return true;
    if (CHALLENGE_TEXT.test(state.text)) return true;
    if (state.text.trim() === '') return CHALLENGE_TITLE.test(title ?? '');
    return false;
  } catch {
    return CHALLENGE_TITLE.test(title ?? '');
  }
}

/** 挑战最多等 15s；过不了就交回人工。 */
async function settleChallenge(page, { deadline, signal, sdk, ctx }) {
  const run = (promise) => sdk.abortable(promise, signal);
  const sleep = defaultSleep(sdk);
  const started = Date.now();
  let title = await run(page.title());
  let challenged = await stillChallenged(page, title, run);

  while (challenged) {
    const waited = Date.now() - started;
    if (waited >= CHALLENGE_GRACE_MS || Date.now() >= deadline) {
      const secs = Math.max(1, Math.round(waited / 1000));
      throw new sdk.SkillError(
        'need_human',
        `Cloudflare challenge still showing after ${secs}s；请在终端浏览器里手动完成验证后重跑（profile 放行凭据可能已过期）`,
      );
    }
    log(ctx, 'info', `cloudflare challenge detected (${Math.floor(waited / 1000)}s)`);
    await run(sleep(500));
    title = await run(page.title());
    challenged = await stillChallenged(page, title, run);
  }
  return title;
}

async function extractOnce(page, { signal, sdk }) {
  try {
    return await sdk.abortable(page.evaluate(extractThreadDom), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('selector_timeout', `failed to extract thread: ${error?.message ?? error}`);
  }
}

/**
 * 页面上下文函数（会被序列化进 Chrome 执行，不能引用模块作用域）。
 * 真站点（2026-11 结构）：帖子正文是 `td.postbody`，作者在 `td.poster a`，
 * 时间在 `span.s` 里；旧版/变体页面用 post 锚点 `a[name="<postId>"]` 兜底。
 */
function extractThreadDom() {
  const cleanInline = (value) => (typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim()
    : '');
  const cleanText = (value) => {
    if (typeof value !== 'string') return '';
    return value
      .replace(/\r\n?/g, '\n')
      .replace(/ /g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };
  const textOf = (el) => (el ? (el.innerText ?? el.textContent ?? '') : '');

  // 标题：优先 h1/h2，跳过面包屑（含 " / " 或 Nairaland Forum）。
  let title = '';
  for (const el of document.querySelectorAll('h1, h2')) {
    const candidate = cleanInline(textOf(el));
    if (!candidate) continue;
    if (/nairaland forum/i.test(candidate)) continue;
    if (candidate.includes(' / ')) continue;
    title = candidate;
    break;
  }
  if (!title) {
    const og = document.querySelector('meta[property="og:title"]');
    title = cleanInline(og?.getAttribute('content') ?? '');
  }
  if (!title) {
    title = cleanInline(document.title).replace(/\s*[-|]\s*Nairaland.*$/i, '');
  }

  // 版块：面包屑里最后一个版块链接。
  let board = null;
  const crumb = [...document.querySelectorAll('h2, .breadcrumb, .breadcrumbs, #breadcrumb')]
    .find((el) => /nairaland/i.test(textOf(el)));
  if (crumb) {
    const links = [...crumb.querySelectorAll('a[href]')]
      .map((a) => ({ href: a.getAttribute('href') ?? '', text: cleanInline(a.textContent) }))
      .filter((item) => /^\/[a-z][a-z0-9_-]*$/i.test(item.href));
    const last = links[links.length - 1];
    if (last?.text) board = last.text;
  }

  const authorNear = (node) => {
    const scopes = [node.closest('tr'), node.closest('table'), node.parentElement, node]
      .filter(Boolean);
    for (const scope of scopes) {
      const anchor = scope.querySelector('a.user, td.poster a, td.poster b a, .poster a');
      const name = anchor ? cleanInline(anchor.textContent) : '';
      if (name) return name;
    }
    return null;
  };

  const postedNear = (node) => {
    const scopes = [node.closest('tr'), node.closest('table'), node.parentElement]
      .filter(Boolean);
    for (const scope of scopes) {
      const el = scope.querySelector('span.s, td.poster .s, time, .timestamp, td.poster');
      const text = el ? cleanInline(textOf(el)) : '';
      if (!text) continue;
      const date = text.match(
        /(?:\d{1,2}:\d{2}\s*(?:am|pm)?\s*)?(?:on\s+)?(?:[A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4})/i,
      );
      return date ? cleanInline(date[0]) : text;
    }
    return null;
  };

  const posts = [];
  const bodyNodes = [...document.querySelectorAll('td.postbody, div.postbody, .postbody')];
  if (bodyNodes.length > 0) {
    bodyNodes.forEach((node, index) => {
      const anchor = node.querySelector('a[name]')
        ?? node.closest('tr')?.querySelector('a[name]')
        ?? null;
      const rawId = anchor ? (anchor.getAttribute('name') ?? '') : '';
      posts.push({
        id: /^\d+$/.test(rawId) ? rawId : `body-${index}`,
        author: authorNear(node),
        postedAt: postedNear(node),
        text: cleanText(textOf(node)),
      });
    });
  }

  // 兜底：按帖子锚点 a[name="<postId>"] 切分。
  if (posts.length === 0) {
    const anchors = [...document.querySelectorAll('a[name]')]
      .filter((anchor) => /^\d{5,}$/.test(anchor.getAttribute('name') ?? ''));
    anchors.forEach((anchor, index) => {
      const scope = anchor.closest('tr') ?? anchor.closest('table') ?? anchor.parentElement;
      const bodyNode = scope?.querySelector('td.postbody, div.postbody, .postbody')
        ?? scope?.querySelector('td:last-child')
        ?? scope;
      posts.push({
        id: anchor.getAttribute('name') || `anchor-${index}`,
        author: authorNear(bodyNode ?? anchor),
        postedAt: postedNear(bodyNode ?? anchor),
        text: cleanText(textOf(bodyNode ?? anchor)),
      });
    });
  }

  return { title, board, posts };
}

function postKey(post) {
  if (post && typeof post.id === 'string' && post.id !== '') return `id:${post.id}`;
  return `txt:${post?.author ?? ''}|${post?.postedAt ?? ''}|${post?.text ?? ''}`;
}

export async function execute({ params, ctx }) {
  const sdk = ctx.sdk;
  const signal = ctx.signal;

  let normalized;
  try {
    normalized = normalizeParams(params);
  } catch (error) {
    throw toSkillError(sdk, error);
  }

  const { maxReplies, includeText, baseUrl, accountRef } = normalized;
  const deadline = Date.now() + normalized.timeoutMs;

  // SSRF 防护 + 主机白名单（parseThreadUrl 已先做主机白名单）。
  try {
    await sdk.abortable(sdk.assertPublicHttpUrl(baseUrl), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw toSkillError(sdk, error);
  }

  let profileDir;
  try {
    profileDir = normalized.profileDir ?? sdk.ensureProfileDir(accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${error?.message ?? error}`,
    );
  }

  let launcher = null;
  let launchPromise = null;

  try {
    log(ctx, 'info', `launching chrome (headless=${normalized.headless}, profile=${profileDir})`);
    progress(ctx, 5, 'launching browser');

    launchPromise = sdk.launchChrome({ profileDir, headless: normalized.headless });
    // abort 先于 launch 结算时，launch 之后仍会返回句柄，需要补关。
    launchPromise.then(
      (late) => {
        if (signal?.aborted) {
          try {
            late?.close?.();
          } catch {
            // 补关失败不影响结果。
          }
        }
      },
      () => {},
    );

    try {
      launcher = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = launcher?.page ?? launcher?.context?.pages?.()[0];
    if (!page) {
      throw new sdk.SkillError('browser_launch_failed', 'launchChrome returned no page');
    }

    log(ctx, 'info', `browser ready, opening ${baseUrl}`);
    progress(ctx, 15, 'opening thread');
    await navigate(page, baseUrl, { deadline, signal, sdk });
    await settleChallenge(page, { deadline, signal, sdk, ctx });

    try {
      await sdk.abortable(
        page.waitForSelector(POST_SELECTOR, {
          state: 'attached',
          timeout: Math.min(remainingMs(deadline, sdk), POST_WAIT_TIMEOUT_MS),
        }),
        signal,
      );
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('selector_timeout', `thread posts did not appear: ${error?.message ?? error}`);
    }

    progress(ctx, 65, 'extracting');
    let rawPage = await extractOnce(page, { signal, sdk });

    const seen = new Set();
    const collected = [];
    const markSeen = (post) => {
      seen.add(postKey(post));
    };
    const collect = (posts) => {
      let added = 0;
      for (const post of posts) {
        const key = postKey(post);
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(post);
        added += 1;
      }
      return added;
    };

    let meta = null;
    let pageNumber = 1;

    while (true) {
      const posts = Array.isArray(rawPage?.posts) ? rawPage.posts : [];
      if (posts.length === 0) {
        if (pageNumber === 1) {
          throw new sdk.SkillError('selector_timeout', 'no posts found on thread page');
        }
        break;
      }

      if (pageNumber === 1) {
        const { first, replies } = splitThreadPosts(posts);
        meta = {
          title: rawPage.title || null,
          author: first?.author ?? null,
          postedAt: first?.postedAt ?? null,
          board: rawPage.board || null,
          body: first?.text ?? '',
        };
        // 原帖只记 seen，不进 replies；避免后续翻页重复计入回复。
        if (first) markSeen(first);
        collect(replies);
      } else if (collect(posts) === 0) {
        // 服务器把越界页码重定向回了第一页：没有新帖子，停止翻页。
        break;
      }

      if (collected.length >= maxReplies) break;

      pageNumber += 1;
      if (pageNumber > MAX_PAGES) break;

      const nextUrl = buildPageUrl(baseUrl, pageNumber);
      progress(ctx, Math.min(90, 65 + pageNumber * 3), `page ${pageNumber}`);
      log(ctx, 'info', `opening page ${pageNumber}: ${nextUrl}`);
      await navigate(page, nextUrl, { deadline, signal, sdk });
      await settleChallenge(page, { deadline, signal, sdk, ctx });

      // 末页之后 Nairaland 可能没有帖子（或重定向回第一页）：等不到就按结束处理。
      try {
        await sdk.abortable(
          page.waitForSelector(POST_SELECTOR, {
            state: 'attached',
            timeout: Math.min(remainingMs(deadline, sdk), 15000),
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(sdk, error)) throw error;
        log(ctx, 'info', `no posts on page ${pageNumber}; treating as end of thread`);
        break;
      }

      rawPage = await extractOnce(page, { signal, sdk });
    }

    const result = buildResult({
      url: baseUrl,
      meta,
      replies: collected,
      includeText,
      maxReplies,
    });

    log(ctx, 'info', `collected ${result.count} repl${result.count === 1 ? 'y' : 'ies'} across ${pageNumber} page(s)`);
    progress(ctx, 100, 'done');
    return result;
  } finally {
    if (launcher) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果；sidecar 退出前仍会清理子进程。
      }
    }
  }
}
