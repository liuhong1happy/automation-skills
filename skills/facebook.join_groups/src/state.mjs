// Trusted quota/dedup state for facebook.join_groups.
// (Same format/locking as facebook.grow; the file name includes the skill id.)
//
// State lives under the runner-injected `artifactDir` tree:
//   $OPS_HOME/artifacts/<taskId>/<runId>  (artifactDir)
//   $OPS_HOME/artifacts/state/<accountRef>/<skillId>.json
//
// Task params may not choose the path. All reads/writes use O_NOFOLLOW,
// realpath containment and regular-file checks, and the whole load-run-save
// section is guarded by an exclusive lock file so concurrent runs cannot both
// consume the same quota.

import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

// Longer than the largest skill timeout (30 min) so a live long run is never
// mistaken for a stale lock. PID liveness is checked before mtime anyway.
export const STATE_LOCK_TIMEOUT_MS = 8000;
export const STATE_LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const LOCK_RETRY_MS = 100;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,160}$/;

// Known limits:
// - O_CREAT|O_EXCL + PID-liveness is not atomic with PID reuse: a recycled
//   PID that is alive but unrelated can delay acquisition until the timeout.
//   A dead PID is reclaimed immediately, and PID-less locks use a 2h mtime
//   threshold.
// - Lock-busy / timeout surfaces as error.code = "state_lock_timeout"; skills
//   map it to the business code "artifact_write_failed".

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    // EPERM means the process exists but belongs to another user.
    if (error?.code === 'EPERM') return true;
    return null;
  }
}

async function readLockPid(lock) {
  try {
    const text = await readFile(lock, 'utf8');
    const pid = Number(text.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function nofollowFlag() {
  return typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Derive the state directory from the runner-provided artifact directory.
 * The runner always injects `<ops>/artifacts/<taskId>/<runId>`; we place state
 * at `<ops>/artifacts/state` so it survives later runs of the same task.
 * Any other shape falls back to `<artifactDir>/state` and is reported as
 * per-run only.
 */
export function deriveStateDir(artifactDir) {
  if (typeof artifactDir !== 'string' || artifactDir.trim() === ''
    || !path.isAbsolute(artifactDir)) {
    return {
      dir: null,
      scope: 'per_run',
      warning: 'no runner artifactDir: quota enforced for this run only',
    };
  }
  const runDir = path.resolve(artifactDir);
  const taskDir = path.dirname(runDir);
  const artifactsRoot = path.dirname(taskDir);
  if (path.basename(artifactsRoot) === 'artifacts') {
    return { dir: path.join(artifactsRoot, 'state'), scope: 'server', warning: null };
  }
  return {
    dir: path.join(runDir, 'state'),
    scope: 'per_run',
    warning: 'artifactDir is not runner-shaped: quota enforced for this run only',
  };
}

export function stateFileName(skillId, accountRef, suffix = 'state') {
  if (!SAFE_NAME.test(skillId) || !SAFE_NAME.test(accountRef)) {
    throw new Error('unsafe state file name component');
  }
  return `${skillId}.${accountRef}.${suffix}.json`;
}

async function ensureStateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`state dir must be a real directory: ${dir}`);
  }
  return realpath(dir);
}

async function assertContained(realDir, file) {
  const resolved = path.resolve(file);
  if (resolved !== path.join(realDir, path.basename(resolved))) {
    throw new Error('state file escapes the state directory');
  }
  return resolved;
}

export async function readStateFile(stateDir, fileName, { normalize } = {}) {
  const realDir = await ensureStateDir(stateDir);
  const file = await assertContained(realDir, path.join(realDir, fileName));
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('state path must be a regular file');
  }
  const realFile = await realpath(file);
  if (realFile !== file) throw new Error('state file must not be a symlink');
  const handle = await open(file, fsConstants.O_RDONLY | nofollowFlag());
  try {
    const text = await handle.readFile('utf8');
    if (typeof normalize === 'function') return normalize(JSON.parse(text));
    return JSON.parse(text);
  } finally {
    await handle.close();
  }
}

async function writeStateFileUnlocked(stateDir, fileName, value, realDir) {
  const file = await assertContained(realDir, path.join(realDir, fileName));
  const tmpName = `${fileName}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const tmp = path.join(realDir, tmpName);
  if (path.dirname(tmp) !== realDir) throw new Error('temporary state file escapes the state directory');
  const handle = await open(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | nofollowFlag(), 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync().catch(() => {});
  } finally {
    await handle.close();
  }
  await rename(tmp, file);
}

async function acquireLock(realDir, lockName, timeoutMs = STATE_LOCK_TIMEOUT_MS) {
  const lock = path.join(realDir, lockName);
  if (path.dirname(lock) !== realDir) throw new Error('lock file escapes the state directory');
  const start = Date.now();
  for (;;) {
    try {
      const handle = await open(
        lock,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | nofollowFlag(),
        0o600,
      );
      await handle.writeFile(String(process.pid), 'utf8').catch(() => {});
      return { handle, lock };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // A lock whose PID is still alive is never removed, regardless of age.
      const pid = await readLockPid(lock);
      const alive = pid === null ? null : isPidAlive(pid);
      let stale = false;
      if (alive === false) {
        stale = true;
      } else if (alive === null) {
        // Unknown/PID-less lock: fall back to a generously long mtime threshold.
        try {
          const info = await stat(lock);
          stale = Date.now() - info.mtimeMs > STATE_LOCK_STALE_MS;
        } catch {
          continue;
        }
      }
      if (stale) {
        await unlink(lock).catch(() => {});
        continue;
      }
      if (Date.now() - start > timeoutMs) {
        const timeout = new Error('timed out waiting for the state lock');
        timeout.code = 'state_lock_timeout';
        throw timeout;
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
}

/** Acquire the exclusive state lock and return its release handle. */
export async function lockState(stateDir, fileName, { timeoutMs } = {}) {
  const realDir = await ensureStateDir(stateDir);
  const lockName = `${fileName}.lock`;
  const { handle, lock } = await acquireLock(realDir, lockName, timeoutMs);
  return {
    realDir,
    async release() {
      await handle.close().catch(() => {});
      await unlink(lock).catch(() => {});
    },
  };
}

/**
 * Run `fn` while holding the exclusive state lock for this skill/account.
 * The lock is released in `finally`; caller exceptions propagate unchanged.
 */
export async function withStateLock(stateDir, fileName, fn) {
  const held = await lockState(stateDir, fileName);
  try {
    return await fn(held.realDir);
  } finally {
    await held.release();
  }
}

export async function writeStateFile(stateDir, fileName, value, realDir = null) {
  const dir = realDir ?? await ensureStateDir(stateDir);
  await writeStateFileUnlocked(stateDir, fileName, value, dir);
}
