// facebook.page_register 的浏览器适配层：用持久 Chrome profile 在 Facebook 创建公共主页。
//
// 安全边界：
//   - 不自动登录、不绕过验证码/检查点；未登录或命中风控一律 need_human。
//   - dryRun=true 只填写「公共主页名称 + 类别」并截图预览，绝不点击「继续」等提交动作。
//   - 只有显式 dryRun=false 才点击「继续/创建」；点击后任何不确定都返回 need_human，
//     由人工核对是否已创建，避免重复创建。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  extractCreationRateLimitError,
  extractNameValidationError,
  findCreatedPage,
  isAuthPath,
  matchLoginRequired,
  matchRiskControl,
  pickCategoryOption,
} from './params.mjs';

const PAGE_CREATE_URL = 'https://www.facebook.com/pages/create';
const ME_URL = 'https://www.facebook.com/me';
const PAGES_LIST_URL = 'https://www.facebook.com/pages/?category=your_pages';
const NAV_TIMEOUT_MAX = 45000;

const NAME_SELECTORS = [
  'input[placeholder*="为公共主页命名"]',
  'input[placeholder*="Page name"]',
  'input[placeholder*="page name"]',
  'input[aria-label*="公共主页名称"]',
  'input[aria-label*="Page name"]',
  'input[aria-label*="Page Name"]',
];
const CATEGORY_SELECTORS = [
  'input[role="combobox"][aria-label*="类别"]',
  'input[aria-label*="类别"]',
  'input[aria-label*="Category" i]',
  'input[placeholder*="添加描述公共主页的类别"]',
  'input[placeholder*="类别"]',
  'input[placeholder*="category" i]',
  // 登录后的新版本创建页：类别是 combobox，但页头还有一个「搜索 Facebook」combobox，必须排除。
  'input[role="combobox"]:not([aria-label*="搜索"]):not([aria-label*="Search" i]):not([placeholder*="搜索"]):not([placeholder*="Search" i])',
];
const BIO_SELECTORS = [
  'textarea[aria-label*="个性签名"]',
  'textarea[aria-label*="简介"]',
  'textarea[aria-label*="About"]',
  'textarea[aria-label*="Bio"]',
  'textarea[aria-label*="Description"]',
  'textarea[placeholder*="简介"]',
  'textarea[placeholder*="描述"]',
  'textarea[placeholder*="About"]',
  'textarea[placeholder*="Bio"]',
  'textarea[placeholder*="Description"]',
  'input[placeholder*="简介"]',
  'input[placeholder*="描述"]',
  'input[aria-label*="简介"]',
];
const WEBSITE_SELECTORS = [
  'input[placeholder*="网站"]',
  'input[placeholder*="Website" i]',
  'input[placeholder*="网址"]',
  'input[aria-label*="网站"]',
  'input[aria-label*="Website" i]',
];

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}

function progress(ctx, percent, note) {
  try { ctx.progress(percent, note); } catch { /* ignore */ }
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function navigate(page, url, ctx, deadline, label) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('page_load_timeout', `打开 ${label} 失败：${error?.message ?? error}`);
  }
}

async function waitMs(ctx, ms) {
  try {
    await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
  }
}

async function readState(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const alerts = [...document.querySelectorAll('[role="alert"], [role="dialog"]')]
          .map((el) => clean(el.innerText))
          .filter(Boolean)
          .join('\n')
          .slice(0, 4000);
        return {
          url: location.href,
          alertText: alerts,
          bodyText: clean(document.body?.innerText || '').slice(0, 8000),
          hasLoginForm: Boolean(document.querySelector('input[name="email"], input[name="pass"], input#email')),
        };
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return { url: page.url(), alertText: '', bodyText: '', hasLoginForm: false };
  }
}

function needHuman(ctx, message, result = null) {
  const error = new ctx.sdk.SkillError('need_human', message);
  if (result) error.result = result;
  return error;
}

