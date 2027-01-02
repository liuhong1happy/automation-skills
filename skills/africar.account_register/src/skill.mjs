// skill: africar.account_register@0.3.1
//
// 在 AfriCar Group 16 个左舵国家站上自动注册账号并确认登录态：
//   - 注册表单位于 /<lang>/users/sign_up?type=email（Devise form#new_user）；
//   - 用该站自己的持久 Chrome profile（默认 africar-<site>）提交姓名/邮箱/电话/
//     密码/条款；
//   - 站点通常注册即登录（302 到 /<lang>/dashboard，无需邮箱激活）；如果某个站
//     提示需要邮箱确认，skill 会用 gmail-main 持久 profile 的 Gmail 网页登录态
//     读取确认邮件并打开激活链接/填验证码；
//   - 邮箱已注册时自动用本机口令登录（幂等，不报错）；
//   - 遇到 Cloudflare/Turnstile 时关闭本次浏览器，保留脱离任务进程组的持久 Chrome
//     窗口并返回 need_human；用 system.remote_ui 完成验证后重跑（runner 任务串行）；
//   - 密码只从本机 ~/.ops/secrets/sites.json 读取，不进任务参数、不写日志/结果。
//
// 错误码：invalid_params / missing_credentials / browser_launch_failed /
//         url_not_allowed / page_load_timeout / need_human / rate_limited /
//         email_taken / login_failed / login_not_verified /
//         email_confirmation_required / activation_email_not_found /
//         activation_failed / gmail_not_logged_in / gmail_read_failed /
//         registration_failed。

import { spawn, spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  InputError,
  LOGGED_IN_LINK_RE,
  LOGGED_IN_TEXT_RE,
  LOGIN_FAILED_RE,
  buildRemoteUiHint,
  classifyAuthOutcome,
  loadRegistrationCredentials,
  maskEmail,
  normalizeParams,
} from './lib.mjs';
import { waitForActivationEmail } from './gmail.mjs';
import { solveTurnstile } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'africar.account_register';
export const version = '0.3.1';

const NAV_TIMEOUT_MAX = 45000;
const FORM_WAIT_MS = 25000;
// 有头模式第一次遇到 Cloudflare 时需要人工在窗口里点一次验证（clearance 会留在
// profile 里，之后自动通过），所以要留足等待时间。
const HEADED_FORM_WAIT_MS = 60000;
const CHALLENGE_GRACE_HEADLESS_MS = 10000;
const CHALLENGE_GRACE_HEADED_MS = 12000;
const CHALLENGE_NOTICE_INTERVAL_MS = 10000;
const SUBMIT_WAIT_MS = 25000;
const LOGIN_WAIT_MS = 20000;

// 单次 skill 运行一个进程，用来让 settleChallenge 知道当前是 headed 还是 headless。
let currentHeadless = true;

const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|attention required|vérification|verificação|正在进行安全验证|请稍候…|正在验证|安全验证/i;
const CHALLENGE_MARKER_SELECTOR = '#challenge-form, #challenge-running, #challenge-stage, .cf-browser-verification, #cf-please-wait, #cf-chl-widget-aflvg_response';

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
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

function remainingMs(deadline, cap = NAV_TIMEOUT_MAX) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('deadline exceeded');
  return Math.max(1000, Math.min(left, cap));
}

async function looksLikeChallenge(page, sdk, signal) {
  try {
    const state = await sdk.abortable(
      page.evaluate((markerSelector) => ({
        title: document.title || '',
        marker: Boolean(document.querySelector(markerSelector)),
        text: (document.body?.innerText || '').slice(0, 600),
      }), CHALLENGE_MARKER_SELECTOR),
      signal,
    );
    if (state.marker) return true;
    return CHALLENGE_RE.test(`${state.title} ${state.text}`);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    return false;
  }
}

