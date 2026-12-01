// skill: facebook.friend_review@0.1.3
//
// 处理 Facebook 好友请求，并在严格范围内清理机器人加上的好友。
//
// 安全约束：
//   - dryRun 默认 true：只读取请求/好友列表，产出显式 removalList，绝不点“同意”或“解除”。
//   - 只同意满足 accept.criteria 的请求；其余保持未处理，不拒绝。
//   - 只清理 ledger 中 action=add_friend|friend_request、scope=bot_added、
//     status=performed 的好友；不在索引里的好友只记 not_bot_added，绝不解除。
//   - 解除好友不可撤销：dryRun=false 时仍必须显式 confirmRemove=true 才执行；
//     否则只输出 blocked_confirm_required 清单。一旦点击“解除”就不再重试。
//   - 与请求处理共用 20/小时、100/天 的审核配额，动作间随机 10–30 秒。
//   - 命中检查点 / 登录墙 / 风控提示立即 need_human 并停止后续写操作。
//
// 选择器只依赖 role="main"、role="article"、profile 链接与精确按钮文案
// （Confirm / Confirm friend request / Friends / Unfriend 及中文）。

import {
  FRIENDS_URL,
  FRIEND_REQUEST_URL,
  InputError,
  botAddedIndex,
  buildReviewQuota,
  buildReviewResult,
  bumpReviewState,
  computeDeadline,
  consumeReviewQuota,
  emptyReviewState,
  ledgerEntry,
  ledgerScopeFor,
  matchRiskControlNotice,
  mergeReviewStates,
  nextDelayMs,
  normalizeFriend,
  normalizeLedger,
  normalizeParams,
  normalizeRequest,
  normalizeReviewState,
  planFriendCleanup,
  planRequestAccepts,
  quotaUsedFromState,
  reviewQuotaAvailable,
  selectRiskNoticeText,
} from './params.mjs';
import {
  deriveStateDir,
  lockState,
  readStateFile,
  stateFileName,
  writeStateFile,
} from './state.mjs';

export const id = 'facebook.friend_review';
export const version = '0.1.3';

const NAV_TIMEOUT_MAX = 45000;
const ACTION_SETTLE_MS = 800;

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

function readReviewPageState() {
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
    hasRequestCards: Boolean(document.querySelector(
      'div[role="main"] [role="article"], div[role="main"] a[href*="/profile.php"]',
    )),
    unavailable: /this content isn't available|content not available|该内容暂时无法显示|内容暂时无法显示|you don't have permission|无权查看/i
      .test(clean(document.body?.innerText || '').slice(0, 4000)),
    noRequests: /no new requests|no friend requests|you don't have any friend requests|没有(?:新的?)?(?:好友)?请求|暂无好友请求/i
      .test(clean(document.body?.innerText || '').slice(0, 4000)),
    noFriends: /no friends|you don't have any friends|还没有好友|暂无好友/i
      .test(clean(document.body?.innerText || '').slice(0, 4000)),
    alertText,
    bodyText: clean(document.body?.innerText || '').slice(0, 4000),
  };
}

/** 好友请求：每个唯一 profile 链接取所在卡片的姓名/简介。 */
function extractFriendRequests() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const canonicalProfileHref = (href) => {
    const reserved = new Set([
      'friends', 'followers', 'following', 'groups', 'pages', 'photo', 'reel', 'reels',
      'watch', 'story', 'marketplace', 'hashtag', 'events', 'share', 'login', 'checkpoint',
      'recover', 'two_step_verification', 'me', 'home', 'home.php', 'comet', 'stories',
      'messages', 'notifications', 'search', 'settings', 'l.php', 'dialogs', 'plugins',
    ]);
    try {
      const url = new URL(href, location.origin);
      if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
      if (url.pathname === '/profile.php') {
        const id = url.searchParams.get('id');
        if (!id || !/^\d{3,}$/.test(id) || url.searchParams.get('sk')) return null;
        return `https://www.facebook.com/profile.php?id=${id}`;
      }
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'people' && segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
        return `https://www.facebook.com/profile.php?id=${segments[2]}`;
      }
      if (segments.length !== 1) return null;
      const slug = decodeURIComponent(segments[0]);
      if (!/^[A-Za-z0-9._-]{2,120}$/.test(slug)) return null;
      if (reserved.has(slug.toLowerCase())) return null;
      return `https://www.facebook.com/${slug}`;
    } catch {
      return null;
    }
  };
  const nearestContainer = (anchor) => {
    let node = anchor;
    for (let depth = 0; depth < 8 && node; depth += 1) {
      if (node.getAttribute?.('role') === 'article') return node;
      node = node.parentElement;
    }
    return anchor.parentElement;
  };

  const scope = document.querySelector('div[role="main"]') || document.body;
  const out = [];
  const seen = new Set();
  if (!scope) return out;

  for (const anchor of scope.querySelectorAll('a[href]')) {
    const profileUrl = canonicalProfileHref(anchor.getAttribute('href') || '');
    if (!profileUrl) continue;
    if (seen.has(profileUrl)) continue;
    seen.add(profileUrl);

    const container = nearestContainer(anchor);
    if (!container) continue;
    let headline = null;
    for (const node of container.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
      const value = clean(node.innerText);
      if (!value || value === clean(anchor.innerText)) continue;
      if (!headline || value.length > headline.length) headline = value;
    }

    out.push({
      profileUrl,
      name: clean(anchor.innerText || anchor.getAttribute('aria-label')) || null,
      headline: headline ? headline.slice(0, 500) : null,
      posts: [],
    });
    if (out.length >= 200) break;
  }
  return out;
}

