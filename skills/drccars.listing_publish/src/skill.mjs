// skill: drccars.listing_publish@0.1.2
//
// 用 drccars-main 的持久登录 profile 在 DRCCARS（drccars.com，刚果金，仅法语）发布车源：
//   /dashboard/cars/new（店铺页「Ajouter un véhicule」同一页）。
//
// 硬要求：
//   - 不自动登录：先打开 /dashboard 验证卖家中心可达且没有被重定向到 /login，
//     否则 account_not_logged_in。
//   - dryRun 默认 true：填完表单 + 截图到 artifactDir，绝不提交。
//   - 只有 dryRun=false 才提交。提交走 Supabase REST，成功即进入「待审核」：
//     卖家中心显示 EN ATTENTE / Soumis pour validation，公开 /cars/<id> 在审核前 404。
//     公开页 404 不是失败；确认到 EN ATTENTE 就返回 status=pending_review。
//   - 提交后无法确认结果一律 post_unknown（转人工），绝不报 failed（会被自动重试导致重复发布）。
//   - 卖家中心偶发卡在 Chargement…：最多等/重载约 20s，不误报登录态丢失。
//   - 表单控件没有 name/id：按 Type d'annonce 文案、select 选项文字、input[type=number]
//     的 DOM 顺序、placeholder、label 定位。改版时需同步。
//
// 错误码：invalid_params / artifact_write_failed / account_not_logged_in /
//         selector_timeout（字段/选项没出现）/ page_load_timeout（导航或 dashboard 卡住）/
//         browser_launch_failed / rate_limited（法语维护/限流页，本次确定未提交）/
//         post_unknown（已点提交但无法确认，必须人工核对，不能自动重试）。
//
// 登录态 profile：ctx.sdk.ensureProfileDir('drccars-main') => $OPS_HOME/profiles/drccars-main。
// 本机旧脚本的 profile 在 ~/Library/Application Support/sino-ops-pw/drccars；关闭 Chrome 后
// 把整个目录复制到 ~/.ops/profiles/drccars-main（或在新 profile 里手动登录一次）即可复用。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_ADDRESS,
  DASHBOARD_URL,
  IMAGE_MAX,
  IMAGE_MAX_BYTES,
  NEW_LISTING_URL,
  ParamError,
  buildListingResult,
  buildPublicListingUrl,
  classifyDashboardState,
  classifySubmitOutcome,
  extractListingId,
  isLoginUrl,
  looseKey,
  matchNotice,
  normalizeParams,
} from './lib.mjs';

export const id = 'drccars.listing_publish';
export const version = '0.1.2';

const NAV_TIMEOUT_MAX = 45000;
const FORM_WAIT_MS = 30000;
const DASHBOARD_WAIT_MS = 20000;
const CONFIRM_WAIT_MS = 25000;
const IMAGE_TOTAL_BYTES = IMAGE_MAX_BYTES * IMAGE_MAX;

