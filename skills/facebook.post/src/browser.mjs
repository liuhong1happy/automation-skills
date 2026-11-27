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
  matchRiskControl,
  pageUrlForId,
  saysNoPages,
  selectNoticeText,
} from './params.mjs';

const NAV_TIMEOUT_MAX = 45000;
const COMPOSER_WAIT_MS = 15000;
const UPLOAD_SETTLE_MS = 45000;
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

async function resolvePages(page, ctx, deadline, accountRef) {
  let sawNoPages = false;
  let lastError = null;

  for (const url of PAGES_URLS) {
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

      const extracted = await ctx.sdk.abortable(page.evaluate(extractPageCandidates), ctx.signal);
      const items = filterPageCandidates(extracted?.anchors ?? []);
      if (items.length > 0) {
        return { status: 'ok', items, errorCode: null };
      }
      if (saysNoPages(extracted?.bodyText ?? '')) sawNoPages = true;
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

export async function enumerateTargets(page, ctx, {
  includePersonal,
  includePages,
  deadline,
  accountRef,
}) {
  const personal = includePersonal
    ? await resolvePersonal(page, ctx, deadline, accountRef)
    : { status: 'not_requested' };
  const pages = includePages
    ? await resolvePages(page, ctx, deadline, accountRef)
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
  const end = Math.min(deadline, Date.now() + maxMs);
  while (Date.now() < end) {
    if (await editorVisible(page)) return true;
    await sleepAbortable(ctx, 500);
  }
  return false;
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

async function openComposer(page, ctx, deadline) {
  if (await editorVisible(page)) return;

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
    await sleepAbortable(ctx, 1500);
    if (await editorVisible(page)) return;
  }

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

async function uploadImages(page, ctx, imagePaths, deadline) {
  if (imagePaths.length === 0) return;

  const findInput = () => page
    .locator(
      'div[role="dialog"] input[type="file"][accept*="image"], '
        + 'div[role="dialog"] input[type="file"], '
        + 'input[type="file"][accept*="image"]',
    )
    .first();

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const input = findInput();
      if ((await input.count()) === 0) throw new Error('file input not found');
      const multiple = await input.getAttribute('multiple').catch(() => null);
      const files = imagePaths.length > 1 && multiple === null ? [imagePaths[0]] : imagePaths;
      await ctx.sdk.abortable(
        input.setInputFiles(files, { timeout: timeoutFor(deadline, 60000) }),
        ctx.signal,
      );
      if (files.length < imagePaths.length) {
        log(ctx, 'warn', `file input is single-file; attached only the first of ${imagePaths.length} image(s)`);
      } else {
        log(ctx, 'info', `attached ${files.length} image(s)`);
      }
      return;
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (attempt === 2) {
        throw new ctx.sdk.SkillError(
          'post_failed',
          `image upload failed after 2 attempts: ${error?.message ?? error}`,
        );
      }
      await sleepAbortable(ctx, 2000);
    }
  }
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
      const dialog = document.querySelector('div[role="dialog"]');
      const scope = dialog || document;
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
        const scope = dialog || document;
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
    const editorStillOpen = await ctx.sdk.abortable(
      page.evaluate(() => Boolean(document.querySelector('div[role="dialog"] div[contenteditable="true"]'))),
      ctx.signal,
    );
    if (!editorStillOpen) {
      const fresh = await findFreshPost(page, ctx, beforeUrls, snippet);
      if (fresh) return cleanPostUrl(fresh);
    }
    await sleepAbortable(ctx, 1000);
  }
  return null;
}

export async function publishTarget(page, ctx, {
  target,
  text,
  imagePaths,
  dryRun,
  deadline,
  accountRef,
}) {
  const url = target.url
    || (target.kind === 'personal'
      ? 'https://www.facebook.com/me'
      : pageUrlForId(target.pageId ?? String(target.target).replace(/^page:/, '')));

  // Personal-profile fallback URLs can come from page data; validate before goto.
  assertFacebookNavUrl(url, ctx.sdk, target.target);
  await navigate(page, url, ctx, deadline);
  assertFacebookNavUrl(page.url(), ctx.sdk, target.target);
  const { state, notice } = await assertAccess(page, ctx, accountRef, target.target);
  if (notice) {
    return { status: 'rate_limited', errorCode: 'rate_limited', message: notice };
  }
  if (state.unavailable) {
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
    if (imagePaths.length > 0 && !dryRun) {
      await uploadImages(page, ctx, imagePaths, deadline);
      await waitForUploadsSettled(page, ctx, deadline);
    }
    await waitPublishReady(page, ctx, deadline);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error?.code === 'need_human') throw error;
    if (error?.code === 'rate_limited') {
      return { status: 'rate_limited', errorCode: 'rate_limited', message: error.message };
    }
    return {
      status: 'failed',
      errorCode: error?.code ?? 'post_failed',
      message: error?.message ?? String(error),
    };
  }

  if (dryRun) {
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
    const risk = await readPageState(page, ctx).catch(() => null);
    const noticeText = risk
      ? matchRiskControl(selectNoticeText({
        alertText: risk.alertText,
        bodyText: risk.bodyText,
        hasFormFields: risk.hasComposer || risk.hasFeed,
      }))
      : null;
    return {
      status: 'post_unknown',
      errorCode: 'post_unknown',
      message: noticeText ?? 'clicked publish but no post URL appeared',
    };
  }

  log(ctx, 'info', `${target.target}: posted (url withheld from logs)`);
  return { status: 'posted', url: postUrl };
}
