// skill: system.input@0.1.1
//
// 在 macOS 终端上模拟键鼠输入（CoreGraphics CGEvent，非虚拟 HID 设备）：
//   status             查看 helper 路径与辅助功能/屏幕录制权限状态
//   request_permission 触发辅助功能授权提示（需在终端 GUI 手动允许）
//   move/click/drag/scroll/type/key  投递鼠标与键盘事件
//
// 默认 dryRun=true：只校验参数并返回计划，不投递任何事件；显式 dryRun=false 才执行。
// helper 首次运行用 /usr/bin/clang 编译到 ~/.ops/bin/ops-input 并缓存。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  InputError,
  buildHelperInvocation,
  describePlan,
  normalizeParams,
} from './params.mjs';

export const id = 'system.input';
export const version = '0.1.3';

const CLANG_BIN = '/usr/bin/clang';
const HELPER_NAME = 'ops-input';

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
  return signedHelperPath() && bin === signedHelperPath() ? ['--helper', 'input'] : [];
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
  if (process.platform !== 'darwin') {
    throw new sdk.SkillError('unsupported_platform', 'system.input 目前仅支持 macOS');
  }
  const signed = signedHelperPath();
  if (signed) return signed;
  const source = sourcePath();
  let sourceBytes;
  try {
    sourceBytes = fs.readFileSync(source);
  } catch (error) {
    throw new sdk.SkillError('helper_source_missing', `读取 helper.m 失败：${errMsg(error)}`);
  }
  const hash = createHash('sha256').update(sourceBytes).digest('hex');
  const { binDir, bin, hashFile } = helperPaths();
  let cachedHash = null;
  try { cachedHash = fs.readFileSync(hashFile, 'utf8').trim(); } catch { /* ignore */ }
  if (fs.existsSync(bin) && cachedHash === hash) return bin;

  if (!fs.existsSync(CLANG_BIN)) {
    throw new sdk.SkillError('compiler_missing', `未找到 ${CLANG_BIN}：需要 Xcode Command Line Tools 编译键鼠 helper`);
  }
  try {
    fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
  } catch (error) {
    throw new sdk.SkillError('artifact_write_failed', `创建 ${binDir} 失败：${errMsg(error)}`);
  }
  const tmp = `${bin}.tmp-${process.pid}-${Date.now()}`;
  log(ctx, 'info', `compiling ${HELPER_NAME} from ${source}`);
  const res = spawnSync(
    CLANG_BIN,
    [
      '-O2', '-fobjc-arc', '-Wno-deprecated-declarations',
      '-framework', 'Foundation', '-framework', 'ApplicationServices',
      '-o', tmp, source,
    ],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 },
  );
  if (res.error || res.status !== 0) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new sdk.SkillError(
      'helper_compile_failed',
      `编译 ops-input 失败（exit=${res.status ?? 'n/a'}）：${(res.stderr || errMsg(res.error) || '').slice(0, 500)}`,
    );
  }
  try {
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, bin);
    fs.writeFileSync(hashFile, `${hash}\n`, 'utf8');
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new sdk.SkillError('helper_compile_failed', `安装 ops-input 失败：${errMsg(error)}`);
  }
  return bin;
}

