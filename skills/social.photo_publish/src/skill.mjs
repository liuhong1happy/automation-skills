// skill: social.photo_publish@0.1.7
//
// 用 runner 注入的持久 Chrome profile，把 1–10 张本地图片作为一条图文帖
// （Instagram 信息流，不是 Reel）发布出去。
//
// 关键约束与 social.video_publish 一致：
//   - dryRun 默认 true：选图、走完裁剪/编辑、填文案、校验 Share 可用并截图，不提交。
//   - 只有显式 dryRun=false 才点 Share；点击之后任何不确定都只能 post_unknown 或
//     need_human，绝不能报 post_failed（服务端会当可重试，造成重复发布）。
//   - 登录墙/检查点一律 need_human；不自动登录、不绕过验证码。
//   - 不修改账号隐私设置，不自动点赞/关注。
//
// Instagram 的创建流程是：首页「新帖子」→ 选图 → Next（裁剪）→ Next（编辑）
// → 写说明 → Share。选择器集中在下面的 SELECTORS，平台改版时只改这一处。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CAPTION_MAX,
  IMAGE_MAX_BYTES,
  InputError,
  buildPublishResult,
  captionLength,
  classifyOutcome,
  cleanPostUrl,
  isLoginPath,
  isPostUrl,
  isRemoteImage,
  matchesLoginText,
  matchesSuccessText,
  normalizeParams,
  shouldPublish,
} from './params.mjs';

export const id = 'social.photo_publish';
export const version = '0.1.7';

const HOME_URL = 'https://www.instagram.com/';
const NAV_TIMEOUT_MAX = 45000;
const PREVIEW_DIR_NAME = 'social-photo-publish';
const CONFIRM_MS = 45000;

const SELECTORS = {
  createEntry: [
    'svg[aria-label="新帖子"]',
    'svg[aria-label="New post"]',
    'a[aria-label="新帖子"]',
    'a[aria-label="New post"]',
    'div[role="button"]:has-text("创建")',
    'div[role="button"]:has-text("Create")',
    'a[href*="/create/select"]',
  ],
  // 部分版本先给出「从计算机选择」按钮，点击后才创建隐藏的 file input。
  selectFromComputer: [
    'div[role="dialog"] div[role="button"]:has-text("从计算机选择")',
    'div[role="dialog"] button:has-text("从计算机选择")',
    'div[role="dialog"] div[role="button"]:has-text("Select from computer")',
    'div[role="dialog"] button:has-text("Select from computer")',
  ],
  fileInput: [
    'div[role="dialog"] input[type="file"][accept*="image"]',
    'div[role="dialog"] input[type="file"]',
    'input[type="file"][accept*="image"]',
    'input[type="file"][accept*="video"]',
    // 兜底：部分版本 input 不带 accept。
    'input[type="file"]',
  ],
  next: [
    // 2026-11 的 Instagram 向导用「继续」：裁剪 → 编辑 → 配文 → 分享。
    'div[role="dialog"] div[role="button"]:has-text("继续")',
    'div[role="dialog"] button:has-text("继续")',
    'div[role="dialog"] div[role="button"]:has-text("Continue")',
    'div[role="dialog"] button:has-text("Continue")',
    'div[role="dialog"] div[role="button"]:has-text("下一步")',
    'div[role="dialog"] button:has-text("下一步")',
    'div[role="dialog"] div[role="button"]:has-text("Next")',
    'div[role="dialog"] button:has-text("Next")',
  ],
  caption: [
    'div[role="dialog"] div[contenteditable="true"][role="textbox"][aria-label*="配文"]',
    'div[role="dialog"] div[contenteditable="true"][role="textbox"][aria-label*="caption" i]',
    'div[role="dialog"] div[contenteditable="true"][role="textbox"]',
    // 2026-12 复测：配文框不一定带 role=textbox。
    'div[role="dialog"] div[contenteditable="true"][aria-label*="配文"]',
    'div[role="dialog"] div[contenteditable="true"][aria-label*="caption" i]',
    'div[role="dialog"] div[contenteditable="true"]',
    'div[role="dialog"] textarea[aria-label*="写说明"]',
    'div[role="dialog"] textarea[aria-label*="caption" i]',
    'div[role="dialog"] textarea',
  ],
  share: [
    'div[role="dialog"] div[role="button"]:has-text("分享")',
    'div[role="dialog"] button:has-text("分享")',
    'div[role="dialog"] div[role="button"]:has-text("Share")',
    'div[role="dialog"] button:has-text("Share")',
  ],
  checkpoint: [
    'form[action*="challenge"]',
    'input[name="security_code"]',
    '#challenge',
  ],
};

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
  if (Date.now() >= deadline) throw new sdk.SkillError('page_load_timeout', 'run timed out');
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function sleepAbortable(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

async function firstVisible(page, selectors, timeoutMs, ctx) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    for (const selector of selectors || []) {
      try {
        const locator = page.locator(selector).first();
        if (await locator.isVisible({ timeout: 400 })) return locator;
      } catch {
        // 选择器语法错误或页面正在跳转，继续下一个。
      }
    }
    await sleepAbortable(ctx, 250);
  }
  return null;
}

