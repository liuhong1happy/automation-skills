// core.cloudflare：Cloudflare / Turnstile 验证自动处理（依赖 core.ocr）。
// 逻辑抽取自 africar.listing_publish 的原 cf_ocr + solveTurnstileOnce。
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { extractJsonObject, requestOcr } from '../deps/core.ocr/src/ocr.mjs';

export const TURNSTILE_PROMPT = `这是一张 Cloudflare / Turnstile 安全验证的截图。
请找出需要点击的复选框、按钮或图形目标（例如 “Verify you are human / 请验证您是真人 / 确认您是真人” 前面的复选框，或图片验证里要求点击的对象）。
只返回严格 JSON，不要 markdown 代码块，不要解释：
{"click":[x,y],"text":"目标文字或描述"}
其中 x、y 是目标中心相对整张截图的千分比坐标：左上角为 0,0，右下角为 1000,1000。只点一个最明显的目标；找不到时 click 返回 []。`;

export const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|v[ée]rification|verifica[cç][aã]o|安全验证|请稍候|正在进行安全验证|attention required|ddos-guard/i;
const CHALLENGE_FRAME_RE = /challenges\.cloudflare\.com|turnstile/i;
const CHALLENGE_MARKER_SELECTOR = '#challenge-form, #challenge-running, #challenge-stage, .cf-browser-verification, #cf-please-wait, #cf-challenge-running';

function log(ctx, level, message) { try { ctx.log?.(level, message); } catch { /* ignore */ } }
function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError) || error?.name === 'AbortError' || error?.code === 'aborted';
}
function sleep(ctx, ms) {
  const wait = new Promise((resolve) => setTimeout(resolve, ms));
  return ctx.sdk?.abortable ? ctx.sdk.abortable(wait, ctx.signal).catch(() => {}) : wait;
}

function normalizeCoordinate(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n <= 1) return Math.round(n * 1000);
  if (n <= 1000) return Math.round(n);
  return null;
}

/** 解析 OCR 回复：{ x, y, text }，x/y 为 0..1000 千分比；无法解析返回 null。 */
export function parseTurnstileReply(text) {
  const obj = extractJsonObject(text);
  if (!obj) return null;
  let pair = null;
  if (Array.isArray(obj.click) && obj.click.length >= 2) pair = obj.click;
  else if (Array.isArray(obj.clicks) && Array.isArray(obj.clicks[0])) pair = obj.clicks[0];
  else if (obj.x !== undefined && obj.y !== undefined) pair = [obj.x, obj.y];
  else if (Array.isArray(obj.point) && obj.point.length >= 2) pair = obj.point;
  if (!pair) return null;
  const x = normalizeCoordinate(pair[0]);
  const y = normalizeCoordinate(pair[1]);
  if (x === null || y === null) return null;
  return { x, y, text: typeof obj.text === 'string' ? obj.text.trim() : '' };
}

/** 页面当前是否是 Cloudflare 挑战页（标题或正文命中挑战文案）。 */
export async function challengePresent(ctx, page) {
  try {
    const title = await page.title();
    if (CHALLENGE_RE.test(title)) return true;
    const state = await page.evaluate((sel) => ({ body: (document.body?.innerText || '').slice(0, 600), marker: Boolean(document.querySelector(sel)) }), CHALLENGE_MARKER_SELECTOR);
    if (state.marker || CHALLENGE_RE.test(state.body)) return true;
    for (const frame of page.frames()) {
      if (!CHALLENGE_FRAME_RE.test(frame.url())) continue;
      const text = await frame.locator('body').innerText().catch(() => '');
      if (/verify you are human|确认您是真人|请验证您是真人|进行人机身份验证/i.test(text)) return true;
    }
  } catch { /* navigation race */ }
  return false;
}

const systemSkillCache = new Map();
function compareSkillVersion(a, b) {
  const pa = String(a).split('-')[0].split('.').map((x) => Number(x) || 0);
  const pb = String(b).split('-')[0].split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return String(a).localeCompare(String(b));
}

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
    } catch { /* default */ }
    const file = path.join(root, v, entry);
    if (!fsSync.existsSync(file)) continue;
    try {
      const mod = await import(`file://${file}`);
      if (mod && typeof mod.execute === 'function') { systemSkillCache.set(id, mod); return mod; }
    } catch { /* next */ }
  }
  systemSkillCache.set(id, null);
  return null;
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

