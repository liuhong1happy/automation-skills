// skill: facebook.group_post@0.1.0
//
// 用 runner 注入的持久 Chrome profile，在 Facebook 群组里发一条带图帖子。
//
// 关键约束：
//   - dryRun 默认 true：只打开编辑器、填正文、传图并校验发布按钮可用，绝不点提交。
//   - 提交后必须回查：URL 变化或 feeds 里出现新帖；30s 内拿不到确认就 need_human。
//     绝不能报 failed —— 服务端会把 failed 当可重试，造成重复发布。
//   - 图片上传最多重试 1 次；上传未结束前不提交。
//   - 不自动登录、不绕过检查点、不做批量操作。
//
// 选择器只依赖稳定结构（role="dialog"、contenteditable、role="button" 与精确按钮文案），
// Facebook 改版后如果抽不到，会在提交前以 post_failed 失败（可安全重试）；
// 如果发帖框因限流/临时限制/维护不出现，报 rate_limited（确定未提交，稍后重试）；
// 已经点过提交的路径只走 need_human。

import path from 'node:path';

import {
  InputError,
  buildPostResult,
  matchRateLimitNotice,
  normalizeParams,
  selectNoticeText,
} from './params.mjs';

export const id = 'facebook.group_post';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const UPLOAD_MAX_TOTAL_BYTES = 80 * 1024 * 1024;
const COMPOSER_WAIT_MS = 15000;
const UPLOAD_SETTLE_MS = 45000;
const PUBLISH_READY_MS = 15000;
const SUBMIT_CONFIRM_MS = 30000;

const COMPOSER_TRIGGERS = [
  'div[role="button"][aria-label*="Write something"]',
  'div[role="button"][aria-label*="Create post"]',
  'div[role="button"][aria-label*="Create a post"]',
  'div[role="button"][aria-label*="Post something"]',
  'div[role="button"][aria-label*="发帖"]',
  'div[role="button"][aria-label*="写点什么"]',
  'div[role="button"]:has-text("Write something")',
  'div[role="button"]:has-text("Create post")',
  'div[role="button"]:has-text("写点什么")',
  'div[role="button"]:has-text("发帖")',
];

// 精确匹配整段按钮文案，避免误点 "Post anonymously" 之类的开关。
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

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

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

function progress(ctx, percent, note) {
  try {
    ctx.progress(percent, note);
  } catch {
    // 进度上报失败不影响主流程。
  }
}

