// skill: facebook.grow@0.1.0
//
// 按画像条件在已登录的持久 Chrome profile 上关注 / 加好友。
//
// 安全约束：
//   - dryRun 默认 true：只做计划与配额预演，不启动浏览器、不产生任何写操作。
//   - 必须显式提供 criteria（types / minConfidence / sources / keywords 至少一项），
//     且每个候选人必须带 leadType + confidence —— 拒绝对任意名单批量操作。
//   - 小配额：关注 40/天、10/小时；加好友 20/天、5/小时，参数只能调低。
//   - 同一 uid / profileUrl 去重；与 ledger 里近 30 天的同类动作去重。
//   - 好友请求只发给 dealer / importer；buyer_intent 只关注不打扰。
//   - 命中检查点 / 登录墙 / 风控提示立即抛 need_human 并停止后续所有写操作；
//     不自动登录、不绕过验证码、不重试不确定的动作。
//
// 选择器只依赖 role="button"/button/a[role="link"] 与按钮文案（Follow / Add friend
// 及其中文），Facebook 改版抽不到时记为 selector_not_found，不会盲目点其他按钮。

import {
  InputError,
  actionScope,
  buildGrowResult,
  buildQuota,
  bumpGrowState,
  computeDeadline,
  consumeQuota,
  emptyGrowState,
  ledgerEntry,
  matchRiskControlNotice,
  mergeGrowStates,
  nextDelayMs,
  normalizeGrowState,
  normalizeLedgerStatus,
  normalizeParams,
  planGrow,
  quotaAvailable,
  quotaUsedFromState,
  selectRiskNoticeText,
} from './params.mjs';
import {
  deriveStateDir,
  lockState,
  readStateFile,
  stateFileName,
  writeStateFile,
} from './state.mjs';

export const id = 'facebook.grow';
export const version = '0.1.3';

const NAV_TIMEOUT_MAX = 45000;
const RELATION_SETTLE_MS = 900;

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  if (error?.code === 'state_lock_timeout') {
    return new sdk.SkillError('artifact_write_failed', error.message);
  }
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

/* ------------------------------------------------------------------ */
/* 页面内函数（page.evaluate 序列化执行，必须自包含）                    */
/* ------------------------------------------------------------------ */

function readGrowPageState() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const alertText = [...document.querySelectorAll(
    '[role="alert"], [role="alertdialog"], .blockMessage--error, [data-testid*="error" i]',
  )]
    .map((element) => element.innerText || '')
    .join('\n')
    .trim()
    .slice(0, 4000);

  return {
    checkpoint: Boolean(document.querySelector(
      'form[action*="checkpoint"], input[name="approvals_code"], #checkpoint, [data-testid="checkpoint"]',
    )),
    loginForm: Boolean(document.querySelector(
      'input[name="email"][type="text"], input[name="pass"]',
    )),
    hasFeed: Boolean(document.querySelector('div[role="feed"], div[role="main"]')),
    alertText,
    bodyText: clean(document.body?.innerText || '').slice(0, 4000),
  };
}