async function assertAccess(page, ctx, accountRef, label) {
  const url = page.url();
  if (isAuthPath(url)) {
    throw needHuman(
      ctx,
      `account ${accountRef} 在打开「${label}」时被跳转到登录/检查页（${url}）；请先在终端持久 profile 中登录并按需完成验证后重试`,
    );
  }
  const state = await readState(page, ctx);
  const loginRequired = matchLoginRequired(`${state.alertText}\n${state.bodyText}`);
  if (loginRequired) {
    throw needHuman(
      ctx,
      `account ${accountRef} 未登录或登录已失效（${label} 提示需要登录）；请先在终端持久 profile 中登录 Facebook 后重试`,
    );
  }
  const notice = matchRiskControl(`${state.alertText}\n${state.bodyText}`);
  if (notice) {
    throw needHuman(
      ctx,
      `Facebook 风控/验证提示（${notice}）；请人工处理后重试，本 skill 不绕过验证码`,
    );
  }
  return state;
}

async function firstVisible(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 5); i += 1) {
      const item = locator.nth(i);
      if (await item.isVisible().catch(() => false)) return item;
    }
  }
  return null;
}

async function firstVisibleLabeled(page, labelRe) {
  try {
    const locator = page.getByLabel(labelRe);
    const count = await locator.count();
    for (let i = 0; i < Math.min(count, 8); i += 1) {
      const item = locator.nth(i);
      if (await item.isVisible().catch(() => false)) return item;
    }
  } catch { /* ignore */ }
  return null;
}

async function assertLoggedIn(page, ctx, accountRef, deadline) {
  progress(ctx, 12, '检查 Facebook 登录状态');
  await navigate(page, ME_URL, ctx, deadline, 'Facebook /me');
  await waitMs(ctx, 3000);
  const url = page.url();
  if (isAuthPath(url)) {
    throw needHuman(
      ctx,
      `account ${accountRef} 当前未登录 Facebook（/me 跳转到 ${url}）；`
        + '请先用 RustDesk 在该终端打开持久 profile 登录（或执行一次人工登录）后重试。本 skill 不自动登录。',
    );
  }
  const state = await readState(page, ctx);
  if (state.hasLoginForm && /登录 Facebook|Log in to Facebook|加入或登录 Facebook/i.test(state.bodyText)) {
    throw needHuman(
      ctx,
      `account ${accountRef} 当前未登录 Facebook；请先在终端持久 profile 中登录后重试。本 skill 不自动登录。`,
    );
  }
  const notice = matchRiskControl(`${state.alertText}\n${state.bodyText}`);
  if (notice) {
    throw needHuman(ctx, `Facebook 风控/验证提示（${notice}）；请人工处理后重试`);
  }
}

async function ensureCreateForm(page, ctx, deadline) {
  let nameInput = await firstVisible(page, NAME_SELECTORS) ?? await firstVisibleLabeled(page, /公共主页名称|Page name/i);
  if (!nameInput) {
    // 部分版本先显示「商家或品牌 → 开始」入口，再进入表单。
    const start = page.getByRole('button', { name: /^(开始|Get [Ss]tarted|Get started)$/ });
    const count = await start.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 4); i += 1) {
      const item = start.nth(i);
      if (await item.isVisible().catch(() => false)) {
        await ctx.sdk.abortable(item.click(), ctx.signal).catch(() => {});
        break;
      }
    }
    for (let i = 0; i < 10 && !nameInput; i += 1) {
      await waitMs(ctx, 1000);
      nameInput = await firstVisible(page, NAME_SELECTORS) ?? await firstVisibleLabeled(page, /公共主页名称|Page name/i);
      if (Date.now() > deadline) break;
    }
  }
  if (!nameInput) {
    throw new ctx.sdk.SkillError(
      'form_not_found',
      '未找到「公共主页名称」输入框：Facebook 页面结构可能已改版或当前账号不在创建主页流程',
    );
  }
  const categoryInput = await firstVisible(page, CATEGORY_SELECTORS) ?? await firstVisibleLabeled(page, /类别|Category/i);
  if (!categoryInput) {
    throw new ctx.sdk.SkillError(
      'form_not_found',
      '未找到类别选择框：Facebook 页面结构可能已改版',
    );
  }
  return { nameInput, categoryInput };
}

