// skill: nairaland.reply@0.1.0（市场 skill，有副作用）
//
// 在已登录的 Nairaland 帖子里发一条回复：
//   - dryRun 默认 true：只填回复框（可选截图），绝不点提交；
//   - dryRun=false：提交后最多等 30s 确认。跳转异常、仍停在表单、会话失效等
//     拿不到确认的情况一律 need_human —— 不能报 failed，否则服务端重试会重复回帖。
//   - Cloudflare 挑战超过 15s 同样 need_human。
//
// 只用 ctx.sdk，不 import sidecar 内部模块；浏览器句柄在 finally 里 close。
//
// 错误码：url_not_allowed / invalid_param / browser_launch_failed / page_load_timeout /
//         selector_timeout / account_not_logged_in / artifact_write_failed / need_human /
//         rate_limited（回复框不出现且命中限流提示，本次未提交，可稍后重试）/
//         post_unknown（已点击提交但服务器返回限流页，结果不确定）。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  ParamError,
  buildResult,
  isReplyFormPath,
  matchRateLimitNotice,
  normalizeParams,
  selectNoticeText,
  threadPathMatches,
} from './parse.mjs';

export const id = 'nairaland.reply';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const FIELD_WAIT_TIMEOUT_MS = 20000;
const CHALLENGE_GRACE_MS = 15000;
// 点击提交后确认结果的最长等待；超时按 need_human 交回人工。
const SUBMIT_CONFIRM_TIMEOUT_MAX = 30000;

const REPLY_FIELD_SELECTORS = [
  'form[action*="do_newpost"] textarea[name="body"]',
  'form[action*="newreply"] textarea[name="body"]',
  '#quickreply textarea[name="body"]',
  'textarea[name="body"]',
  'textarea[name="message"]',
  'form textarea',
  'form [contenteditable="true"]',
];
const REPLY_FIELD_SELECTOR = REPLY_FIELD_SELECTORS.join(', ');

const SUBMIT_SELECTORS = [
  'form[action*="do_newpost"] input[type="submit"]',
  'form[action*="do_newpost"] button[type="submit"]',
  'form[action*="newreply"] input[type="submit"]',
  'form[action*="newreply"] button[type="submit"]',
  '#quickreply input[type="submit"]',
  '#quickreply button[type="submit"]',
  'form:has(textarea[name="body"]) input[type="submit"]',
  'form:has(textarea[name="body"]) button[type="submit"]',
];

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
    // 日志失败不影响执行。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress?.(pct, note);
  } catch {
    // 进度上报失败不影响执行。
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

/** 挑战最多等 15s；过不了交回人工。 */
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

async function firstExisting(page, selectors, run) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if ((await run(locator.count())) > 0) return { locator, selector };
  }
  return null;
}

/** 只读错误/提示容器；帖子页有回复（UGC）时不用整页文本，避免误判限流。 */
async function readNotice(page, run) {
  try {
    const state = await run(page.evaluate(() => {
      const alertText = [...document.querySelectorAll(
        '[role="alert"], .blockMessage, .notice, #notice, .error, .errors',
      )]
        .map((element) => element.innerText || '')
        .join('\n')
        .trim()
        .slice(0, 4000);
      return {
        alertText,
        bodyText: (document.body?.innerText || '').slice(0, 4000),
        hasFormFields: document.querySelectorAll('a[name]').length > 0
          || Boolean(document.querySelector('textarea[name="body"], textarea[name="message"]')),
      };
    }));
    return matchRateLimitNotice(selectNoticeText(state));
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return null;
  }
}

/**
 * 等回复框出现；期间每秒看一眼限流提示。
 * Nairaland 限流时会直接返回提示页而不是回复框，提前报 rate_limited，
 * 不再拖到 20s 后误报 selector_timeout（那会被当成页面结构问题）。
 */
async function waitForReplyFieldOrNotice(page, { fieldDeadline, signal, sdk }) {
  const run = (promise) => sdk.abortable(promise, signal);
  while (Date.now() < fieldDeadline) {
    const notice = await readNotice(page, run);
    if (notice) {
      throw new sdk.SkillError(
        'rate_limited',
        `Nairaland 限制了回帖频率：${notice}；本次未提交，可稍后重试`,
      );
    }
    try {
      await run(page.waitForSelector(REPLY_FIELD_SELECTOR, { state: 'visible', timeout: 1000 }));
      return;
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      // 1s 内没等到：继续轮询（页面可能还在加载，也可能刚出现限流页）。
    }
  }
  throw new sdk.SkillError(
    'selector_timeout',
    'reply form did not appear（登录态可能失效，或未识别出 Nairaland 的限流页）',
  );
}

