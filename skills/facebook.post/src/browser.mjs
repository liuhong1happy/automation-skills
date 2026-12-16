import fs from 'node:fs';
import path from 'node:path';

// facebook.post 的浏览器适配层：枚举个人主页/自有公共主页，填写并提交图文帖。
//
// 选择器只依赖相对稳定的结构（role="dialog"、contenteditable、role="button"
// 与精确按钮文案）。Facebook 改版后若抽不到，提交前按 post_failed 失败（可安全
// 重试）；一旦点过发布按钮，任何不确定都只能返回 post_unknown，由 engine 转
// need_human，绝不报可重试的失败。
//
// 不自动登录、不绕过验证码/检查点、不批量操作。

import {
  cleanPostUrl,
  filterPageCandidates,
  isFacebookPostUrl,
  looksLikeEmptyPagesPage,
  matchRiskControl,
  pageUrlForId,
  saysNoPages,
  selectNoticeText,
} from './params.mjs';

const NAV_TIMEOUT_MAX = 45000;
const COMPOSER_WAIT_MS = 25000;
// After an identity switch Facebook may still be painting the feed (a blank
// splash with the Meta logo); clicking the composer trigger then does nothing.
const FEED_READY_WAIT_MS = 45000;
const UPLOAD_SETTLE_MS = 45000;
// Facebook accepts the files locally (blob previews) before the bytes reach its
// CDN. Publishing during that window silently drops the photos and posts text
// only, so always give the upload a minimum head start.
const UPLOAD_MIN_SETTLE_MS = 12000;
const PUBLISH_READY_MS = 15000;
const SUBMIT_CONFIRM_MS = 30000;
const FB_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
const URL_SHORTCUT_PATH = /^\/(?:l\.php|sharer|dialog|plugins)(?:[/?#]|$)/i;
const AUTH_PATH = /^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i;

/**
 * Guard every navigation target. Keeps `page.goto`/posting on facebook.com
 * and never follows link-shortener, share-dialog or auth redirect paths.
 */
function assertFacebookNavUrl(raw, sdk, label) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new sdk.SkillError('url_not_allowed', `invalid navigation target for ${label}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new sdk.SkillError('url_not_allowed', `navigation target must be http(s) for ${label}`);
  }
  if (!FB_HOSTS.has(url.hostname.toLowerCase())) {
    throw new sdk.SkillError(
      'url_not_allowed',
      `navigation target host is not facebook.com for ${label}`,
    );
  }
  if (URL_SHORTCUT_PATH.test(url.pathname)) {
    throw new sdk.SkillError('url_not_allowed', `navigation target path is not allowed for ${label}`);
  }
  if (AUTH_PATH.test(url.pathname)) {
    throw new sdk.SkillError(
      'need_human',
      `landed on a Facebook login/checkpoint page while opening ${label}`,
    );
  }
  return url;
}
const PAGES_URLS = [
  'https://www.facebook.com/pages/?category=your_pages',
  'https://www.facebook.com/me/accounts',
];

const COMPOSER_TRIGGERS = [
  'div[role="button"][aria-label*="Create post"]',
  'div[role="button"][aria-label*="Create a post"]',
  'div[role="button"][aria-label*="Write something"]',
  "div[role=\"button\"][aria-label*=\"What's on your mind\"]",
  'div[role="button"][aria-label*="发帖"]',
  'div[role="button"][aria-label*="写点什么"]',
  'div[role="button"]:has-text("Write something")',
  'div[role="button"]:has-text("Create post")',
  // 2026-11 中文首页的占位文案：「刘红，分享你的新鲜事吧！」/「分享你的想法」
  'div[role="button"]:has-text("分享你的新鲜事")',
  // 个人主页上的入口文案是「分享新鲜事」。
  'div[role="button"]:has-text("分享新鲜事")',
  'div[role="button"]:has-text("分享你的想法")',
  'div[role="button"]:has-text("，分享")',
  "div[role=\"button\"]:has-text(\"What's on your mind\")",
  'div[role="button"]:has-text("写点什么")',
  'div[role="button"]:has-text("发帖")',
];

const PUBLISH_LABELS = [
  'Post',
  'Publish',
  '发布',
  '发帖',
  'Publicar',
  'Publier',
  'Опубликовать',
  'Pubblica',
];

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

/**
 * Wait until a page-side predicate becomes truthy.
 *
 * Returns the JSHandle on success and null on timeout. Timeouts are normal
 * control flow here (the caller falls back), so they are not thrown; only
 * aborts propagate.
 */
async function waitInPage(page, ctx, fn, { timeout = 15000, polling = 300, arg = null } = {}) {
  try {
    return await ctx.sdk.abortable(
      page.waitForFunction(fn, arg, { timeout, polling }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return null;
  }
}

/** Wait for an element to be visible; returns its locator or null. */
async function waitVisible(page, ctx, selector, timeout = 15000) {
  const locator = page.locator(selector).first();
  try {
    await ctx.sdk.abortable(locator.waitFor({ state: 'visible', timeout }), ctx.signal);
    return locator;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return null;
  }
}

/** Wait until the composer placeholder shows the given identity name. */
async function waitComposerIdentity(page, ctx, name, timeout = 45000) {
  const handle = await waitInPage(page, ctx, (needle) => {
    const labels = [...document.querySelectorAll('[contenteditable="true"], div[role="button"]')]
      .map((el) => (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim());
    return labels.some((text) => /分享.*新鲜事|What's on your mind/.test(text) && text.includes(needle));
  }, { timeout, polling: 500, arg: name });
  return Boolean(handle);
}

/** Read the current composer identity ("<name>，分享你的新鲜事吧！"). */
async function composerIdentity(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => {
      const trigger = [...document.querySelectorAll('div[role="button"], [contenteditable="true"]')]
        .map((el) => (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim())
        .find((text) => /分享.*新鲜事|What's on your mind/.test(text)) || '';
      return trigger;
    }),
    ctx.signal,
  ).catch(() => '');
}

/** Placeholder text that means the feed composer is painted and ready. */
function feedComposerReady() {
  if (document.querySelector(
    'div[role="dialog"] div[contenteditable="true"], '
      + 'div[contenteditable="true"][role="textbox"]',
  )) return true;
  return [...document.querySelectorAll('div[role="button"]')].some((el) => {
    const text = `${el.getAttribute('aria-label') || ''} ${el.innerText || ''}`;
    return /分享.*新鲜事|分享新鲜事|分享你的想法|What's on your mind|Create post|Write something|发帖|写点什么/.test(text);
  });
}

async function navigate(page, url, ctx, deadline) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to open ${url}: ${error?.message ?? error}`,
    );
  }
}