async function settleChallenge(page, ctx, { deadline, state }) {
  // 挑战页的 title/body 会短暂闪断（Cloudflare 自己跳转），looksLikeChallenge
  // 可能某一轮返回 false 让外层重新进入函数；把计时放在调用方传入的 state 里
  // 持久化，避免每次重入都从 0 开始。
  //
  // Cloudflare Turnstile 不接受脚本模拟点击（实测 CDP mouse click 无效或反复
  // 重试）；正确做法和人工操作一致：打开有头 Chrome 窗口，由操作人手动点一次
  // 验证框；通过后 Cloudflare 的 cf_clearance 会持久化在 profile 里，后续任务/
  // 重跑不再出现验证页。headless 模式不弹窗，直接交回 need_human。
  const st = state && typeof state === 'object' ? state : {};
  if (!st.started) st.started = Date.now();
  const grace = currentHeadless ? CHALLENGE_GRACE_HEADLESS_MS : CHALLENGE_GRACE_HEADED_MS;

  if (!st.prompted) {
    st.prompted = true;
    st.lastNotice = 0;
    if (currentHeadless) {
      log(ctx, 'warn', 'cloudflare challenge present (headless); manual click is required once');
    } else {
      log(
        ctx,
        'warn',
        'Cloudflare 验证：先等待自动通过（最多 12 秒）；未通过会保留持久 Chrome 窗口供 system.remote_ui 人工验证',
      );
      try {
        await page.bringToFront();
      } catch {
        // 置前失败不影响等待人工点击。
      }
    }
  }

  if (!currentHeadless && !st.autoAttempted) {
    st.autoAttempted = true;
    try {
      await solveTurnstile(ctx, page, { preClickDelayMs: 300 });
      await ctx.sdk.abortable(ctx.sdk.sleep(1500), ctx.signal);
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      log(ctx, 'warn', `Cloudflare 自动 OCR 点击失败，回退等待人工验证：${error?.message ?? error}`);
    }
  }
  while (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
    const elapsed = Date.now() - st.started;
    if (elapsed >= grace || Date.now() >= deadline) {
      const err = new ctx.sdk.SkillError(
        'need_human',
        currentHeadless
          ? 'Cloudflare 验证未通过（headless）；请改用 headless=false 打开窗口，由 system.remote_ui 人工验证后重跑'
          : `Cloudflare/Turnstile 验证未自动通过（${Math.round(grace / 1000)} 秒）；`
            + '已关闭本次浏览器，请用 system.remote_ui 在保留的 Chrome 窗口里点击验证框，然后重跑本 skill',
      );
      try { err.challengeUrl = page.url(); } catch { err.challengeUrl = null; }
      throw err;
    }
    if (!currentHeadless && Date.now() - st.lastNotice >= CHALLENGE_NOTICE_INTERVAL_MS) {
      st.lastNotice = Date.now();
      log(ctx, 'info', `等待 Cloudflare 自动验证（已等待 ${Math.round(elapsed / 1000)}s）...`);
    }
    await ctx.sdk.abortable(ctx.sdk.sleep(800), ctx.signal);
  }
}

async function navigate(page, url, ctx, deadline) {
  let response;
  try {
    response = await ctx.sdk.abortable(
      page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: remainingMs(deadline),
      }),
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
  await ctx.sdk.abortable(ctx.sdk.sleep(400), ctx.signal);
}

async function readAuthState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(
      ({ logoutLinkSource, logoutTextSource }) => {
        const linkRe = new RegExp(logoutLinkSource, 'i');
        const textRe = new RegExp(logoutTextSource, 'i');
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
        return {
          url: location.href,
          title: document.title || '',
          bodyText: (document.body?.innerText || '').slice(0, 12000),
          errorText,
          signOutLink,
          hasLoginForm,
          hasPasswordField,
          username: username || null,
        };
      },
      {
        logoutLinkSource: LOGGED_IN_LINK_RE.source,
        logoutTextSource: LOGGED_IN_TEXT_RE.source,
      },
    ),
    ctx.signal,
  );
}

function classifyState(state) {
  const outcome = classifyAuthOutcome(state);
  // 表单校验错误提示也参与邮箱已占用/确认邮件判定。
  if (outcome.kind === 'form_error' && state?.errorText) {
    const withErrors = classifyAuthOutcome({
      ...state,
      bodyText: `${state.bodyText}\n${state.errorText}`,
    });
    if (withErrors.kind !== 'form_error') return withErrors;
  }
  return outcome;
}

async function waitForSignupForm(page, ctx, deadline) {
  const budget = currentHeadless ? FORM_WAIT_MS : HEADED_FORM_WAIT_MS;
  const end = Math.min(deadline, Date.now() + budget);
  const challengeState = {};
  while (Date.now() < end) {
    if (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
      await settleChallenge(page, ctx, { deadline, state: challengeState });
      continue;
    }
    let probe;
    try {
      probe = await ctx.sdk.abortable(
        page.evaluate(() => {
          const hasForm = Boolean(
            document.querySelector('input[name="user[email]"]')
              || document.querySelector('form#new_user')
          );
          const hasPassword = Boolean(document.querySelector('input[type="password"]'));
          const signOut = [...document.querySelectorAll('a[href]')].some((a) => {
            const href = a.getAttribute('href') || '';
            const text = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
            return /sign_out|logout|log_out|deconnexion|deconnexion/i.test(href)
              || /^(?:log out|logout|sign out|退出|déconnexion|deconnexion|se déconnecter)$/i.test(text);
          });
          return { hasForm, hasPassword, signOut };
        }),
        ctx.signal,
      );
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      probe = null;
    }
    if (probe?.hasForm) return 'form';
    if (probe?.signOut && !probe.hasPassword) return 'logged_in';
    await sleep(ctx, 500);
  }
  if (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
    await settleChallenge(page, ctx, { deadline, state: challengeState });
  }
  return false;
}