/** 页面上下文：只读头部判断登录态，不接触密码/输入框，也不把 HTML 写进日志。 */
function readLoginState() {
  const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
  const header = document.querySelector('header#up') || document.querySelector('header');
  if (!header) return { headerFound: false, loggedIn: false, username: null };

  const anchors = [...header.querySelectorAll('a')];
  const hrefOf = (a) => a.getAttribute('href') || '';
  const textOf = (a) => clean(a.textContent);

  const loginLink = anchors.find(
    (a) => /^login$/i.test(textOf(a)) || /^\/login(?:[?#]|$)/i.test(hrefOf(a)),
  );
  const logoutLink = anchors.find(
    (a) => /logout/i.test(hrefOf(a)) || /^logout$/i.test(textOf(a)),
  );

  let username = null;
  const userLink = header.querySelector('a.user');
  if (userLink) username = clean(userLink.textContent) || null;

  if (username === null) {
    const headerText = clean(header.textContent);
    const match =
      headerText.match(/welcome\s*,\s*([^:\n•]+?)\s*:/i)
      ?? headerText.match(/欢迎\s*([^：:•]+?)\s*[：:]/);
    if (match) username = match[1].trim() || null;
  }

  if (username === null) {
    for (const bold of header.querySelectorAll('b')) {
      const parentText = clean(bold.parentElement ? bold.parentElement.textContent : '');
      if (/welcome\s*,|欢迎/i.test(parentText)) {
        username = clean(bold.textContent) || null;
        break;
      }
    }
  }

  const isGuest = username !== null && /^guest$/i.test(username);
  const loggedIn = Boolean(logoutLink) || (username !== null && !isGuest && !loginLink);
  return { headerFound: true, loggedIn, username: loggedIn ? username : null };
}

/**
 * 页面上下文：读当前帖子锚点数量与回复框内容。
 * 提交成功的判据之一是「出现了一个新的 <a name="<postId>">」，另一条是
 * 「URL 离开了提交前地址，且回复框里不再留着刚提交的正文」。
 */
function readReplyState(submittedBody) {
  const anchors = [...document.querySelectorAll('a[name]')]
    .filter((a) => /^\d{5,}$/.test(a.getAttribute('name') ?? '')).length;
  const field = document.querySelector('textarea[name="body"], textarea[name="message"]');
  const composing = Boolean(
    field
    && typeof field.value === 'string'
    && field.value.trim() !== ''
    && field.value.trim() === submittedBody.trim(),
  );
  return {
    anchors,
    composing,
    hasReplyField: Boolean(field),
    hasPosts: anchors > 0,
    alertText: [...document.querySelectorAll(
      '[role="alert"], .blockMessage, .notice, #notice, .error, .errors',
    )]
      .map((element) => element.innerText || '')
      .join('\n')
      .trim()
      .slice(0, 4000),
    bodyText: (document.body?.innerText || '').slice(0, 4000),
  };
}

async function readState(page, run, body) {
  return run(page.evaluate(readReplyState, body));
}

/**
 * 点击提交后的确认。最多等 30s，判据：
 *   - 出现新的帖子锚点（最可靠）；
 *   - 或 URL 离开提交前地址、仍在本帖下，且回复框已经清空。
 * 跳回 /login、/do_newpost 或跳到别的页面一律 need_human；超时也 need_human。
 */
async function confirmReply(page, {
  thread,
  beforeUrl,
  beforeAnchors,
  body,
  deadline,
  signal,
  sdk,
}) {
  const run = (promise) => sdk.abortable(promise, signal);
  const sleep = defaultSleep(sdk);
  const started = Date.now();
  let lastUrl = beforeUrl;
  let lastError = null;

  while (Date.now() - started < SUBMIT_CONFIRM_TIMEOUT_MAX) {
    if (Date.now() >= deadline) break;

    let urlNow;
    let state;
    try {
      urlNow = page.url();
      state = await readState(page, run, body);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      // 跳转中的 evaluate 可能因为执行上下文被销毁而失败；在 30s 窗口内重试，
      // 不要立刻判死。窗口用完仍读不到再按 need_human 交回人工。
      lastError = error;
      await run(sleep(500));
      continue;
    }
    lastUrl = urlNow;

    // 提交后落到限流/过载页：无法确认是否回帖，按「结果未知」转人工（绝不报可重试的失败）。
    const notice = matchRateLimitNotice(selectNoticeText({
      alertText: state.alertText,
      bodyText: state.bodyText,
      hasFormFields: state.hasPosts || state.hasReplyField,
    }));
    if (notice) {
      throw new sdk.SkillError(
        'post_unknown',
        `已点击回复但服务器返回限流页（${notice}）；请人工核对是否已回帖 (${urlNow})`,
      );
    }

    if (isReplyFormPath(urlNow)) {
      throw new sdk.SkillError(
        'need_human',
        `已点击回复但跳转到了 ${urlNow}，请人工核对是否已回帖`,
      );
    }

    if (threadPathMatches(urlNow, thread)) {
      // 新出现的帖子锚点是最强的成功信号。
      if (state.anchors > beforeAnchors) return urlNow;
      // 页面已经离开提交前地址，且回复框不再保留刚提交的正文。
      if (urlNow !== beforeUrl && !state.composing) return urlNow;
    } else if (urlNow !== beforeUrl) {
      throw new sdk.SkillError(
        'need_human',
        `已点击回复但跳转到了 ${urlNow}，请人工核对是否已回帖`,
      );
    }

    await run(sleep(500));
  }

  throw new sdk.SkillError(
    'need_human',
    `已点击回复但 30 秒内未确认结果（最后地址 ${lastUrl}`
      + `${lastError ? `，最近错误: ${lastError?.message ?? lastError}` : ''}`
      + `，可能仍停留在回复表单），请人工核对`,
  );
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

  const { threadUrl, body, dryRun, sourceUrl, accountRef } = normalized;
  const deadline = Date.now() + normalized.timeoutMs;

  // SSRF 防护 + 主机白名单（parseThreadUrl 已先做主机白名单）。
  try {
    await sdk.abortable(sdk.assertPublicHttpUrl(threadUrl), signal);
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
    log(ctx, 'info', `launching chrome (profile=${profileDir})`);
    progress(ctx, 5, 'launching browser');

    // 回复需要登录态；有界面运行便于 Cloudflare 挑战人工接管。
    launchPromise = sdk.launchChrome({ profileDir, headless: false });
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
    const run = (promise) => sdk.abortable(promise, signal);

    log(ctx, 'info', `browser ready, opening ${threadUrl}`);
    progress(ctx, 15, 'opening thread');
    await navigate(page, threadUrl, { deadline, signal, sdk });
    await settleChallenge(page, { deadline, signal, sdk, ctx });

    let loginState;
    try {
      loginState = await run(page.evaluate(readLoginState));
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('selector_timeout', `failed to read login state: ${error?.message ?? error}`);
    }
    if (!loginState.headerFound) {
      throw new sdk.SkillError('selector_timeout', 'Nairaland header did not appear');
    }
    if (!loginState.loggedIn) {
      throw new sdk.SkillError('account_not_logged_in', `account ${accountRef} is not logged in`);
    }

    log(ctx, 'info', 'logged in, filling reply form');
    progress(ctx, 40, 'filling reply');
    // 限流时 Nairaland 不返回回复框，helper 会报 rate_limited；否则超时报 selector_timeout。
    await waitForReplyFieldOrNotice(page, {
      fieldDeadline: Math.min(deadline, Date.now() + FIELD_WAIT_TIMEOUT_MS),
      signal,
      sdk,
    });

    const field = await firstExisting(page, REPLY_FIELD_SELECTORS, run);
    if (!field) {
      throw new sdk.SkillError('selector_timeout', 'reply body field not found');
    }

    try {
      await run(field.locator.fill(body, { timeout: remainingMs(deadline, sdk) }));
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('selector_timeout', `failed to fill reply body: ${error?.message ?? error}`);
    }

    if (dryRun) {
      progress(ctx, 80, 'capturing preview');
      let previewPath = null;
      if (normalized.artifactDir) {
        previewPath = path.join(normalized.artifactDir, 'preview.png');
        try {
          await fs.mkdir(normalized.artifactDir, { recursive: true });
          await run(page.screenshot({ path: previewPath, fullPage: true }));
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          throw new sdk.SkillError('artifact_write_failed', `failed to write preview screenshot: ${error?.message ?? error}`);
        }
      }
      log(ctx, 'info', `dry run complete${previewPath ? `, preview at ${previewPath}` : ''}`);
      progress(ctx, 100, 'dry run complete');
      return buildResult({ threadUrl, dryRun: true, sourceUrl });
    }

    const submit = await firstExisting(page, SUBMIT_SELECTORS, run);
    if (!submit) {
      throw new sdk.SkillError('selector_timeout', 'reply submit button not found');
    }

    // 记录提交前状态，供提交后确认「出现了新回复」。
    const beforeUrl = page.url();
    let beforeAnchors = 0;
    try {
      beforeAnchors = (await readState(page, run, body)).anchors;
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      // 读不到就按 0 兜底，后面仍可用 URL/表单状态确认。
    }

    progress(ctx, 70, 'submitting');
    try {
      await run(submit.locator.click({ timeout: remainingMs(deadline, sdk) }));
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      // 点击可能已经派发（例如 click 后被导航打断）；无法确定时交人工，
      // 不报可重试的 selector_timeout，避免服务端重试造成重复回帖。
      throw new sdk.SkillError(
        'need_human',
        `点击回复时出错，回帖可能已经发出；请人工核对帖子: ${error?.message ?? error}`,
      );
    }

    // 从这一刻起提交可能已经发生：拿不到确认只能是 need_human，绝不能报失败。
    const resultingUrl = await confirmReply(page, {
      thread: normalized,
      beforeUrl,
      beforeAnchors,
      body,
      deadline,
      signal,
      sdk,
    });

    log(ctx, 'info', `reply submitted, landed at ${resultingUrl}`);
    progress(ctx, 100, 'replied');
    return buildResult({ threadUrl, dryRun: false, replyUrl: resultingUrl, sourceUrl });
  } finally {
    if (launcher) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果。
      }
    }
  }
}
