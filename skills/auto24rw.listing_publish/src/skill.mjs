// skill: auto24rw.listing_publish@0.1.6
//
// AUTO24.rw（auto24.rw，Next.js + GraphQL）「Sell My Car Quickly」两步表单。
//
// 站点实测（2026-12-30）：
//   - 入口 https://auto24.rw/sell-car，第 1 步 Vehicle Details，第 2 步 Personal Details；
//   - 第 1 步选择 First Registration = Abroad 会提示
//     "Auto24 cannot accept a vehicle that was first registered abroad." — 仅支持 Rwanda；
//   - 第 1 步必填：First Registration(Rwanda) / Number of Owners / Vehicle Type /
//     Year / Car Brand / Car Model / License Plate / Mileage / Fuel Type；
//   - 第 2 步必填：Title(Mr/Mrs) / First Name / Last Name / City / Email / Mobile Number；
//   - 点 GET A CALLBACK 打开 Confirmation & Summary 弹窗，勾选 Terms 后点 SUBMIT，
//     前端发 GraphQL mutation CreateSellLead(input: CreateSellLeadInput!)；
//     返回 { success, message, error, sellLead { _id ... } }；
//   - 这是卖车回电线索（AUTO24 会电话联系），不是公开车源广告。
//
// dryRun 默认 true：填完两步并打开确认弹窗后截图，绝不勾选 Terms / 提交。
// 错误码：invalid_params / unsupported_vehicle / artifact_write_failed /
//         browser_launch_failed / page_load_timeout / form_not_ready /
//         option_not_found / validation_failed / submit_failed / post_unknown。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  ParamError,
  SITE,
  buildResult,
  buildSellLeadInput,
  normalizeParams,
  resolveModelAlias,
} from './lib.mjs';

export const id = 'auto24rw.listing_publish';
export const version = '0.1.7';