function isAbortError(sdk, error) {
  return (typeof sdk.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function asSkillError(sdk, error, fallbackCode = 'publish_failed', submitted = false) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  if (isAbortError(sdk, error)) return error;
  const isSkillError = error?.name === 'SkillError'
    || (typeof sdk.SkillError === 'function' && error instanceof sdk.SkillError);
  if (isSkillError) {
    // 提交后除 post_unknown / need_human 外都只能转人工，不能变成可重试的失败。
    if (submitted && error.code !== 'post_unknown' && error.code !== 'need_human') {
      return new sdk.SkillError(
        'post_unknown',
        `已点击提交，后续步骤出错（${error.code ?? 'unknown'}）：${error.message ?? error}`,
      );
    }
    return error;
  }
  if (submitted) {
    return new sdk.SkillError(
      'post_unknown',
      `已点击提交但确认过程出错：${error?.message ?? error}；请人工核对卖家中心`,
    );
  }
  return new sdk.SkillError(fallbackCode, error?.message ?? String(error));
}

function remainingMs(sdk, deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('page_load_timeout', 'run timed out');
  return left;
}

function progress(ctx, pct, note) {
  try {
    ctx.progress(pct, note);
  } catch {
    // 进度通知失败不影响执行。
  }
}

async function readBody(page, sdk, signal) {
  try {
    return await sdk.abortable(
      page.evaluate(() => (document.body?.innerText || '').slice(0, 8000)),
      signal,
    );
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return '';
  }
}

async function hasPasswordInput(page, sdk, signal) {
  try {
    return await sdk.abortable(page.evaluate(() => Boolean(
      document.querySelector('input[type="password"], input[name="password"]'),
    )), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return false;
  }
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
    throw new sdk.SkillError('page_load_timeout', `navigation failed (${url}): ${error?.message ?? error}`);
  }
  if (response && typeof response.status === 'function' && response.status() >= 500) {
    throw new sdk.SkillError('page_load_timeout', `page returned HTTP ${response.status()}: ${url}`);
  }
  await sdk.abortable(sdk.sleep(600), signal);
  return response;
}

/** 打开 /dashboard，验证登录态；Chargement… 最多等 20s 并重载一次。 */
async function openDashboard(page, normalized, sdk, signal, deadline, ctx) {
  await gotoPage(page, DASHBOARD_URL, sdk, signal, deadline);

  const started = Date.now();
  let reloaded = false;
  let lastState = 'unknown';
  while (Date.now() - started < DASHBOARD_WAIT_MS && Date.now() < deadline) {
    const body = await readBody(page, sdk, signal);
    const state = classifyDashboardState({
      url: page.url(),
      bodyText: body,
      hasPasswordInput: await hasPasswordInput(page, sdk, signal),
    });
    lastState = state;

    if (state === 'login') {
      throw new sdk.SkillError(
        'account_not_logged_in',
        `account ${normalized.accountRef} is not logged in (dashboard redirected to login)`,
      );
    }
    if (state === 'dashboard') {
      ctx.log('info', `seller dashboard ready: ${page.url()}`);
      return;
    }

    const notice = matchNotice(body);
    if (notice) {
      throw new sdk.SkillError(
        'rate_limited',
        `DRCCARS 暂时不可用（${notice}）；本次未提交，可稍后重试`,
      );
    }

    if (state === 'loading' && !reloaded && Date.now() - started > 10000) {
      reloaded = true;
      ctx.log('warn', 'seller dashboard stuck on Chargement…; reloading once');
      await gotoPage(page, DASHBOARD_URL, sdk, signal, deadline);
    }
    await sdk.abortable(sdk.sleep(1000), signal);
  }

  // 最后一次判定：登录页/限流页优先于超时。
  const body = await readBody(page, sdk, signal);
  if (isLoginUrl(page.url()) || await hasPasswordInput(page, sdk, signal)) {
    throw new sdk.SkillError(
      'account_not_logged_in',
      `account ${normalized.accountRef} is not logged in (dashboard redirected to login)`,
    );
  }
  const notice = matchNotice(body);
  if (notice) {
    throw new sdk.SkillError('rate_limited', `DRCCARS 暂时不可用（${notice}）；本次未提交，可稍后重试`);
  }
  throw new sdk.SkillError(
    'page_load_timeout',
    `seller dashboard did not finish loading within ${Math.round(DASHBOARD_WAIT_MS / 1000)}s `
      + `(last state: ${lastState}, url: ${page.url()}); 可能是站点变慢，重试或人工打开确认`,
  );
}

/** 等发布表单出现；期间每秒检查登录跳转与维护/限流提示。 */
async function waitForNewListingForm(page, sdk, signal, deadline) {
  const started = Date.now();
  let lastUrl = page.url();
  while (Date.now() - started < FORM_WAIT_MS && Date.now() < deadline) {
    lastUrl = page.url();
    const body = await readBody(page, sdk, signal);
    if (isLoginUrl(lastUrl) || await hasPasswordInput(page, sdk, signal)) {
      throw new sdk.SkillError('account_not_logged_in', 'publish form redirected to login');
    }
    const notice = matchNotice(body);
    if (notice) {
      throw new sdk.SkillError(
        'rate_limited',
        `DRCCARS 暂时不能发布（${notice}）；本次未提交，可稍后重试`,
      );
    }
    let ready = false;
    try {
      ready = await sdk.abortable(page.evaluate(() => {
        const text = document.body?.innerText || '';
        const hasLanguage = /Type d'annonce|Prix de vente|État|Titre|Listing type|Sale price|Condition|Title|Description/i.test(text);
        const hasControls = Boolean(
          document.querySelector('input[type="file"]')
          || document.querySelector('textarea')
          || document.querySelector('input[type="number"]'),
        );
        return hasLanguage && hasControls;
      }), signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
    }
    if (ready) return;
    await sdk.abortable(sdk.sleep(500), signal);
  }
  throw new sdk.SkillError(
    'selector_timeout',
    `DRCCARS 发布表单未出现（${lastUrl}）；登录态可能失效或页面改版`,
  );
}

async function clickAdType(page, sdk, signal, ctx) {
  try {
    for (const label of ['À vendre', 'For sale']) {
      const locator = page.getByText(label, { exact: true }).first();
      if ((await locator.count()) > 0) {
        await sdk.abortable(locator.click({ timeout: 8000 }), signal);
        ctx.log('info', `ad type: ${label}`);
        return true;
      }
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
  }
  // 回退：在可点击元素里找文字精确等于 À vendre 的最小元素。
  try {
    const clicked = await sdk.abortable(page.evaluate(() => {
      const norm = (value) => String(value ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/\s+/g, ' ').trim();
      const needles = [norm('À vendre'), norm('For sale')];
      const elements = [...document.querySelectorAll('button, label, [role="button"], [role="radio"], span, div')];
      const matches = elements.filter((element) => needles.includes(norm(element.textContent)));
      const target = matches.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
      if (!target) return false;
      target.scrollIntoView({ block: 'center' });
      target.click();
      return true;
    }), signal);
    if (clicked) {
      ctx.log('info', 'ad type: À vendre (DOM click)');
      return true;
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
  }
  // 站点默认就是 À vendre；点不到不阻断，但记录告警。
  ctx.log('warn', 'could not click "À vendre"; assuming the default ad type is correct');
  return false;
}

/**
 * 在所有可见 <select> 里找包含目标选项的一个；按去标点键比较（Pick-up == Pickup）。
 * 选项可能是异步填充的（如 Marque 联动），所以做有界轮询而不是只查一次。
 */
async function pickSelectByOption(page, wanted, sdk, signal, timeoutMs = 8000) {
  const needle = looseKey(wanted);
  const end = Date.now() + timeoutMs;
  do {
    const selects = page.locator('select');
    const count = await selects.count();
    for (let index = 0; index < count; index += 1) {
      const select = selects.nth(index);
      if (!await select.isVisible().catch(() => false)) continue;
      const labels = await select.locator('option').allTextContents();
      const match = labels.find((label) => looseKey(label) === needle);
      if (match === undefined) continue;
      try {
        await sdk.abortable(select.selectOption({ label: match }, { timeout: 8000 }), signal);
        return { ok: true, label: match.trim(), index };
      } catch (error) {
        if (isAbortError(sdk, error)) throw error;
        // label 带前后空白时退回 value。
        try {
          const value = await select.evaluate((element, target) => {
            const option = [...element.options].find((item) => (
              item.textContent || ''
            ).trim() === target);
            return option ? option.value : null;
          }, match.trim());
          if (value !== null) {
            await sdk.abortable(select.selectOption(value, { timeout: 8000 }), signal);
            return { ok: true, label: match.trim(), index };
          }
        } catch (error2) {
          if (isAbortError(sdk, error2)) throw error2;
        }
      }
    }
    await sdk.abortable(sdk.sleep(300), signal);
  } while (Date.now() < end);
  return { ok: false, index: -1 };
}

const SELECT_ALIASES = Object.freeze({
  condition: { occasion: ['Used', 'Occasion'], neuf: ['New', 'Neuf'] },
  transmission: { automatique: ['Automatic', 'Automatique'], manuelle: ['Manual', 'Manuelle'] },
  fuel: {
    essence: ['Petrol', 'Essence', 'Gasoline'],
    diesel: ['Diesel'],
    electrique: ['Electric', 'Électrique'],
    hybride: ['Hybrid', 'Hybride'],
  },
  bodyType: {
    'coupé': ['Coupe', 'Coupé'],
    'pick-up': ['Pick up', 'Pickup', 'Pick-up'],
    'break': ['Wagon', 'Break'],
  },
});

async function fillSelect(page, name, value, { sdk, signal, ctx, required = false }) {
  let picked = await pickSelectByOption(page, value, sdk, signal);
  if (!picked.ok) {
    const aliases = SELECT_ALIASES[name]?.[String(value).toLowerCase()] || [];
    for (const alias of aliases) {
      picked = await pickSelectByOption(page, alias, sdk, signal, 3000);
      if (picked.ok) break;
    }
  }
  if (!picked.ok && name === 'make') {
    // 品牌不在站点列表时，旧脚本的做法是选 Autre/Other 再补填品牌名。
    for (const fallback of ['Autre', 'Autres', 'Other']) {
      picked = await pickSelectByOption(page, fallback, sdk, signal);
      if (picked.ok) {
        await fillMakeTextInput(page, value, { sdk, signal, ctx });
        ctx.log('info', `make "${value}" not listed; selected ${fallback} (brand text input if present)`);
        return;
      }
    }
  }
  if (!picked.ok) {
    if (required) {
      throw new sdk.SkillError('selector_timeout', `select option not found: ${name}=${value}`);
    }
    ctx.log('warn', `select option not found, skipped: ${name}=${value}`);
    return;
  }
  ctx.log('info', `select ${name}: ${picked.label}`);
}

async function fillMakeTextInput(page, make, { sdk, signal, ctx }) {
  const candidates = [
    'input[placeholder*="make" i]',
    'input[placeholder*="marque" i]',
    'input[aria-label*="marque" i]',
    'input[name*="make" i]',
  ];
  for (const selector of candidates) {
    const locator = page.locator(selector).first();
    if ((await locator.count()) === 0) continue;
    if (!await locator.isVisible().catch(() => false)) continue;
    await sdk.abortable(locator.fill(make, { timeout: 8000 }), signal);
    return;
  }
  ctx.log('warn', `selected "Autre" but could not find the make text input for "${make}"`);
}

async function fillNumberByIndex(page, index, value, { sdk, signal, label, deadline }) {
  const inputs = page.locator('input[type="number"]');
  const count = await inputs.count();
  if (index >= count) {
    throw new sdk.SkillError('selector_timeout', `${label} field not found (input[type=number] #${index + 1})`);
  }
  await sdk.abortable(
    inputs.nth(index).fill(String(value), { timeout: Math.min(remainingMs(sdk, deadline), 10000) }),
    signal,
  );
}

async function fillPlaceholder(page, placeholder, value, { sdk, signal, index = 0, label, deadline }) {
  const locator = page.getByPlaceholder(placeholder);
  const count = await locator.count();
  if (index >= count) {
    throw new sdk.SkillError('selector_timeout', `${label} field not found (placeholder "${placeholder}")`);
  }
  await sdk.abortable(
    locator.nth(index).fill(String(value), { timeout: Math.min(remainingMs(sdk, deadline), 10000) }),
    signal,
  );
}

/** Pays 只有 label（或全页唯一没有 placeholder 的 text input）；用原生 setter 触发 React。 */
async function fillCountry(page, value, { sdk, signal, ctx }) {
  try {
    const ok = await sdk.abortable(page.evaluate((country) => {
      const norm = (input) => String(input ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/\s+/g, ' ').trim();
      const setValue = (element) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(element, country);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        element.blur();
      };
      const labels = [...document.querySelectorAll('label')];
      const label = labels.find((item) => norm(item.innerText) === norm('Pays'));
      if (label) {
        const control = label.control
          || (label.htmlFor ? document.getElementById(label.htmlFor) : null)
          || label.parentElement?.querySelector('input');
        if (control) {
          setValue(control);
          return true;
        }
      }
      // 旧脚本实测：国家是唯一没有 placeholder 的 text input。
      const unlabeled = [...document.querySelectorAll('input[type="text"]')]
        .find((element) => !element.placeholder);
      if (unlabeled) {
        setValue(unlabeled);
        return true;
      }
      return false;
    }, value), signal);
    if (ok) {
      ctx.log('info', `country: ${value}`);
      return true;
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
  }
  ctx.log('warn', 'country field not found; leaving the site default');
  return false;
}

/** 点配置/Documents 勾选：按 label 文案（去重音、去标点）匹配。 */
async function clickCheckboxLabel(page, label, { sdk, signal }) {
  return sdk.abortable(page.evaluate((needle) => {
    const norm = (value) => String(value ?? '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '');
    const wanted = norm(needle);
    if (!wanted) return false;
    for (const item of document.querySelectorAll('label')) {
      if (!norm(item.innerText).includes(wanted)) continue;
      const input = item.querySelector('input[type="checkbox"]')
        || (item.htmlFor ? document.getElementById(item.htmlFor) : null);
      if (input instanceof HTMLInputElement) {
        if (!input.checked) {
          input.scrollIntoView({ block: 'center' });
          input.click();
        }
        return true;
      }
    }
    for (const input of document.querySelectorAll('input[type="checkbox"]')) {
      const container = input.closest('label') || input.parentElement;
      if (container && norm(container.innerText).includes(wanted)) {
        if (!input.checked) {
          input.scrollIntoView({ block: 'center' });
          input.click();
        }
        return true;
      }
    }
    return false;
  }, label), signal);
}

async function fillCheckboxes(page, values, { sdk, signal, ctx, group }) {
  for (const value of values) {
    const clicked = await clickCheckboxLabel(page, value, { sdk, signal }).catch((error) => {
      if (isAbortError(sdk, error)) throw error;
      return false;
    });
    if (clicked) ctx.log('info', `${group} checked: ${value}`);
    else ctx.log('warn', `${group} option not found, skipped: ${value}`);
  }
}

async function attachImages(page, imageFiles, { sdk, signal, ctx, deadline }) {
  if (imageFiles.length === 0) return 0;
  const input = page.locator('input[type="file"]').first();
  if ((await input.count()) === 0) {
    ctx.log('warn', 'image upload input not found; publishing without photos');
    return 0;
  }
  try {
    await sdk.abortable(
      input.setInputFiles(imageFiles, { timeout: Math.min(remainingMs(sdk, deadline), 30000) }),
      signal,
    );
    // 上传是异步的；给站点一点时间生成缩略图/计数（旧脚本等 6s）。
    await sdk.abortable(sdk.sleep(3000), signal);
    let counter = '';
    try {
      counter = await sdk.abortable(page.evaluate(() => (
        (document.body?.innerText || '').match(/\d+\s*\/\s*4/)?.[0] || ''
      )), signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
    }
    ctx.log('info', `attached ${imageFiles.length} image(s)${counter ? ` (site counter ${counter})` : ''}`);
    return imageFiles.length;
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    ctx.log('warn', `image upload failed, continuing without photos: ${error?.message ?? error}`);
    return 0;
  }
}

async function fillForm(page, normalized, imageFiles, { sdk, signal, deadline, ctx }) {
  await clickAdType(page, sdk, signal, ctx);
  const attached = await attachImages(page, imageFiles, { sdk, signal, ctx, deadline });

  await fillPlaceholder(page, 'e.g. 2020 Toyota Camry', normalized.title, {
    sdk, signal, deadline, label: 'title',
  });
  ctx.log('info', `title filled (${normalized.title.length} chars)`);

  const textarea = page.locator('textarea').first();
  if ((await textarea.count()) === 0) {
    throw new sdk.SkillError('selector_timeout', 'description textarea not found');
  }
  await sdk.abortable(
    textarea.fill(normalized.description, { timeout: Math.min(remainingMs(sdk, deadline), 10000) }),
    signal,
  );
  ctx.log('info', `description filled (${normalized.description.length} chars)`);

  // 下拉按站点 DOM 顺序：Devise / État / Marque / Type / Transmission / Carburant / Ville。
  await fillSelect(page, 'currency', normalized.currency, { sdk, signal, ctx, required: true });
  await fillSelect(page, 'condition', normalized.condition, { sdk, signal, ctx, required: true });
  await fillSelect(page, 'make', normalized.make, { sdk, signal, ctx, required: true });
  if (normalized.bodyType) {
    await fillSelect(page, 'bodyType', normalized.bodyType, { sdk, signal, ctx, required: false });
  }
  if (normalized.transmission) {
    await fillSelect(page, 'transmission', normalized.transmission, { sdk, signal, ctx, required: true });
  }
  if (normalized.fuel) {
    await fillSelect(page, 'fuel', normalized.fuel, { sdk, signal, ctx, required: true });
  }
  await fillSelect(page, 'city', normalized.city, { sdk, signal, ctx, required: true });

  // 数字：Réduction(0) 留空；Prix(1) / Année(2) / Kilométrage(3)。
  await fillNumberByIndex(page, 1, normalized.price, {
    sdk, signal, deadline, label: 'price',
  });
  ctx.log('info', `price filled: ${normalized.price} ${normalized.currency}`);
  if (normalized.year !== null) {
    await fillNumberByIndex(page, 2, normalized.year, {
      sdk, signal, deadline, label: 'year',
    });
  }
  if (normalized.mileageKm !== null) {
    await fillNumberByIndex(page, 3, normalized.mileageKm, {
      sdk, signal, deadline, label: 'mileage',
    });
  }

  await fillPlaceholder(page, 'e.g. Camry', normalized.model, {
    sdk, signal, deadline, label: 'model',
  });

  if (normalized.features.length > 0) {
    await fillCheckboxes(page, normalized.features, {
      sdk, signal, ctx, group: 'feature',
    });
  }
  if (normalized.docs.length > 0) {
    await fillCheckboxes(page, normalized.docs, {
      sdk, signal, ctx, group: 'document',
    });
  }

  await fillCountry(page, normalized.country, { sdk, signal, ctx });

  await fillPlaceholder(page, '+243812345678', normalized.phone, {
    sdk, signal, deadline, label: 'phone', index: 0,
  });
  if (normalized.whatsapp) {
    await fillPlaceholder(page, '+243812345678', normalized.whatsapp, {
      sdk, signal, deadline, label: 'whatsapp', index: 1,
    });
  }

  await fillPlaceholder(page, 'e.g. Kinshasa, Gombe', normalized.address ?? DEFAULT_ADDRESS, {
    sdk, signal, deadline, label: 'address',
  });

  await sdk.abortable(sdk.sleep(1000), signal);
  return { attached };
}

/** 点击最终提交按钮。返回 null 表示确定没找到按钮（可安全报 selector_timeout）。 */
async function clickSubmit(page, { sdk, signal }) {
  let result;
  try {
    result = await sdk.abortable(page.evaluate(() => {
      const norm = (value) => String(value ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
      const isVisible = (element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        return rect.width > 0 && rect.height > 0
          && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const textOf = (element) => norm(
        element.innerText || element.textContent || element.value || '',
      );
      const controls = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')]
        .filter((element) => isVisible(element) && !element.disabled);
      const submitRe = /^(publier|publier l'annonce|soumettre|soumettre l'annonce|enregistrer|enregistrer l'annonce|ajouter l'annonce|creer l'annonce|mettre en ligne|submit for approval|publish|publish listing|post ad)$/;
      let target = controls.find((element) => submitRe.test(textOf(element)));
      if (!target) {
        // 旧脚本的宽松匹配：包含 Publier / Soumettre / Enregistrer 的可见按钮。
        target = controls.find((element) => {
          const text = textOf(element);
          return /publier|soumettre|enregistrer|submit for approval|publish/.test(text)
            && !/photo|image|supprimer|retour|annuler|precedent|brouillon/.test(text);
        });
      }
      if (!target) {
        target = controls.find((element) => {
          const type = (element.getAttribute('type') || '').toLowerCase();
          const text = textOf(element);
          return type === 'submit' && !/photo|image|supprimer|retour|annuler|precedent|brouillon/.test(text);
        });
      }
      if (!target) return null;
      target.scrollIntoView({ block: 'center' });
      target.click();
      return textOf(target) || 'submit';
    }), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) {
      throw new sdk.SkillError(
        'post_unknown',
        '点击提交被中断，车源可能已经提交；请人工核对卖家中心，避免重复发布',
      );
    }
    throw new sdk.SkillError(
      'post_unknown',
      `点击提交时页面已跳转或出错，车源可能已经提交：${error?.message ?? error}`,
    );
  }
  return result;
}

/** 监听 Supabase REST（rest/v1/cars）提交响应；只记录状态和路径，不记录 header/body 内容。 */
function attachRestCapture(page, ctx) {
  const calls = [];
  const handler = (response) => {
    try {
      const request = response.request();
      const method = request.method();
      if (!['POST', 'PUT', 'PATCH'].includes(method)) return;
      const url = request.url();
      if (!/\/rest\/v1\/cars\b/i.test(url)) return;
      const entry = { status: response.status(), url, method, body: '' };
      calls.push(entry);
      response.text()
        .then((text) => { entry.body = String(text ?? '').slice(0, 4000); })
        .catch(() => {});
      let pathname = '';
      try { pathname = new URL(url).pathname; } catch { pathname = ''; }
      ctx.log('info', `supabase ${method} ${pathname} -> ${entry.status}`);
    } catch {
      // 网络事件解析失败不影响发布。
    }
  };
  page.on('response', handler);
  return {
    calls,
    detach: () => {
      try { page.off?.('response', handler); } catch { /* ignore */ }
    },
  };
}

async function readListingHrefs(page, sdk, signal) {
  try {
    return await sdk.abortable(page.evaluate(() => (
      [...document.querySelectorAll('a[href]')]
        .map((anchor) => anchor.getAttribute('href'))
        .filter(Boolean)
        .slice(0, 200)
        .join('\n')
    )), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return '';
  }
}

/**
 * 提交后的确认。只有以下情况算成功：
 *   - 卖家中心出现 EN ATTENTE / Soumis pour validation -> pending_review
 *   - 卖家中心出现 STOCK EN LIGNE / Annonce publiée -> published
 *   - 公开详情页可访问 -> published
 *   - Supabase rest/v1/cars 返回 2xx -> pending_review
 * 其余一律 post_unknown。
 */
async function confirmSubmission(page, restCapture, sdk, signal, deadline, ctx) {
  const started = Date.now();
  let lastBody = '';
  let listingId = null;

  // 先看当前页是否已经有结果（提交后可能直接跳转/显示提示）。
  while (Date.now() - started < CONFIRM_WAIT_MS && Date.now() < deadline) {
    lastBody = await readBody(page, sdk, signal);
    const rest = restCapture.calls[restCapture.calls.length - 1];
    const outcome = classifySubmitOutcome({
      bodyText: lastBody,
      dashboardText: /\/dashboard(?:\/|$)/i.test(page.url()) ? lastBody : '',
      restStatus: rest?.status,
      restUrl: rest?.url,
      publicUrl: page.url(),
      publicText: lastBody,
    });
    if (outcome === 'pending_review' || outcome === 'published') {
      // 给 Supabase 响应体的异步解析一点时间，尽量带回 listingId。
      await sdk.abortable(sdk.sleep(500), signal);
      listingId = extractListingId(rest?.body, page.url(), await readListingHrefs(page, sdk, signal));
      return { status: outcome, listingId, body: lastBody };
    }
    await sdk.abortable(sdk.sleep(1000), signal);
  }

  // 回卖家中心复核（EN ATTENTE 是审核前唯一可靠的确认信号）。
  try {
    await gotoPage(page, DASHBOARD_URL, sdk, signal, deadline);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    // 导航失败也继续尝试读当前页；最终仍会落到 post_unknown。
  }

  const dashStarted = Date.now();
  let dashboardBody = '';
  while (Date.now() - dashStarted < DASHBOARD_WAIT_MS && Date.now() < deadline) {
    dashboardBody = await readBody(page, sdk, signal);
    if (isLoginUrl(page.url()) || await hasPasswordInput(page, sdk, signal)) {
      // 已提交后看到登录页，不能断定失败。
      break;
    }
    const state = classifyDashboardState({ url: page.url(), bodyText: dashboardBody });
    if (state === 'dashboard') break;
    await sdk.abortable(sdk.sleep(1000), signal);
  }

  const rest = restCapture.calls[restCapture.calls.length - 1];
  const outcome = classifySubmitOutcome({
    dashboardText: dashboardBody,
    bodyText: lastBody,
    restStatus: rest?.status,
    restUrl: rest?.url,
  });
  listingId = extractListingId(
    dashboardBody,
    rest?.body,
    await readListingHrefs(page, sdk, signal),
    page.url(),
  );

  if (outcome === 'pending_review' || outcome === 'published') {
    return { status: outcome, listingId, body: dashboardBody };
  }

  const notice = matchNotice(dashboardBody) || matchNotice(lastBody);
  throw new sdk.SkillError(
    'post_unknown',
    '已点击提交但无法确认结果（卖家中心未显示 EN ATTENTE，Supabase REST 也没有 2xx）'
      + (notice ? `；页面提示: ${notice}` : '')
      + '；请人工打开卖家中心核对，避免重复发布',
  );
}

async function resolveImageFiles(normalized, artifactDir, sdk, signal, ctx) {
  const files = [];
  let skipped = 0;

  for (const file of normalized.images) {
    let stat;
    try {
      stat = await fs.stat(file);
    } catch {
      throw new ParamError('invalid_params', `images item not found: ${file}`);
    }
    if (!stat.isFile()) {
      throw new ParamError('invalid_params', `images item is not a file: ${file}`);
    }
    if (stat.size > IMAGE_MAX_BYTES) {
      skipped += 1;
      ctx.log('warn', `skip local image (>${IMAGE_MAX_BYTES} bytes, DRCCARS limit): ${file}`);
      continue;
    }
    files.push(file);
  }

  if (normalized.imageUrls.length > 0 && files.length < IMAGE_MAX) {
    const safeUrls = [];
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
    if (safeUrls.length > 0) {
      const hosts = new Set(safeUrls.map((url) => new URL(url).hostname.toLowerCase()));
      let downloaded;
      try {
        downloaded = await sdk.downloadImages({
          urls: safeUrls,
          artifactDir,
          maxTotalBytes: IMAGE_TOTAL_BYTES,
          signal,
          allowedImageHosts: hosts,
          onDownloaded: (entry) => ctx.log('info', `saved ${entry.name} (${entry.bytes} bytes)`),
          onSkipped: (reason, url) => ctx.log('warn', `skip image (${reason}): ${url}`),
        });
      } catch (error) {
        if (isAbortError(sdk, error)) throw error;
        skipped += safeUrls.length;
        ctx.log('warn', `image download failed, continuing without them: ${error?.message ?? error}`);
        downloaded = { images: [], skipped: 0 };
      }
      skipped += downloaded.skipped ?? 0;
      for (const entry of downloaded.images ?? []) {
        if (files.length >= IMAGE_MAX) break;
        if (!entry?.name) continue;
        if (Number(entry.bytes) > IMAGE_MAX_BYTES) {
          skipped += 1;
          ctx.log('warn', `skip image (>${IMAGE_MAX_BYTES} bytes, DRCCARS limit): ${entry.sourceUrl ?? entry.name}`);
          continue;
        }
        files.push(path.join(artifactDir, entry.name));
      }
    }
  }

  const limited = files.slice(0, IMAGE_MAX);
  ctx.log('info', `images ready: ${limited.length}, skipped ${skipped}`);
  return { files: limited, skipped };
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let launcher = null;
  let launchPromise = null;
  let submitted = false;
  let submittedAt = null;
  let restCapture = null;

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
      throw new sdk.SkillError(
        'artifact_write_failed',
        `failed to create ${artifactDir}: ${error?.message ?? error}`,
      );
    }

    const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
      ? Math.min(normalized.timeoutMs, ctx.timeoutMs)
      : normalized.timeoutMs;
    const deadline = Date.now() + budget;

    ctx.log(
      'info',
      `drccars publish start dryRun=${normalized.dryRun} `
        + `vehicle=${normalized.year ?? '-'} ${normalized.make} ${normalized.model} `
        + `price=${normalized.price} ${normalized.currency} city=${normalized.city} `
        + `images=${normalized.images.length + normalized.imageUrls.length} `
        + `vin=${normalized.vin ?? '-'} source=${normalized.sourceUrl ?? '-'}`,
    );
    if (!normalized.descriptionWarnsExw) {
      ctx.log(
        'warn',
        'description does not mention China/EXW; DRCCARS buyers assume the car is in Kinshasa',
      );
    }

    progress(ctx, 5, '准备图片');
    const { files: imageFiles } = await resolveImageFiles(
      normalized,
      artifactDir,
      sdk,
      signal,
      ctx,
    );

    const profileDir = normalized.profileDir ?? sdk.ensureProfileDir(normalized.accountRef);

    progress(ctx, 15, '启动浏览器');
    // 发布复用已登录的 drccars-main profile；有头 Chrome 与旧脚本一致，减少风控差异。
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

    progress(ctx, 25, '验证卖家中心登录态');
    await openDashboard(page, normalized, sdk, signal, deadline, ctx);

    progress(ctx, 35, '打开发布表单');
    await gotoPage(page, NEW_LISTING_URL, sdk, signal, deadline);
    await waitForNewListingForm(page, sdk, signal, deadline);

    progress(ctx, 45, '填写表单');
    const { attached } = await fillForm(page, normalized, imageFiles, {
      sdk, signal, deadline, ctx,
    });

    progress(ctx, 70, '截图预览');
    try {
      await sdk.abortable(
        page.screenshot({ path: path.join(artifactDir, 'filled.png'), fullPage: true }),
        signal,
      );
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      ctx.log('warn', `screenshot failed: ${error?.message ?? error}`);
    }

    if (normalized.dryRun) {
      try {
        await fs.copyFile(
          path.join(artifactDir, 'filled.png'),
          path.join(artifactDir, 'preview.png'),
        );
      } catch {
        // 截图已存在即可；复制失败不影响 dryRun。
      }
      progress(ctx, 100, 'dry run 完成');
      ctx.log('info', `dry run complete, preview at ${path.join(artifactDir, 'preview.png')}`);
      return buildListingResult({
        dryRun: true,
        title: normalized.title,
        price: normalized.price,
        currency: normalized.currency,
        attachments: attached,
      });
    }

    progress(ctx, 80, '提交');
    restCapture = attachRestCapture(page, ctx);
    // 从点击前就视为可能已提交：clickSubmit 只在确定没找到按钮时返回 null。
    const clickedLabel = await clickSubmit(page, { sdk, signal });
    if (!clickedLabel) {
      throw new sdk.SkillError('selector_timeout', 'final submit button not found');
    }
    submitted = true;
    submittedAt = new Date().toISOString();
    ctx.log('info', `submit clicked: "${clickedLabel}"`);

    progress(ctx, 90, '确认提交结果');
    let outcome;
    try {
      outcome = await confirmSubmission(page, restCapture, sdk, signal, deadline, ctx);
    } catch (error) {
      if (isAbortError(sdk, error)) {
        throw new sdk.SkillError(
          'post_unknown',
          '提交确认阶段被取消/超时，车源可能已经提交；请人工核对卖家中心，避免重复发布',
        );
      }
      throw error;
    }

    try {
      await sdk.abortable(
        page.screenshot({ path: path.join(artifactDir, 'after-submit.png'), fullPage: true }),
        signal,
      );
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
    }

    const listingUrl = outcome.status === 'published'
      ? (buildPublicListingUrl(outcome.listingId) ?? page.url())
      : null;

    ctx.log(
      'info',
      `drccars publish ${outcome.status}`
        + `${outcome.listingId ? ` id=${outcome.listingId}` : ''}`
        + `${listingUrl ? ` url=${listingUrl}` : ''}`,
    );
    progress(ctx, 100, outcome.status === 'published' ? '已上线' : '已提交待审核');

    return buildListingResult({
      dryRun: false,
      listingId: outcome.listingId,
      listingUrl,
      status: outcome.status,
      title: normalized.title,
      price: normalized.price,
      currency: normalized.currency,
      attachments: attached,
      submittedAt,
    });
  } catch (error) {
    throw asSkillError(sdk, error, 'publish_failed', submitted);
  } finally {
    if (restCapture) restCapture.detach();
    if (launcher) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果；sidecar 退出时还会兜底清理。
      }
    }
  }
}