async function readPageState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => {
      const body = document.body?.innerText || '';
      const lower = body.toLowerCase();
      const alertText = [...document.querySelectorAll(
        '[role="alert"], [role="alertdialog"], .blockMessage--error, [data-testid*="error" i]',
      )]
        .map((element) => element.innerText || '')
        .join('\n')
        .trim()
        .slice(0, 4000);
      return {
        hasFeed: Boolean(document.querySelector('div[role="feed"], div[role="main"]')),
        hasComposer: Boolean(document.querySelector(
          'div[role="dialog"] div[contenteditable="true"], '
            + 'div[role="button"][aria-label*="Create post" i], '
            + 'div[role="button"][aria-label*="Write something" i]',
        )),
        checkpoint: Boolean(document.querySelector(
          'form[action*="checkpoint"], input[name="approvals_code"], #checkpoint, [data-testid="checkpoint"]',
        )),
        loginForm: Boolean(document.querySelector(
          'input[name="email"][type="text"], input[name="pass"]',
        )),
        loginText: /log in to facebook|you must log in|登录 facebook|登录以继续|iniciar sesión|войти в facebook|connectez-vous à facebook/.test(lower),
        captcha: /captcha|security check|confirm your identity|安全验证|验证码/.test(lower),
        unavailable: /this content isn't available|content not available|该内容暂时无法显示|内容暂时无法显示|you don't have permission|无权查看/.test(lower),
        alertText,
        bodyText: body.slice(0, 4000),
      };
    }),
    ctx.signal,
  );
}

/** 登录墙/检查点/验证码 → need_human；风控提示 → 返回提示文本由调用方处理。 */
async function assertAccess(page, ctx, accountRef, label) {
  let pathname = '';
  try {
    pathname = new URL(page.url()).pathname;
  } catch {
    pathname = '';
  }
  if (/^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(pathname)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in while opening ${label} (landed on a Facebook login/checkpoint page); `
        + 'sign in once in the persistent profile and rerun',
    );
  }

  const state = await readPageState(page, ctx);
  if (state.checkpoint || state.captcha
    || (state.loginForm && !state.hasFeed)
    || (state.loginText && !state.hasFeed)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook requires login or human verification for account ${accountRef} while opening ${label}; `
        + 'complete it in the persistent profile. This skill never bypasses CAPTCHA.',
    );
  }

  const notice = matchRiskControl(selectNoticeText({
    alertText: state.alertText,
    bodyText: state.bodyText,
    hasFormFields: state.hasComposer || state.hasFeed,
  }));
  return { state, notice };
}

/* ------------------------------------------------------------------ */
/* 目标枚举                                                             */
/* ------------------------------------------------------------------ */

function extractPageCandidates() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const scope = document.querySelector('div[role="main"]') || document.body;
  const anchors = [];
  const seen = new Set();

  for (const anchor of scope.querySelectorAll('a[href]')) {
    if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"]')) continue;
    const href = anchor.getAttribute('href');
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const text = clean(anchor.innerText || anchor.textContent)
      || clean(anchor.getAttribute('aria-label'))
      || clean(anchor.querySelector('img')?.getAttribute('alt'));
    anchors.push({ href, text: text.slice(0, 120) });
    if (anchors.length >= 500) break;
  }

  const heading = document.querySelector('div[role="main"] h1, h1');
  return {
    anchors,
    name: clean(heading?.innerText || '').split('\n')[0] || null,
    bodyText: (document.body?.innerText || '').slice(0, 6000),
  };
}

async function resolvePersonal(page, ctx, deadline, accountRef) {
  try {
    await navigate(page, 'https://www.facebook.com/me', ctx, deadline);
    const { state, notice } = await assertAccess(page, ctx, accountRef, 'personal profile');
    if (notice) {
      throw new ctx.sdk.SkillError(
        'need_human',
        `Facebook 风控提示出现在个人主页（${notice}）；请人工处理后重试`,
      );
    }
    if (state.unavailable) {
      return { status: 'failed', errorCode: 'personal_enumeration_failed' };
    }

    let url = page.url();
    let pathname = '';
    try {
      pathname = new URL(url).pathname;
    } catch {
      pathname = '';
    }
    // /me 有时不会重定向；从导航里的「Your profile」兜底。
    if (pathname === '/me' || pathname === '/' || pathname === '') {
      const href = await ctx.sdk.abortable(
        page.evaluate(() => {
          for (const anchor of document.querySelectorAll('a[href]')) {
            const label = `${anchor.getAttribute('aria-label') || ''} ${anchor.innerText || ''}`.toLowerCase();
            if (/\byour profile\b|\byour timeline\b|个人主页|你的主页/.test(label)) {
              return anchor.getAttribute('href');
            }
          }
          return null;
        }),
        ctx.signal,
      );
      if (href) {
        let candidate = null;
        try {
          candidate = new URL(href, 'https://www.facebook.com/').href;
          // The fallback href comes from the page; never follow it off-site.
          assertFacebookNavUrl(candidate, ctx.sdk, 'personal profile');
        } catch (error) {
          if (isAbort(error, ctx.sdk)) throw error;
          candidate = null;
        }
        if (candidate) url = candidate;
      }
    }

    const info = await ctx.sdk.abortable(
      page.evaluate(() => {
        const heading = document.querySelector('div[role="main"] h1, h1');
        const name = (heading?.innerText || document.title || '').split('\n')[0].trim();
        return name || null;
      }),
      ctx.signal,
    );

    return {
      status: 'ok',
      url: isFacebookPostUrl(url) ? 'https://www.facebook.com/me' : url,
      name: info,
      errorCode: null,
    };
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error?.code === 'need_human') throw error;
    log(ctx, 'warn', `could not resolve personal profile: ${error?.message ?? error}`);
    return { status: 'failed', errorCode: 'personal_enumeration_failed' };
  }
}

/** Page-side predicate: a page-shaped anchor is rendered outside the nav chrome. */
function hasPageAnchorCandidates() {
  const scope = document.querySelector('div[role="main"]') || document.body;
  for (const anchor of scope.querySelectorAll('a[href]')) {
    if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"]')) continue;
    let url;
    try {
      url = new URL(anchor.getAttribute('href'), location.href);
    } catch {
      continue;
    }
    if (url.hostname !== location.hostname) continue;
    if (url.pathname === '/profile.php' && /^\d{3,}$/.test(url.searchParams.get('id') || '')) return true;
    if (/^\/\d{3,}\/?$/.test(url.pathname)) return true;
    if (url.pathname.startsWith('/pages/') && /\d{3,}/.test(url.pathname)) return true;
  }
  return false;
}