/** 好友列表：姓名/简介/多久前成为好友（data 属性或相对时间），以及互动标记。 */
function extractManagedFriends() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const canonicalProfileHref = (href) => {
    const reserved = new Set([
      'friends', 'followers', 'following', 'groups', 'pages', 'photo', 'reel', 'reels',
      'watch', 'story', 'marketplace', 'hashtag', 'events', 'share', 'login', 'checkpoint',
      'recover', 'two_step_verification', 'me', 'home', 'home.php', 'comet', 'stories',
      'messages', 'notifications', 'search', 'settings', 'l.php', 'dialogs', 'plugins',
    ]);
    try {
      const url = new URL(href, location.origin);
      if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
      if (url.pathname === '/profile.php') {
        const id = url.searchParams.get('id');
        if (!id || !/^\d{3,}$/.test(id) || url.searchParams.get('sk')) return null;
        return `https://www.facebook.com/profile.php?id=${id}`;
      }
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'people' && segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
        return `https://www.facebook.com/profile.php?id=${segments[2]}`;
      }
      if (segments.length !== 1) return null;
      const slug = decodeURIComponent(segments[0]);
      if (!/^[A-Za-z0-9._-]{2,120}$/.test(slug)) return null;
      if (reserved.has(slug.toLowerCase())) return null;
      return `https://www.facebook.com/${slug}`;
    } catch {
      return null;
    }
  };
  const nearestContainer = (anchor) => {
    let node = anchor;
    for (let depth = 0; depth < 8 && node; depth += 1) {
      if (node.getAttribute?.('role') === 'article') return node;
      node = node.parentElement;
    }
    return anchor.parentElement;
  };

  const scope = document.querySelector('div[role="main"]') || document.body;
  const out = [];
  const seen = new Set();
  if (!scope) return out;

  for (const anchor of scope.querySelectorAll('a[href]')) {
    const profileUrl = canonicalProfileHref(anchor.getAttribute('href') || '');
    if (!profileUrl) continue;
    if (seen.has(profileUrl)) continue;
    seen.add(profileUrl);

    const container = nearestContainer(anchor);
    if (!container) continue;

    let headline = null;
    for (const node of container.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
      const value = clean(node.innerText);
      if (!value) continue;
      if (value !== clean(anchor.innerText) && (!headline || value.length > headline.length)) {
        headline = value;
      }
    }
    const rawDays = container.getAttribute?.('data-friends-since-days');
    let friendSinceDays = null;
    if (rawDays && /^\d+$/.test(rawDays)) friendSinceDays = Number(rawDays);
    if (friendSinceDays === null) {
      const text = clean(container.innerText);
      const match = /(?:friends since|好友(?:时间|始于))\s*(\d+)\s*(day|days|天)/i.exec(text);
      if (match) friendSinceDays = Number(match[1]);
    }
    const rawInteracted = container.getAttribute?.('data-interacted');
    const interacted = rawInteracted === 'true' ? true : (rawInteracted === 'false' ? false : null);

    out.push({
      profileUrl,
      name: clean(anchor.innerText || anchor.getAttribute('aria-label')) || null,
      headline: headline ? headline.slice(0, 500) : null,
      posts: [],
      friendSinceDays,
      interacted,
    });
    if (out.length >= 500) break;
  }
  return out;
}