function runHelper(ctx, bin, args, stdin = '', timeoutMs = 15000) {
  const { sdk } = ctx;
  const res = isSignedHelperBin(bin)
    ? runSignedHelper(bin, 'input', args, { stdin, timeoutMs })
    : spawnSync(bin, args, {
        input: stdin,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      });
  if (res.error) {
    throw new sdk.SkillError('helper_failed', `执行 ops-input 失败：${errMsg(res.error)}`);
  }
  const lines = String(res.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  let parsed = null;
  try {
    parsed = JSON.parse(lines[lines.length - 1] ?? '');
  } catch { /* handled below */ }
  if (!parsed || typeof parsed !== 'object') {
    const detail = `${res.stderr ?? ''} ${res.stdout ?? ''}`.trim().slice(0, 400);
    throw new sdk.SkillError('helper_failed', `ops-input 返回无法解析（exit=${res.status}）：${detail}`);
  }
  if (parsed.ok === false) {
    if (parsed.error === 'accessibility_not_granted') {
      const error = new sdk.SkillError(
        'accessibility_not_granted',
        '当前进程没有 macOS 辅助功能（Accessibility）权限，无法投递键鼠事件：'
          + '请先执行 action=status 查看 trusted，再执行 action=request_permission 触发授权提示，'
          + '在终端 GUI 的 系统设置 → 隐私与安全性 → 辅助功能 中授权后重试。'
          + '本 skill 不尝试绕过系统权限。',
      );
      error.trusted = false;
      throw error;
    }
    throw new sdk.SkillError(
      'helper_failed',
      `ops-input ${parsed.error || 'error'}：${parsed.message || '未知错误'}`,
    );
  }
  return parsed;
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
  progress(ctx, 20, '准备键鼠 helper');

  if (options.action === 'status') {
    const info = runHelper(ctx, bin, ['status'], '');
    const trusted = Boolean(info.trusted);
    const screenRecording = Boolean(info.screenRecording);
    log(ctx, 'info', `system.input status trusted=${trusted} screenRecording=${screenRecording} helper=${bin}`);
    progress(ctx, 100, '完成');
    return {
      action: 'status',
      dryRun: options.dryRun,
      executed: false,
      platform: 'darwin',
      helperPath: bin,
      trusted,
      screenRecording,
      message: trusted
        ? '已获得辅助功能权限；可显式 dryRun=false 执行键鼠模拟'
        : '未获得辅助功能权限：请执行 action=request_permission 触发系统提示，并在终端 GUI 的系统设置 → 隐私与安全性 → 辅助功能 中授权后重试',
    };
  }

  if (options.action === 'request_permission') {
    const info = runHelper(ctx, bin, ['request'], '');
    const trusted = Boolean(info.trusted);
    log(ctx, 'info', `requested accessibility permission, trusted=${trusted}`);
    progress(ctx, 100, '完成');
    return {
      action: 'request_permission',
      dryRun: options.dryRun,
      executed: true,
      platform: 'darwin',
      helperPath: bin,
      trusted,
      prompted: true,
      message: trusted
        ? '已有辅助功能权限'
        : '已触发 macOS 辅助功能授权提示；请在终端 GUI 的系统设置中允许后，用 action=status 确认 trusted=true',
    };
  }

  const plan = describePlan(options);
  const info = runHelper(ctx, bin, ['status'], '');
  const trusted = Boolean(info.trusted);
  const screenRecording = Boolean(info.screenRecording);
  log(
    ctx,
    'info',
    `system.input action=${options.action} dryRun=${options.dryRun} trusted=${trusted}`
      + `${options.action === 'type' ? ` textLength=${options.text?.length ?? 0}` : ''}`,
  );

  if (options.dryRun) {
    progress(ctx, 100, 'dryRun 预览完成');
    return {
      ...plan,
      executed: false,
      platform: 'darwin',
      helperPath: bin,
      trusted,
      screenRecording,
      message: trusted
        ? 'dryRun=true：参数校验通过，未投递键鼠事件；显式 dryRun=false 才执行'
        : 'dryRun=true：参数校验通过，未投递键鼠事件；注意当前尚无辅助功能权限，实际执行前需先授权',
    };
  }

  if (!trusted) {
    const error = new sdk.SkillError(
      'accessibility_not_granted',
      '当前进程没有 macOS 辅助功能（Accessibility）权限，无法投递键鼠事件：'
        + '请先执行 action=status 查看 trusted，再执行 action=request_permission 触发授权提示，'
        + '在终端 GUI 的 系统设置 → 隐私与安全性 → 辅助功能 中授权后重试。本 skill 不尝试绕过系统权限。',
    );
    error.trusted = false;
    error.result = { ...plan, executed: false, trusted: false, helperPath: bin };
    throw error;
  }

  progress(ctx, 50, '投递键鼠事件');
  const inv = buildHelperInvocation(options);
  const result = runHelper(ctx, bin, inv.args, inv.stdin);
  progress(ctx, 100, '完成');
  return {
    ...plan,
    executed: true,
    platform: 'darwin',
    helperPath: bin,
    result,
    message: '已投递键鼠事件',
  };
}