async function waitForLoginForm(page, ctx, deadline) {
  const budget = currentHeadless ? FORM_WAIT_MS : HEADED_FORM_WAIT_MS;
  const end = Math.min(deadline, Date.now() + budget);
  const challengeState = {};
  while (Date.now() < end) {
    if (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
      await settleChallenge(page, ctx, { deadline, state: challengeState });
      continue;
    }
    try {
      if (await page.locator('input[type="password"], form#login_user').first().count() > 0) return true;
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
    }
    await sleep(ctx, 500);
  }
  if (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
    await settleChallenge(page, ctx, { deadline, state: challengeState });
  }
  return false;
}

async function waitForAuthOutcome(page, ctx, deadline) {
  const end = Math.min(deadline, Date.now() + SUBMIT_WAIT_MS);
  let lastState = null;
  let lastOutcome = null;
  const challengeState = {};
  while (Date.now() < end) {
    if (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
      await settleChallenge(page, ctx, { deadline, state: challengeState });
      continue;
    }
    try {
      lastState = await readAuthState(page, ctx);
      lastOutcome = classifyState(lastState);
      if (lastOutcome.kind === 'logged_in'
        || lastOutcome.kind === 'email_taken'
        || lastOutcome.kind === 'confirmation_required'
        || lastOutcome.kind === 'login_failed'
        || lastOutcome.kind === 'rate_limited') {
        return { state: lastState, outcome: lastOutcome };
      }
      // 表单错误页是服务端渲染的稳定结果，不必等到超时。
      if (lastOutcome.kind === 'form_error' && Date.now() > end - SUBMIT_WAIT_MS + 1500) {
        return { state: lastState, outcome: lastOutcome };
      }
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
    }
    await sleep(ctx, 700);
  }
  return { state: lastState, outcome: lastOutcome ?? { kind: 'unknown', message: 'no outcome detected' } };
}

async function checkLoggedIn(page, ctx, deadline) {
  const end = Math.min(deadline, Date.now() + LOGIN_WAIT_MS);
  while (Date.now() < end) {
    try {
      const state = await readAuthState(page, ctx);
      const outcome = classifyState(state);
      if (outcome.kind === 'logged_in') return { loggedIn: true, state };
      if (outcome.kind === 'login_failed') return { loggedIn: false, state, outcome };
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
    }
    await sleep(ctx, 700);
  }
  return { loggedIn: false, state: null, outcome: null };
}

/**
 * 用本机保存的口令在登录页登录一次（含勾选「记住我」）。
 * 不打印、不返回密码；失败返回 false，由调用方抛明确错误。
 */
async function loginWithStoredCredentials(page, ctx, config, creds, deadline) {
  progress(ctx, 75, 'signing in');
  await navigate(page, config.signInUrl, ctx, deadline);
  await waitForLoginForm(page, ctx, deadline);

  let before = null;
  try {
    before = await readAuthState(page, ctx);
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
  }
  if (before && classifyState(before).kind === 'logged_in') return { ok: true, state: before };

  const userSelector = 'form#login_user input[name="user[login]"], form#login_user input[name="user[email]"], #user_login, #user_email, input[type="email"]';
  const passSelector = 'form#login_user input[name="user[password]"], #user_password, input[type="password"]';
  const submitSelector = 'form#login_user input[type="submit"], form#login_user button[type="submit"], form:has(input[type="password"]) input[type="submit"], form:has(input[type="password"]) button[type="submit"]';

  try {
    await ctx.sdk.abortable(page.locator(userSelector).first().fill(creds.username, { timeout: 15000 }), ctx.signal);
    await ctx.sdk.abortable(page.locator(passSelector).first().fill(creds.password, { timeout: 15000 }), ctx.signal);
    // 勾选「记住我」，让登录态持久（Devise remember_user_token）。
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
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    return { ok: false, reason: 'login_form_failed' };
  }

  const checked = await checkLoggedIn(page, ctx, deadline);
  if (checked.loggedIn) return { ok: true, state: checked.state };
  return { ok: false, reason: checked.outcome?.kind === 'login_failed' ? 'invalid_credentials' : 'login_not_confirmed' };
}

