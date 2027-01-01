// skill: social.fb_login@0.1.0
//
// 用终端持久 Chrome profile 通过 Facebook 授权登录 Instagram / TikTok：
//   - action=check：只读检查 sessionid cookie / 页面登录态；
//   - action=login：打开平台登录页 → 点击「用 Facebook 登录」→ 在 Facebook 登录页
//     填入本机 ~/.ops/secrets/sites.json 的 facebook 账号（或 email/password 参数）→
//     通过 OAuth 授权页（Continue as …）→ 回到平台并确认已登录。
//   - 遇到 2FA / reCAPTCHA / 检查点不识别、不绕过：有头且 verifySeconds>0 时保持窗口
//     等待人工（system.remote_ui）在 verifySeconds 内完成验证，超时返回 need_human。
//   - Instagram 要求该 Facebook 账号已注册/关联 Instagram；跳到找回密码页并提示
//     未找到账户时返回 need_human + errorCode=no_linked_account。

import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  InputError,
  PLATFORMS,
  AUTH_PATH_RE,
  classifyAuthPage,
  hasPlatformSessionCookie,
  isFacebookLoginUrl,
  normalizeParams,
} from './params.mjs';

export const id = 'social.fb_login';
export const version = '0.1.2';

const NAV_TIMEOUT_MAX = 45000;
const POLL_MS = 1800;
const CHALLENGE_POLL_MS = 1500;
const LOGIN_POPUP_WAIT_MS = 45000;

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}

function progress(ctx, percent, note) {
  try { ctx.progress(percent, note); } catch { /* ignore */ }
}

async function waitMs(ctx, ms) {
  try {
    await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
  }
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function goto(page, ctx, url, deadline, label) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    const message = error?.message ?? String(error);
    if (/ERR_ABORTED/i.test(message)) {
      await waitMs(ctx, 800);
      return;
    }
    throw new ctx.sdk.SkillError('page_load_timeout', `打开 ${label} 失败：${message}`);
  }
}

async function readState(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
        };
        return {
          url: location.href,
          title: document.title || '',
          bodyText: clean(document.body?.innerText || '').slice(0, 8000),
          hasLoginForm: Boolean(document.querySelector('input[name="email"], input[name="pass"], input#email, input#pass')),
          hasCaptchaDom: [...document.querySelectorAll(
            'iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare.com"], [data-testid*="captcha" i], #captcha',
          )].some(visible),
        };
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return { url: page.url(), title: '', bodyText: '', hasLoginForm: false, hasCaptchaDom: false };
  }
}

function loadStoredFacebookCredentials(options) {
  if (options.email && options.password) return { username: options.email, password: options.password, source: 'task_param' };
  const home = os.homedir();
  const files = [
    process.env.OPS_SITE_CREDENTIALS,
    path.join(process.env.OPS_HOME || path.join(home, '.ops'), 'secrets', 'sites.json'),
    path.join(home, '.ops', 'secrets', 'sites.json'),
  ].filter(Boolean);
  const wanted = (options.email || '').trim().toLowerCase();
  for (const file of files) {
    let parsed;
    try { parsed = JSON.parse(fsSync.readFileSync(file, 'utf8')); } catch { continue; }
    if (!parsed || typeof parsed !== 'object') continue;
    for (const key of ['facebook', 'facebook-main']) {
      const entry = parsed[key];
      if (!entry || typeof entry !== 'object') continue;
      const username = typeof entry.username === 'string' ? entry.username.trim() : '';
      const password = typeof entry.password === 'string' ? entry.password : '';
      if (!username || !password) continue;
      if (wanted && username.toLowerCase() !== wanted) continue;
      return { username, password: options.password || password, source: `sites.json[${key}]` };
    }
  }
  if (options.email && options.password) return { username: options.email, password: options.password, source: 'task_param' };
  return null;
}

async function sessionCookies(page) {
  try {
    return await page.context().cookies();
  } catch {
    return [];
  }
}

async function loggedInByCookie(page, platform, ctx) {
  const cookies = await sessionCookies(page);
  return hasPlatformSessionCookie(platform, cookies);
}

/** 在平台页面点击 Facebook 登录入口（优先真实鼠标点击，失败再 DOM click 兜底）。 */
async function clickFacebookLogin(page, platform, ctx) {
  const cfg = PLATFORMS[platform];
  let clicked = false;
  try {
    await ctx.sdk.abortable(
      page.getByText(cfg.facebookLoginText).last().click({ force: true, timeout: 8000, noWaitAfter: true }),
      ctx.signal,
    );
    clicked = true;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    const msg = String(error?.message ?? error);
    if (/Execution context was destroyed|navigat|Target closed|Popup/i.test(msg)) clicked = true;
    log(ctx, 'warn', `Playwright click Facebook login failed: ${msg.slice(0, 160)}`);
  }
  if (!clicked) {
    clicked = await ctx.sdk.abortable(
      page.evaluate(({ src, flags }) => {
        const re = new RegExp(src, flags);
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const els = [...document.querySelectorAll('button, a, [role="button"], div, span')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const t = clean(el.innerText);
            return t.length > 0 && t.length <= 60 && re.test(t);
          })
          .sort((a, b) => clean(a.innerText).length - clean(b.innerText).length);
        const target = els[0];
        if (!target) return false;
        const clickable = target.closest('button, a, [role="button"]') || target;
        clickable.click();
        return true;
      }, { src: cfg.facebookLoginText.source, flags: cfg.facebookLoginText.flags }),
      ctx.signal,
    );
  }
  if (!clicked) throw new ctx.sdk.SkillError('selector_timeout', `没有找到 ${platform} 的 Facebook 登录入口`);
}