async function resolvePages(page, ctx, deadline, accountRef, excludePageIds = []) {
  let sawNoPages = false;
  let lastError = null;

  for (const [index, url] of PAGES_URLS.entries()) {
    try {
      await navigate(page, url, ctx, deadline);
      const { state, notice } = await assertAccess(page, ctx, accountRef, 'pages list');
      if (notice) {
        throw new ctx.sdk.SkillError(
          'need_human',
          `Facebook 风控提示出现在公共主页列表（${notice}）；请人工处理后重试`,
        );
      }
      if (state.unavailable) continue;

      // 主页列表是客户端渲染的（切到主页身份后更慢），domcontentloaded 时卡片
      // 往往还没出现。夜间锁屏 / 窗口被遮挡时 Chrome 还会节流渲染，实测同一
      // profile 冷启动后首页要 20 秒以上才画出列表，15 秒的太短会把主页目标
      // 全部漏掉（2026-12-09 t_01a25b8f 事故）。首个入口给 45 秒，中途没结果
      // 再刷新一次；备用入口保持 15 秒，避免把总超时耗光。
      const settleMs = index === 0 ? 45000 : 15000;
      const startedAt = Date.now();
      const settleEnd = Math.min(deadline, Date.now() + settleMs);
      let reloaded = false;

      while (Date.now() < settleEnd) {
        // The list is client-rendered: wait on the DOM predicate instead of
        // sleeping, then run the exact Node-side filter. A reload is only a
        // fallback for a stuck first paint.
        await waitInPage(page, ctx, hasPageAnchorCandidates, {
          timeout: Math.min(5000, settleEnd - Date.now()),
          polling: 500,
        });
        const extracted = await ctx.sdk.abortable(page.evaluate(extractPageCandidates), ctx.signal);
        const items = filterPageCandidates(extracted?.anchors ?? [], undefined, { excludePageIds });
        if (items.length > 0) return { status: 'ok', items, errorCode: null };
        const bodyText = extracted?.bodyText ?? '';
        if (saysNoPages(bodyText)) { sawNoPages = true; break; }
        // New 「Pages you manage」 empty state has no "no pages" copy; only
        // treat it as empty after enough time for the client-rendered list
        // (cold start can exceed 20s) and never while a loading hint shows.
        const emptyDetectAfterMs = index === 0 ? 25000 : 10000;
        if (Date.now() - startedAt >= emptyDetectAfterMs && looksLikeEmptyPagesPage(bodyText)) {
          log(ctx, 'info', `pages list ${url} shows no managed pages`);
          sawNoPages = true;
          break;
        }
        if (!reloaded && index === 0 && Date.now() - startedAt >= 15000) {
          reloaded = true;
          log(ctx, 'info', `no page links yet on ${url}; reloading once`);
          await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) })
            .catch(() => {});
        }
      }
      log(ctx, 'info', `no page links on ${url}; trying the next pages entry`);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (error?.code === 'need_human') throw error;
      lastError = error;
      log(ctx, 'warn', `pages list ${url} failed: ${error?.message ?? error}`);
    }
  }

  if (sawNoPages) return { status: 'empty', items: [], errorCode: null };
  if (lastError) log(ctx, 'warn', `pages enumeration failed: ${lastError?.message ?? lastError}`);
  return { status: 'failed', items: [], errorCode: 'pages_enumeration_failed' };
}

/** 个人主页 URL 里的数字 id（/profile.php?id=... 或 /<digits>）。 */
function numericProfileId(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return null;
  try {
    const url = new URL(rawUrl);
    if (url.pathname === '/profile.php') {
      const id = url.searchParams.get('id') ?? '';
      return /^\d{3,}$/.test(id) ? id : null;
    }
    const first = url.pathname.split('/').filter(Boolean)[0];
    return first && /^\d{3,}$/.test(first) ? first : null;
  } catch {
    return null;
  }
}

export async function enumerateTargets(page, ctx, {
  includePersonal,
  includePages,
  deadline,
  accountRef,
}) {
  const personal = includePersonal
    ? await resolvePersonal(page, ctx, deadline, accountRef)
    : { status: 'not_requested' };
  // The new pages list links pages as profile.php; keep the personal id out so
  // the user's own timeline can never be enumerated as a Page.
  const excludePageIds = [numericProfileId(personal?.url)].filter(Boolean);
  const pages = includePages
    ? await resolvePages(page, ctx, deadline, accountRef, excludePageIds)
    : { status: 'not_requested', items: [] };
  return { personal, pages };
}

/* ------------------------------------------------------------------ */
/* 发帖                                                                 */
/* ------------------------------------------------------------------ */

function editorLocator(page) {
  return page
    .locator(
      'div[role="dialog"] div[contenteditable="true"][role="textbox"], '
        + 'div[role="dialog"] div[contenteditable="true"], '
        + 'div[contenteditable="true"][role="textbox"]',
    )
    .first();
}

async function editorVisible(page) {
  const editor = editorLocator(page);
  if ((await editor.count()) === 0) return false;
  return editor.isVisible().catch(() => false);
}

async function waitForEditor(page, ctx, deadline, maxMs) {
  const timeout = Math.max(1000, Math.min(maxMs, deadline - Date.now()));
  const handle = await waitInPage(page, ctx, () => {
    const editor = document.querySelector(
      'div[role="dialog"] div[contenteditable="true"][role="textbox"], '
        + 'div[role="dialog"] div[contenteditable="true"], '
        + 'div[contenteditable="true"][role="textbox"]',
    );
    return Boolean(editor && editor.offsetParent !== null);
  }, { timeout, polling: 300 });
  return Boolean(handle);
}

async function firstVisible(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count()) > 0 && await locator.isVisible().catch(() => false)) {
      return locator;
    }
  }
  return null;
}

async function openCreateMenuComposer(page, ctx, deadline) {
  const menuButtons = [
    'div[role="button"][aria-label="创建"]',
    'div[role="button"][aria-label="Create"]',
    'div[role="button"][aria-label="创建帖子"]',
  ];
  for (const selector of menuButtons) {
    try {
      const button = page.locator(selector).first();
      if (!(await button.count()) || !(await button.isVisible())) continue;
      await ctx.sdk.abortable(button.click({ timeout: timeoutFor(deadline, 8000) }), ctx.signal);
      const item = await waitVisible(
        page,
        ctx,
        'div[role="dialog"] div[role="menuitem"]:has-text("帖子"), '
          + 'div[role="dialog"] div[role="button"]:has-text("帖子"), '
          + 'div[role="dialog"] div[role="menuitem"]:has-text("Post"), '
          + 'div[role="dialog"] div[role="button"]:has-text("Post")',
        8000,
      );
      if (!item) continue;
      await ctx.sdk.abortable(item.click({ timeout: timeoutFor(deadline, 8000) }), ctx.signal);
      if (await waitForEditor(page, ctx, deadline, COMPOSER_WAIT_MS)) return true;
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
    }
  }
  return false;
}

/** 等首页真正渲染出「发帖框/发帖入口」；切换身份后 FB 可能还是空白启动页。 */
async function waitForFeedReady(page, ctx, deadline) {
  const total = Math.max(1000, Math.min(FEED_READY_WAIT_MS, deadline - Date.now()));
  const first = await waitInPage(page, ctx, feedComposerReady, { timeout: total, polling: 500 });
  if (first) return true;
  log(ctx, 'warn', 'feed still blank; reloading once before opening the composer');
  await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline, 60000) })
    .catch(() => {});
  const rest = Math.max(1000, Math.min(20000, deadline - Date.now()));
  return Boolean(await waitInPage(page, ctx, feedComposerReady, { timeout: rest, polling: 500 }));
}

async function openComposer(page, ctx, deadline) {
  if (await editorVisible(page)) return;
  await waitForFeedReady(page, ctx, deadline);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (Date.now() >= deadline) {
      throw new ctx.sdk.SkillError('page_load_timeout', 'run timed out while opening composer');
    }
    const state = await readPageState(page, ctx);
    const notice = matchRiskControl(selectNoticeText({
      alertText: state.alertText,
      bodyText: state.bodyText,
      hasFormFields: state.hasComposer || state.hasFeed,
    }));
    if (notice) {
      throw new ctx.sdk.SkillError(
        'rate_limited',
        `Facebook 暂时限制该账号发帖（${notice}）；本次未提交`,
      );
    }

    const trigger = await firstVisible(page, COMPOSER_TRIGGERS);
    if (trigger) {
      try {
        await ctx.sdk.abortable(
          trigger.click({ timeout: timeoutFor(deadline, 15000) }),
          ctx.signal,
        );
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        log(ctx, 'warn', `composer trigger click failed: ${error?.message ?? error}`);
      }
      if (await waitForEditor(page, ctx, deadline, COMPOSER_WAIT_MS)) return;
    }
    await ctx.sdk.abortable(page.evaluate(() => window.scrollTo(0, 0)), ctx.signal);
    if (await waitForEditor(page, ctx, deadline, 5000)) return;
  }

  // 2026 layout fallback: the inline composer can be absent (e.g. while acting
  // as a page); the top-right Create menu always offers 「帖子」.
  if (await openCreateMenuComposer(page, ctx, deadline)) return;

  throw new ctx.sdk.SkillError(
    'post_failed',
    'post composer did not appear; the account may not be allowed to post here',
  );
}