async function directSystemScreenshotPng() {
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
  try { return await fs.readFile(outPath); } finally { try { fsSync.unlinkSync(outPath); } catch { /* ignore */ } }
}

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
        } finally { try { await fs.rm(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
      }
    } catch (error) { log(ctx, 'warn', `system.screenshot skill failed: ${error?.message ?? error}`); }
  }
  return directSystemScreenshotPng();
}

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
  } catch (error) { log(ctx, 'warn', `system.input skill failed, fallback ops-input: ${error?.message ?? error}`); }
  return directSystemClick(x, y, ctx);
}

/** 系统整屏截图 → 服务端 OCR 定位 Turnstile 点击目标 → 虚拟鼠标点击。 */
export async function solveTurnstile(ctx, page, options = {}) {
  const viewport = page.viewportSize?.() || { width: 1280, height: 720 };
  try { await page.bringToFront().catch(() => {}); } catch { /* ignore */ }
  await sleep(ctx, options.preClickDelayMs ?? 500);
  let png = null;
  let fullScreen = true;
  try {
    png = await systemScreenshotPng(ctx);
  } catch (error) {
    log(ctx, 'warn', `系统截图失败，回退 page.screenshot：${error?.message ?? error}`);
    fullScreen = false;
    try { png = await ctx.sdk.abortable(page.screenshot({ fullPage: false }), ctx.signal); } catch (e) {
      if (isAbort(ctx.sdk, e)) throw e;
      return false;
    }
  }
  try { fsSync.writeFileSync(path.join(os.tmpdir(), 'cf-turnstile-debug.png'), png); } catch { /* debug only */ }
  let parsed = null;
  try {
    const rawText = await requestOcr(ctx, png, { prompt: TURNSTILE_PROMPT, mime: 'image/png' });
    parsed = parseTurnstileReply(rawText);
    if (parsed) log(ctx, 'info', `Turnstile OCR -> click=[${parsed.x},${parsed.y}] text="${parsed.text}" (${fullScreen ? 'system screen' : 'page'})`);
    else log(ctx, 'warn', `Turnstile OCR unparsable: ${String(rawText).replace(/\s+/g, ' ').slice(0, 120)}`);
  } catch (error) {
    if (isAbort(ctx.sdk, error)) throw error;
    log(ctx, 'warn', `Turnstile OCR failed: ${error?.message ?? error}`);
  }
  // Turnstile 复选框在验证 iframe 内固定位于左侧约 12%（或 30px）、垂直居中。
  // 系统整屏截图的坐标是屏幕坐标，需要叠加浏览器窗口位置与工具栏高度，再用虚拟鼠标点击。
  let frameBox = null;
  let frameWin = null;
  for (const frame of page.frames().filter((f) => CHALLENGE_FRAME_RE.test(f.url()))) {
    try {
      const el = await frame.frameElement();
      const b = await el.boundingBox();
      if (b && b.width >= 20 && b.height >= 10) {
        frameBox = b;
        frameWin = await page.evaluate(() => ({
          sx: window.screenX,
          sy: window.screenY,
          dx: window.outerWidth - window.innerWidth,
          dy: window.outerHeight - window.innerHeight,
        })).catch(() => null);
        break;
      }
    } catch { /* ignore */ }
  }
  const ocrText = parsed?.text || '';
  let frameText = '';
  for (const frame of page.frames().filter((f) => CHALLENGE_FRAME_RE.test(f.url()))) {
    try {
      const text = await ctx.sdk.abortable(frame.evaluate(() => (document.body?.innerText || '').slice(0, 300)), ctx.signal);
      if (text && text.trim()) { frameText += `${text.trim()} `; }
    } catch { /* ignore */ }
  }
  const verifying = /正在验证|验证您是否是真人|verifying you are human|加载中|loading/i.test(frameText)
    && !/请验证您是真人|verify you are human|复选框|checkbox/i.test(frameText);
  const verifyingOcr = /正在验证|验证中|加载中|正在加载|旋转|loading|verifying|spinner|陷入循环|troubleshoot|验证框\)/i.test(ocrText);
  if (verifying || verifyingOcr) {
    log(ctx, 'info', `Turnstile verifying in progress, skip click (ocr="${ocrText.slice(0, 80)}" frame="${frameText.trim().slice(0, 60)}")`);
    return false;
  }
  const wantsCheckbox = (Boolean(parsed) && /复选框|checkbox|verify you are human|请验证您是真人|安全验证/i.test(ocrText))
    || /请验证您是真人|verify you are human/i.test(frameText);
  const isCheckboxWidget = frameBox && frameBox.height <= 120 && frameBox.width >= frameBox.height * 1.5;
  if (isCheckboxWidget && wantsCheckbox) {
    const pageX = Math.min(Math.max(frameBox.x + Math.min(30, frameBox.width * 0.12), 1), viewport.width - 1);
    const pageY = Math.min(Math.max(frameBox.y + frameBox.height / 2, 1), viewport.height - 1);
    if (fullScreen && frameWin) {
      const x = frameWin.sx + frameWin.dx + pageX;
      const y = frameWin.sy + frameWin.dy + pageY;
      try {
        // 确保 Chrome 窗口在前台，否则虚拟鼠标点击可能落在其他窗口上
        try { spawnSync('/usr/bin/osascript', ['-e', 'tell application "Google Chrome" to activate'], { timeout: 5000 }); } catch { /* ignore */ }
        await sleep(ctx, 300);
        const via = await systemClick(x, y, ctx);
        log(ctx, 'info', `Turnstile checkbox click at (${Math.round(x)}, ${Math.round(y)}) via ${via} (frame box=${Math.round(frameBox.x)},${Math.round(frameBox.y)} win=${JSON.stringify(frameWin)})`);
        return true;
      } catch (error) { log(ctx, 'warn', `Turnstile checkbox 虚拟点击失败，回退 page.mouse.click：${error?.message ?? error}`); }
    }
    await ctx.sdk.abortable(page.mouse.move(pageX - 4, pageY - 3), ctx.signal).catch(() => {});
    await sleep(ctx, 150);
    await ctx.sdk.abortable(page.mouse.click(pageX, pageY), ctx.signal).catch(() => {});
    log(ctx, 'info', `Turnstile checkbox click at page (${Math.round(pageX)}, ${Math.round(pageY)})`);
    return true;
  }
  if (parsed && (parsed.x || parsed.y)) {
    if (fullScreen) {
      const scr = screenPointSize();
      let x = (parsed.x / 1000) * scr.w;
      let y = (parsed.y / 1000) * scr.h;
      if (options.clampScreen) { x = Math.min(Math.max(x, 1), scr.w - 1); y = Math.min(Math.max(y, 1), scr.h - 1); }
      try {
        const via = await systemClick(x, y, ctx);
        log(ctx, 'info', `Turnstile virtual click at (${Math.round(x)}, ${Math.round(y)}) via ${via} (OCR)`);
        return true;
      } catch (error) { log(ctx, 'warn', `系统虚拟点击失败，回退 page.mouse.click：${error?.message ?? error}`); }
    }
    const x = Math.min(Math.max((parsed.x / 1000) * viewport.width, 1), viewport.width - 1);
    const y = Math.min(Math.max((parsed.y / 1000) * viewport.height, 1), viewport.height - 1);
    await ctx.sdk.abortable(page.mouse.move(x - 4, y - 3), ctx.signal).catch(() => {});
    await sleep(ctx, 150);
    await ctx.sdk.abortable(page.mouse.click(x, y), ctx.signal).catch(() => {});
    log(ctx, 'info', `Turnstile page.mouse click at (${Math.round(x)}, ${Math.round(y)})`);
    return true;
  }
  return false;
}

