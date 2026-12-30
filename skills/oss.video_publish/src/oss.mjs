// OSS 阿里云对象存储（标准库签名，无第三方 SDK）+ 日期归档/文案查找纯函数。
// 配置从 $OPS_HOME/secrets/oss-sinoautocars.json 读取（600 权限，不进仓库）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm']);
export const TEXT_EXTS = new Set(['.txt', '.md', '.json']);
export const ALL_PLATFORMS = ['facebook', 'tiktok', 'instagram', 'youtube'];

const DATE_RE = /(20\d{2})[-_/.]?(0[1-9]|1[0-2])[-_/.]?(0[1-9]|[12]\d|3[01])/;
const TZ_OFFSET_MIN = 8 * 60; // Asia/Shanghai，固定 +08:00（无夏令时）

export function opsHomeDir() {
  return process.env.OPS_HOME && process.env.OPS_HOME.trim() !== ''
    ? process.env.OPS_HOME.trim()
    : path.join(os.homedir(), '.ops');
}

export function loadOssConfig(env = process.env) {
  const p = env.OSS_SINO_CONFIG || path.join(opsHomeDir(), 'secrets', 'oss-sinoautocars.json');
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const required = ['endpoint', 'bucket', 'prefix', 'accessKeyId', 'accessKeySecret'];
  for (const k of required) {
    if (!raw[k]) throw new Error(`OSS 配置缺少 ${k}（${p}）`);
  }
  return {
    downloadRoot: path.join(os.homedir(), 'work_saas', 'oss-downloads', 'sinoautocars'),
    stateDir: path.join(opsHomeDir(), 'state', 'oss-video-publish'),
    accounts: {
      facebook: 'facebook-main',
      tiktok: 'tiktok-main',
      instagram: 'instagram-main',
      youtube: 'youtube-main',
    },
    ...raw,
  };
}

export function shanghaiDate(d = new Date()) {
  // 返回上海时区 YYYY-MM-DD
  const t = new Date(d.getTime() + TZ_OFFSET_MIN * 60 * 1000);
  return t.toISOString().slice(0, 10);
}

export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

export function resolveDateArg(value, now = new Date()) {
  const today = shanghaiDate(now);
  if (!value || value === 'yesterday') return addDays(today, -1);
  if (value === 'today') return today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
    throw new Error(`date 必须是 YYYY-MM-DD / today / yesterday，收到 ${JSON.stringify(value)}`);
  }
  return value;
}

/** 对象所属日期：key 里的日期优先，否则 LastModified 转上海日期。 */
export function objectDate(obj) {
  const m = DATE_RE.exec(obj.key || '');
  if (m) {
    const date = `${m[1]}-${m[2]}-${m[3]}`;
    const dt = new Date(`${date}T00:00:00Z`);
    if (!Number.isNaN(dt.getTime())) return date;
  }
  const lm = obj.lastModified ? new Date(obj.lastModified) : null;
  if (lm && !Number.isNaN(lm.getTime())) return shanghaiDate(lm);
  return 'unknown';
}

export function isRelevantObject(key) {
  const ext = path.extname(key).toLowerCase();
  return VIDEO_EXTS.has(ext) || TEXT_EXTS.has(ext);
}

/** 本地目标路径：<root>/<day>/<rel 去掉前缀与重复日期段> */
export function localPathFor(root, day, key, prefix) {
  let rel = key.startsWith(prefix) ? key.slice(prefix.length) : key;
  const parts = rel.split('/').filter(Boolean);
  if (parts.length && objectDate({ key: parts[0] }) === day) parts.shift();
  if (!parts.length) parts.push(path.basename(key) || 'unnamed');
  return path.join(root, day, ...parts);
}