async function fillBody(page, ctx, body, deadline) {
  const editor = editorLocator(page);
  try {
    await ctx.sdk.abortable(
      editor.click({ timeout: timeoutFor(deadline, 15000) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('post_failed', `cannot focus composer: ${error?.message ?? error}`);
  }

  let filled = false;
  try {
    await ctx.sdk.abortable(
      editor.fill(body, { timeout: timeoutFor(deadline, 30000) }),
      ctx.signal,
    );
    filled = true;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `editor.fill failed, falling back to insertText: ${error?.message ?? error}`);
  }
  if (!filled) {
    try {
      await ctx.sdk.abortable(page.keyboard.insertText(body), ctx.signal);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      throw new ctx.sdk.SkillError('post_failed', `failed to type body: ${error?.message ?? error}`);
    }
  }

  const current = await ctx.sdk.abortable(editor.innerText(), ctx.signal);
  const needle = body.replace(/\s+/g, ' ').trim().slice(0, 24);
  const haystack = String(current || '').replace(/\s+/g, ' ').trim();
  if (needle && !haystack.includes(needle)) {
    throw new ctx.sdk.SkillError('post_failed', 'body did not appear in the composer');
  }
}

async function findImageInput(page) {
  return page
    .locator(
      'div[role="dialog"] input[type="file"][accept*="image"], '
        + 'div[role="dialog"] input[type="file"], '
        + 'input[type="file"][accept*="image"]',
    )
    .first();
}

/** How many files the file input currently holds (FB clears it after upload). */
async function acceptedFileCount(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => [...document.querySelectorAll('input[type="file"]')]
      .reduce((max, input) => Math.max(max, input.files?.length || 0), 0)),
    ctx.signal,
  );
}

/** Number of images Facebook has accepted into the composer. */
async function attachedImageCount(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => {
      // Count across the document: the /post/create full-screen composer can
      // carry an unrelated role=dialog overlay that does not hold the media.
      const blobs = document.querySelectorAll('img[src^="blob:"]').length;
      if (blobs) return blobs;
      const remove = document.querySelectorAll(
        '[aria-label="移除照片"], [aria-label="移除视频"], '
          + '[aria-label*="Remove photo"], [aria-label*="Remove video"], '
          + '[aria-label*="移除图片"]',
      );
      if (remove.length) return remove.length;
      // 2026 full-screen page composer: uploaded media live in a
      // 「已上传的影音内容」 grid whose thumbnails are scontent URLs (no blob,
      // no“移除照片”label — each tile has 编辑/删除 instead). Search the whole
      // document: the first role=dialog can be an unrelated overlay.
      const label = [...document.querySelectorAll('div, span')].find((el) => {
        const text = (el.textContent || '').trim();
        return text === '已上传的影音内容' || text === 'Uploaded media'
          || text === '已上传的媒体内容' || text === 'Uploaded media content';
      });
      if (label) {
        let node = label.parentElement;
        for (let depth = 0; depth < 6 && node; depth += 1, node = node.parentElement) {
          const thumbs = new Set();
          for (const img of node.querySelectorAll('img[src*="scontent"]')) {
            if (img.src) thumbs.add(img.src);
          }
          if (thumbs.size > 0) return thumbs.size;
        }
      }
      // Last resort: each uploaded tile carries an exact 「删除」action (the
      // 2026 composer no longer labels them 移除照片). Count those instead of
      // failing a gallery that is visibly attached.
      const deleteTiles = [...document.querySelectorAll('div, span, [role="button"]')]
        .filter((el) => (el.innerText || '').trim() === '删除').length;
      if (deleteTiles > 0) return deleteTiles;
      return 0;
    }),
    ctx.signal,
  );
}

async function waitForAttachedCount(page, ctx, target, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  let count = 0;
  while (Date.now() < end) {
    count = await attachedImageCount(page, ctx);
    if (count >= target) return count;
    await sleepAbortable(ctx, 900);
  }
  return count;
}

/**
 * Open the composer's photo picker and attach exactly one file. Returns true
 * when a file chooser was handled (or a fresh input accepted the file).
 */
async function attachOneImage(page, ctx, filePath, deadline) {
  const photoButton = page
    .locator(
      'div[role="dialog"] [aria-label="照片/视频"], '
        + 'div[role="dialog"] [aria-label="Photo/video"], '
        + 'div[role="dialog"] [aria-label="Photo/Video"], '
        + 'div[role="dialog"] [role="button"]:has-text("照片/视频")',
    )
    .first();
  if ((await photoButton.count()) > 0) {
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
    try {
      await ctx.sdk.abortable(
        photoButton.click({ timeout: timeoutFor(deadline, 8000) }),
        ctx.signal,
      );
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      log(ctx, 'warn', `photo button click failed: ${error?.message ?? error}`);
    }
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles([filePath]);
      return true;
    }
  }
  const input = await findImageInput(page);
  if ((await input.count()) === 0) return false;
  await ctx.sdk.abortable(
    input.setInputFiles([filePath], { timeout: timeoutFor(deadline, 60000) }),
    ctx.signal,
  );
  return true;
}