async function verifyLoggedInOrLogin(page, ctx, params, creds, deadline, warnings) {
  await navigate(page, params.config.dashboardUrl, ctx, deadline);
  await sleep(ctx, 800);
  let state = null;
  try {
    state = await readAuthState(page, ctx);
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
  }
  if (state && classifyState(state).kind === 'logged_in') {
    return { loggedIn: true, username: state.username ?? null, loginAttempted: false };
  }
  const login = await loginWithStoredCredentials(page, ctx, params.config, creds, deadline);
  if (!login.ok) {
    throw new ctx.sdk.SkillError(
      'login_failed',
      `注册后自动登录 ${params.site} 失败（${login.reason}）；请检查 ~/.ops/secrets/sites.json 中 ${params.site} 或 registration 的凭据`,
    );
  }
  await navigate(page, params.config.dashboardUrl, ctx, deadline);
  const checked = await checkLoggedIn(page, ctx, deadline);
  if (!checked.loggedIn) {
    throw new ctx.sdk.SkillError(
      'login_not_verified',
      `自动登录 ${params.site} 后未在 dashboard 看到退出链接；请人工确认 profile ${params.accountRef}`,
    );
  }
  warnings.push('logged in via stored credentials after registration');
  return { loggedIn: true, username: checked.state?.username ?? login.state?.username ?? null, loginAttempted: true };
}

