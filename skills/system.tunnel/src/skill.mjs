// skill: system.tunnel@0.1.3
//
// 在 macOS 终端上维护到中转服务器的反向 SSH 隧道（launchd LaunchAgent 常驻）。
//   status     查看隧道/密钥/本机 22 端口状态
//   ensure_key 生成 ~/.ops/relay/id_ed25519（已存在则复用）并返回公钥
//   open       写 LaunchAgent plist 并 bootstrap，把本机 22 反向映射到中转机 127.0.0.1:<relayPort>
//   close      bootout 并移除 plist
//
// 只操作 ~/.ops/relay 与 ~/Library/LaunchAgents 固定路径；用 execFile 参数数组，不拼 shell。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

export const id = 'system.tunnel';
export const version = '0.1.3';

const DEFAULT_LABEL = 'com.sinoautocars.ops.relay';
const DEFAULT_WS_URL = 'wss://automation.17ued.top/ssh-relay';
const SSH_BIN = '/usr/bin/ssh';
const KEYGEN_BIN = '/usr/bin/ssh-keygen';
const LAUNCHCTL_BIN = '/bin/launchctl';

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}
function progress(ctx, pct, note) {
  try { ctx.progress(pct, note); } catch { /* ignore */ }
}
function errMsg(e) {
  if (!e) return '';
  const stderr = e.stderr ? String(e.stderr).trim() : '';
  return stderr || (e.message ? String(e.message) : String(e));
}
function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function normalizeParams(raw, sdk) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const action = String(input.action ?? 'status').trim().toLowerCase();
  if (!['status', 'ensure_key', 'open', 'close', 'diagnose'].includes(action)) {
    throw new sdk.SkillError('invalid_params', 'action 只能是 status / ensure_key / open / close / diagnose');
  }
  const remoteHost = String(input.remoteHost ?? '13.212.51.221').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(remoteHost)) {
    throw new sdk.SkillError('invalid_params', 'remoteHost 不合法');
  }
  const remoteUser = String(input.remoteUser ?? 'opsrelay').trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(remoteUser)) {
    throw new sdk.SkillError('invalid_params', 'remoteUser 不合法');
  }
  const remotePort = clampPort(input.remotePort, 22, 'remotePort', sdk);
  const relayPort = clampPort(input.relayPort, 2222, 'relayPort', sdk);
  const label = String(input.label ?? DEFAULT_LABEL).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,80}$/.test(label)) {
    throw new sdk.SkillError('invalid_params', 'label 不合法');
  }
  const transport = String(input.transport ?? 'ws').trim().toLowerCase();
  if (!['ws', 'ssh'].includes(transport)) {
    throw new sdk.SkillError('invalid_params', 'transport 只能是 ws 或 ssh');
  }
  const wsUrl = String(input.wsUrl ?? DEFAULT_WS_URL).trim();
  if (!/^wss?:\/\/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$/.test(wsUrl)) {
    throw new sdk.SkillError('invalid_params', 'wsUrl 不合法');
  }
  const wsToken = typeof input.wsToken === 'string' ? input.wsToken.trim() : '';
  return { action, remoteHost, remoteUser, remotePort, relayPort, label, transport, wsUrl, wsToken };
}
function clampPort(value, fallback, name, sdk) {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new sdk.SkillError('invalid_params', `${name} 必须是 1–65535 的端口`);
  }
  return n;
}

function relayDir() { return path.join(os.homedir(), '.ops', 'relay'); }
function keyPaths() {
  const dir = relayDir();
  return { private: path.join(dir, 'id_ed25519'), public: path.join(dir, 'id_ed25519.pub'), knownHosts: path.join(dir, 'known_hosts') };
}
function plistPath(label) { return path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`); }
function wsClientPath() { return path.join(relayDir(), 'ws-client.mjs'); }
function wsTokenPath() { return path.join(relayDir(), 'ws.token'); }
function domain() { return `gui/${process.getuid()}`; }

function localSshOpen() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: 22 });
    const timer = setTimeout(() => { sock.destroy(); resolve(false); }, 800);
    sock.once('connect', () => { clearTimeout(timer); sock.destroy(); resolve(true); });
    sock.once('error', () => { clearTimeout(timer); sock.destroy(); resolve(false); });
  });
}

function launchctl(args) {
  try {
    const out = execFileSync(LAUNCHCTL_BIN, args, { timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out: out || '' };
  } catch (error) {
    return { ok: false, error: errMsg(error) };
  }
}

function isLoaded(label) {
  const res = launchctl(['print', `${domain()}/${label}`]);
  if (!res.ok) return false;
  return /\bstate\s*=\s*running\b/.test(res.out) || /\bpid\s*=/.test(res.out);
}

function readPublicKey(pubPath) {
  try { return fs.readFileSync(pubPath, 'utf8').trim(); } catch { return null; }
}

const WS_CLIENT_SOURCE = `import fs from 'node:fs';
import net from 'node:net';

const [wsUrl, tokenPath] = process.argv.slice(2);
const token = fs.readFileSync(tokenPath, 'utf8').trim();
const streams = new Map();
let ws = null;

function send(obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch { /* ignore */ }
  }
}