function clickRequestAction(arg) {
  const canonicalProfileHref = (href) => {
    const reserved = new Set([
      'friends', 'followers', 'following', 'groups', 'pages', 'photo', 'reel', 'reels',
      'watch', 'story', 'marketplace', 'hashtag', 'events', 'share', 'login', 'checkpoint',
      'recover', 'two_step_verification', 'me', 'home', 'home.php', 'comet', 'stories',
      'messages', 'notifications', 'search', 'settings', 'l.php', 'dialogs', 'plugins',
    ]);
    try {
      const url = new URL(href, location.origin);
      if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
      if (url.pathname === '/profile.php') {
        const id = url.searchParams.get('id');
        if (!id || !/^\d{3,}$/.test(id) || url.searchParams.get('sk')) return null;
        return `https://www.facebook.com/profile.php?id=${id}`;
      }
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'people' && segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
        return `https://www.facebook.com/profile.php?id=${segments[2]}`;
      }
      if (segments.length !== 1) return null;
      const slug = decodeURIComponent(segments[0]);
      if (!/^[A-Za-z0-9._-]{2,120}$/.test(slug)) return null;
      if (reserved.has(slug.toLowerCase())) return null;
      return `https://www.facebook.com/${slug}`;
    } catch {
      return null;
    }
  };
  const nearestContainer = (anchor) => {
    let node = anchor;
    for (let depth = 0; depth < 8 && node; depth += 1) {
      if (node.getAttribute?.('role') === 'article') return node;
      node = node.parentElement;
    }
    return anchor.parentElement;
  };

  const scope = document.querySelector('div[role="main"]') || document.body;
  if (!scope) return { found: false, clicked: false };
  // Canonicalize both sides: the stored target is absolute while hrefs are often
  // relative (and may carry ?__cft__ tracking).
  const targetKey = canonicalProfileHref(arg?.url || arg?.target || '')
    || canonicalProfileHref(arg?.target || '');
  const labels = /^(?:confirm|confirm friend request|accept|接受|确认|同意|confirmer|accepter|confirmar|aceptar|подтвердить|принять)$/i;

  const containers = [];
  for (const anchor of scope.querySelectorAll('a[href]')) {
    const hrefKey = canonicalProfileHref(anchor.getAttribute('href') || '');
    if (!hrefKey) continue;
    if (targetKey && hrefKey !== targetKey) continue;
    const container = nearestContainer(anchor);
    if (container && !containers.includes(container)) containers.push(container);
  }

  for (const container of containers) {
    for (const element of container.querySelectorAll('[role="button"], button, a[role="link"]')) {
      const text = String(element.innerText || element.getAttribute('aria-label') || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!labels.test(text)) continue;
      element.click();
      return { found: true, clicked: true };
    }
  }
  return { found: false, clicked: false };
}

function verifyRequestHandled(arg) {
  const canonicalProfileHref = (href) => {
    const reserved = new Set([
      'friends', 'followers', 'following', 'groups', 'pages', 'photo', 'reel', 'reels',
      'watch', 'story', 'marketplace', 'hashtag', 'events', 'share', 'login', 'checkpoint',
      'recover', 'two_step_verification', 'me', 'home', 'home.php', 'comet', 'stories',
      'messages', 'notifications', 'search', 'settings', 'l.php', 'dialogs', 'plugins',
    ]);
    try {
      const url = new URL(href, location.origin);
      if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
      if (url.pathname === '/profile.php') {
        const id = url.searchParams.get('id');
        if (!id || !/^\d{3,}$/.test(id) || url.searchParams.get('sk')) return null;
        return `https://www.facebook.com/profile.php?id=${id}`;
      }
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'people' && segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
        return `https://www.facebook.com/profile.php?id=${segments[2]}`;
      }
      if (segments.length !== 1) return null;
      const slug = decodeURIComponent(segments[0]);
      if (!/^[A-Za-z0-9._-]{2,120}$/.test(slug)) return null;
      if (reserved.has(slug.toLowerCase())) return null;
      return `https://www.facebook.com/${slug}`;
    } catch {
      return null;
    }
  };
  const scope = document.querySelector('div[role="main"]') || document.body;
  if (!scope) return false;
  const body = String(scope.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (/this content isn't available|content not available|该内容暂时无法显示|you don't have permission|无权查看/.test(body)) {
    return false;
  }
  if (!document.querySelector('div[role="main"]')) return false;
  const targetKey = canonicalProfileHref(arg?.url || arg?.target || '')
    || canonicalProfileHref(arg?.target || '');
  if (!targetKey) return false;
  for (const anchor of scope.querySelectorAll('a[href]')) {
    if (canonicalProfileHref(anchor.getAttribute('href') || '') === targetKey) return false;
  }
  // Positive evidence that the requests UI actually rendered (or explicitly
  // says there are none). A blank page is not a successful accept.
  return /friend requests|好友请求|demandes d'ami|solicitudes de amistad|запросы в друзья/i.test(body)
    || /no friend requests|没有.*好友请求|aucune demande|no hay solicitudes|нет запросов/i.test(body)
    || scope.querySelectorAll('[role="button"], button').length > 0;
}

function openFriendMenu() {
  const scope = document.querySelector('div[role="main"]') || document.body;
  if (!scope) return { found: false, clicked: false };
  for (const element of scope.querySelectorAll('[role="button"], button')) {
    const text = String(element.innerText || element.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!/^(?:friends|好友|朋友|amis|amigos|друзья)$/i.test(text)) continue;
    element.click();
    return { found: true, clicked: true };
  }
  return { found: false, clicked: false };
}

