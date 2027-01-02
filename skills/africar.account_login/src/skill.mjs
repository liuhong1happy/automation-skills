// skill: africar.account_login@0.2.0
//
// AfriCar Group 20 个国家站 + CarYange（21 站）的登录自检与人工验证协作：
//   - 用每站自己的持久 Chrome profile（默认 africar-<site>）打开 dashboard 检查是否已登录；
//   - action=login 时未登录会用本机 ~/.ops/secrets/sites.json 的口令自动登录；
//   - 遇到 Cloudflare/Turnstile/验证码时，单站 + 有头模式会关闭本次浏览器，并用脱离
//     任务进程组的持久 Chrome 保留验证窗口；随后由人工/外部 AI 通过 system.remote_ui
//     observe/act 完成验证，再重跑 action=login 复核（runner 任务串行，不能在同一任务里等待）；
//   - 批量自检（site=all）不保留窗口，直接按站返回 logged_in / logged_out / need_human。

import { spawn, spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  InputError,
  LOGGED_IN_LINK_RE,
  LOGGED_IN_TEXT_RE,
  CAPTCHA_RE,
  CHALLENGE_MARKER_SELECTOR,
  buildRemoteUiHint,
  classifyAuthOutcome,
  loadStoredCredentials,
  normalizeParams,
  summarizeResults,
} from './lib.mjs';
import { getSiteConfig } from './sites.mjs';
import { solveTurnstile } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'africar.account_login';
export const version = '0.2.0';

const NAV_TIMEOUT_MAX = 45000;
const DASHBOARD_WAIT_MS = 12000;
const DASHBOARD_WAIT_HEADED_MS = 20000;
const FORM_WAIT_MS = 20000;
const SUBMIT_WAIT_MS = 25000;
const VERIFY_POLL_MS = 900;
const CHALLENGE_NOTICE_INTERVAL_MS = 10000;

let currentHeadless = true;

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function isSkillError(error) {
  return error?.name === 'SkillError';
}

function toSkillError(sdk, error) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  if (isSkillError(error)) return error;
  return error;
}

function log(ctx, level, message) {
  try {
    ctx.log?.(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress?.(pct, note);
  } catch {
    // 进度失败不影响主流程。
  }
}

async function sleep(ctx, ms) {
  try {
    await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
  }
}

function remainingMs(deadline, cap = NAV_TIMEOUT_MAX) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('deadline exceeded');
  return Math.max(1000, Math.min(left, cap));
}

async function looksLikeChallenge(page, sdk, signal) {
  try {
    const state = await sdk.abortable(
      page.evaluate(({ markerSelector, captchaSource }) => {
        const re = new RegExp(captchaSource, 'i');
        const visible = (el) => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };
        const markers = [...document.querySelectorAll(markerSelector)];
        const marker = markers.some(visible);
        const title = document.title || '';
        const text = (document.body?.innerText || '').slice(0, 1200);
        return { marker, matched: re.test(`${title} ${text}`) };
      }, { markerSelector: CHALLENGE_MARKER_SELECTOR, captchaSource: CAPTCHA_RE.source }),
      signal,
    );
    return Boolean(state.marker || state.matched);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    return false;
  }
}