async function firstAttached(page, selectors) {
  for (const selector of selectors || []) {
    try {
      const locator = page.locator(selector).first();
      if ((await locator.count()) > 0) return locator;
    } catch {
      // 继续下一个。
    }
  }
  return null;
}

/** 选图弹窗是异步挂载的：file input 可能比对话框晚 1–10 秒出现。 */
async function waitForAttached(page, selectors, timeoutMs, ctx) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    const locator = await firstAttached(page, selectors);
    if (locator) return locator;
    await sleepAbortable(ctx, 500);
  }
  return null;
}

async function navigate(page, url, ctx, deadline) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('page_load_timeout', `failed to open ${url}: ${error?.message ?? error}`);
  }
}

async function readBodyState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(({ checkpointSelectors }) => {
      const body = (document.body?.innerText || '').slice(0, 6000);
      let checkpoint = false;
      for (const selector of checkpointSelectors || []) {
        try {
          if (document.querySelector(selector)) { checkpoint = true; break; }
        } catch {
          // 忽略非法选择器。
        }
      }
      const password = [...document.querySelectorAll('input[type="password"]')].some((element) => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.opacity !== '0'
          && element.getClientRects().length > 0;
      });
      return { body, password, checkpoint };
    }, { checkpointSelectors: SELECTORS.checkpoint }),
    ctx.signal,
  );
}

/** 登录墙/检查点 -> need_human；点击 Share 前也必须再查一次。 */
async function readLoginWall(page, ctx) {
  let pathname = '';
  try {
    pathname = new URL(page.url()).pathname;
  } catch {
    pathname = '';
  }
  const state = await readBodyState(page, ctx);
  return {
    wall: isLoginPath(pathname) || state.password || matchesLoginText(state.body.toLowerCase()),
    checkpoint: state.checkpoint,
  };
}

async function assertLoggedIn(page, accountRef, ctx) {
  const { wall, checkpoint } = await readLoginWall(page, ctx);
  if (wall) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in for Instagram (landed on ${page.url()}); `
        + 'sign in once in the persistent profile',
    );
  }
  if (checkpoint) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Instagram requires human verification for account ${accountRef}; `
        + 'complete it in the persistent profile',
    );
  }
}

// 登录窗口本来就由本 skill 打开（headless=false）。发现登录墙时不要立刻关窗：
// 给出 120 秒让运营在窗口里完成登录，登录成功后同一次任务继续发帖。
const LOGIN_GRACE_MS = 120000;
const LOGIN_POLL_MS = 3000;

async function waitForLogin(page, accountRef, ctx, deadline) {
  // 留出至少 60 秒给后续选图/上传，登录等待不能吃掉整段预算。
  const stopAt = Math.min(Date.now() + LOGIN_GRACE_MS, Math.max(Date.now(), deadline - 60000));
  let announced = false;
  for (;;) {
    const { wall, checkpoint } = await readLoginWall(page, ctx);
    if (!wall && !checkpoint) return;
    if (Date.now() >= stopAt) {
      if (checkpoint) {
        throw new ctx.sdk.SkillError(
          'need_human',
          `Instagram requires human verification for account ${accountRef}; `
            + '请在弹出窗口完成验证后重试（已等待 120 秒）。',
        );
      }
      throw new ctx.sdk.SkillError(
        'need_human',
        `account ${accountRef} is not logged in for Instagram (landed on ${page.url()}); `
          + '已保持窗口打开 120 秒仍未检测到登录。请先在 Automation Runner 的 Instagram '
          + '站点卡片完成一次登录，或重新发起任务并在弹出的 Chrome 窗口里登录。',
      );
    }
    if (!announced) {
      announced = true;
      log(
        ctx,
        'warn',
        `Instagram 未登录（${accountRef}）；已保持 Chrome 窗口打开，`
          + '请直接在窗口中完成登录，最多等待 120 秒',
      );
      progress(ctx, 22, '等待在 Chrome 窗口中登录 Instagram');
    }
    await sleepAbortable(ctx, LOGIN_POLL_MS);
  }
}

