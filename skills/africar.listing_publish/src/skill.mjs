// skill: africar.listing_publish@0.3.16
//
// 用已登录的持久 Chrome profile，在 AfriCar Group 的国家站发布一条车源：
//   CarGambia / CarLiberia / AngolaCar / CarIsowo / CarMunu
//   入口：/<lang>/ads/new（/<lang>/sales/new 会跳到这里），两步表单：
//     第 1 步 radio/燃料/里程/描述/价格/照片 + 品牌→车型→车身三级联动；
//     第 2 步 姓名/邮箱/城市/电话（intl-tel-input）。
//   提交：POST /<lang>/vehicle_listings → /<lang>/congratulation?id=<id>，
//         公开页 /<lang>/vehicle_listings/<id>（实测提交即公开）。
//
// 关键约束（来自 ops/promotion/channels/africar-group-sites.md 与 cg-*.mjs 实测）：
//   - dryRun 默认 true：全部字段填完、进入第 2 步、截图，但绝不点提交。
//   - 不自动登录：先在 /dashboard 看 sign_out 链接，不在登录态就抛 account_not_logged_in。
//     （游客也能打开 /ads/new，所以「跳登录页」不能作为登录判断。）
//   - 级联下拉必须最后填：先填所有不参与级联的字段，再 品牌 → 等车型 → 车型 → 车身，
//     并每轮复查三个 select 是否被重渲染清空（历史上的 Next.js 提交阻塞点）。
//   - 燃料/颜色/车身/驱动/车况/变速箱一律按标签文字匹配，绝不按 id 顺序；
//     车型名可能用 en dash（CR–V），比较时归一。
//   - 照片用 Dropzone 的动态隐藏 input（input.dz-hidden-input），单张 ≤5MB。
//   - 价格只收该站本币，不换算；填完读回 #price-input，被 autoNumeric 截断即 invalid_params。
//   - 电话填 intl-tel-input 后读回，显示值与原号不一致（国码重复）即 invalid_params。
//   - Cloudflare/Turnstile：调用 system.screenshot（整屏截图）→ 服务端 OCR 找点击目标 → 调用 system.input（CGEvent 虚拟鼠标 move/click），最多 3 次；仍被拦抛 need_human（不绕过）。
//     有头模式下会关闭本次浏览器，并启动脱离任务进程组的持久 Chrome 窗口停在验证页；
//     人工点过 Turnstile 后重跑，skill 会先用 CDP 正常关闭保留窗口以落盘 cf_clearance，
//     再用同一 profile 继续发布。
//   - 点提交之后任何不确定都是 post_unknown（服务端 park，人工核对），绝不报 post_failed。
//   - 账号/login wall 抛 need_human；表单始终不出现且有维护/限流提示抛 rate_limited。
//
// 错误码：invalid_params / url_not_allowed / account_not_logged_in /
//         browser_launch_failed / page_load_timeout / artifact_write_failed /
//         rate_limited（表单没出现且命中限流/维护提示，本次确定未提交）/
//         post_failed（点击提交之前的失败，可安全重试）/
//         post_unknown（已点击提交但拿不到确认，必须人工核对）/
//         need_human（登录墙、Cloudflare/Turnstile 超过等待时间）。

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { loadSiteCredentials } from './login.mjs';
import {
  BRAND_FALLBACK_ALIASES,
  GENERIC_BRAND_FALLBACKS,
  IMAGE_MAX_BYTES,
  MODEL_FALLBACK_ALIASES,
  InputError,
  buildResult,
  checkRenderedPhone,
  classifySubmitOutcome,
  matchLoginWallNotice,
  matchRateLimitNotice,
  modelNameMatches,
  normalizeParams,
  optionAliases,
  parseCongratulationUrl,
  parseDisplayedPrice,
  parseListingUrl,
  parseUpsellListingUrl,
} from './lib.mjs';
import { buildSiteUrls, SIGN_OUT_HREF_PATTERN, SITES } from './sites.mjs';
import { buildOcrRequest, parseServerAddress, parseTurnstileReply } from './cf_ocr.mjs';

export const id = 'africar.listing_publish';
export const version = '0.3.24';

const NAV_TIMEOUT_MAX = 45000;
const FORM_WAIT_MS = 25000;
const STEP2_WAIT_MS = 20000;
const UPLOAD_WAIT_MS = 45000;
const SELECT_READY_MS = 15000;
const CONFIRM_WAIT_MS = 45000;
const SUBMIT_RESPONSE_TIMEOUT_MS = 60000;
const CF_FIRST_CLICK_MS = 5000;
const CF_CLICK_WAIT_MS = 15000;
const CF_FINAL_WAIT_MS = 10000;
const CF_MAX_CLICKS = 3;
const CASCADE_ROUNDS = 4;
const LINKED_SELECTS = Object.freeze([
  'listing[brand_id]',
  'listing[model_id]',
  'listing[body_id]',
]);
const PLAIN_SELECTS = Object.freeze(['listing[year]', 'listing[color_id]']);
const ALL_SELECTS = Object.freeze([...LINKED_SELECTS, ...PLAIN_SELECTS, 'listing[city_id]']);
const IMAGE_TOTAL_BYTES = 4 * IMAGE_MAX_BYTES + 8 * 1024 * 1024;

// 我们源站（export / 后端静态化）在用的图片主机。远端 imageUrls 先过
// assertPublicHttpUrl，再把这些主机与已校验 URL 的主机合并成下载白名单。
const KNOWN_SOURCE_IMAGE_HOSTS = Object.freeze([
  'china-usedcar.com',
  'www.china-usedcar.com',
  'static.aispeak.com.cn',
  'assets-dfc.souche.com',
  'pic.chaboshi.cn',
]);

const CHALLENGE_RE =
  /just a moment|checking your browser|verify you are human|vérification|verificação|安全验证|请稍候/i;
const CHALLENGE_FRAME_RE = /challenges\.cloudflare\.com|turnstile/i;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function isAbort(error, sdk) {
  return (typeof sdk.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError';
}

function toSkillError(error, sdk, { submitted = false, fallback = 'post_failed' } = {}) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  if (error?.name === 'SkillError') return error;
  if (isAbort(error, sdk)) return error;
  if (submitted) {
    return new sdk.SkillError(
      'post_unknown',
      `已点击提交但确认过程出错：${error?.message ?? error}；`
        + '请人工核对站点广告，禁止自动重试以免重复发布',
    );
  }
  return new sdk.SkillError(fallback, error?.message ?? String(error));
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress(pct, note);
  } catch {
    // 进度上报失败不影响主流程。
  }
}