function openLocal(id) {
  const key = String(id);
  const entry = { sock: net.connect({ host: '127.0.0.1', port: 22 }), pending: [], ready: false };
  streams.set(key, entry);
  entry.sock.on('connect', () => {
    entry.ready = true;
    for (const buf of entry.pending) entry.sock.write(buf);
    entry.pending = [];
  });
  entry.sock.on('data', (d) => send({ t: 'data', id: key, d: d.toString('base64') }));
  entry.sock.on('close', () => {
    if (streams.get(key) === entry) { streams.delete(key); send({ t: 'close', id: key }); }
  });
  entry.sock.on('error', () => { entry.sock.destroy(); });
}

function connect() {
  ws = new WebSocket(wsUrl);
  ws.addEventListener('open', () => send({ t: 'auth', token }));
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'ping') { send({ t: 'pong' }); return; }
    if (msg.t === 'open') { openLocal(msg.id); return; }
    if (msg.t === 'data') {
      const entry = streams.get(String(msg.id));
      if (!entry) return;
      const buf = Buffer.from(msg.d, 'base64');
      if (entry.ready) entry.sock.write(buf); else entry.pending.push(buf);
      return;
    }
    if (msg.t === 'close') {
      const key = String(msg.id);
      const entry = streams.get(key);
      if (entry) { try { entry.sock.destroy(); } catch { /* ignore */ } streams.delete(key); }
    }
  });
  ws.addEventListener('close', () => {
    for (const entry of streams.values()) { try { entry.sock.destroy(); } catch { /* ignore */ } }
    streams.clear();
    setTimeout(connect, 5000);
  });
  ws.addEventListener('error', () => {});
}