async function findFacebookPage(context, deadline, ctx) {
  const until = Math.min(Date.now() + LOGIN_POPUP_WAIT_MS, deadline);
  while (Date.now() < until) {
    const pages = context.pages();
    const fb = pages.find((p) => isFacebookLoginUrl(p.url()));
    if (fb) return fb;
    await waitMs(ctx, 500);
  }
  return null;
}

async function fillFacebookLogin(fbPage, creds, ctx, platform) {
  try {
    const email = fbPage.locator('input[name="email"], input[type="text"]').first();
    const pass = fbPage.locator('input[name="pass"], input[type="password"]').first();
    if (!(await email.count()) || !(await pass.count())) return false;
    await ctx.sdk.abortable(email.fill(creds.username, { timeout: 15000 }), ctx.signal);
    await ctx.sdk.abortable(pass.fill(creds.password, { timeout: 15000 }), ctx.signal);
    await ctx.sdk.abortable(pass.press('Enter'), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('selector_timeout', `填写 Facebook 登录表单失败：${error?.message ?? error}`);
  }
  log(ctx, 'info', `已提交 Facebook 登录表单（来源 ${creds.source ?? 'credential'}）用于 ${platform}`);
  return true;
}

async function clickContinueAs(fbPage, ctx) {
  return ctx.sdk.abortable(
    fbPage.evaluate(() => {
      const re = /^(?:Continue as|Continue as |以.{1,30}继续|继续以.{1,30}身份|继续)$/i;
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const els = [...document.querySelectorAll('button, a, [role="button"], div')]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          return re.test(clean(el.innerText));
        })
        .sort((a, b) => clean(a.innerText).length - clean(b.innerText).length);
      const target = els[0];
      if (!target) return false;
      (target.closest('button, a, [role="button"]') || target).click();
      return true;
    }),
    ctx.signal,
  );
}

/** 有头模式下等待人工完成 2FA/验证码；返回 'cleared' | 'timeout'。 */
async function holdForHuman(fbPage, platformPage, ctx, options, platform, platformOrigin) {
  if (options.headless || options.verifySeconds <= 0) return 'timeout';
  const holdEnd = Date.now() + options.verifySeconds * 1000;
  log(ctx, 'warn', `检测到 Facebook 两步验证/验证码，保持 Chrome 窗口等待人工完成（最多 ${options.verifySeconds}s）`);
  try { await fbPage.bringToFront(); } catch { /* ignore */ }
  let lastNotice = Date.now();
  while (Date.now() < holdEnd) {
    await waitMs(ctx, CHALLENGE_POLL_MS);
    const fbState = await readState(fbPage, ctx);
    if (classifiedCleared(fbState)) return 'cleared';
    if (await loggedInByCookie(platformPage, platform, ctx)) return 'cleared';
    if (!platformPage.url().startsWith(platformOrigin) && platformPage.url() !== 'about:blank'
      && !AUTH_PATH_RE.test(platformPage.url())
      && await loggedInByCookie(platformPage, platform, ctx)) return 'cleared';
    if (Date.now() - lastNotice >= 10000) {
      lastNotice = Date.now();
      log(ctx, 'info', `等待人工完成 Facebook 验证（剩余 ${Math.ceil((holdEnd - Date.now()) / 1000)}s）...`);
    }
  }
  return 'timeout';
}

