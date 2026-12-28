// skill: system.disk@0.2.0
//
// 终端本地磁盘巡检与安全清理。
//   status  -> 磁盘容量 + OPS_HOME 下主要目录占用
//   cleanup -> 按 minAgeDays 收集旧文件；dryRun 默认 true 只预览，false 才删除
//
// 安全边界：只允许清理固定白名单目录，不跟随符号链接，活跃日志文件不删。
// 高危动作（cleanup + dryRun=false）由服务端完成钩子触发高危指令告警。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const id = 'system.disk';
export const version = '0.2.0';

const DEFAULT_TARGETS = ['artifacts', 'logs'];
const ALLOWED_TARGETS = new Set(['artifacts', 'logs', 'chrome-cache', 'trash', 'user-caches', 'chrome-user-cache']);
const ACTIVE_LOGS = new Set(['runner.log', 'desktop.log']);

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}
function progress(ctx, pct, note) {
  try { ctx.progress(pct, note); } catch { /* ignore */ }
}
function opsHome() {
  const env = process.env.OPS_HOME;
  return env && env.trim() !== '' ? env.trim() : path.join(os.homedir(), '.ops');
}
function round1(n) { return Math.round(Number(n) * 10) / 10; }
function errMsg(e) { return e?.message ? String(e.message) : String(e); }

function normalizeParams(raw, sdk) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const action = String(input.action ?? 'status').trim().toLowerCase();
  if (!['status', 'cleanup'].includes(action)) {
    throw new sdk.SkillError('invalid_params', 'action 只能是 status 或 cleanup');
  }
  const dryRun = input.dryRun !== false;
  let minAgeDays = Number(input.minAgeDays ?? 7);
  if (!Number.isFinite(minAgeDays) || minAgeDays < 1 || minAgeDays > 365) {
    throw new sdk.SkillError('invalid_params', 'minAgeDays 范围 1–365');
  }
  minAgeDays = Math.round(minAgeDays);
  let targets = Array.isArray(input.targets) && input.targets.length > 0
    ? input.targets.map((x) => String(x).trim().toLowerCase()).filter(Boolean)
    : [...DEFAULT_TARGETS];
  for (const t of targets) {
    if (!ALLOWED_TARGETS.has(t)) {
      throw new sdk.SkillError('invalid_params', `targets 只支持 artifacts/logs/chrome-cache/trash，收到 ${t}`);
    }
  }
  targets = [...new Set(targets)];
  let maxFiles = Number(input.maxFiles ?? 5000);
  if (!Number.isFinite(maxFiles) || maxFiles < 1 || maxFiles > 50000) {
    throw new sdk.SkillError('invalid_params', 'maxFiles 范围 1–50000');
  }
  maxFiles = Math.round(maxFiles);
  return { action, dryRun, minAgeDays, targets, maxFiles };
}

function diskInfo(dir) {
  try {
    const st = fs.statfsSync(dir);
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bavail) * Number(st.bsize);
    const used = Math.max(0, total - free);
    return {
      path: dir,
      totalMb: round1(total / 1048576),
      freeMb: round1(free / 1048576),
      usedPct: total > 0 ? round1((used / total) * 100) : 0,
    };
  } catch (error) {
    return { path: dir, error: errMsg(error) };
  }
}

async function dirSize(root, total = { bytes: 0, files: 0, errors: 0 }) {
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    total.errors += 1;
    return total;
  }
  for (const ent of entries) {
    const full = path.join(root, ent.name);
    try {
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) await dirSize(full, total);
      else if (st.isFile()) { total.bytes += st.size; total.files += 1; }
    } catch { total.errors += 1; }
  }
  return total;
}