connect();
`;

function readLogTail(logPath, maxChars = 2500) {
  try {
    const text = fs.readFileSync(logPath, 'utf8');
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch {
    return null;
  }
}

function launchctlStatus(label) {
  const res = launchctl(['print', `${domain()}/${label}`]);
  if (!res.ok) return { loaded: false, running: false, error: res.error };
  const running = /\bstate\s*=\s*running\b/.test(res.out) || /\bpid\s*=/.test(res.out);
  const stateLine = (res.out.split('\n').find((l) => /\bstate\s*=/.test(l)) || '').trim();
  return { loaded: true, running, state: stateLine };
}

function buildPlist({ label, keyPath, knownHosts, remoteUser, remoteHost, remotePort, relayPort, logPath }) {
  const args = [
    SSH_BIN,
    '-N',
    '-i', keyPath,
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', `UserKnownHostsFile=${knownHosts}`,
    '-R', `127.0.0.1:${relayPort}:127.0.0.1:22`,
    '-p', String(remotePort),
    `${remoteUser}@${remoteHost}`,
  ];
  const argXml = args.map((a) => `        <string>${xmlEscape(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${xmlEscape(label)}</string>
    <key>ProgramArguments</key>
    <array>
${argXml}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>15</integer>
    <key>StandardOutPath</key>
    <string>${xmlEscape(logPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

async function ensureKey(ctx, sdk) {
  const kp = keyPaths();
  await fsp.mkdir(relayDir(), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(kp.private)) {
    try {
      execFileSync(KEYGEN_BIN, ['-q', '-t', 'ed25519', '-N', '', '-C', `ops-relay@${os.hostname()}`, '-f', kp.private], {
        timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      log(ctx, 'info', `generated relay key at ${kp.private}`);
    } catch (error) {
      throw new sdk.SkillError('keygen_failed', `ssh-keygen 失败: ${errMsg(error)}`);
    }
  }
  try { await fsp.chmod(kp.private, 0o600); } catch { /* ignore */ }
  return readPublicKey(kp.public);
}

export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  const opts = normalizeParams(params, sdk);
  const kp = keyPaths();
  const plist = plistPath(opts.label);
  const logDir = path.join(os.homedir(), '.ops', 'logs');
  const logPath = path.join(logDir, 'relay-tunnel.log');
  log(ctx, 'info', `system.tunnel action=${opts.action} remote=${opts.remoteUser}@${opts.remoteHost}:${opts.remotePort} relayPort=${opts.relayPort}`);

  if (opts.action === 'status') {
    const st = launchctlStatus(opts.label);
    let mode = null;
    try { mode = fs.readFileSync(plist, 'utf8').includes('ws-client.mjs') ? 'ws' : 'ssh'; } catch { mode = null; }
    return {
      action: 'status',
      mode,
      transport: opts.transport,
      wsUrl: opts.wsUrl,
      running: st.running,
      loaded: st.loaded,
      launchctlState: st.state ?? null,
      launchctlError: st.error ?? null,
      keyExists: fs.existsSync(kp.private),
      publicKey: readPublicKey(kp.public),
      plistPath: plist,
      plistExists: fs.existsSync(plist),
      localSshOpen: await localSshOpen(),
      logPath,
      logTail: readLogTail(logPath),
      remoteHost: opts.remoteHost,
      remotePort: opts.remotePort,
      relayPort: opts.relayPort,
    };
  }

  if (opts.action === 'diagnose') {
    if (!fs.existsSync(kp.private)) {
      throw new sdk.SkillError('key_missing', '隧道密钥不存在，请先执行 ensure_key');
    }
    if (process.platform !== 'darwin' && !fs.existsSync(SSH_BIN)) {
      throw new sdk.SkillError('ssh_missing', '找不到 /usr/bin/ssh');
    }
    const args = [
      '-v', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', `UserKnownHostsFile=${kp.knownHosts}`,
      '-i', kp.private, '-p', String(opts.remotePort),
      `${opts.remoteUser}@${opts.remoteHost}`, 'true',
    ];
    const res = spawnSync(SSH_BIN, args, { timeout: 15000, encoding: 'utf8' });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    return {
      action: 'diagnose',
      running: isLoaded(opts.label),
      keyExists: true,
      localSshOpen: await localSshOpen(),
      sshStatus: res.status,
      sshSignal: res.signal ?? null,
      sshOutputTail: out.slice(-3000),
    };
  }

  if (opts.action === 'ensure_key') {
    const publicKey = await ensureKey(ctx, sdk);
    return {
      action: 'ensure_key',
      running: isLoaded(opts.label),
      keyExists: true,
      publicKey,
      plistPath: plist,
      localSshOpen: await localSshOpen(),
    };
  }

  if (process.platform !== 'darwin') {
    throw new sdk.SkillError('unsupported_os', `system.tunnel 只支持 macOS，当前 ${process.platform}`);
  }

  if (opts.action === 'open') {
    if (!fs.existsSync(SSH_BIN)) throw new sdk.SkillError('ssh_missing', '找不到 /usr/bin/ssh');
    await fsp.mkdir(path.dirname(plist), { recursive: true });
    await fsp.mkdir(logDir, { recursive: true });
    if (opts.transport === 'ws') {
      let token = opts.wsToken;
      if (!token && fs.existsSync(wsTokenPath())) token = fs.readFileSync(wsTokenPath(), 'utf8').trim();
      if (!token) throw new sdk.SkillError('missing_token', 'WebSocket 中继需要 wsToken（由服务端注入或已有 ws.token）');
      await fsp.mkdir(relayDir(), { recursive: true, mode: 0o700 });
      await fsp.writeFile(wsClientPath(), WS_CLIENT_SOURCE, { mode: 0o700 });
      await fsp.writeFile(wsTokenPath(), `${token}\n`, { mode: 0o600 });
      const args = [
        process.execPath,
        wsClientPath(),
        opts.wsUrl,
        wsTokenPath(),
      ];
      const argXml = args.map((a) => `        <string>${xmlEscape(a)}</string>`).join('\n');
      const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${xmlEscape(opts.label)}</string>
    <key>ProgramArguments</key>
    <array>
${argXml}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    <string>${xmlEscape(logPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
      await fsp.writeFile(plist, content, { mode: 0o644 });
      launchctl(['bootout', `${domain()}/${opts.label}`]);
      const res = launchctl(['bootstrap', domain(), plist]);
      if (!res.ok) throw new sdk.SkillError('bootstrap_failed', `launchctl bootstrap 失败: ${res.error}`);
      await new Promise((r) => setTimeout(r, 2500));
      return {
        action: 'open',
        mode: 'ws',
        wsUrl: opts.wsUrl,
        running: isLoaded(opts.label),
        keyExists: fs.existsSync(kp.private),
        plistPath: plist,
        localSshOpen: await localSshOpen(),
        logPath,
        logTail: readLogTail(logPath),
        launchctl: launchctlStatus(opts.label),
      };
    }
    if (!fs.existsSync(kp.private)) {
      throw new sdk.SkillError('key_missing', '隧道密钥不存在，请先执行 action=ensure_key 并把公钥加到中转机');
    }
    const content = buildPlist({
      label: opts.label,
      keyPath: kp.private,
      knownHosts: kp.knownHosts,
      remoteUser: opts.remoteUser,
      remoteHost: opts.remoteHost,
      remotePort: opts.remotePort,
      relayPort: opts.relayPort,
      logPath,
    });
    await fsp.writeFile(plist, content, { mode: 0o644 });
    launchctl(['bootout', `${domain()}/${opts.label}`]);
    const res = launchctl(['bootstrap', domain(), plist]);
    if (!res.ok) {
      throw new sdk.SkillError('bootstrap_failed', `launchctl bootstrap 失败: ${res.error}`);
    }
    await new Promise((r) => setTimeout(r, 2500));
    return {
      action: 'open',
      mode: 'ssh',
      running: isLoaded(opts.label),
      keyExists: true,
      plistPath: plist,
      localSshOpen: await localSshOpen(),
      logPath,
      logTail: readLogTail(logPath),
      launchctl: launchctlStatus(opts.label),
    };
  }

  // close
  launchctl(['bootout', `${domain()}/${opts.label}`]);
  try { await fsp.unlink(plist); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 1000));
  return {
    action: 'close',
    mode: null,
    running: isLoaded(opts.label),
    keyExists: fs.existsSync(kp.private),
    plistPath: plist,
    localSshOpen: await localSshOpen(),
  };
}