async function collectCategoryOptions(page, ctx) {
  return await ctx.sdk.abortable(
    page.evaluate(() => {
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const out = [];
      for (const el of document.querySelectorAll('[role="option"], [role="listbox"] [role="button"], [role="listbox"] li')) {
        if (el.offsetParent === null) continue;
        const text = clean(el.innerText || el.getAttribute('aria-label'));
        if (text) out.push(text);
      }
      return [...new Set(out)].slice(0, 80);
    }),
    ctx.signal,
  );
}

async function clickCategoryOption(page, ctx, chosen) {
  const candidates = [
    page.getByRole('option', { name: chosen, exact: true }),
    page.locator('[role="listbox"] [role="button"]').filter({ hasText: chosen }),
    page.locator('[role="listbox"] li').filter({ hasText: chosen }),
    page.getByRole('option', { name: chosen }),
  ];
  for (const locator of candidates) {
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 8); i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const text = (await item.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (text && text.toLowerCase() === chosen.toLowerCase()) {
        await ctx.sdk.abortable(item.click(), ctx.signal);
        return true;
      }
      if (text && text.toLowerCase().includes(chosen.toLowerCase())) {
        await ctx.sdk.abortable(item.click(), ctx.signal);
        return true;
      }
    }
  }
  return false;
}

async function screenshot(page, artifactDir, name, ctx) {
  const file = path.join(artifactDir, name);
  try {
    await ctx.sdk.abortable(page.screenshot({ path: file, fullPage: false }), ctx.signal);
    return file;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `截图失败 ${name}: ${error?.message ?? error}`);
    return null;
  }
}

const TEXT_ACTION_RE = /^(继续|下一步|继续创建|Continue|Next|Get Started|开始|保存|Save|完成|Done|确定|OK)$/i;
const FINAL_CREATE_RE = /^(创建公共主页|创建主页|创建|Create Page|Create page|Publish Page|Publish page|发布主页|发布|Publish)$/i;
const SKIP_RE = /^(跳过|Skip|以后再说|Not Now|Not now|暂不|稍后)$/i;

async function listVisibleButtons(page, ctx) {
  return await ctx.sdk.abortable(
    page.evaluate(() => {
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const out = [];
      for (const el of document.querySelectorAll('[role="button"], button')) {
        if (el.offsetParent === null) continue;
        if (el.getAttribute('aria-disabled') === 'true' || el.disabled) continue;
        const text = clean(el.innerText || el.getAttribute('aria-label'));
        if (!text) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        out.push({ text });
      }
      return out.slice(0, 80);
    }),
    ctx.signal,
  );
}

async function clickVisibleButton(page, ctx, regex) {
  const all = await listVisibleButtons(page, ctx);
  const match = all.find((b) => regex.test(b.text));
  if (!match) return null;
  const candidates = [
    page.getByRole('button', { name: match.text, exact: true }),
    page.locator('[role="button"], button').filter({ hasText: match.text }),
  ];
  for (const locator of candidates) {
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 10); i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const disabled = await item.getAttribute('aria-disabled').catch(() => null);
      if (disabled === 'true') continue;
      await ctx.sdk.abortable(item.click(), ctx.signal);
      return match.text;
    }
  }
  return null;
}

async function extractPageAnchors(page, ctx) {
  return await ctx.sdk.abortable(
    page.evaluate(() => {
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const out = [];
      for (const a of document.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href') || '';
        const text = clean(a.innerText || a.textContent || a.getAttribute('aria-label'));
        if (!href || !text) continue;
        out.push({ href, text: text.slice(0, 160) });
        if (out.length >= 800) break;
      }
      return out;
    }),
    ctx.signal,
  );
}

