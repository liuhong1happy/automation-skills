// skill: auto24.listing_publish@0.1.0
//
// AUTO24（auto24.ci / auto24.ma / auto24.sn / auto24.co.za）「Sell Your Car」
// 回电线索表单自动填写/提交。
//
// 重要：AUTO24 这 4 个站是同一套 React SPA，公开入口只有 /en/sell-car
// （或 /sell-car），用途是提交卖车线索（品牌/车型/年份/里程区间/变速箱/燃料/
// 车况 + 姓名/国际电话），站点会回电，不是公开车源广告；auto24.rw 是另一套
// Next.js 表单，且明确拒绝「首次登记在海外」的车辆，因此不在本 skill 支持范围。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  InputError,
  SKILL_ID,
  buildLeadPayload,
  chooseMileageOption,
  maskPhone,
  normalizeParams,
} from './lib.mjs';

export const id = SKILL_ID;
export const version = '0.1.6';

const FORM_WAIT_MS = 30000;
const STEP2_WAIT_MS = 20000;
const SUBMIT_RESPONSE_MS = 45000;

function isAbort(error, sdk) {
  return (typeof sdk?.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function toSkillError(error, sdk, submitted = false) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  if (error?.name === 'SkillError') return error;
  if (isAbort(error, sdk)) return error;
  if (submitted) {
    return new sdk.SkillError(
      'post_unknown',
      `已点击 GET A CALLBACK 但确认结果失败：${error?.message ?? error}；请人工到站点核对，禁止自动重试以免重复提交`,
    );
  }
  return new sdk.SkillError('submit_failed', error?.message ?? String(error));
}

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}

function progress(ctx, pct, note) {
  try { ctx.progress(pct, note); } catch { /* ignore */ }
}

async function sleep(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

function checkDeadline(deadline, sdk) {
  if (Date.now() >= deadline) {
    throw new sdk.SkillError('submit_failed', 'run timed out before submit; nothing was posted');
  }
}

function normalized(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^a-z0-9]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function waitForAny(page, ctx, deadline, selectors, timeoutMs) {
  const end = Math.min(deadline, Date.now() + (timeoutMs || FORM_WAIT_MS));
  for (;;) {
    checkDeadline(deadline, ctx.sdk);
    for (const selector of selectors) {
      const count = await ctx.sdk.abortable(page.locator(selector).first().count(), ctx.signal).catch(() => 0);
      if (count > 0) return selector;
    }
    if (Date.now() >= end) return null;
    await sleep(ctx, 500);
  }
}

async function gotoForm(page, config, ctx, deadline) {
  progress(ctx, 15, '打开 AUTO24 Sell Car 表单');
  try {
    await ctx.sdk.abortable(
      page.goto(config.formUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(90000, Math.max(5000, deadline - Date.now())) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('page_load_timeout', `无法打开 ${config.formUrl}: ${error?.message ?? error}`);
  }
  const ready = await waitForAny(page, ctx, deadline, ['.ant-select', 'input[name="fullName"]'], FORM_WAIT_MS);
  if (!ready) {
    const body = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 300)).catch(() => '');
    throw new ctx.sdk.SkillError('form_not_ready', `${config.site} 表单未出现（${body || '空页面'}）`);
  }
}

async function readSelects(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate(() => [...document.querySelectorAll('.ant-select')]
      .filter((el) => el.offsetParent !== null)
      .map((el, index) => ({
        index,
        disabled: el.classList.contains('ant-select-disabled'),
        text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
      }))),
    ctx.signal,
  );
}

