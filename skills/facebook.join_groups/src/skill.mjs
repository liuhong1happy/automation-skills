// skill: facebook.join_groups@0.1.0
//
// 按关键词发现车商群并自动加入（§2.10.3 / §2.10.4）。sideEffects=true。
//
// 安全约束：
//   - dryRun 默认 true：只做「将加入哪些群」的计划，不点任何加入按钮。
//   - autoJoin=false：所有候选记 not_joined + auto_join_disabled，不点按钮。
//   - 配额 3/小时、10/天，参数只能调低；动作间隔 30–90 秒随机。
//   - 只加入关键词命中（keywords 发现时）且公开的群；private 直接记 private。
//   - 不回答入群问题、不勾选条款、不绕过验证；遇到问题记 requires_questions。
//   - 命中检查点 / 登录墙 / 限流风控立即 need_human，不重试、不绕过。
//
// social_action 台账：action=join_group，ledger 写
//   {targetType:"group", targetUrl, groupId, groupName, result}。

import { createHash } from 'node:crypto';

import {
  InputError,
  buildJoinResult,
  buildQuota,
  bumpJoinState,
  computeDeadline,
  consumeQuota,
  emptyJoinState,
  matchRiskControlNotice,
  mergeJoinStates,
  nextJoinDelayMs,
  normalizeCandidate,
  normalizeJoinState,
  normalizeParams,
  planJoinGroups,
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

export const id = 'facebook.join_groups';
export const version = '0.1.1';

const NAV_TIMEOUT_MAX = 45000;
const WAIT_RESULTS_MS = 12000;
const SEARCH_SCROLL_ROUNDS = 2;
const SEARCH_SCROLL_PAUSE_MS = 1800;
const MAX_RAW_RESULTS_PER_PAGE = 200;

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

/** Stable, non-reversible reference for logs: never print group names/URLs. */
function refHash(value) {
  try {
    return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 10);
  } catch {
    return 'unknown';
  }
}

function scrubMessage(value) {
  const text = typeof value === 'string' ? value : String(value?.message ?? value ?? '');
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, '[url]').slice(0, 400);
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
  if (!(ms > 0)) return;
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

async function navigate(page, url, ctx, deadline, label) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to open ${label}: ${scrubMessage(error)}`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* page.evaluate 函数（必须自包含）                                     */
/* ------------------------------------------------------------------ */

/** 群组搜索结果卡片抽取：只认 /groups/<id>，卡片文本交给 Node 侧解析。 */
function extractGroupSearchResults() {
  const clean = (value) => String(value || '')
    .replace(/​/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, ' ')
    .trim();

  const reserved = new Set([
    'feed', 'joins', 'discover', 'create', 'browse', 'search', 'your_groups',
    'notifications', 'members', 'requests', 'posts', 'media', 'files', 'admin',
  ]);

  const groupIdOf = (href) => {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, window.location.href);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(url.protocol)) return null;
    if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
    const match = url.pathname.match(/^\/groups\/([^/]+)\/?$/);
    if (!match) return null;
    const groupId = match[1];
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(groupId)) return null;
    if (reserved.has(groupId.toLowerCase())) return null;
    return groupId;
  };

  const nameOf = (anchor) => {
    const candidates = [
      clean(anchor.innerText || anchor.textContent),
      clean(anchor.getAttribute('aria-label')),
      clean(anchor.querySelector('img')?.getAttribute('alt')),
    ];
    for (const raw of candidates) {
      const value = clean(raw)
        .replace(/\s*(?:·?\s*(?:join|joined|public group|private group|加入|已加入|公开群组|私密群组))$/i, '')
        .trim();
      if (value && value.length >= 2 && value.length <= 120) return value;
    }
    return null;
  };

  const cardTextOf = (anchor, name) => {
    let node = anchor.parentElement;
    for (let depth = 0; depth < 6 && node; depth += 1) {
      const text = clean(node.innerText || node.textContent);
      if (text.length >= Math.max(10, (name?.length ?? 0) + 4) && text.length <= 1500) {
        return text.slice(0, 400);
      }
      node = node.parentElement;
    }
    return null;
  };

  const scope = document.querySelector('div[role="main"]') || document.body;
  const out = [];
  const seen = new Set();
  for (const anchor of scope.querySelectorAll('a[href]')) {
    if (anchor.closest('nav, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [role="dialog"]')) {
      continue;
    }
    if (out.length >= 200) break;
    const groupId = groupIdOf(anchor.getAttribute('href'));
    if (!groupId) continue;
    const groupUrl = `https://www.facebook.com/groups/${groupId}`;
    if (seen.has(groupUrl)) continue;
    seen.add(groupUrl);
    const name = nameOf(anchor);
    out.push({ groupId, groupUrl, name, text: cardTextOf(anchor, name) });
  }
  return { results: out };
}

