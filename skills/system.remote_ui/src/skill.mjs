// skill: system.remote_ui@0.1.2
//
// 给外部 AI / 人工操作远程界面提供统一入口：
//   observe -> 截整屏 PNG 到 artifactDir/screenshot.png，返回截图路径、尺寸与坐标比例
//   act     -> 按顺序执行键鼠命令（click/move/drag/scroll/type/key/wait），
//              完成后默认再截一张 artifactDir/after.png 作为下一步判断依据。
//
// 不包含验证码识别/绕过逻辑：验证码由外部 AI 或人工判断后通过命令坐标操作。
// 坐标使用屏幕逻辑点；截图自动缩放到逻辑尺寸，截图坐标与点击坐标 1:1。
// 默认 dryRun=true（act 只校验命令不投递事件）；显式 dryRun=false 才执行。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { InputError, describeCommands, helperInvocation, normalizeParams } from './params.mjs';

export const id = 'system.remote_ui';
export const version = '0.1.4';

const CLANG_BIN = '/usr/bin/clang';
const HELPER_NAME = 'ops-remote-ui';
const SCREENCAPTURE_BIN = '/usr/sbin/screencapture';
const SIPS_BIN = '/usr/bin/sips';
const PBCOPY_BIN = '/usr/bin/pbcopy';

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}
function progress(ctx, pct, note) {
  try { ctx.progress(pct, note); } catch { /* ignore */ }
}
function errMsg(e) {
  if (!e) return '';
  return e.stderr ? String(e.stderr).trim() || String(e.message ?? e) : String(e.message ?? e);
}

function pngSize(buffer) {
  if (!buffer || buffer.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i += 1) if (buffer[i] !== sig[i]) return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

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

function helperPrefix(bin) {
  return signedHelperPath() && bin === signedHelperPath() ? ['--helper', 'remote-ui'] : [];
}

function helperPaths() {
  const binDir = path.join(os.homedir(), '.ops', 'bin');
  const bin = path.join(binDir, HELPER_NAME);
  return { binDir, bin, hashFile: `${bin}.sha256` };
}

function sourcePath() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'helper.m');
}

async function ensureHelper(ctx) {
  const { sdk } = ctx;
  if (process.platform !== 'darwin') throw new sdk.SkillError('unsupported_platform', 'system.remote_ui 目前仅支持 macOS');
  const signed = signedHelperPath();
  if (signed) return signed;
  const source = sourcePath();
  let sourceBytes;
  try { sourceBytes = fs.readFileSync(source); } catch (e) {
    throw new sdk.SkillError('helper_source_missing', `读取 helper.m 失败：${errMsg(e)}`);
  }
  const hash = createHash('sha256').update(sourceBytes).digest('hex');
  const { binDir, bin, hashFile } = helperPaths();
  let cachedHash = null;
  try { cachedHash = fs.readFileSync(hashFile, 'utf8').trim(); } catch { /* ignore */ }
  if (fs.existsSync(bin) && cachedHash === hash) return bin;
  if (!fs.existsSync(CLANG_BIN)) throw new sdk.SkillError('compiler_missing', `未找到 ${CLANG_BIN}`);
  try { fs.mkdirSync(binDir, { recursive: true, mode: 0o755 }); } catch (e) {
    throw new sdk.SkillError('artifact_write_failed', `创建 ${binDir} 失败：${errMsg(e)}`);
  }
  const tmp = `${bin}.tmp-${process.pid}-${Date.now()}`;
  const res = spawnSync(
    CLANG_BIN,
    ['-O2', '-fobjc-arc', '-Wno-deprecated-declarations', '-framework', 'Foundation', '-framework', 'AppKit', '-framework', 'ApplicationServices', '-o', tmp, source],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 },
  );
  if (res.error || res.status !== 0) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new sdk.SkillError('helper_compile_failed', `编译 ops-remote-ui 失败（exit=${res.status ?? 'n/a'}）：${(res.stderr || errMsg(res.error) || '').slice(0, 500)}`);
  }
  try {
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, bin);
    fs.writeFileSync(hashFile, `${hash}\n`, 'utf8');
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new sdk.SkillError('helper_compile_failed', `安装 ops-remote-ui 失败：${errMsg(e)}`);
  }
  return bin;
}

