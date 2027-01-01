// 复用 autosandcartalk.account_register 的服务端 OCR reCAPTCHA 方案：
// 截取挑战 iframe → POST {server}/api/agent/v1/ocr（vision provider）→ 按 cells 点选 → 提交。
// 只处理 Google reCAPTCHA；OCR 未配置/失败时抛 need_human，由调用方回退人工等待。
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildOcrRequest, parseCaptchaReply, parseServerAddress } from './captcha.mjs';

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError) || error?.name === 'AbortError' || error?.code === 'aborted';
}
function sleepAbort(ctx, ms) {
  const { sdk, signal } = ctx;
  const wait = new Promise((resolve) => setTimeout(resolve, ms));
  return sdk.abortable ? sdk.abortable(wait, signal) : wait;
}
function log(ctx, level, message) { try { ctx.log?.(level, message); } catch { /* ignore */ } }

export async function captchaVisible(page) {
  try {
    if (await page.locator('iframe[src*="recaptcha"], iframe[src*="fbsbx.com/captcha"], iframe[src*="challenges.cloudflare.com"]').count() > 0) return true;
  } catch { /* ignore */ }
  for (const frame of page.frames()) {
    if (!/recaptcha|fbsbx\.com\/captcha/i.test(frame.url())) continue;
    const text = await frame.locator('body').innerText().catch(() => '');
    if (/Verify you are human|进行人机身份验证|I'm not a robot|reCAPTCHA/i.test(text)) return true;
    try { if ((await frame.locator('#recaptcha-anchor').count()) > 0) return true; } catch { /* ignore */ }
    try { if ((await frame.locator('[role="checkbox"], .recaptcha-checkbox').count()) > 0) return true; } catch { /* ignore */ }
  }
  return false;
}

async function loadOcrConfig() {
  const opsHome = (process.env.OPS_HOME && process.env.OPS_HOME.trim()) || path.join(os.homedir(), '.ops');
  let cfgText = '';
  let token = '';
  try { cfgText = await readFile(path.join(opsHome, 'config.toml'), 'utf8'); } catch { cfgText = ''; }
  try { token = (await readFile(path.join(opsHome, 'credentials'), 'utf8')).trim(); } catch { token = ''; }
  const server = parseServerAddress(cfgText);
  if (!server || !token) return null;
  return { url: `${server}/api/agent/v1/ocr`, token };
}

async function requestOcr(ctx, pngBuffer) {
  const { sdk, signal } = ctx;
  const cfg = await loadOcrConfig();
  if (!cfg) throw new sdk.SkillError('need_human', 'OCR 识图接口未配置：终端缺少 ~/.ops/config.toml 的 server 或 ~/.ops/credentials 设备 token');
  const body = buildOcrRequest(pngBuffer.toString('base64'), 'image/png');
  const timeout = AbortSignal.timeout(30000);
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    const request = fetch(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Device ${cfg.token}` },
      body: JSON.stringify(body),
      signal: combined,
    });
    res = await (sdk.abortable ? sdk.abortable(request, signal) : request);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('need_human', `OCR 识图接口请求失败：${error?.message ?? error}`);
  }
  const raw = await res.text().catch(() => '');
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
  if (!res.ok) {
    const message = json?.message || json?.details?.reason || `HTTP ${res.status}`;
    throw new sdk.SkillError('need_human', `OCR 识图接口返回错误：${String(message).slice(0, 220)}`);
  }
  const text = json?.data?.text ?? json?.text ?? '';
  if (typeof text !== 'string' || text.trim() === '') throw new sdk.SkillError('need_human', 'OCR 识图接口没有返回识别内容');
  return text;
}

async function readCaptchaState(page) {
  let anchorFrame = null;
  let gridFrame = null;
  let checked = false;
  let token = '';
  for (const frame of page.frames()) {
    try {
      if (!anchorFrame && (await frame.locator('#recaptcha-anchor').count().catch(() => 0)) > 0) {
        anchorFrame = frame;
        const aria = await frame.locator('#recaptcha-anchor').getAttribute('aria-checked').catch(() => null);
        checked = aria === 'true';
      }
      if (!gridFrame && (await frame.locator('td.rc-imageselect-tile').count().catch(() => 0)) > 0) gridFrame = frame;
      if (anchorFrame && gridFrame) break;
    } catch { /* ignore */ }
  }
  try {
    token = (await page.locator('textarea[name="g-recaptcha-response"]').first().inputValue({ timeout: 500 })) || '';
  } catch { token = ''; }
  return { anchorFrame, gridFrame, checked, token: token.trim() };
}

async function clickCaptchaAnchor(ctx, page, anchorFrame) {
  const anchorBox = await anchorFrame.locator('#recaptcha-anchor').boundingBox().catch(() => null);
  if (!anchorBox) return false;
  const x = anchorBox.x + anchorBox.width / 2;
  const y = anchorBox.y + anchorBox.height / 2;
  await page.mouse.move(x - 4, y - 3);
  await sleepAbort(ctx, 150);
  await page.mouse.click(x, y);
  return true;
}

async function waitCaptchaEntry(ctx, page, deadlineMs = 12000) {
  const end = Date.now() + deadlineMs;
  let state = await readCaptchaState(page);
  for (;;) {
    if (state.gridFrame || state.checked || state.token) return state;
    if (Date.now() >= end) return state;
    await sleepAbort(ctx, 500);
    state = await readCaptchaState(page);
  }
}

/** 用 CDP 截挑战框 PNG（Playwright page.screenshot 在 Facebook 两步验证页会超时）。 */
async function captureCaptchaPng(page, clip) {
  const client = await page.context().newCDPSession(page);
  try {
    const shot = await client.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 },
    });
    return Buffer.from(shot.data, 'base64');
  } finally {
    try { await client.detach(); } catch { /* ignore */ }
  }
}

/**
 * 自动完成 Facebook 页面上的 Google reCAPTCHA（复选框 + 图片网格）。
 * 返回 { solved, rounds, reason? }；OCR 不可用/无法解析时抛 need_human。
 */
export async function solveRecaptcha(ctx, page, options, artifactDir) {
  const { sdk } = ctx;
  if (options.autoCaptcha === false) {
    throw new sdk.SkillError('need_human', '需要 Google reCAPTCHA 人机验证（autoCaptcha=false 时需人工完成）');
  }
  const maxRounds = 5;
  let state = await readCaptchaState(page);
  if (!state.gridFrame && !state.checked && !state.token && state.anchorFrame) {
    const clicked = await clickCaptchaAnchor(ctx, page, state.anchorFrame).catch(() => false);
    if (!clicked) throw new sdk.SkillError('need_human', 'reCAPTCHA 复选框不可见，无法自动点击');
    state = await waitCaptchaEntry(ctx, page, 12000);
  }
  if (state.token) return { solved: true, rounds: 0 };

  for (let round = 1; round <= maxRounds; round += 1) {
    if (!state.gridFrame) {
      if (state.checked || state.token) return { solved: true, rounds: round - 1 };
      if (state.anchorFrame) {
        await clickCaptchaAnchor(ctx, page, state.anchorFrame).catch(() => {});
        state = await waitCaptchaEntry(ctx, page, 8000);
        if (state.token) return { solved: true, rounds: round - 1 };
        if (!state.gridFrame) continue;
      } else {
        await sleepAbort(ctx, 1200);
        state = await readCaptchaState(page);
        if (state.token) return { solved: true, rounds: round - 1 };
        if (!state.gridFrame) continue;
      }
    }

    await sleepAbort(ctx, round === 1 ? 2200 : 1600);
    state = await readCaptchaState(page);
    if (!state.gridFrame) continue;

    const tiles = state.gridFrame.locator('td.rc-imageselect-tile');
    const tileCount = await tiles.count().catch(() => 0);
    if (tileCount <= 0) continue;
    let frameBox = null;
    try { frameBox = await (await state.gridFrame.frameElement()).boundingBox(); } catch { frameBox = null; }
    if (!frameBox) throw new sdk.SkillError('need_human', 'reCAPTCHA 挑战框位置不可读，无法自动完成');
    const clip = {
      x: Math.max(0, Math.floor(frameBox.x)),
      y: Math.max(0, Math.floor(frameBox.y)),
      width: Math.max(1, Math.ceil(frameBox.width)),
      height: Math.max(1, Math.ceil(frameBox.height)),
    };
    let png;
    try {
      png = await captureCaptchaPng(page, clip);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('need_human', `reCAPTCHA 截图失败：${error?.message ?? error}`);
    }
    const rawText = await requestOcr(ctx, png);
    const parsed = parseCaptchaReply(rawText, tileCount);
    if (!parsed) throw new sdk.SkillError('need_human', `reCAPTCHA OCR 返回无法解析：${String(rawText).replace(/\s+/g, ' ').slice(0, 160)}`);
    log(ctx, 'info', `reCAPTCHA OCR round=${round} target=${parsed.target} cells=${parsed.cells.join(',')}/${tileCount}`);
    const rects = await tiles.evaluateAll((els) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }));
    for (const idx of parsed.cells) {
      const rect = rects[idx];
      if (!rect) continue;
      const x = frameBox.x + rect.x;
      const y = frameBox.y + rect.y;
      await page.mouse.move(x - 4, y - 3);
      await page.mouse.click(x, y);
      await sleepAbort(ctx, 320);
    }
    const verify = state.gridFrame.locator('#recaptcha-verify-button');
    const vb = await verify.boundingBox().catch(() => null);
    if (vb) await page.mouse.click(vb.x + vb.width / 2, vb.y + vb.height / 2);
    else if (await verify.count().catch(() => 0)) await verify.click().catch(() => {});
    else throw new sdk.SkillError('need_human', '未找到 reCAPTCHA 验证按钮，无法自动提交');
    await sleepAbort(ctx, 3200);
    state = await readCaptchaState(page);
    if (state.token) return { solved: true, rounds: round };
    if (!state.gridFrame) {
      await sleepAbort(ctx, 1800);
      state = await readCaptchaState(page);
      if (state.token || state.checked) return { solved: true, rounds: round };
      if (!state.gridFrame && state.anchorFrame) {
        await clickCaptchaAnchor(ctx, page, state.anchorFrame).catch(() => {});
        state = await waitCaptchaEntry(ctx, page, 8000);
        if (state.token) return { solved: true, rounds: round };
      }
    }
  }
  return { solved: false, rounds: maxRounds, reason: '超过最大 reCAPTCHA 轮次或验证未通过' };
}