export function extractCode(text) {
  if (!text) return null;
  const clean = String(text).replace(/\u00a0/g, ' ');
  const near = clean.match(/(?:验证码|代码|安全码|code|verification code|security code|login code|G-?\d+)[^\d]{0,40}(\d{4,8})/i);
  if (near) return near[1];
  const six = clean.match(/(?<!\d)(\d{6})(?!\d)/);
  if (six) return six[1];
  const other = clean.match(/(?<!\d)(\d{4,8})(?!\d)/);
  if (other) return other[1];
  const alnum = clean.match(/(?<![A-Za-z0-9])(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{6,8}(?![A-Za-z0-9])/);
  return alnum ? alnum[0] : null;
}

export async function findCaption(videoPath, override = '') {
  if (override && override.trim()) return override.trim();
  const d = path.dirname(videoPath);
  const stem = path.basename(videoPath, path.extname(videoPath));
  // 1) captions.json
  const cj = path.join(d, 'captions.json');
  if (fs.existsSync(cj)) {
    try {
      const data = JSON.parse(await fsp.readFile(cj, 'utf8'));
      for (const k of [path.basename(videoPath), stem]) {
        if (data && typeof data === 'object' && data[k]) return String(data[k]).trim();
      }
    } catch { /* ignore */ }
  }
  // 2) 同名文案文件
  for (const ext of ['.txt', '.caption.txt', '.caption', '.md']) {
    const p = path.join(d, stem + ext);
    if (fs.existsSync(p)) {
      const txt = (await fsp.readFile(p, 'utf8')).replace(/^\ufeff/, '').trim();
      if (txt) return txt;
    }
  }
  // 3) 目录级 caption.txt
  const cp = path.join(d, 'caption.txt');
  if (fs.existsSync(cp)) {
    const txt = (await fsp.readFile(cp, 'utf8')).replace(/^\ufeff/, '').trim();
    if (txt) return txt;
  }
  // 4) 文件名兜底
  return stem.replace(/[_\s]+/g, ' ').trim();
}

// ── OSS REST ────────────────────────────────────────────────────────────────
export class OssClient {
  constructor(config) {
    this.config = config;
    this.endpoint = new URL(config.endpoint);
    this.bucket = config.bucket;
    this.ak = config.accessKeyId;
    this.sk = config.accessKeySecret;
    this.host = `${config.bucket}.${this.endpoint.hostname}`;
  }

  sign(method, key, date) {
    const resource = `/${this.bucket}/${key}`;
    const sts = `${method}\n\n\n${date}\n${resource}`;
    const sig = crypto.createHmac('sha1', this.sk).update(sts, 'utf8').digest('base64');
    return `OSS ${this.ak}:${sig}`;
  }

  async request(method, key = '', query = {}) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    const encodedKey = key ? key.split('/').map(encodeURIComponent).join('/') : '';
    const url = `${this.endpoint.protocol}//${this.host}/${encodedKey}${qs ? `?${qs}` : ''}`;
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const date = new Date().toUTCString();
      try {
        const res = await fetch(url, {
          method,
          headers: { Date: date, Authorization: this.sign(method, key, date) },
          signal: AbortSignal.timeout(120000),
        });
        if (res.ok) return res;
        const body = await res.text().catch(() => '');
        if (res.status === 403) throw new Error(`OSS 403（检查 AccessKey/权限）: ${body.slice(0, 200)}`);
        if (res.status === 404) throw new Error(`OSS 404: ${key}`);
        lastErr = new Error(`OSS HTTP ${res.status}: ${body.slice(0, 200)}`);
        if (res.status < 500) throw lastErr;
      } catch (e) {
        lastErr = e;
        if (/403|404/.test(String(e.message))) throw e;
      }
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    throw lastErr;
  }

  async listAll(prefix) {
    const out = [];
    let marker = '';
    for (;;) {
      const res = await this.request('GET', '', { prefix, marker, 'max-keys': 1000 });
      const xml = await res.text();
      const contents = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => m[1]);
      for (const c of contents) {
        const get = (tag) => (c.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1] || '';
        out.push({
          key: decodeXml(get('Key')),
          size: Number(get('Size') || 0),
          etag: get('ETag').replace(/&quot;|"/g, ''),
          lastModified: get('LastModified'),
        });
      }
      const truncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml);
      if (!truncated) break;
      marker = decodeXml((xml.match(/<NextMarker>([\s\S]*?)<\/NextMarker>/) || [])[1] || out[out.length - 1]?.key || '');
      if (!marker) break;
    }
    return out;
  }

  async download(key, dest) {
    const res = await this.request('GET', key);
    const tmp = `${dest}.part`;
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const buf = Buffer.from(await res.arrayBuffer());
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, dest);
    return buf.length;
  }
}

function decodeXml(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