async function uploadImages(page, ctx, imagePaths, deadline) {
  if (imagePaths.length === 0) return;

  // Prefer the real photo button + file chooser: it runs Facebook's own
  // attachment pipeline. Assigning the hidden input directly can leave the
  // files as client-only previews that are dropped at submit time.
  const photoButton = page
    .locator(
      'div[role="dialog"] [aria-label="照片/视频"], '
        + 'div[role="dialog"] [aria-label="Photo/video"], '
        + 'div[role="dialog"] [aria-label="Photo/Video"], '
        + 'div[role="button"]:has-text("添加照片或视频"), '
        + 'div[role="dialog"] div[role="button"]:has-text("照片/视频")',
    )
    .first();
  if ((await photoButton.count()) > 0) {
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
    try {
      await ctx.sdk.abortable(
        photoButton.click({ timeout: timeoutFor(deadline, 8000) }),
        ctx.signal,
      );
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      log(ctx, 'warn', `photo button click failed: ${error?.message ?? error}`);
    }
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(imagePaths);
      // FB clears input.files as soon as it takes the files, then renders the
      // thumbnails asynchronously (tens of seconds under load). Poll the
      // rendered attachments before deciding the upload was rejected.
      const attached = await waitForAttachedCount(page, ctx, imagePaths.length, 45000);
      if (attached >= imagePaths.length) {
        log(ctx, 'info', `attached ${attached} image(s) via file chooser`);
        await sleepAbortable(ctx, UPLOAD_MIN_SETTLE_MS);
        return;
      }
      const accepted = await acceptedFileCount(page, ctx);
      if (accepted >= imagePaths.length) {
        log(ctx, 'info', `attached ${accepted} image(s) via file chooser input`);
        await sleepAbortable(ctx, UPLOAD_MIN_SETTLE_MS);
        return;
      }
      log(ctx, 'warn', `file chooser accepted ${accepted}/${imagePaths.length}; falling back`);
    }
  }

  const input = await findImageInput(page);
  if ((await input.count()) > 0) {
    const multiple = await input.getAttribute('multiple').catch(() => null);
    if (multiple !== null || imagePaths.length === 1) {
      await ctx.sdk.abortable(
        input.setInputFiles(imagePaths, { timeout: timeoutFor(deadline, 60000) }),
        ctx.signal,
      );
      const rendered = await waitForAttachedCount(page, ctx, imagePaths.length, 45000);
      if (rendered >= imagePaths.length) {
        log(ctx, 'info', `attached ${rendered} image(s) in one request`);
        await sleepAbortable(ctx, UPLOAD_MIN_SETTLE_MS);
        return;
      }
      const accepted = await acceptedFileCount(page, ctx);
      if (accepted >= imagePaths.length) {
        log(ctx, 'info', `attached ${accepted} image(s) in one request`);
        await sleepAbortable(ctx, UPLOAD_MIN_SETTLE_MS);
        return;
      }
      log(ctx, 'warn', `input accepted ${accepted}/${imagePaths.length}; adding one by one`);
    }
  }

  // 2026 composer exposes a single-file input and keeps accepted photos in the
  // composer, so add them one at a time. Never submit a partial gallery.
  let attached = await attachedImageCount(page, ctx);
  for (let index = 0; index < imagePaths.length; index += 1) {
    if (attached >= imagePaths.length) break;
    const before = attached;
    let ok = false;
    for (let attempt = 1; attempt <= 2 && !ok; attempt += 1) {
      try {
        ok = await attachOneImage(page, ctx, imagePaths[index], deadline);
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        log(ctx, 'warn', `attach image ${index + 1} attempt ${attempt} failed: ${error?.message ?? error}`);
        await sleepAbortable(ctx, 1500);
      }
    }
    if (!ok) {
      throw new ctx.sdk.SkillError(
        'post_failed',
        `image ${index + 1}/${imagePaths.length} could not be attached; refusing a partial gallery`,
      );
    }
    await waitForUploadsSettled(page, ctx, deadline);
    attached = await waitForAttachedCount(page, ctx, before + 1);
    log(
      ctx,
      attached > before ? 'info' : 'warn',
      `attached ${attached}/${imagePaths.length} image(s)`,
    );
    if (attached <= before) {
      throw new ctx.sdk.SkillError(
        'post_failed',
        `image ${index + 1}/${imagePaths.length} did not appear in the composer `
          + `(still ${attached}); refusing a partial gallery`,
      );
    }
  }
  if (attached < imagePaths.length) {
    throw new ctx.sdk.SkillError(
      'post_failed',
      `only ${attached}/${imagePaths.length} image(s) attached; refusing a partial gallery`,
    );
  }
  await sleepAbortable(ctx, UPLOAD_MIN_SETTLE_MS);
}

async function waitForUploadsSettled(page, ctx, deadline) {
  const end = Math.min(deadline, Date.now() + UPLOAD_SETTLE_MS);
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    const busy = await ctx.sdk.abortable(
      page.evaluate(() => {
        const dialog = document.querySelector('div[role="dialog"]');
        if (!dialog) return false;
        if (dialog.querySelector('[role="progressbar"], progress')) return true;
        return /uploading|正在上传|上传中/i.test(dialog.innerText || '');
      }),
      ctx.signal,
    );
    if (!busy) return;
    await sleepAbortable(ctx, 1000);
  }
  throw new ctx.sdk.SkillError(
    'post_failed',
    'image upload did not finish before timeout; not submitting',
  );
}

async function publishButtonState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate((labels) => {
      // 主页的「创建帖子」是全屏页，发布按钮不在 dialog 里；先查弹窗再查整页。
      const dialog = document.querySelector('div[role="dialog"]');
      const scopes = dialog ? [dialog, document] : [document];
      for (const scope of scopes) {
        for (const element of scope.querySelectorAll('[role="button"], button')) {
          const text = (element.innerText || element.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
          const label = (element.getAttribute('aria-label') || '').trim();
          if (!labels.includes(text) && !labels.includes(label)) continue;
          const disabled = element.getAttribute('aria-disabled') === 'true'
            || element.disabled === true;
          return { found: true, enabled: !disabled };
        }
      }
      return { found: false, enabled: false };
    }, PUBLISH_LABELS),
    ctx.signal,
  );
}

async function waitPublishReady(page, ctx, deadline) {
  const end = Math.min(deadline, Date.now() + PUBLISH_READY_MS);
  let last = { found: false, enabled: false };
  while (Date.now() < end) {
    last = await publishButtonState(page, ctx);
    if (last.found && last.enabled) return;
    await sleepAbortable(ctx, 500);
  }
  if (!last.found) {
    const dump = await page.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll('[role="button"], button')) {
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        const label = (el.getAttribute('aria-label') || '').trim();
        if (!text && !label) continue;
        out.push(`${text.slice(0, 12)}|${label.slice(0, 12)}|${el.getAttribute('aria-disabled')}`);
        if (out.length >= 30) break;
      }
      return out;
    }).catch(() => []);
    log(ctx, 'warn', `publish button dump: ${JSON.stringify(dump)}`);
    throw new ctx.sdk.SkillError('post_failed', 'publish button not found in composer');
  }
  throw new ctx.sdk.SkillError('post_failed', 'publish button stayed disabled; not submitting');
}

/** 点击发布按钮；返回 false 表示按钮不存在/不可用（此时尚未提交）。 */
async function clickPublish(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate((labels) => {
        const dialog = document.querySelector('div[role="dialog"]');
        const scopes = dialog ? [dialog, document] : [document];
        for (const scope of scopes) {
          for (const element of scope.querySelectorAll('[role="button"], button')) {
            const text = (element.innerText || element.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
            const label = (element.getAttribute('aria-label') || '').trim();
            if (!labels.includes(text) && !labels.includes(label)) continue;
            const disabled = element.getAttribute('aria-disabled') === 'true'
              || element.disabled === true;
            if (disabled) return false;
            element.click();
            return true;
          }
        }
        return false;
      }, PUBLISH_LABELS),
      ctx.signal,
    );
  } catch (error) {
    // element.click() 是同步派发的：即使上下文随后被导航销毁，点击也可能已生效。
    // 无法区分「没点下去」和「点完被导航」，一律转人工，绝不报可重试失败。
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'need_human',
      `publish click failed but may already have been dispatched; verify manually: ${error?.message ?? error}`,
    );
  }
}

async function snapshotPostUrls(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => {
      const found = new Set();
      for (const anchor of document.querySelectorAll('a[href]')) {
        try {
          const url = new URL(anchor.href, window.location.href);
          if (!/(^|\.)facebook\.com$/i.test(url.hostname)) continue;
          const pathname = url.pathname.replace(/\/+$/, '');
          if (/^\/[^/]+\/posts\/[^/]+/.test(pathname)
            || /^\/posts\/[^/]+/.test(pathname)
            || /^\/permalink\/[^/]+/.test(pathname)
            || /^\/share\/p\/[^/]+/.test(pathname)) {
            found.add(`${url.origin}${pathname}`);
          }
        } catch {
          // 忽略非法链接。
        }
      }
      return [...found];
    }),
    ctx.signal,
  );
}