/**
 * 等待 Cloudflare/Turnstile 挑战清除；期间定时 OCR 定位并点击（默认最多 3 次）。
 * options: { deadline, firstClickMs=5000, clickWaitMs=15000, finalWaitMs=10000, maxClicks=3 }
 * 超时抛 SkillError('need_human')，错误对象上带 cloudflareChallenge=true。
 */

/**
 * 纯 HTTP 抓取 skill 的浏览器回退：打开持久 Chrome 页面，自动处理 Cloudflare/Turnstile，
 * 返回渲染后的 HTML。调用方在 HTTP 403/挑战页时使用。
 */
export async function fetchWithBrowserFallback(ctx, url, options = {}) {
  const { sdk, signal } = ctx;
  if (typeof sdk?.launchChrome !== 'function') {
    throw new sdk.SkillError('need_human', `browser fallback unavailable for blocked page: ${url}`);
  }
  const profile = options.profile || 'cloudflare-collect';
  const profileDir = typeof sdk.ensureProfileDir === 'function'
    ? sdk.ensureProfileDir(profile)
    : options.profileDir;
  const deadline = options.deadline ?? (Date.now() + (options.timeoutMs ?? 120000));
  let handle = null;
  try {
    handle = await sdk.abortable(
      sdk.launchChrome({ profileDir, headless: options.headless === true }),
      signal,
    );
    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);
    const navTimeout = Math.max(5000, Math.min(45000, deadline - Date.now()));
    await sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: navTimeout }),
      signal,
    );
    await settleChallenge(ctx, page, {
      deadline: Math.min(deadline, Date.now() + 90000),
      firstClickMs: 5000,
      clickWaitMs: 12000,
      finalWaitMs: 8000,
      maxClicks: 3,
    });
    await sleep(ctx, options.settleWaitMs ?? 1500);
    let html = '';
    try {
      html = await sdk.abortable(page.content(), signal);
    } catch { html = ''; }
    if (typeof html !== 'string' || html.length === 0) {
      throw new sdk.SkillError('page_load_timeout', `browser fallback returned empty HTML: ${url}`);
    }
    if (options.blockedRe && options.blockedRe.test(html.slice(0, 4000))) {
      const err = new sdk.SkillError('need_human', `browser fallback still blocked: ${url}`);
      err.cloudflareChallenge = true;
      throw err;
    }
    let finalUrl = url;
    try { finalUrl = page.url(); } catch { /* ignore */ }
    return { html, finalUrl, status: options.status ?? 200, via: 'browser' };
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    if (error?.name === 'SkillError') throw error;
    if (error?.code === 'need_human') throw error;
    throw new sdk.SkillError('page_load_timeout', `browser fallback failed (${url}): ${error?.message ?? error}`);
  } finally {
    try { await handle?.close?.(); } catch { /* ignore */ }
  }
}

