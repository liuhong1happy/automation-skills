// skill: system.screenshot@0.1.1
//
// 在终端本地截图，PNG 写入 runner 注入的 artifactDir，由平台回传后本地分析。
//   list    -> 列出本机开启 CDP 调试端口的 Chrome 及标签页
//   browser -> 通过 Chrome DevTools Protocol 截取指定标签页（默认首个页面）
//   desktop -> macOS screencapture 截整屏（需要屏幕录制 TCC 权限）
//
// 只读操作：不点击、不输入、不修改页面；仅连接 127.0.0.1 的 CDP 端口。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ParamError,
  SCREENSHOT_FILE,
  normalizeParams,
  parseChromeListeningPorts,
  parseDebugPorts,
  pngSize,
  selectTab,
} from './params.mjs';

export const id = 'system.screenshot';
export const version = '0.1.3';

const SCREENCAPTURE_BIN = '/usr/sbin/screencapture';
const PS_BIN = '/bin/ps';
const LSOF_BIN = '/usr/sbin/lsof';
const PROBE_TIMEOUT_MS = 1200;
const MAX_DIMENSION = 16384;

function versionAtLeast(installed, minimum) {
  const parse = (raw) => String(raw || '').trim().replace(/^v/, '').split('.').map((p) => Number.parseInt(p, 10) || 0);
  const a = parse(installed);
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

function signedHelperPath() {
  if (process.platform !== 'darwin') return null;
  const candidates = [
    process.env.OPS_RUNNER_APP_BIN,
    '/Applications/Automation Runner.app/Contents/MacOS/automation-runner',
    path.join(os.homedir(), 'Applications/Automation Runner.app/Contents/MacOS/automation-runner'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      const infoBase = path.join(path.dirname(path.dirname(candidate)), 'Info');
      const r = spawnSync('/usr/bin/defaults', ['read', infoBase, 'CFBundleShortVersionString'], {
        encoding: 'utf8',
        timeout: 3000,
      });
      const installed = String(r.stdout || '').trim();
      if (r.status === 0 && versionAtLeast(installed, '0.3.2')) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

const OPEN_BIN = '/usr/bin/open';

function isSignedHelperBin(bin) {
  const signed = signedHelperPath();
  return Boolean(signed && bin === signed);
}

// Run the native helper inside the signed Automation Runner.app via
// LaunchServices so macOS TCC attributes Accessibility/Screen Recording to
// the app (one authorization, stable across terminal upgrades).
function runSignedHelper(bin, mode, args, options = {}) {
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const outFile = path.join(os.tmpdir(), `ops-helper-${mode}-${suffix}.out`);
  const inFile = options.stdin ? path.join(os.tmpdir(), `ops-helper-${mode}-${suffix}.in`) : null;
  if (inFile) fs.writeFileSync(inFile, String(options.stdin), 'utf8');
  const appBundle = path.dirname(path.dirname(path.dirname(bin)));
  const openArgs = ['-n', '-W', '-g', '-a', appBundle, '--args', '--helper', mode, '--out', outFile];
  if (inFile) openArgs.push('--in', inFile);
  openArgs.push(...args);
  const run = spawnSync(OPEN_BIN, openArgs, {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 20000,
    maxBuffer: 2 * 1024 * 1024,
  });
  let stdout = '';
  try { stdout = fs.readFileSync(outFile, 'utf8'); } catch { /* ignore */ }
  try { fs.unlinkSync(outFile); } catch { /* ignore */ }
  if (inFile) { try { fs.unlinkSync(inFile); } catch { /* ignore */ } }
  const result = { status: run.status ?? 0, stdout, stderr: run.stderr || '' };
  if (run.error) result.error = run.error;
  else if (run.status !== 0 && !stdout) result.error = new Error((run.stderr || `open exit=${run.status}`).trim());
  return result;
}


function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}
function progress(ctx, pct, note) {
  try { ctx.progress(pct, note); } catch { /* ignore */ }
}
function errMsg(e) {
  if (!e) return '';
  return e.message ? String(e.message) : String(e);
}
function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}
function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function discoverCandidatePorts() {
  const ports = new Set();
  try {
    const ps = spawnSync(PS_BIN, ['ax', '-o', 'command'], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (ps.status === 0 && ps.stdout) {
      for (const p of parseDebugPorts(ps.stdout)) ports.add(p);
    }
  } catch { /* ignore */ }
  if (ports.size === 0) {
    try {
      const lsof = spawnSync(LSOF_BIN, ['-nP', '-iTCP', '-sTCP:LISTEN'], {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (lsof.status === 0 && lsof.stdout) {
        for (const p of parseChromeListeningPorts(lsof.stdout)) ports.add(p);
      }
    } catch { /* ignore */ }
  }
  return [...ports].sort((a, b) => a - b);
}

async function probeCdpPort(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.webSocketDebuggerUrl !== 'string') return null;
    return { port, browser: String(data.Browser ?? '') };
  } catch {
    return null;
  }
}

function pageTargets(rawTargets) {
  if (!Array.isArray(rawTargets)) return [];
  return rawTargets
    .filter((t) => t && t.type === 'page' && typeof t.id === 'string' && typeof t.webSocketDebuggerUrl === 'string')
    .filter((t) => !String(t.url ?? '').startsWith('devtools://'))
    .map((t) => ({
      id: t.id,
      title: String(t.title ?? ''),
      url: String(t.url ?? ''),
      type: 'page',
      webSocketDebuggerUrl: t.webSocketDebuggerUrl,
    }));
}

async function fetchPortTabs(port, timeoutMs) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`, {
      signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, 3000))),
    });
    if (!res.ok) return [];
    return pageTargets(await res.json());
  } catch {
    return [];
  }
}

function publicTabs(tabs) {
  return tabs.map((t) => ({ port: t.port, id: t.id, title: t.title, url: t.url }));
}

async function captureViaCdp(tab, { fullPage, timeoutMs, signal }, sdk) {
  let ws;
  try {
    ws = new WebSocket(tab.webSocketDebuggerUrl);
  } catch (error) {
    throw new sdk.SkillError('browser_capture_failed', `无法创建 CDP WebSocket：${errMsg(error)}`);
  }

  const pending = new Map();
  let seq = 0;

  const cleanupPending = (reason) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      signal?.removeEventListener?.('abort', p.onAbort);
      p.reject(reason instanceof Error ? reason : new Error(String(reason)));
    }
    pending.clear();
  };

  const closeSocket = () => {
    try { ws.close(); } catch { /* ignore */ }
  };

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.id !== 'number') return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    signal?.removeEventListener?.('abort', p.onAbort);
    if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
    else p.resolve(msg.result ?? {});
  });
  ws.addEventListener('close', () => cleanupPending(new Error('CDP 连接已关闭')));

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const timer = setTimeout(() => {
        finish(reject, new sdk.SkillError('browser_capture_failed', `连接 CDP 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      const onAbort = () => finish(reject, abortError());
      ws.addEventListener('open', () => finish(resolve), { once: true });
      ws.addEventListener('error', () => {
        finish(reject, new sdk.SkillError('browser_capture_failed', '连接 CDP WebSocket 失败'));
      }, { once: true });
      if (signal?.aborted) finish(reject, abortError());
      else signal?.addEventListener?.('abort', onAbort, { once: true });
    });

    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        signal?.removeEventListener?.('abort', onAbort);
        reject(new Error(`${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      const onAbort = () => {
        pending.delete(id);
        clearTimeout(timer);
        reject(abortError());
      };
      if (signal?.aborted) {
        clearTimeout(timer);
        reject(abortError());
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      pending.set(id, { resolve, reject, timer, onAbort });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        reject(error);
      }
    });

    const shotParams = { format: 'png', fromSurface: true };
    if (fullPage) {
      const metrics = await send('Page.getLayoutMetrics');
      const content = metrics?.cssContentSize || metrics?.contentSize || {};
      const width = Number(content.width) || 0;
      const height = Number(content.height) || 0;
      if (width > 0 && height > 0) {
        const scale = Math.min(1, MAX_DIMENSION / width, MAX_DIMENSION / height);
        shotParams.captureBeyondViewport = true;
        shotParams.clip = {
          x: 0,
          y: 0,
          width: Math.ceil(width),
          height: Math.ceil(height),
          scale,
        };
      }
    }

    const shot = await send('Page.captureScreenshot', shotParams);
    if (!shot?.data || typeof shot.data !== 'string') {
      throw new sdk.SkillError('browser_capture_failed', 'CDP 返回空截图数据');
    }
    return Buffer.from(shot.data, 'base64');
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    if (error instanceof sdk.SkillError) throw error;
    throw new sdk.SkillError('browser_capture_failed', `CDP 截图失败：${errMsg(error)}`);
  } finally {
    cleanupPending(new Error('CDP 连接已关闭'));
    closeSocket();
  }
}

async function writeArtifact(artifactDir, buffer, sdk) {
  const outPath = path.join(artifactDir, SCREENSHOT_FILE);
  try {
    await fsp.mkdir(artifactDir, { recursive: true });
    await fsp.writeFile(outPath, buffer);
  } catch (error) {
    throw new sdk.SkillError('artifact_write_failed', `写入 ${outPath} 失败：${errMsg(error)}`);
  }
  const size = pngSize(buffer);
  if (!size) {
    throw new sdk.SkillError('capture_invalid', `截图内容不是有效 PNG：${outPath}`);
  }
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return {
    path: outPath,
    width: size.width,
    height: size.height,
    bytes: buffer.length,
    sha256,
    mimeType: 'image/png',
  };
}

async function captureDesktop(opts, ctx) {
  const { sdk } = ctx;
  if (process.platform !== 'darwin') {
    throw new sdk.SkillError('unsupported_platform', 'desktop 截图目前仅支持 macOS');
  }
  const signed = signedHelperPath();
  if (!signed && !fs.existsSync(SCREENCAPTURE_BIN)) {
    throw new sdk.SkillError('unsupported_platform', `未找到 ${SCREENCAPTURE_BIN}`);
  }
  const outPath = path.join(opts.artifactDir, SCREENSHOT_FILE);
  try {
    await fsp.mkdir(opts.artifactDir, { recursive: true });
  } catch (error) {
    throw new sdk.SkillError('artifact_write_failed', `创建产物目录失败：${errMsg(error)}`);
  }
  progress(ctx, 40, '截取整屏');
  const res = signed
    ? runSignedHelper(signed, 'capture', [outPath], {
        timeoutMs: Math.min(opts.timeoutMs, 20000),
      })
    : spawnSync(SCREENCAPTURE_BIN, ['-x', '-t', 'png', outPath], {
        encoding: 'utf8',
        timeout: Math.min(opts.timeoutMs, 20000),
      });
  if (res.error) {
    throw new sdk.SkillError('desktop_capture_failed', `screencapture 执行失败：${errMsg(res.error)}`);
  }
  if (res.status !== 0 || (signed && !fs.existsSync(outPath))) {
    const detail = `${res.stderr || ''} ${res.stdout || ''}`.trim();
    if (/could not create image from display|screen recording|not authorized|permission/i.test(detail)) {
      throw new sdk.SkillError(
        'screen_permission_denied',
        '当前进程没有屏幕录制权限（macOS TCC）：请在 系统设置 → 隐私与安全性 → 屏幕录制 中授权 Automation Runner（或 ops-runner）后重试；或改用 action=browser 通过 CDP 截取 Chrome 标签页',
      );
    }
    throw new sdk.SkillError('desktop_capture_failed', `screencapture 失败（exit=${res.status}）：${detail}`);
  }
  let buffer;
  try {
    buffer = await fsp.readFile(outPath);
  } catch (error) {
    throw new sdk.SkillError('desktop_capture_failed', `读取截图失败：${errMsg(error)}`);
  }
  if (!buffer || buffer.length === 0) {
    throw new sdk.SkillError('desktop_capture_failed', 'screencapture 未生成文件');
  }
  return { buffer, source: { display: 'main' } };
}

async function listAction(opts, ctx) {
  const { sdk } = ctx;
  progress(ctx, 20, '发现 Chrome 调试端口');
  const candidates = opts.port ? [opts.port] : discoverCandidatePorts();
  const probed = await Promise.all(candidates.map((p) => probeCdpPort(p)));
  const ports = probed.filter(Boolean);
  progress(ctx, 60, '读取标签页列表');
  const tabs = [];
  for (const info of ports) {
    const list = await fetchPortTabs(info.port, opts.timeoutMs);
    for (const tab of list) tabs.push({ ...tab, port: info.port });
  }
  if (opts.port && ports.length === 0) {
    throw new sdk.SkillError('cdp_unreachable', `Chrome 调试端口 ${opts.port} 不可达（仅支持 127.0.0.1）`);
  }
  progress(ctx, 100, '完成');
  return {
    action: 'list',
    ports,
    tabs: publicTabs(tabs),
    desktop: {
      supported: process.platform === 'darwin' && (Boolean(signedHelperPath()) || fs.existsSync(SCREENCAPTURE_BIN)),
      screencapture: Boolean(signedHelperPath()) || fs.existsSync(SCREENCAPTURE_BIN),
    },
  };
}

async function browserAction(opts, ctx) {
  const { sdk, signal } = ctx;
  progress(ctx, 15, '发现 Chrome 调试端口');
  const candidates = opts.port ? [opts.port] : discoverCandidatePorts();
  const probed = await Promise.all(candidates.map((p) => probeCdpPort(p)));
  const ports = probed.filter(Boolean).sort((a, b) => a.port - b.port);
  if (opts.port && ports.length === 0) {
    throw new sdk.SkillError('cdp_unreachable', `Chrome 调试端口 ${opts.port} 不可达（仅支持 127.0.0.1）`);
  }
  if (ports.length === 0) {
    throw new sdk.SkillError(
      'no_browser',
      '未发现开启远程调试端口的 Chrome（需以 --remote-debugging-port 启动）；可先用 action=list 查看，整屏截图请用 action=desktop',
    );
  }

  progress(ctx, 35, '读取标签页列表');
  const allTabs = [];
  for (const info of ports) {
    const list = await fetchPortTabs(info.port, opts.timeoutMs);
    for (const tab of list) allTabs.push({ ...tab, port: info.port });
  }
  const tab = selectTab(allTabs, {
    targetId: opts.targetId,
    urlContains: opts.urlContains,
    titleContains: opts.titleContains,
    index: opts.index,
  });
  if (!tab) {
    const sample = allTabs.slice(0, 5).map((t) => `[${t.port}] ${t.title || '(无标题)'} ${t.url}`).join('；');
    throw new sdk.SkillError(
      'target_not_found',
      `未找到匹配的 Chrome 标签页（共 ${allTabs.length} 个页面）${sample ? `：${sample}` : ''}`,
    );
  }

  log(ctx, 'info', `capturing tab port=${tab.port} id=${tab.id} url=${tab.url}`);
  progress(ctx, 55, 'CDP 截取标签页');
  const buffer = await captureViaCdp(
    tab,
    { fullPage: opts.fullPage, timeoutMs: opts.timeoutMs, signal },
    sdk,
  );
  progress(ctx, 85, '写入产物');
  const written = await writeArtifact(opts.artifactDir, buffer, sdk);
  progress(ctx, 100, '完成');
  return {
    action: 'browser',
    ...written,
    method: 'chrome-cdp',
    fullPage: opts.fullPage,
    source: {
      port: tab.port,
      targetId: tab.id,
      title: tab.title,
      url: tab.url,
    },
  };
}

async function desktopAction(opts, ctx) {
  const { sdk } = ctx;
  log(ctx, 'info', 'capturing desktop via screencapture');
  progress(ctx, 20, '截取整屏');
  const { buffer, source } = await captureDesktop(opts, ctx);
  progress(ctx, 80, '写入产物');
  const written = await writeArtifact(opts.artifactDir, buffer, sdk);
  progress(ctx, 100, '完成');
  return {
    action: 'desktop',
    ...written,
    method: 'screencapture',
    source,
  };
}

export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  let opts;
  try {
    opts = normalizeParams(params);
  } catch (error) {
    if (error instanceof ParamError) throw new sdk.SkillError(error.code, error.message);
    throw error;
  }

  try {
    if (opts.action === 'list') return await listAction(opts, ctx);
    if (opts.action === 'desktop') return await desktopAction(opts, ctx);
    return await browserAction(opts, ctx);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    if (error instanceof sdk.SkillError) throw error;
    throw new sdk.SkillError('capture_failed', errMsg(error));
  }
}