async function findFreshPost(page, ctx, beforeUrls, snippet) {
  return ctx.sdk.abortable(
    page.evaluate(({ before, needle }) => {
      const beforeSet = new Set(before);
      const permalinkOf = (article) => {
        for (const anchor of article.querySelectorAll('a[href]')) {
          try {
            const url = new URL(anchor.href, window.location.href);
            if (!/(^|\.)facebook\.com$/i.test(url.hostname)) continue;
            const pathname = url.pathname.replace(/\/+$/, '');
            if (/^\/[^/]+\/posts\/[^/]+/.test(pathname)
              || /^\/posts\/[^/]+/.test(pathname)
              || /^\/permalink\/[^/]+/.test(pathname)
              || /^\/share\/p\/[^/]+/.test(pathname)) {
              return `${url.origin}${pathname}`;
            }
            if (/^\/(?:permalink|story)\.php$/.test(pathname)) {
              return `${url.origin}${pathname}${url.search}`;
            }
          } catch {
            // 忽略非法链接。
          }
        }
        return null;
      };

      const articles = [];
      for (const article of document.querySelectorAll('div[role="article"]')) {
        const parent = article.parentElement;
        if (parent && parent.closest('div[role="article"]')) continue;
        articles.push(article);
      }
      if (needle) {
        for (const article of articles) {
          if (!(article.innerText || '').replace(/\s+/g, ' ').includes(needle)) continue;
          const url = permalinkOf(article);
          if (url) return url;
        }
        // Never fall back to an unrelated article when we know the body text:
        // that produced false "posted" confirmations with an older permalink.
        return null;
      }
      for (const article of articles) {
        const url = permalinkOf(article);
        if (url && !beforeSet.has(url)) return url;
      }
      return null;
    }, { before: beforeUrls, needle: snippet }),
    ctx.signal,
  );
}

async function confirmPosted(page, ctx, deadline, beforeUrls, beforePageUrl, text) {
  const end = Math.min(deadline, Date.now() + SUBMIT_CONFIRM_MS);
  const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 32);

  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    const current = page.url();
    if (current !== beforePageUrl && isFacebookPostUrl(current)) {
      return cleanPostUrl(current);
    }
    // The full-screen composer can leave its dialog in the DOM after submit,
    // so do not gate the article scan on the editor being gone.
    const fresh = await findFreshPost(page, ctx, beforeUrls, snippet);
    if (fresh) return cleanPostUrl(fresh);
    await sleepAbortable(ctx, 1000);
  }
  return null;
}


/* ------------------------------------------------------------------ */
/* 主页身份切换（FB 2026-11 新版：账户菜单 → 查看所有主页 → 选择主页）  */
/* ------------------------------------------------------------------ */

const ACCOUNT_MENU_SELECTORS = [
  '[aria-label="账户，你的主页"]',
  '[aria-label*="账户"]',
  '[aria-label*="Account"]',
];

const SWITCH_ENTRY_SELECTOR =
  'div[role="button"][aria-label^="切换到"], div[role="button"][aria-label^="Switch to"]';

/** 打开右上角账户菜单，等到「切换到 X」或「查看所有主页」出现。 */
async function openAccountMenu(page, ctx) {
  for (const selector of ACCOUNT_MENU_SELECTORS) {
    const trigger = await waitVisible(page, ctx, selector, 4000);
    if (!trigger) continue;
    await ctx.sdk.abortable(trigger.click({ timeout: 8000 }), ctx.signal).catch(() => {});
    const ready = await waitInPage(page, ctx, () => {
      if (document.querySelector(
        '[role="button"][aria-label^="切换到"], [role="button"][aria-label^="Switch to"]',
      )) return true;
      return [...document.querySelectorAll('div, span, [role="button"]')]
        .some((el) => ['查看所有主页', 'See all profiles'].includes((el.innerText || '').trim()));
    }, { timeout: 8000, polling: 250 });
    if (ready) return true;
  }
  return false;
}

/** 在已打开的账户菜单里找到目标主页的入口（含「查看所有主页」弹窗回退）。 */
async function findSwitchEntry(page, ctx, name) {
  const direct = await waitVisible(
    page,
    ctx,
    `div[role="button"][aria-label*="切换到${name}"], div[role="button"][aria-label*="Switch to ${name}"]`,
    5000,
  );
  if (direct) return direct;

  const all = await waitVisible(page, ctx, 'text=查看所有主页', 2500)
    || await waitVisible(page, ctx, 'text=See all profiles', 2500);
  if (!all) return null;
  await ctx.sdk.abortable(all.click({ timeout: 8000 }), ctx.signal).catch(() => {});
  await waitVisible(page, ctx, 'div[role="dialog"]', 8000);

  const byLabel = await waitVisible(
    page,
    ctx,
    `div[role="dialog"] div[role="button"][aria-label*="${name}"]`,
    8000,
  );
  if (byLabel) return byLabel;
  const byText = page.locator('div[role="dialog"] div[role="button"]').filter({ hasText: name }).first();
  return byText.waitFor({ state: 'visible', timeout: 8000 }).then(() => byText).catch(() => null);
}

/** 按名字切换身份；等发帖框真的显示该名字才算成功。 */
async function switchProfileByName(page, ctx, name) {
  if (await waitComposerIdentity(page, ctx, name, 1500)) return true;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await page.keyboard.press('Escape').catch(() => {});
    if (!(await openAccountMenu(page, ctx))) {
      log(ctx, 'warn', `account menu did not open while switching to "${name}"`);
      continue;
    }
    const entry = await findSwitchEntry(page, ctx, name);
    if (!entry) {
      await page.keyboard.press('Escape').catch(() => {});
      log(ctx, 'warn', `no switch entry for "${name}" in the account menu`);
      continue;
    }
    await ctx.sdk.abortable(entry.click({ timeout: 8000 }), ctx.signal).catch(() => {});
    // Optional confirmation dialog; it is only rendered briefly.
    const confirm = await waitVisible(
      page,
      ctx,
      'div[role="dialog"] div[role="button"]:has-text("切换"), div[role="dialog"] button:has-text("切换")',
      3000,
    );
    if (confirm) await ctx.sdk.abortable(confirm.click({ timeout: 8000 }), ctx.signal).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    if (await waitComposerIdentity(page, ctx, name, 45000)) return true;
    log(ctx, 'warn', `switch to "${name}" did not take effect within 45s; retrying`);
  }
  return false;
}

