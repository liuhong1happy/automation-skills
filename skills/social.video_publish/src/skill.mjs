// skill: social.video_publish@0.2.21
//
// 用 runner 注入的持久 Chrome profile，把本地视频上传到 Facebook Reels / TikTok /
// Instagram Reels / YouTube 之一。
//
// 关键约束：
//   - dryRun 默认 true：打开上传页、选文件、填文案、校验发布按钮可用，然后截图，不提交。
//   - 只有显式 dryRun=false 才点发布；点击之后任何不确定都只能 post_unknown 或
//     need_human，绝不能报 post_failed（服务端会把它当可重试，造成重复发布）。
//   - 登录墙/检查点一律 need_human；不自动登录、不绕过验证码。
//   - TikTok 的默认可见性通常是「仅自己」，本 skill 不擅自修改隐私设置。
//
// 每个平台的选择器与特殊步骤集中在 src/platforms/<id>.mjs，改版时只改对应文件。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  COVER_MAX_BYTES,
  InputError,
  VIDEO_MAX_BYTES,
  buildPublishResult,
  captionLength,
  classifyOutcome,
  cleanPostUrl,
  isLoginPath,
  isPostUrl,
  matchesLoginText,
  matchesSuccessText,
  normalizeParams,
  resolveEffectiveAccountRef,
  shouldDeletePublishedVideo,
  shouldPublish,
} from './params.mjs';
import { getPlatform } from './platforms/index.mjs';
import { detectChineseSubtitle } from './video_language.mjs';

export const id = 'social.video_publish';
export const version = '0.2.21';

const NAV_TIMEOUT_MAX = 45000;
const PREVIEW_DIR_NAME = 'social-video-publish';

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

/** file input 常常是隐藏的，setInputFiles 不需要可见，所以只要求 attached。 */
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

async function readBodyState(page, config, ctx) {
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
      // 只把可见的密码框当成登录墙；有些页面会带隐藏的登录表单。
      const password = [...document.querySelectorAll('input[type="password"]')].some((element) => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.opacity !== '0'
          && element.getClientRects().length > 0;
      });
      return {
        body,
        password,
        checkpoint,
      };
    }, { checkpointSelectors: config.selectors.checkpoint }),
    ctx.signal,
  );
}

/** 有的平台（YouTube）未登录时直接跳到别的域名，必须连 host 一起判断。 */
function isLoginUrl(config, platform, rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (Array.isArray(config.loginHosts) && config.loginHosts.includes(url.hostname.toLowerCase())) {
    return true;
  }
  return isLoginPath(platform, url.pathname);
}

/**
 * 登录墙/检查点 -> need_human；其它情况返回。
 * 这是点击发布前也必须做的检查：profile 没登录时不要把任务当普通失败重试。
 */