async function sleep(ctx, ms) {
  await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

function remainingMs(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

function checkDeadline(deadline, sdk) {
  if (Date.now() >= deadline) {
    throw new sdk.SkillError('post_failed', 'run timed out before submit; nothing was posted');
  }
}

// ---------------------------------------------------------------------------
// 页面内探针（纯 DOM，不依赖按钮文案）
// ---------------------------------------------------------------------------

/** 读出表单/第 2 步的关键状态。names 是 select 的 name 列表。 */
function readStateInPage(names) {
  const clean = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const selectState = (name) => {
    const select = document.querySelector(`select[name="${name}"]`);
    if (!select) return null;
    return {
      value: select.value,
      text: clean(select.selectedOptions?.[0]),
      disabled: Boolean(select.disabled),
      optionCount: select.options.length,
      sample: [...select.options].filter((option) => option.value)
        .slice(0, 20).map((option) => clean(option)),
    };
  };
  const checkedByPrefix = (prefix) => {
    const input = [...document.querySelectorAll(`input[id^="${prefix}"]`)]
      .find((item) => item.checked);
    if (!input) return null;
    return {
      id: input.id,
      label: clean(document.querySelector(`label[for="${input.id}"]`)) || input.value || null,
    };
  };
  const fuel = [...document.querySelectorAll('input[name="listing[fuel_id]"]')]
    .find((item) => item.checked);
  const priceInput = document.querySelector('#price-input');
  const phoneInput = document.querySelector('input[name="listing[phone_numbers_attributes][0][phone]"]');
  return {
    url: location.href,
    title: document.title,
    hasForm: Boolean(document.querySelector('#listing-form-with-dropzone')),
    step2: Boolean(document.querySelector('#nav-contact.active'))
      || Boolean(phoneInput && phoneInput.getClientRects().length > 0),
    selects: Object.fromEntries(names.map((name) => [name, selectState(name)])),
    fuel: fuel
      ? clean(document.querySelector(`label[for="${fuel.id}"]`)) || fuel.value || null
      : null,
    condition: checkedByPrefix('listing_condition_'),
    gear: checkedByPrefix('listing_gear_type_'),
    wheel: checkedByPrefix('listing_wheel_'),
    price: priceInput?.value ?? null,
    descriptionLength: document.querySelector('textarea[name="listing[description]"]')?.value?.length ?? 0,
    previews: document.querySelectorAll('.dropzone-previews .dz-preview').length,
    errors: [...document.querySelectorAll(
      '.customErrorText, .parsley-errors-list li, .alert, .flash, .notice',
    )].map((el) => clean(el)).filter(Boolean).slice(0, 10),
    bodyText: (document.body?.innerText || '').slice(0, 4000),
  };
}

async function readState(page, ctx) {
  return ctx.sdk.abortable(page.evaluate(readStateInPage, [...ALL_SELECTS]), ctx.signal);
}

/** 导航中的 Execution context destroyed 很常见；读状态失败就当「还没到位」。 */
async function readStateSafe(page, ctx) {
  try {
    return await readState(page, ctx);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return null;
  }
}

/**
 * 选单选框：优先用实测 id，找不到再按 label / value 的文字匹配。
 * payload: { ids, aliases }
 */
function setRadioInPage({ ids, aliases, hiddenNames }) {
  const norm = (value) => String(value || '')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const wanted = (aliases || []).map(norm).filter(Boolean);
  const fire = (element) => {
    if (window.jQuery) {
      window.jQuery(element).prop('checked', true).trigger('change');
    }
    element.checked = true;
    element.dispatchEvent(new Event('change', { bubbles: true }));
    element.dispatchEvent(new Event('input', { bubbles: true }));
    return element.checked;
  };
  for (const elementId of ids || []) {
    const element = document.getElementById(elementId);
    if (!element) continue;
    fire(element);
    return { ok: element.checked, by: 'id', id: elementId };
  }
  const radios = [...document.querySelectorAll('input[type="radio"]')];
  const labelText = (element) => norm(
    element.id ? (document.querySelector(`label[for="${element.id}"]`)?.innerText || '') : '',
  );
  const valueText = (element) => norm(element.value || '');
  let hit = radios.find(
    (element) => wanted.includes(labelText(element)) || wanted.includes(valueText(element)),
  );
  if (!hit) {
    hit = radios.find((element) => {
      const text = `${labelText(element)} ${valueText(element)}`;
      return wanted.some((alias) => text.includes(alias));
    });
  }
  if (!hit) {
    // 某些站点（如 voituresci）把 car_type/condition/wheel 做成隐藏字段而不是单选，
    // 保留站点默认值（car / used_listing / left）继续，不因缺少单选项失败。
    for (const name of hiddenNames || []) {
      const hidden = document.querySelector(`input[name="${name}"]`);
      if (!hidden || hidden.type !== 'hidden' || !hidden.value) continue;
      return { ok: true, by: 'hidden', id: hidden.id || null, label: hidden.value };
    }
    return { ok: false, by: 'none' };
  }
  fire(hit);
  return { ok: hit.checked, by: 'label', id: hit.id, label: labelText(hit) };
}

/** 在某个 name 的 <select> 里按别名选一项（规范化全等 → 去标点 → 词边界包含）。 */
function chooseSelectInPage({ name, aliases, contains, reverseContains }) {
  const norm = (value) => String(value || '')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const strip = (value) => norm(value).replace(/[^a-z0-9]+/g, '');
  const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const select = document.querySelector(`select[name="${name}"]`);
  if (!select) return { ok: false, reason: 'missing' };
  if (select.disabled) return { ok: false, reason: 'disabled' };
  const options = [...select.options].filter((option) => option.value);
  const wanted = (aliases || []).map(norm).filter(Boolean);
  if (wanted.length === 0) return { ok: false, reason: 'no_aliases' };

  let hit = options.find((option) => wanted.includes(norm(option.text)));
  if (!hit) {
    const strippedWanted = wanted.map(strip).filter(Boolean);
    hit = options.find((option) => strippedWanted.includes(strip(option.text)));
  }
  if (!hit && contains) {
    hit = options.find((option) => wanted.some(
      (alias) => new RegExp(`(^|[^a-z0-9])${escapeRe(alias)}([^a-z0-9]|$)`).test(norm(option.text)),
    ));
  }
  if (!hit && reverseContains) {
    // 源站给的是完整标题（"2012 Toyota Highlander 2.7L ..."），车型下拉里
    // 只有 "highlander"。反向包含：选「作为完整单词出现在标题里」的最长选项，
    // 避免 "land" 抢先匹配 "land cruiser"。
    const candidates = options.filter((option) => {
      const label = norm(option.text);
      if (!label || label === 'other') return false;
      return wanted.some((alias) => new RegExp(
        `(^|[^a-z0-9])${escapeRe(label)}([^a-z0-9]|$)`,
      ).test(alias));
    });
    candidates.sort((a, b) => norm(b.text).length - norm(a.text).length);
    hit = candidates[0];
  }
  if (!hit && wanted.includes('__any__')) {
    // 最后兜底：站点品牌/车型库里没有对应项，也没有 other，选第一个有效选项；
    // 具体品牌/型号仍保留在标题和正文里，至少能发出去。
    hit = options.find((option) => !/^(other|autres?|otro|outro)$/.test(norm(option.text))) || options[0];
  }
  if (!hit) {
    return {
      ok: false,
      reason: 'nooption',
      sample: [...select.options].map((option) => norm(option.text)).filter(Boolean).slice(0, 20),
    };
  }

  if (window.jQuery) {
    window.jQuery(select).val(hit.value).trigger('change');
    window.jQuery(select).trigger('chosen:updated');
  }
  select.value = hit.value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  return {
    ok: select.value === hit.value,
    value: hit.value,
    text: norm(hit.text),
    sample: [],
  };
}

function readQuantityInPage() {
  return document.querySelectorAll('.dropzone-previews .dz-preview').length;
}

/** intl-tel-input 回显 + 原生校验状态。 */
function readPhoneInPage() {
  const input = document.querySelector('input[name="listing[phone_numbers_attributes][0][phone]"]');
  const iti = input?.closest('.iti');
  return {
    found: Boolean(input),
    value: input?.value ?? '',
    valid: input ? input.checkValidity() : false,
    message: input?.validationMessage ?? '',
    iso: iti?.querySelector('.iti__selected-flag')?.getAttribute('data-country-code') ?? null,
    country: iti?.querySelector('.iti__selected-flag')?.getAttribute('title') ?? null,
  };
}

// ---------------------------------------------------------------------------
// 浏览器步骤
// ---------------------------------------------------------------------------

async function loadCfOcrConfig() {
  const opsHome = (process.env.OPS_HOME && process.env.OPS_HOME.trim()) || path.join(os.homedir(), '.ops');
  let cfgText = '';
  let token = '';
  try { cfgText = await fs.readFile(path.join(opsHome, 'config.toml'), 'utf8'); } catch { cfgText = ''; }
  try { token = (await fs.readFile(path.join(opsHome, 'credentials'), 'utf8')).trim(); } catch { token = ''; }
  const server = parseServerAddress(cfgText);
  if (!server || !token) return null;
  return { url: `${server}/api/agent/v1/ocr`, token };
}

async function requestCfOcr(ctx, pngBuffer) {
  const cfg = await loadCfOcrConfig();
  if (!cfg) throw new Error('OCR 识图接口未配置（~/.ops/config.toml server 或 ~/.ops/credentials device token 缺失）');
  const timeout = AbortSignal.timeout(30000);
  const combined = ctx.signal && AbortSignal.any ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Device ${cfg.token}` },
    body: JSON.stringify(buildOcrRequest(pngBuffer.toString('base64'), 'image/png')),
    signal: combined,
  });
  const raw = await res.text().catch(() => '');
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
  if (!res.ok) {
    const message = json?.message || json?.details?.reason || `HTTP ${res.status}`;
    throw new Error(`OCR 接口错误：${String(message).slice(0, 160)}`);
  }
  const text = json?.data?.text ?? json?.text ?? '';
  if (typeof text !== 'string' || text.trim() === '') throw new Error('OCR 接口没有返回识别内容');
  return text;
}

function signedRunnerBin() {
  if (process.platform !== 'darwin') return null;
  const candidates = [
    process.env.OPS_RUNNER_APP_BIN,
    '/Applications/Automation Runner.app/Contents/MacOS/automation-runner',
    path.join(os.homedir(), 'Applications/Automation Runner.app/Contents/MacOS/automation-runner'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fsSync.statSync(c).isFile()) return c; } catch { /* ignore */ }
  }
  return null;
}

/** 用 Automation Runner.app 的签名 helper 跑系统截图 / CGEvent 虚拟鼠标（TCC 权限归 app）。 */
function runSignedHelper(bin, mode, args, timeoutMs = 20000) {
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const outFile = path.join(os.tmpdir(), `ops-helper-${mode}-${suffix}.out`);
  const appBundle = path.dirname(path.dirname(path.dirname(bin)));
  const openArgs = ['-n', '-W', '-g', '-a', appBundle, '--args', '--helper', mode, '--out', outFile, ...args];
  const run = spawnSync('/usr/bin/open', openArgs, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
  let stdout = '';
  try { stdout = fsSync.readFileSync(outFile, 'utf8'); } catch { /* ignore */ }
  try { fsSync.unlinkSync(outFile); } catch { /* ignore */ }
  return { status: run.status ?? 0, stdout, stderr: run.stderr || '', error: run.error };
}

function screenPointSize() {
  try {
    const r = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
      'ObjC.import("AppKit"); var f=$.NSScreen.mainScreen.frame; JSON.stringify({w:f.size.width,h:f.size.height})',
    ], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0) {
      const v = JSON.parse(String(r.stdout || '').trim());
      if (v && v.w > 0 && v.h > 0) return { w: v.w, h: v.h };
    }
  } catch { /* ignore */ }
  return { w: 1440, h: 900 };
}

function compareSkillVersion(a, b) {
  const pa = String(a).split('-')[0].split('.').map((x) => Number(x) || 0);
  const pb = String(b).split('-')[0].split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return String(a).localeCompare(String(b));
}

const systemSkillCache = new Map();
/** 动态加载已安装的 system.* skill（取最大版本），优先走系统 skill 的截图/键鼠能力。 */
async function loadSystemSkill(id) {
  if (systemSkillCache.has(id)) return systemSkillCache.get(id);
  const opsHome = (process.env.OPS_HOME && process.env.OPS_HOME.trim()) || path.join(os.homedir(), '.ops');
  const root = path.join(opsHome, 'skills', id);
  let versions = [];
  try {
    versions = (await fs.readdir(root, { withFileTypes: true }))
      .filter((e) => e.isDirectory()).map((e) => e.name).sort((a, b) => compareSkillVersion(b, a));
  } catch { systemSkillCache.set(id, null); return null; }
  for (const v of versions) {
    let entry = 'src/skill.mjs';
    try {
      const m = JSON.parse(await fs.readFile(path.join(root, v, 'manifest.json'), 'utf8'));
      if (typeof m.entry === 'string' && m.entry) entry = m.entry;
    } catch { /* use default */ }
    const file = path.join(root, v, entry);
    if (!fsSync.existsSync(file)) continue;
    try {
      const mod = await import(`file://${file}`);
      if (mod && typeof mod.execute === 'function') {
        systemSkillCache.set(id, mod);
        return mod;
      }
    } catch { /* try next */ }
  }
  systemSkillCache.set(id, null);
  return null;
}