function readRelationshipState(arg) {
  // Resolve the action bar that belongs to the target profile header (never a
  // sidebar suggestion or a feed article).
  const targetKey = (href) => {
    try {
      const url = new URL(href, location.origin);
      if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
      if (url.pathname === '/profile.php') {
        const id = url.searchParams.get('id');
        return id && /^\d{3,}$/.test(id) ? `id:${id}` : null;
      }
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'people' && segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
        return `id:${segments[2]}`;
      }
      if (segments.length === 1) return `slug:${decodeURIComponent(segments[0]).toLowerCase()}`;
      return null;
    } catch {
      return null;
    }
  };
  const wanted = new Set();
  for (const value of [arg?.targetUrl, arg?.uid]) {
    const key = targetKey(value);
    if (key) wanted.add(key);
  }
  const name = String(arg?.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const scope = document.querySelector('div[role="main"]') || document.body;
  if (!scope) return { following: false, friend: false, requestPending: false, targetVerified: false };

  const headerButtons = () => {
    const buttons = [...scope.querySelectorAll('[role="button"], button, a[role="link"]')]
      .filter((element) => !element.closest('[role="article"], aside, [role="complementary"], nav, [role="navigation"]'))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const text = String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = String(element.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        return /^(?:follow|following|add friend|add as friend|friends|request sent|cancel request|关注|已关注|加好友|添加好友|加为好友|好友|已发送请求|取消请求|取消申请|等待批准)$/i.test(text)
          || /^(?:follow|following|add friend|关注|已关注|加好友|取消请求)/i.test(aria)
          || /加好友|添加好友|加为好友|add (?:as )?friend/i.test(text + ' ' + aria);
      });
    if (buttons.length === 0) return [];
    const minTop = Math.min(...buttons.map((element) => element.getBoundingClientRect().top));
    return buttons.filter((element) => element.getBoundingClientRect().top <= minTop + 80);
  };
  const targetVerifiedOnPage = () => {
    const pageKey = targetKey(location.href);
    if (pageKey && wanted.has(pageKey)) return true;
    for (const anchor of scope.querySelectorAll('a[href]')) {
      if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"], [role="article"]')) continue;
      const key = targetKey(anchor.getAttribute('href'));
      if (key && wanted.has(key)) return true;
    }
    if (name) {
      for (const heading of scope.querySelectorAll('h1, h2')) {
        const text = String(heading.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (text === name) return true;
      }
    }
    return false;
  };

  const buttons = headerButtons();
  if (!targetVerifiedOnPage()) {
    return {
      following: false,
      friend: false,
      requestPending: false,
      hasFollowButton: false,
      hasAddFriendButton: false,
      targetVerified: false,
    };
  }
  const texts = buttons
    .flatMap((element) => [
      element.innerText || element.textContent || '',
      element.getAttribute('aria-label') || '',
    ])
    .map((value) => String(value).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const has = (pattern) => texts.some((text) => pattern.test(text));

  const hasLoose = (pattern) => texts.some((text) => pattern.test(text));

  return {
    following: has(/^(?:following|following you|已关注|已追踪|正在关注|关注中|abonné|suivi|siguiendo|вы подписаны|подписки)$/i),
    friend: has(/^(?:friends|好友|朋友|amis|amigos|друзья)$/i),
    requestPending: has(/^(?:cancel request|request sent|取消请求|取消申请|已发送请求|请求已发送|已申请|撤回请求|等待批准|待批准|annuler la demande|demande envoyée|cancelar solicitud|solicitud enviada|отменить запрос|запрос отправлен)$/i),
    hasFollowButton: has(/^(?:follow|关注|suivre|seguir|подписаться)$/i),
    hasAddFriendButton: has(/^(?:add friend|add as friend|加好友|添加好友|加为好友|请求添加|ajouter un ami|añadir a un amigo|agregar amigo|добавить в друзья)$/i)
      || hasLoose(/加好友|添加好友|加为好友|add (?:as )?friend/i),
    targetVerified: true,
  };
}

function clickProfileAction(arg) {
  const action = arg?.action;
  const targetKey = (href) => {
    try {
      const url = new URL(href, location.origin);
      if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
      if (url.pathname === '/profile.php') {
        const id = url.searchParams.get('id');
        return id && /^\d{3,}$/.test(id) ? `id:${id}` : null;
      }
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'people' && segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
        return `id:${segments[2]}`;
      }
      if (segments.length === 1) return `slug:${decodeURIComponent(segments[0]).toLowerCase()}`;
      return null;
    } catch {
      return null;
    }
  };
  const wanted = new Set();
  for (const value of [arg?.targetUrl, arg?.uid]) {
    const key = targetKey(value);
    if (key) wanted.add(key);
  }
  const name = String(arg?.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const scope = document.querySelector('div[role="main"]') || document.body;
  if (!scope) return { found: false, clicked: false, targetVerified: false, reason: 'target_not_verified' };

  const headerButtons = () => {
    const buttons = [...scope.querySelectorAll('[role="button"], button, a[role="link"]')]
      .filter((element) => !element.closest('[role="article"], aside, [role="complementary"], nav, [role="navigation"]'))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const text = String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = String(element.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        return /^(?:follow|following|add friend|add as friend|friends|request sent|cancel request|关注|已关注|加好友|添加好友|加为好友|好友|已发送请求|取消请求|取消申请|等待批准)$/i.test(text)
          || /^(?:follow|following|add friend|关注|已关注|加好友|取消请求)/i.test(aria)
          || /加好友|添加好友|加为好友|add (?:as )?friend/i.test(text + ' ' + aria);
      });
    if (buttons.length === 0) return [];
    const minTop = Math.min(...buttons.map((element) => element.getBoundingClientRect().top));
    return buttons.filter((element) => element.getBoundingClientRect().top <= minTop + 80);
  };
  const targetVerifiedOnPage = () => {
    const pageKey = targetKey(location.href);
    if (pageKey && wanted.has(pageKey)) return true;
    for (const anchor of scope.querySelectorAll('a[href]')) {
      if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"], [role="article"]')) continue;
      const key = targetKey(anchor.getAttribute('href'));
      if (key && wanted.has(key)) return true;
    }
    if (name) {
      for (const heading of scope.querySelectorAll('h1, h2')) {
        const text = String(heading.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (text === name) return true;
      }
    }
    return false;
  };

  const header = headerButtons();
  if (!targetVerifiedOnPage()) return { found: false, clicked: false, targetVerified: false, reason: 'target_not_verified' };

  const patterns = action === 'follow'
    ? [/^(?:follow|关注|suivre|seguir|подписаться)$/i]
    : [/^(?:add friend|add as friend|加好友|添加好友|加为好友|请求添加|ajouter un ami|añadir a un amigo|agregar amigo|добавить в друзья)$/i,
       /加好友|添加好友|加为好友|add (?:as )?friend/i];

  for (const element of header) {
    const texts = [
      element.innerText || element.textContent || '',
      element.getAttribute('aria-label') || '',
    ].map((value) => String(value).replace(/\s+/g, ' ').trim());
    if (!texts.some((text) => patterns.some((pattern) => pattern.test(text)))) continue;
    const disabled = element.getAttribute('aria-disabled') === 'true' || element.disabled === true;
    if (disabled) return { found: true, clicked: false, disabled: true, targetVerified: true };
    element.click();
    return { found: true, clicked: true, targetVerified: true };
  }
  return { found: false, clicked: false, targetVerified: true };
}

/* ------------------------------------------------------------------ */
/* 会话 / 风控检查                                                      */
/* ------------------------------------------------------------------ */

async function readPageState(page, ctx) {
  return ctx.sdk.abortable(page.evaluate(readGrowPageState), ctx.signal);
}

async function readRelationship(page, ctx, item) {
  const arg = {
    targetUrl: item?.url ?? null,
    uid: item?.uid ?? null,
    name: item?.name ?? null,
  };
  return ctx.sdk.abortable(page.evaluate(readRelationshipState, arg), ctx.signal);
}

/** Wait for the target profile header and its action buttons to hydrate. */
async function waitForRelationship(page, ctx, item, deadline) {
  const until = Math.min(Date.now() + 8000, Math.max(Date.now() + 500, deadline - 1000));
  let state = await readRelationship(page, ctx, item);
  while (Date.now() < until) {
    const actionable = state.targetVerified && (
      state.hasFollowButton || state.hasAddFriendButton
      || state.following || state.friend || state.requestPending
    );
    if (actionable) {
      await sleepAbortable(ctx, 800);
      return readRelationship(page, ctx, item);
    }
    await sleepAbortable(ctx, 500);
    state = await readRelationship(page, ctx, item);
  }
  return state;
}

/** Poll for the post-click relationship state instead of assuming a fixed delay. */
async function waitForConfirmedRelationship(page, ctx, item, deadline) {
  const until = Math.min(Date.now() + 8000, Math.max(Date.now() + 1000, deadline - 1000));
  let state = await readRelationship(page, ctx, item);
  while (Date.now() < until) {
    const confirmed = item.action === 'follow'
      ? Boolean(state.following)
      : Boolean(state.friend || state.requestPending);
    if (confirmed) return state;
    await sleepAbortable(ctx, 500);
    state = await readRelationship(page, ctx, item);
  }
  return state;
}

function assertNotLoginPath(page, accountRef, sdk) {
  let pathname = '';
  try {
    pathname = new URL(page.url()).pathname;
  } catch {
    pathname = '';
  }
  if (/^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(pathname)) {
    throw new sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in (landed on a Facebook login/checkpoint page); `
        + 'sign in once in the persistent profile',
    );
  }
}

/** 登录墙/检查点 -> need_human；返回页面状态供风控检查复用。 */
async function assertSession(page, ctx, accountRef) {
  assertNotLoginPath(page, accountRef, ctx.sdk);
  const state = await readPageState(page, ctx);
  if (state.checkpoint || (state.loginForm && !state.hasFeed)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook requires login or human verification for account ${accountRef}; `
        + 'complete it in the persistent profile',
    );
  }
  return state;
}