function clickUnfriendMenuItem() {
  for (const element of document.querySelectorAll('[role="menuitem"], [role="button"], button')) {
    const text = String(element.innerText || element.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!/^(?:unfriend|remove friend|解除好友|删除好友|retirer de mes amis|ne plus être ami|eliminar de amigos|dejar de ser amigo|удалить из друзей)$/i.test(text)) continue;
    element.click();
    return { found: true, clicked: true };
  }
  return { found: false, clicked: false };
}

function confirmUnfriendDialog(arg) {
  // Only the visible dialog may be used; never fall back to the whole document.
  const dialog = document.querySelector('[role="dialog"]:not([aria-hidden="true"])')
    || document.querySelector('[role="dialog"]');
  if (!dialog) return { found: false, clicked: false, reason: 'dialog_not_found' };

  const dialogText = String(dialog.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const targetName = String(arg?.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (targetName) {
    // The dialog must name the intended person before we click anything.
    if (!dialogText.includes(targetName)) {
      return { found: false, clicked: false, reason: 'dialog_target_mismatch' };
    }
  } else if (!/(unfriend|remove friend|解除好友|删除好友|retirer de mes amis|eliminar de amigos|удалить из друзей)/i.test(dialogText)) {
    return { found: false, clicked: false, reason: 'dialog_target_unverified' };
  }

  for (const element of dialog.querySelectorAll('[role="button"], button')) {
    const text = String(element.innerText || element.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim();
    // Unfriend-specific labels only: a bare "Remove" / "Confirm" is ambiguous.
    if (!/^(?:unfriend|remove friend|解除好友|删除好友|确认解除好友|retirer de mes amis|ne plus être ami|eliminar de amigos|dejar de ser amigo|удалить из друзей)$/i.test(text)) continue;
    element.click();
    return { found: true, clicked: true, verified: true };
  }
  return { found: false, clicked: false, reason: 'confirm_button_not_found' };
}

function verifyUnfriended() {
  const scope = document.querySelector('div[role="main"]') || document.body;
  if (!scope) return false;
  const body = String(scope.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (/this content isn't available|content not available|该内容暂时无法显示|you don't have permission|无权查看/.test(body)) {
    return false;
  }
  const texts = [...scope.querySelectorAll('[role="button"], button, a[role="link"]')]
    .flatMap((element) => [
      element.innerText || element.textContent || '',
      element.getAttribute('aria-label') || '',
    ])
    .map((value) => String(value).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const hasAddFriend = texts.some((text) => /^(?:add friend|加好友|ajouter un ami|añadir a un amigo|agregar amigo|добавить в друзья)$/i.test(text));
  const hasFriends = texts.some((text) => /^(?:friends|好友|amis|amigos|друзья)$/i.test(text));
  const hasPending = texts.some((text) => /^(?:cancel request|request sent|已发送请求|撤回请求|annuler la demande|demande envoyée|cancelar solicitud|solicitud enviada|отменить запрос|запрос отправлен)$/i.test(text));
  const heading = scope.querySelector('h1');
  const hasProfileHeader = Boolean(heading && String(heading.innerText || '').trim().length > 0);
  // Positive evidence only: Add friend, or a real profile header without the
  // Friends / pending-request action. A blank page is not success.
  return hasAddFriend || (hasProfileHeader && !hasFriends && !hasPending);
}

/* ------------------------------------------------------------------ */
/* 会话 / 风控检查                                                      */
/* ------------------------------------------------------------------ */

async function readPageState(page, ctx) {
  return ctx.sdk.abortable(page.evaluate(readReviewPageState), ctx.signal);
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

/** Ensure the current page really is the target profile before acting. */
function assertOnTargetProfile(page, item, sdk) {
  let current = null;
  try {
    const url = new URL(page.url());
    if (url.pathname === '/profile.php') {
      const id = url.searchParams.get('id');
      current = id && /^\d{3,}$/.test(id)
        ? `https://www.facebook.com/profile.php?id=${id}`
        : null;
    } else {
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'people' && segments.length >= 3 && /^\d{3,}$/.test(segments[2])) {
        current = `https://www.facebook.com/profile.php?id=${segments[2]}`;
      } else if (segments.length === 1) {
        current = `https://www.facebook.com/${decodeURIComponent(segments[0])}`;
      }
    }
  } catch {
    current = null;
  }
  if (!current || (item?.url && current !== item.url)) {
    throw new sdk.SkillError(
      'selector_timeout',
      'page left the target profile before the unfriend action; refusing to click',
    );
  }
}

async function assertSession(page, ctx, accountRef) {
  assertNotLoginPath(page, accountRef, ctx.sdk);
  let state = await readPageState(page, ctx);
  // Facebook is an SPA: domcontentloaded fires before the request list or
  // its empty-state text renders. Without this settle loop an empty page is
  // misread as "list did not render" (page_load_timeout) on slower loads.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (
      state.checkpoint || state.loginForm || state.unavailable
      || state.noRequests || state.hasRequestCards
    ) {
      break;
    }
    await sleepAbortable(ctx, 500);
    state = await readPageState(page, ctx);
  }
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

function riskMessage(accountRef, notice) {
  return `Facebook risk-control signal detected for account ${accountRef} (${notice}); `
    + 'stopped all further friend-review actions. Pause write actions for at least 24h '
    + 'and verify the account manually. No retry will be attempted.';
}

/**
 * Read the runner-injected trusted ledger from `ctx` (never from task params).
 * Requires accountRef and company binding so a caller cannot forge a ledger.
 */
export function readTrustedLedger(ctx, options) {
  const raw = ctx?.trustedLedger;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { available: false, entries: [], reason: 'missing_trusted_ledger' };
  }
  const entries = Array.isArray(raw.entries)
    ? raw.entries
    : (Array.isArray(raw.ledger) ? raw.ledger : null);
  if (!entries) {
    return { available: false, entries: [], reason: 'missing_trusted_ledger' };
  }
  if (typeof raw.accountRef !== 'string' || raw.accountRef !== options.accountRef) {
    return { available: false, entries: [], reason: 'account_mismatch' };
  }
  if (typeof raw.companyId !== 'string' || raw.companyId.trim() === '') {
    return { available: false, entries: [], reason: 'company_missing' };
  }
  return {
    available: true,
    entries: normalizeLedger(entries),
    reason: null,
    companyId: raw.companyId.trim(),
  };
}

/* ------------------------------------------------------------------ */
/* 动作                                                                 */
/* ------------------------------------------------------------------ */

async function evaluateAction(page, ctx, fn, arg, label) {
  try {
    return await ctx.sdk.abortable(
      arg === undefined ? page.evaluate(fn) : page.evaluate(fn, arg),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'selector_timeout',
      `${label} failed: ${error?.message ?? error}`,
    );
  }
}

async function assertNoRisk(page, ctx, accountRef) {
  assertNotLoginPath(page, accountRef, ctx.sdk);
  const state = await readPageState(page, ctx);
  const notice = riskNoticeFromState(state);
  if (notice) throw new ctx.sdk.SkillError('need_human', riskMessage(accountRef, notice));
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
  const now = new Date();

  /* -------------------- 参数 + 可信来源 -------------------- */
  let options;
  let trusted = null;
  let ledgerInfo;
  try {
    options = normalizeParams(params);
    ledgerInfo = readTrustedLedger(ctx, options);

    const derived = deriveStateDir(options.artifactDir);
    options.quotaScope = derived.scope;
    options.warnings = derived.warning ? [derived.warning] : [];

    let persisted = null;
    if (derived.dir) {
      const fileName = stateFileName(id, options.accountRef);
      const held = await lockState(derived.dir, fileName);
      trusted = { held, fileName, stateDir: derived.dir, realDir: held.realDir };
      try {
        persisted = await readStateFile(derived.dir, fileName, { normalize: normalizeReviewState });
      } catch (error) {
        log(ctx, 'warn', `ignoring unreadable trusted quota state: ${error?.message ?? error}`);
      }
    }
    options.state = mergeReviewStates(persisted, emptyReviewState(now), now);
    const persistedUsed = quotaUsedFromState(options.state, now);
    options.quota = buildReviewQuota({
      quotaUsed: {
        // quotaUsed is only a lower bound; persisted counters always win.
        reviewHourly: Math.max(options.quota.hourlyUsed, persistedUsed.reviewHourly),
        reviewDaily: Math.max(options.quota.dailyUsed, persistedUsed.reviewDaily),
      },
      hourlyQuota: options.quota.hourlyLimit,
      dailyQuota: options.quota.dailyLimit,
    });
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
  const quota = options.quota;

  // Caller ledger is preview-only. Destructive decisions require ctx.trustedLedger.
  const ledgerForPreview = options.dryRun ? options.ledger : ledgerInfo.entries;
  const botAdded = botAddedIndex(ledgerForPreview);
  const ledgerTrust = options.dryRun
    ? (options.ledger.length > 0 ? 'caller_preview' : 'untrusted')
    : (ledgerInfo.available ? 'runner' : 'untrusted');

  let profileDir;
  let handle = null;
  const performed = [];
  const skipped = [];
  const actions = [];
  const counts = { requestsSeen: 0 };
  let removalList = [];
  let requestPlan = { planned: [], skipped: [] };
  let confirmRequired = false;
  let needHuman = false;
  let blockedReason = null;
  let result = null;
  let thrown = null;

  const snapshot = (extra = {}) => buildReviewResult({
    dryRun: options.dryRun,
    accountRef: options.accountRef,
    confirmRemove: options.confirmRemove,
    confirmRequired,
    accept: {
      enabled: options.accept.enabled,
      criteria: options.accept.criteria,
      seen: counts.requestsSeen,
      planned: requestPlan.planned.length,
    },
    unfriend: {
      enabled: options.unfriend.enabled,
      scope: options.unfriend.scope,
      criteria: options.unfriend.criteria,
      minAgeDays: options.unfriend.minAgeDays,
      keepIfInteracted: options.unfriend.keepIfInteracted,
      botAddedInLedger: botAdded.size,
      removalCandidates: removalList.length,
      blockedReason,
    },
    quota,
    counts,
    removalList,
    performed,
    skipped,
    actions,
    ledgerTrust,
    quotaScope: options.quotaScope,
    warnings: options.warnings,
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

  const sleepIfQuota = async () => {
    await sleepAbortable(ctx, nextDelayMs());
  };

  try {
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

    /* -------------------- 1) 好友请求 -------------------- */

    progress(ctx, 12, 'opening friend requests');
    await navigate(page, FRIEND_REQUEST_URL, ctx, deadline);
    let state = await assertSession(page, ctx, options.accountRef);
    let notice = riskNoticeFromState(state);
    if (notice) throwNeedHuman(riskMessage(options.accountRef, notice), { errorCode: 'need_human' });

    let requests = [];
    if (options.accept.enabled) {
      const extracted = await evaluateAction(
        page, ctx, extractFriendRequests, undefined, 'extract friend requests',
      );
      const rawRequests = Array.isArray(extracted) ? extracted : [];
      if (rawRequests.length === 0) {
        // Do not silently report an empty list when the page did not render.
        if (state.unavailable) {
          const error = new sdk.SkillError(
            'page_load_timeout',
            'friend requests page is unavailable to this account',
          );
          error.result = snapshot({ errorCode: 'requests_unavailable' });
          error.state = options.state;
          throw error;
        }
        if (!state.noRequests) {
          const error = new sdk.SkillError(
            'page_load_timeout',
            'friend requests list did not render; refusing to report zero',
          );
          error.result = snapshot({ errorCode: 'requests_list_unavailable' });
          error.state = options.state;
          throw error;
        }
      }
      requests = rawRequests
        .slice(0, options.maxRequests)
        .map((raw, index) => {
          try {
            return normalizeRequest(raw, index, now);
          } catch {
            return null; // 抽到非法/非 Facebook 主页链接的卡片直接忽略。
          }
        })
        .filter(Boolean);
      counts.requestsSeen = requests.length;
      log(ctx, 'info', `friend requests visible: ${requests.length}`);
    } else {
      log(ctx, 'info', 'accept.enabled=false: requests will not be read or accepted');
    }

    requestPlan = options.accept.enabled
      ? planRequestAccepts({ requests, accept: options.accept, now, xDays: 30 })
      : { planned: [], skipped: [] };
    skipped.push(...requestPlan.skipped);

    for (const item of requestPlan.planned) {
      if (Date.now() >= deadline) {
        skipped.push({
          target: item.target, url: item.url, action: 'accept', reason: 'deadline_reached',
          errorCode: 'page_load_timeout',
        });
        continue;
      }
      if (!reviewQuotaAvailable(quota)) {
        skipped.push({
          target: item.target, url: item.url, action: 'accept', reason: 'quota_exceeded',
          errorCode: 'quota_exceeded',
        });
        continue;
      }

      const at = new Date().toISOString();
      if (options.dryRun) {
        // dryRun never consumes quota (matches facebook.post / feed_watch).
        performed.push({
          target: item.target, action: 'accept', url: item.url, status: 'planned',
          errorCode: null, at,
        });
        actions.push(ledgerEntry({
          action: 'accept',
          scope: ledgerScopeFor('accept'),
          status: 'planned',
          target: item.target,
          url: item.url,
          at,
        }));
        continue;
      }

      const click = await evaluateAction(
        page, ctx, clickRequestAction, { url: item.url, target: item.target }, 'confirm request',
      );
      await assertNoRisk(page, ctx, options.accountRef);

      if (!click?.found || !click?.clicked) {
        skipped.push({
          target: item.target, url: item.url, action: 'accept', reason: 'selector_not_found',
          errorCode: 'selector_not_found',
        });
        continue;
      }

      consumeReviewQuota(quota);
      options.state = bumpReviewState(options.state, now);
      await sleepAbortable(ctx, ACTION_SETTLE_MS);
      let confirmed = false;
      try {
        const verified = await evaluateAction(
          page, ctx, verifyRequestHandled, { url: item.url, target: item.target }, 'verify request',
        );
        confirmed = verified !== false;
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error?.code === 'need_human') throw error;
        // Accept is reversible; record unknown and move on without retrying.
        confirmed = false;
      }
      performed.push({
        target: item.target,
        action: 'accept',
        url: item.url,
        status: confirmed ? 'performed' : 'unknown',
        errorCode: confirmed ? null : 'action_unconfirmed',
        at,
      });
      actions.push(ledgerEntry({
        action: 'accept',
        scope: ledgerScopeFor('accept'),
        status: confirmed ? 'performed' : 'unknown',
        target: item.target,
        url: item.url,
        at,
      }));
      log(ctx, 'info', `friend request ${confirmed ? 'accepted' : 'unconfirmed'} #${counts.requestsSeen}`);
      await sleepIfQuota();
    }

    /* -------------------- 2) bot_added 好友清理 -------------------- */

    if (options.unfriend.enabled) {
      progress(ctx, 45, 'opening friends list');
      await navigate(page, FRIENDS_URL, ctx, deadline);
      state = await assertSession(page, ctx, options.accountRef);
      notice = riskNoticeFromState(state);
      if (notice) throwNeedHuman(riskMessage(options.accountRef, notice), { errorCode: 'need_human' });

      const extracted = await evaluateAction(
        page, ctx, extractManagedFriends, undefined, 'extract friends',
      );
      const rawFriends = Array.isArray(extracted) ? extracted : [];
      if (rawFriends.length === 0 && !state.unavailable && !state.noFriends) {
        const error = new sdk.SkillError(
          'page_load_timeout',
          'friends list did not render; refusing to report zero',
        );
        error.result = snapshot({ errorCode: 'friends_list_unavailable' });
        error.state = options.state;
        throw error;
      }
      if (rawFriends.length === 0 && state.unavailable) {
        const error = new sdk.SkillError(
          'page_load_timeout',
          'friends list is unavailable to this account',
        );
        error.result = snapshot({ errorCode: 'friends_unavailable' });
        error.state = options.state;
        throw error;
      }
      const friends = rawFriends
        .slice(0, options.maxFriends)
        .map((raw, index) => {
          try {
            return normalizeFriend(raw, index, now);
          } catch {
            return null; // 非法主页链接的好友不进入清理评估。
          }
        })
        .filter(Boolean);

      if (!options.dryRun && !ledgerInfo.available) {
        // No runner-injected trusted ledger: never unfriend from caller data.
        blockedReason = ledgerInfo.reason === 'account_mismatch'
          ? 'blocked_ledger_account_mismatch'
          : 'blocked_ledger_untrusted';
        needHuman = true;
        skipped.push({
          target: null,
          url: null,
          action: 'unfriend',
          reason: blockedReason,
          errorCode: blockedReason,
        });
        log(
          ctx,
          'warn',
          `${blockedReason}: refusing to remove friends without a runner-injected trustedLedger`,
        );
      } else {
        const cleanup = planFriendCleanup({
          friends,
          botAdded,
          unfriend: options.unfriend,
          now,
          xDays: 30,
        });
        skipped.push(...cleanup.skipped);
        removalList = cleanup.removalList;
        log(
          ctx,
          'info',
          `friends visible: ${friends.length}; bot_added removal candidates: ${removalList.length}`,
        );

        if (options.dryRun) {
          for (const item of removalList) {
            item.status = 'planned';
            actions.push(ledgerEntry({
              action: 'unfriend',
              scope: ledgerScopeFor('unfriend'),
              status: 'planned',
              target: item.target,
              url: item.url,
              at: new Date().toISOString(),
            }));
          }
        } else if (removalList.length > 0 && !options.confirmRemove) {
          // 不可撤销的删除必须先出清单并显式确认；这里只回 blocked 清单，不点任何按钮。
          confirmRequired = true;
          for (const item of removalList) {
            item.status = 'blocked_confirm_required';
            actions.push(ledgerEntry({
              action: 'unfriend',
              scope: ledgerScopeFor('unfriend'),
              status: 'blocked',
              target: item.target,
              url: item.url,
              at: new Date().toISOString(),
            }));
          }
          log(
            ctx,
            'warn',
            `${removalList.length} bot_added friend(s) would be removed; `
              + 'refusing without confirmRemove=true',
          );
        } else {
          for (const item of removalList) {
            if (Date.now() >= deadline) {
              item.status = 'skipped';
              item.errorCode = 'page_load_timeout';
              skipped.push({
                target: item.target, url: item.url, action: 'unfriend', reason: 'deadline_reached',
                errorCode: 'page_load_timeout',
              });
              continue;
            }
            if (!reviewQuotaAvailable(quota)) {
              item.status = 'blocked_quota_exceeded';
              item.errorCode = 'quota_exceeded';
              skipped.push({
                target: item.target, url: item.url, action: 'unfriend', reason: 'quota_exceeded',
                errorCode: 'quota_exceeded',
              });
              continue;
            }

            await navigate(page, item.url, ctx, deadline);
            state = await assertSession(page, ctx, options.accountRef);
            notice = riskNoticeFromState(state);
            if (notice) throwNeedHuman(riskMessage(options.accountRef, notice), { errorCode: 'need_human' });
            try {
              assertOnTargetProfile(page, item, sdk);
            } catch (error) {
              if (isAbort(error, sdk)) throw error;
              item.status = 'failed';
              item.errorCode = 'target_not_verified';
              skipped.push({
                target: item.target, url: item.url, action: 'unfriend',
                reason: 'target_not_verified', errorCode: 'target_not_verified',
              });
              continue;
            }

            progress(ctx, 60, 'unfriend target');
            const opened = await evaluateAction(page, ctx, openFriendMenu, undefined, 'open friends menu');
            await assertNoRisk(page, ctx, options.accountRef);
            if (!opened?.found || !opened?.clicked) {
              item.status = 'failed';
              item.errorCode = 'unfriend_menu_not_found';
              skipped.push({
                target: item.target, url: item.url, action: 'unfriend',
                reason: 'unfriend_menu_not_found', errorCode: 'unfriend_menu_not_found',
              });
              continue;
            }

            await sleepAbortable(ctx, ACTION_SETTLE_MS);
            const menu = await evaluateAction(page, ctx, clickUnfriendMenuItem, undefined, 'click unfriend menu');
            await assertNoRisk(page, ctx, options.accountRef);
            if (!menu?.found || !menu?.clicked) {
              item.status = 'failed';
              item.errorCode = 'unfriend_menu_item_not_found';
              skipped.push({
                target: item.target, url: item.url, action: 'unfriend',
                reason: 'unfriend_menu_item_not_found', errorCode: 'unfriend_menu_item_not_found',
              });
              continue;
            }

            await sleepAbortable(ctx, ACTION_SETTLE_MS);

            if (!item.name) {
              // Without a name we cannot verify the dialog names the target.
              item.status = 'failed';
              item.errorCode = 'target_name_missing';
              skipped.push({
                target: item.target, url: item.url, action: 'unfriend',
                reason: 'target_name_missing', errorCode: 'target_name_missing',
              });
              continue;
            }

            // ---- Final irreversible click: never map a post-click error to
            // selector_timeout, and never retry.
            let confirm = null;
            let dispatchError = null;
            try {
              confirm = await ctx.sdk.abortable(
                page.evaluate(confirmUnfriendDialog, { name: item.name, target: item.target }),
                signal,
              );
            } catch (error) {
              if (isAbort(error, sdk)) throw error;
              dispatchError = error;
            }

            if (dispatchError || (confirm?.found && confirm?.clicked)) {
              // The click may already have been dispatched: record unknown now.
              const at = new Date().toISOString();
              const receipt = {
                target: item.target,
                action: 'unfriend',
                url: item.url,
                status: 'unknown',
                errorCode: 'action_unconfirmed',
                at,
              };
              performed.push(receipt);
              const actionEntry = ledgerEntry({
                action: 'unfriend',
                scope: ledgerScopeFor('unfriend'),
                status: 'unknown',
                target: item.target,
                url: item.url,
                at,
              });
              actions.push(actionEntry);
              consumeReviewQuota(quota);
              options.state = bumpReviewState(options.state, now);

              // A thrown evaluate means we cannot tell whether the final click
              // was dispatched. Never retry and never guess success.
              let verified = false;
              if (!dispatchError) {
                try {
                  await assertNoRisk(page, ctx, options.accountRef);
                  await sleepAbortable(ctx, ACTION_SETTLE_MS);
                  verified = await ctx.sdk.abortable(page.evaluate(verifyUnfriended), signal) === true;
                } catch (error) {
                  if (isAbort(error, sdk)) throw error;
                  if (error?.code === 'need_human') throw error;
                  verified = false;
                }
              }

              if (verified) {
                item.status = 'performed';
                item.errorCode = null;
                receipt.status = 'performed';
                receipt.errorCode = null;
                actionEntry.status = 'done';
                log(ctx, 'info', 'unfriend confirmed');
              } else {
                item.status = 'unknown';
                item.errorCode = dispatchError ? 'dispatch_unconfirmed' : 'action_unconfirmed';
                needHuman = true;
                skipped.push({
                  target: item.target, url: item.url, action: 'unfriend',
                  reason: 'stopped_after_unconfirmed_removal', errorCode: item.errorCode,
                });
                log(ctx, 'warn', 'unfriend unconfirmed; stopped remaining removals');
                break;
              }
            } else {
              // Dialog/button not found before any click: no side effect.
              item.status = 'failed';
              item.errorCode = confirm?.reason ?? 'unfriend_confirm_not_found';
              skipped.push({
                target: item.target, url: item.url, action: 'unfriend',
                reason: item.errorCode, errorCode: item.errorCode,
              });
              continue;
            }

            await sleepIfQuota();
          }
        }
      }
    }

    result = snapshot();
    if (needHuman) result.needHuman = true;
    log(
      ctx,
      'info',
      `done: ${result.counts.requestsAccepted} accepted, `
        + `${result.counts.removalsPlanned} removal candidate(s), `
        + `${result.counts.removalsPerformed} removed, `
        + `${result.counts.removalsBlocked} blocked`,
    );
    progress(ctx, 100, 'done');
    return result;
  } catch (error) {
    thrown = error;
    // Every need_human error carries the partial result + trusted quota state.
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