function isAbort(error, sdk) {
  return (typeof sdk?.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function log(ctx, level, message) {
  try { ctx.log?.(level, message); } catch { /* ignore */ }
}

function progress(ctx, pct, note) {
  try { ctx.progress?.(pct, note); } catch { /* ignore */ }
}

function sleep(ctx, ms) {
  return ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

async function clickDomButton(page, ctx, reSource, { trigger = false } = {}) {
  const ok = await ctx.sdk.abortable(page.evaluate(({ source, trigger }) => {
    const re = new RegExp(source);
    const el = [...document.querySelectorAll('button')]
      .find((b) => b.offsetParent !== null && re.test((b.innerText || '').trim().replace(/\s+/g, ' ')));
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    if (trigger) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    else el.click();
    return true;
  }, { source: reSource, trigger }), ctx.signal);
  if (!ok) throw new ctx.sdk.SkillError('option_not_found', `找不到按钮：${reSource}`);
  await sleep(ctx, 450);
}

async function clickOption(page, ctx, optionText) {
  // Radix Select 的选项列表是异步挂载的，远程终端较慢时 450ms 可能还没出现。
  const end = Date.now() + 6000;
  let ok = false;
  while (Date.now() < end) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    ok = await ctx.sdk.abortable(page.evaluate((text) => {
      const opts = [...document.querySelectorAll('[role="option"]')];
      const el = opts.find((o) => (o.innerText || '').trim().toLowerCase() === text.toLowerCase());
      if (!el) return false;
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    }, optionText), ctx.signal).catch(() => false);
    if (ok) break;
    await sleep(ctx, 300);
  }
  if (!ok) {
    const available = await page.locator('[role="option"]').allInnerTexts().catch(() => []);
    throw new ctx.sdk.SkillError(
      'option_not_found',
      `下拉选项不存在：${optionText}${available.length ? `（可选：${available.slice(0, 20).join(' / ')}）` : ''}`,
    );
  }
  await sleep(ctx, 450);
}

async function selectOption(page, ctx, triggerRe, optionText) {
  let available = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    available = [];
    await clickDomButton(page, ctx, triggerRe, { trigger: true });
    const waitEnd = Date.now() + 2500;
    while (Date.now() < waitEnd) {
      if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
      const state = await ctx.sdk.abortable(page.evaluate((text) => {
        const opts = [...document.querySelectorAll('[role="option"]')];
        const el = opts.find((o) => (o.innerText || '').trim().toLowerCase() === text.toLowerCase());
        if (!el) return { ok: false, count: opts.length };
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return { ok: true, count: opts.length };
      }, optionText), ctx.signal);
      if (state.ok) {
        await sleep(ctx, 450);
        return;
      }
      if (state.count > 0) {
        available = await page.locator('[role="option"]').allInnerTexts().catch(() => []);
        break;
      }
      await sleep(ctx, 250);
    }
    if (available.length > 0) break;
    await sleep(ctx, 400);
  }
  if (!available.length) {
    available = await page.locator('[role="option"]').allInnerTexts().catch(() => []);
  }
  throw new ctx.sdk.SkillError(
    'option_not_found',
    `下拉选项不存在：${optionText}${available.length ? `（可选：${available.slice(0, 20).join(' / ')}）` : ''}`,
  );
}

async function dismissIntroPopup(page, ctx) {
  for (let i = 0; i < 3; i += 1) {
    const clicked = await ctx.sdk.abortable(page.evaluate(() => {
      const b = [...document.querySelectorAll('button')]
        .find((x) => x.offsetParent !== null && /^(SKIP|Skip)$/.test((x.innerText || '').trim()));
      if (!b) return false;
      b.click();
      return true;
    }), ctx.signal).catch(() => false);
    if (!clicked) return;
    await sleep(ctx, 400);
  }
}

async function pickDialogItem(page, ctx, wanted, triggerRegex, kind) {
  // 站点品牌/车型用大写展示（如 VW、MERCEDES BENZ），与 transform 输出的
  // Volkswagen / Mercedes-Benz 可能不同；按字母数字归一后比较，并兼容 VW 别名。
  const wantedForSite = kind === '车型' ? resolveModelAlias(wanted) : wanted;
  const aliases = kind === '品牌' && /volkswagen/i.test(wanted) ? ['VW'] : [];
  let lastOptions = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    lastOptions = [];
    if (attempt > 0) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(ctx, 350);
    }
    await clickDomButton(page, ctx, triggerRegex, { trigger: true });
    let dialogSeen = false;
    try {
      await ctx.sdk.abortable(page.waitForSelector('[role="dialog"]', { timeout: 6000 }), ctx.signal);
      dialogSeen = true;
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
    }
    if (!dialogSeen) continue;
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
      const result = await ctx.sdk.abortable(page.evaluate(({ want, aliases: aliasList }) => {
        const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog) return { ok: false, options: [] };
        const items = [...dialog.querySelectorAll('div.cursor-pointer')];
        const options = items.map((x) => (x.innerText || '').trim()).filter(Boolean);
        const targets = [norm(want), ...aliasList.map(norm)].filter(Boolean);
        const hit = items.find((x) => targets.includes(norm(x.innerText || '')));
        if (!hit) return { ok: false, options };
        hit.scrollIntoView({ block: 'center' });
        hit.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return { ok: true, options };
      }, { want: wantedForSite, aliases }), ctx.signal);
      if (result.ok) {
        await sleep(ctx, 600);
        return;
      }
      lastOptions = result.options || [];
      if (lastOptions.length > 0) break;
      await sleep(ctx, 300);
    }
    if (lastOptions.length > 0) break;
  }
  if (lastOptions.length > 0) {
    throw new ctx.sdk.SkillError(
      'option_not_found',
      `${kind}「${wanted}」不在站点列表（前 30 项：${lastOptions.slice(0, 30).join(' / ')}）`,
    );
  }
  throw new ctx.sdk.SkillError('option_not_found', `${kind}选择框没有加载出选项（${wanted}）`);
}

async function saveShot(page, artifactDir, name, ctx) {
  if (!artifactDir) return null;
  try {
    await fs.mkdir(artifactDir, { recursive: true });
    await ctx.sdk.abortable(page.screenshot({ path: path.join(artifactDir, name), fullPage: false }), ctx.signal);
    return name;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('artifact_write_failed', `截图保存失败：${error?.message ?? error}`);
  }
}

async function waitFor(page, ctx, predicate, timeoutMs, intervalMs = 400) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (await predicate().catch(() => false)) return true;
    if (Date.now() >= end) return false;
    await sleep(ctx, intervalMs);
  }
}