function runHelper(ctx, bin, args, stdin = '', timeoutMs = 15000) {
  const { sdk } = ctx;
  const res = isSignedHelperBin(bin)
    ? runSignedHelper(bin, 'remote-ui', args, { stdin, timeoutMs })
    : spawnSync(bin, args, { input: stdin, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
  if (res.error) throw new sdk.SkillError('helper_failed', `执行 ops-remote-ui 失败：${errMsg(res.error)}`);
  const lines = String(res.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  let parsed = null;
  try { parsed = JSON.parse(lines[lines.length - 1] ?? ''); } catch { /* ignore */ }
  if (!parsed || typeof parsed !== 'object') {
    throw new sdk.SkillError('helper_failed', `ops-remote-ui 返回无法解析（exit=${res.status}）：${`${res.stderr ?? ''} ${res.stdout ?? ''}`.trim().slice(0, 400)}`);
  }
  if (parsed.ok === false) {
    if (parsed.error === 'accessibility_not_granted') {
      const error = new sdk.SkillError(
        'accessibility_not_granted',
        '当前进程没有 macOS 辅助功能（Accessibility）权限，无法投递键鼠事件：'
          + '请在终端 GUI 的系统设置 → 隐私与安全性 → 辅助功能 中授权 Automation Runner（或 ops-runner）后重试。',
      );
      error.trusted = false;
      throw error;
    }
    throw new sdk.SkillError('helper_failed', `ops-remote-ui ${parsed.error || 'error'}：${parsed.message || '未知错误'}`);
  }
  return parsed;
}

function captureDesktop(ctx, artifactDir, fileName) {
  const { sdk } = ctx;
  if (process.platform !== 'darwin') throw new sdk.SkillError('unsupported_platform', 'desktop 截图目前仅支持 macOS');
  const signed = signedHelperPath();
  if (!signed && !fs.existsSync(SCREENCAPTURE_BIN)) throw new sdk.SkillError('unsupported_platform', `未找到 ${SCREENCAPTURE_BIN}`);
  try { fs.mkdirSync(artifactDir, { recursive: true }); } catch (e) {
    throw new sdk.SkillError('artifact_write_failed', `创建产物目录失败：${errMsg(e)}`);
  }
  const outPath = path.join(artifactDir, fileName);
  const tmpRaw = path.join(artifactDir, `raw-${process.pid}-${Date.now()}.png`);
  const res = signed
    ? runSignedHelper(signed, 'capture', [tmpRaw], { timeoutMs: 20000 })
    : spawnSync(SCREENCAPTURE_BIN, ['-x', '-t', 'png', tmpRaw], { encoding: 'utf8', timeout: 20000 });
  if (res.error) throw new sdk.SkillError('desktop_capture_failed', `screencapture 执行失败：${errMsg(res.error)}`);
  const signedCaptureMissing = Boolean(signed) && !fs.existsSync(tmpRaw);
  if (res.status !== 0 || signedCaptureMissing) {
    const detail = `${res.stderr || ''} ${res.stdout || ''}`.trim();
    if (/could not create image from display|screen recording|not authorized|permission/i.test(detail)) {
      throw new sdk.SkillError('screen_permission_denied', '当前进程没有屏幕录制权限（macOS TCC）：请在终端 GUI 的 系统设置 → 隐私与安全性 → 屏幕录制 中授权 Automation Runner（或 ops-runner）后重试');
    }
    throw new sdk.SkillError('desktop_capture_failed', `screencapture 失败（exit=${res.status}）：${detail}`);
  }
  let raw;
  try { raw = fs.readFileSync(tmpRaw); } catch (e) {
    throw new sdk.SkillError('desktop_capture_failed', `读取截图失败：${errMsg(e)}`);
  }
  let size = pngSize(raw);
  if (!size) { try { fs.unlinkSync(tmpRaw); } catch {} throw new sdk.SkillError('capture_invalid', '截图不是有效 PNG'); }
  return { outPath, tmpRaw, raw, size };
}

function finishScreenshot(ctx, bin, artifactDir, fileName) {
  const cap = captureDesktop(ctx, artifactDir, fileName);
  let { raw, size } = cap;
  let resizedFrom = null;
  try {
    const info = runHelper(ctx, bin, ['status'], '');
    const sw = Math.round(Number(info.screenWidth) || 0);
    const sh = Math.round(Number(info.screenHeight) || 0);
    if (sw > 0 && sh > 0 && (sw !== size.width || sh !== size.height)) {
      const r = spawnSync(SIPS_BIN, ['-z', String(sh), String(sw), cap.tmpRaw, '--out', cap.outPath], { encoding: 'utf8', timeout: 15000 });
      if (r.status === 0 && fs.existsSync(cap.outPath)) {
        resizedFrom = { width: size.width, height: size.height };
        raw = fs.readFileSync(cap.outPath);
        size = pngSize(raw) || size;
        try { fs.unlinkSync(cap.tmpRaw); } catch {}
      } else {
        fs.renameSync(cap.tmpRaw, cap.outPath);
      }
    } else {
      fs.renameSync(cap.tmpRaw, cap.outPath);
    }
  } catch (e) {
    try { if (fs.existsSync(cap.tmpRaw)) fs.renameSync(cap.tmpRaw, cap.outPath); } catch {}
    log(ctx, 'warn', `resize/screenshot finalize fallback: ${errMsg(e)}`);
    raw = fs.readFileSync(cap.outPath);
    size = pngSize(raw) || size;
  }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  return {
    path: cap.outPath,
    width: size.width,
    height: size.height,
    bytes: raw.length,
    sha256,
    mimeType: 'image/png',
    source: { display: 'main' },
    ...(resizedFrom ? { resizedFrom } : {}),
  };
}

export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    if (error instanceof InputError) throw new sdk.SkillError(error.code, error.message);
    throw error;
  }

  const bin = await ensureHelper(ctx);
  progress(ctx, 20, '准备远程界面通道');
  const status = runHelper(ctx, bin, ['status'], '');
  const trusted = Boolean(status.trusted);
  const screenRecording = Boolean(status.screenRecording);
  const base = {
    action: options.action,
    dryRun: options.dryRun,
    platform: 'darwin',
    helperPath: bin,
    trusted,
    screenRecording,
  };

  if (options.action === 'observe') {
    progress(ctx, 50, '截取当前屏幕');
    const shot = finishScreenshot(ctx, bin, options.artifactDir, 'screenshot.png');
    progress(ctx, 100, '完成');
    log(ctx, 'info', `observe screenshot ${shot.width}x${shot.height} -> ${shot.path}`);
    return {
      ...base,
      executed: false,
      ...shot,
      commands: [],
      message: '已截取整屏并缩放到屏幕逻辑坐标；把坐标作为 commands 传给 act 即可继续操作',
    };
  }

  // act
  const described = describeCommands(options.commands);
  if (options.dryRun) {
    progress(ctx, 100, 'dryRun 预览完成');
    return {
      ...base,
      executed: false,
      path: null,
      width: 0,
      height: 0,
      bytes: 0,
      sha256: '',
      mimeType: 'image/png',
      commands: described,
      message: trusted
        ? 'dryRun=true：命令校验通过，未投递事件；显式 dryRun=false 才执行并返回 after.png'
        : 'dryRun=true：命令校验通过，未投递事件；注意当前尚无辅助功能权限',
    };
  }

  if (!trusted) {
    const error = new sdk.SkillError(
      'accessibility_not_granted',
      '当前进程没有 macOS 辅助功能（Accessibility）权限，无法投递键鼠事件：请在终端 GUI 的系统设置 → 隐私与安全性 → 辅助功能 中授权 ops-runner 后重试。',
    );
    error.trusted = false;
    error.result = { ...base, executed: false, commands: described };
    throw error;
  }

  let executedCount = 0;
  progress(ctx, 45, '执行键鼠命令');
  try {
    for (const cmd of options.commands) {
      if (cmd.op === 'wait') {
        await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(cmd.ms, 0), 10000)));
      } else if (cmd.op === 'clipboard' || cmd.op === 'paste') {
        if (cmd.op === 'clipboard' || cmd.text !== null) {
          const r = spawnSync(PBCOPY_BIN, [], { input: cmd.text, encoding: 'utf8', timeout: 5000 });
          if (r.error || r.status !== 0) {
            throw new sdk.SkillError('clipboard_failed', `写入剪贴板失败：${errMsg(r.error || r.stderr || `exit=${r.status}`)}`);
          }
        }
        if (cmd.op === 'paste') {
          runHelper(ctx, bin, ['key', '9', 'cmd'], '');
        }
      } else {
        const inv = helperInvocation(cmd);
        runHelper(ctx, bin, inv.args, inv.stdin);
      }
      executedCount += 1;
    }
  } catch (error) {
    if (error instanceof sdk.SkillError) {
      error.result = { ...base, executed: true, executedCount, commands: described };
    }
    throw error;
  }

  let shot = null;
  if (options.captureAfter) {
    progress(ctx, 80, '截取操作后画面');
    try {
      shot = finishScreenshot(ctx, bin, options.artifactDir, 'after.png');
    } catch (error) {
      if (error instanceof sdk.SkillError) {
        error.result = { ...base, executed: true, executedCount, commands: described };
      }
      throw error;
    }
  }
  progress(ctx, 100, '完成');
  log(ctx, 'info', `act executed ${executedCount} command(s)${shot ? `; after ${shot.width}x${shot.height}` : ''}`);
  return {
    ...base,
    executed: true,
    ...(shot ?? { path: null, width: 0, height: 0, bytes: 0, sha256: '', mimeType: 'image/png' }),
    commands: described,
    executedCount,
    message: shot ? '命令已执行并返回操作后截图 after.png' : '命令已执行（captureAfter=false，未截图）',
  };
}