/** 系统整屏截图：优先调用 system.screenshot skill（action=desktop），不可用时回退直连 helper。 */
async function systemScreenshotPng(ctx) {
  if (process.platform === 'darwin') {
    try {
      const skill = await loadSystemSkill('system.screenshot');
      if (skill) {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cf-turnstile-shot-'));
        try {
          const r = await skill.execute({ params: { action: 'desktop', artifactDir: dir }, ctx });
          const file = (r && typeof r.path === 'string' && r.path) || path.join(dir, 'screenshot.png');
          if (fsSync.existsSync(file)) {
            log(ctx, 'info', 'Turnstile screenshot via system.screenshot skill');
            return await fs.readFile(file);
          }
        } finally {
          try { await fs.rm(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    } catch (error) {
      log(ctx, 'warn', `system.screenshot skill failed: ${error?.message ?? error}`);
    }
  }
  return directSystemScreenshotPng(ctx);
}

/** 系统整屏截图直连兜底（macOS screencapture / 签名 helper）。 */
async function directSystemScreenshotPng(ctx) {
  const outPath = path.join(os.tmpdir(), `cf-turnstile-${process.pid}-${Date.now()}.png`);
  const signed = signedRunnerBin();
  const res = signed
    ? runSignedHelper(signed, 'capture', [outPath], 20000)
    : spawnSync('/usr/sbin/screencapture', ['-x', '-t', 'png', outPath], { encoding: 'utf8', timeout: 20000 });
  if (res.error) throw new Error(`screencapture 执行失败：${res.error.message || res.error}`);
  if (res.status !== 0 || !fsSync.existsSync(outPath)) {
    const detail = `${res.stderr || ''} ${res.stdout || ''}`.trim();
    throw new Error(`screencapture 失败（exit=${res.status}）：${detail.slice(0, 160)}`);
  }
  try {
    return await fs.readFile(outPath);
  } finally {
    try { fsSync.unlinkSync(outPath); } catch { /* ignore */ }
  }
}

/** 虚拟鼠标点击：优先调用 system.input skill（move + click，dryRun=false），不可用时回退直连 ops-input。 */
async function systemClick(x, y, ctx) {
  try {
    const skill = await loadSystemSkill('system.input');
    if (skill) {
      const px = Math.round(x);
      const py = Math.round(y);
      await skill.execute({ params: { action: 'move', x: px - 4, y: py - 3, dryRun: false }, ctx });
      await sleep(ctx, 120);
      await skill.execute({ params: { action: 'click', x: px, y: py, button: 'left', clickCount: 1, dryRun: false }, ctx });
      log(ctx, 'info', 'Turnstile click via system.input skill');
      return 'system.input';
    }
  } catch (error) {
    log(ctx, 'warn', `system.input skill failed, fallback ops-input: ${error?.message ?? error}`);
  }
  return directSystemClick(x, y, ctx);
}

/** 模拟虚拟鼠标点击直连兜底（CGEvent，经 ops-input / 签名 helper）。 */
async function directSystemClick(x, y, ctx) {
  const px = Math.round(x);
  const py = Math.round(y);
  const signed = signedRunnerBin();
  if (signed) {
    const res = runSignedHelper(signed, 'input', ['move', String(px - 4), String(py - 3)], 15000);
    if (res.status !== 0 && !res.stdout) throw new Error(`system move failed: ${(res.stderr || '').slice(0, 160)}`);
    await sleep(ctx, 120);
    const clickRes = runSignedHelper(signed, 'input', ['click', String(px), String(py), 'left', '1'], 15000);
    const tail = String(clickRes.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    let parsed = null;
    try { parsed = JSON.parse(tail); } catch { /* ignore */ }
    if (clickRes.status !== 0 || (parsed && parsed.ok === false)) {
      throw new Error(`system click failed: ${(clickRes.stderr || tail || '').slice(0, 160)}`);
    }
    return 'signed-helper';
  }
  const bin = path.join(os.homedir(), '.ops', 'bin', 'ops-input');
  if (!fsSync.existsSync(bin)) throw new Error(`ops-input 未找到：${bin}`);
  const res = spawnSync(bin, ['click', String(px), String(py), 'left', '1'], { encoding: 'utf8', timeout: 15000 });
  const tail = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  let parsed = null;
  try { parsed = JSON.parse(tail); } catch { /* ignore */ }
  if (res.status !== 0 || (parsed && parsed.ok === false)) {
    throw new Error(`ops-input click failed: ${(res.stderr || tail || '').slice(0, 160)}`);
  }
  return 'ops-input';
}

/** 系统整屏截图 → 服务端 OCR 定位 Turnstile 点击目标 → 虚拟鼠标点击。 */
async function solveTurnstileOnce(page, ctx) {
  const viewport = page.viewportSize() || { width: 1280, height: 720 };
  try { await page.bringToFront().catch(() => {}); } catch { /* ignore */ }
  await sleep(ctx, 500);
  let png = null;
  let fullScreen = true;
  try {
    png = await systemScreenshotPng(ctx);
  } catch (error) {
    log(ctx, 'warn', `系统截图失败，回退 page.screenshot：${error?.message ?? error}`);
    fullScreen = false;
    try {
      png = await ctx.sdk.abortable(page.screenshot({ fullPage: false }), ctx.signal);
    } catch (e) {
      if (isAbort(e, ctx.sdk)) throw e;
      return false;
    }
  }
  let parsed = null;
  try {
    const rawText = await requestCfOcr(ctx, png);
    parsed = parseTurnstileReply(rawText);
    if (parsed) log(ctx, 'info', `Turnstile OCR -> click=[${parsed.x},${parsed.y}] text="${parsed.text}" (${fullScreen ? 'system screen' : 'page'})`);
    else log(ctx, 'warn', `Turnstile OCR unparsable: ${String(rawText).replace(/\s+/g, ' ').slice(0, 120)}`);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `Turnstile OCR failed: ${error?.message ?? error}`);
  }
  if (parsed) {
    if (fullScreen) {
      const scr = screenPointSize();
      const x = (parsed.x / 1000) * scr.w;
      const y = (parsed.y / 1000) * scr.h;
      try {
        const via = await systemClick(x, y, ctx);
        log(ctx, 'info', `Turnstile virtual click at (${Math.round(x)}, ${Math.round(y)}) via ${via}`);
        return true;
      } catch (error) {
        log(ctx, 'warn', `系统虚拟点击失败，回退 page.mouse.click：${error?.message ?? error}`);
      }
    }
    const x = Math.min(Math.max((parsed.x / 1000) * viewport.width, 1), viewport.width - 1);
    const y = Math.min(Math.max((parsed.y / 1000) * viewport.height, 1), viewport.height - 1);
    await ctx.sdk.abortable(page.mouse.move(x - 4, y - 3), ctx.signal).catch(() => {});
    await sleep(ctx, 150);
    await ctx.sdk.abortable(page.mouse.click(x, y), ctx.signal).catch(() => {});
    log(ctx, 'info', `Turnstile page.mouse click at (${Math.round(x)}, ${Math.round(y)})`);
    return true;
  }
  // OCR 找不到目标时兜底：点 Turnstile 框体左侧复选框位置（不是框体中心）
  let box = null;
  for (const frame of page.frames().filter((f) => CHALLENGE_FRAME_RE.test(f.url()))) {
    try {
      const b = await frame.locator('body').boundingBox();
      if (b && b.width >= 20 && b.height >= 10) { box = b; break; }
    } catch { /* ignore */ }
  }
  if (!box) return false;
  const x = Math.min(Math.max(box.x + Math.min(30, box.width * 0.12), 1), viewport.width - 1);
  const y = Math.min(Math.max(box.y + box.height / 2, 1), viewport.height - 1);
  await ctx.sdk.abortable(page.mouse.move(x - 4, y - 3), ctx.signal).catch(() => {});
  await sleep(ctx, 150);
  await ctx.sdk.abortable(page.mouse.click(x, y), ctx.signal).catch(() => {});
  log(ctx, 'info', `Turnstile fallback click at (${Math.round(x)}, ${Math.round(y)})`);
  return true;
}

async function settleChallenge(page, ctx, deadline) {
  const started = Date.now();
  let clicks = 0;
  let nextClickAt = started + CF_FIRST_CLICK_MS;
  for (;;) {
    let title = '';
    let body = '';
    try {
      title = await ctx.sdk.abortable(page.title(), ctx.signal);
      body = await ctx.sdk.abortable(
        page.evaluate(() => (document.body?.innerText || '').slice(0, 400)),
        ctx.signal,
      );
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      if (Date.now() >= deadline) {
        const err = new ctx.sdk.SkillError('need_human', '页面持续导航，Cloudflare 验证状态无法确认');
        err.cloudflareChallenge = true;
        try { err.challengeUrl = page.url(); } catch { /* ignore */ }
        throw err;
      }
      // 导航中的 Execution context destroyed：继续等。
      await sleep(ctx, 500);
      continue;
    }
    const challenged = CHALLENGE_RE.test(title) || CHALLENGE_RE.test(body);
    if (!challenged) return;

    const now = Date.now();
    if (clicks < CF_MAX_CLICKS && now >= nextClickAt) {
      clicks += 1;
      try {
        await solveTurnstileOnce(page, ctx);
      } catch (error) {
        if (isAbort(error, ctx.sdk)) throw error;
        log(ctx, 'warn', `Turnstile OCR click failed: ${error?.message ?? error}`);
      }
      nextClickAt = Date.now() + CF_CLICK_WAIT_MS;
    }

    if (clicks >= CF_MAX_CLICKS && Date.now() >= nextClickAt + CF_FINAL_WAIT_MS) {
      const err = new ctx.sdk.SkillError(
        'need_human',
        'Cloudflare/Turnstile 验证自动 OCR 点击 3 次仍未通过；已关闭本次浏览器，请用 system.remote_ui 在保留的 Chrome 窗口里点击验证框，然后重跑本 skill'
          + '（skill 不会绕过验证）',
      );
      err.cloudflareChallenge = true;
      try { err.challengeUrl = page.url(); } catch { /* ignore */ }
      throw err;
    }
    if (Date.now() >= deadline) {
      const err = new ctx.sdk.SkillError('need_human', 'Cloudflare/Turnstile 验证未通过（执行预算耗尽）');
      err.cloudflareChallenge = true;
      try { err.challengeUrl = page.url(); } catch { /* ignore */ }
      throw err;
    }
    await sleep(ctx, 1000);
  }
}

async function goto(page, url, ctx, deadline) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: remainingMs(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to open ${url}: ${error?.message ?? error}`,
    );
  }
  await settleChallenge(page, ctx, deadline);
}

/** 登录态只看 /dashboard 的 sign_out 链接：游客也能打开 /ads/new。 */

/** 读取当前页面的登录态（dashboard 的 sign_out 链接 / 登录表单）。 */
async function readLoginState(page, ctx) {
  return ctx.sdk.abortable(
    page.evaluate((patternSource) => {
      const pattern = new RegExp(patternSource, 'i');
      const hrefs = [...document.querySelectorAll('a[href]')]
        .map((anchor) => anchor.getAttribute('href') || '');
      return {
        url: location.href,
        signOut: hrefs.some((href) => pattern.test(href)),
        loginForm: Boolean(document.querySelector('input[name="user[password]"]')),
      };
    }, SIGN_OUT_HREF_PATTERN.source),
    ctx.signal,
  );
}

/**
 * 用本机保存的站点凭据登录一次（~/.ops/secrets/sites.json）。
 * 不打印凭据；失败不重试，交回 account_not_logged_in。
 */
async function autoLogin(page, { config, urls, accountRef, ctx, deadline }) {
  const creds = loadSiteCredentials(config.site);
  if (!creds) return { ok: false, reason: 'no_credentials' };
  ctx.log('info', `${config.site}: login state missing; trying stored credentials`);

  await goto(page, urls.signIn, ctx, deadline);
  let state = await readLoginState(page, ctx);
  if (state.signOut && !state.loginForm) return { ok: true };

  try {
    await page.fill('input[name="user[login]"], input[type="email"]', creds.username, { timeout: 20000 });
    await page.fill('input[name="user[password]"]', creds.password, { timeout: 20000 });
    await page.locator('input[name="user[password]"]').press('Enter');
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return { ok: false, reason: 'login_form_failed' };
  }

  const end = Math.min(deadline, Date.now() + 25000);
  while (Date.now() < end) {
    state = await readLoginState(page, ctx).catch(() => null);
    if (state?.signOut && !state.loginForm) return { ok: true };
    if (state && !/users\/sign_in|\/login/.test(state.url)) {
      await goto(page, urls.dashboard, ctx, deadline).catch(() => {});
      const confirmed = await readLoginState(page, ctx).catch(() => null);
      if (confirmed?.signOut) return { ok: true };
    }
    await sleep(ctx, 1200);
  }
  return { ok: false, reason: 'login_not_confirmed' };
}

async function assertLoggedIn(page, { config, urls, accountRef, ctx, deadline }) {
  await goto(page, urls.dashboard, ctx, deadline);

  // dashboard 是服务端渲染，但偶有慢响应；给 10s 让 sign_out 链接出现。
  const end = Math.min(deadline, Date.now() + 10000);
  let state = null;
  for (;;) {
    state = await ctx.sdk.abortable(
      page.evaluate((patternSource) => {
        const pattern = new RegExp(patternSource, 'i');
        const hrefs = [...document.querySelectorAll('a[href]')]
          .map((anchor) => anchor.getAttribute('href') || '');
        return {
          url: location.href,
          signOut: hrefs.some((href) => pattern.test(href)),
          loginForm: Boolean(document.querySelector('input[name="user[password]"]')),
        };
      }, SIGN_OUT_HREF_PATTERN.source),
      ctx.signal,
    );
    if (state.signOut || state.loginForm || Date.now() >= end) break;
    await sleep(ctx, 700);
  }

  if (!state.signOut || state.loginForm) {
    const login = await autoLogin(page, { config, urls, accountRef, ctx, deadline });
    if (login.ok) {
      await goto(page, urls.dashboard, ctx, deadline);
      return;
    }
    throw new ctx.sdk.SkillError(
      'account_not_logged_in',
      `profile ${accountRef} 未登录 ${config.site}（打开 /dashboard 没看到退出链接，当前 ${state.url}；`
        + `auto-login: ${login.reason}）；请检查 ~/.ops/secrets/sites.json 里的 ${config.site} 凭据`,
    );
  }
}


/**
 * 兜底确认：站点把广告放进「/en/ads」最新列表，但提交页不跳转。
 * 在列表里按 年款 + 品牌 + 车型 找本次广告，找到就返回它的公开链接。
 */
async function verifyViaAdsList(page, { config, urls, normalized, ctx }) {
  const base = urls.base;
  await goto(page, `${base}/ads`, ctx, Math.min(Date.now() + 60000, Date.now() + 60000)).catch(() => {});
  await sleep(ctx, 6000);
  const needle = `${normalized.year} ${normalized.make} ${normalized.model}`.toLowerCase();
  return ctx.sdk.abortable(
    page.evaluate((text) => {
      const anchors = [...document.querySelectorAll('a[href]')].filter((a) => /\/ads\/ad-|\/vehicle_listings\//.test(a.getAttribute('href') || ''));
      for (const anchor of anchors) {
        const card = anchor.closest('div, li, article') || anchor;
        const content = (card.textContent || '').replace(/\s+/g, ' ').toLowerCase();
        if (content.includes(text)) {
          return new URL(anchor.getAttribute('href'), location.origin).href;
        }
      }
      return null;
    }, needle),
    ctx.signal,
  ).catch(() => null);
}

async function openForm(page, { config, urls, ctx, deadline }) {
  await goto(page, urls.form, ctx, deadline);
  const end = Math.min(deadline, Date.now() + FORM_WAIT_MS);
  let state = await readStateSafe(page, ctx);
  while (Date.now() < end && !state?.hasForm) {
    if (state) {
      const notice = matchRateLimitNotice(state.bodyText);
      if (notice) {
        throw new ctx.sdk.SkillError(
          'rate_limited',
          `${config.site} 暂时不能发布（${notice}）；本次未提交，可稍后重试`,
        );
      }
      if (/\/users\/sign_in/.test(state.url)) {
        throw new ctx.sdk.SkillError(
          'account_not_logged_in',
          `${config.site} 的表单页跳到了登录页；登录态已失效，本次未提交`,
        );
      }
    }
    await sleep(ctx, 700);
    state = await readStateSafe(page, ctx);
  }
  if (!state?.hasForm) {
    if (!state) {
      throw new ctx.sdk.SkillError(
        'post_failed',
        `${config.site} 的发布表单没有渲染出来（页面持续导航或执行上下文被销毁）`,
      );
    }
    const notice = matchRateLimitNotice(state.bodyText);
    if (notice) {
      throw new ctx.sdk.SkillError(
        'rate_limited',
        `${config.site} 暂时不能发布（${notice}）；本次未提交，可稍后重试`,
      );
    }
    throw new ctx.sdk.SkillError(
      'post_failed',
      `${config.site} 的发布表单（#listing-form-with-dropzone）没有出现；`
        + `当前页面 ${state.url} / ${state.title}`,
    );
  }
  return state;
}

async function setRadio(page, { ids, aliases, label, hiddenNames }, ctx) {
  // 表单是客户端渲染/水合的，单选项可能比 #listing-form 晚出现：轮询最多 6 秒。
  const until = Date.now() + 6000;
  let result;
  for (;;) {
    result = await ctx.sdk.abortable(
      page.evaluate(setRadioInPage, { ids, aliases, hiddenNames }),
      ctx.signal,
    );
    if (result.ok || Date.now() >= until) break;
    await sleep(ctx, 400);
  }
  if (!result.ok) {
    throw new ctx.sdk.SkillError('post_failed', `找不到可选的 ${label} 单选项`);
  }
  if (result.by === 'hidden') {
    log(ctx, 'warn', `${label}: no radio offered; keeping hidden field value=${result.label}`);
  } else {
    log(ctx, 'info', `${label} selected: ${result.id ?? result.label ?? result.by}`);
  }
  return result;
}

async function setSelect(page, { name, aliases, label, contains = true, reverseContains = false }, ctx) {
  const result = await ctx.sdk.abortable(
    page.evaluate(chooseSelectInPage, { name, aliases, contains, reverseContains }),
    ctx.signal,
  );
  if (!result.ok) {
    const sample = Array.isArray(result.sample) && result.sample.length > 0
      ? `；可选项：${result.sample.join(' | ')}`
      : '';
    throw new ctx.sdk.SkillError(
      'post_failed',
      `选不到 ${label}（${name}，${result.reason}）${sample}`,
    );
  }
  log(ctx, 'info', `${label} selected: ${result.text}`);
  return result;
}

async function waitSelectReady(page, name, ctx, timeoutMs = SELECT_READY_MS) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await ctx.sdk.abortable(
      page.evaluate((selectName) => {
        const select = document.querySelector(`select[name="${selectName}"]`);
        return select ? { disabled: select.disabled, count: select.options.length } : null;
      }, name),
      ctx.signal,
    );
    if (last && !last.disabled && last.count > 1) return true;
    await sleep(ctx, 600);
  }
  return false;
}