async function fillVehicleStep(page, ctx, options) {
  // 首次登记（站点只接受 Rwanda）
  const rwanda = page.locator('input[name="firstRegistration"][value="rwanda"]').first();
  await ctx.sdk.abortable(rwanda.check({ force: true }), ctx.signal);
  await sleep(ctx, 200);

  const owner = page.locator(`input[name="numOfOwner"][value="${options.ownerLabel}"]`).first();
  await ctx.sdk.abortable(owner.check({ force: true }), ctx.signal);
  await sleep(ctx, 250);

  // 车辆类型（Rwanda 单选项后可能默认 Private Vehicle，按当前按钮文字决定是否重选）
  const vtText = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.offsetParent !== null
      && /^(Select Vehicle Type|Private Vehicle|Commercial Vehicle)$/.test((x.innerText || '').trim()));
    return b ? (b.innerText || '').trim() : '';
  });
  if (vtText !== options.vehicleTypeLabel) {
    await selectOption(page, ctx, '^(Select Vehicle Type|Private Vehicle|Commercial Vehicle)$', options.vehicleTypeLabel);
  }

  // 年份
  await selectOption(page, ctx, '^(Select Car Year|19\\d\\d|20\\d\\d)$', String(options.year));

  // 品牌/车型（Popover 列表）
  await pickDialogItem(page, ctx, options.make, 'Select Car Brand', '品牌');
  await pickDialogItem(page, ctx, options.model, 'Select Car Model', '车型');

  if (options.trim) await page.locator('input[name="trim"]').first().fill(options.trim);
  await page.locator('input[name="licensePlateNum"]').first().fill(options.licensePlate);
  await page.locator('input[name="mileage"]').first().fill(String(options.mileageKm));

  // 燃料
  await selectOption(page, ctx, '^(Select Fuel Type|Diesel|Petrol|Petrol hybrid|Diesel hybrid|Fully electric)$', options.fuelLabel);

  // 下一步
  await clickDomButton(page, ctx, '^NEXT$');
  const ready = await waitFor(page, ctx, async () => (await page.locator('input[name="firstName"]').count()) > 0, 15000);
  if (!ready) {
    const errorText = await page.evaluate(() => [...document.querySelectorAll('.text-red-500, [role="alert"]')]
      .map((e) => (e.innerText || '').trim()).filter((t) => t && t !== '*').slice(0, 3).join(' | ')).catch(() => '');
    throw new ctx.sdk.SkillError('validation_failed', `车辆信息未通过校验，未进入联系人步骤${errorText ? `：${errorText}` : ''}`);
  }
}

async function fillPersonalStep(page, ctx, options) {
  await selectOption(page, ctx, '^(Select Title|Mr|Mrs)$', options.titleLabel);
  await page.locator('input[name="firstName"]').first().fill(options.firstName);
  await page.locator('input[name="lastName"]').first().fill(options.lastName);
  await page.locator('input[name="city"]').first().fill(options.city);
  await page.locator('input[name="email"]').first().fill(options.email);
  await page.locator('input[type="tel"]').first().fill(options.phone);
  await sleep(ctx, 500);

  const enabled = await waitFor(page, ctx, async () => page.evaluate(() => {
    const b = [...document.querySelectorAll('button')]
      .find((x) => x.offsetParent !== null && /GET A CALLBACK/i.test(x.innerText || ''));
    return Boolean(b && !b.disabled);
  }), 8000);
  if (!enabled) {
    const errors = await page.evaluate(() => [...document.querySelectorAll('.text-red-500, [role="alert"]')]
      .map((e) => (e.innerText || '').trim()).filter((t) => t && t !== '*').slice(0, 3).join(' | ')).catch(() => '');
    throw new ctx.sdk.SkillError('validation_failed', `联系人信息未通过校验${errors ? `：${errors}` : ''}`);
  }
  await clickDomButton(page, ctx, 'GET A CALLBACK');
  const modal = await waitFor(page, ctx, async () => page.evaluate(() => {
    const d = [...document.querySelectorAll('[role="dialog"]')].find((x) => /Confirmation/i.test(x.innerText || ''));
    return Boolean(d);
  }), 8000);
  if (!modal) throw new ctx.sdk.SkillError('selector_timeout', '点击 GET A CALLBACK 后未出现 Confirmation 弹窗');
}

