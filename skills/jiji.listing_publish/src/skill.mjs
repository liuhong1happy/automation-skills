// skill: jiji.listing_publish@0.2.0
//
// 用 jiji-main 的持久 profile 在 jiji.ng 发布车源，走站点的两页向导：
//   - 第 1 页 /add-free-ad.html：类目 Cars -> "Choose, how to sell your car"
//     弹窗选 Post advert -> 州/区 -> 5–20 张图 -> Continue/Next。
//   - 第 2 页：Make / Model / Year / Color / Condition / Transmission /
//     尼日利亚本地电话 / Description(≤350) / Price -> 最终提交。
//   - dryRun 默认 true：两页都填完并截图，但绝不点最终提交。
//   - dryRun=false 才提交；提交后必须回查详情页/我的车源列表拿到 listingUrl。
//     拿不到确认时抛 need_human（不能报 failed，否则服务端会自动重试造成重复发布）。
//   - 图片下载失败只跳过并计数，不阻断发布。
//   - 向导因限流/免费额度/维护不出现时抛 rate_limited（确定未提交，稍后重试）。
//
// 站点限制（实测）：描述 ≤350 字符；Cars 类目 5–20 张图、单张 ≤10MB；
// 电话只收 0 + 10 位本地格式；入口 /add-free-ad.html。
//
// 向导步骤靠 DOM 字段判定（classifyJijiPage），不只看按钮文案（站点中英混排且会改版）。
//
// 错误码：invalid_params（参数不合法）/ artifact_write_failed /
//         account_not_logged_in / selector_timeout（某一步/字段没出现，带最后状态）/
//         publish_failed（提交前失败）/ browser_launch_failed /
//         rate_limited（限流/额度/维护）/ need_human（已提交但无法确认结果）。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  IMAGE_MAX_BYTES,
  IMAGE_MIN,
  POST_ADVERT_LABEL,
  ParamError,
  SITE_ORIGIN,
  buildPage1Fields,
  buildPage2Fields,
  buildPublishResult,
  classifyJijiPage,
  imageCountGate,
  isAllowedJijiHost,
  looksLikeSellChoiceDialog,
  matchRateLimitNotice,
  normalizeParams,
  selectNoticeText,
  summarizeWizardState,
} from './lib.mjs';

export const id = 'jiji.listing_publish';
export const version = '0.2.0';

const NAV_TIMEOUT_MAX = 45000;
const CONFIRM_TIMEOUT_MAX = 30000;
const IMAGE_TOTAL_BYTES = 60 * 1024 * 1024;
// 两页向导的每次跳转最多等 15s；"Choose, how to sell your car" 弹窗最多等 5s。
const PAGE_TRANSITION_TIMEOUT_MS = 15000;
const SELL_CHOICE_WAIT_MS = 5000;
const AREA_WAIT_MS = 5000;
// jiji.ng 有 Cloudflare；真 Chrome 一般能自动过，超过 15s 仍停在验证页就交人工。
const CHALLENGE_GRACE_MS = 15000;
const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|attention required|ddos-guard|正在进行安全验证/i;

// 站点实测（ops/promotion/channels/jiji.md）：发布入口是 /add-free-ad.html；
// /post-ad 与 /sell 是旧版本/跳转入口，保留作回退。
const POST_AD_URLS = Object.freeze([
  `${SITE_ORIGIN}/add-free-ad.html`,
  'https://www.jiji.ng/add-free-ad.html',
  `${SITE_ORIGIN}/post-ad`,
  `${SITE_ORIGIN}/sell`,
]);

const MY_ADS_URLS = Object.freeze([
  `${SITE_ORIGIN}/my-ads`,
  'https://www.jiji.ng/my-ads',
]);

function isAbortError(sdk, error) {
  return (typeof sdk.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function asSkillError(sdk, error, fallbackCode = 'publish_failed', submitted = false) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  if (isAbortError(sdk, error)) return error;
  // 提交按钮已经点过：任何无法归类的异常都只能转人工，不能报 failed。
  if (submitted && error?.code !== 'need_human') {
    return new sdk.SkillError('need_human', `已提交但确认过程出错：${error?.message ?? error}`);
  }
  if (error?.name === 'SkillError') return error;
  return new sdk.SkillError(fallbackCode, error?.message ?? String(error));
}

function remainingMs(sdk, deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('publish_failed', 'run timed out');
  return left;
}

function progress(ctx, pct, note) {
  try {
    ctx.progress(pct, note);
  } catch {
    // 进度通知失败不影响执行。
  }
}

function isLoginUrl(raw) {
  try {
    return /\/login(?:[/?#]|$)/.test(new URL(raw).pathname);
  } catch {
    return false;
  }
}

function isPostAdUrl(raw) {
  try {
    // /add-free-ad.html 也是发布表单页，不能当成详情页返回。
    return /\/(?:post-ad|sell|add-free-ad)(?:\.html)?(?:[/?#]|$)/.test(new URL(raw).pathname.toLowerCase());
  } catch {
    return false;
  }
}

/** 详情页判定：jiji.ng 主机且路径不像发帖/登录页。 */
function isListingUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!isAllowedJijiHost(url.hostname)) return false;
  if (isLoginUrl(raw) || isPostAdUrl(raw)) return false;
  const pathname = url.pathname.toLowerCase();
  return /\/(?:cars|vehicles|ad)\/[^/]+/.test(pathname) || /-\d{5,}\/?$/.test(pathname);
}

/** 读错误/提示容器里的限流文案；正常页面/只看 UGC 正文时返回 null。 */
async function readNotice(page, sdk, signal) {
  try {
    const signals = await readWizardSignals(page, sdk, signal);
    return matchRateLimitNotice(signals.noticeText);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return null;
  }
}

/** 发布表单没出现且页面有明确限流提示时，报可稍后重试的 rate_limited。 */
async function rejectIfRateLimited(page, sdk, signal) {
  const notice = await readNotice(page, sdk, signal);
  if (notice) {
    throw new sdk.SkillError(
      'rate_limited',
      `Jiji 暂时不能发布（${notice}）；本次未提交，可稍后重试`,
    );
  }
}

/** Cloudflare 验证页最多等 15s；过不去交人工（不是 rate_limited，也不是可重试失败）。 */
async function settleChallenge(page, sdk, signal, deadline) {
  const started = Date.now();
  await sdk.abortable(sdk.sleep(300), signal);
  while (Date.now() < deadline) {
    let text = '';
    try {
      text = await sdk.abortable(
        page.evaluate(() => (document.body?.innerText || '').slice(0, 2000)),
        signal,
      );
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      text = '';
    }
    if (!CHALLENGE_RE.test(text)) return;
    if (Date.now() - started >= CHALLENGE_GRACE_MS) {
      throw new sdk.SkillError(
        'need_human',
        `Jiji Cloudflare 验证页超过 ${Math.round(CHALLENGE_GRACE_MS / 1000)}s 未通过；`
          + '请在有头 Chrome 里手动完成验证后重跑',
      );
    }
    await sdk.abortable(sdk.sleep(1000), signal);
  }
  throw new sdk.SkillError('need_human', 'Jiji Cloudflare 验证页未通过（执行预算耗尽）');
}

async function gotoPage(page, url, sdk, signal, deadline) {
  let response;
  try {
    response = await sdk.abortable(
      page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remainingMs(sdk, deadline), NAV_TIMEOUT_MAX),
      }),
      signal,
    );
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    throw new sdk.SkillError('publish_failed', `navigation failed: ${error?.message ?? error}`);
  }
  if (response && typeof response.status === 'function' && response.status() >= 500) {
    throw new sdk.SkillError('publish_failed', `page returned HTTP ${response.status()}: ${url}`);
  }
  await settleChallenge(page, sdk, signal, deadline);
  return response;
}