async function fillSignupForm(page, ctx, params, password) {
  progress(ctx, 45, 'filling signup form');
  const fillBy = async (selectors, value, label) => {
    for (const selector of selectors) {
      const loc = page.locator(selector).first();
      let count = 0;
      try {
        count = await loc.count();
      } catch (error) {
        if (isAbort(ctx.sdk, error)) throw error;
        continue;
      }
      if (count === 0) continue;
      await ctx.sdk.abortable(loc.fill(value, { timeout: 15000 }), ctx.signal);
      return selector;
    }
    throw new ctx.sdk.SkillError('registration_failed', `signup field not found: ${label}`);
  };

  await fillBy(['#user_name', 'input[name="user[name]"]'], params.name, 'name');
  await fillBy(['#user_email', 'input[name="user[email]"]'], params.email, 'email');
  if (params.phone) {
    await fillBy(['#user_phone', 'input[name="user[phone]"]'], params.phone, 'phone').catch(() => null);
  }
  await fillBy(['#user_password', 'input[name="user[password]"]'], password, 'password');
  await fillBy(
    ['#user_password_confirmation', 'input[name="user[password_confirmation]"]'],
    password,
    'password_confirmation',
  );

  const checked = await ctx.sdk.abortable(
    page.evaluate((newsletter) => {
      const setBox = (selector, value) => {
        const el = document.querySelector(selector);
        if (!el) return false;
        if (Boolean(el.checked) !== value) {
          el.checked = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return Boolean(el.checked);
      };
      return {
        terms: setBox('input[type="checkbox"][name="user[terms]"], #user_terms', true),
        newsletter: setBox('input[type="checkbox"][name="user[newsletter]"], #user_newsletter', newsletter),
      };
    }, params.newsletter),
    ctx.signal,
  );
  if (!checked.terms) {
    throw new ctx.sdk.SkillError('registration_failed', 'signup terms checkbox not found');
  }
}

async function submitSignup(page, ctx) {
  progress(ctx, 60, 'submitting registration');
  const submitSelectors = [
    'form#new_user input[type="submit"]',
    'form#new_user button[type="submit"]',
    'form:has(input[name="user[password_confirmation]"]) input[type="submit"]',
    'input[type="submit"][value="S\'inscrire"]',
  ];
  for (const selector of submitSelectors) {
    const loc = page.locator(selector).first();
    let count = 0;
    try {
      count = await loc.count();
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      continue;
    }
    if (count === 0) continue;
    const nav = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
    try {
      await ctx.sdk.abortable(loc.click({ timeout: 10000 }), ctx.signal);
    } catch (error) {
      if (isAbort(ctx.sdk, error)) throw error;
      continue;
    }
    await nav;
    await sleep(ctx, 800);
    return true;
  }
  throw new ctx.sdk.SkillError('registration_failed', 'signup submit button not found');
}

async function waitForAnyForm(page, ctx, deadline, selectors) {
  const budget = currentHeadless ? FORM_WAIT_MS : HEADED_FORM_WAIT_MS;
  const end = Math.min(deadline, Date.now() + budget);
  const challengeState = {};
  while (Date.now() < end) {
    if (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
      await settleChallenge(page, ctx, { deadline, state: challengeState });
      continue;
    }
    for (const selector of selectors) {
      try {
        if (await page.locator(selector).first().count() > 0) return true;
      } catch (error) {
        if (isAbort(ctx.sdk, error)) throw error;
      }
    }
    await sleep(ctx, 500);
  }
  if (await looksLikeChallenge(page, ctx.sdk, ctx.signal)) {
    await settleChallenge(page, ctx, { deadline, state: challengeState });
  }
  return false;
}

/**
 * 邮箱已被站点占用但本机口令登录失败（例如历史上游客投稿自动建的号没有密码）：
 * 走 Devise 忘记密码流程 + Gmail 网页 profile 读重置邮件，把口令重设为
 * ~/.ops/secrets/sites.json 里的口令，再登录。密码只写进表单，不打印。
 */
async function resetPasswordViaEmail(page, ctx, params, creds, deadline, warnings) {
  progress(ctx, 72, 'requesting password reset');
  await navigate(page, params.config.passwordResetUrl, ctx, deadline);
  const formReady = await waitForAnyForm(page, ctx, deadline, [
    'input[name="user[email]"]', '#user_email', 'form#new_user', 'input[type="email"]',
  ]);
  if (!formReady) return { ok: false, reason: 'reset_form_missing' };

  try {
    const resetForm = page.locator('form:has(input[name="user[email]"]), form:has(#user_email)').first();
    const hasResetForm = (await resetForm.count().catch(() => 0)) > 0;
    const emailInput = hasResetForm
      ? resetForm.locator('input[name="user[email]"], #user_email').first()
      : page.locator('input[name="user[email]"], #user_email, input[type="email"]').first();
    await ctx.sdk.abortable(emailInput.fill(creds.username, { timeout: 15000 }), ctx.signal);
    const submit = hasResetForm
      ? resetForm.locator('input[type="submit"], button[type="submit"]').first()
      : page.locator('form input[type="submit"], form button[type="submit"]').first();
    const nav = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null);
    await ctx.sdk.abortable(submit.click({ timeout: 8000 }), ctx.signal);
    await nav;
    await sleep(ctx, 800);
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    return { ok: false, reason: 'reset_form_submit_failed' };
  }

  progress(ctx, 76, 'waiting for password reset email');
  let gmailProfileDir;
  try {
    gmailProfileDir = ctx.sdk.ensureProfileDir(params.gmailProfile);
  } catch (error) {
    return { ok: false, reason: 'gmail_profile_unavailable' };
  }
  const waitMs = Math.max(
    5000,
    Math.min(params.activationTimeoutSec * 1000, deadline - Date.now() - 15000),
  );
  let mail;
  try {
    mail = await waitForActivationEmail({
      sdk: ctx.sdk,
      signal: ctx.signal,
      ctx,
      profileDir: gmailProfileDir,
      config: params.config,
      timeoutMs: waitMs,
    });
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    return { ok: false, reason: `reset_email_read_failed:${error?.message ?? error}` };
  }
  if (!mail) return { ok: false, reason: 'reset_email_not_found' };
  if (!mail.link) return { ok: false, reason: 'reset_link_not_found' };
  log(ctx, 'info', `password reset email found: subject=${JSON.stringify(mail.subject)}`);

  progress(ctx, 82, 'setting new password from reset email');
  await navigate(page, mail.link, ctx, deadline);
  const passwordForm = await waitForAnyForm(page, ctx, deadline, [
    'input[name="user[password]"]', '#user_password', 'input[type="password"]',
  ]);
  if (!passwordForm) return { ok: false, reason: 'reset_password_form_missing' };

  try {
    const passwordForm = page.locator('form:has(input[name="user[password]"]), form:has(#user_password)').first();
    const hasPasswordForm = (await passwordForm.count().catch(() => 0)) > 0;
    const scope = hasPasswordForm ? passwordForm : page;
    const passwordInput = scope.locator('input[name="user[password]"], #user_password, input[type="password"]').first();
    await ctx.sdk.abortable(passwordInput.fill(creds.password, { timeout: 15000 }), ctx.signal);
    const confirmInput = scope.locator('input[name="user[password_confirmation]"], #user_password_confirmation').first();
    const confirmCount = await confirmInput.count().catch(() => 0);
    if (confirmCount > 0) {
      await ctx.sdk.abortable(confirmInput.fill(creds.password, { timeout: 15000 }), ctx.signal);
    }
    const submit = scope.locator('input[type="submit"], button[type="submit"]').first();
    const nav = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null);
    await ctx.sdk.abortable(submit.click({ timeout: 8000 }), ctx.signal);
    await nav;
    await sleep(ctx, 800);
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    return { ok: false, reason: 'reset_password_submit_failed' };
  }

  let state = null;
  try {
    state = await readAuthState(page, ctx);
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
  }
  if (state && classifyState(state).kind === 'logged_in') {
    warnings.push('password reset via Gmail email');
    return { ok: true, username: state.username ?? null };
  }
  const login = await loginWithStoredCredentials(page, ctx, params.config, creds, deadline);
  if (!login.ok) return { ok: false, reason: `login_after_reset_${login.reason}` };
  await navigate(page, params.config.dashboardUrl, ctx, deadline);
  const checked = await checkLoggedIn(page, ctx, deadline);
  if (!checked.loggedIn) return { ok: false, reason: 'login_not_verified_after_reset' };
  warnings.push('password reset via Gmail email');
  return { ok: true, username: checked.state?.username ?? login.state?.username ?? null };
}