export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    if (error instanceof ParamError) throw new sdk.SkillError(error.code, error.message);
    throw error;
  }

  if (!options.artifactDir) {
    throw new sdk.SkillError('artifact_write_failed', 'artifactDir is required (runner-injected absolute path)');
  }
  try { await fs.mkdir(options.artifactDir, { recursive: true }); } catch (error) {
    throw new sdk.SkillError('artifact_write_failed', `failed to create ${options.artifactDir}: ${error?.message ?? error}`);
  }

  const deadline = Date.now() + options.timeoutMs;
  const profileDir = sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  let launchPromise = null;

  progress(ctx, 10, '启动浏览器');
  launchPromise = sdk.launchChrome({ profileDir, headless: options.headless });
  launchPromise.then((late) => {
    if (ctx.signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
  }, () => {});
  try {
    handle = await sdk.abortable(launchPromise, ctx.signal);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
  }

  try {
    const page = handle.page ?? handle.context?.pages?.()[0] ?? await sdk.abortable(handle.context.newPage(), ctx.signal);
    progress(ctx, 20, '打开 AUTO24.rw 卖车表单');
    try {
      await sdk.abortable(page.goto(SITE.sellUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }), ctx.signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('page_load_timeout', `无法打开 ${SITE.sellUrl}: ${error?.message ?? error}`);
    }
    await sleep(ctx, 1200);
    // 站点会把草稿写进 localStorage（a24_sell_car_draft），清掉以从第 1 步开始。
    await sdk.abortable(page.evaluate(() => {
      try { localStorage.removeItem('a24_sell_car_draft'); } catch { /* ignore */ }
    }), ctx.signal).catch(() => {});
    try {
      await sdk.abortable(page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }), ctx.signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('page_load_timeout', `刷新 ${SITE.sellUrl} 失败：${error?.message ?? error}`);
    }
    const ready = await waitFor(page, ctx, async () => (await page.locator('input[name="firstRegistration"]').count()) > 0, 25000);
    if (!ready) {
      const body = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200)).catch(() => '');
      throw new sdk.SkillError('form_not_ready', `AUTO24.rw 卖车表单未出现（${body || '空页面'}）`);
    }

    await dismissIntroPopup(page, ctx);
    await sleep(ctx, 800);
    progress(ctx, 35, '填写车辆信息');
    await fillVehicleStep(page, ctx, options);
    if (Date.now() > deadline) throw new sdk.SkillError('validation_failed', 'run timed out before submit; nothing was submitted');

    progress(ctx, 55, '填写联系人信息');
    await fillPersonalStep(page, ctx, options);

    progress(ctx, 75, '截图预览');
    await saveShot(page, options.artifactDir, 'preview.png', ctx);
    if (options.dryRun) {
      return buildResult({
        status: 'dry_run_ready',
        dryRun: true,
        make: options.make,
        model: options.model,
        year: options.year,
        phone: options.phone,
        nextStep: 'dryRun 已填完两步并打开确认弹窗但未提交；设置 dryRun=false 才会勾选 Terms 并提交 CreateSellLead',
      });
    }

    // 真实提交：勾选 Terms 并点 SUBMIT，抓 CreateSellLead 响应。
    const responsePromise = page.waitForResponse(
      (r) => r.url() === SITE.graphqlUrl && r.request().method() === 'POST'
        && (r.request().postData() || '').includes('CreateSellLead'),
      { timeout: Math.max(5000, Math.min(30000, deadline - Date.now())) },
    ).catch(() => null);

    progress(ctx, 85, '确认并提交');
    await sdk.abortable(page.evaluate(() => {
      const d = [...document.querySelectorAll('[role="dialog"]')].find((x) => /Confirmation/i.test(x.innerText || ''));
      const cb = d?.querySelector('#termsAccepted, [role="checkbox"], input[type="checkbox"]');
      if (cb) cb.click();
    }), ctx.signal);
    await sleep(ctx, 500);
    const enabled = await waitFor(page, ctx, async () => page.evaluate(() => {
      const d = [...document.querySelectorAll('[role="dialog"]')].find((x) => /Confirmation/i.test(x.innerText || ''));
      const b = d && [...d.querySelectorAll('button')].find((x) => /SUBMIT/i.test(x.innerText || ''));
      return Boolean(b && !b.disabled);
    }), 6000);
    if (!enabled) throw new sdk.SkillError('validation_failed', 'Terms 勾选后 SUBMIT 仍不可用');

    await sdk.abortable(page.evaluate(() => {
      const d = [...document.querySelectorAll('[role="dialog"]')].find((x) => /Confirmation/i.test(x.innerText || ''));
      const b = d && [...d.querySelectorAll('button')].find((x) => /SUBMIT/i.test(x.innerText || ''));
      if (b) b.click();
    }), ctx.signal);

    const response = await responsePromise;
    if (!response) {
      throw new sdk.SkillError('post_unknown', '已点击 SUBMIT 但未捕获到 CreateSellLead 响应；请人工到站点确认，禁止自动重试以免重复提交');
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    const result = payload?.data?.createSellLead;
    if (response.ok() && result?.success) {
      await sleep(ctx, 800);
      await saveShot(page, options.artifactDir, 'submitted.png', ctx).catch(() => null);
      log(ctx, 'info', `CreateSellLead success lead=${result.sellLead?._id ?? '-'}`);
      return buildResult({
        status: 'submitted',
        dryRun: false,
        make: options.make,
        model: options.model,
        year: options.year,
        leadId: result.sellLead?._id || null,
        message: result.message || 'submitted',
        phone: options.phone,
        nextStep: '线索已提交，AUTO24.rw 会电话联系卖家；无需重复提交',
      });
    }
    const errMsg = result?.message || result?.error || payload?.errors?.[0]?.message || `HTTP ${response.status()}`;
    throw new sdk.SkillError('submit_failed', `CreateSellLead 失败：${String(errMsg).slice(0, 240)}`);
  } finally {
    if (handle) await handle.close?.().catch(() => {});
    else if (launchPromise) Promise.resolve(launchPromise).then((h) => h.close?.()).catch(() => {});
  }
}