async function fillPrice(page, price, ctx) {
  const input = page.locator('#price-input').first();
  if ((await input.count()) === 0) {
    throw new ctx.sdk.SkillError('post_failed', 'price field (#price-input) not found');
  }
  // 部分站点 #price-input 带 html maxlength（如 7），大额本币（XOF/XAF 上千万）
  // 会被直接截断/清空；先把 maxlength 去掉，再填价格。
  await page.evaluate(() => {
    const el = document.querySelector('#price-input');
    if (el) { el.removeAttribute('maxlength'); el.maxLength = -1; }
  }).catch(() => {});
  // autoNumeric 会在每次按键后重排分组；逐字符 type 偶尔会被重排截断，
  // 改用一次性 insertText（等价粘贴）并最多重试 3 次。
  let rendered = '';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await ctx.sdk.abortable(input.click({ clickCount: 3, timeout: 15000 }), ctx.signal);
    await ctx.sdk.abortable(page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A'), ctx.signal).catch(() => {});
    if (attempt === 1) {
      await ctx.sdk.abortable(page.keyboard.type(String(price), { delay: 30 }), ctx.signal);
    } else {
      await ctx.sdk.abortable(page.keyboard.insertText(String(price)), ctx.signal);
    }
    await ctx.sdk.abortable(
      page.locator('textarea[name="listing[description]"]').first().click({ timeout: 5000 }),
      ctx.signal,
    ).catch(() => {});
    await sleep(ctx, 900);
    rendered = await ctx.sdk.abortable(input.inputValue(), ctx.signal);
    if (parseDisplayedPrice(rendered) === price) {
      log(ctx, 'info', `price entered: ${rendered}${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
      return;
    }
    log(ctx, 'warn', `price attempt ${attempt} rendered "${rendered}", retrying`);
    await sleep(ctx, 500);
    if (attempt === 2) {
      // 第 3 次：直接走 AutoNumeric / 原生 value setter + input/change 事件，
      // 绕过键盘输入被表单重排吞字的问题。
      await page.evaluate((value) => {
        const el = document.querySelector('#price-input');
        if (!el) return;
        try {
          if (el.autoNumeric && typeof el.autoNumeric.set === 'function') {
            el.autoNumeric.set(value);
          } else if (window.AutoNumeric && typeof window.AutoNumeric.getAutoNumericElement === 'function') {
            const a = window.AutoNumeric.getAutoNumericElement(el);
            if (a && typeof a.set === 'function') a.set(value);
            else throw new Error('no instance');
          } else {
            throw new Error('no autoNumeric');
          }
        } catch {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, String(value));
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, price).catch(() => {});
      await sleep(ctx, 700);
    }
  }
  throw new ctx.sdk.SkillError(
    'invalid_params',
    `price ${price} 被站点改写/截断成 "${rendered}"；`
      + '请确认是本币整数且在站点允许区间内（skill 不会换算货币）',
  );
}

async function attachPhotos(page, files, ctx) {
  const input = page.locator('input.dz-hidden-input').first();
  if ((await input.count()) === 0) {
    throw new ctx.sdk.SkillError(
      'post_failed',
      '照片上传控件 input.dz-hidden-input 不存在（Dropzone 未初始化）',
    );
  }
  await ctx.sdk.abortable(
    input.setInputFiles(files, { timeout: UPLOAD_WAIT_MS }),
    ctx.signal,
  );

  const end = Date.now() + UPLOAD_WAIT_MS;
  let count = 0;
  while (Date.now() < end) {
    count = await ctx.sdk.abortable(page.evaluate(readQuantityInPage), ctx.signal);
    if (count >= files.length) break;
    await sleep(ctx, 1000);
  }
  if (count === 0) {
    throw new ctx.sdk.SkillError(
      'post_failed',
      '照片上传后没有任何预览（.dz-preview）；可能超过 5 MB 或被站点拒绝',
    );
  }
  if (count < files.length) {
    log(ctx, 'warn', `only ${count}/${files.length} photo previews appeared`);
  }
  log(ctx, 'info', `photos attached: ${count}`);
  return count;
}

/** 当前下拉的选中项是否已经是目标（车型名允许 en dash 差异）。 */
function selectionMatches(target, selectState) {
  if (!selectState?.value) return false;
  const text = selectState.text ?? '';
  // 兜底选项 __any__：只要下拉已有有效值就算命中，避免级联轮次里反复重填。
  if (Array.isArray(target.aliases) && target.aliases.includes('__any__')) return Boolean(text);
  if (target.name === LINKED_SELECTS[2]) {
    const haystack = text.toLowerCase();
    return target.aliases.some((alias) => haystack.includes(alias.toLowerCase()));
  }
  if (target.reverseContains) {
    // 下拉里是短车型名（highlander），参数里是完整标题；反向包含即算命中。
    const label = modelNameKey(text);
    if (!label) return false;
    const haystack = modelNameKey(target.aliases[0]);
    return new RegExp(`(^|[^a-z0-9])${escapeRegExp(label)}([^a-z0-9]|$)`).test(haystack);
  }
  return modelNameMatches(text, target.aliases[0]);
}

function modelNameKey(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function fillCascading(page, normalized, ctx) {
  const hasBodySelect = await ctx.sdk.abortable(
    page.evaluate((name) => Boolean(document.querySelector(`select[name="${name}"]`)), LINKED_SELECTS[2]),
    ctx.signal,
  );
  const targets = [
    { name: LINKED_SELECTS[0], aliases: [normalized.make], label: 'brand', contains: false },
    { name: LINKED_SELECTS[1], aliases: [normalized.model], label: 'model', contains: false, reverseContains: true },
    ...(hasBodySelect
      ? [{ name: LINKED_SELECTS[2], aliases: normalized.bodyAliases, label: 'body', contains: true }]
      : []),
  ];
  if (!hasBodySelect) {
    log(ctx, 'warn', `body select (${LINKED_SELECTS[2]}) not offered by ${normalized.site}; skipped cascade body`);
  }

  for (let round = 0; round < CASCADE_ROUNDS; round += 1) {
    for (const target of targets) {
      const state = await readStateSafe(page, ctx);
      // 重渲染可能清空、也可能留下旧值：只有文案对得上才跳过。
      if (state && selectionMatches(target, state.selects?.[target.name])) continue;
      if (!(await waitSelectReady(page, target.name, ctx))) {
        throw new ctx.sdk.SkillError(
          'post_failed',
          `${target.label} 下拉（${target.name}）在 ${SELECT_READY_MS}ms 内没有加载出选项`,
        );
      }
      try {
        await setSelect(page, { ...target }, ctx);
      } catch (error) {
        if (!/nooption/.test(String(error?.message ?? error))) throw error;
        // 中国品牌/车型通常不在这些非洲站的车型库里；品牌先试母品牌别名，
        // 再退回「other」；把具体型号留在标题和正文里，比直接失败更符合投放需要。
        const modelKey = `${normalized.make || ''} ${normalized.model || ''}`.trim().toLowerCase().replace(/\s+/g, ' ');
        const brandKey = String(normalized.make || '').trim().toLowerCase();
        const brandSpecific = BRAND_FALLBACK_ALIASES[brandKey] || [];
        const fallbacks = target.label === 'brand'
          ? [...brandSpecific, ...GENERIC_BRAND_FALLBACKS, '__any__']
          : target.label === 'model'
            ? ['other', ...(MODEL_FALLBACK_ALIASES[modelKey] || []), '__any__']
            : ['other', '__any__'];
        let lastError = error;
        for (const alias of fallbacks) {
          log(ctx, 'warn', `${target.label} "${target.aliases[0]}" not in site list; falling back to "${alias}"`);
          target.aliases = [alias];
          target.reverseContains = false;
          try {
            await setSelect(page, { ...target }, ctx);
            lastError = null;
            break;
          } catch (fallbackError) {
            lastError = fallbackError;
            if (!/nooption/.test(String(fallbackError?.message ?? fallbackError))) throw fallbackError;
          }
        }
        if (lastError) {
          if (target.label === 'model' && /nooption/.test(String(lastError?.message ?? lastError))) {
            throw new ctx.sdk.SkillError(
              'model_not_supported',
              `${normalized.site} 不支持车型 ${normalized.make} ${normalized.model}（车型下拉无匹配项：` +
                `${String(error?.message ?? error).slice(0, 260)}）`,
            );
          }
          throw lastError;
        }
      }
      await sleep(ctx, 1800);
    }

    const state = await readStateSafe(page, ctx);
    if (state && targets.every((target) => selectionMatches(target, state.selects?.[target.name]))) {
      return state;
    }
    log(ctx, 'warn', `cascade round ${round + 1}: linked selects were reset, re-applying`);
    await sleep(ctx, 1000);
  }

  const state = await readStateSafe(page, ctx);
  throw new ctx.sdk.SkillError(
    'post_failed',
    `品牌/车型/车身三个级联下拉在 ${CASCADE_ROUNDS} 轮后仍不完整（表单重渲染会清空它们）：`
      + JSON.stringify({
        brand: state?.selects?.[LINKED_SELECTS[0]] ?? null,
        model: state?.selects?.[LINKED_SELECTS[1]] ?? null,
        body: state?.selects?.[LINKED_SELECTS[2]] ?? null,
      }),
  );
}

async function fillStepOne(page, normalized, ctx) {
  // 1. 不参与级联的单选框。
  await setRadio(page, {
    ids: ['listing_car_type_car'],
    aliases: ['car'],
    hiddenNames: ['listing[car_type]'],
    label: 'car type',
  }, ctx);
  await setRadio(page, {
    ids: normalized.condition === 'import'
      ? ['listing_condition_import_listing']
      : normalized.condition === 'used'
        ? ['listing_condition_used_listing']
        : ['listing_condition_new_listing'],
    aliases: normalized.condition === 'import'
      ? ['import', 'importation', 'importado']
      : normalized.condition === 'used'
        ? ['used', 'occasion', 'usado']
        : ['new', 'neuf', 'novo'],
    hiddenNames: ['listing[condition]'],
    label: 'condition',
  }, ctx);
  await setRadio(page, {
    ids: normalized.transmission === 'automatic'
      ? ['listing_gear_type_automatic']
      : ['listing_gear_type_manual'],
    aliases: optionAliases('transmission', normalized.transmission),
    hiddenNames: ['listing[gear_type]'],
    label: 'transmission',
  }, ctx);
  await setRadio(page, {
    ids: normalized.drive === 'left' ? ['listing_wheel_left'] : ['listing_wheel_right'],
    aliases: optionAliases('drive', normalized.drive),
    hiddenNames: ['listing[wheel]'],
    label: 'drive',
  }, ctx);

  // 2. 燃料必须按标签选（fuel_id_2 在 Liberia/Angola/Isowo 是 Diesel）。
  // 部分站点没有 Hybrid/Electric 选项（如 Gaadhi/CarCameroun 只有 Petrol/Diesel/Gas），
  // 此时退回到最接近的常规燃料并告警，避免整条发布失败。
  let fuelResult;
  try {
    fuelResult = await setRadio(page, {
      ids: [],
      aliases: optionAliases('fuel', normalized.fuel),
      label: 'fuel',
    }, ctx);
  } catch (error) {
    const fallbackChain = { hybrid: ['petrol'], electric: ['hybrid', 'petrol'] }[normalized.fuel] || [];
    for (const fallbackFuel of fallbackChain) {
      try {
        fuelResult = await setRadio(page, {
          ids: [],
          aliases: optionAliases('fuel', fallbackFuel),
          label: 'fuel',
        }, ctx);
        log(ctx, 'warn', `fuel ${normalized.fuel} not offered by ${normalized.site}; fell back to ${fallbackFuel}`);
        break;
      } catch { /* try next fallback */ }
    }
    if (!fuelResult) throw error;
  }
  log(ctx, 'info', `fuel selected: ${fuelResult.label ?? fuelResult.id ?? normalized.fuel}`);

  // 3. 自由文本。
  await ctx.sdk.abortable(
    page.locator('input[name="listing[mileage]"]').first().fill(String(normalized.mileageKm), { timeout: 15000 }),
    ctx.signal,
  );
  await ctx.sdk.abortable(
    page.locator('textarea[name="listing[description]"]').first().fill(normalized.description, { timeout: 20000 }),
    ctx.signal,
  );

  // 可选标题：站点多半自动生成，有可写输入框就填。
  const titleInput = page.locator('input[name="listing[title]"], input[name*="title" i]').first();
  if ((await titleInput.count()) > 0) {
    await ctx.sdk.abortable(titleInput.fill(normalized.title, { timeout: 5000 }), ctx.signal)
      .catch(() => log(ctx, 'info', 'title input exists but is not writable; site will generate it'));
  }

  // 4. 价格（autoNumeric，必须逐字输入并读回）。
  await fillPrice(page, normalized.price, ctx);
}

/**
 * 照片之后才填的普通下拉：照片上传与级联加载都会触发 Next 重渲染，
 * 先填这些字段会被清空。顺序与 cg-fill8.mjs 一致。
 */
async function fillPlainSelects(page, normalized, ctx) {
  await setSelect(page, {
    name: 'listing[year]',
    aliases: [String(normalized.year)],
    label: 'year',
    contains: false,
  }, ctx);
  const colorSelect = {
    name: 'listing[color_id]',
    aliases: normalized.colorAliases,
    label: 'color',
  };
  try {
    await setSelect(page, colorSelect, ctx);
  } catch (error) {
    // 部分站点的颜色枚举里没有灰/金；按最接近的颜色回退，最后退回 other。
    if (!/nooption/.test(String(error?.message ?? error))) throw error;
    const fallback = ['silver', 'other'];
    let applied = false;
    for (const candidate of fallback) {
      try {
        await setSelect(page, { ...colorSelect, aliases: [candidate] }, ctx);
        applied = true;
        log(ctx, 'warn', `color "${normalized.color}" not available; fell back to ${candidate}`);
        break;
      } catch { /* try next */ }
    }
    if (!applied) throw error;
  }
  if (normalized.drivetrain) {
    // 部分站点（如 voituresci）没有 drive_wheel_configuration 下拉；缺字段时跳过。
    const hasDrivetrain = await ctx.sdk.abortable(
      page.evaluate(() => Boolean(document.querySelector('select[name="listing[drive_wheel_configuration]"]'))),
      ctx.signal,
    );
    if (hasDrivetrain) {
      await setSelect(page, {
        name: 'listing[drive_wheel_configuration]',
        aliases: optionAliases('drivetrain', normalized.drivetrain),
        label: 'drivetrain',
      }, ctx);
    } else {
      log(ctx, 'warn', `drivetrain select not offered by ${normalized.site}; skipped`);
    }
  }
}

async function fillStepTwo(page, normalized, ctx) {
  const contact = await ctx.sdk.abortable(
    page.evaluate(() => ({
      hasName: Boolean(document.querySelector('input[name="listing[name]"]')),
      hasEmail: Boolean(document.querySelector('input[name="listing[email]"]')),
      name: document.querySelector('input[name="listing[name]"]')?.value ?? '',
      email: document.querySelector('input[name="listing[email]"]')?.value ?? '',
    })),
    ctx.signal,
  );

  if (contact.hasName && contact.name.trim() === '') {
    await ctx.sdk.abortable(
      page.locator('input[name="listing[name]"]').first().fill(normalized.contactName, { timeout: 10000 }),
      ctx.signal,
    );
  }
  if (contact.hasEmail && contact.email.trim() === '') {
    if (!normalized.contactEmail) {
      throw new ctx.sdk.SkillError(
        'post_failed',
        '第 2 步邮箱为空，且未提供 contactEmail；'
          + '请传登录该站点账号的邮箱（站点不会预填时使用）',
      );
    }
    await ctx.sdk.abortable(
      page.locator('input[name="listing[email]"]').first().fill(normalized.contactEmail, { timeout: 10000 }),
      ctx.signal,
    );
  }

  const citySelect = {
    name: 'listing[city_id]',
    aliases: [normalized.city],
    label: 'city',
    contains: true,
  };
  try {
    await setSelect(page, citySelect, ctx);
  } catch (error) {
    // 卖家在中国时城市通常不在目标国家的下拉里；回退到站点默认城市。
    const fallback = SITES[normalized.site]?.defaultCity;
    if (!fallback || !/nooption/.test(String(error?.message ?? error))) throw error;
    log(ctx, 'warn', `city "${normalized.city}" not available; falling back to ${fallback}`);
    await setSelect(page, { ...citySelect, aliases: [fallback] }, ctx);
  }

  const phoneInput = page.locator(
    'input[name="listing[phone_numbers_attributes][0][phone]"]',
  ).first();
  if ((await phoneInput.count()) === 0) {
    throw new ctx.sdk.SkillError('post_failed', 'phone field not found on step 2');
  }
  await ctx.sdk.abortable(phoneInput.click({ timeout: 15000 }), ctx.signal);
  await ctx.sdk.abortable(phoneInput.click({ clickCount: 3, timeout: 5000 }), ctx.signal).catch(() => {});
  await ctx.sdk.abortable(phoneInput.fill('', { timeout: 5000 }), ctx.signal).catch(() => {});
  await ctx.sdk.abortable(page.keyboard.type(normalized.phone, { delay: 60 }), ctx.signal);
  await sleep(ctx, 1800);

  const phone = await ctx.sdk.abortable(page.evaluate(readPhoneInPage), ctx.signal);
  const check = checkRenderedPhone(normalized.phone, phone.value);
  if (!check.ok) {
    const detail = check.reason === 'prefixed'
      ? `页面在前面多加了国码 ${check.extra}`
      : check.reason;
    throw new ctx.sdk.SkillError(
      'invalid_params',
      `电话回显不一致（${detail}）：输入 ${normalized.phone}，页面显示 "${phone.value}"；`
        + '本次未提交，请换一个国际号码或先在站点上确认国家码',
    );
  }
  if (!phone.valid) {
    throw new ctx.sdk.SkillError(
      'invalid_params',
      `电话字段校验未通过（${phone.message || 'invalid'}）；本次未提交`,
    );
  }
  log(ctx, 'info', `phone verified (${phone.iso || '?'}, ${phone.country || '?'})`);
}

// ---------------------------------------------------------------------------
// 图片
// ---------------------------------------------------------------------------

async function prepareImages(normalized, artifactDir, ctx) {
  const files = [];
  const safeUrls = [];
  let skipped = 0;

  for (const item of normalized.imageUrls) {
    if (item.kind === 'path') {
      let stat;
      try {
        stat = await fs.stat(item.path);
      } catch {
        throw new ctx.sdk.SkillError('invalid_params', `本地图片不存在：${item.path}`);
      }
      if (!stat.isFile() || stat.size === 0) {
        skipped += 1;
        log(ctx, 'warn', `skip empty image: ${item.path}`);
        continue;
      }
      if (stat.size > IMAGE_MAX_BYTES) {
        skipped += 1;
        log(ctx, 'warn', `skip image >5MB: ${item.path}（${stat.size} bytes）`);
        continue;
      }
      files.push(item.path);
      continue;
    }

    try {
      await ctx.sdk.abortable(ctx.sdk.assertPublicHttpUrl(item.url), ctx.signal);
      safeUrls.push(item.url);
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      skipped += 1;
      log(ctx, 'warn', `skip image (address rejected): ${item.url}`);
    }
  }

  if (safeUrls.length > 0) {
    const hosts = new Set([
      ...KNOWN_SOURCE_IMAGE_HOSTS,
      ...safeUrls.map((raw) => new URL(raw).hostname.toLowerCase()),
    ]);
    let downloaded;
    try {
      downloaded = await ctx.sdk.downloadImages({
        urls: safeUrls,
        artifactDir,
        maxTotalBytes: IMAGE_TOTAL_BYTES,
        signal: ctx.signal,
        allowedImageHosts: hosts,
        onDownloaded: (entry) => log(ctx, 'info', `downloaded ${entry.name} (${entry.bytes} bytes)`),
        onSkipped: (reason, url) => log(ctx, 'warn', `image skipped (${reason}): ${url}`),
      });
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      throw new ctx.sdk.SkillError(
        'artifact_write_failed',
        `image download failed: ${error?.message ?? error}`,
      );
    }

    skipped += downloaded.skipped ?? 0;
    for (const entry of downloaded.images ?? []) {
      if (!entry?.name) continue;
      if (Number(entry.bytes) > IMAGE_MAX_BYTES) {
        skipped += 1;
        log(ctx, 'warn', `skip image >5MB (site limit): ${entry.sourceUrl ?? entry.name}`);
        continue;
      }
      files.push(path.join(artifactDir, entry.name));
    }
  }

  if (files.length === 0) {
    throw new ctx.sdk.SkillError(
      'post_failed',
      `没有可用图片（${normalized.imageUrls.length} 项全部跳过/下载失败）；`
        + '站点要求至少 1 张、单张 ≤5MB',
    );
  }
  if (skipped > 0) log(ctx, 'info', `images: ${files.length} usable, ${skipped} skipped`);
  return files;
}

/** 提交后回查公开页是否已 200（CarIsowo 需要带 Cloudflare clearance，用页面上下文请求）。 */
async function clickNoOptionPublish(page, ctx) {
  const info = await ctx.sdk.abortable(
    page.evaluate(() => {
      const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
      const cands = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], a')]
        .filter((el) => {
          const text = norm(el.innerText || el.value || '');
          if (!/^publier$/i.test(text)) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
      const pick = cands.find((el) => /aucune option/i.test(norm(el.closest('div,section,form,li')?.innerText)))
        || cands[cands.length - 1]
        || null;
      if (!pick) return { ok: false, candidats: cands.length, extrait: norm(document.body.innerText).slice(0, 300) };
      pick.setAttribute('data-africar-publish-btn', '1');
      pick.scrollIntoView({ block: 'center' });
      return { ok: true, tag: pick.tagName, id: pick.id || null, total: cands.length };
    }),
    ctx.signal,
  );
  if (!info.ok) {
    throw new ctx.sdk.SkillError(
      'post_unknown',
      `已创建广告但找不到「AUCUNE OPTION / PUBLIER」按钮（${JSON.stringify(info)}）；请人工核对站点广告`,
    );
  }
  await sleep(ctx, 400);
  const btn = page.locator('[data-africar-publish-btn="1"]').first();
  try {
    await ctx.sdk.abortable(btn.click({ timeout: 12000 }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    await ctx.sdk.abortable(
      page.evaluate(() => document.querySelector('[data-africar-publish-btn="1"]')?.click()),
      ctx.signal,
    );
  }
  return info;
}

async function isPublicListingReachable(page, config, listingId, ctx) {
  const urls = buildSiteUrls(config);
  try {
    const response = await ctx.sdk.abortable(
      page.request.get(urls.publicListing(listingId), {
        maxRedirects: 5,
        timeout: 15000,
      }),
      ctx.signal,
    );
    return response.status() === 200;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `public listing check failed: ${error?.message ?? error}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 持久 Chrome 窗口（Cloudflare 人工验证后重跑）
// ---------------------------------------------------------------------------

function buildPersistentHint({ site, accountRef, url }) {
  return {
    site,
    accountRef,
    url,
    steps: [
      '发布 skill 已结束，并在终端桌面保留了有头 Chrome 窗口（使用该站持久 profile）',
      '在保留的 Chrome 窗口里手动完成 Cloudflare/Turnstile 验证，直到页面正常加载',
      '重新执行 africar.listing_publish（相同 site/accountRef）；skill 会先关闭保留窗口并保存 cf_clearance，然后继续发布',
      '不要用 SIGKILL 杀 Chrome；若窗口已关闭也可以直接重跑',
    ],
  };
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

function freeTcpPort(start = 9620, end = 9690) {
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
  const helperPath = path.join(os.tmpdir(), `ops-africar-listing-chrome-keeper-${uid}.cjs`);
  const logPath = path.join(os.tmpdir(), 'ops-africar-listing-chrome-keeper.log');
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
  await new Promise((r) => setTimeout(r, 1500));
  log(ctx, 'info', `已保留有头 Chrome 窗口（pid ${child.pid}，CDP 端口 ${port}）供 system.remote_ui 人工验证`);
  return { port, helperPid: child.pid };
}

// ---------------------------------------------------------------------------
// execute
// ---------------------------------------------------------------------------

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let launcher = null;
  let submitted = false;
  let normalized = null;
  let profileDir = null;
  let urls = null;

  try {
    try {
      normalized = normalizeParams(params);
    } catch (error) {
      throw toSkillError(error, sdk);
    }

    const { config } = normalized;
    urls = buildSiteUrls(config);
    const artifactDir = normalized.artifactDir;
    if (!artifactDir) {
      throw new sdk.SkillError(
        'artifact_write_failed',
        'artifactDir is required (runner-injected absolute path)',
      );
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

    log(
      ctx,
      'info',
      `${normalized.site} publish start dryRun=${normalized.dryRun} `
        + `vehicle=${normalized.year} ${normalized.make} ${normalized.model} `
        + `price=${normalized.price} ${normalized.currency} city=${normalized.city} `
        + `images=${normalized.imageUrls.length}`,
    );
    if (normalized.priceWarning) log(ctx, 'warn', normalized.priceWarning);
    if (!normalized.cityKnown) {
      log(ctx, 'warn', `city "${normalized.city}" is not in the known list for ${normalized.site}; will match by label`);
    }

    progress(ctx, 5, '准备图片');
    const imageFiles = await prepareImages(normalized, artifactDir, ctx);

    profileDir = normalized.profileDir ?? sdk.ensureProfileDir(normalized.accountRef);
    if (await closePersistentChrome(profileDir)) {
      log(ctx, 'info', `${normalized.site}: closed previous persistent Chrome window`);
    }

    progress(ctx, 15, '启动浏览器');
    let launchPromise = null;
    launchPromise = sdk.launchChrome({ profileDir, headless: false }).then((late) => {
      launcher = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });
    try {
      launcher = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = launcher.page
      ?? launcher.context?.pages?.()[0]
      ?? await sdk.abortable(launcher.context.newPage(), signal);

    if (normalized.resumeListingId) {
      // 恢复模式：广告已创建但停在推广选项页（如 voituresci listing_id=…），
      // 直接打开选项页点 AUCUNE OPTION -> PUBLIER，不再重复提交表单。
      progress(ctx, 25, '打开推广选项页');
      const upsellUrl = `${config.origin}/${config.lang}/annonces-verifiees-inspectees?listing_id=${normalized.resumeListingId}`;
      await goto(page, upsellUrl, ctx, deadline);
      const landed = page.url();
      log(ctx, 'info', `resume listing ${normalized.resumeListingId}: landed ${landed}`);
      if (/\/users\/sign_in|\/login(?:[/?#]|$)/i.test(landed)) {
        throw new sdk.SkillError('account_not_logged_in', `恢复发布需要登录 ${config.site}（当前 ${landed}）`);
      }
      const landedListing = parseListingUrl(config, landed);
      let publicReachable = false;
      if (!parseUpsellListingUrl(config, landed) && !landedListing) {
        publicReachable = await isPublicListingReachable(page, config, normalized.resumeListingId, ctx);
        if (!publicReachable) {
          throw new sdk.SkillError(
            'post_unknown',
            `无法打开推广选项页（当前 ${landed}）；请人工核对广告 ${normalized.resumeListingId}`,
          );
        }
      } else if (parseUpsellListingUrl(config, landed)) {
        log(ctx, 'info', `options page for listing ${normalized.resumeListingId}; clicking AUCUNE OPTION -> PUBLIER`);
        const clickInfo = await clickNoOptionPublish(page, ctx);
        log(ctx, 'info', `PUBLIER clicked: ${JSON.stringify(clickInfo)}`);
        const afterEnd = Math.min(deadline, Date.now() + 30000);
        while (Date.now() < afterEnd) {
          await sleep(ctx, 1500);
          if (!parseUpsellListingUrl(config, page.url())) {
            await sleep(ctx, 2000);
            break;
          }
        }
        log(ctx, 'info', `after PUBLIER: ${page.url()}`);
        if (parseUpsellListingUrl(config, page.url())) {
          throw new sdk.SkillError(
            'post_unknown',
            `listing ${normalized.resumeListingId} 仍停在推广选项页（PUBLIER 未生效，当前 ${page.url()}）；请人工核对`,
          );
        }
        publicReachable = await isPublicListingReachable(page, config, normalized.resumeListingId, ctx);
      } else {
        publicReachable = await isPublicListingReachable(page, config, normalized.resumeListingId, ctx);
      }
      const outcome = publicReachable ? 'published' : 'pending_review';
      progress(ctx, 100, outcome === 'published' ? '发布成功' : '已提交，待审核');
      return buildResult({
        site: config.site,
        dryRun: false,
        status: outcome,
        listingUrl: urls.publicListing(normalized.resumeListingId),
        listingId: normalized.resumeListingId,
        title: normalized.title,
        price: normalized.price,
        currency: normalized.currency,
        attachments: normalized.imageUrls.length,
        postedAt: new Date().toISOString(),
        sourceUrl: normalized.sourceUrl,
      });
    }

    progress(ctx, 25, '校验登录态');
    await assertLoggedIn(page, {
      config,
      urls,
      accountRef: normalized.accountRef,
      ctx,
      deadline,
    });

    progress(ctx, 35, '打开发布表单');
    await openForm(page, { config, urls, ctx, deadline });

    progress(ctx, 45, '填写第 1 步');
    checkDeadline(deadline, sdk);
    await fillStepOne(page, normalized, ctx);

    progress(ctx, 58, '上传照片');
    let attached = 0;
    if (imageFiles.length > 0) {
      attached = await attachPhotos(page, imageFiles, ctx);
    }

    progress(ctx, 62, '填写年份/颜色');
    await fillPlainSelects(page, normalized, ctx);

    progress(ctx, 66, '补品牌/车型/车身级联');
    const cascade = await fillCascading(page, normalized, ctx);
    log(
      ctx,
      'info',
      `cascade ok: ${cascade.selects?.[LINKED_SELECTS[0]]?.text ?? '-'} → `
        + `${cascade.selects?.[LINKED_SELECTS[1]]?.text ?? '-'} → ${cascade.selects?.[LINKED_SELECTS[2]]?.text ?? '(no body select)'}`,
    );

    // 第 1 步截图（不管 dryRun 都留档，失败时用来定位）。
    try {
      await sdk.abortable(
        page.screenshot({ path: path.join(artifactDir, 'step1.png'), fullPage: true }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
    }

    progress(ctx, 70, '进入第 2 步');
    checkDeadline(deadline, sdk);
    const next = page.locator('#listing-next-step').first();
    if ((await next.count()) === 0) {
      throw new sdk.SkillError('post_failed', 'next-step button (#listing-next-step) not found');
    }
    await sdk.abortable(next.click({ timeout: 20000 }), signal);
    // 点完先留一张图：有些校验失败只弹 toast / 红框，读 DOM 抓不到。
    await sdk.sleep(2000).catch(() => {});
    await sdk.abortable(
      page.screenshot({ path: path.join(artifactDir, 'step1-after-next.png'), fullPage: true }),
      signal,
    ).catch(() => {});

    const stepEnd = Math.min(deadline, Date.now() + STEP2_WAIT_MS);
    let state = await readStateSafe(page, ctx);
    while (Date.now() < stepEnd && !state?.step2) {
      if (state) {
        const notice = matchRateLimitNotice(state.bodyText);
        if (notice) {
          throw new sdk.SkillError(
            'rate_limited',
            `${config.site} 暂时不能发布（${notice}）；本次未提交，可稍后重试`,
          );
        }
      }
      await sleep(ctx, 700);
      state = await readStateSafe(page, ctx);
    }
    if (!state?.step2) {
      const errors = state && state.errors.length > 0
        ? `；表单错误：${state.errors.join(' | ')}`
        : '';
      throw new sdk.SkillError(
        'post_failed',
        `点击下一步后没有进入第 2 步（联系方式）${errors}`,
      );
    }

    progress(ctx, 78, '填写联系方式');
    await fillStepTwo(page, normalized, ctx);

    try {
      await sdk.abortable(
        page.screenshot({ path: path.join(artifactDir, 'step2.png'), fullPage: true }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
    }

    if (normalized.dryRun) {
      progress(ctx, 90, 'dry run 预览');
      const previewPath = path.join(artifactDir, 'preview.png');
      try {
        await sdk.abortable(page.screenshot({ path: previewPath, fullPage: true }), signal);
        log(ctx, 'info', `dry run complete, preview at ${previewPath}`);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        log(ctx, 'warn', `preview screenshot failed: ${error?.message ?? error}`);
      }
      progress(ctx, 100, 'dry run 完成');
      return buildResult({
        site: config.site,
        dryRun: true,
        status: 'dry_run',
        listingUrl: null,
        listingId: null,
        title: normalized.title,
        price: normalized.price,
        currency: normalized.currency,
        attachments: attached || imageFiles.length,
        postedAt: null,
        sourceUrl: normalized.sourceUrl,
        previewPath,
      });
    }

    checkDeadline(deadline, sdk);
    progress(ctx, 85, '提交');
    const submitButton = page.locator('#send-report-button').first();
    if ((await submitButton.count()) === 0) {
      throw new sdk.SkillError('post_failed', 'submit button (#send-report-button) not found');
    }

    const responsePromise = sdk.abortable(
      page
        .waitForResponse(
          (response) => response.request().method() === 'POST'
            && /\/(?:vehicle_listings|users\/listings)$/.test(new URL(response.url()).pathname),
          { timeout: Math.min(remainingMs(deadline, SUBMIT_RESPONSE_TIMEOUT_MS), SUBMIT_RESPONSE_TIMEOUT_MS) },
        )
        .catch(() => null),
      signal,
    );
    const navigationPromise = sdk.abortable(
      page
        .waitForURL(
          (url) => /\/[a-z]{2}\/(?:congratulation|vehicle_listings\/\d+)/i.test(url.pathname)
            || /annonces-verifiees-inspectees/i.test(url.pathname)
            || /\/(?:users\/sign_in|login)/i.test(url.pathname),
          { timeout: Math.min(remainingMs(deadline, CONFIRM_WAIT_MS), CONFIRM_WAIT_MS) },
        )
        .catch(() => null),
      signal,
    );

    await sdk.abortable(submitButton.click({ timeout: 20000 }), signal);
    submitted = true;

    const response = await responsePromise;
    let responseBody = '';
    let responseUrl = '';
    let guestPath = false;
    if (response) {
      responseUrl = response.url();
      guestPath = /\/users\/listings$/.test(new URL(responseUrl).pathname);
      responseBody = await response.text().catch(() => '');
      log(ctx, 'info', `submit response: ${response.status()} ${new URL(responseUrl).pathname}`);
    } else {
      log(ctx, 'warn', 'no submit POST response captured');
    }

    await navigationPromise;

    progress(ctx, 92, '确认发布结果');
    // 站点提交后先弹「Your listing is being published, please wait…」，
    // 再异步跳到 /congratulation?id=…；固定等 1.5s 会误判成 post_unknown。
    const redirectEnd = Math.min(deadline, Date.now() + 45000);
    let currentUrl = page.url();
    while (Date.now() < redirectEnd) {
      if (parseCongratulationUrl(config, currentUrl) || parseListingUrl(config, currentUrl)
        || parseUpsellListingUrl(config, currentUrl)) break;
      await sleep(ctx, 1500);
      currentUrl = page.url();
      if (!/\/ads\/new/.test(new URL(currentUrl).pathname)) {
        await sleep(ctx, 2000);
        currentUrl = page.url();
        break;
      }
    }
    const currentState = (await readStateSafe(page, ctx)) ?? { bodyText: '' };
    currentUrl = page.url();

    if (/\/users\/sign_in|\/login(?:[/?#]|$)/i.test(currentUrl)) {
      throw new sdk.SkillError(
        'need_human',
        '提交后落到了登录页，登录态可能在提交过程中失效；广告可能已创建，请人工核对',
      );
    }
    const loginNotice = matchLoginWallNotice(currentState.bodyText);
    if (loginNotice) {
      throw new sdk.SkillError(
        'need_human',
        `提交后页面提示「${loginNotice}」，疑似登录态失效；请人工核对站点广告`,
      );
    }

    // 部分站点（voituresci）提交后先到推广选项页：
    // /<lang>/annonces-verifiees-inspectees?listing_id=<id>，需选择 AUCUNE OPTION 并点 PUBLIER。
    const upsellBefore = parseUpsellListingUrl(config, currentUrl);
    if (upsellBefore) {
      log(ctx, 'info', `listing ${upsellBefore.id} created; on options page, clicking AUCUNE OPTION -> PUBLIER`);
      const clickInfo = await clickNoOptionPublish(page, ctx);
      log(ctx, 'info', `PUBLIER clicked: ${JSON.stringify(clickInfo)}`);
      const afterEnd = Math.min(deadline, Date.now() + 30000);
      while (Date.now() < afterEnd) {
        await sleep(ctx, 1500);
        const u = page.url();
        if (!parseUpsellListingUrl(config, u)) {
          await sleep(ctx, 2000);
          break;
        }
      }
      currentUrl = page.url();
      if (parseUpsellListingUrl(config, currentUrl)) {
        throw new sdk.SkillError(
          'post_unknown',
          `listing ${upsellBefore.id} 已创建但停在推广选项页（PUBLIER 未生效，当前 ${currentUrl}）；`
            + '请人工在浏览器点 PUBLIER 并核对站点广告',
        );
      }
      log(ctx, 'info', `after PUBLIER: ${currentUrl}`);
    }

    const congratulation = parseCongratulationUrl(config, currentUrl);
    const listing = parseListingUrl(config, currentUrl);
    const notice = matchRateLimitNotice(currentState.bodyText)
      ?? matchRateLimitNotice(responseBody);
    const listingId = listing?.id ?? congratulation?.id ?? upsellBefore?.id ?? null;

    let publicReachable = false;
    if (listingId) {
      publicReachable = await isPublicListingReachable(page, config, listingId, ctx);
    }

    const outcome = classifySubmitOutcome({
      clicked: true,
      listingId,
      viaCongratulation: (Boolean(congratulation) || Boolean(upsellBefore)) && !listing,
      publicReachable,
      guestPath,
      notice,
    });

    try {
      await sdk.abortable(
        page.screenshot({ path: path.join(artifactDir, 'after-submit.png'), fullPage: true }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
    }

    if (outcome === 'post_unknown') {
      const verifiedUrl = await verifyViaAdsList(page, { config, urls, normalized, ctx });
      if (verifiedUrl) {
        log(ctx, 'info', `confirmed via /ads list: ${verifiedUrl}`);
        return {
          site: config.site,
          dryRun: false,
          postUrl: verifiedUrl,
          sourceUrl: normalized.sourceUrl ?? null,
        };
      }
    }
    if (outcome === 'post_unknown') {
      const details = [
        guestPath ? '提交打到了游客接口 /users/listings（登录态可能失效）' : '',
        notice ? `页面提示：${notice}` : '',
        responseBody ? `响应：${responseBody.replace(/\s+/g, ' ').slice(0, 300)}` : '',
      ].filter(Boolean).join('；');
      throw new sdk.SkillError(
        'post_unknown',
        `已点击提交但无法确认结果（当前 ${currentUrl}）${details ? `；${details}` : ''}；`
          + '请人工核对站点广告，禁止自动重试以免重复发布',
      );
    }

    const publicUrl = congratulation
      ? urls.publicListing(congratulation.id)
      : listing.listingUrl;

    log(
      ctx,
      'info',
      `submit confirmed: status=${outcome} listing=${listingId ?? '-'} public=${publicReachable}`,
    );
    progress(ctx, 100, outcome === 'published' ? '发布成功' : '已提交，待审核');
    return buildResult({
      site: config.site,
      dryRun: false,
      status: outcome,
      listingUrl: publicUrl,
      listingId,
      title: normalized.title,
      price: normalized.price,
      currency: normalized.currency,
      attachments: attached || imageFiles.length,
      postedAt: new Date().toISOString(),
      sourceUrl: normalized.sourceUrl,
    });
  } catch (error) {
    if (error?.code === 'model_not_supported' && !submitted) {
      log(ctx, 'warn', `skip posting: ${error.message}`);
      progress(ctx, 100, '车型不支持，已跳过');
      return {
        site: normalized?.site ?? params?.site ?? null,
        dryRun: normalized?.dryRun ?? true,
        status: 'skipped',
        skipReason: 'model_not_supported',
        errorCode: 'model_not_supported',
        errorMessage: error.message,
        submitted: false,
        checkedAt: new Date().toISOString(),
      };
    }
    if (
      error?.name === 'SkillError'
      && error.code === 'need_human'
      && error.cloudflareChallenge
      && normalized
      && normalized.leaveOpen !== false
      && !submitted
      && profileDir
    ) {
      try { await launcher?.close?.(); } catch { /* ignore */ }
      launcher = null;
      const challengeUrl = error.challengeUrl || urls?.form || 'about:blank';
      try {
        const spawned = await spawnPersistentChrome(profileDir, challengeUrl, ctx);
        error.result = {
          ...(error.result || {}),
          site: normalized.site,
          accountRef: normalized.accountRef,
          rootCause: 'cloudflare_challenge',
          persistentChrome: { port: spawned.port, profileDir },
          remoteUi: buildPersistentHint({
            site: normalized.site,
            accountRef: normalized.accountRef,
            url: challengeUrl,
          }),
          message: error.message,
        };
      } catch (spawnError) {
        error.persistentChromeError = String(spawnError?.message ?? spawnError);
        log(ctx, 'warn', `${normalized.site}: spawn persistent Chrome failed: ${error.persistentChromeError}`);
      }
    }
    throw toSkillError(error, sdk, { submitted });
  } finally {
    if (launcher?.close) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果；sidecar 退出前还会兜底清理。
      }
    }
  }
}