async function targetRoots(targets, home) {
  const ops = opsHome();
  const roots = [];
  for (const t of targets) {
    if (t === 'artifacts') roots.push({ target: t, root: path.join(ops, 'artifacts'), skipNames: new Set(['state']), activeLogs: false });
    else if (t === 'logs') roots.push({ target: t, root: path.join(ops, 'logs'), skipNames: ACTIVE_LOGS, activeLogs: true });
    else if (t === 'trash') roots.push({ target: t, root: path.join(home, '.Trash'), skipNames: new Set(), activeLogs: false });
    else if (t === 'user-caches') roots.push({ target: t, root: path.join(home, 'Library', 'Caches'), skipNames: new Set(), activeLogs: false });
    else if (t === 'chrome-user-cache') {
      const chromeRoot = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome');
      let names = [];
      try { names = await fsp.readdir(chromeRoot, { withFileTypes: true }); } catch { /* ignore */ }
      for (const ent of names) {
        if (!ent.isDirectory()) continue;
        if (!/^(Default|Profile \d+|Guest Profile)$/.test(ent.name)) continue;
        for (const sub of ['Cache', 'Code Cache', 'GPUCache', 'Service Worker/CacheStorage']) {
          const p = path.join(chromeRoot, ent.name, sub);
          if (fs.existsSync(p)) roots.push({ target: t, root: p, skipNames: new Set(), activeLogs: false, cacheRoot: true });
        }
      }
    }
    else if (t === 'chrome-cache') {
      const profiles = path.join(ops, 'profiles');
      let names = [];
      try { names = await fsp.readdir(profiles, { withFileTypes: true }); } catch { /* ignore */ }
      for (const ent of names) {
        if (!ent.isDirectory()) continue;
        const def = path.join(profiles, ent.name, 'Default');
        for (const sub of ['Cache', 'Code Cache', 'GPUCache']) {
          const p = path.join(def, sub);
          if (fs.existsSync(p)) roots.push({ target: t, root: p, skipNames: new Set(), activeLogs: false, cacheRoot: true });
        }
      }
    }
  }
  return roots;
}

async function collectOldFiles(rootInfo, cutoffMs, maxFiles, state) {
  const out = { files: [], bytes: 0, capped: false };
  async function walk(dir, isRoot = false) {
    if (state.files.length >= maxFiles) { out.capped = true; return; }
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (state.files.length >= maxFiles) { out.capped = true; return; }
      const full = path.join(dir, ent.name);
      if (isRoot && rootInfo.skipNames?.has(ent.name)) continue;
      try {
        const st = await fsp.lstat(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          await walk(full, false);
        } else if (st.isFile()) {
          // Cache directories (browser cache) are only cleaned when old enough too.
          if (st.mtimeMs < cutoffMs) {
            out.files.push({ path: full, bytes: st.size, mtimeMs: st.mtimeMs });
            out.bytes += st.size;
            state.files.push({ path: full, bytes: st.size, target: rootInfo.target });
          }
        }
      } catch { /* ignore unreadable entries */ }
    }
  }
  if (fs.existsSync(rootInfo.root)) await walk(rootInfo.root, true);
  return out;
}

async function cleanupFiles(filePaths, ctx) {
  let deletedFiles = 0;
  let deletedBytes = 0;
  const errors = [];
  for (const item of filePaths) {
    try {
      ctx.signal?.throwIfAborted?.();
      const st = await fsp.lstat(item.path);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      await fsp.unlink(item.path);
      deletedFiles += 1;
      deletedBytes += Number(item.bytes) || 0;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      errors.push(`${item.path}: ${errMsg(error)}`);
    }
  }
  return { deletedFiles, deletedBytes, errors };
}

async function pruneEmptyDirs(root) {
  let removed = 0;
  async function walk(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return false; }
    let hasContent = false;
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      try {
        const st = await fsp.lstat(full);
        if (st.isSymbolicLink()) { hasContent = true; continue; }
        if (st.isDirectory()) {
          const childHas = await walk(full);
          if (childHas) hasContent = true;
          else { try { await fsp.rmdir(full); removed += 1; } catch { hasContent = true; } }
        } else hasContent = true;
      } catch { hasContent = true; }
    }
    return hasContent;
  }
  if (fs.existsSync(root)) await walk(root);
  return removed;
}