async function openSelect(page, ctx, placeholderRe, deadline) {
  const end = Math.min(deadline, Date.now() + 20000);
  for (;;) {
    checkDeadline(deadline, ctx.sdk);
    const list = await readSelects(page, ctx);
    const hit = list.find((item) => placeholderRe.test(item.text));
    if (hit) {
      if (hit.disabled) {
        if (Date.now() >= end) throw new ctx.sdk.SkillError('option_not_found', `下拉不可用: ${hit.text}`);
        await sleep(ctx, 400);
        continue;
      }
      await ctx.sdk.abortable(
        page.evaluate((source) => {
          document.querySelectorAll('[data-ops-target]').forEach((node) => node.removeAttribute('data-ops-target'));
          const re = new RegExp(source, 'i');
          const el = [...document.querySelectorAll('.ant-select')]
            .find((node) => node.offsetParent !== null && re.test((node.innerText || '').replace(/\s+/g, ' ')));
          if (el) el.setAttribute('data-ops-target', '1');
        }, placeholderRe.source),
        ctx.signal,
      );
      let opened = false;
      for (let attempt = 0; attempt < 6 && !opened; attempt += 1) {
        if (attempt > 0) await sleep(ctx, 400);
        await ctx.sdk.abortable(
          page.evaluate((source) => {
            const re = new RegExp(source, 'i');
            const el = [...document.querySelectorAll('.ant-select')]
              .find((node) => node.offsetParent !== null && re.test((node.innerText || '').replace(/\s+/g, ' ')));
            if (!el) return false;
            el.scrollIntoView({ block: 'center' });
            const target = el.querySelector('.ant-select-selector') || el;
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
            target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
            const input = el.querySelector('input');
            if (input) { try { input.focus(); } catch { /* ignore */ } }
            return true;
          }, placeholderRe.source),
          ctx.signal,
        );
        for (let wait = 0; wait < 8; wait += 1) {
          await sleep(ctx, 300);
          const ddOpen = await ctx.sdk.abortable(
            page.evaluate(() => Boolean(document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)'))),
            ctx.signal,
          );
          if (ddOpen) { opened = true; break; }
        }
        // 合成事件偶发被 React 忽略：再用真实鼠标点击 selector 兜底。
        if (!opened) {
          try {
            const box = page.locator('.ant-select').filter({ hasText: placeholderRe }).first();
            await ctx.sdk.abortable(box.locator('.ant-select-selector').click({ timeout: 3000 }), ctx.signal);
          } catch (error) {
            if (isAbort(error, ctx.sdk)) throw error;
          }
          for (let wait = 0; wait < 8; wait += 1) {
            await sleep(ctx, 300);
            const ddOpen = await ctx.sdk.abortable(
              page.evaluate(() => Boolean(document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)'))),
              ctx.signal,
            );
            if (ddOpen) { opened = true; break; }
          }
        }
      }
      if (!opened) throw new ctx.sdk.SkillError('option_not_found', `下拉 ${placeholderRe} 没有展开`);
      return;
    }
    if (Date.now() >= end) {
      throw new ctx.sdk.SkillError('option_not_found', `找不到下拉 ${placeholderRe}（当前: ${list.map((x) => x.text).join(' | ')}）`);
    }
    await sleep(ctx, 400);
  }
}

async function readOptions(page, ctx, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const options = await ctx.sdk.abortable(
      page.evaluate(() => {
        const dd = document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
        if (!dd) return [];
        return [...dd.querySelectorAll('.ant-select-item-option-content')]
          .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean);
      }),
      ctx.signal,
    );
    if (options.length > 0 || Date.now() >= end) return options;
    await sleep(ctx, 400);
  }
}