async function dismissModals(page, ctx) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const selector of [
      'button:has-text("知道了")',
      'button:has-text("Got it")',
      'button:has-text("不是现在")',
      'button:has-text("Not now")',
    ]) {
      const locator = page.locator(selector).first();
      if (await locator.isVisible({ timeout: 300 }).catch(() => false)) {
        await locator.click({ timeout: 2000 }).catch(() => {});
        await sleepAbortable(ctx, 600);
        clicked = true;
        break;
      }
    }
    if (!clicked) break;
  }
}

// 2026-12 起，登录态还在时首页可能先弹「继续 / 使用其他主页」的账号选择页，
// 页面也可能空白十几秒。只等 15 秒「新帖子」会误判，这里等到真正进信息流。
const ACCOUNT_CHOOSER_MARKERS = ['text=使用其他主页', 'text=Use another profile'];
const CONTINUE_BUTTONS = [
  'button:has-text("继续")',
  'div[role="button"]:has-text("继续")',
  'button:has-text("Continue")',
  'div[role="button"]:has-text("Continue")',
];

async function waitForInstagramHome(page, ctx) {
  const end = Date.now() + 45000;
  let reloaded = false;
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    const entry = await firstVisible(page, SELECTORS.createEntry, 300, ctx);
    if (entry) return entry;
    for (const marker of ACCOUNT_CHOOSER_MARKERS) {
      if ((await page.locator(marker).count().catch(() => 0)) === 0) continue;
      const button = await firstVisible(page, CONTINUE_BUTTONS, 1000, ctx);
      if (button) {
        await ctx.sdk.abortable(button.click({ timeout: 8000 }), ctx.signal).catch(() => {});
        await sleepAbortable(ctx, 4000);
      }
      break;
    }
    if (!reloaded && Date.now() > end - 25000) {
      reloaded = true;
      const empty = await page.evaluate(() => (document.body.innerText || '').trim().length === 0).catch(() => false);
      if (empty) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await sleepAbortable(ctx, 4000);
      }
    }
    await sleepAbortable(ctx, 750);
  }
  return null;
}

/** 点创建菜单里的「帖子」。菜单是异步挂载的，最多等 6 秒。 */
async function clickPostMenuItem(page, ctx) {
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    for (const scope of [page.locator('div[role="dialog"]'), page]) {
      for (const label of ['帖子', 'Post']) {
        const candidates = scope.getByText(label, { exact: true });
        const count = await candidates.count().catch(() => 0);
        for (let i = 0; i < count; i += 1) {
          const candidate = candidates.nth(i);
          if (!(await candidate.isVisible().catch(() => false))) continue;
          try {
            await ctx.sdk.abortable(candidate.click({ timeout: 5000 }), ctx.signal);
            return true;
          } catch (error) {
            if (isAbort(error, ctx.sdk)) throw error;
          }
        }
      }
    }
    await sleepAbortable(ctx, 500);
  }
  return false;
}