/** 会话/风控基础状态。 */
function readJoinPageState() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const alertText = [...document.querySelectorAll(
    '[role="alert"], [role="alertdialog"], [data-testid*="error" i]',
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
    hasMain: Boolean(document.querySelector('div[role="main"], main')),
    alertText,
    bodyText: clean(document.body?.innerText || '').slice(0, 6000),
  };
}

/** 群页面状态：成员/私密/待审批/问题/条款/加入按钮。 */
function readGroupState() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const scope = document.querySelector('div[role="main"]') || document.body;
  const buttonTexts = [...scope.querySelectorAll('[role="button"], button, a[role="link"]')]
    .filter((element) => !element.closest('[role="article"], aside, [role="complementary"], nav, [role="navigation"]'))
    .flatMap((element) => [
      element.innerText || element.textContent || '',
      element.getAttribute('aria-label') || '',
    ])
    .map(clean)
    .filter(Boolean);
  const has = (pattern) => buttonTexts.some((text) => pattern.test(text));

  const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')];
  const dialogText = dialogs.map((dialog) => clean(dialog.innerText || '')).join('\n').slice(0, 4000);
  // 只认弹窗里的输入框；群页常驻的「写点什么」输入框不是入群问题。
  const hasTextarea = Boolean(document.querySelector(
    '[role="dialog"] textarea, [role="alertdialog"] textarea',
  ));
  const hasCheckbox = Boolean(document.querySelector(
    '[role="dialog"] input[type="checkbox"], [role="alertdialog"] input[type="checkbox"]',
  ));
  const bodyText = clean(document.body?.innerText || '').slice(0, 8000);
  const alertText = [...document.querySelectorAll(
    '[role="alert"], [role="alertdialog"], [data-testid*="error" i]',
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
    hasMain: Boolean(document.querySelector('div[role="main"], main')),
    alertText,
    bodyText: bodyText.slice(0, 6000),
    // 只认作为独立标签出现的「Private group」（行首或分隔符后、以分隔符/结尾收尾），
    // 避免侧栏/帮助文案 "What is a private group?" 把公开群误判为私密群。
    isPrivate: /(?:^|[·•|,]\s*)(?:private group|私密小组|私密群组|私有小组|私有群组|不公开小组|不公开群组)(?=\s*(?:[·•|,]|$))|this group is private|groupe privé|grupo privado|закрытая группа/i.test(bodyText),
    isMember: has(/^(joined|已加入|已加入群组|已加入小组|已加入此小组|leave group|退出群组|退出小组|离开群组|离开小组|退出此小组|quitter le groupe|salir del grupo|покинуть группу)$/i)
      || /you(?:'| a)re a member of this group|你是此小组的成员|已是此小组成员/i.test(bodyText)
      || /(?:^|\s)(?:joined|已加入|已加入小组)(?:\s|$)/i.test(bodyText.slice(0, 1000)),
    pending: has(/^(cancel request|cancel membership request|request sent|request pending|cancel sent request|已发送请求|已申请|请求已发送|申请已发送|撤回请求|取消请求|取消申请|annuler la demande|demande envoyée|cancelar solicitud|solicitud enviada|отменить запрос|запрос отправлен)$/i)
      || /pending (?:admin )?approval|waiting for admin approval|membership request pending|等待管理员批准|等待批准|待批准|待审核|等待审核/i.test(bodyText)
      || /(?:^|\s)(?:request sent|pending approval|已发送请求|请求已发送|已申请|等待批准|待批准)(?:\s|$)/i.test(bodyText.slice(0, 1000)),
    joinButtons: buttonTexts.filter((text) => /^(join group|join|request to join|request membership|request to join group|加入小组|加入群组|加入|申请加入|申请加入小组|申请加入群组|请求加入|请求加入小组|rejoindre|demander à rejoindre|unirse|solicitar unirse)$/i.test(text)).length,
    questions: /answer the questions|membership questions|answer these questions|回答问题|回答这些问题|入群问题|成员问题|répondez aux questions|responde las preguntas|ответьте на вопросы/i.test(dialogText)
      || (dialogs.length > 0 && hasTextarea)
      || /answer (?:the|these) questions|membership questions|回答问题|回答这些问题|入群问题|成员问题/i.test(bodyText),
    terms: /agree to the group rules|group rules|同意.*(?:群组|小组)?规则|règles du groupe|reglas del grupo|правила группы/i.test(dialogText)
      || (dialogs.length > 0 && hasCheckbox)
      || /agree to the group rules|同意.*(?:群组|小组)?规则/i.test(bodyText),
    blockedMessage: /you can(?:'|no)t join|can't join this group|unable to join this group|无法加入|不能加入此小组|no puedes unirte|ne pouvez pas rejoindre|не можете присоединиться/i.test(bodyText),
    dialogText,
  };
}

/** 只点主内容区的「加入/申请加入」按钮，不点文章、推荐或侧边栏。 */
function clickJoinButton() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  // 先找更明确的「加入群组/申请加入」，再退回通用「Join」，避免点到推荐群。
  const specific = /^(join group|request to join|request membership|request to join group|加入小组|加入群组|申请加入|申请加入小组|申请加入群组|请求加入|请求加入小组|demander à rejoindre|solicitar unirse)$/i;
  const generic = /^(join|加入|加入小组|加入群组|rejoindre|unirse)$/i;
  const scope = document.querySelector('div[role="main"]') || document.body;
  const buttons = [...scope.querySelectorAll('[role="button"], button, a[role="link"]')]
    .filter((element) => !element.closest('[role="article"], aside, [role="complementary"], nav, [role="navigation"]'))
    .map((element) => ({
      element,
      texts: [
        element.innerText || element.textContent || '',
        element.getAttribute('aria-label') || '',
      ].map(clean),
    }));

  for (const pattern of [specific, generic]) {
    for (const { element, texts } of buttons) {
      if (!texts.some((text) => pattern.test(text))) continue;
      const disabled = element.getAttribute('aria-disabled') === 'true' || element.disabled === true;
      if (disabled) return { found: true, clicked: false, disabled: true };
      element.click();
      return { found: true, clicked: true };
    }
  }
  return { found: false, clicked: false };
}

/* ------------------------------------------------------------------ */
/* 会话 / 风控                                                          */
/* ------------------------------------------------------------------ */

async function readPageState(page, ctx) {
  return ctx.sdk.abortable(page.evaluate(readJoinPageState), ctx.signal);
}

async function readGroup(page, ctx) {
  return ctx.sdk.abortable(page.evaluate(readGroupState), ctx.signal);
}

/** Wait for Facebook's client-rendered group page to expose actionable controls. */
async function waitForGroupState(page, ctx, deadline) {
  const until = Math.min(Date.now() + 8000, Math.max(Date.now() + 500, deadline - 1000));
  let state = await readGroup(page, ctx);
  while (Date.now() < until) {
    const hydrated = String(state.bodyText || '').trim().length >= 120;
    if (hydrated && (state.joinButtons > 0 || state.isMember || state.isPrivate || state.pending
      || state.questions || state.terms || state.blockedMessage)) {
      // Extra settle so React has attached click handlers before we click.
      await sleepAbortable(ctx, 1500);
      return readGroup(page, ctx);
    }
    await sleepAbortable(ctx, 500);
    state = await readGroup(page, ctx);
  }
  return state;
}

/** Poll after clicking Join instead of assuming a fixed 1.2s is enough. */
async function waitForAfterJoinState(page, ctx, deadline) {
  const until = Math.min(Date.now() + 15000, Math.max(Date.now() + 1000, deadline - 1000));
  let state = await readGroup(page, ctx);
  while (Date.now() < until) {
    if (state.isMember || state.pending || state.questions || state.terms || state.blockedMessage) {
      return state;
    }
    await sleepAbortable(ctx, 600);
    state = await readGroup(page, ctx);
  }
  return state;
}

function assertNotLoginPath(page, accountRef, sdk, label) {
  let pathname = '';
  try {
    pathname = new URL(page.url()).pathname;
  } catch {
    pathname = '';
  }
  if (/^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i.test(pathname)) {
    throw new sdk.SkillError(
      'need_human',
      `account ${accountRef} is not logged in while opening ${label}; `
        + 'sign in once in the persistent profile and rerun',
    );
  }
}

function riskFromState(state) {
  return matchRiskControlNotice(selectRiskNoticeText({
    alertText: state?.alertText ?? '',
    bodyText: state?.bodyText ?? '',
    hasMain: Boolean(state?.hasMain),
  }));
}

/** 登录墙/检查点/风控 -> need_human；返回页面状态。 */
async function assertSession(page, ctx, accountRef, label) {
  assertNotLoginPath(page, accountRef, ctx.sdk, label);
  const state = await readPageState(page, ctx);
  if (state.checkpoint || (state.loginForm && !state.hasMain)) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook requires login or human verification for account ${accountRef} while opening ${label}; `
        + 'complete it in the persistent profile',
    );
  }
  const notice = riskFromState(state);
  if (notice) {
    throw new ctx.sdk.SkillError(
      'need_human',
      `Facebook risk-control/rate-limit signal for account ${accountRef} while opening ${label} (${notice}); `
        + 'stop and pause all write actions for at least 24h. No retry will be attempted.',
    );
  }
  return state;
}

/* ------------------------------------------------------------------ */
/* 关键词发现                                                           */
/* ------------------------------------------------------------------ */

function mergeRawResults(target, incoming) {
  const seen = new Set(target.map((item) => item.groupUrl));
  let added = 0;
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (!raw || typeof raw.groupUrl !== 'string' || seen.has(raw.groupUrl)) continue;
    seen.add(raw.groupUrl);
    target.push(raw);
    added += 1;
    if (target.length >= MAX_RAW_RESULTS_PER_PAGE) break;
  }
  return added;
}

function searchUrlFor(keyword) {
  return `https://www.facebook.com/search/groups/?q=${encodeURIComponent(keyword)}`;
}

async function collectSearchPage(page, ctx, keyword, options, deadline) {
  const label = `group search #${refHash(keyword)}`;
  await navigate(page, searchUrlFor(keyword), ctx, deadline, label);
  await assertSession(page, ctx, options.accountRef, label);

  try {
    await ctx.sdk.abortable(
      page.waitForSelector('div[role="main"] a[href], main a[href]', {
        state: 'attached',
        timeout: timeoutFor(deadline, WAIT_RESULTS_MS),
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `no group result links appeared on ${label}; continuing`);
  }

  const results = [];
  const first = await ctx.sdk.abortable(page.evaluate(extractGroupSearchResults), ctx.signal);
  mergeRawResults(results, first?.results);

  for (let round = 0; round < SEARCH_SCROLL_ROUNDS; round += 1) {
    if (Date.now() >= deadline || results.length >= options.maxGroups) break;
    await ctx.sdk.abortable(
      page.evaluate(() => {
        window.scrollBy(0, Math.max(window.innerHeight * 1.5, 1200));
      }),
      ctx.signal,
    );
    await sleepAbortable(ctx, SEARCH_SCROLL_PAUSE_MS);
    const extracted = await ctx.sdk.abortable(page.evaluate(extractGroupSearchResults), ctx.signal);
    mergeRawResults(results, extracted?.results);
  }
  return results;
}

async function discoverByKeywords(page, ctx, options, deadline, addCandidate) {
  let keywordsTried = 0;
  for (const keyword of options.keywords) {
    if (Date.now() >= deadline) {
      log(ctx, 'warn', 'deadline reached during keyword discovery; returning partial groups');
      break;
    }
    if (options.candidateCount() >= options.maxGroups) break;
    keywordsTried += 1;
    progress(
      ctx,
      Math.min(60, 10 + Math.round((50 * keywordsTried) / Math.max(1, options.keywords.length))),
      `discovering groups for keyword ${keywordsTried}/${options.keywords.length}`,
    );
    try {
      const raws = await collectSearchPage(page, ctx, keyword, options, deadline);
      let added = 0;
      for (const raw of raws) {
        const candidate = normalizeCandidate(raw, { keywords: options.keywords });
        if (addCandidate(candidate)) added += 1;
        if (options.candidateCount() >= options.maxGroups) break;
      }
      log(
        ctx,
        'info',
        `group search #${refHash(keyword)}: ${raws.length} card(s), +${added} new candidate(s)`,
      );
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (error instanceof ctx.sdk.SkillError && error.code === 'need_human') throw error;
      log(ctx, 'warn', `group search #${refHash(keyword)} failed: ${scrubMessage(error)}`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 最终结果组装                                                          */
/* ------------------------------------------------------------------ */

function groupRecordFromDecision(d) {
  return {
    targetType: 'group',
    groupId: d.candidate.groupId,
    groupUrl: d.candidate.groupUrl,
    name: d.candidate.name,
    countryCode: d.candidate.countryCode,
    memberCount: d.candidate.memberCount,
    privacy: d.candidate.privacy,
    matchedKeywords: d.candidate.matchedKeywords,
    result: d.result,
    statusReason: d.statusReason,
    joinedAt: d.joinedAt ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* 入口                                                                 */
/* ------------------------------------------------------------------ */

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, timeoutMs: number,
 *   log: Function, progress: Function, sdk: object} }} input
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
        persisted = await readStateFile(derived.dir, fileName, { normalize: normalizeJoinState });
      } catch (error) {
        log(ctx, 'warn', `ignoring unreadable trusted quota state: ${error?.message ?? error}`);
        persisted = null;
      }
    }
    options.state = mergeJoinStates(persisted, emptyJoinState(nowDate), nowDate);
    // quotaUsed 只是下界；持久化计数优先。
    const persistedUsed = quotaUsedFromState(options.state, nowDate);
    options.quota = buildQuota({
      quotaUsed: {
        joinGroupDaily: Math.max(persistedUsed.joinGroupDaily, options.quota.joinGroup.dailyUsed),
        joinGroupHourly: Math.max(persistedUsed.joinGroupHourly, options.quota.joinGroup.hourlyUsed),
      },
      dailyQuota: { joinGroup: options.quota.joinGroup.dailyLimit },
      hourlyQuota: { joinGroup: options.quota.joinGroup.hourlyLimit },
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

  /* -------------------- 候选初始化 -------------------- */
  const candidates = [];
  const seenGroups = new Set();
  const addCandidate = (candidate) => {
    if (!candidate) return false;
    if (seenGroups.has(candidate.groupId) || seenGroups.has(candidate.groupUrl)) return false;
    seenGroups.add(candidate.groupId);
    seenGroups.add(candidate.groupUrl);
    candidates.push(candidate);
    return true;
  };
  options.candidateCount = () => candidates.length;

  let index = 0;
  for (const groupUrl of options.groupUrls) {
    try {
      addCandidate(normalizeCandidate({ groupUrl, source: 'explicit' }, {
        keywords: options.keywords,
        index,
      }));
    } catch (error) {
      throw toSkillError(error, sdk);
    }
    index += 1;
  }

  const decisions = [];
  const attemptDecisions = [];
  const actions = [];
  let handle = null;
  let page = null;
  let result = null;
  let thrown = null;

  const ensureBrowser = async () => {
    if (page) return page;
    let profileDir;
    try {
      profileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
    } catch (error) {
      throw new sdk.SkillError(
        'browser_launch_failed',
        `failed to prepare profile dir for ${options.accountRef}: ${scrubMessage(error)}`,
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
        `failed to launch Chrome: ${scrubMessage(error)}`,
      );
    }
    page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);
    return page;
  };

  const snapshot = (extra = {}) => {
    // 发现即记录：已处理的决策在 decisions 里；中途 need_human/中断时尚未尝试的
    // attemptDecisions（result 仍为 null）也要作为 not_joined + not_attempted 输出，
    // 否则 error.result.groups 会丢掉剩余已发现群。
    const groupRecords = decisions.map(groupRecordFromDecision);
    for (const decision of attemptDecisions) {
      if (decision.result !== null) continue;
      groupRecords.push({
        ...groupRecordFromDecision(decision),
        result: 'not_joined',
        statusReason: 'not_attempted',
      });
    }
    return buildJoinResult({
      dryRun: options.dryRun,
      autoJoin: options.autoJoin,
      accountRef: options.accountRef,
      quota: options.quota,
      state: options.state,
      quotaScope: options.quotaScope,
      warnings: options.warnings,
      planned: attemptDecisions.map((d) => d.candidate),
      groups: groupRecords,
      actions,
      tookMs: Date.now() - startedAt,
      ...extra,
    });
  };

  const throwNeedHuman = (message, extra = {}) => {
    const error = new sdk.SkillError('need_human', message);
    error.result = snapshot(extra);
    error.result.needHuman = true;
    error.state = options.state;
    throw error;
  };

  try {
    /* -------------------- 关键词发现（只读） -------------------- */
    if (options.keywords.length > 0) {
      const browserPage = await ensureBrowser();
      log(
        ctx,
        'info',
        `discovering groups by ${options.keywords.length} keyword(s); `
          + `maxGroups=${options.maxGroups} explicit=${options.groupUrls.length}`,
      );
      await discoverByKeywords(browserPage, ctx, options, deadline, addCandidate);
      log(ctx, 'info', `discovery done: ${candidates.length} unique group candidate(s)`);
    }

    const plan = planJoinGroups({
      candidates,
      keywords: options.keywords,
      autoJoin: options.autoJoin,
      maxJoins: options.maxJoins,
      blacklist: options.blacklist,
      ledger: options.ledger,
      now: nowDate,
      lookbackDays: options.lookbackDays,
    });
    const planned = plan.planned;

    for (const decision of plan.decisions) {
      if (decision.result === null && planned.includes(decision.candidate)) {
        attemptDecisions.push(decision);
      } else {
        decisions.push(decision);
      }
    }

    /* -------------------- dryRun：只出计划，不点按钮 -------------------- */
    if (options.dryRun) {
      const at = new Date().toISOString();
      const selected = [];
      for (const decision of attemptDecisions) {
        if (consumeQuota(options.quota)) {
          // dryRun 只消耗内存配额预演，不落盘。
          decision.result = 'not_joined';
          decision.statusReason = 'dry_run';
          actions.push({
            groupId: decision.candidate.groupId,
            groupUrl: decision.candidate.groupUrl,
            groupName: decision.candidate.name,
            result: null,
            status: 'planned',
            at,
          });
          selected.push(decision);
        } else {
          decision.result = 'not_joined';
          decision.statusReason = 'quota_exceeded';
        }
        decisions.push(decision);
      }
      attemptDecisions.length = 0;
      attemptDecisions.push(...selected);
      log(
        ctx,
        'info',
        `dry run: ${selected.length} planned group(s), ${decisions.length} total; `
          + 'no join button will be clicked',
      );
      progress(ctx, 100, 'dry run complete');
      result = snapshot();
      return result;
    }

    /* -------------------- autoJoin=false：记录下来，不点按钮 -------------------- */
    if (!options.autoJoin) {
      log(ctx, 'info', 'autoJoin disabled: all candidates recorded as not_joined/auto_join_disabled');
      progress(ctx, 100, 'autoJoin disabled');
      result = snapshot();
      return result;
    }

    if (attemptDecisions.length === 0) {
      log(ctx, 'info', 'no group is eligible for auto-join');
      progress(ctx, 100, 'done');
      result = snapshot();
      return result;
    }

    /* -------------------- 真实加入 -------------------- */
    const browserPage = await ensureBrowser();
    let writes = 0;
    const total = attemptDecisions.length;

    for (let position = 0; position < attemptDecisions.length; position += 1) {
      const decision = attemptDecisions[position];
      const candidate = decision.candidate;

      if (Date.now() >= deadline) {
        decision.result = 'not_joined';
        decision.statusReason = 'deadline_reached';
        decisions.push(decision);
        continue;
      }
      if (!quotaAvailable(options.quota)) {
        decision.result = 'not_joined';
        decision.statusReason = 'quota_exceeded';
        decisions.push(decision);
        continue;
      }

      progress(
        ctx,
        Math.min(95, 10 + Math.round((85 * (position + 1)) / total)),
        `join attempt ${position + 1}/${total} (${refHash(candidate.groupUrl)})`,
      );

      try {
        await navigate(browserPage, candidate.groupUrl, ctx, deadline, `group #${refHash(candidate.groupUrl)}`);
        await assertSession(browserPage, ctx, options.accountRef, `group #${refHash(candidate.groupUrl)}`);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        if (error?.code === 'need_human') throw error;
        decision.result = 'not_joined';
        decision.statusReason = 'page_load_timeout';
        decisions.push(decision);
        log(ctx, 'warn', `open group #${refHash(candidate.groupUrl)} failed: ${scrubMessage(error)}`);
        continue;
      }

      let before;
      try {
        before = await waitForGroupState(browserPage, ctx, deadline);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throwNeedHuman(
          `could not read group #${refHash(candidate.groupUrl)} (${scrubMessage(error)}); no retry.`,
          { errorCode: 'need_human' },
        );
      }

      const beforeRisk = riskFromState(before);
      if (beforeRisk) {
        throwNeedHuman(
          `Facebook risk-control/rate-limit signal detected on group #${refHash(candidate.groupUrl)} `
            + `(${beforeRisk}); stopped after ${writes} action(s). No retry will be attempted.`,
          { errorCode: 'need_human' },
        );
      }

      if (before.isMember) {
        decision.result = 'already_member';
        decision.statusReason = 'already_member';
        decisions.push(decision);
        continue;
      }
      if (before.isPrivate) {
        decision.result = 'private';
        decision.statusReason = 'private_group';
        decisions.push(decision);
        continue;
      }
      if (before.questions) {
        decision.result = 'requires_questions';
        decision.statusReason = 'requires_questions';
        decisions.push(decision);
        continue;
      }
      if (before.terms) {
        decision.result = 'requires_questions';
        decision.statusReason = 'terms_required';
        decisions.push(decision);
        continue;
      }
      if (before.pending) {
        decision.result = 'pending_approval';
        decision.statusReason = null;
        decisions.push(decision);
        continue;
      }
      if (before.blockedMessage) {
        decision.result = 'blocked';
        decision.statusReason = 'blocked';
        decisions.push(decision);
        continue;
      }
      if (!before.joinButtons) {
        decision.result = 'not_joined';
        decision.statusReason = 'join_button_not_found';
        decisions.push(decision);
        continue;
      }

      let click;
      try {
        click = await sdk.abortable(browserPage.evaluate(clickJoinButton), signal);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        // click 可能已经派发；记录可能已提交的加入动作并停止。
        decision.result = 'not_joined';
        decision.statusReason = 'join_unconfirmed';
        consumeQuota(options.quota);
        options.state = bumpJoinState(options.state, nowDate);
        actions.push({
          groupId: candidate.groupId,
          groupUrl: candidate.groupUrl,
          groupName: candidate.name,
          result: 'not_joined',
          status: 'not_joined',
          at: new Date().toISOString(),
        });
        decisions.push(decision);
        throwNeedHuman(
          `click on Join for group #${refHash(candidate.groupUrl)} could not be confirmed as dispatched `
            + `(${scrubMessage(error)}); stopped, no retry.`,
          { errorCode: 'join_unconfirmed' },
        );
      }

      if (!click?.found || !click?.clicked) {
        decision.result = 'not_joined';
        decision.statusReason = 'join_button_not_found';
        decisions.push(decision);
        continue;
      }

      // 点击已派发：先扣配额、落状态，再读结果；即使后续读取失败也不会重复加群。
      writes += 1;
      consumeQuota(options.quota);
      options.state = bumpJoinState(options.state, nowDate);
      const at = new Date().toISOString();

      let after;
      try {
        after = await waitForAfterJoinState(browserPage, ctx, deadline);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        decision.result = 'not_joined';
        decision.statusReason = 'join_unconfirmed';
        actions.push({
          groupId: candidate.groupId,
          groupUrl: candidate.groupUrl,
          groupName: candidate.name,
          result: 'not_joined',
          status: 'not_joined',
          at,
        });
        decisions.push(decision);
        throwNeedHuman(
          `Join was dispatched for group #${refHash(candidate.groupUrl)} but the result could not be read `
            + `(${scrubMessage(error)}); stopped, no retry.`,
          { errorCode: 'join_unconfirmed' },
        );
      }

      const afterRisk = riskFromState(after);
      if (afterRisk) {
        decision.result = 'blocked';
        decision.statusReason = 'blocked';
        decisions.push(decision);
        actions.push({
          groupId: candidate.groupId,
          groupUrl: candidate.groupUrl,
          groupName: candidate.name,
          result: 'blocked',
          status: 'blocked',
          at,
        });
        throwNeedHuman(
          `Facebook risk-control/rate-limit signal after clicking Join on group `
            + `#${refHash(candidate.groupUrl)} (${afterRisk}); stopped after ${writes} action(s). `
            + 'Pause all write actions for at least 24h. No retry will be attempted.',
          { errorCode: 'need_human' },
        );
      }

      if (after.questions || after.terms) {
        decision.result = 'requires_questions';
        decision.statusReason = after.terms ? 'terms_required' : 'requires_questions';
        // 不回答问题、不勾选条款：打开对话框后不提交，交由人工处理。
      } else if (after.isMember) {
        decision.result = 'joined';
        decision.statusReason = null;
        decision.joinedAt = new Date().toISOString();
      } else if (after.pending) {
        decision.result = 'pending_approval';
        decision.statusReason = null;
      } else if (after.blockedMessage) {
        decision.result = 'blocked';
        decision.statusReason = 'blocked';
      } else {
        decision.result = 'not_joined';
        decision.statusReason = 'join_unconfirmed';
      }

      decisions.push(decision);
      actions.push({
        groupId: candidate.groupId,
        groupUrl: candidate.groupUrl,
        groupName: candidate.name,
        result: decision.result,
        status: decision.result,
        at,
      });
      log(ctx, 'info', `join attempt #${refHash(candidate.groupUrl)} -> ${decision.result}`);

      if (position < attemptDecisions.length - 1) {
        const delay = nextJoinDelayMs();
        await sleepAbortable(ctx, delay);
      }
    }

    result = snapshot();
    log(
      ctx,
      'info',
      `done: ${result.counts.joined} joined, ${result.counts.pending_approval} pending, `
        + `${result.counts.requires_questions} need questions, ${result.counts.not_joined} not joined, `
        + `${result.counts.private} private, ${result.counts.already_member} already member`,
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
    }
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响结果。
      }
    }
  }
}