async function activateFromEmail(page, ctx, params, deadline, warnings) {
  if (!params.autoActivate) {
    throw new ctx.sdk.SkillError(
      'email_confirmation_required',
      `${params.site} 注册后要求邮箱确认；请开启 autoActivate 并确保 gmailProfile 已登录 Gmail`,
    );
  }
  progress(ctx, 68, 'waiting for activation email');
  let gmailProfileDir;
  try {
    gmailProfileDir = ctx.sdk.ensureProfileDir(params.gmailProfile);
  } catch (error) {
    throw new ctx.sdk.SkillError('browser_launch_failed', `failed to prepare gmail profile dir: ${error?.message ?? error}`);
  }
  const waitMs = Math.max(
    5000,
    Math.min(params.activationTimeoutSec * 1000, deadline - Date.now() - 15000),
  );
  const email = await waitForActivationEmail({
    sdk: ctx.sdk,
    signal: ctx.signal,
    ctx,
    profileDir: gmailProfileDir,
    config: params.config,
    timeoutMs: waitMs,
  });
  if (!email) {
    throw new ctx.sdk.SkillError(
      'activation_email_not_found',
      `注册已提交，但 ${Math.round(waitMs / 1000)} 秒内未在 Gmail（profile ${params.gmailProfile}）找到 ${params.site} 的激活邮件；请人工检查收件箱/垃圾箱`,
    );
  }
  log(ctx, 'info', `activation email found: subject=${JSON.stringify(email.subject)}`);

  if (email.link) {
    progress(ctx, 80, 'opening activation link');
    await navigate(page, email.link, ctx, deadline);
    await sleep(ctx, 1000);
    const state = await readAuthState(page, ctx);
    const outcome = classifyState(state);
    if (outcome.kind === 'logged_in') {
      return { required: true, used: true, emailFound: true, activated: true, via: 'link' };
    }
    if (outcome.kind === 'confirmation_required') {
      // 部分站点确认后跳到登录页/提示页，再登录一次即可。
      warnings.push('activation link opened; login required afterwards');
    } else if (outcome.kind === 'need_human') {
      throw new ctx.sdk.SkillError('need_human', '激活链接打开后出现验证挑战，请人工完成');
    }
    return { required: true, used: true, emailFound: true, activated: true, via: 'link' };
  }

  if (email.code) {
    // 验证码路径：在注册/登录页找验证码输入框填入；找不到就交给人工。
    const codeSelectors = [
      'input[name*="code" i]', 'input[name*="otp" i]', 'input[name*="token" i]',
      'input[id*="code" i]', 'input[placeholder*="code" i]', 'input[placeholder*="vérification" i]',
    ];
    for (const selector of codeSelectors) {
      const loc = page.locator(selector).first();
      if (await loc.count().catch(() => 0) > 0) {
        await ctx.sdk.abortable(loc.fill(email.code, { timeout: 8000 }), ctx.signal);
        warnings.push('activation code filled into page');
        return { required: true, used: true, emailFound: true, activated: false, via: 'code' };
      }
    }
    throw new ctx.sdk.SkillError(
      'activation_failed',
      '激活邮件里只找到验证码，但页面上没有验证码输入框；请人工完成激活',
    );
  }
  throw new ctx.sdk.SkillError('activation_failed', '激活邮件里没有找到链接或验证码');
}