/** 从账户菜单的「切换到 X」项反推个人主页名；只认唯一解。 */
async function personalNameFromMenu(page, ctx, knownPages) {
  if (!(await openAccountMenu(page, ctx))) return null;
  try {
    const labels = await ctx.sdk.abortable(
      page.evaluate(() => [...document.querySelectorAll('[role="button"][aria-label^="切换到"]')]
        .map((el) => (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim())),
      ctx.signal,
    );
    const candidates = labels
      .map((label) => label.replace(/^切换到/, '').trim())
      .filter((name) => name !== '' && !knownPages.has(name));
    return candidates.length === 1 ? candidates[0] : null;
  } catch {
    return null;
  } finally {
    await page.keyboard.press('Escape').catch(() => {});
  }
}

/** 读当前发帖框显示的身份名；读不到返回 null。 */
async function currentPersonalName(page, ctx, pageNames = []) {
  const knownPages = new Set(pageNames.map((name) => String(name ?? '').trim()).filter(Boolean));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      const handle = await waitInPage(page, ctx, () => {
        // 发帖框占位文案是「<名字>，分享你的新鲜事吧！」，比 h1 可靠
        // （h1 常被消息面板的「聊天」抢走）。
        const labels = [...document.querySelectorAll('[contenteditable="true"], div[role="button"]')]
          .map((el) => (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim());
        for (const text of labels) {
          const match = /^(.{1,40}?)，分享/.exec(text);
          if (match) return match[1];
        }
        return null;
      }, { timeout: 20000, polling: 500 });
      const name = handle ? String(await handle.jsonValue().catch(() => '') ?? '') : '';
      if (name && !knownPages.has(name)) return name;
      if (name) {
        // 当前会话停在某个公共主页身份上：发帖框显示的是主页名，不能当个人名
        // 用来切回。账户菜单里只剩「切换到<个人名>」和别的主页，扣掉已知主页名
        // 后唯一剩下的就是个人名。
        const personal = await personalNameFromMenu(page, ctx, knownPages);
        if (personal) return personal;
      }
    } catch {
      // try again
    }
  }
  return null;
}

/** 主页身份的发帖向导会先出「下一页」，没有就直接找发布按钮。 */
async function advancePageComposer(page, ctx, deadline) {
  // 刚输入完文字时「下一页」可能还是禁用；等它变成可点击再点，避免直接落到
  // waitPublishReady 里找不到发布按钮。
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const next = await firstVisible(page, [
      'div[role="dialog"] div[role="button"]:has-text("下一页")',
      'div[role="dialog"] button:has-text("下一页")',
      'div[role="dialog"] div[role="button"]:has-text("Next")',
    ]);
    if (!next) break;
    const disabled = await next.isDisabled().catch(() => false);
    const ariaDisabled = await next.getAttribute('aria-disabled').catch(() => null);
    if (!disabled && ariaDisabled !== 'true') {
      await ctx.sdk.abortable(next.click({ timeout: 8000 }), ctx.signal).catch(() => {});
      // The page wizard swaps to its final step; wait for the publish button
      // to become enabled rather than assuming a fixed transition time.
      await waitInPage(page, ctx, (labels) => {
        const buttons = [...document.querySelectorAll(
          'div[role="dialog"] div[role="button"], div[role="dialog"] button',
        )];
        return buttons.some((button) => {
          const text = (button.innerText || button.getAttribute('aria-label') || '').trim();
          return labels.includes(text) && button.getAttribute('aria-disabled') !== 'true';
        });
      }, { timeout: 20000, polling: 400, arg: PUBLISH_LABELS });
      return;
    }
    await waitInPage(page, ctx, () => {
      const nextButton = [...document.querySelectorAll('div[role="dialog"] div[role="button"], div[role="dialog"] button')]
        .find((button) => /下一页|Next/.test(button.innerText || ''));
      return Boolean(nextButton && nextButton.getAttribute('aria-disabled') !== 'true');
    }, { timeout: 3000, polling: 300 });
  }
}

/**
 * 主页目标必须先切到主页身份再发帖。FB 2026 的主页列表只给
 * `/profile.php?id=<pageId>`，在个人身份下打开该页看到的是「切换到公共主页」
 * 提示和评论框——直接用它发帖会把评论发到主页帖子下面，所以这里先解析主页名，
 * 走已验证的「按名字切换身份」路径。
 */