export async function settleChallenge(ctx, page, options = {}) {
  const { sdk } = ctx;
  const deadline = options.deadline ?? (Date.now() + (options.timeoutMs ?? 120000));
  const firstClickMs = options.firstClickMs ?? 5000;
  const clickWaitMs = options.clickWaitMs ?? 30000;
  const finalWaitMs = options.finalWaitMs ?? 15000;
  const maxClicks = options.maxClicks ?? 3;
  const started = Date.now();
  let clicks = 0;
  let nextClickAt = started + firstClickMs;
  for (;;) {
    let title = '';
    let body = '';
    try {
      title = await sdk.abortable(page.title(), ctx.signal);
      const snap = await sdk.abortable(page.evaluate((sel) => ({ body: (document.body?.innerText || '').slice(0, 400), marker: Boolean(document.querySelector(sel)) }), CHALLENGE_MARKER_SELECTOR), ctx.signal);
      body = snap.body;
      if (snap.marker) body = `${body}\n__cf_marker__`;
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      if (Date.now() >= deadline) {
        const err = new sdk.SkillError('need_human', '页面持续导航，Cloudflare 验证状态无法确认');
        err.cloudflareChallenge = true;
        try { err.challengeUrl = page.url(); } catch { /* ignore */ }
        throw err;
      }
      await sleep(ctx, 500);
      continue;
    }
    const challenged = CHALLENGE_RE.test(title) || body.includes('__cf_marker__') || CHALLENGE_RE.test(body);
    if (!challenged) return { cleared: true, clicks };
    const now = Date.now();
    if (clicks < maxClicks && now >= nextClickAt) {
      let clicked = false;
      try { clicked = await solveTurnstile(ctx, page, options); } catch (error) {
        if (isAbort(sdk, error)) throw error;
        log(ctx, 'warn', `Turnstile OCR click failed: ${error?.message ?? error}`);
      }
      if (clicked) clicks += 1;
      nextClickAt = Date.now() + clickWaitMs;
    }
    if (clicks >= maxClicks && Date.now() >= nextClickAt + finalWaitMs) {
      const err = new sdk.SkillError('need_human',
        `Cloudflare/Turnstile 验证自动 OCR 点击 ${maxClicks} 次仍未通过；请人工在保留的 Chrome 窗口里点击验证框，然后重跑本 skill（skill 不会绕过验证）`);
      err.cloudflareChallenge = true;
      try { err.challengeUrl = page.url(); } catch { /* ignore */ }
      throw err;
    }
    if (Date.now() >= deadline) {
      const err = new sdk.SkillError('need_human', 'Cloudflare/Turnstile 验证未通过（执行预算耗尽）');
      err.cloudflareChallenge = true;
      try { err.challengeUrl = page.url(); } catch { /* ignore */ }
      throw err;
    }
    await sleep(ctx, 1000);
  }
}