async function run(params, ctx) {
  const { sdk, signal } = ctx;
  currentHeadless = params.headless;
  const deadline = Date.now() + params.timeoutMs;
  const warnings = [];
  const checkedAt = new Date().toISOString();

  const stored = loadRegistrationCredentials({ site: params.site, email: params.email });
  const effectivePassword = params.password || stored?.password || '';
  if (!effectivePassword) {
    throw new sdk.SkillError(
      'missing_credentials',
      `没有 ${params.site} 的注册口令：后台表单未填密码，且本机 ~/.ops/secrets/sites.json 也没有 ${params.site} / registration 条目；`
        + '请通过注册表单传入密码，或在本机 secrets 写入 {"registration":{"username":"<email>","password":"<口令>"}}',
    );
  }
  const creds = {
    username: params.email,
    password: effectivePassword,
    source: params.password ? 'task_param' : (stored?.source || 'sites.json'),
  };

  let profileDir;
  try {
    profileDir = sdk.ensureProfileDir(params.accountRef);
  } catch (error) {
    throw new sdk.SkillError('browser_launch_failed', `failed to prepare profile dir: ${error?.message ?? error}`);
  }

  try {
    if (await closePersistentChrome(profileDir)) {
      log(ctx, 'info', `${params.site}: closed previous persistent Chrome window`);
    }
  } catch { /* ignore */ }

  progress(ctx, 10, 'launching browser');
  let launcher;
  try {
    launcher = await sdk.launchChrome({ profileDir, headless: params.headless });
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
  }

  try {
    const page = launcher.page;

    // 直接打开注册页：不再先访问 /dashboard，避免 Cloudflare 在另一个导航上
    // 先发一轮挑战导致挑战中途被离开、反复出现机器人判断页。
    // 已登录时 Devise 注册页会重定向到首页/仪表盘（页面有退出链接、无注册表单），
    // waitForSignupForm 会返回 'logged_in'。
    progress(ctx, 20, 'opening signup page');
    await navigate(page, params.config.signUpUrl, ctx, deadline);
    const formReady = await waitForSignupForm(page, ctx, deadline);
    if (formReady === 'logged_in') {
      log(ctx, 'info', `${params.site}: already logged in (profile ${params.accountRef})`);
      const state = await readAuthState(page, ctx).catch(() => null);
      return {
        site: params.site,
        domain: params.config.domain,
        accountRef: params.accountRef,
        email: params.email,
        registered: true,
        createdThisRun: false,
        alreadyRegistered: true,
        alreadyLoggedIn: true,
        loggedIn: true,
        username: state?.username ?? null,
        activation: { required: false, used: false, emailFound: false, activated: false, via: 'none' },
        credentialsSource: creds.source,
        checkedAt,
        warnings,
      };
    }
    if (formReady !== 'form') {
      const current = await readAuthState(page, ctx);
      if (classifyState(current).kind === 'need_human') {
        throw new sdk.SkillError('need_human', `注册页仍被 Cloudflare 验证拦截（当前 ${current.url}）`);
      }
      throw new sdk.SkillError(
        'registration_failed',
        `注册表单未出现（当前 ${current.url}，标题 ${current.title}）`,
      );
    }

    await fillSignupForm(page, ctx, params, creds.password);
    await submitSignup(page, ctx);

    progress(ctx, 65, 'checking registration result');
    const { state: after, outcome } = await waitForAuthOutcome(page, ctx, deadline);
    log(ctx, 'info', `${params.site}: submit outcome=${outcome.kind}`);

    let createdThisRun = false;
    let alreadyRegistered = false;
    let activation = { required: false, used: false, emailFound: false, activated: false, via: 'none' };
    let loggedIn = false;
    let username = null;

    switch (outcome.kind) {
      case 'logged_in': {
        createdThisRun = true;
        loggedIn = true;
        username = after?.username ?? null;
        break;
      }
      case 'email_taken': {
        log(ctx, 'info', `${params.site}: email already registered, trying stored credentials`);
        alreadyRegistered = true;
        const login = await loginWithStoredCredentials(page, ctx, params.config, creds, deadline);
        if (!login.ok) {
          if (!params.autoActivate) {
            throw new sdk.SkillError(
              'email_taken',
              `邮箱 ${maskEmail(params.email)} 已在 ${params.site} 注册，但用本机保存的口令登录失败（${login.reason}）；`
                + `请核对 ~/.ops/secrets/sites.json 中 ${params.site} / registration 的口令`,
            );
          }
          log(ctx, 'info', `${params.site}: stored login failed (${login.reason}), trying password reset via Gmail`);
          const reset = await resetPasswordViaEmail(page, ctx, params, creds, deadline, warnings);
          if (!reset.ok) {
            throw new sdk.SkillError(
              'email_taken',
              `邮箱 ${maskEmail(params.email)} 已在 ${params.site} 注册，但用本机保存的口令登录失败（${login.reason}），`
                + `邮箱重置密码也失败（${reset.reason}）；请人工核对站点账号或 ~/.ops/secrets/sites.json 凭据`,
            );
          }
          loggedIn = true;
          username = reset.username ?? null;
          break;
        }
        await navigate(page, params.config.dashboardUrl, ctx, deadline);
        const checked = await checkLoggedIn(page, ctx, deadline);
        if (!checked.loggedIn) {
          throw new sdk.SkillError('login_not_verified', `${params.site}: 邮箱已注册且登录提交后未确认登录态`);
        }
        loggedIn = true;
        username = checked.state?.username ?? login.state?.username ?? null;
        break;
      }
      case 'confirmation_required': {
        createdThisRun = true;
        activation = await activateFromEmail(page, ctx, params, deadline, warnings);
        const verified = await verifyLoggedInOrLogin(page, ctx, params, creds, deadline, warnings);
        loggedIn = verified.loggedIn;
        username = verified.username;
        break;
      }
      case 'need_human':
        throw new sdk.SkillError('need_human', `注册提交后出现验证挑战：${outcome.message}`);
      case 'rate_limited':
        throw new sdk.SkillError('rate_limited', `注册提交触发限流：${outcome.message}`);
      case 'login_failed':
        throw new sdk.SkillError('login_failed', `注册提交后返回登录失败：${outcome.message}`);
      case 'form_error':
      case 'unknown':
      default: {
        const snippet = (after?.errorText || after?.bodyText || '').replace(/\s+/g, ' ').slice(0, 300);
        throw new sdk.SkillError(
          'registration_failed',
          `注册表单提交失败（${outcome.kind}）：${snippet || '页面没有明确错误信息'}`,
        );
      }
    }

    if (!loggedIn) {
      const verified = await verifyLoggedInOrLogin(page, ctx, params, creds, deadline, warnings);
      loggedIn = verified.loggedIn;
      username = verified.username;
    } else {
      // 再确认一次 dashboard 登录态，避免把 flash 提示误判为登录。
      await navigate(page, params.config.dashboardUrl, ctx, deadline);
      const checked = await checkLoggedIn(page, ctx, deadline);
      if (!checked.loggedIn) {
        const verified = await verifyLoggedInOrLogin(page, ctx, params, creds, deadline, warnings);
        loggedIn = verified.loggedIn;
        username = username ?? verified.username;
      } else if (!username) {
        username = checked.state?.username ?? null;
      }
    }

    progress(ctx, 95, 'done');
    return {
      site: params.site,
      domain: params.config.domain,
      accountRef: params.accountRef,
      email: params.email,
      registered: true,
      createdThisRun,
      alreadyRegistered,
      alreadyLoggedIn: false,
      loggedIn,
      username,
      activation,
      credentialsSource: creds.source,
      checkedAt,
      warnings,
    };
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    if (isSkillError(error) && error.code === 'need_human' && params.leaveOpen && !params.headless && error.challengeUrl) {
      try {
        await launcher?.close?.();
      } catch { /* ignore */ }
      launcher = null;
      const url = error.challengeUrl;
      try {
        const spawned = await spawnPersistentChrome(profileDir, url, ctx);
        error.result = {
          ...(error.result || {}),
          site: params.site,
          domain: params.config.domain,
          accountRef: params.accountRef,
          email: params.email,
          persistentChrome: { port: spawned.port, profileDir },
          remoteUi: buildRemoteUiHint({ site: params.site, domain: params.config.domain, accountRef: params.accountRef, url }),
          message: error.message,
        };
      } catch (spawnError) {
        error.persistentChromeError = String(spawnError?.message ?? spawnError);
      }
    }
    throw error;
  } finally {
    try {
      await launcher?.close?.();
    } catch {
      // 关闭失败不影响结果。
    }
  }
}