function riskNoticeFromState(state) {
  return matchRiskControlNotice(selectRiskNoticeText({
    alertText: state?.alertText ?? '',
    bodyText: state?.bodyText ?? '',
    hasFeed: Boolean(state?.hasFeed),
  }));
}

function riskMessage(accountRef, notice, performedCount) {
  return `Facebook risk-control signal detected for account ${accountRef} (${notice}); `
    + `stopped after ${performedCount} action(s). Pause all write actions for at least 24h `
    + 'and verify the account manually. No retry will be attempted.';
}

/** Merge persisted counters with caller-supplied quotaUsed (max only). */
function applyTrustedQuota(options, state, now) {
  const persisted = quotaUsedFromState(state, now);
  const limits = {
    dailyQuota: {
      follow: options.quota.follow.dailyLimit,
      addFriend: options.quota.addFriend.dailyLimit,
    },
    hourlyQuota: {
      follow: options.quota.follow.hourlyLimit,
      addFriend: options.quota.addFriend.hourlyLimit,
    },
  };
  const used = {
    followDaily: Math.max(persisted.followDaily, options.quota.follow.dailyUsed),
    followHourly: Math.max(persisted.followHourly, options.quota.follow.hourlyUsed),
    addFriendDaily: Math.max(persisted.addFriendDaily, options.quota.addFriend.dailyUsed),
    addFriendHourly: Math.max(persisted.addFriendHourly, options.quota.addFriend.hourlyUsed),
  };
  options.quota = buildQuota({ quotaUsed: used, ...limits });
}