async function resolvePageSwitchName(page, ctx, target, deadline) {
  if (target?.kind !== 'page') return null;
  const name = typeof target.name === 'string' ? target.name.trim() : '';
  if (name) return name;
  const rawId = target.pageId ?? String(target.target ?? '').replace(/^page:/, '');
  if (rawId && !/^\d{3,}$/.test(rawId)) return rawId;
  // 只有数字 id 时，从主页资料页的「切换到 X 的公共主页」提示里读名字。
  const url = target.url || pageUrlForId(rawId);
  try {
    await navigate(page, url, ctx, deadline);
    // The "切换到 X 的公共主页" hint is client-rendered; wait for it instead
    // of guessing a fixed settle time.
    await waitInPage(page, ctx, () => {
      if (/切换到\s*.+?\s*的公共主页/.test(document.body?.innerText || '')) return true;
      return [...document.querySelectorAll('[role="button"],[role="link"]')].some((el) => {
        const text = `${el.getAttribute('aria-label') || ''} ${el.innerText || ''}`;
        return /切换到.+的公共主页/.test(text);
      });
    }, { timeout: 10000, polling: 400 });
    const resolved = await ctx.sdk.abortable(
      page.evaluate(() => {
        const body = document.body?.innerText || '';
        const matched = body.match(/切换到\s*(.+?)\s*的公共主页/);
        if (matched) return matched[1].trim();
        const label = [...document.querySelectorAll('[role="button"],[role="link"]')]
          .map((el) => (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim())
          .find((text) => /切换到.+的公共主页/.test(text));
        const fromLabel = label?.match(/切换到\s*(.+?)\s*的公共主页/);
        return fromLabel ? fromLabel[1].trim() : null;
      }),
      ctx.signal,
    );
    return resolved || null;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return null;
  }
}

export async function publishTarget(page, ctx, {
  target,
  text,
  imagePaths,
  dryRun,
  deadline,
  accountRef,
  artifactDir,
  pageNames = [],
}) {
  const switchName = await resolvePageSwitchName(page, ctx, target, deadline);
  const switchPage = Boolean(switchName);
  if (target.kind === 'page' && !switchPage) {
    // 拿不到主页名就拒绝发布：此时留在个人身份，页面上的 contenteditable
    // 是评论框，继续发只会把文案当评论发出去。
    return {
      status: 'failed',
      errorCode: 'page_switch_failed',
      message: `could not resolve page name for ${target.target}; nothing submitted`,
    };
  }
  let personalName = null;
  let switched = false;
  if (switchPage) {
    personalName = await currentPersonalName(page, ctx, pageNames);
    switched = await switchProfileByName(page, ctx, switchName);
    if (!switched) {
      // 切换是异步的，判定失败可能只是还没渲染完；下面打开首页后再核对一次
      // 身份，真的没切过去才放弃，避免误报 page_switch_failed。
      log(ctx, 'warn', `could not verify switch into page ${switchName}; checking identity before composing`);
    } else {
      log(ctx, 'info', `switched identity to page ${switchName}`);
    }
  }
  const restoreIdentity = async () => {
    // 即使切换的“成功”判定失败，也可能已经切到主页身份；只要目标会话可能
    // 不在个人身份上，就尝试切回。切换到当前身份本身是无害的。
    if (!switchPage || !personalName) {
      if (switchPage) log(ctx, 'warn', 'personal profile name unknown; cannot restore identity safely');
      return;
    }
    // 失败时全屏发帖向导可能还开着，先关掉再点账户菜单。
    await page.keyboard.press('Escape').catch(() => {});
    const now = await composerIdentity(page, ctx);
    if (now && now.includes(personalName)) return;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const ok = await switchProfileByName(page, ctx, personalName).catch(() => false);
      await navigate(page, 'https://www.facebook.com/', ctx, deadline).catch(() => {});
      if (await waitComposerIdentity(page, ctx, personalName, 20000)) return;
      if (!ok) break;
      log(ctx, 'warn', 'identity is still not personal after switch back; retrying');
    }
    log(ctx, 'warn', `could not switch back to ${personalName}; session may stay as page`);
  };

  if (switchPage) {
    // 切换身份后 FB 自己会跳回首页（通常是 /?_ps=1）；等发帖框渲染出来，
    // 不要并发 goto，否则会报 "interrupted by another navigation"。
    if (!await waitForFeedReady(page, ctx, deadline)) {
      await restoreIdentity();
      return {
        status: 'failed',
        errorCode: 'post_failed',
        message: 'home feed did not render after switching identity; nothing submitted',
      };
    }
    const identity = await composerIdentity(page, ctx);
    if (identity && !identity.includes(switchName)) {
      log(ctx, 'warn', `identity check failed for ${switchName}: "${identity}"; switching back`);
      if (personalName) await switchProfileByName(page, ctx, personalName).catch(() => {});
      return {
        status: 'failed',
        errorCode: 'page_switch_failed',
        message: `active identity is "${identity}", not ${switchName}; nothing submitted`,
      };
    }
  }

  const url = target.kind === 'personal' || switchPage
    // Personal timeline has no inline composer in the 2026 layout, and a page
    // identity also composes from the home feed; both use the home page.
    ? 'https://www.facebook.com/'
    : (target.url
      || pageUrlForId(target.pageId ?? String(target.target).replace(/^page:/, '')));

  // Personal-profile fallback URLs can come from page data; validate before goto.
  assertFacebookNavUrl(url, ctx.sdk, target.target);
  await navigate(page, url, ctx, deadline);
  assertFacebookNavUrl(page.url(), ctx.sdk, target.target);
  const { state, notice } = await assertAccess(page, ctx, accountRef, target.target);
  if (notice) {
    await restoreIdentity();
    return { status: 'rate_limited', errorCode: 'rate_limited', message: notice };
  }
  if (state.unavailable) {
    await restoreIdentity();
    return {
      status: 'failed',
      errorCode: 'target_unavailable',
      message: 'target page is unavailable to this account',
    };
  }

  try {
    await openComposer(page, ctx, deadline);
    await fillBody(page, ctx, text, deadline);
    // dryRun must not send image bytes to Facebook. Downloading to artifactDir
    // is local only; setInputFiles is the network-bound upload step.
    // Attach before advancing a page wizard: its later steps no longer expose
    // the composer's media picker.
    if (imagePaths.length > 0 && !dryRun) {
      await uploadImages(page, ctx, imagePaths, deadline);
      await waitForUploadsSettled(page, ctx, deadline);
    }
    if (switchPage) await advancePageComposer(page, ctx, deadline);
    await waitPublishReady(page, ctx, deadline);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error?.code === 'need_human') throw error;
    if (error?.code === 'rate_limited') {
      await restoreIdentity();
      return { status: 'rate_limited', errorCode: 'rate_limited', message: error.message };
    }
    // 失败现场留一张图，方便判断是身份、编辑器还是发布按钮的问题。
    if (artifactDir) {
      try {
        fs.mkdirSync(artifactDir, { recursive: true });
        await page.screenshot({
          path: path.join(artifactDir, `failed-${Date.now()}.png`),
          fullPage: false,
        });
      } catch {
        // 截图失败不影响错误返回。
      }
      try {
        // Composer DOM snapshot: upload counters regress when FB changes the
        // media grid; the JSON is what makes the next fix deterministic.
        const debug = await page.evaluate(() => {
          const body = document.body.innerText || '';
          const at = body.indexOf('已上传');
          const edits = [...document.querySelectorAll('div, span, [role="button"]')]
            .map((el) => (el.innerText || '').trim())
            .filter((text) => text === '编辑' || text === '删除').length;
          return {
            url: location.href,
            nearby: at >= 0 ? body.slice(Math.max(0, at - 80), at + 400) : null,
            editDeleteLabels: edits,
            mediaImgs: [...document.querySelectorAll('img')]
              .map((img) => img.src || '')
              .filter((src) => /scontent|blob:/.test(src)).slice(0, 40),
            aria: [...document.querySelectorAll('[aria-label]')]
              .map((el) => el.getAttribute('aria-label'))
              .filter((label) => /编辑|删除|移除|Edit|Delete|Remove/.test(label || '')).slice(0, 40),
          };
        });
        fs.writeFileSync(
          path.join(artifactDir, `composer-${Date.now()}.json`),
          JSON.stringify(debug, null, 2),
        );
      } catch {
        // 调试信息失败不影响错误返回。
      }
    }
    await restoreIdentity();
    return {
      status: 'failed',
      errorCode: error?.code ?? 'post_failed',
      message: error?.message ?? String(error),
    };
  }

  if (dryRun) {
    await restoreIdentity();
    log(ctx, 'info', `${target.target}: dry run complete, publishable, nothing submitted`);
    return { status: 'dry_run' };
  }

  const beforeUrls = await snapshotPostUrls(page, ctx);
  const beforePageUrl = page.url();

  let clicked;
  try {
    clicked = await clickPublish(page, ctx);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return {
      status: 'post_unknown',
      errorCode: 'post_unknown',
      message: error?.message ?? String(error),
    };
  }
  if (!clicked) {
    await restoreIdentity();
    return {
      status: 'failed',
      errorCode: 'post_failed',
      message: 'publish button was not clickable; nothing submitted',
    };
  }

  // 从这里开始只允许 posted 或 post_unknown，绝不返回可重试失败。
  let postUrl = null;
  try {
    postUrl = await confirmPosted(page, ctx, deadline, beforeUrls, beforePageUrl, text);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    postUrl = null;
  }
  if (!postUrl) {
    // Last resort: the post may be live on the target timeline even though the
    // composer page never exposed a permalink. Re-open the target and match the
    // first 32 characters of the body. A page identity composes from the home
    // feed, whose feed does not show the page's own posts reliably; confirm on
    // the page profile instead so a live page post is not reported unknown.
    try {
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 32);
      const confirmUrl = target.kind === 'page'
        ? (target.url
          || pageUrlForId(target.pageId ?? String(target.target).replace(/^page:/, '')))
        : url;
      await navigate(page, confirmUrl, ctx, deadline);
      // The page profile renders the new post asynchronously (it can trail the
      // confirm window by 10s+); poll and refresh once instead of one 4s look.
      let refreshed = false;
      const settleEnd = Math.min(deadline, Date.now() + 20000);
      while (Date.now() < settleEnd) {
        await sleepAbortable(ctx, 2000);
        postUrl = await findFreshPost(page, ctx, [], snippet);
        if (postUrl) break;
        if (!refreshed && Date.now() > settleEnd - 10000) {
          refreshed = true;
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        }
      }
      if (postUrl) postUrl = cleanPostUrl(postUrl) ?? postUrl;
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
    }
  }
  if (!postUrl) {
    const risk = await readPageState(page, ctx).catch(() => null);
    const noticeText = risk
      ? matchRiskControl(selectNoticeText({
        alertText: risk.alertText,
        bodyText: risk.bodyText,
        hasFormFields: risk.hasComposer || risk.hasFeed,
      }))
      : null;
    await restoreIdentity();
    return {
      status: 'post_unknown',
      errorCode: 'post_unknown',
      message: noticeText ?? 'clicked publish but no post URL appeared',
    };
  }

  await restoreIdentity();
  log(ctx, 'info', `${target.target}: posted (url withheld from logs)`);
  return { status: 'posted', url: postUrl };
}