async function openCreateDialog(page, ctx) {
  const entry = await waitForInstagramHome(page, ctx);
  if (!entry) throw new ctx.sdk.SkillError('post_failed', 'Instagram create entry not found');
  try {
    await ctx.sdk.abortable(entry.click({ timeout: 8000 }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('post_failed', `cannot open Instagram composer: ${error?.message ?? error}`);
  }
  await sleepAbortable(ctx, 1500);
  await dismissModals(page, ctx);

  // 桌面版「创建」展开的菜单本身也是 role=dialog，不能拿「有没有 dialog」
  // 判断选图面板是否已打开；必须点菜单里的「帖子」。移动端直接进 composer，
  // 没有这个菜单，点不到就继续。
  const clicked = await clickPostMenuItem(page, ctx);
  if (clicked) {
    log(ctx, 'info', 'clicked "Post" in the Instagram create menu');
  } else {
    log(ctx, 'info', 'Instagram create menu not shown; assuming composer opened directly');
  }
}

async function attachImages(page, images, ctx, deadline, artifactDir) {
  // 选图面板要等 5–10 秒才挂载出 file input（2026-12 实测 7.5 秒），
  // 旧版只在点完「创建」后立刻找，必然 post_failed。
  let input = await waitForAttached(page, SELECTORS.fileInput, 25000, ctx);
  if (!input) {
    const selectButton = await firstVisible(page, SELECTORS.selectFromComputer, 2000, ctx);
    if (selectButton) {
      try {
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 10000 }),
          selectButton.click({ timeout: 8000 }),
        ]);
        await ctx.sdk.abortable(
          chooser.setFiles(images),
          ctx.signal,
        );
        log(ctx, 'info', `${images.length} image(s) attached via file chooser`);
        await sleepAbortable(ctx, 5000);
        return;
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        log(ctx, 'warn', `file chooser fallback failed: ${error?.message ?? error}`);
      }
      input = await waitForAttached(page, SELECTORS.fileInput, 3000, ctx);
    }
  }
  if (!input) {
    // 留一张现场截图，下一次失败时可以直接确认 IG 当时停在哪一步。
    if (artifactDir) {
      try {
        fs.mkdirSync(artifactDir, { recursive: true });
        await page.screenshot({ path: path.join(artifactDir, 'instagram-composer-missing.png') });
      } catch {
        // 截图失败不影响错误上报。
      }
    }
    throw new ctx.sdk.SkillError('post_failed', 'Instagram image file input not found');
  }
  try {
    await ctx.sdk.abortable(input.setInputFiles(images, { timeout: timeoutFor(deadline, 60000) }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('post_failed', `failed to attach images: ${error?.message ?? error}`);
  }
  log(ctx, 'info', `${images.length} image(s) attached`);
  await sleepAbortable(ctx, 5000);
}

/** 选图后要点两次 Next（裁剪 → 编辑），直到说明输入框出现。 */
async function advanceToCaption(page, ctx, deadline) {
  for (let step = 0; step < 4; step += 1) {
    checkDeadline(deadline, ctx.sdk);
    const caption = await firstVisible(page, SELECTORS.caption, 1500, ctx);
    if (caption) return caption;

    const next = await firstVisible(page, SELECTORS.next, 4000, ctx);
    if (!next) break;
    await next.click({ timeout: 8000 }).catch((error) => {
      log(ctx, 'warn', `next click failed: ${error?.message ?? error}`);
    });
    log(ctx, 'info', `Instagram composer step ${step + 1}`);
    await sleepAbortable(ctx, 2500);
    await dismissModals(page, ctx);
  }
  const caption = await firstVisible(page, SELECTORS.caption, 5000, ctx);
  if (caption) return caption;
  throw new ctx.sdk.SkillError('post_failed', 'Instagram caption editor was not found');
}

async function fillCaption(page, caption, locator, ctx) {
  if (caption === '') {
    log(ctx, 'info', 'empty caption; leaving caption blank');
    return;
  }
  try {
    await ctx.sdk.abortable(locator.click({ timeout: 8000 }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('post_failed', `cannot focus caption editor: ${error?.message ?? error}`);
  }
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await sleepAbortable(ctx, 200);
  await page.keyboard.press('Backspace');
  await sleepAbortable(ctx, 250);
  try {
    await page.keyboard.insertText(caption);
    await sleepAbortable(ctx, 900);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('post_failed', `failed to type caption: ${error?.message ?? error}`);
  }

  const readback = await ctx.sdk.abortable(
    locator.evaluate((element) => element.value ?? element.innerText ?? ''),
    ctx.signal,
  ).catch(() => '');
  const needle = caption.replace(/\s+/g, ' ').trim().slice(0, 24);
  if (needle && !String(readback || '').replace(/\s+/g, ' ').trim().includes(needle)) {
    throw new ctx.sdk.SkillError('post_failed', 'caption did not appear in the editor');
  }
}

async function buttonState(locator) {
  try {
    if (!(await locator.isVisible({ timeout: 500 }))) return { found: true, enabled: false };
    const disabled = await locator.isDisabled().catch(() => false);
    const ariaDisabled = await locator.getAttribute('aria-disabled').catch(() => null);
    return { found: true, enabled: !disabled && ariaDisabled !== 'true' };
  } catch {
    return { found: false, enabled: false };
  }
}

async function waitShareReady(page, ctx, deadline) {
  const end = Math.min(deadline, Date.now() + 20000);
  let locator = null;
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    locator = await firstVisible(page, SELECTORS.share, 1200, ctx);
    if (locator) {
      const state = await buttonState(locator);
      if (state.enabled) return locator;
    }
    await sleepAbortable(ctx, 700);
  }
  if (!locator) throw new ctx.sdk.SkillError('post_failed', 'Share button not found');
  throw new ctx.sdk.SkillError('post_failed', 'Share button stayed disabled; not submitting');
}

async function collectHrefs(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => [...document.querySelectorAll('a[href]')].slice(0, 800).map((a) => a.href)),
      ctx.signal,
    );
  } catch {
    return [];
  }
}