async function pickOption(page, ctx, optionText) {
  const target = String(optionText);
  const dropdown = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
  const exact = dropdown.locator('.ant-select-item-option').filter({ hasText: target }).first();
  try {
    await ctx.sdk.abortable(exact.click({ timeout: 6000 }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    const clicked = await ctx.sdk.abortable(
      page.evaluate((wanted) => {
        const dd = document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
        if (!dd) return false;
        const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const hit = [...dd.querySelectorAll('.ant-select-item-option')]
          .find((el) => norm(el.innerText) === norm(wanted))
          || [...dd.querySelectorAll('.ant-select-item-option')]
            .find((el) => norm(el.innerText).includes(norm(wanted)));
        if (!hit) return false;
        hit.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      }, target),
      ctx.signal,
    );
    if (!clicked) throw new ctx.sdk.SkillError('option_not_found', `无法选中选项: ${target}`);
  }
  await sleep(ctx, 1200);
  // 等下拉完全收起，避免下一次打开选择框时被旧浮层拦截/吞掉事件。
  const closeEnd = Date.now() + 3000;
  while (Date.now() < closeEnd) {
    const stillOpen = await ctx.sdk.abortable(
      page.evaluate(() => Boolean(document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)'))),
      ctx.signal,
    ).catch(() => false);
    if (!stillOpen) break;
    await sleep(ctx, 250);
  }
  await sleep(ctx, 300);
}

async function selectField(page, ctx, { placeholderRe, label, choose, deadline, search }) {
  await openSelect(page, ctx, placeholderRe, deadline);
  let options = [];
  if (search) {
    const raw = String(search).trim();
    const terms = [raw];
    for (let len = raw.length - 1; len >= Math.max(3, Math.ceil(raw.length / 2)); len -= 1) {
      terms.push(raw.slice(0, len));
    }
    for (const term of terms) {
      try {
        const input = page.locator('[data-ops-target="1"] input').first();
        if ((await input.count()) > 0) {
          await input.focus({ timeout: 3000 }).catch(() => {});
          await input.fill('', { timeout: 3000 }).catch(() => {});
          await sleep(ctx, 200);
        }
        await ctx.sdk.abortable(page.keyboard.type(term, { delay: 35 }), ctx.signal);
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
      }
      await sleep(ctx, 1100);
      options = await readOptions(page, ctx, 1500);
      if (options.length > 0) {
        const hit = choose(options);
        if (hit) {
          await pickOption(page, ctx, hit);
          log(ctx, 'info', `${label} selected: ${hit}`);
          return hit;
        }
      }
    }
    // 搜索词都无结果（或未过滤出目标）：清空输入读取当下列表再尝试本地归一匹配。
    try {
      const input = page.locator('[data-ops-target="1"] input').first();
      if ((await input.count()) > 0) {
        await input.fill('', { timeout: 3000 }).catch(() => {});
        await sleep(ctx, 800);
        const full = await readOptions(page, ctx, 1500);
        if (full.length > 0) options = full;
      }
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
    }
  } else {
    options = await readOptions(page, ctx);
  }
  if (options.length === 0) {
    throw new ctx.sdk.SkillError('option_not_found', `${label} 下拉没有选项`);
  }
  const chosen = choose(options);
  if (!chosen) {
    throw new ctx.sdk.SkillError(
      'option_not_found',
      `${label} 没有匹配项（可选: ${options.slice(0, 15).join(' | ')}）`,
    );
  }
  await pickOption(page, ctx, chosen);
  log(ctx, 'info', `${label} selected: ${chosen}`);
  return chosen;
}

function pickByNormalized(options, wanted) {
  const compact = (v) => normalized(v).replace(/\s+/g, '');
  const target = normalized(wanted);
  const targetCompact = compact(wanted);
  if (!target) return options[0];
  const exact = options.find((item) => normalized(item) === target || compact(item) === targetCompact);
  if (exact) return exact;
  const contains = options.find((item) => {
    const n = normalized(item);
    const c = compact(item);
    return n.includes(target) || target.includes(n) || c.includes(targetCompact) || targetCompact.includes(c);
  });
  return contains || null;
}

async function fillStepOne(page, ctx, params, deadline) {
  progress(ctx, 30, '填写车辆信息');
  await selectField(page, ctx, {
    placeholderRe: /(select a brand|s.lectionnez.*marque)/i,
    label: 'brand',
    choose: (options) => pickByNormalized(options, params.make),
    search: params.make,
    deadline,
  });
  await selectField(page, ctx, {
    placeholderRe: /(select a model|s.lectionnez.*mod.le)/i,
    label: 'model',
    choose: (options) => pickByNormalized(options, params.model),
    search: params.model,
    deadline,
  });
  await selectField(page, ctx, {
    placeholderRe: /(select year|choisissez une ann.e)/i,
    label: 'year',
    choose: (options) => options.find((item) => String(item).trim() === String(params.year)) || null,
    deadline,
  });
  await selectField(page, ctx, {
    placeholderRe: /(mileage|kilom.trage)/i,
    label: 'mileage',
    choose: (options) => chooseMileageOption(options, params.mileageKm),
    deadline,
  });
  await selectField(page, ctx, {
    placeholderRe: /transmission/i,
    label: 'transmission',
    choose: (options) => options.find((item) => (params.transmission === 'manual'
      ? /manual|manuel/i.test(item)
      : /automatic|automat/i.test(item))) || null,
    deadline,
  });
  await selectField(page, ctx, {
    placeholderRe: /(fuel|carburant)/i,
    label: 'fuel',
    choose: (options) => {
      const map = {
        petrol: /petrol|essence/i,
        diesel: /diesel/i,
        hybrid: /hybrid|hybride/i,
        phev: /phev/i,
        electric: /electric|électrique|electrique/i,
        other: /other|autre/i,
      };
      return options.find((item) => (map[params.fuel] || map.other).test(item) && !/placeholder|carburant/i.test(item)) || null;
    },
    deadline,
  });
  await selectField(page, ctx, {
    placeholderRe: /(select a condition|condition du v.hicule)/i,
    label: 'condition',
    choose: (options) => {
      const map = {
        excellent: /excellent/i,
        good: /good|bon\.?\s*.?tat/i,
        average: /average|moyen/i,
        damaged: /damaged|accident/i,
      };
      return options.find((item) => map[params.condition].test(item)) || null;
    },
    deadline,
  });
}

async function continueToStepTwo(page, ctx, deadline) {
  const button = page.locator('button:has-text("CONTINUE")').first();
  const end = Math.min(deadline, Date.now() + 10000);
  for (;;) {
    const disabled = await ctx.sdk.abortable(button.isDisabled().catch(() => true), ctx.signal);
    if (!disabled) break;
    if (Date.now() >= end) throw new ctx.sdk.SkillError('form_not_ready', 'CONTINUE 按钮一直不可用（必填项未填全）');
    await sleep(ctx, 400);
  }
  await ctx.sdk.abortable(button.click({ timeout: 8000 }), ctx.signal);
  const ready = await waitForAny(page, ctx, deadline, ['input[name="fullName"]', 'input[name="number"]'], STEP2_WAIT_MS);
  if (!ready) throw new ctx.sdk.SkillError('form_not_ready', '未进入 Personal Details 步骤');
}

async function setPhoneCountry(page, ctx, iso, dialCode) {
  const current = await page.evaluate(() => document.querySelector('.selected-dial-code')?.textContent?.trim() || '').catch(() => '');
  if (current === dialCode) return;
  await ctx.sdk.abortable(page.locator('.selected-flag').first().click({ timeout: 8000 }), ctx.signal);
  await sleep(ctx, 400);
  const clicked = await page.evaluate((countryIso) => {
    const li = document.querySelector(`li.country[data-country-code="${countryIso}"]`);
    if (!li) return false;
    li.click();
    return true;
  }, iso).catch(() => false);
  if (!clicked) {
    await ctx.sdk.abortable(
      page.locator(`li.country[data-country-code="${iso}"]`).first().click({ force: true, timeout: 5000 }),
      ctx.signal,
    ).catch(() => {});
  }
  await sleep(ctx, 500);
  const after = await page.evaluate(() => document.querySelector('.selected-dial-code')?.textContent?.trim() || '').catch(() => '');
  if (after !== dialCode) {
    throw new ctx.sdk.SkillError('phone_invalid', `电话国家码设置失败：期望 ${dialCode}，当前 ${after || '未知'}`);
  }
}

async function fillStepTwo(page, ctx, params) {
  progress(ctx, 65, '填写联系方式');
  await ctx.sdk.abortable(
    page.locator('input[name="fullName"]').first().fill(params.contactName, { timeout: 10000 }),
    ctx.signal,
  );
  await setPhoneCountry(page, ctx, params.phone.iso, params.phone.dialCode);
  const tel = page.locator('input[name="number"]').first();
  if ((await tel.count()) === 0) {
    throw new ctx.sdk.SkillError('form_not_ready', '电话输入框未出现');
  }
  await ctx.sdk.abortable(tel.fill(params.phone.national, { timeout: 10000 }), ctx.signal);
  await sleep(ctx, 600);
  const state = await ctx.sdk.abortable(
    tel.evaluate((el) => ({
      value: el.value,
      valid: el.checkValidity(),
      message: el.validationMessage || '',
    })),
    ctx.signal,
  );
  if (!state.valid || state.value !== params.phone.national) {
    throw new ctx.sdk.SkillError(
      'phone_invalid',
      `电话校验失败（${state.message || 'invalid'}）；本次未提交`,
    );
  }
}

async function screenshot(page, artifactDir, name, ctx) {
  const file = path.join(artifactDir, name);
  await ctx.sdk.abortable(page.screenshot({ path: file, fullPage: true }), ctx.signal).catch(() => {});
  return file;
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let launcher = null;
  let submitted = false;

  try {
    let p;
    try {
      p = normalizeParams(params);
    } catch (error) {
      throw toSkillError(error, sdk);
    }
    if (!p.artifactDir) {
      throw new sdk.SkillError('artifact_write_failed', 'artifactDir is required (runner-injected absolute path)');
    }
    await fs.mkdir(p.artifactDir, { recursive: true }).catch((error) => {
      throw new sdk.SkillError('artifact_write_failed', `failed to create ${p.artifactDir}: ${error?.message ?? error}`);
    });

    const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0 ? Math.min(p.timeoutMs, ctx.timeoutMs) : p.timeoutMs;
    const deadline = Date.now() + budget;
    const profileDir = sdk.ensureProfileDir(p.accountRef);
    log(ctx, 'info', `${p.site} sell-lead start dryRun=${p.dryRun} vehicle=${p.year} ${p.make} ${p.model} mileage=${p.mileageKm}`);
    log(ctx, 'warn', 'AUTO24 的 Sell Your Car 是回电线索表单（不是公开车源广告）；请确认业务用途');

    progress(ctx, 10, '启动浏览器');
    launcher = await sdk.abortable(
      sdk.launchChrome({ profileDir, headless: false }).then((late) => {
        launcher = late;
        if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
        return late;
      }),
      signal,
    ).catch((error) => {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    });
    const page = launcher.page
      ?? launcher.context?.pages?.()[0]
      ?? await sdk.abortable(launcher.context.newPage(), signal);

    await gotoForm(page, p.config, ctx, deadline);
    await screenshot(page, p.artifactDir, 'step1.png', ctx);

    await fillStepOne(page, ctx, p, deadline);
    await screenshot(page, p.artifactDir, 'step1-filled.png', ctx);

    await continueToStepTwo(page, ctx, deadline);
    await fillStepTwo(page, ctx, p);
    await screenshot(page, p.artifactDir, 'step2-filled.png', ctx);

    const payload = buildLeadPayload(p);
    if (p.dryRun) {
      await screenshot(page, p.artifactDir, 'preview.png', ctx);
      progress(ctx, 95, 'dryRun 预览完成');
      return {
        site: p.site,
        dryRun: true,
        submitted: false,
        lead: {
          make: p.make,
          model: p.model,
          year: p.year,
          mileageRange: p.mileageRange,
          transmission: p.transmission,
          fuel: p.fuel,
          condition: p.condition,
          contactName: p.contactName,
          phoneMasked: maskPhone(p.phone.full),
        },
        payloadPreview: payload,
        artifactDir: p.artifactDir,
        checkedAt: new Date().toISOString(),
        warnings: ['AUTO24 Sell Your Car 是回电线索表单，不是公开车源广告'],
      };
    }

    progress(ctx, 85, '提交回电线索');
    const responsePromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().includes('/api/selling-cars'),
      { timeout: SUBMIT_RESPONSE_MS },
    ).catch(() => null);
    const submitButton = page.locator('button:has-text("GET A CALLBACK")').first();
    if ((await submitButton.count()) === 0) {
      throw new sdk.SkillError('form_not_ready', '未找到 GET A CALLBACK 提交按钮');
    }
    submitted = true;
    await sdk.abortable(submitButton.click({ timeout: 10000 }), signal);
    const response = await responsePromise;
    let respStatus = 0;
    let respBody = '';
    if (response) {
      respStatus = response.status();
      try { respBody = (await response.text()).slice(0, 300); } catch { /* ignore */ }
    }
    await screenshot(page, p.artifactDir, 'after-submit.png', ctx);
    if (response && response.ok()) {
      progress(ctx, 100, '已提交');
      return {
        site: p.site,
        dryRun: false,
        submitted: true,
        responseStatus: respStatus,
        lead: {
          make: p.make,
          model: p.model,
          year: p.year,
          mileageRange: p.mileageRange,
          transmission: p.transmission,
          fuel: p.fuel,
          condition: p.condition,
          contactName: p.contactName,
          phoneMasked: maskPhone(p.phone.full),
        },
        artifactDir: p.artifactDir,
        checkedAt: new Date().toISOString(),
        warnings: ['AUTO24 Sell Your Car 是回电线索表单，不是公开车源广告'],
      };
    }
    if (response && respStatus >= 400 && respStatus < 500) {
      throw new sdk.SkillError(
        'submit_failed',
        `站点拒绝提交（HTTP ${respStatus}）${respBody ? `: ${respBody}` : ''}`,
      );
    }
    throw new sdk.SkillError(
      'post_unknown',
      response
        ? `提交后站点返回 HTTP ${respStatus}，结果未确认`
        : '已点击 GET A CALLBACK 但未收到提交响应，结果未确认',
    );
  } catch (error) {
    throw toSkillError(error, sdk, submitted);
  } finally {
    if (launcher) {
      try { await launcher.close?.(); } catch { /* ignore */ }
    }
  }
}

export default { id, version, execute };