async function assertLoggedIn(page, config, platform, accountRef, ctx) {
  const state = await readBodyState(page, config, ctx);
  const body = state.body.toLowerCase();

  if (isLoginUrl(config, platform, page.url())
    || state.password || matchesLoginText(platform, body)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in for ${config.label} `
        + `(landed on ${page.url()}); sign in once in the persistent profile`,
    );
  }
  if (state.checkpoint) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `${config.label} requires human verification for account ${accountRef}; `
        + 'complete it in the persistent profile',
    );
  }
}

/** 关掉 cookie/提示类弹窗；不点任何会取消上传的按钮。 */
async function dismissModals(page, ctx) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;

    const autoCheck = page.locator('text=自动内容检查').first();
    if (await autoCheck.isVisible({ timeout: 300 }).catch(() => false)) {
      const cancel = page.locator('button:has-text("取消")').first();
      if (await cancel.isVisible({ timeout: 300 }).catch(() => false)) {
        await cancel.click({ timeout: 2000 }).catch(() => {});
        await sleepAbortable(ctx, 500);
        clicked = true;
        continue;
      }
    }

    // 只点明确的提示类按钮；不点通用「关闭」，避免误关上传/编辑弹窗。
    for (const selector of [
      'button:has-text("知道了")',
      'button:has-text("Got it")',
      'button:has-text("不是现在")',
      'button:has-text("Not now")',
    ]) {
      const locator = page.locator(selector).first();
      if (await locator.isVisible({ timeout: 300 }).catch(() => false)) {
        await locator.click({ timeout: 2000 }).catch(() => {});
        await sleepAbortable(ctx, 500);
        clicked = true;
        break;
      }
    }
    if (!clicked) break;
  }
}

/**
 * 通过 CDP DOM.setFileInputFiles 直接把本地文件挂到 input[type=file]。
 * Playwright 的 setInputFiles/setFiles 在连接 CDP 的浏览器上限制单文件 <= 50MB，
 * 而 OSS 视频常常 50-80MB；CDP 命令由本机浏览器直接读本地路径，没有这个限制。
 */
async function attachViaCdp(page, videoPath, selectors, ctx, deadline) {
  const cssSelectors = (selectors || []).filter((sel) => !/:has-text\(|:has\(|text=/.test(sel));
  if (cssSelectors.length === 0) return false;
  let client = null;
  try {
    client = await ctx.sdk.abortable(page.context().newCDPSession(page), ctx.signal);
    const { root } = await ctx.sdk.abortable(client.send('DOM.getDocument', { depth: 0 }), ctx.signal);
    for (const selector of cssSelectors) {
      let nodeId = null;
      try {
        const found = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector });
        nodeId = found?.nodeId || null;
      } catch { nodeId = null; }
      if (!nodeId) continue;
      await client.send('DOM.setFileInputFiles', { files: [videoPath], nodeId });
      log(ctx, 'info', `video file attached via CDP (${selector})`);
      return true;
    }
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `CDP file attach failed: ${error?.message ?? error}`);
  } finally {
    try { await client?.detach(); } catch { /* ignore */ }
  }
  return false;
}

async function setVideoFile(page, config, videoPath, ctx, deadline) {
  const attached = await firstAttached(page, config.selectors.fileInput);
  if (attached) {
    // 先走 CDP，避免 >50MB 视频被 Playwright 拒绝
    if (await attachViaCdp(page, videoPath, config.selectors.fileInput, ctx, deadline)) {
      return;
    }
    try {
      await ctx.sdk.abortable(
        attached.setInputFiles(videoPath, { timeout: timeoutFor(deadline, 60000) }),
        ctx.signal,
      );
      log(ctx, 'info', 'video file attached via file input');
      return;
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      log(ctx, 'warn', `direct file input failed, trying upload button: ${error?.message ?? error}`);
    }
  }

  const trigger = await firstVisible(page, config.selectors.uploadTrigger, 8000, ctx);
  if (!trigger) {
    throw new ctx.sdk.SkillError('post_failed', 'no video file input or upload button found');
  }
  try {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: timeoutFor(deadline, 15000) }),
      trigger.click({ timeout: timeoutFor(deadline, 10000) }),
    ]);
    // 弹窗触发后 DOM 里通常已出现新的 input[type=file]；优先用 CDP 挂载大文件
    await sleepAbortable(ctx, 500);
    if (await attachViaCdp(page, videoPath, config.selectors.fileInput, ctx, deadline)) {
      log(ctx, 'info', 'video file attached via chooser-triggered input (CDP)');
    } else {
      await chooser.setFiles(videoPath);
      log(ctx, 'info', 'video file attached via file chooser');
    }
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'post_failed',
      `failed to attach video: ${error?.message ?? error}`,
    );
  }
}

async function waitForCaption(page, config, ctx, deadline) {
  const end = Math.min(deadline, Date.now() + config.timings.captionWaitMs);
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    const caption = await firstVisible(page, config.selectors.caption, 1200, ctx);
    if (caption) return caption;
    await dismissModals(page, ctx);
    await sleepAbortable(ctx, 1000);
  }
  return null;
}

/** FB/IG 上传后可能要走「下一页」才到文案页；TikTok 直接出现。 */
async function advanceToCaption(page, config, ctx, deadline) {
  for (let step = 0; step <= config.maxAdvanceSteps; step += 1) {
    checkDeadline(deadline, ctx.sdk);
    const caption = await firstVisible(page, config.selectors.caption, 1500, ctx);
    if (caption) return caption;

    const next = await firstVisible(page, config.selectors.advance, 2000, ctx);
    if (next) {
      try {
        await ctx.sdk.abortable(next.click({ timeout: timeoutFor(deadline, 8000) }), ctx.signal);
        log(ctx, 'info', `clicked next step ${step + 1}`);
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        // 2026-12 Instagram 新版向导的「继续」是 div[role=button]，Playwright 的
        // actionability 检查会一直等不到可点击而超时（元素被过渡层覆盖/尺寸判定异常），
        // 但直接派发 DOM click 能正常进入下一步。这里降级为 evaluate click。
        let domClicked = false;
        try {
          domClicked = await ctx.sdk.abortable(
            next.evaluate((el) => { el.click(); return true; }),
            ctx.signal,
          ).catch(() => false);
        } catch (fallbackError) {
          if (isAbort(fallbackError, ctx.sdk)) throw fallbackError;
        }
        if (domClicked) {
          log(ctx, 'warn', `next step click timed out; dispatched DOM click instead (${error?.message ?? error})`);
          log(ctx, 'info', `clicked next step ${step + 1}`);
        } else {
          log(ctx, 'warn', `next step click failed: ${error?.message ?? error}`);
        }
      }
      await dismissModals(page, ctx);
      await sleepAbortable(ctx, 2500);
      continue;
    }
    await sleepAbortable(ctx, 1500);
  }

  const caption = await firstVisible(page, config.selectors.caption, 3000, ctx);
  if (caption) return caption;
  throw new ctx.sdk.SkillError('post_failed', 'caption editor was not found');
}

function selectAllModifier() {
  return process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
}

async function fillCaption(page, caption, captionLocator, ctx) {
  try {
    await ctx.sdk.abortable(captionLocator.click({ timeout: 8000 }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('post_failed', `cannot focus caption editor: ${error?.message ?? error}`);
  }

  // TikTok 会用文件名预填文案；无论有没有 caption 都先清空。
  await page.keyboard.press(selectAllModifier());
  await sleepAbortable(ctx, 200);
  await page.keyboard.press('Backspace');
  await sleepAbortable(ctx, 250);

  if (caption !== '') {
    try {
      await page.keyboard.insertText(caption);
      await sleepAbortable(ctx, 800);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      throw new ctx.sdk.SkillError('post_failed', `failed to type caption: ${error?.message ?? error}`);
    }

    const readback = await ctx.sdk.abortable(
      captionLocator.evaluate((element) => element.value ?? element.innerText ?? ''),
      ctx.signal,
    ).catch(() => '');
    const needle = caption.replace(/\s+/g, ' ').trim().slice(0, 24);
    const haystack = String(readback || '').replace(/\s+/g, ' ').trim();
    if (needle && !haystack.includes(needle)) {
      throw new ctx.sdk.SkillError('post_failed', 'caption did not appear in the editor');
    }
  }
}

/**
 * 封面上传在三个平台的编辑器里都不稳定，v0.1.0 只校验并记录 coverPath，
 * 不自动操作封面控件，避免留一个未关闭的裁剪弹窗挡住发布。
 */
function noteCover(config, coverPath, ctx) {
  if (!coverPath) return;
  log(
    ctx,
    'warn',
    `coverPath accepted (${path.basename(coverPath)}) but automatic cover selection `
      + `is not implemented for ${config.label} in v0.1.0; set it manually if needed`,
  );
}

async function publishButtonState(locator) {
  try {
    if (!(await locator.isVisible({ timeout: 500 }))) return { found: true, enabled: false };
    const disabled = await locator.isDisabled().catch(() => false);
    const ariaDisabled = await locator.getAttribute('aria-disabled').catch(() => null);
    return { found: true, enabled: !disabled && ariaDisabled !== 'true' };
  } catch {
    return { found: false, enabled: false };
  }
}

async function waitPublishReady(page, config, ctx, deadline) {
  const end = Math.min(deadline, Date.now() + config.timings.publishReadyMs);
  let locator = null;
  let last = { found: false, enabled: false };
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    locator = await firstVisible(page, config.selectors.publish, 1200, ctx);
    if (locator) {
      last = await publishButtonState(locator);
      if (last.enabled) return locator;
    }
    await sleepAbortable(ctx, 700);
  }
  if (!locator) {
    let candidates = '';
    try {
      const diag = await ctx.sdk.abortable(page.evaluate(() => {
        const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
        const buttons = [...document.querySelectorAll('button, [role="button"], a[role="button"]')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .map((el) => ({
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute('role'),
            aria: clean(el.getAttribute('aria-label')).slice(0, 40),
            text: clean(el.innerText).slice(0, 40),
          }))
          .filter((x) => x.aria || x.text)
          .slice(0, 80);
        const dialogs = [...document.querySelectorAll('[role="dialog"]')]
          .map((el) => clean(el.innerText).slice(0, 400));
        return { url: location.href, buttons, dialogs };
      }), ctx.signal);
      candidates = JSON.stringify(diag).slice(0, 6000);
    } catch { /* ignore diagnostics */ }
    throw new ctx.sdk.SkillError('post_failed', `publish button not found; candidates=${candidates}`);
  }
  throw new ctx.sdk.SkillError(
    'post_failed',
    `publish button stayed disabled${last.found ? '' : ' (not visible)'}; not submitting`,
  );
}

async function clickPublish(locator, ctx) {
  const state = await publishButtonState(locator);
  if (!state.found || !state.enabled) return false;
  try {
    await ctx.sdk.abortable(locator.click({ timeout: 10000 }), ctx.signal);
    return true;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    // 已经尝试点击，结果未知；调用方会把异常当成 post_unknown。
    throw new ctx.sdk.SkillError('post_unknown', `publish click failed: ${error?.message ?? error}`);
  }
}

async function editorStillOpen(page, config, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate((selectors) => selectors.some((selector) => {
        try {
          return Boolean(document.querySelector(selector));
        } catch {
          return false;
        }
      }), config.selectors.caption),
      ctx.signal,
    );
  } catch {
    return true;
  }
}

async function collectHrefs(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => [...document.querySelectorAll('a[href]')]
        .slice(0, 800)
        .map((anchor) => anchor.href)),
      ctx.signal,
    );
  } catch {
    return [];
  }
}

/**
 * 点击发布后的确认窗口（config.timings.confirmMs，默认 30s）。
 * 返回 { postUrl, verifiedBy } / { needHuman:true } / null（未知）。
 */
async function confirmOutcome(page, config, platform, ctx, deadline, before) {
  const end = Math.min(deadline, Date.now() + config.timings.confirmMs);

  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();

    // 发布后页面可能正在跳转，evaluate 会因 execution context destroyed 失败；
    // 这是瞬时的，继续轮询，不要据此判定失败。
    let state;
    try {
      state = await readBodyState(page, config, ctx);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      await sleepAbortable(ctx, 1000);
      continue;
    }
    // 不再看隐藏的 password input（有些页面带着隐藏登录表单），只看路径、域名与检查点。
    if (state.checkpoint || isLoginUrl(config, platform, page.url())) {
      return { needHuman: true };
    }

    const current = page.url();
    if (current !== before.url && isPostUrl(platform, current)) {
      return { postUrl: cleanPostUrl(current), verifiedBy: 'url' };
    }

    // 编辑器还开着时不去扫页面上的旧帖子链接；扫描时也只认提交前不存在的新链接。
    // 有些平台（Instagram）不允许扫描：分享后信息流会异步加载别人的 /p/ 链接。
    if (config.allowHrefScan !== false && !(await editorStillOpen(page, config, ctx))) {
      const hrefs = await collectHrefs(page, ctx);
      for (const href of hrefs) {
        if (href === before.url || before.hrefs.has(href)) continue;
        if (isPostUrl(platform, href)) {
          return { postUrl: cleanPostUrl(href), verifiedBy: 'link' };
        }
      }
    }

    if (matchesSuccessText(platform, state.body)) {
      return { successSignal: 'toast', verifiedBy: 'toast' };
    }

    await sleepAbortable(ctx, 1000);
  }
  return null;
}

function assertReadableFile(filePath, label, maxBytes, sdk) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new sdk.SkillError('invalid_params', `${label} does not exist: ${filePath}`);
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new sdk.SkillError('invalid_params', `${label} is not a readable file: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new sdk.SkillError('invalid_params', `${label} exceeds ${maxBytes} bytes: ${filePath}`);
  }
  return stat.size;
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

  const config = getPlatform(options.platform);
  if (!config) throw new sdk.SkillError('invalid_params', `unknown platform: ${options.platform}`);

  assertReadableFile(options.videoPath, 'videoPath', VIDEO_MAX_BYTES, sdk);
  if (options.coverPath) {
    assertReadableFile(options.coverPath, 'coverPath', COVER_MAX_BYTES, sdk);
  }
  if (options.blockChineseVideo) {
    const lang = await detectChineseSubtitle(options.videoPath, ctx, log);
    if (lang.chinese) {
      throw new sdk.SkillError(
        'chinese_video_blocked',
        `检测到中文口播/中文字幕/画面中文（"${lang.subtitle || 'zh'}"），已阻止发布；如确需发布请传 blockChineseVideo=false`,
      );
    }
    if (lang.checked) log(ctx, 'info', `video language precheck passed (${lang.language || 'unknown'})`);
  }

  const deadline = Date.now() + options.timeoutMs;
  const explicitAccountRef = typeof params?.accountRef === 'string'
    && params.accountRef.trim() !== '';
  const accountRef = resolveEffectiveAccountRef({
    accountRef: options.accountRef,
    profileDir: options.profileDir,
    explicitAccountRef,
  });

  let profileDir;
  try {
    try {
      if (accountRef !== options.accountRef && options.profileDir) {
        log(
          ctx,
          'warn',
          `runner injected profile ${path.basename(options.profileDir)}; `
            + `using ${accountRef} for ${options.platform}`,
        );
      }
    } catch {
      // 仅日志。
    }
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
  let publishClicked = false;

  try {
    let sourceHost = '';
    if (options.sourceUrl) {
      try {
        sourceHost = ` sourceHost=${new URL(options.sourceUrl).hostname}`;
      } catch {
        sourceHost = '';
      }
    }
    log(
      ctx,
      'info',
      `uploading ${path.basename(options.videoPath)} to ${config.label}; `
        + `dryRun=${options.dryRun} account=${options.accountRef}${sourceHost}`,
    );

    progress(ctx, 10, 'launching browser');
    try {
      handle = await sdk.abortable(
        sdk.launchChrome({ profileDir, headless: false }),
        signal,
      );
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

    progress(ctx, 20, `opening ${config.label}`);
    await navigate(page, config.uploadUrl, ctx, deadline);
    await sleepAbortable(ctx, config.timings.afterNavMs);
    await dismissModals(page, ctx);
    await assertLoggedIn(page, config, options.platform, options.accountRef, ctx);

    // 平台特有的前置步骤（Instagram：新帖子 → Reel）。
    try {
      await config.prepare({
        page,
        firstVisible: (target, selectors, timeoutMs) => firstVisible(target, selectors, timeoutMs, ctx),
        sleep: (ms) => sleepAbortable(ctx, ms),
        log: (level, message) => log(ctx, level, message),
      });
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('post_failed', `${config.label} setup failed: ${error?.message ?? error}`);
    }

    progress(ctx, 35, 'attaching video');
    await setVideoFile(page, config, options.videoPath, ctx, deadline);

    if (typeof config.afterAttach === 'function') {
      progress(ctx, 50, 'waiting for upload');
      try {
        await config.afterAttach({
          page,
          timeoutMs: config.timings.uploadCompleteMs ?? 900000,
          sleep: (ms) => sleepAbortable(ctx, ms),
          log: (level, message) => log(ctx, level, message),
        });
      } catch (error) {
        if (isAbort(error, sdk) || signal?.aborted) throw error;
        throw new sdk.SkillError('post_failed', `${config.label} upload failed: ${error?.message ?? error}`);
      }
      await sleepAbortable(ctx, 1500);
    } else {
      progress(ctx, 50, 'waiting for upload');
      await sleepAbortable(ctx, config.timings.uploadWaitMs);
    }
    await dismissModals(page, ctx);
    await assertLoggedIn(page, config, options.platform, options.accountRef, ctx);

    progress(ctx, 62, 'filling caption');
    const caption = await waitForCaption(page, config, ctx, deadline)
      ?? await advanceToCaption(page, config, ctx, deadline);
    // 有的平台（YouTube）单框有额外限制，只放进 box 的部分由平台自己裁。
    const captionText = typeof config.captionFor === 'function'
      ? config.captionFor(options.caption)
      : options.caption;
    await fillCaption(page, captionText, caption, ctx);
    noteCover(config, options.coverPath, ctx);

    // YouTube 需要描述/受众/可见性等向导步骤；其它平台没有这个钩子。
    if (typeof config.afterCaption === 'function') {
      progress(ctx, 72, 'preparing publish options');
      try {
        await config.afterCaption({
          page,
          caption: options.caption,
          visibility: options.visibility,
          firstVisible: (target, selectors, timeoutMs) => firstVisible(target, selectors, timeoutMs, ctx),
          sleep: (ms) => sleepAbortable(ctx, ms),
          log: (level, message) => log(ctx, level, message),
        });
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError(
          'post_failed',
          `${config.label} publish options failed: ${error?.message ?? error}`,
        );
      }
    }

    progress(ctx, 78, 'checking publish button');
    const publishButton = await waitPublishReady(page, config, ctx, deadline);

    if (!shouldPublish(options.dryRun)) {
      const artifactDir = options.artifactDir
        ?? path.join(os.tmpdir(), PREVIEW_DIR_NAME);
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

      log(ctx, 'info', 'dry run complete: video, caption and publish button are ready; nothing submitted');
      progress(ctx, 100, 'dry run complete');
      return buildPublishResult({
        platform: options.platform,
        dryRun: true,
        status: 'dry_run',
        videoPath: options.videoPath,
        captionLength: captionLength(options.caption),
        previewPath,
        coverPath: options.coverPath ?? undefined,
        // YouTube 的可见性是我们选中的值；其它平台不适用。
        visibility: options.platform === 'youtube' ? options.visibility : undefined,
      });
    }

    progress(ctx, 85, 'publishing');
    const before = {
      url: page.url(),
      hrefs: new Set(await collectHrefs(page, ctx)),
    };
    if (typeof config.captureBaseline === 'function') {
      try {
        const baseline = await config.captureBaseline({
          page,
          sleep: (ms) => sleepAbortable(ctx, ms),
          log: (level, message) => log(ctx, level, message),
        });
        if (baseline && typeof baseline === 'object') Object.assign(before, baseline);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        log(ctx, 'warn', `${config.label} baseline capture failed: ${error?.message ?? error}`);
      }
    }
    publishClicked = true;
    let clicked = false;
    try {
      clicked = await clickPublish(publishButton, ctx);
    } catch (error) {
      // 点击抛出时结果未知；保持 publishClicked=true，由外层转成 post_unknown。
      throw error;
    }
    if (!clicked) {
      publishClicked = false;
      throw new sdk.SkillError('post_failed', 'publish button was not clickable; nothing submitted');
    }
    log(ctx, 'info', 'publish clicked; waiting for confirmation');

    try {
      await config.confirmPublish({
        page,
        firstVisible: (target, selectors, timeoutMs) => firstVisible(target, selectors, timeoutMs, ctx),
        sleep: (ms) => sleepAbortable(ctx, ms),
        log: (level, message) => log(ctx, level, message),
      });
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      log(ctx, 'warn', `post-publish confirmation step failed: ${error?.message ?? error}`);
    }

    let outcome = await confirmOutcome(page, config, options.platform, ctx, deadline, before);
    // 即便 toast 已确认成功，也尽量用平台的兜底校验补出可回查的帖子 URL（如 Instagram 主页新增帖子）。
    if (!outcome?.postUrl && typeof config.verifyPublished === 'function') {
      // YouTube 的确认弹窗在 shadow DOM 里；打开内容列表按标题兜底确认。
      try {
        outcome = await config.verifyPublished({
          page,
          caption: options.caption,
          before,
          sleep: (ms) => sleepAbortable(ctx, ms),
          log: (level, message) => log(ctx, level, message),
        }) ?? outcome;
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        log(ctx, 'warn', `${config.label} verification failed: ${error?.message ?? error}`);
      }
    }
    if (outcome?.needHuman) {
      throw new sdk.SkillError(
        'need_human',
        `${config.label} asked for login/verification after publishing; `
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
        '已点击发布，但 30 秒内没有拿到帖子地址或成功提示。'
          + '请人工检查账号内容页，禁止自动重试以免重复发布。',
      );
    }

    log(ctx, 'info', `published: ${outcome?.postUrl ?? 'confirmed by toast'}`);
    progress(ctx, 100, 'published');

    // TikTok 默认可见性可能是「仅自己」，发布后回到作品列表改成「所有人」。
    let visibility;
    if (typeof config.ensurePublicVisibility === 'function') {
      try {
        visibility = await config.ensurePublicVisibility({
          page,
          caption: options.caption,
          sleep: (ms) => sleepAbortable(ctx, ms),
          log: (level, message) => log(ctx, level, message),
        });
        log(ctx, visibility === 'public' ? 'info' : 'warn', `visibility: ${visibility}`);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        log(ctx, 'warn', `visibility step failed: ${error?.message ?? error}`);
      }
    }

    // 视频帖子发布完成后删除本地视频，避免 artifact 目录磁盘占用越来越大。
    let videoDeleted = false;
    if (options.deleteVideoAfterPublish) {
      if (shouldDeletePublishedVideo(options.videoPath, { artifactDir: options.artifactDir })) {
        try {
          fs.rmSync(options.videoPath, { force: true });
          videoDeleted = true;
          log(ctx, 'info', `deleted local video after publish: ${path.basename(options.videoPath)}`);
        } catch (error) {
          log(ctx, 'warn', `failed to delete local video: ${error?.message ?? error}`);
        }
      } else {
        log(ctx, 'warn', 'skip deleting local video: path is outside artifact directories');
      }
    }

    return buildPublishResult({
      platform: options.platform,
      dryRun: false,
      status: 'published',
      videoPath: options.videoPath,
      videoDeleted,
      captionLength: captionLength(options.caption),
      postUrl: outcome?.postUrl,
      verifiedBy: outcome?.verifiedBy,
      coverPath: options.coverPath ?? undefined,
      // YouTube 记录选中的可见性；TikTok 记录发布后回查的真实可见性。
      visibility: visibility ?? (options.platform === 'youtube' ? options.visibility : undefined),
    });
  } catch (error) {
    // 点击发布之后的优先级最高：即使此时被 cancel/超时，也必须报 post_unknown，
    // 不能退化成 cancelled/post_failed 让服务端或运营以为可以安全重跑。
    if (publishClicked) {
      const converted = toSkillError(error, sdk);
      if (converted instanceof sdk.SkillError
        && (converted.code === 'post_unknown' || converted.code === 'need_human')) {
        throw converted;
      }
      const reason = isAbort(error, sdk)
        ? 'run was cancelled after the publish click'
        : (converted?.message ?? String(converted));
      throw new sdk.SkillError(
        'post_unknown',
        `发布已点击，但结果无法确认：${reason}。`
          + '请人工检查，禁止自动重试。',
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