export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  const opts = normalizeParams(params, sdk);
  const home = os.homedir();
  const ops = opsHome();
  const diskBefore = diskInfo(home);
  log(ctx, 'info', `system.disk action=${opts.action} dryRun=${opts.dryRun} minAgeDays=${opts.minAgeDays} targets=${opts.targets.join(',')}`);

  progress(ctx, 10, '扫描目录占用');
  const dirs = [];
  for (const [label, p] of [
    ['ops-artifacts', path.join(ops, 'artifacts')],
    ['ops-profiles', path.join(ops, 'profiles')],
    ['ops-logs', path.join(ops, 'logs')],
    ['home-library', path.join(home, 'Library')],
    ['home-library-caches', path.join(home, 'Library', 'Caches')],
    ['chrome-user-data', path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')],
    ['home-trash', path.join(home, '.Trash')],
    ['home-documents', path.join(home, 'Documents')],
    ['home-downloads', path.join(home, 'Downloads')],
    ['home-desktop', path.join(home, 'Desktop')],
    ['home-movies', path.join(home, 'Movies')],
    ['ops-sidecar', path.join(home, 'ops-sidecar')],
  ]) {
    if (fs.existsSync(p)) {
      const sz = await dirSize(p);
      dirs.push({ name: label, path: p, mb: round1(sz.bytes / 1048576), files: sz.files });
    }
  }
  dirs.sort((a, b) => b.mb - a.mb);

  if (opts.action === 'status' || opts.dryRun) {
    progress(ctx, 50, '统计候选旧文件');
    const cutoffMs = Date.now() - opts.minAgeDays * 86400000;
    const roots = await targetRoots(opts.targets, home);
    const state = { files: [] };
    let bytes = 0;
    let capped = false;
    for (const r of roots) {
      const res = await collectOldFiles(r, cutoffMs, opts.maxFiles - state.files.length, state);
      bytes += res.bytes;
      if (res.capped) capped = true;
    }
    const sample = state.files.slice(0, 20).map((f) => f.path);
    const result = {
      action: opts.action,
      dryRun: opts.dryRun,
      minAgeDays: opts.minAgeDays,
      targets: opts.targets,
      disk: diskInfo(home),
      dirs,
      candidates: { count: state.files.length, bytes, mb: round1(bytes / 1048576), capped },
      deleted: { files: 0, bytes: 0, mb: 0 },
      sample,
    };
    progress(ctx, 100, '完成');
    return result;
  }

  // cleanup + dryRun=false
  progress(ctx, 40, '收集并删除旧文件');
  const cutoffMs = Date.now() - opts.minAgeDays * 86400000;
  const roots = await targetRoots(opts.targets, home);
  const state = { files: [] };
  let candidateBytes = 0;
  let capped = false;
  for (const r of roots) {
    const res = await collectOldFiles(r, cutoffMs, opts.maxFiles - state.files.length, state);
    candidateBytes += res.bytes;
    if (res.capped) capped = true;
  }
  const del = await cleanupFiles(state.files, ctx);
  let prunedDirs = 0;
  if (opts.targets.includes('artifacts')) prunedDirs = await pruneEmptyDirs(path.join(ops, 'artifacts'));
  const diskAfter = diskInfo(home);
  const result = {
    action: opts.action,
    dryRun: false,
    minAgeDays: opts.minAgeDays,
    targets: opts.targets,
    disk: diskAfter,
    diskBefore,
    dirs,
    candidates: { count: state.files.length, bytes: candidateBytes, mb: round1(candidateBytes / 1048576), capped },
    deleted: { files: del.deletedFiles, bytes: del.deletedBytes, mb: round1(del.deletedBytes / 1048576) },
    prunedEmptyDirs: prunedDirs,
    errors: del.errors.slice(0, 20),
  };
  progress(ctx, 100, '清理完成');
  return result;
}