async function firstExisting(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count()) > 0) return { locator, selector };
  }
  return null;
}

/** 只返回可见控件；向导页面常有隐藏的旧字段/按钮，不能点到它们。 */
async function firstVisibleExisting(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count()) > 0 && await locator.isVisible().catch(() => false)) {
      return { locator, selector };
    }
  }
  return null;
}

/** 第 2 页字段是异步渲染的；每个字段给最多 10s 的出现时间。 */
async function waitForVisibleField(page, selectors, { sdk, signal, timeoutMs = 10000 }) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const field = await firstVisibleExisting(page, selectors);
    if (field) return field;
    await sdk.abortable(sdk.sleep(300), signal);
  }
  return null;
}

async function hasLoginForm(page, sdk, signal) {
  try {
    return await sdk.abortable(page.evaluate(() => Boolean(
      document.querySelector('input[name="password"], input[type="password"]'),
    )), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return false;
  }
}

async function hasListingForm(page, sdk, signal) {
  try {
    return await sdk.abortable(page.evaluate(() => Boolean(
      document.querySelector('input[type="file"]')
      || document.querySelector('textarea')
      || document.querySelector('input[name*="price" i], input[inputmode="numeric"], input[type="number"]'),
    )), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return false;
  }
}

async function openPostAdPage(page, sdk, signal, deadline, accountRef, ctx) {
  let lastError = null;

  for (const url of POST_AD_URLS) {
    try {
      await gotoPage(page, url, sdk, signal, deadline);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      // Cloudflare 需要人工时不换 URL 重试，直接交人工。
      if (error?.code === 'need_human') throw error;
      lastError = error;
      continue;
    }
    if (isLoginUrl(page.url()) || await hasLoginForm(page, sdk, signal)) {
      throw new sdk.SkillError('account_not_logged_in', `account ${accountRef} is not logged in`);
    }
    if (await hasListingForm(page, sdk, signal)) return;
    await rejectIfRateLimited(page, sdk, signal);
  }

  // 直接 URL 都不像发布表单时，回首页找 SELL / Post Ad 入口。
  try {
    await gotoPage(page, SITE_ORIGIN, sdk, signal, deadline);
    const entry = await firstExisting(page, [
      'a[href*="add-free-ad"]',
      'a[href*="/post-ad"]',
      'a[href*="/sell"]',
      'a[href*="post-ad"]',
    ]);
    if (entry) {
      await sdk.abortable(entry.locator.click({ timeout: Math.min(remainingMs(sdk, deadline), 15000) }), signal);
      if (isLoginUrl(page.url()) || await hasLoginForm(page, sdk, signal)) {
        throw new sdk.SkillError('account_not_logged_in', `account ${accountRef} is not logged in`);
      }
      if (await hasListingForm(page, sdk, signal)) return;
      await rejectIfRateLimited(page, sdk, signal);
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    if (error?.code === 'account_not_logged_in'
      || error?.code === 'rate_limited'
      || error?.code === 'need_human') {
      throw error;
    }
    lastError = lastError ?? error;
  }

  await rejectIfRateLimited(page, sdk, signal);
  throw new sdk.SkillError(
    'selector_timeout',
    `未找到发布车源表单（入口 /add-free-ad.html 未出现表单；登录态可能失效或页面改版）`
      + `${lastError ? `：${lastError.message ?? lastError}` : ''}`,
  );
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 填一个字段：<select> 按 label 精确匹配（再退回 value），其它控件先 fill，
 * 再尝试点到带匹配文字的 [role="option"]（Jiji 很多下拉是自定义组件）。
 */
/**
 * 在「控件自己的」下拉列表里点匹配项。绝不扫描全局 ul li：
 * 页面导航/页脚也有 li，误点会把浏览器带离表单。
 */
async function clickMatchingOption(control, text, sdk, signal) {
  return sdk.abortable(
    control.evaluate((element, needle) => {
      const idRef = element.getAttribute('aria-controls') || element.getAttribute('aria-owns') || '';
      let listbox = null;
      for (const id of idRef.split(/\s+/).filter(Boolean)) {
        const candidate = document.getElementById(id);
        if (candidate) {
          listbox = candidate;
          break;
        }
      }
      if (!listbox) {
        const wrapper = element.closest('[role="combobox"], [class*="select" i], [class*="dropdown" i]');
        listbox = wrapper?.querySelector('[role="listbox"]') ?? null;
      }
      if (!listbox) {
        // 最后只接受当前可见的 role=listbox；不接受普通 ul li。
        const visible = [...document.querySelectorAll('[role="listbox"]')]
          .filter((node) => node.getBoundingClientRect().height > 0);
        listbox = visible[visible.length - 1] ?? null;
      }
      if (!listbox) return false;
      const options = [...listbox.querySelectorAll('[role="option"], li')];
      const match = options.find((option) => (option.innerText || option.textContent || '')
        .toLowerCase()
        .includes(needle));
      if (!match) return false;
      match.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      match.click();
      return true;
    }, String(text).toLowerCase()),
    signal,
  );
}

async function selectOrFill(page, field, value, { sdk, signal, deadline, ctx, label, autocomplete = true }) {
  if (!field) throw new sdk.SkillError('selector_timeout', `${label} field not found`);
  const text = String(value ?? '');
  const tag = await sdk.abortable(field.locator.evaluate((el) => el.tagName.toLowerCase()), signal);

  // 自定义下拉（div[role=combobox]）：点开再点匹配的 option。
  if (!['input', 'select', 'textarea'].includes(tag)) {
    await clickControl(page, field, { sdk, signal, deadline, label: `${label} dropdown` });
    await sdk.abortable(sdk.sleep(600), signal);
    const picked = await clickMatchingOption(field.locator, text, sdk, signal);
    if (!picked) {
      throw new sdk.SkillError(
        'selector_timeout',
        `could not pick ${label} option "${text}" from the custom dropdown`,
      );
    }
    return 'combobox';
  }

  if (tag === 'select') {
    try {
      await sdk.abortable(
        field.locator.selectOption(
          { label: new RegExp(`^\\s*${escapeRegExp(text)}\\s*$`, 'i') },
          { timeout: remainingMs(sdk, deadline) },
        ),
        signal,
      );
      return 'select-label';
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      try {
        await sdk.abortable(field.locator.selectOption(text, { timeout: 5000 }), signal);
        return 'select-value';
      } catch (error2) {
        if (isAbortError(sdk, error2)) throw error2;
        throw new sdk.SkillError(
          'publish_failed',
          `failed to select ${label} "${text}": ${error2?.message ?? error2}`,
        );
      }
    }
  }

  try {
    await sdk.abortable(field.locator.fill(text, { timeout: remainingMs(sdk, deadline) }), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    throw new sdk.SkillError('publish_failed', `failed to fill ${label}: ${error?.message ?? error}`);
  }

  // 自定义下拉/自动补全：等 600ms，有匹配项就用 DOM click 选第一条。
  // 正文/电话/价格是自由文本，不点建议列表，避免误点页面上的其它 li。
  if (!autocomplete) return 'text';
  try {
    await sdk.abortable(sdk.sleep(600), signal);
    const picked = await clickMatchingOption(field.locator, text, sdk, signal);
    if (picked) return 'option';
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    ctx.log('warn', `autocomplete option for ${label} not clicked: ${error?.message ?? error}`);
  }
  return 'text';
}

/** 点击控件；Playwright hit-target 被浮层挡住时退回 DOM click。 */
async function clickControl(page, control, { sdk, signal, deadline, label }) {
  try {
    await sdk.abortable(
      control.locator.click({ timeout: Math.min(remainingMs(sdk, deadline), 15000) }),
      signal,
    );
    return;
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    try {
      await sdk.abortable(
        control.locator.evaluate((element) => {
          element.scrollIntoView({ block: 'center' });
          element.click();
        }),
        signal,
      );
    } catch (error2) {
      if (isAbortError(sdk, error2)) throw error2;
      throw new sdk.SkillError(
        'publish_failed',
        `failed to click ${label}: ${error2?.message ?? error2}`,
      );
    }
  }
}

/**
 * 页面上下文：探测向导步骤所需的字段/弹窗信号。只用结构选择器，不依赖按钮文案；
 * 所有字段选择器都限定 input/select/textarea，避免把包装 div 当成控件。
 */
function readWizardSignalsInPage() {
  const has = (selector) => Boolean(document.querySelector(selector));
  const dialog = document.querySelector('[role="dialog"]');
  const dialogButtons = dialog ? [...dialog.querySelectorAll('button, [role="button"]')] : [];
  const signals = {
    path: window.location.pathname.toLowerCase(),
    url: window.location.href,
    hasLoginPassword: has('input[name="password"], input[type="password"]'),
    hasFileInput: has('input[type="file"]'),
    hasCategory: has('select[name*="category" i], input[name*="category" i], select[aria-label*="category" i], input[aria-label*="category" i], [role="combobox"][aria-label*="category" i]'),
    hasState: has('select[name*="state" i], select[name*="region" i], input[name*="state" i], select[aria-label*="state" i], input[aria-label*="state" i], [role="combobox"][aria-label*="state" i], [role="combobox"][aria-label*="region" i], [role="combobox"][aria-label*="location" i]'),
    hasArea: has('select[name*="area" i], select[name*="city" i], input[name*="area" i], select[aria-label*="area" i], input[aria-label*="area" i], [role="combobox"][aria-label*="area" i], [role="combobox"][aria-label*="city" i]'),
    hasMake: has('select[name*="make" i], input[name*="make" i], select[aria-label*="make" i], input[aria-label*="make" i], [role="combobox"][aria-label*="make" i]'),
    hasModel: has('select[name*="model" i], input[name*="model" i], select[aria-label*="model" i], input[aria-label*="model" i], [role="combobox"][aria-label*="model" i]'),
    hasYear: has('select[name*="year" i], input[name*="year" i], select[aria-label*="year" i], input[aria-label*="year" i], [role="combobox"][aria-label*="year" i]'),
    hasColor: has('select[name*="color" i], input[name*="color" i], select[aria-label*="color" i], input[aria-label*="color" i], [role="combobox"][aria-label*="color" i]'),
    hasCondition: has('select[name*="condition" i], input[name*="condition" i], select[aria-label*="condition" i], input[aria-label*="condition" i], [role="combobox"][aria-label*="condition" i]'),
    hasTransmission: has('select[name*="transmission" i], input[name*="transmission" i], select[aria-label*="transmission" i], input[aria-label*="transmission" i], [role="combobox"][aria-label*="transmission" i]'),
    hasPhone: has('input[type="tel"], input[name*="phone" i], input[aria-label*="phone" i]'),
    hasDescription: has('textarea[name*="description" i], textarea'),
    hasPrice: has('input[name*="price" i], input[inputmode="numeric"], input[type="number"]'),
  };
  const formFlags = [
    'hasFileInput', 'hasCategory', 'hasState', 'hasArea', 'hasMake', 'hasModel', 'hasYear',
    'hasColor', 'hasCondition', 'hasTransmission', 'hasPhone', 'hasDescription', 'hasPrice',
  ];
  signals.hasFormFields = formFlags.some((key) => signals[key]);
  signals.bodyText = (document.body?.innerText || '').slice(0, 4000);
  // 只收错误/提示容器，避免把车源标题/描述里的普通文字当限流。
  signals.alertText = [...document.querySelectorAll(
    '[role="alert"], [role="alertdialog"], .alert, .alert-danger, .error, .errors, [data-testid*="error" i], .Toastify__toast',
  )]
    .map((element) => element.innerText || '')
    .join('\n')
    .slice(0, 4000);
  signals.dialogText = dialog ? (dialog.innerText || '').slice(0, 2000) : '';
  signals.dialogButtonLabels = dialogButtons
    .map((button) => (button.innerText || button.textContent || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return signals;
}

async function readWizardSignals(page, sdk, signal) {
  const raw = await sdk.abortable(page.evaluate(readWizardSignalsInPage), signal);
  const hasPostAdvertDialog = looksLikeSellChoiceDialog({
    headingText: raw.dialogText,
    buttonLabels: raw.dialogButtonLabels,
  });
  const noticeText = selectNoticeText({
    alertText: raw.alertText,
    bodyText: raw.bodyText,
    hasFormFields: raw.hasFormFields,
  });
  return { ...raw, hasPostAdvertDialog, noticeText, listingPath: isListingUrl(raw.url) };
}

/**
 * 有界等待某个向导步骤出现；期间每一轮都检查限流提示。
 * 超时抛 selector_timeout 并带上最后的页面状态，方便人工判断卡在哪。
 */
async function waitForWizardStep(page, accepted, { sdk, signal, deadline, label }) {
  const end = Math.min(deadline, Date.now() + PAGE_TRANSITION_TIMEOUT_MS);
  let last = null;
  while (Date.now() < end) {
    try {
      last = await readWizardSignals(page, sdk, signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      await sdk.abortable(sdk.sleep(300), signal);
      continue;
    }
    const step = classifyJijiPage(last);
    if (accepted.includes(step)) return { step, signals: last };
    const notice = matchRateLimitNotice(last.noticeText);
    if (notice) {
      throw new sdk.SkillError(
        'rate_limited',
        `Jiji 暂时不能发布（${notice}）；本次未提交，可稍后重试`,
      );
    }
    await sdk.abortable(sdk.sleep(500), signal);
  }
  throw new sdk.SkillError(
    'selector_timeout',
    `Jiji 向导没有进入 ${label}；最后状态 ${last ? summarizeWizardState(last) : 'unknown'}`,
  );
}

/** 在所有可见 <select> 里找包含指定 option 的一个；用于两级类目/州-区联动。 */
async function findVisibleSelectWithOption(page, text) {
  const selects = page.locator('select');
  const count = await selects.count();
  for (let index = 0; index < count; index += 1) {
    const locator = selects.nth(index);
    if (!await locator.isVisible().catch(() => false)) continue;
    const has = await locator.evaluate((element, needle) => [...element.options]
      .some((option) => (option.textContent || '').trim().toLowerCase() === needle.toLowerCase()), text);
    if (has) return { locator, selector: `select:nth-of-type(${index + 1})` };
  }
  return null;
}

async function fillCategory(page, category, { sdk, signal, deadline, ctx }) {
  const field = await firstVisibleExisting(page, [
    'select[name*="category" i]',
    'select[name*="subcategory" i]',
    'select[aria-label*="category" i]',
    'input[aria-label*="category" i]',
    '[role="combobox"][aria-label*="category" i]',
  ]);
  if (!field) {
    ctx.log('info', `category control not found; assuming "${category}" is already selected`);
    return false;
  }
  const wanted = category === 'cars' ? 'Cars' : category;
  const tag = await sdk.abortable(
    field.locator.evaluate((element) => element.tagName.toLowerCase()),
    signal,
  );

  if (tag === 'select') {
    const options = await sdk.abortable(
      field.locator.evaluate((element) => [...element.options]
        .map((option) => (option.textContent || '').trim())),
      signal,
    );
    const hasWanted = options.some((option) => option.toLowerCase() === wanted.toLowerCase());
    // 站点实测可能两级：Category=Vehicles -> 子类 Cars。
    if (!hasWanted && options.some((option) => /^vehicles?$/i.test(option))) {
      await selectOrFill(page, field, 'Vehicles', { sdk, signal, deadline, ctx, label: 'category' });
      const sub = await firstVisibleExisting(page, [
        'select[name*="subcategory" i]',
        'select[name*="sub-category" i]',
        'select[aria-label*="subcategory" i]',
      ]) ?? await findVisibleSelectWithOption(page, wanted);
      if (sub) {
        await selectOrFill(page, sub, wanted, { sdk, signal, deadline, ctx, label: 'subcategory' });
        ctx.log('info', `category selected: Vehicles -> ${wanted}`);
        return true;
      }
    }
  }

  await selectOrFill(page, field, wanted, { sdk, signal, deadline, ctx, label: 'category' });
  ctx.log('info', `category selected: ${wanted}`);
  return true;
}

/** 第 1 页位置：先选州/地区，再等区/城市出现并选择。 */
async function fillRegion(page, state, area, { sdk, signal, deadline, ctx }) {
  const stateField = await firstVisibleExisting(page, [
    'select[name*="state" i]',
    'select[name*="region" i]',
    'select[name*="location" i]',
    'input[name*="state" i]',
    'input[name*="region" i]',
    'input[placeholder*="state" i]',
    'input[placeholder*="location" i]',
    'input[aria-label*="state" i]',
    '[role="combobox"][aria-label*="state" i]',
    '[role="combobox"][aria-label*="region" i]',
    '[role="combobox"][aria-label*="location" i]',
  ]);
  if (!stateField) {
    throw new sdk.SkillError('selector_timeout', 'page 1 state/location field not found');
  }
  await selectOrFill(page, stateField, state, { sdk, signal, deadline, ctx, label: 'state' });
  ctx.log('info', `state selected: ${state}`);

  const end = Math.min(deadline, Date.now() + AREA_WAIT_MS);
  let areaField = null;
  while (Date.now() < end) {
    areaField = await firstVisibleExisting(page, [
      'select[name*="area" i]',
      'select[name*="city" i]',
      'input[name*="area" i]',
      'input[name*="city" i]',
      'input[placeholder*="area" i]',
      'input[aria-label*="area" i]',
      '[role="combobox"][aria-label*="area" i]',
      '[role="combobox"][aria-label*="city" i]',
    ]);
    if (areaField) {
      // 区/城市通常是 state 选完后异步填充的 <select>；等它有选项且非 disabled。
      let ready = true;
      try {
        ready = await sdk.abortable(
          areaField.locator.evaluate((element) => (
            element.tagName.toLowerCase() !== 'select'
            || (!element.disabled && element.options.length > 1)
          )),
          signal,
        );
      } catch (error) {
        if (isAbortError(sdk, error)) throw error;
      }
      if (ready) break;
    }
    await sdk.abortable(sdk.sleep(500), signal);
  }
  if (!areaField) {
    throw new sdk.SkillError(
      'selector_timeout',
      'page 1 area/city field did not appear after selecting state',
    );
  }
  await selectOrFill(page, areaField, area, { sdk, signal, deadline, ctx, label: 'area' });
  ctx.log('info', `area selected: ${area}`);
}

async function attachImages(page, imageFiles, sdk, signal, deadline, ctx) {
  if (imageFiles.length === 0) return 0;

  const inputs = page.locator('input[type="file"]');
  const slots = await inputs.count();
  if (slots === 0) {
    // 用户明确给了图片却找不到上传控件：这是结构/页面问题，不能悄悄少图。
    throw new sdk.SkillError('selector_timeout', 'image upload input not found');
  }

  try {
    await sdk.abortable(
      inputs.first().setInputFiles(imageFiles, { timeout: remainingMs(sdk, deadline) }),
      signal,
    );
    ctx.log('info', `attached ${imageFiles.length} image(s) to first file input`);
    return imageFiles.length;
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    ctx.log('warn', `batch file input failed (${error?.message ?? error}); trying one per slot`);
  }

  let attached = 0;
  for (let index = 0; index < imageFiles.length && index < slots; index += 1) {
    try {
      await sdk.abortable(
        inputs.nth(index).setInputFiles(imageFiles[index], { timeout: Math.min(remainingMs(sdk, deadline), 15000) }),
        signal,
      );
      attached += 1;
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      ctx.log('warn', `failed to attach image ${imageFiles[index]}: ${error?.message ?? error}`);
    }
  }
  if (attached === 0) {
    throw new sdk.SkillError('publish_failed', 'failed to attach any image to the upload control');
  }
  return attached;
}

/** 上传后数一下真实出现的预览图/已选文件，防止站点静默丢图。 */
async function countAttachedImages(page, sdk, signal) {
  try {
    return await sdk.abortable(page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input[type="file"]')];
      const inputCount = inputs.reduce((sum, input) => sum + (input.files?.length || 0), 0);
      const previews = new Set();
      const add = (img) => {
        if (img && img.getBoundingClientRect().width > 0) previews.add(img);
      };
      for (const selector of [
        '[data-testid*="photo" i] img',
        '[class*="photo" i] img',
        '[class*="preview" i] img',
        '[class*="upload" i] img',
      ]) {
        for (const img of document.querySelectorAll(selector)) add(img);
      }
      for (const img of document.querySelectorAll('img')) {
        const src = img.currentSrc || img.src || '';
        if (src.startsWith('blob:') || src.startsWith('data:image')) add(img);
      }
      return { inputCount, previewCount: previews.size };
    }), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return { inputCount: 0, previewCount: 0 };
  }
}

/**
 * 选完 Cars 后站点会弹 "Choose, how to sell your car"：必须点 "Post advert"，
 * 不要点 "Sell and get paid instantly"（那是 Jiji 自己的收车服务，不是分类广告）。
 */
async function handleSellChoiceDialog(page, { sdk, signal, deadline, ctx }) {
  const end = Math.min(deadline, Date.now() + SELL_CHOICE_WAIT_MS);
  let last = null;
  while (Date.now() < end) {
    try {
      last = await readWizardSignals(page, sdk, signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      await sdk.abortable(sdk.sleep(300), signal);
      continue;
    }
    const step = classifyJijiPage(last);
    if (step === 'page2') return { advanced: true, clicked: false };
    if (step === 'sell_choice') {
      // 与 classifyJijiPage 共用 POST_ADVERT_LABEL；同时兼容文案改版（两选项弹窗）。
      const result = await sdk.abortable(
        page.evaluate((labelSource) => {
          const dialog = document.querySelector('[role="dialog"]');
          if (!dialog) return { clicked: false, labels: [] };
          const buttons = [...dialog.querySelectorAll('button, [role="button"]')];
          const textOf = (button) => (button.innerText || button.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
          const labels = buttons.map(textOf).filter(Boolean);
          const labelRe = new RegExp(labelSource, 'i');
          let target = buttons.find((button) => labelRe.test(textOf(button)));
          if (!target && buttons.length === 2) {
            const instant = buttons.find((button) => /sell and get paid|instant|收车|立即出售/i
              .test(textOf(button)));
            if (instant) target = buttons.find((button) => button !== instant) ?? null;
          }
          if (!target) return { clicked: false, labels };
          target.scrollIntoView({ block: 'center' });
          target.click();
          return { clicked: true, labels };
        }, POST_ADVERT_LABEL.source),
        signal,
      );
      if (!result.clicked) {
        throw new sdk.SkillError(
          'selector_timeout',
          'sell-choice dialog appeared but no Post advert option was found; '
            + `buttons: ${result.labels.join(' | ') || '(none)'}`,
        );
      }
      ctx.log('info', 'chose "Post advert" in the sell-choice dialog');
      await sdk.abortable(sdk.sleep(1000), signal);
      return { advanced: false, clicked: true };
    }
    await sdk.abortable(sdk.sleep(500), signal);
  }
  ctx.log('info', 'no sell-choice dialog detected; continuing');
  return { advanced: false, clicked: false };
}

/**
 * 第 1 页 -> 第 2 页。只按文案找 Continue/Next/Post advert，
 * 绝不在第 1 页点通用 submit（那可能是最终提交）。
 */
async function continueToPage2(page, { sdk, signal, deadline, ctx }) {
  const button = await firstVisibleExisting(page, [
    'button:has-text("Continue")',
    '[role="button"]:has-text("Continue")',
    'button:has-text("Next")',
    '[role="button"]:has-text("Next")',
    'button:has-text("Post advert")',
    'button:has-text("Proceed")',
    'button:has-text("继续")',
    'button:has-text("下一步")',
    '[data-testid*="next" i]',
  ]);
  if (!button) {
    throw new sdk.SkillError(
      'selector_timeout',
      'page 1 continue button not found (expected Continue/Next/Post advert)',
    );
  }
  const label = await sdk.abortable(
    button.locator.evaluate((element) => (element.innerText || element.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()),
    signal,
  );
  // "Post advert/Post Ad" 也可能是某些单页版本的最终提交；点击后若没进入第 2 页，
  // 不能报可重试的 selector_timeout，否则可能重复发布。
  const ambiguous = /post advert|post ad/i.test(label);
  try {
    await clickControl(page, button, { sdk, signal, deadline, label: 'continue to page 2' });
    const reached = await waitForWizardStep(page, ['page2', 'sell_choice'], {
      sdk, signal, deadline, label: 'page 2',
    });
    if (reached.step === 'sell_choice') {
      await handleSellChoiceDialog(page, { sdk, signal, deadline, ctx });
      await waitForWizardStep(page, ['page2'], { sdk, signal, deadline, label: 'page 2' });
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    if (ambiguous) {
      throw new sdk.SkillError(
        'need_human',
        `点击「${label}」后未进入第 2 页；该按钮可能是最终提交，请人工核对是否已发布：`
          + `${error?.message ?? error}`,
      );
    }
    throw error;
  }
}

const PAGE2_SELECTORS = Object.freeze({
  make: [
    'select[name*="make" i]',
    'input[name*="make" i]',
    'select[aria-label*="make" i]',
    'input[aria-label*="make" i]',
    '[role="combobox"][aria-label*="make" i]',
  ],
  model: [
    'select[name*="model" i]',
    'input[name*="model" i]',
    'select[aria-label*="model" i]',
    'input[aria-label*="model" i]',
    '[role="combobox"][aria-label*="model" i]',
  ],
  year: [
    'select[name*="year" i]',
    'input[name*="year" i]',
    'select[aria-label*="year" i]',
    'input[aria-label*="year" i]',
    '[role="combobox"][aria-label*="year" i]',
  ],
  color: [
    'select[name*="color" i]',
    'input[name*="color" i]',
    'select[aria-label*="color" i]',
    'input[aria-label*="color" i]',
    '[role="combobox"][aria-label*="color" i]',
  ],
  condition: [
    'select[name*="condition" i]',
    'input[name*="condition" i]',
    'select[aria-label*="condition" i]',
    'input[aria-label*="condition" i]',
    '[role="combobox"][aria-label*="condition" i]',
  ],
  transmission: [
    'select[name*="transmission" i]',
    'input[name*="transmission" i]',
    'select[aria-label*="transmission" i]',
    'input[aria-label*="transmission" i]',
    '[role="combobox"][aria-label*="transmission" i]',
  ],
  phone: [
    'input[type="tel"]',
    'input[name*="phone" i]',
    'input[aria-label*="phone" i]',
  ],
  description: [
    'textarea[name*="description" i]',
    'textarea[placeholder*="description" i]',
    'textarea',
  ],
  price: [
    'input[name*="price" i]',
    'input[inputmode="numeric"]',
    'input[type="number"]',
    'input[placeholder*="price" i]',
  ],
});

/** 第 2 页：Make / Model / Year / Color / Condition / Transmission / Phone / Description / Price。 */
async function fillPage2(page, normalized, { sdk, signal, deadline, ctx }) {
  const fields = buildPage2Fields(normalized);
  for (const [name, selectors] of Object.entries(PAGE2_SELECTORS)) {
    const field = await waitForVisibleField(page, selectors, { sdk, signal });
    if (!field) {
      throw new sdk.SkillError('selector_timeout', `page 2 ${name} field not found`);
    }
    await selectOrFill(page, field, fields[name], {
      sdk,
      signal,
      deadline,
      ctx,
      label: name,
      autocomplete: !['phone', 'description', 'price'].includes(name),
    });
    ctx.log('info', `page 2 filled: ${name}`);
  }

  // 可选但建议填的 VIN / Chassis；站点文档明确「建议填」。
  if (normalized.vin) {
    const vinField = await firstVisibleExisting(page, [
      'input[name*="vin" i]',
      'input[name*="chassis" i]',
      'input[aria-label*="vin" i]',
    ]);
    if (vinField) {
      await selectOrFill(page, vinField, normalized.vin, {
        sdk, signal, deadline, ctx, label: 'vin', autocomplete: false,
      });
      ctx.log('info', 'page 2 filled: vin');
    }
  }
  return fields;
}

/**
 * 两页向导主流程：类目 -> sell-choice 弹窗 -> 州/区 -> 图片 -> 第 2 页字段。
 * dryRun 也走完两页（只填不提交），便于截图人工复核。
 */
async function prepareWizard(page, normalized, imageFiles, { sdk, signal, deadline, ctx }) {
  let signals = await readWizardSignals(page, sdk, signal);
  let step = classifyJijiPage(signals);
  if (step === 'login') {
    throw new sdk.SkillError('account_not_logged_in', `account ${normalized.accountRef} is not logged in`);
  }
  // 表单可能还在渲染：给一次有界等待，而不是立刻判 unknown。
  if (step === 'unknown') {
    const waited = await waitForWizardStep(page, ['page1', 'page2', 'sell_choice'], {
      sdk, signal, deadline, label: 'page 1/2',
    });
    signals = waited.signals;
    step = waited.step;
  }
  const initialNotice = matchRateLimitNotice(signals.noticeText);
  if (initialNotice) {
    throw new sdk.SkillError(
      'rate_limited',
      `Jiji 暂时不能发布（${initialNotice}）；本次未提交，可稍后重试`,
    );
  }
  if (step === 'listing') {
    throw new sdk.SkillError(
      'selector_timeout',
      `Jiji 向导状态无法识别：${summarizeWizardState(signals)}`,
    );
  }

  const page1 = buildPage1Fields(normalized);
  ctx.log(
    'info',
    `page 1 target: ${page1.category} / ${page1.state} / ${page1.area}, ${page1.images} image(s)`,
  );

  let attached = 0;
  // 进页面时弹窗已经打开的话，先处理它，避免遮罩挡住类目控件。
  if (step === 'sell_choice') {
    await handleSellChoiceDialog(page, { sdk, signal, deadline, ctx });
    signals = await readWizardSignals(page, sdk, signal);
    step = classifyJijiPage(signals);
  }

  if (step !== 'page2') {
    // 第 1 页：类目 -> （可能弹 sell-choice）-> 州/区 -> 图片。
    await fillCategory(page, page1.category, { sdk, signal, deadline, ctx });
    await handleSellChoiceDialog(page, { sdk, signal, deadline, ctx });

    signals = await readWizardSignals(page, sdk, signal);
    step = classifyJijiPage(signals);
    if (step === 'page2') {
      ctx.log('info', 'sell-choice dialog advanced directly to page 2');
      // 少数版本会在弹窗后直接跳第 2 页；如果位置控件还在，尽量补填。
      if (signals.hasState) {
        try {
          await fillRegion(page, page1.state, page1.area, { sdk, signal, deadline, ctx });
        } catch (error) {
          if (isAbortError(sdk, error)) throw error;
          ctx.log('warn', `state/area could not be filled on page 2: ${error?.message ?? error}`);
        }
      }
    } else {
      await fillRegion(page, page1.state, page1.area, { sdk, signal, deadline, ctx });
      if (imageFiles.length > 0) {
        signals = await readWizardSignals(page, sdk, signal);
        if (signals.hasFileInput) {
          attached = await attachImages(page, imageFiles, sdk, signal, deadline, ctx);
        } else {
          ctx.log('warn', 'no image input on page 1; will retry after reaching page 2');
        }
      }
      await continueToPage2(page, { sdk, signal, deadline, ctx });
    }
  }

  const page2 = await waitForWizardStep(page, ['page2'], {
    sdk, signal, deadline, label: 'page 2',
  });

  // 图片可能在第 1 页或第 2 页上传；只在上传还没成功时尝试第 2 页的控件。
  if (attached === 0 && imageFiles.length > 0) {
    if (page2.signals.hasFileInput) {
      attached = await attachImages(page, imageFiles, sdk, signal, deadline, ctx);
    } else {
      throw new sdk.SkillError(
        'selector_timeout',
        `image upload input not found; uploaded 0/${imageFiles.length} image(s)`,
      );
    }
  }

  // 上传后按真实预览图/已选文件数量校验，防止站点静默丢图。
  // 真实发布 <5 张一定发不出去：提交前 publish_failed，绝不是提交后。
  if (imageFiles.length > 0) {
    const counts = await countAttachedImages(page, sdk, signal);
    const effective = counts.previewCount > 0
      ? Math.max(counts.previewCount, counts.inputCount)
      : Math.max(counts.inputCount, attached);
    const gate = imageCountGate({
      attached: effective,
      required: IMAGE_MIN,
      dryRun: normalized.dryRun,
    });
    if (!gate.ok) {
      throw new sdk.SkillError(
        'publish_failed',
        `only ${effective}/${imageFiles.length} image(s) attached; Jiji requires at least ${IMAGE_MIN}`,
      );
    }
    if (gate.warning) {
      ctx.log('warn', `dry run attached ${effective} image(s); real publish requires ${IMAGE_MIN}`);
    }
    attached = effective;
  }

  await fillPage2(page, normalized, { sdk, signal, deadline, ctx });
  return { attached, signals: page2.signals };
}

/**
 * 第 2 页最终提交。用 DOM click 规避浮层；点击后无法确定是否已派发时转 need_human，
 * 绝不在点击后报可重试的失败。
 */
async function clickFinalSubmit(page, { sdk, signal }) {
  let clicked;
  try {
    clicked = await sdk.abortable(
      page.evaluate(() => {
        const forms = [...document.querySelectorAll('form')];
        const form = forms.find((candidate) => candidate.querySelector(
          'input[name*="make" i], select[name*="make" i], input[name*="model" i], select[name*="model" i]',
        )) ?? forms[forms.length - 1];
        const controls = form
          ? [...form.querySelectorAll('button, input[type="submit"], [role="button"]')]
          : [...document.querySelectorAll('button, input[type="submit"], [role="button"]')];
        const isVisible = (element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0
            && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const textOf = (element) => (element.innerText || element.textContent || element.value || '')
          .replace(/\s+/g, ' ')
          .trim();
        const isContinue = (element) => /^(?:next|continue|proceed|继续|下一步)$/i.test(textOf(element));
        // 排除弹窗里的按钮（sell-choice 的 Post advert 不是最终提交）。
        const visibleControls = controls.filter((element) => isVisible(element)
          && !element.closest('[role="dialog"]'));
        const candidate = visibleControls.find((element) => !isContinue(element)
          && /^(?:post ad|post advert|post your ad|post an ad|publish|submit|发布|提交)$/i
            .test(textOf(element)))
          ?? visibleControls.find((element) => (element.getAttribute('type') || '').toLowerCase() === 'submit'
            && !isContinue(element));
        if (!candidate) return false;
        candidate.scrollIntoView({ block: 'center' });
        candidate.click();
        return true;
      }),
      signal,
    );
  } catch (error) {
    if (isAbortError(sdk, error)) {
      throw new sdk.SkillError(
        'need_human',
        '提交点击被中断，帖子可能已经发出；请人工核对 Jiji 账号',
      );
    }
    throw new sdk.SkillError(
      'need_human',
      `点击最终提交时出错，帖子可能已经发出；请人工核对 Jiji 账号: ${error?.message ?? error}`,
    );
  }
  if (!clicked) {
    throw new sdk.SkillError('selector_timeout', 'page 2 final submit button not found');
  }
}

/** 提交后的回查：详情页 URL -> 成功文案 -> 我的车源列表按标题匹配。 */
async function confirmPublished(page, normalized, sdk, signal, deadline, ctx) {
  // 提交后已经不允许再把整次 run 标成 failed：预算耗尽时直接返回 null，
  // 由调用方统一转 need_human。
  const left = deadline - Date.now();
  if (left <= 0) return null;
  const confirmTimeout = Math.min(left, CONFIRM_TIMEOUT_MAX);

  try {
    await sdk.abortable(
      page.waitForURL(
        (url) => !isPostAdUrl(url.href) && !isLoginUrl(url.href),
        { timeout: confirmTimeout },
      ),
      signal,
    );
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    // 超时/跳转异常继续走后面的人工确认路径。
  }

  const current = page.url();
  if (isListingUrl(current)) return current;

  // 只认 isListingUrl 通过的详情页 URL；成功文案页/我的车源页本身不是 listingUrl。
  // 回查我的车源列表：站点标题由 Make + Model + Year 生成，同时用 title 兜底。
  const needles = [
    `${normalized.make} ${normalized.model} ${normalized.year}`.toLowerCase(),
    normalized.title.toLowerCase(),
  ].filter(Boolean).map((value) => value.slice(0, 40));
  for (const url of MY_ADS_URLS) {
    try {
      await gotoPage(page, url, sdk, signal, deadline);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      // 提交后的 Cloudflare 验证需要人工，不能被当成「换个 URL 再试」。
      if (error?.code === 'need_human') throw error;
      continue;
    }
    if (isLoginUrl(page.url())) return null;
    try {
      const href = await sdk.abortable(page.evaluate((expectedList) => {
        for (const anchor of document.querySelectorAll('a[href]')) {
          const label = (anchor.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (!expectedList.some((expected) => label.includes(expected))) continue;
          try {
            return new URL(anchor.getAttribute('href'), location.href).href;
          } catch {
            // 忽略非法 href。
          }
        }
        return null;
      }, needles), signal);
      if (href && isListingUrl(href)) return href;
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      ctx.log('warn', `my-ads lookup failed: ${error?.message ?? error}`);
    }
  }

  return null;
}

async function downloadListingImages(normalized, artifactDir, sdk, signal, ctx) {
  if (normalized.imageUrls.length === 0) return { files: [], skipped: 0 };

  const safeUrls = [];
  let skipped = 0;
  for (const url of normalized.imageUrls) {
    try {
      await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
      safeUrls.push(url);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      skipped += 1;
      ctx.log('warn', `skip image (address rejected): ${url}`);
    }
  }
  if (safeUrls.length === 0) return { files: [], skipped };

  const hosts = new Set(safeUrls.map((url) => new URL(url).hostname.toLowerCase()));
  let downloaded;
  try {
    downloaded = await sdk.downloadImages({
      urls: safeUrls,
      artifactDir,
      maxTotalBytes: IMAGE_TOTAL_BYTES,
      signal,
      // 白名单只包含已通过 assertPublicHttpUrl 的图片主机，防止重定向绕过。
      allowedImageHosts: hosts,
      onDownloaded: (entry) => ctx.log('info', `saved ${entry.name} (${entry.bytes} bytes)`),
      onSkipped: (reason, url) => ctx.log('warn', `skip image (${reason}): ${url}`),
    });
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    ctx.log('warn', `image download failed, continuing without images: ${error?.message ?? error}`);
    return { files: [], skipped: skipped + safeUrls.length };
  }

  skipped += downloaded.skipped ?? 0;
  const files = [];
  for (const entry of downloaded.images ?? []) {
    if (!entry?.name) continue;
    // 站点单图上限 10MB；下载器允许 15MB，超限的图不传给 Jiji，计为 skipped。
    if (Number(entry.bytes) > IMAGE_MAX_BYTES) {
      skipped += 1;
      ctx.log('warn', `skip image (>${IMAGE_MAX_BYTES} bytes, Jiji limit): ${entry.sourceUrl ?? entry.name}`);
      continue;
    }
    files.push(path.join(artifactDir, entry.name));
  }

  ctx.log('info', `images ready: ${files.length}, skipped ${skipped}`);
  return { files, skipped };
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let launcher = null;
  let launchPromise = null;
  let submitted = false;

  try {
    let normalized;
    try {
      normalized = normalizeParams(params);
    } catch (error) {
      throw asSkillError(sdk, error);
    }

    const artifactDir = normalized.artifactDir;
    if (!artifactDir) {
      throw new sdk.SkillError('artifact_write_failed', 'artifactDir is required (runner-injected absolute path)');
    }
    try {
      await fs.mkdir(artifactDir, { recursive: true });
    } catch (error) {
      throw new sdk.SkillError('artifact_write_failed', `failed to create ${artifactDir}: ${error?.message ?? error}`);
    }

    const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
      ? Math.min(normalized.timeoutMs, ctx.timeoutMs)
      : normalized.timeoutMs;
    const deadline = Date.now() + budget;

    ctx.log(
      'info',
      `jiji publish start dryRun=${normalized.dryRun} category=${normalized.category} `
        + `vehicle=${normalized.year} ${normalized.make} ${normalized.model} `
        + `location=${normalized.state}/${normalized.area} `
        + `images=${normalized.imageUrls.length} vin=${normalized.vin ?? '-'}`,
    );
    if (normalized.descriptionTruncated) {
      ctx.log('warn', `description was truncated to ${normalized.description.length} characters (Jiji limit 350)`);
    }
    if (normalized.imagesBelowPublishMinimum) {
      ctx.log(
        'warn',
        `${normalized.imageUrls.length} image(s) in dry run; real publish requires at least ${IMAGE_MIN}`,
      );
    }
    progress(ctx, 5, '准备图片');

    const { files: imageFiles, skipped } = await downloadListingImages(normalized, artifactDir, sdk, signal, ctx);
    if (skipped > 0) ctx.log('info', `skipped ${skipped} image(s)`);
    // 下载/尺寸过滤后不足 5 张时，Jiji 一定发不出去；在启动浏览器前按可重试失败返回。
    if (!normalized.dryRun && imageFiles.length < IMAGE_MIN) {
      throw new sdk.SkillError(
        'publish_failed',
        `only ${imageFiles.length} usable image(s); Jiji requires at least ${IMAGE_MIN} photos`,
      );
    }

    const profileDir = normalized.profileDir ?? sdk.ensureProfileDir(normalized.accountRef);

    progress(ctx, 15, '启动浏览器');
    // 发布要复用已登录的 jiji-main profile，用有头 Chrome，避免与登录态/风控冲突。
    launchPromise = sdk.launchChrome({ profileDir, headless: false });
    launchPromise.then(
      (late) => {
        if (signal?.aborted) late.close().catch(() => {});
      },
      () => {},
    );

    try {
      launcher = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = launcher.page
      ?? launcher.context?.pages?.()[0]
      ?? (await sdk.abortable(launcher.context.newPage(), signal));

    progress(ctx, 25, '打开发布页');
    await openPostAdPage(page, sdk, signal, deadline, normalized.accountRef, ctx);

    if (isLoginUrl(page.url())) {
      throw new sdk.SkillError('account_not_logged_in', `account ${normalized.accountRef} is not logged in`);
    }

    progress(ctx, 40, '填写第 1 页');
    const { attached } = await prepareWizard(page, normalized, imageFiles, {
      sdk, signal, deadline, ctx,
    });
    ctx.log(
      'info',
      `wizard filled: ${normalized.year} ${normalized.make} ${normalized.model}, `
        + `state=${normalized.state}, area=${normalized.area}, `
        + `desc=${normalized.description.length}, images=${attached}`,
    );

    if (normalized.dryRun) {
      progress(ctx, 85, 'dry run 预览');
      const previewPath = path.join(artifactDir, 'preview.png');
      try {
        await sdk.abortable(page.screenshot({ path: previewPath, fullPage: true }), signal);
        ctx.log('info', `dry run complete, preview at ${previewPath}`);
      } catch (error) {
        if (isAbortError(sdk, error)) throw error;
        ctx.log('warn', `preview screenshot failed: ${error?.message ?? error}`);
      }
      progress(ctx, 100, 'dry run 完成');
      // dryRun 绝不能点提交。
      return buildPublishResult(
        true,
        undefined,
        normalized.sourceUrl,
        normalized.descriptionTruncated,
      );
    }

    progress(ctx, 80, '提交');
    // 从这一行起提交可能发生；clickFinalSubmit 内部只在确定没点下去时抛 selector_timeout，
    // 其余情况（点击被中断/页面被导航）一律 need_human。
    await clickFinalSubmit(page, { sdk, signal });
    submitted = true;

    // 从这一刻起提交可能已经发生：拿不到确认只报 need_human，绝不报 failed。
    progress(ctx, 85, '确认发布结果');
    const listingUrl = await confirmPublished(page, normalized, sdk, signal, deadline, ctx);
    if (!listingUrl) {
      // 提交后也可能落到限流/额度/维护页：仍按「不确定」转人工，但带上页面提示。
      const notice = await readNotice(page, sdk, signal);
      throw new sdk.SkillError(
        'need_human',
        '已点击提交但无法确认发布结果（详情页/我的车源列表都没找到）'
          + (notice ? `；页面提示: ${notice}` : '')
          + '，请人工核对 Jiji 账号，避免重复发布',
      );
    }

    ctx.log('info', `published at ${listingUrl}`);
    progress(ctx, 100, '发布成功');
    return buildPublishResult(
      false,
      listingUrl,
      normalized.sourceUrl,
      normalized.descriptionTruncated,
    );
  } catch (error) {
    throw asSkillError(sdk, error, 'publish_failed', submitted);
  } finally {
    if (launcher) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果；sidecar 退出时还会兜底清理。
      }
    }
  }
}