function discoverChromeForProfile(profileDir) {
  const ps = spawnSync('/bin/ps', ['ax', '-o', 'pid=,command='], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024,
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

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function closePersistentChrome(profileDir) {
  const found = discoverChromeForProfile(profileDir);
  if (!found?.pid) return false;
  // Prefer CDP Browser.close so Chrome flushes cookies/cf_clearance to disk.
  try {
    const res = await fetch(`http://127.0.0.1:${found.port}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const info = await res.json();
      if (info?.webSocketDebuggerUrl) {
        const ws = new WebSocket(info.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('ws open timeout')), 2000);
          ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
          ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('ws error')); }, { once: true });
        });
        ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        await new Promise((r) => setTimeout(r, 1500));
        try { ws.close(); } catch { /* ignore */ }
      }
    }
  } catch { /* fall through to SIGTERM */ }
  if (!pidAlive(found.pid)) return true;
  try { process.kill(found.pid, 'SIGTERM'); } catch { /* ignore */ }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (!pidAlive(found.pid)) return true;
    await new Promise((r) => setTimeout(r, 150));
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
      srv.once('listening', () => { const p = port; srv.close(() => resolve(p)); });
      srv.listen(port, '127.0.0.1');
    };
    tryNext();
  });
}

async function spawnPersistentChrome(profileDir, url, ctx) {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const port = await freeTcpPort();
  const uid = process.getuid?.() ?? 0;
  const helperPath = path.join(os.tmpdir(), `ops-africar-reg-chrome-keeper-${uid}.cjs`);
  const logPath = path.join(os.tmpdir(), 'ops-africar-reg-chrome-keeper.log');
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
  '--window-position=0,30',
  '--hide-crash-restore-bubble',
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
    detached: true, stdio: 'ignore',
  });
  child.unref();
  try { fsSync.appendFileSync(logPath, `spawn helper pid=${child.pid} port=${port} profile=${profileDir} urlLen=${(url || '').length}\n`); } catch { /* ignore */ }
  await ctx.sdk.abortable(ctx.sdk.sleep(1500), ctx.signal);
  log(ctx, 'info', `已保留有头 Chrome 窗口（pid ${child.pid}，CDP 端口 ${port}）供 system.remote_ui 人工验证`);
  return { port, helperPid: child.pid };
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
      throw new ctx.sdk.SkillError('registration_failed', error?.message ?? String(error));
    }
    throw mapped;
  }
}