function checkDeadline(deadline, sdk) {
  if (Date.now() >= deadline) {
    throw new sdk.SkillError('page_load_timeout', 'run timed out');
  }
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

/** 只读错误/提示容器；有 feed/编辑器时不用整页文本，避免把群友帖子当限流。 */
async function readPageNotice(page, ctx) {
  try {
    const state = await ctx.sdk.abortable(
      page.evaluate(() => {
        const alertText = [...document.querySelectorAll(
          '[role="alert"], [role="alertdialog"], .blockMessage--error, [data-testid*="error" i]',
        )]
          .map((element) => element.innerText || '')
          .join('\n')
          .trim()
          .slice(0, 4000);
        return {
          alertText,
          bodyText: (document.body?.innerText || '').slice(0, 4000),
          hasFormFields: Boolean(document.querySelector(
            'div[role="feed"], div[role="dialog"] [contenteditable="true"], '
              + 'div[role="button"][aria-label*="Write something" i], '
              + 'div[role="button"][aria-label*="Create post" i]',
          )),
        };
      }),
      ctx.signal,
    );
    return matchRateLimitNotice(selectNoticeText(state));
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return null;
  }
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

/** 登录墙/检查点一律 need_human；skill 不自动登录。 */
async function assertGroupAccess(page, ctx, accountRef) {
  let urlPath = '';
  try {
    urlPath = new URL(page.url()).pathname;
  } catch {
    urlPath = '';
  }
  if (/^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(urlPath)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in (landed on ${page.url()}); `
        + 'sign in once in the persistent profile',
    );
  }

  const state = await ctx.sdk.abortable(
    page.evaluate(() => {
      const rawBody = document.body?.innerText || '';
      const body = rawBody.toLowerCase();
      const hasFeed = Boolean(document.querySelector('div[role="feed"], div[role="main"]'));
      const hasComposer = Boolean(document.querySelector(
        'div[role="feed"], div[role="dialog"] [contenteditable="true"], '
          + 'div[role="button"][aria-label*="Write something" i], '
          + 'div[role="button"][aria-label*="Create post" i]',
      ));
      const checkpoint = Boolean(
        document.querySelector(
          'form[action*="checkpoint"], input[name="approvals_code"], #checkpoint, [data-testid="checkpoint"]',
        ),
      );
      const loginForm = Boolean(
        document.querySelector('input[name="email"][type="text"], input[name="pass"]'),
      );
      const loginText = /log in to facebook|you must log in|登录 facebook|登录以继续|iniciar sesión|войти в facebook|connectez-vous à facebook/.test(body);
      const unavailable = /this content isn't available|content not available|该内容暂时无法显示|内容暂时无法显示/.test(body);
      const alertText = [...document.querySelectorAll(
        '[role="alert"], [role="alertdialog"], .blockMessage--error, [data-testid*="error" i]',
      )]
        .map((element) => element.innerText || '')
        .join('\n')
        .trim()
        .slice(0, 4000);
      return {
        hasFeed,
        hasComposer,
        checkpoint,
        loginForm,
        loginText,
        unavailable,
        alertText,
        bodyText: rawBody.slice(0, 4000),
      };
    }),
    ctx.signal,
  );

  if (state.checkpoint || (state.loginForm && !state.hasFeed) || (state.loginText && !state.hasFeed)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook requires login or human verification for account ${accountRef}; `
        + 'complete it in the persistent profile',
    );
  }
  // 不可用/检查点必须先于 rate_limited，否则 need_human 会被限流码掩盖。
  if (state.unavailable) {
    throw new ctx.sdk.SkillError(
      'need_human',
      'group content is unavailable to this account; it may need joining or a checkpoint check',
    );
  }
  // 只有错误/提示容器（或整页没有 feed 时）才算限流；群友帖子里的普通文字不算。
  const notice = matchRateLimitNotice(selectNoticeText({
    alertText: state.alertText,
    bodyText: state.bodyText,
    hasFormFields: state.hasComposer,
  }));
  if (notice) {
    throw new ctx.sdk.SkillError(
      'rate_limited',
      `Facebook 暂时限制该账号在群组发帖（${notice}）；本次未提交，可稍后重试`,
    );
  }
}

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

/** 打开群组发帖编辑器。找不到编辑器时还没有提交，失败可安全重试。 */
async function openComposer(page, ctx, deadline) {
  if (await editorVisible(page)) return;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    checkDeadline(deadline, ctx.sdk);

    const notice = await readPageNotice(page, ctx);
    if (notice) {
      throw new ctx.sdk.SkillError(
        'rate_limited',
        `Facebook 暂时限制该账号在群组发帖（${notice}）；本次未提交，可稍后重试`,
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

    // 编辑器可能懒加载，回到顶部再等一轮。
    await ctx.sdk.abortable(
      page.evaluate(() => window.scrollTo(0, 0)),
      ctx.signal,
    );
    await sleepAbortable(ctx, 1500);
    if (await editorVisible(page)) return;
  }

  // 最后再看一眼限流/维护提示：命中时确定没提交，按可稍后重试处理。
  const notice = await readPageNotice(page, ctx);
  if (notice) {
    throw new ctx.sdk.SkillError(
      'rate_limited',
      `Facebook 暂时限制该账号在群组发帖（${notice}）；本次未提交，可稍后重试`,
    );
  }
  throw new ctx.sdk.SkillError(
    'selector_timeout',
    'post composer did not appear and no rate-limit notice was detected; '
      + 'the group may restrict posting for this account (check group rules / join status)',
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

/** 上传最多重试 1 次（共计 2 次尝试）。 */
async function uploadImages(page, ctx, imagePaths, deadline) {
  if (imagePaths.length === 0) return;

  const input = page
    .locator(
      'div[role="dialog"] input[type="file"][accept*="image"], '
        + 'div[role="dialog"] input[type="file"], '
        + 'input[type="file"][accept*="image"]',
    )
    .first();

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      if ((await input.count()) === 0) throw new Error('file input not found');
      await ctx.sdk.abortable(
        input.setInputFiles(imagePaths, { timeout: timeoutFor(deadline, 60000) }),
        ctx.signal,
      );
      log(ctx, 'info', `attached ${imagePaths.length} image(s)`);
      return;
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (attempt === 2) {
        throw new ctx.sdk.SkillError(
          'post_failed',
          `image upload failed after 2 attempts: ${error?.message ?? error}`,
        );
      }
      log(ctx, 'warn', `image upload attempt 1 failed, retrying once: ${error?.message ?? error}`);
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
        // 进度条比整段文案可靠；剩下的关键词只在明确表达上传中时才算忙。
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

/** 校验发布按钮存在且可点；dryRun 用它判断“可发布”。 */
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

/** 点击发布按钮。返回 false 表示按钮不存在或不可用（此时尚未提交）。 */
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
    // evaluate 里的 element.click() 是同步派发的：取消或导航销毁上下文时，点击可能已生效。
    // 无法区分「没点下去」和「点完被导航」，一律转人工，绝不报可重试的失败。
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'need_human',
      `publish click failed but may already have been dispatched; verify manually: ${error?.message ?? error}`,
    );
  }
}

function isPostUrl(raw) {
  try {
    const url = new URL(raw);
    return /(^|\.)facebook\.com$/i.test(url.hostname)
      && (/^\/groups\/[^/]+\/(?:posts|permalink)\/[^/]+/.test(url.pathname)
        || /^\/share\/p\/[^/]+/.test(url.pathname)
        || /^\/(?:permalink|story)\.php$/.test(url.pathname));
  } catch {
    return false;
  }
}

function cleanPostUrl(raw) {
  try {
    const url = new URL(raw);
    const pathname = url.pathname.replace(/\/+$/, '');
    if (/^\/(?:permalink|story)\.php$/.test(pathname)) {
      return `${url.origin}${pathname}${url.search}`;
    }
    return `${url.origin}${pathname}`;
  } catch {
    return raw;
  }
}

async function snapshotPostUrls(page, ctx) {
  const urls = await ctx.sdk.abortable(
    page.evaluate(() => {
      const found = new Set();
      for (const anchor of document.querySelectorAll('a[href]')) {
        try {
          const url = new URL(anchor.href, window.location.href);
          if (!/(^|\.)facebook\.com$/i.test(url.hostname)) continue;
          const pathname = url.pathname.replace(/\/+$/, '');
          if (/^\/groups\/[^/]+\/(?:posts|permalink)\/[^/]+/.test(pathname)) {
            found.add(`${url.origin}${pathname}`);
          } else if (/^\/share\/p\/[^/]+/.test(pathname)) {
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
  return urls;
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
            if (/^\/groups\/[^/]+\/(?:posts|permalink)\/[^/]+/.test(pathname)) {
              return `${url.origin}${pathname}`;
            }
            if (/^\/share\/p\/[^/]+/.test(pathname)) return `${url.origin}${pathname}`;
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
          const text = (article.innerText || '').replace(/\s+/g, ' ');
          if (!text.includes(needle)) continue;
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

/**
 * 提交后的确认：URL 变成帖子页，或 feed 里出现新帖。
 * 拿不到就返回 null，由调用方抛 need_human（绝不能报 failed）。
 */
async function confirmPosted(page, ctx, deadline, beforeUrls, beforePageUrl, body) {
  const end = Math.min(deadline, Date.now() + SUBMIT_CONFIRM_MS);
  const snippet = body.replace(/\s+/g, ' ').trim().slice(0, 32);

  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();

    const current = page.url();
    if (current !== beforePageUrl && isPostUrl(current)) {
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

async function downloadPostImages(imageUrls, artifactDir, ctx) {
  if (imageUrls.length === 0) return [];
  if (!artifactDir) {
    throw new ctx.sdk.SkillError(
      'invalid_params',
      'artifactDir is required when imageUrls are provided',
    );
  }

  // SSRF 防护：逐条校验成公网地址后才交给下载器。
  for (const url of imageUrls) {
    try {
      await ctx.sdk.assertPublicHttpUrl(url);
    } catch (error) {
      throw new ctx.sdk.SkillError(
        'url_not_allowed',
        `imageUrls item rejected: ${error?.message ?? error}`,
      );
    }
  }

  let result;
  try {
    result = await ctx.sdk.downloadImages({
      urls: imageUrls,
      artifactDir,
      maxTotalBytes: UPLOAD_MAX_TOTAL_BYTES,
      signal: ctx.signal,
      onDownloaded: ({ name, bytes, index, total }) => {
        log(ctx, 'info', `image ${index + 1}/${total} downloaded: ${name} (${bytes} bytes)`);
      },
      onSkipped: (reason, url) => {
        log(ctx, 'warn', `image skipped (${reason}): ${url}`);
      },
    });
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'artifact_write_failed',
      `failed to download images: ${error?.message ?? error}`,
    );
  }

  const images = Array.isArray(result?.images) ? result.images : [];
  if (images.length === 0) {
    throw new ctx.sdk.SkillError(
      'artifact_write_failed',
      `none of the ${imageUrls.length} imageUrls could be downloaded`,
    );
  }
  if (images.length < imageUrls.length) {
    log(ctx, 'warn', `only ${images.length}/${imageUrls.length} image(s) downloaded`);
  }
  return images.map((image) => path.join(artifactDir, image.name));
}

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, timeoutMs: number, log: Function,
 *   progress: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const {
    groupUrl,
    body,
    imageUrls,
    dryRun,
    vin,
    sourceUrl,
    accountRef,
    timeoutMs,
    artifactDir,
  } = options;

  const deadline = Date.now() + timeoutMs;
  let profileDir;
  try {
    profileDir = options.profileDir ?? sdk.ensureProfileDir(accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${error?.message ?? error}`,
    );
  }

  let handle = null;

  try {
    progress(ctx, 5, 'preparing images');
    const imagePaths = await downloadPostImages(imageUrls, artifactDir, ctx);
    log(
      ctx,
      'info',
      `prepared ${imagePaths.length} image(s); dryRun=${dryRun}`
        + `${vin ? ` vin=${vin}` : ''}`,
    );

    progress(ctx, 15, 'launching browser');
    let launchPromise = null;
    launchPromise = sdk.launchChrome({ profileDir, headless: false }).then((late) => {
      handle = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });

    try {
      handle = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'browser_launch_failed',
        `failed to launch Chrome: ${error?.message ?? error}`,
      );
    }

    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    progress(ctx, 25, 'opening group');
    await navigate(page, groupUrl, ctx, deadline);
    await assertGroupAccess(page, ctx, accountRef);

    progress(ctx, 35, 'opening composer');
    await openComposer(page, ctx, deadline);

    progress(ctx, 50, 'filling post');
    await fillBody(page, ctx, body, deadline);

    if (imagePaths.length > 0) {
      progress(ctx, 60, 'uploading images');
      await uploadImages(page, ctx, imagePaths, deadline);
      await waitForUploadsSettled(page, ctx, deadline);
    }

    progress(ctx, 70, 'checking publish button');
    await waitPublishReady(page, ctx, deadline);

    if (dryRun) {
      log(ctx, 'info', 'dry run complete: form is filled and publishable, nothing submitted');
      log(ctx, 'info', `preview: body ${body.length} chars, ${imagePaths.length} image(s), group ${groupUrl}`);
      progress(ctx, 100, 'dry run complete');
      return buildPostResult({ groupUrl, dryRun: true, sourceUrl });
    }

    // 记录提交前的帖子 URL 集合，提交后用它判断是否出现了新帖。
    const beforeUrls = await snapshotPostUrls(page, ctx);
    const beforePageUrl = page.url();

    progress(ctx, 80, 'publishing');
    const clicked = await clickPublish(page, ctx);
    if (!clicked) {
      // 还没点下去，属于可安全重试的失败。
      throw new sdk.SkillError('post_failed', 'publish button was not clickable; nothing submitted');
    }

    // 从点击这一刻起，任何不确定都只能 need_human，不能 failed。
    let postUrl = null;
    try {
      postUrl = await confirmPosted(page, ctx, deadline, beforeUrls, beforePageUrl, body);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      postUrl = null;
    }

    if (!postUrl) {
      // 提交后也可能落到限流/维护页：仍按「不确定」转人工，但把页面提示带上。
      const notice = await readPageNotice(page, ctx);
      throw new sdk.SkillError(
        'need_human',
        '已点击发布但未确认结果（URL 未变化且未发现新帖）'
          + (notice ? `；页面提示: ${notice}` : '')
          + '。请人工检查群组，禁止自动重试以免重复发布。',
      );
    }

    log(ctx, 'info', `post published: ${postUrl}`);
    progress(ctx, 100, 'published');
    return buildPostResult({ groupUrl, dryRun: false, postUrl, sourceUrl });
  } finally {
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响结果；sidecar 退出前还会兜底清理。
      }
    }
  }
}