function classifiedCleared(state) {
  if (!state) return false;
  const kind = classifyAuthPage({ url: state.url, text: state.bodyText, hasCaptchaDom: state.hasCaptchaDom });
  return kind === null;
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    if (error instanceof InputError) throw new sdk.SkillError(error.code, error.message);
    throw error;
  }
  const cfg = PLATFORMS[options.platform];
  const platformOrigin = new URL(cfg.homeUrl).origin;
  const deadline = Date.now() + Math.max(1000, options.timeoutMs - 15000);

  const result = {
    skill: id,
    version,
    platform: options.platform,
    accountRef: options.accountRef,
    action: options.action,
    status: 'error',
    loggedIn: false,
    errorCode: null,
    message: null,
    url: null,
    checkedAt: new Date().toISOString(),
  };

  const profileDir = sdk.ensureProfileDir(options.accountRef);
  progress(ctx, 5, 'launching browser');
  const launchPromise = sdk.launchChrome({ profileDir, headless: options.headless }).then((late) => {
    if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
    return late;
  });
  let handle = null;
  try {
    try {
      handle = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }
    const context = handle.context;
    const page = handle.page ?? context.pages?.()[0] ?? await sdk.abortable(context.newPage(), signal);

    progress(ctx, 15, `打开 ${options.platform} 首页`);
    await goto(page, ctx, cfg.homeUrl, deadline, `${options.platform} 首页`);
    await waitMs(ctx, 2500);
    if (await loggedInByCookie(page, options.platform, ctx)) {
      result.status = 'logged_in';
      result.loggedIn = true;
      result.url = page.url();
      result.message = `${options.platform} profile 已登录`;
      return result;
    }

    if (options.action === 'check') {
      const state = await readState(page, ctx);
      result.url = state.url;
      if (cfg.loginWallText.test(state.bodyText)) {
        result.status = 'logged_out';
        result.message = `${options.platform} profile 未登录`;
      } else {
        result.status = 'logged_out';
        result.message = `${options.platform} profile 未检测到登录会话`;
      }
      return result;
    }

    progress(ctx, 30, `点击 ${options.platform} 的 Facebook 登录`);
    await goto(page, ctx, cfg.loginUrl, deadline, `${options.platform} 登录页`);
    await waitMs(ctx, 2500);
    if (await loggedInByCookie(page, options.platform, ctx)) {
      result.status = 'logged_in';
      result.loggedIn = true;
      result.url = page.url();
      result.message = `${options.platform} profile 已登录`;
      return result;
    }
    await clickFacebookLogin(page, options.platform, ctx);
    const fbPage = await findFacebookPage(context, deadline, ctx);
    if (!fbPage) {
      result.status = 'need_human';
      result.errorCode = 'selector_timeout';
      result.message = `点击 Facebook 登录后没有出现 Facebook 授权页面（url=${page.url()}）`;
      result.url = page.url();
      return result;
    }

    const creds = loadStoredFacebookCredentials(options);
    let filled = false;
    let challengeRound = 0;
    while (Date.now() < deadline) {
      await waitMs(ctx, POLL_MS);
      if (await loggedInByCookie(page, options.platform, ctx)) {
        result.status = 'logged_in';
        result.loggedIn = true;
        result.url = page.url();
        result.message = `已通过 Facebook 授权登录 ${options.platform}`;
        return result;
      }

      const pState = await readState(page, ctx);
      if (/accounts\/password\/reset/i.test(pState.url) && classifyAuthPage(pState) === 'no_linked_account') {
        result.status = 'need_human';
        result.errorCode = 'no_linked_account';
        result.url = pState.url;
        result.message = `该 Facebook 账号尚未注册/关联 ${options.platform} 账户（平台提示未找到账户）`;
        return result;
      }

      const pages = context.pages();
      const currentFb = pages.find((p) => isFacebookLoginUrl(p.url())) || null;
      if (!currentFb) continue;
      const fbState = await readState(currentFb, ctx);
      const kind = classifyAuthPage(fbState);
      if (kind === 'challenge') {
        challengeRound += 1;
        log(ctx, 'warn', `Facebook 验证挑战（第 ${challengeRound} 次）：${fbState.url}`);
        const hold = await holdForHuman(currentFb, page, ctx, options, options.platform, platformOrigin);
        if (hold === 'timeout') {
          result.status = 'need_human';
          result.errorCode = 'need_human';
          result.url = fbState.url;
          result.message = 'Facebook 两步验证/验证码需要人工完成';
          return result;
        }
        continue;
      }

      if (fbState.hasLoginForm && /login\.php|\/login\b/i.test(fbState.url) && !filled) {
        if (!creds) {
          result.status = 'need_human';
          result.errorCode = 'credentials_missing';
          result.url = fbState.url;
          result.message = '需要 Facebook 邮箱/密码，但 sites.json 与任务参数都没有提供';
          return result;
        }
        filled = await fillFacebookLogin(currentFb, creds, ctx, options.platform);
        continue;
      }

      // OAuth 授权页：Facebook would like to access your profile → Continue as ...
      if (/Continue as|would like to access|继续以|想要访问/i.test(fbState.bodyText)) {
        const clicked = await clickContinueAs(currentFb, ctx).catch(() => false);
        if (clicked) log(ctx, 'info', `已点击 Facebook OAuth 授权按钮`);
        continue;
      }
    }

    if (await loggedInByCookie(page, options.platform, ctx)) {
      result.status = 'logged_in';
      result.loggedIn = true;
      result.url = page.url();
      result.message = `已通过 Facebook 授权登录 ${options.platform}`;
      return result;
    }
    result.status = 'need_human';
    result.errorCode = 'page_load_timeout';
    result.url = page.url();
    result.message = `等待 ${options.platform} 登录流程完成超时`;
    return result;
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw error;
  } finally {
    try { await handle?.close?.(); } catch { /* ignore */ }
  }
}