/* ------------------------------------------------------------------ */
/* 入口                                                                 */
/* ------------------------------------------------------------------ */

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, timeoutMs: number, log: Function,
 *   progress: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  const nowDate = new Date();

  /* -------------------- 参数 + 可信配额状态 -------------------- */
  let options;
  let trusted = null;
  try {
    options = normalizeParams(params);
    const derived = deriveStateDir(options.artifactDir);
    options.quotaScope = derived.scope;
    options.warnings = derived.warning ? [derived.warning] : [];

    let persisted = null;
    if (derived.dir) {
      const fileName = stateFileName(id, options.accountRef);
      const held = await lockState(derived.dir, fileName);
      trusted = { held, fileName, stateDir: derived.dir, realDir: held.realDir };
      try {
        persisted = await readStateFile(derived.dir, fileName, { normalize: normalizeGrowState });
      } catch (error) {
        log(ctx, 'warn', `ignoring unreadable trusted quota state: ${error?.message ?? error}`);
        persisted = null;
      }
    }
    options.state = mergeGrowStates(persisted, emptyGrowState(nowDate), nowDate);
    // quotaUsed is only a floor; persisted counters always win.
    applyTrustedQuota(options, options.state, nowDate);
  } catch (error) {
    if (trusted?.held) await trusted.held.release();
    throw toSkillError(error, sdk);
  }

  const persist = async () => {
    if (!trusted?.held) return null;
    let saveError = null;
    try {
      await writeStateFile(trusted.stateDir, trusted.fileName, options.state, trusted.realDir);
    } catch (error) {
      saveError = error;
      log(ctx, 'warn', `could not persist trusted quota state: ${error?.message ?? error}`);
    } finally {
      await trusted.held.release();
      trusted = null;
    }
    return saveError;
  };

  const startedAt = Date.now();
  const deadline = computeDeadline(startedAt, options.timeoutMs, ctx.timeoutMs);

  const { planned, skipped } = planGrow({
    candidates: options.candidates,
    criteria: options.criteria,
    actions: options.actions,
    ledger: options.ledger,
    lookbackDays: options.lookbackDays,
  });
  const skippedAll = [...skipped];
  const performed = [];
  const actions = [];

  let handle = null;
  let result = null;
  let thrown = null;

  const snapshot = (extra = {}) => buildGrowResult({
    dryRun: options.dryRun,
    accountRef: options.accountRef,
    criteria: options.criteria,
    requestedActions: options.actions,
    quota: options.quota,
    state: options.state,
    quotaScope: options.quotaScope,
    warnings: options.warnings,
    planned,
    performed,
    skipped: skippedAll,
    actions,
    tookMs: Date.now() - startedAt,
    ...extra,
  });

  const throwNeedHuman = (message, extra = {}) => {
    const error = new sdk.SkillError('need_human', message);
    error.result = snapshot(extra);
    error.result.needHuman = true;
    error.state = options.state;
    throw error;
  };

  try {
    /* -------------------- dryRun：只做计划，不启动浏览器 -------------------- */
    if (options.dryRun) {
      const selected = [];
      for (const item of planned) {
        if (consumeQuota(options.quota, item.action)) {
          // dryRun consumes the in-memory quota only; preview usage is not persisted.
          selected.push(item);
        } else {
          skippedAll.push({
            target: item.target,
            url: item.url,
            action: item.action,
            reason: 'quota_exceeded',
            errorCode: 'quota_exceeded',
          });
        }
      }
      const at = new Date().toISOString();
      for (const item of selected) {
        actions.push(ledgerEntry({
          action: item.action,
          scope: actionScope(item.action),
          status: 'planned',
          target: item.target,
          url: item.url,
          at,
        }));
      }

      log(
        ctx,
        'info',
        `dry run: ${selected.length} planned, ${skippedAll.length} skipped; no browser launched, no write action`,
      );
      progress(ctx, 100, 'dry run complete');
      result = snapshot({ planned: selected });
      return result;
    }

    /* -------------------- 真实执行 -------------------- */
    let profileDir;
    try {
      profileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
    } catch (error) {
      throw new sdk.SkillError(
        'browser_launch_failed',
        `failed to prepare profile dir for ${options.accountRef}: ${error?.message ?? error}`,
      );
    }

    progress(ctx, 5, 'launching browser');
    log(ctx, 'info', `launching chrome (headless=${options.headless}) for ${options.accountRef}`);

    const launchPromise = sdk.launchChrome({ profileDir, headless: options.headless }).then((late) => {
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

    let lastUrl = null;
    let attempts = 0;
    let writes = 0;
    const total = planned.length;

    for (const item of planned) {
      if (Date.now() >= deadline) {
        skippedAll.push({
          target: item.target,
          url: item.url,
          action: item.action,
          reason: 'deadline_reached',
          errorCode: 'page_load_timeout',
        });
        continue;
      }

      if (!quotaAvailable(options.quota, item.action)) {
        skippedAll.push({
          target: item.target,
          url: item.url,
          action: item.action,
          reason: 'quota_exceeded',
          errorCode: 'quota_exceeded',
        });
        continue;
      }

      if (item.url !== lastUrl) {
        try {
          await navigate(page, item.url, ctx, deadline);
          const state = await assertSession(page, ctx, options.accountRef);
          const notice = riskNoticeFromState(state);
          if (notice) throwNeedHuman(riskMessage(options.accountRef, notice, writes), { errorCode: 'need_human' });
        } catch (error) {
          if (isAbort(error, sdk)) throw error;
          if (error?.code === 'need_human') throw error;
          throw error;
        }
        lastUrl = item.url;
      }

      const before = await waitForRelationship(page, ctx, item, deadline);
      if (before.targetVerified === false) {
        skippedAll.push({
          target: item.target,
          url: item.url,
          action: item.action,
          reason: 'target_not_verified',
          errorCode: 'target_not_verified',
        });
        continue;
      }
      if (item.action === 'follow' && (before.following || before.friend || before.requestPending)) {
        skippedAll.push({
          target: item.target, url: item.url, action: item.action, reason: 'already_connected',
        });
        continue;
      }
      if (item.action === 'add_friend' && (before.friend || before.requestPending)) {
        skippedAll.push({
          target: item.target, url: item.url, action: item.action, reason: 'already_connected',
        });
        continue;
      }

      attempts += 1;
      progress(
        ctx,
        Math.min(95, 10 + Math.round((85 * attempts) / Math.max(1, total))),
        `${item.action} target ${attempts}`,
      );

      let click;
      try {
        click = await sdk.abortable(
          page.evaluate(clickProfileAction, {
            action: item.action,
            targetUrl: item.url,
            uid: item.uid,
            name: item.name,
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        // element.click() may already have been dispatched before evaluate threw.
        // Record an unknown side effect and stop; never map this to a retryable
        // selector_timeout.
        const at = new Date().toISOString();
        performed.push({
          target: item.target,
          action: item.action,
          url: item.url,
          status: 'unknown',
          errorCode: 'dispatch_unconfirmed',
          at,
        });
        actions.push(ledgerEntry({
          action: item.action,
          scope: actionScope(item.action),
          status: 'unknown',
          target: item.target,
          url: item.url,
          at,
        }));
        consumeQuota(options.quota, item.action);
        options.state = bumpGrowState(options.state, item.action, nowDate);
        writes += 1;
        throwNeedHuman(
          `click on ${item.action} could not be confirmed as dispatched `
            + `(${error?.message ?? error}); stopped, no retry.`,
          { errorCode: 'dispatch_unconfirmed' },
        );
      }

      if (!click?.found || !click?.clicked) {
        skippedAll.push({
          target: item.target,
          url: item.url,
          action: item.action,
          reason: click?.targetVerified === false
            ? 'target_not_verified'
            : (click?.disabled ? 'action_disabled' : 'selector_not_found'),
          errorCode: click?.targetVerified === false
            ? 'target_not_verified'
            : (click?.disabled ? 'action_disabled' : 'selector_not_found'),
        });
        continue;
      }

      // Side effect may already be dispatched: record unknown + consume quota
      // before any risk read that could throw.
      const at = new Date().toISOString();
      const receipt = {
        target: item.target,
        action: item.action,
        url: item.url,
        status: 'unknown',
        errorCode: 'action_unconfirmed',
        at,
      };
      performed.push(receipt);
      const actionEntry = ledgerEntry({
        action: item.action,
        scope: actionScope(item.action),
        status: 'unknown',
        target: item.target,
        url: item.url,
        at,
      });
      actions.push(actionEntry);
      consumeQuota(options.quota, item.action);
      options.state = bumpGrowState(options.state, item.action, nowDate);
      writes += 1;

      try {
        assertNotLoginPath(page, options.accountRef, sdk);
        const afterState = await readPageState(page, ctx);
        const afterNotice = riskNoticeFromState(afterState);
        if (afterNotice) throwNeedHuman(riskMessage(options.accountRef, afterNotice, writes), { errorCode: 'need_human' });

        const after = await waitForConfirmedRelationship(page, ctx, item, deadline);
        const confirmed = item.action === 'follow'
          ? Boolean(after.following)
          : Boolean(after.friend || after.requestPending);
        if (confirmed) {
          receipt.status = 'performed';
          receipt.errorCode = null;
          actionEntry.status = normalizeLedgerStatus('performed');
          log(ctx, 'info', `${item.action} confirmed`);
        } else {
          log(ctx, 'info', `${item.action} unconfirmed`);
        }
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error?.code === 'need_human') throw error;
        throwNeedHuman(
          `click on ${item.action} was dispatched but the result could not be verified `
            + `(${error?.message ?? error}); stopped, no retry.`,
          { errorCode: 'action_unconfirmed' },
        );
      }

      if (writes > 0 && writes < total) {
        await sleepAbortable(ctx, nextDelayMs(item.action));
      }
    }

    result = snapshot();
    log(
      ctx,
      'info',
      `done: ${result.counts.performed} performed, ${result.counts.unknown} unconfirmed, `
        + `${result.counts.skipped} skipped`,
    );
    progress(ctx, 100, 'done');
    return result;
  } catch (error) {
    thrown = error;
    if (error?.code === 'need_human' && !error.result) {
      error.result = snapshot({ errorCode: 'need_human' });
      error.result.needHuman = true;
      error.state = options.state;
    }
    throw toSkillError(error, sdk);
  } finally {
    const saveError = await persist();
    if (saveError) {
      if (thrown) thrown.stateSaveError = saveError.message;
      else if (result) result.stateSaveError = saveError.message;
      else throw new sdk.SkillError('artifact_write_failed', `could not persist state: ${saveError.message}`);
    }
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响结果；sidecar 退出前还会兜底清理。
      }
    }
  }
}