async function navigate(page, url, ctx, deadline) {
  let response;
  try {
    response = await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: remainingMs(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    throw new ctx.sdk.SkillError('page_load_timeout', `navigation failed (${url}): ${error?.message ?? error}`);
  }
  if (response && typeof response.status === 'function') {
    const status = response.status();
    if (status === 429) throw new ctx.sdk.SkillError('rate_limited', `page returned HTTP 429: ${url}`);
    if (status >= 500) throw new ctx.sdk.SkillError('page_load_timeout', `page returned HTTP ${status}: ${url}`);
  }
  await sleep(ctx, 400);
}

async function readAuthState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(
      ({ logoutLinkSource, logoutTextSource, markerSelector, captchaSource }) => {
        const linkRe = new RegExp(logoutLinkSource, 'i');
        const textRe = new RegExp(logoutTextSource, 'i');
        const captchaRe = new RegExp(captchaSource, 'i');
        const visible = (el) => {
          if (!el) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };
        const anchors = [...document.querySelectorAll('a')];
        const signOutLink = anchors.some((a) => {
          const href = a.getAttribute('href') || '';
          const text = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
          return linkRe.test(href) || textRe.test(text);
        });
        const hasLoginForm = Boolean(
          document.querySelector('form#login_user')
            || document.querySelector('input[name="user[password]"]'),
        );
        const hasPasswordField = Boolean(document.querySelector('input[type="password"]'));
        const errorEls = [...document.querySelectorAll(
          '.alert, .flash, .error, .help-block, .invalid-feedback, .customErrorText, #error_explanation, .parsley-errors-list',
        )];
        const errorText = errorEls
          .map((el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .join(' | ')
          .slice(0, 800);
        const userEl = document.querySelector('.user-name, .profile-info h4');
        const username = userEl ? (userEl.innerText || userEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80) : null;
        const title = document.title || '';
        const bodyText = (document.body?.innerText || '').slice(0, 12000);
        const markerVisible = [...document.querySelectorAll(markerSelector)].some(visible);
        return {
          url: location.href,
          title,
          bodyText,
          errorText,
          signOutLink,
          hasLoginForm,
          hasPasswordField,
          username: username || null,
          challenge: markerVisible || captchaRe.test(`${title} ${bodyText.slice(0, 1200)}`),
        };
      },
      {
        logoutLinkSource: LOGGED_IN_LINK_RE.source,
        logoutTextSource: LOGGED_IN_TEXT_RE.source,
        markerSelector: CHALLENGE_MARKER_SELECTOR,
        captchaSource: CAPTCHA_RE.source,
      },
    ),
    ctx.signal,
  );
}

function classifyState(state) {
  const outcome = classifyAuthOutcome(state);
  if (outcome.kind === 'logged_out' && state?.errorText && state?.hasPasswordField) {
    const withErrors = classifyAuthOutcome({
      ...state,
      bodyText: `${state.bodyText}\n${state.errorText}`,
    });
    if (withErrors.kind !== 'logged_out') return withErrors;
  }
  return outcome;
}

/**
 * 等待人工通过 system.remote_ui 完成验证。
 * 只在单站 + 有头 + verifySeconds>0 时保持窗口；批量或 headless 直接返回未清除。
 */
async function holdForManualVerification(page, ctx, se, state) {
  if (!se.allowHold) return { cleared: false, reason: 'manual_hold_disabled' };
  if (!state.started) state.started = Date.now();
  if (!state.holdEnd) state.holdEnd = Math.min(se.deadline - 3000, Date.now() + se.verifySeconds * 1000);

  if (!state.prompted) {
    state.prompted = true;
    state.lastNotice = 0;
    const hint = buildRemoteUiHint({
      site: se.config.key,
      domain: se.config.domain,
      accountRef: se.accountRef,
      url: page.url(),
      step: 'cloudflare_or_captcha',
    });
    log(
      ctx,
      'warn',
      `${se.config.key}: 检测到 Cloudflare/验证码，保持 Chrome 在前台等待人工验证（最多 ${se.verifySeconds}s）；`
        + `请用 system.remote_ui observe 截图后 act 完成验证。账号 profile=${se.accountRef}，页面=${page.url()}`,
    );
    log(ctx, 'info', `remote_ui_hint=${JSON.stringify(hint)}`);
    try {
      await page.bringToFront();
    } catch {
      // 置前失败不影响等待。
    }
  }

  if (!state.autoAttempted) {
    state.autoAttempted = true;
    try {
      await solveTurnstile(ctx, page, { preClickDelayMs: 300 });
      await sleep(ctx, 1200);
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      log(ctx, 'warn', `Cloudflare 自动 OCR 点击失败，继续等待人工验证：${error?.message ?? error}`);
    }
  }
  while (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
    const now = Date.now();
    if (now >= state.holdEnd || now >= se.deadline) {
      return { cleared: false, reason: 'manual_verification_timeout' };
    }
    if (now - state.lastNotice >= CHALLENGE_NOTICE_INTERVAL_MS) {
      state.lastNotice = now;
      const left = Math.max(0, Math.ceil((state.holdEnd - now) / 1000));
      log(ctx, 'info', `${se.config.key}: 等待 system.remote_ui 人工验证通过（剩余 ${left}s）`);
    }
    await sleep(ctx, VERIFY_POLL_MS);
  }
  await sleep(ctx, 700);
  return { cleared: true };
}

/**
 * 轮询页面认证状态。
 * mode=dashboard: 用来检查是否已登录 / 是否被挑战 / 是否跳回登录页；
 * mode=login_form: 只等登录表单或已登录/挑战；
 * mode=submit: 等提交结果。
 */
async function pollAuth(page, ctx, se, mode, { maxWaitMs, challengeState = {} } = {}) {
  const budget = mode === 'submit'
    ? SUBMIT_WAIT_MS
    : mode === 'login_form'
      ? FORM_WAIT_MS
      : (currentHeadless ? DASHBOARD_WAIT_MS : DASHBOARD_WAIT_HEADED_MS);
  const end = Math.min(se.deadline, Date.now() + Math.min(maxWaitMs || budget, budget));
  let lastState = null;
  let lastOutcome = null;
  let sawFormAt = 0;

  while (Date.now() < end) {
    if (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
      const held = await holdForManualVerification(page, ctx, se, challengeState);
      if (!held.cleared) {
        try {
          lastState = await readAuthState(page, ctx);
        } catch {
          lastState = null;
        }
        return { kind: 'need_human', state: lastState, reason: held.reason };
      }
      continue;
    }

    try {
      lastState = await readAuthState(page, ctx);
      lastOutcome = classifyState(lastState);
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      await sleep(ctx, 600);
      continue;
    }

    if (lastOutcome.kind === 'need_human') {
      const held = await holdForManualVerification(page, ctx, se, challengeState);
      if (!held.cleared) return { kind: 'need_human', state: lastState, reason: held.reason };
      continue;
    }
    if (lastOutcome.kind === 'logged_in') return { kind: 'logged_in', state: lastState };
    if (lastOutcome.kind === 'login_failed') return { kind: 'login_failed', state: lastState };
    if (lastOutcome.kind === 'rate_limited') return { kind: 'rate_limited', state: lastState };

    if (mode === 'login_form') {
      if (lastState?.hasPasswordField || lastState?.hasLoginForm) {
        return { kind: 'form', state: lastState };
      }
    } else if (mode === 'dashboard') {
      // 未登录时 dashboard 会 302 到登录页（出现密码框）或停在匿名首页。
      if (lastState?.hasPasswordField || lastState?.hasLoginForm) {
        return { kind: 'logged_out', state: lastState };
      }
    } else if (mode === 'submit') {
      const hasForm = Boolean(lastState?.hasPasswordField || lastState?.hasLoginForm);
      if (hasForm) {
        if (!sawFormAt) sawFormAt = Date.now();
        // 登录失败提示可能稍后由前端/服务端渲染，给 1.8s 缓冲。
        if (lastState?.errorText && Date.now() - sawFormAt >= 1200) {
          return { kind: 'form_error', state: lastState };
        }
        if (Date.now() - sawFormAt >= 6000) {
          return { kind: 'form_error', state: lastState };
        }
      }
    }
    await sleep(ctx, 700);
  }

  if (mode === 'dashboard') {
    // 页面没有退出链接且没有登录表单时，仍然判定为未登录（匿名首页/超时）。
    return { kind: 'logged_out', state: lastState };
  }
  return {
    kind: mode === 'login_form' ? 'form_missing' : (lastOutcome?.kind === 'logged_out' ? 'form_error' : 'unknown'),
    state: lastState,
  };
}

function resultBase(params, config, accountRef) {
  return {
    site: config.key,
    domain: config.domain,
    accountRef,
    status: 'error',
    loggedIn: false,
    loginAttempted: false,
    username: null,
    challenge: false,
    url: null,
    errorCode: null,
    message: null,
    remoteUi: null,
  };
}

async function fillAndSubmitLogin(page, ctx, se, username, password) {
  const userSelector = 'form#login_user input[name="user[login]"], form#login_user input[name="user[email]"], #user_login, #user_email, input[type="email"]';
  const passSelector = 'form#login_user input[name="user[password]"], #user_password, input[type="password"]';
  const submitSelector = 'form#login_user input[type="submit"], form#login_user button[type="submit"], form:has(input[type="password"]) input[type="submit"], form:has(input[type="password"]) button[type="submit"]';

  await ctx.sdk.abortable(page.locator(userSelector).first().fill(username, { timeout: 15000 }), ctx.signal);
  await ctx.sdk.abortable(page.locator(passSelector).first().fill(password, { timeout: 15000 }), ctx.signal);
  // 勾选「记住我」，让 Devise remember_user_token 持久化会话。
  await ctx.sdk.abortable(
    page.evaluate(() => {
      const boxes = [...document.querySelectorAll(
        'form:has(input[type="password"]) input[type="checkbox"][name*="remember" i], form:has(input[type="password"]) input[type="checkbox"][id*="remember" i]',
      )];
      for (const el of boxes) {
        if (el.disabled || el.checked) continue;
        el.checked = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }),
    ctx.signal,
  );
  const nav = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null);
  await ctx.sdk.abortable(page.locator(submitSelector).first().click({ timeout: 8000 }), ctx.signal);
  await nav;
  await sleep(ctx, 600);
}


function discoverChromeForProfile(profileDir) {
  const ps = spawnSync('/bin/ps', ['ax', '-o', 'pid=,command='], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (ps.status !== 0 || !ps.stdout) return null;
  const needle = `--user-data-dir=${profileDir}`;
  for (const line of ps.stdout.split('\n')) {
    if (!line.includes(needle) || line.includes(' --type=')) continue;
    const m = line.match(/--remote-debugging-port=(\d+)/);
    if (!m) continue;
    const pidMatch = line.trim().match(/^(\d+)/);
    return { port: Number(m[1]), pid: pidMatch ? Number(pidMatch[1]) : null };
  }
  return null;
}

function killPersistentChrome(profileDir) {
  const found = discoverChromeForProfile(profileDir);
  if (!found?.pid) return false;
  try { process.kill(found.pid, 'SIGTERM'); } catch { return false; }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try { process.kill(found.pid, 0); } catch { return true; }
    // 忙等很短时间，确保下一次 launchChrome 不会撞上 profile 锁。
    const until = Date.now() + 100;
    while (Date.now() < until) { /* spin */ }
  }
  try { process.kill(found.pid, 'SIGKILL'); } catch { /* ignore */ }
  return true;
}

function freeTcpPort(start = 9560, end = 9620) {
  return new Promise((resolve) => {
    let port = start;
    const tryNext = () => {
      if (port >= end) { resolve(start); return; }
      const srv = net.createServer();
      srv.once('error', () => { port += 1; tryNext(); });
      srv.once('listening', () => {
        const p = port;
        srv.close(() => resolve(p));
      });
      srv.listen(port, '127.0.0.1');
    };
    tryNext();
  });
}

async function spawnPersistentChrome(profileDir, url, ctx) {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const port = await freeTcpPort();
  const uid = process.getuid?.() ?? 0;
  const helperPath = path.join(os.tmpdir(), `ops-africar-chrome-keeper-${uid}.cjs`);
  const logPath = path.join(os.tmpdir(), 'ops-africar-chrome-keeper.log');
  const source = `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [chrome, profileDir, port, url, logPath] = process.argv.slice(2);
const logFd = fs.openSync(logPath, 'a');
const args = [
  '--remote-debugging-port=' + port,
  '--user-data-dir=' + profileDir,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=Translate',
  '--disable-save-password-bubble',
  '--password-store=basic',
  '--window-size=1400,900',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  url || 'about:blank',
];
const child = spawn(chrome, args, { stdio: ['ignore', logFd, logFd] });
child.on('error', (e) => { try { fs.writeSync(logFd, 'spawn error: ' + (e && e.stack || e) + '\\n'); } catch {} process.exit(1); });
child.on('exit', (code, sig) => { try { fs.writeSync(logFd, 'chrome exit code=' + code + ' sig=' + sig + '\\n'); } catch {} process.exit(0); });
setInterval(() => {}, 1 << 30);
`;
  fsSync.writeFileSync(helperPath, source, { mode: 0o600 });
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fsSync.rmSync(path.join(profileDir, name), { force: true }); } catch { /* ignore */ }
  }
  const child = spawn(process.execPath, [helperPath, chrome, profileDir, String(port), url || 'about:blank', logPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  try { fsSync.appendFileSync(logPath, `spawn helper pid=${child.pid} port=${port} profile=${profileDir} urlLen=${(url || '').length}\n`); } catch { /* ignore */ }
  await sleep(ctx, 1500);
  log(ctx, 'info', `已保留有头 Chrome 窗口（pid ${child.pid}，CDP 端口 ${port}）供 system.remote_ui 人工验证`);
  return { port, helperPid: child.pid };
}

async function processSite(siteKey, params, ctx, deadline, isBatch) {
  const config = getSiteConfig(siteKey);
  const accountRef = (params.site !== 'all' && params.accountRef) || config.accountRef;
  // runner 任务串行：不在当前任务内等待人工验证，改为保留持久 Chrome 窗口交给 system.remote_ui。
  const se = { config, accountRef, deadline, verifySeconds: 0, allowHold: false };
  const result = resultBase(params, config, accountRef);
  const hintFor = (url, step) => buildRemoteUiHint({
    site: config.key,
    domain: config.domain,
    accountRef,
    url,
    step,
  });

  let launcher = null;
  try {
    let profileDir;
    try {
      profileDir = ctx.sdk.ensureProfileDir(accountRef);
    } catch (error) {
      throw new ctx.sdk.SkillError('browser_launch_failed', `failed to prepare profile dir: ${error?.message ?? error}`);
    }
    progress(ctx, isBatch ? 25 : 10, `launching ${config.key}`);
    try {
      if (killPersistentChrome(profileDir)) {
        log(ctx, 'info', `${config.key}: closed previous persistent Chrome window`);
        await sleep(ctx, 1200);
      }
    } catch { /* ignore */ }
    try {
      launcher = await ctx.sdk.launchChrome({ profileDir, headless: currentHeadless });
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      throw new ctx.sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }
    const page = launcher.page;

    // 1) 打开 dashboard 自检登录态（已登录会看到退出链接；未登录通常 302 到登录页）。
    progress(ctx, isBatch ? 45 : 25, `checking ${config.key} login`);
    await navigate(page, config.dashboardUrl, ctx, deadline);
    result.url = page.url();
    const dash = await pollAuth(page, ctx, se, 'dashboard', { maxWaitMs: currentHeadless ? DASHBOARD_WAIT_MS : DASHBOARD_WAIT_HEADED_MS });
    result.url = dash.state?.url || page.url();

    if (dash.kind === 'logged_in') {
      result.status = 'logged_in';
      result.loggedIn = true;
      result.username = dash.state?.username ?? null;
      result.message = 'dashboard 出现退出链接，登录态有效';
      return result;
    }
    if (dash.kind === 'need_human') {
      result.status = 'need_human';
      result.challenge = true;
      result.errorCode = 'need_human';
      result.remoteUi = hintFor(result.url, 'cloudflare_or_captcha');
      result.message = currentHeadless
        ? '自检时遇到 Cloudflare/验证码（headless）；请用 action=login、headless=false 并由 system.remote_ui 人工完成验证'
        : '等待人工通过 system.remote_ui 完成验证超时；请重跑并保持浏览器窗口';
      return result;
    }
    if (dash.kind === 'rate_limited') {
      result.status = 'rate_limited';
      result.errorCode = 'rate_limited';
      result.message = '站点返回限流提示';
      return result;
    }

    // 未登录
    if (params.action === 'check') {
      result.status = 'logged_out';
      result.loggedIn = false;
      result.message = 'profile 未登录（check 动作不会提交凭据）';
      return result;
    }
    if (!params.autoLogin) {
      result.status = 'logged_out';
      result.loggedIn = false;
      result.message = 'profile 未登录（autoLogin=false，未自动登录）';
      return result;
    }

    // 2) action=login：读取本机口令并登录。
    const stored = loadStoredCredentials({ site: config.key, email: params.email });
    const username = params.email || stored?.username || '';
    const password = params.password || stored?.password || '';
    if (!username || !password) {
      result.errorCode = 'missing_credentials';
      result.message = `没有 ${config.key} 的登录凭据：请传入 email/password，或在本机 ~/.ops/secrets/sites.json 写入该站/registration 条目`;
      return result;
    }

    progress(ctx, isBatch ? 60 : 40, `signing in ${config.key}`);
    await navigate(page, config.signInUrl, ctx, deadline);
    const formState = await pollAuth(page, ctx, se, 'login_form');
    if (formState.kind === 'logged_in') {
      result.status = 'logged_in';
      result.loggedIn = true;
      result.username = formState.state?.username ?? null;
      result.message = '登录页直接显示已登录';
      return result;
    }
    if (formState.kind === 'need_human') {
      result.status = 'need_human';
      result.challenge = true;
      result.errorCode = 'need_human';
      result.remoteUi = hintFor(formState.state?.url || page.url(), 'signin_captcha');
      result.message = '登录页被 Cloudflare/验证码拦截且等待人工超时';
      return result;
    }
    if (formState.kind !== 'form') {
      result.errorCode = 'page_load_timeout';
      result.message = `登录表单未出现（当前 ${formState.state?.url || page.url()}，标题 ${formState.state?.title || ''}）`;
      return result;
    }

    result.loginAttempted = true;
    try {
      await fillAndSubmitLogin(page, ctx, se, username, password);
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      result.errorCode = 'login_failed';
      result.message = `填写/提交登录表单失败：${error?.message ?? error}`;
      return result;
    }

    progress(ctx, isBatch ? 75 : 60, `verifying ${config.key} login`);
    const submitState = {};
    const after = await pollAuth(page, ctx, se, 'submit', { challengeState: submitState });
    result.url = after.state?.url || page.url();

    if (after.kind === 'logged_in') {
      // 再打开 dashboard 复核一次，避免 flash/缓存误判。
      await navigate(page, config.dashboardUrl, ctx, deadline);
      const verify = await pollAuth(page, ctx, se, 'dashboard', { maxWaitMs: 10000 });
      if (verify.kind === 'logged_in') {
        result.status = 'logged_in';
        result.loggedIn = true;
        result.username = verify.state?.username ?? after.state?.username ?? null;
        result.message = '自动登录成功并在 dashboard 复核通过';
        return result;
      }
      if (verify.kind === 'need_human') {
        result.status = 'need_human';
        result.challenge = true;
        result.errorCode = 'need_human';
        result.remoteUi = hintFor(verify.state?.url || page.url(), 'dashboard_captcha');
        result.message = '登录后 dashboard 出现验证挑战且等待人工超时';
        return result;
      }
      result.errorCode = 'login_not_verified';
      result.message = '登录提交后未能在 dashboard 确认退出链接';
      return result;
    }
    if (after.kind === 'need_human') {
      result.status = 'need_human';
      result.challenge = true;
      result.errorCode = 'need_human';
      result.remoteUi = hintFor(after.state?.url || page.url(), 'login_submit_captcha');
      result.message = '登录提交后出现 Cloudflare/验证码且等待人工超时';
      return result;
    }
    if (after.kind === 'login_failed' || after.kind === 'form_error') {
      const snippet = (after.state?.errorText || after.state?.bodyText || '').replace(/\s+/g, ' ').slice(0, 240);
      result.errorCode = 'login_failed';
      result.message = `登录失败：${snippet || '邮箱或口令错误'}`;
      return result;
    }
    if (after.kind === 'rate_limited') {
      result.errorCode = 'rate_limited';
      result.status = 'rate_limited';
      result.message = '登录提交触发限流';
      return result;
    }
    result.errorCode = 'login_not_verified';
    result.message = `登录提交后状态未识别（当前 ${result.url}）`;
    return result;
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    if (isSkillError(error)) {
      result.errorCode = error.code;
      result.message = error.message;
      return result;
    }
    result.errorCode = 'check_failed';
    result.message = error?.message ?? String(error);
    return result;
  } finally {
    try {
      await launcher?.close?.();
    } catch {
      // 关闭失败不影响结果。
    }
  }
}

function buildResponse(params, results, checkedAt) {
  const summary = summarizeResults(results);
  const single = params.site !== 'all';
  const only = single ? results[0] : null;
  return {
    action: params.action,
    site: params.site,
    scope: single ? 'single' : 'all',
    checkedAt,
    ...summary,
    results,
    ...(only ? {
      domain: only.domain,
      accountRef: only.accountRef,
      loggedIn: only.loggedIn,
      loginAttempted: only.loginAttempted,
      username: only.username,
      errorCode: only.errorCode,
      message: only.message,
      remoteUi: only.remoteUi,
    } : {}),
  };
}

async function run(params, ctx) {
  const { sdk } = ctx;
  currentHeadless = params.headless;
  const deadline = Date.now() + params.timeoutMs;
  const checkedAt = new Date().toISOString();
  const isBatch = params.site === 'all';
  const results = [];

  for (let i = 0; i < params.sites.length; i += 1) {
    const key = params.sites[i];
    if (Date.now() >= deadline - 3000) {
      const config = getSiteConfig(key);
      results.push({
        ...resultBase(params, config, config.accountRef),
        errorCode: 'timeout',
        message: '整体执行预算耗尽，未检查该站点',
      });
      continue;
    }
    if (isBatch) {
      log(ctx, 'info', `[${i + 1}/${params.sites.length}] checking ${key}`);
      progress(ctx, Math.round((i / params.sites.length) * 100), `checking ${key}`);
    }
    // 批量模式下不允许任何单站长等待人工；遇到挑战直接记录 need_human 继续下一站。
    const result = await processSite(key, params, ctx, deadline, isBatch);
    if (!isBatch && result.status === 'need_human' && params.leaveOpen && !params.headless) {
      try {
        const pdir = sdk.ensureProfileDir(result.accountRef);
        const config = getSiteConfig(key);
        const url = result.url || config.dashboardUrl;
        const spawned = await spawnPersistentChrome(pdir, url, ctx);
        result.persistentChrome = { port: spawned.port, profileDir: pdir };
        result.remoteUi = buildRemoteUiHint({
          site: result.site,
          domain: result.domain,
          accountRef: result.accountRef,
          url,
          step: 'cloudflare_or_captcha',
        });
        result.message = '已保留有头 Chrome 窗口等待验证；请用 system.remote_ui observe/act 完成验证后，重新执行 action=login 复核';
      } catch (error) {
        result.persistentChromeError = String(error?.message ?? error);
        log(ctx, 'warn', `${key}: spawn persistent chrome failed: ${error?.message ?? error}`);
      }
    }
    results.push(result);
    if (isBatch) {
      log(ctx, 'info', `${key}: status=${result.status}${result.errorCode ? ` error=${result.errorCode}` : ''}`);
    }
  }

  const response = buildResponse(params, results, checkedAt);

  if (!isBatch) {
    const only = results[0];
    if (only.status === 'need_human' || only.status === 'rate_limited' || (only.errorCode && !only.loggedIn)) {
      const code = only.errorCode || only.status || 'check_failed';
      const err = new sdk.SkillError(code, only.message || `${params.site} ${only.status}`);
      err.result = response;
      throw err;
    }
  }

  progress(ctx, 100, 'done');
  return response;
}

export async function execute({ params, ctx }) {
  let normalized;
  try {
    normalized = normalizeParams(params);
  } catch (error) {
    throw toSkillError(ctx.sdk, error);
  }
  try {
    return await run(normalized, ctx);
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    const mapped = toSkillError(ctx.sdk, error);
    if (mapped === error && !isSkillError(error) && !isAbort(ctx.sdk, error)) {
      const wrapped = new ctx.sdk.SkillError('check_failed', error?.message ?? String(error));
      throw wrapped;
    }
    throw mapped;
  }
}