/**
 * 发布成功后的帖子链接。优先取成功弹窗里的「查看帖子」；拿不到就打开本人主页，
 * 取第一条**非置顶**的帖子 —— 置顶帖会排在网格最前面，直接用第一条会返回旧帖。
 */
async function resolveProfilePostUrl(page, ctx) {
  try {
    const username = await page.evaluate(async () => {
      const response = await fetch('https://www.instagram.com/api/v1/accounts/edit/web_form_data/', {
        headers: { 'x-ig-app-id': '936619743392459' },
        credentials: 'include',
      });
      const payload = await response.json().catch(() => null);
      return payload?.form_data?.username ?? null;
    }).catch(() => null);
    if (!username) return null;

    await page.goto(`https://www.instagram.com/${username}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    }).catch(() => {});
    await sleepAbortable(ctx, 6000);
    const href = await page.evaluate(() => {
      for (const anchor of document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')) {
        let pinned = false;
        let node = anchor;
        for (let depth = 0; depth < 4 && node; depth += 1, node = node.parentElement) {
          if (node.querySelector
            && node.querySelector(
              'svg[aria-label*="置顶"], svg[aria-label*="Pinned"], '
              + '[aria-label*="置顶"], [aria-label*="Pinned"]',
            )) {
            pinned = true;
            break;
          }
        }
        if (pinned) continue;
        return new URL(anchor.getAttribute('href'), location.origin).href;
      }
      return null;
    }).catch(() => null);
    return isPostUrl(href) ? cleanPostUrl(href) : null;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return null;
  }
}

/** 先看成功弹窗里的「查看帖子」，再退回主页时间线。 */
async function resolvePostAfterSuccess(page, ctx) {
  try {
    const href = await ctx.sdk.abortable(
      page.evaluate(() => {
        for (const anchor of document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')) {
          const label = (anchor.innerText || anchor.getAttribute('aria-label') || '').trim();
          if (/查看帖子|查看|view post/i.test(label)) return anchor.href;
        }
        return null;
      }),
      ctx.signal,
    ).catch(() => null);
    if (href && isPostUrl(href)) return cleanPostUrl(href);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
  }
  return resolveProfilePostUrl(page, ctx);
}

async function confirmOutcome(page, ctx, deadline, before) {
  const end = Math.min(deadline, Date.now() + CONFIRM_MS);
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();

    let state;
    try {
      state = await readBodyState(page, ctx);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      await sleepAbortable(ctx, 1000);
      continue;
    }
    let pathname = '';
    try {
      pathname = new URL(page.url()).pathname;
    } catch {
      pathname = '';
    }
    if (state.checkpoint || isLoginPath(pathname)) return { needHuman: true };

    const current = page.url();
    if (current !== before.url && isPostUrl(current)) {
      return { postUrl: cleanPostUrl(current), verifiedBy: 'url' };
    }

    const dialogOpen = await page.locator('div[role="dialog"]').count().catch(() => 0);
    if (!dialogOpen) {
      const hrefs = await collectHrefs(page, ctx);
      for (const href of hrefs) {
        if (href === before.url || before.hrefs.has(href)) continue;
        if (isPostUrl(href)) return { postUrl: cleanPostUrl(href), verifiedBy: 'link' };
      }
      // 弹窗已经关闭通常意味着发布成功；仍以最新帖为准，拿不到就交给 toast 兜底。
      const postUrl = await resolvePostAfterSuccess(page, ctx);
      if (postUrl) return { postUrl, verifiedBy: 'profile' };
      if (matchesSuccessText(state.body)) return { successSignal: 'toast', verifiedBy: 'toast' };
      if (dialogOpen === 0) return { successSignal: 'dialog_closed', verifiedBy: 'dialog' };
    }

    if (matchesSuccessText(state.body)) {
      // 成功提示出现后仍要把帖子链接带回去，否则前端没有可点的帖子地址。
      const postUrl = await resolvePostAfterSuccess(page, ctx);
      if (postUrl) return { postUrl, verifiedBy: 'toast' };
      return { successSignal: 'toast', verifiedBy: 'toast' };
    }
    await sleepAbortable(ctx, 1000);
  }
  return null;
}


/** 下载 https 图片到 artifactDir；返回本地绝对路径，顺序与输入一致。 */
async function downloadRemoteImages(images, options, ctx) {
  const { sdk, signal } = ctx;
  const artifactDir = options.artifactDir ?? path.join(os.tmpdir(), PREVIEW_DIR_NAME);
  fs.mkdirSync(artifactDir, { recursive: true });
  const urls = images.filter(isRemoteImage);
  const allowedImageHosts = new Set();
  for (const url of urls) {
    try {
      await sdk.assertPublicHttpUrl(url);
      allowedImageHosts.add(new URL(url).hostname.toLowerCase());
    } catch (error) {
      throw new sdk.SkillError('url_not_allowed', `image rejected: ${error?.message ?? error}`);
    }
  }
  let result;
  try {
    result = await sdk.abortable(sdk.downloadImages({
      urls,
      artifactDir,
      allowedImageHosts,
      signal,
    }), signal);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError('artifact_write_failed', `failed to download images: ${error?.message ?? error}`);
  }
  const downloaded = Array.isArray(result?.images) ? result.images : [];
  if (downloaded.length !== urls.length) {
    throw new sdk.SkillError(
      'artifact_write_failed',
      `downloaded ${downloaded.length}/${urls.length} image(s); refusing to post a partial gallery`,
    );
  }
  const byUrl = new Map();
  for (const item of downloaded) {
    if (item?.sourceUrl && item?.name) byUrl.set(item.sourceUrl, path.join(artifactDir, item.name));
  }
  // downloadImages 不保证回传 sourceUrl 时，按顺序对应（它按输入顺序下载）。
  const paths = images.map((image, index) => {
    if (!isRemoteImage(image)) return image;
    return byUrl.get(image) ?? (downloaded[index]?.name
      ? path.join(artifactDir, downloaded[index].name)
      : null);
  });
  if (paths.some((item) => !item)) {
    throw new sdk.SkillError('artifact_write_failed', 'could not map downloaded images to URLs');
  }
  return paths;
}

/** 本地路径检查存在/可读；远端图片先下载。 */
async function resolveImages(images, options, ctx) {
  const resolved = await downloadRemoteImages(images, options, ctx);
  for (const imagePath of resolved) {
    if (!isRemoteImage(imagePath)) assertReadableImage(imagePath, ctx.sdk);
  }
  return resolved;
}

function assertReadableImage(imagePath, sdk) {
  let stat;
  try {
    stat = fs.statSync(imagePath);
  } catch {
    throw new sdk.SkillError('invalid_params', `image does not exist: ${imagePath}`);
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new sdk.SkillError('invalid_params', `image is not a readable file: ${imagePath}`);
  }
  if (stat.size > IMAGE_MAX_BYTES) {
    throw new sdk.SkillError('invalid_params', `image exceeds ${IMAGE_MAX_BYTES} bytes: ${imagePath}`);
  }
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
  let imagePaths;
  try {
    imagePaths = await resolveImages(options.images, options, ctx);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw toSkillError(error, sdk);
  }

  const deadline = Date.now() + options.timeoutMs;
  const explicitAccountRef = typeof params?.accountRef === 'string' && params.accountRef.trim() !== '';
  let accountRef = options.accountRef;
  if (!explicitAccountRef && options.profileDir) {
    accountRef = path.basename(options.profileDir) || accountRef;
  }

  let profileDir;
  try {
    profileDir = accountRef === options.accountRef && options.profileDir
      ? options.profileDir
      : sdk.ensureProfileDir(accountRef);
  } catch (error) {
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to prepare profile dir for ${accountRef}: ${error?.message ?? error}`,
    );
  }

  let handle = null;
  let shareClicked = false;

  try {
    log(
      ctx,
      'info',
      `publishing ${imagePaths.length} photo(s) to ${options.platform}; `
        + `dryRun=${options.dryRun} account=${accountRef}`,
    );

    progress(ctx, 10, 'launching browser');
    try {
      handle = await sdk.abortable(sdk.launchChrome({ profileDir, headless: false }), signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    progress(ctx, 20, 'opening Instagram');
    await navigate(page, HOME_URL, ctx, deadline);
    await sleepAbortable(ctx, 5000);
    await dismissModals(page, ctx);
    await waitForLogin(page, accountRef, ctx, deadline);

    progress(ctx, 35, 'selecting photos');
    await openCreateDialog(page, ctx);
    await attachImages(page, imagePaths, ctx, deadline, options.artifactDir);
    await dismissModals(page, ctx);
    await assertLoggedIn(page, accountRef, ctx);

    progress(ctx, 55, 'advancing composer steps');
    const captionBox = await advanceToCaption(page, ctx, deadline);

    progress(ctx, 68, 'filling caption');
    await fillCaption(page, options.caption, captionBox, ctx);

    progress(ctx, 80, 'checking Share button');
    const shareButton = await waitShareReady(page, ctx, deadline);

    if (!shouldPublish(options.dryRun)) {
      const artifactDir = options.artifactDir ?? path.join(os.tmpdir(), PREVIEW_DIR_NAME);
      fs.mkdirSync(artifactDir, { recursive: true });
      const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let previewPath = path.join(artifactDir, `preview-${options.platform}-${unique}.png`);
      try {
        await sdk.abortable(page.screenshot({ path: previewPath, fullPage: false }), signal);
        if (!fs.existsSync(previewPath)) previewPath = null;
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        log(ctx, 'warn', `preview screenshot failed: ${error?.message ?? error}`);
        previewPath = null;
      }
      log(ctx, 'info', 'dry run complete: photos, caption and Share button are ready; nothing submitted');
      progress(ctx, 100, 'dry run complete');
      return buildPublishResult({
        platform: options.platform,
        dryRun: true,
        status: 'dry_run',
        imageCount: imagePaths.length,
        captionLength: captionLength(options.caption),
        previewPath,
      });
    }

    progress(ctx, 85, 'publishing');
    const before = { url: page.url(), hrefs: new Set(await collectHrefs(page, ctx)) };
    shareClicked = true;
    try {
      await ctx.sdk.abortable(shareButton.click({ timeout: 10000 }), signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('post_unknown', `Share click failed: ${error?.message ?? error}`);
    }
    log(ctx, 'info', 'Share clicked; waiting for confirmation');

    const outcome = await confirmOutcome(page, ctx, deadline, before);
    if (outcome?.needHuman) {
      throw new sdk.SkillError(
        'need_human',
        'Instagram asked for login/verification after publishing; '
          + 'the post may already exist — check manually before retrying',
      );
    }

    const status = classifyOutcome({
      dryRun: false,
      clicked: true,
      postUrl: outcome?.postUrl,
      successSignal: outcome?.successSignal,
    });
    if (status !== 'published') {
      throw new sdk.SkillError(
        'post_unknown',
        '已点击 Share，但 45 秒内没有拿到帖子地址或成功提示。'
          + '请人工检查主页，禁止自动重试以免重复发布。',
      );
    }

    log(ctx, 'info', `published: ${outcome?.postUrl ?? `confirmed by ${outcome?.verifiedBy}`}`);
    progress(ctx, 100, 'published');
    return buildPublishResult({
      platform: options.platform,
      dryRun: false,
      status: 'published',
      imageCount: imagePaths.length,
      captionLength: captionLength(options.caption),
      postUrl: outcome?.postUrl,
      verifiedBy: outcome?.verifiedBy,
    });
  } catch (error) {
    if (shareClicked) {
      const converted = toSkillError(error, sdk);
      if (converted instanceof sdk.SkillError
        && (converted.code === 'post_unknown' || converted.code === 'need_human')) {
        throw converted;
      }
      const reason = isAbort(error, sdk)
        ? 'run was cancelled after the Share click'
        : (converted?.message ?? String(converted));
      throw new sdk.SkillError(
        'post_unknown',
        `Share 已点击，但结果无法确认：${reason}。请人工检查，禁止自动重试。`,
      );
    }

    if (isAbort(error, sdk)) throw error;
    const converted = toSkillError(error, sdk);
    if (converted instanceof sdk.SkillError) throw converted;
    throw new sdk.SkillError('post_failed', `${converted?.message ?? converted}`);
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

export { CAPTION_MAX };