function buildResult(options, { status, page = null, previewPath = null, screenshots = [], steps = [], message = null }) {
  return {
    status,
    pageName: options.pageName,
    category: options.category,
    bio: options.bio,
    website: options.website,
    accountRef: options.accountRef,
    pageId: page?.pageId ?? null,
    pageUrl: page?.url ?? null,
    previewPath,
    screenshots,
    steps,
    message,
  };
}

/**
 * 当前登录账号下创建公共主页。
 *
 * @param {import('playwright').Page} page
 * @param {object} ctx sidecar context (sdk/signal/log/progress)
 * @param {object} options normalizeParams 输出
 */
export async function registerPage(page, ctx, options) {
  const { sdk } = ctx;
  const deadline = Date.now() + options.timeoutMs;
  const artifactsDir = options.artifactDir;
  const screenshots = [];
  const steps = [];

  await assertLoggedIn(page, ctx, options.accountRef, deadline);

  progress(ctx, 25, '打开创建公共主页页面');
  await navigate(page, PAGE_CREATE_URL, ctx, deadline, '创建公共主页');
  await waitMs(ctx, 3500);
  await assertAccess(page, ctx, options.accountRef, '创建公共主页');

  const { nameInput, categoryInput } = await ensureCreateForm(page, ctx, deadline);

  progress(ctx, 40, '填写公共主页名称');
  await ctx.sdk.abortable(nameInput.click(), ctx.signal);
  await ctx.sdk.abortable(nameInput.fill(options.pageName), ctx.signal);
  steps.push({ step: 'fill_name', value: options.pageName });

  progress(ctx, 55, '选择类别');
  await ctx.sdk.abortable(categoryInput.click(), ctx.signal);
  await ctx.sdk.abortable(categoryInput.fill(options.category), ctx.signal);
  await waitMs(ctx, 1800);
  const optionsList = await collectCategoryOptions(page, ctx);
  const chosen = pickCategoryOption(optionsList, options.category);
  if (!chosen) {
    const sample = optionsList.slice(0, 12).join(' / ');
    throw new sdk.SkillError(
      'category_not_found',
      `类别下拉未匹配到「${options.category}」${sample ? `；可见选项：${sample}` : '；下拉可能未展开'}`,
    );
  }
  const clicked = await clickCategoryOption(page, ctx, chosen);
  if (!clicked) {
    throw new sdk.SkillError('category_not_found', `类别选项「${chosen}」未能点击`);
  }
  steps.push({ step: 'select_category', value: chosen });
  await waitMs(ctx, 1200);

  // 登录后的新版创建页把「个性签名」放在同一表单；旧版在后续向导步骤里。
  if (options.bio) {
    const bioInput = await firstVisible(page, BIO_SELECTORS) ?? await firstVisibleLabeled(page, /个性签名|简介|Bio|Description/i);
    if (bioInput) {
      const current = await bioInput.inputValue().catch(() => '');
      if (!current) {
        await ctx.sdk.abortable(bioInput.fill(options.bio), ctx.signal);
        steps.push({ step: 'fill_bio', value: options.bio });
        await waitMs(ctx, 800);
      }
    }
  }
  if (options.website) {
    const websiteInput = await firstVisible(page, WEBSITE_SELECTORS);
    if (websiteInput) {
      const current = await websiteInput.inputValue().catch(() => '');
      if (!current) {
        await ctx.sdk.abortable(websiteInput.fill(options.website), ctx.signal);
        steps.push({ step: 'fill_website', value: options.website });
        await waitMs(ctx, 500);
      }
    }
  }
  await assertAccess(page, ctx, options.accountRef, '创建公共主页表单');

  // 等创建按钮从禁用变为可用（新版创建页要求名称+类别填完）。
  await waitMs(ctx, 800);
  const previewPath = await screenshot(page, artifactsDir, 'preview.png', ctx);
  if (previewPath) screenshots.push(previewPath);

  if (options.dryRun) {
    progress(ctx, 100, '预览完成（未提交）');
    log(ctx, 'info', `facebook.page_register dryRun complete: ${options.pageName} / ${chosen}`);
    return buildResult(options, {
      status: 'dry_run',
      previewPath,
      screenshots,
      steps,
      message: '已填写公共主页名称、类别' + (options.bio ? '与个性签名' : '') + '并截图预览；dryRun=true 未点击「创建公共主页」，不会创建主页',
    });
  }

  // 真实提交：新版登录后创建页直接有「创建公共主页」按钮；旧版先点「继续」进入向导。
  // 点击后主页可能已创建，此后任何不确定都必须 need_human，不能报可重试失败。
  progress(ctx, 65, '提交创建主页');
  let submitted = false;
  let finalClicked = false;
  let directCreated = false;
  let continueLabel = null;

  const directCreateLabel = await clickVisibleButton(page, ctx, FINAL_CREATE_RE);
  if (directCreateLabel) {
    submitted = true;
    finalClicked = true;
    directCreated = true;
    steps.push({ step: 'click_final_create', value: directCreateLabel });
    log(ctx, 'info', `clicked final create: ${directCreateLabel}`);
    await waitMs(ctx, 6000);
    // 新版创建页在点击按钮后才显示名称/类别校验错误；此时仍在 /pages/create 且未创建，
    // 返回明确的可重试错误（附 Facebook 建议名），不要误报 need_human。
    const afterState = await readState(page, ctx);
    let pathname = '';
    try { pathname = new URL(page.url()).pathname; } catch { pathname = ''; }
    if (/^\/pages\/create/i.test(pathname)) {
      const rateLimited = extractCreationRateLimitError(afterState.bodyText);
      if (rateLimited) {
        throw new sdk.SkillError(
          'rate_limited',
          `Facebook 暂时限制创建公共主页：${rateLimited}；主页未创建，请稍后再试（不要立即重复提交）`,
        );
      }
      const nameError = extractNameValidationError(afterState.bodyText);
      if (nameError) {
        const hint = nameError.suggestedName ? `；Facebook 建议名称「${nameError.suggestedName}」` : '';
        throw new sdk.SkillError(
          'page_name_invalid',
          `Facebook 拒绝公共主页名称「${options.pageName}」：${nameError.message}${hint}；主页未创建，可用修正后的名称重试`,
        );
      }
    }
  } else {
    continueLabel = await clickVisibleButton(page, ctx, TEXT_ACTION_RE);
    if (!continueLabel) {
      throw new sdk.SkillError('submit_button_missing', '未找到可用的「继续/Continue」或「创建公共主页」按钮');
    }
    submitted = true;
    steps.push({ step: 'click_continue', value: continueLabel });
    log(ctx, 'info', `clicked ${continueLabel}; page may be created from here`);
    await waitMs(ctx, 4000);
  }

  try {
    if (submitted && finalClicked && directCreated) {
      // 新版创建页已点击最终创建按钮，直接进入主页列表校验。
    } else
    for (let i = 0; i < 12; i += 1) {
      const shot = await screenshot(page, artifactsDir, `step-${i + 1}.png`, ctx);
      if (shot) screenshots.push(shot);
      const state = await assertAccess(page, ctx, options.accountRef, `主页创建步骤 ${i + 1}`);
      log(ctx, 'info', `step ${i + 1} url=${state.url}`);

      // 可选信息：简介 / 网站
      if (options.bio) {
        const bioInput = await firstVisible(page, BIO_SELECTORS);
        if (bioInput) {
          const current = await bioInput.inputValue().catch(() => '');
          if (!current) {
            await ctx.sdk.abortable(bioInput.fill(options.bio), ctx.signal);
            steps.push({ step: 'fill_bio', value: options.bio });
            await waitMs(ctx, 500);
          }
        }
      }
      if (options.website) {
        const websiteInput = await firstVisible(page, WEBSITE_SELECTORS);
        if (websiteInput) {
          const current = await websiteInput.inputValue().catch(() => '');
          if (!current) {
            await ctx.sdk.abortable(websiteInput.fill(options.website), ctx.signal);
            steps.push({ step: 'fill_website', value: options.website });
            await waitMs(ctx, 500);
          }
        }
      }

      // 最终创建按钮优先；其次下一步/保存，再其次跳过（头像/封面等可跳过步骤）。
      const finalLabel = await clickVisibleButton(page, ctx, FINAL_CREATE_RE);
      if (finalLabel) {
        finalClicked = true;
        steps.push({ step: 'click_final_create', value: finalLabel });
        log(ctx, 'info', `clicked final create: ${finalLabel}`);
        await waitMs(ctx, 5000);
        break;
      }
      const nextLabel = await clickVisibleButton(page, ctx, TEXT_ACTION_RE);
      if (nextLabel) {
        steps.push({ step: 'click_next', value: nextLabel });
        await waitMs(ctx, 3500);
        continue;
      }
      const skipLabel = await clickVisibleButton(page, ctx, SKIP_RE);
      if (skipLabel) {
        steps.push({ step: 'click_skip', value: skipLabel });
        await waitMs(ctx, 2500);
        continue;
      }

      // 没有任何可操作按钮：可能已进入完成页，交给校验步骤确认。
      if (/已创建|创建成功|Page created|Your page is ready|主页已发布/i.test(state.bodyText)) {
        steps.push({ step: 'success_text_detected' });
        break;
      }
      throw needHuman(
        ctx,
        `创建流程停在第 ${i + 1} 步，页面没有可识别的下一步/创建按钮；请查看截图人工处理`,
        buildResult(options, { status: 'need_human', previewPath, screenshots, steps }),
      );
    }
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    if (error instanceof sdk.SkillError && error.code === 'need_human') throw error;
    if (submitted) {
      const wrapped = needHuman(
        ctx,
        `创建流程在提交后中断（${error?.message ?? error}）；主页可能已创建，请人工核对后再决定是否重试`,
        buildResult(options, { status: 'need_human', previewPath, screenshots, steps }),
      );
      wrapped.cause = error;
      throw wrapped;
    }
    throw error;
  }

  // 验证：在「你管理的公共主页」列表里按名称查找刚创建的主页。
  progress(ctx, 85, '确认主页创建结果');
  await waitMs(ctx, 2000);
  await navigate(page, PAGES_LIST_URL, ctx, deadline, '公共主页列表');
  await waitMs(ctx, 4500);
  let pageInfo = null;
  for (let attempt = 0; attempt < 2 && !pageInfo; attempt += 1) {
    const anchors = await extractPageAnchors(page, ctx);
    pageInfo = findCreatedPage(anchors, options.pageName);
    if (!pageInfo && attempt === 0) await waitMs(ctx, 2500);
  }
  if (!pageInfo) {
    throw needHuman(
      ctx,
      `已提交创建流程${finalClicked ? '并点击最终创建按钮' : ''}，但未在公共主页列表中确认到「${options.pageName}」；`
        + '主页可能已创建或需要补充信息，请人工核对后再决定是否重试，避免重复创建',
      buildResult(options, { status: 'need_human', previewPath, screenshots, steps }),
    );
  }

  steps.push({ step: 'verified_in_pages_list', pageId: pageInfo.pageId, pageUrl: pageInfo.url });
  progress(ctx, 100, '创建完成');
  log(ctx, 'info', `facebook page created: ${pageInfo.url}`);
  return buildResult(options, {
    status: 'created',
    page: pageInfo,
    previewPath,
    screenshots,
    steps,
    message: '公共主页已创建并在主页列表中确认',
  });
}
