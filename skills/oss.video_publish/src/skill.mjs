// skill: oss.video_publish@0.1.1
//
// 每天从 OSS（oss://yangboxi-static/sinoautocars/）按日期拉取视频和同名文案，
// 再调用已安装的 social.video_publish skill 发布到 Facebook Reels / TikTok /
// Instagram Reels / YouTube。
//
// - 默认 date=yesterday（配合每天 02:00 的定时任务拉昨天）；
// - 默认 dryRun=true（市场发布类 skill 约定）；定时任务 input 传 dryRun=false；
// - 已发布/结果未知的（video+platform）按 state 去重，不重复发；
// - post_unknown / need_human 立即停止，不自动重试。
// - OSS 凭证与账号映射在 $OPS_HOME/secrets/oss-sinoautocars.json（600，不进仓库）。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  ALL_PLATFORMS,
  OssClient,
  VIDEO_EXTS,
  findCaption,
  isRelevantObject,
  loadOssConfig,
  localPathFor,
  objectDate,
  opsHomeDir,
  readJson,
  resolveDateArg,
  writeJson,
} from './oss.mjs';

export const id = 'oss.video_publish';
export const version = '0.1.1';

const PLATFORM_MAP = {
  facebook: 'facebook_reels',
  tiktok: 'tiktok',
  instagram: 'instagram_reels',
  youtube: 'youtube',
};
const SOCIAL_SKILL_ID = 'social.video_publish';

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}
function progress(ctx, pct, note) {
  try { ctx.progress(pct, note); } catch { /* ignore */ }
}

function normalizeParams(params) {
  const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  let date = p.date === undefined || p.date === null || p.date === '' ? 'yesterday' : String(p.date);
  if (date === 'today' || date === 'yesterday') {
    date = resolveDateArg(date);
  } else if (date instanceof Date) {
    date = resolveDateArg(String(date));
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('date 必须是 YYYY-MM-DD / today / yesterday');
  }
  const rawPlatforms = p.platforms === undefined || p.platforms === null || p.platforms === '' || p.platforms === 'all'
    ? ALL_PLATFORMS
    : (Array.isArray(p.platforms) ? p.platforms : String(p.platforms).split(','))
      .map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  const platforms = [...new Set(rawPlatforms)];
  for (const pl of platforms) {
    if (!ALL_PLATFORMS.includes(pl)) throw new Error(`未知平台: ${pl}（可选 ${ALL_PLATFORMS.join('/')}）`);
  }
  const visibility = p.visibility === undefined || p.visibility === null ? 'public' : String(p.visibility);
  if (!['public', 'unlisted', 'private'].includes(visibility)) throw new Error('visibility 必须是 public/unlisted/private');
  return {
    date,
    platforms,
    dryRun: p.dryRun === undefined ? true : Boolean(p.dryRun),
    visibility,
    force: Boolean(p.force),
    caption: typeof p.caption === 'string' ? p.caption : '',
    timeoutPerUploadMs: Number(p.timeoutPerUploadMs || 480000),
  };
}

function compareVersion(a, b) {
  const pa = String(a).split('-')[0].split('.').map((x) => Number(x) || 0);
  const pb = String(b).split('-')[0].split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return String(a).localeCompare(String(b));
}

/** 找到并加载已安装的 social.video_publish（取最大版本）。 */
async function loadSocialVideoPublish() {
  const root = path.join(opsHomeDir(), 'skills', SOCIAL_SKILL_ID);
  let versions = [];
  try {
    versions = (await fsp.readdir(root, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => compareVersion(b, a));
  } catch (e) {
    throw new Error(`未安装 ${SOCIAL_SKILL_ID}（${root}）: ${e.message}`);
  }
  for (const v of versions) {
    const dir = path.join(root, v);
    let entry = 'src/skill.mjs';
    try {
      const m = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'));
      if (typeof m.entry === 'string' && m.entry) entry = m.entry;
    } catch { /* use default */ }
    const file = path.join(dir, entry);
    if (!fs.existsSync(file)) continue;
    const mod = await import(pathToFileURL(file).href);
    if (mod && mod.id === SOCIAL_SKILL_ID && typeof mod.execute === 'function') {
      return { version: v, execute: mod.execute };
    }
  }
  throw new Error(`无法加载 ${SOCIAL_SKILL_ID}（${root} 下没有有效包）`);
}

async function listVideoFiles(dir) {
  const out = [];
  async function walk(d) {
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (VIDEO_EXTS.has(path.extname(e.name).toLowerCase())) out.push(full);
    }
  }
  await walk(dir);
  out.sort();
  return out;
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (e) {
    throw new sdk.SkillError('invalid_params', e.message);
  }
  let config;
  try {
    config = loadOssConfig();
  } catch (e) {
    throw new sdk.SkillError('invalid_params', `读取 OSS 配置失败: ${e.message}`);
  }
  let social;
  try {
    social = await loadSocialVideoPublish();
  } catch (e) {
    throw new sdk.SkillError('unsupported_skill', e.message);
  }
  const root = config.downloadRoot;
  const dayDir = path.join(root, options.date);
  const stateDir = config.stateDir;
  const downloadsPath = path.join(stateDir, 'downloads.json');
  const publishedPath = path.join(stateDir, 'published.json');
  const downloads = readJson(downloadsPath, { objects: {} });
  const published = readJson(publishedPath, { videos: {} });
  if (!downloads.objects) downloads.objects = {};
  if (!published.videos) published.videos = {};

  const oldProxy = process.env.OPS_CHROME_PROXY;
  if (config.proxy && !process.env.OPS_CHROME_PROXY) process.env.OPS_CHROME_PROXY = config.proxy;

  const result = {
    date: options.date,
    dryRun: options.dryRun,
    platforms: options.platforms,
    downloaded: [],
    skipped: 0,
    videos: 0,
    results: [],
    stopped: null,
  };

  try {
    // 1) 列出 + 下载目标日期的新文件（视频 + 文案）
    progress(ctx, 5, 'listing OSS objects');
    const client = new OssClient(config);
    const all = await client.listAll(config.prefix);
    const targets = all.filter((o) => !o.key.endsWith('/') && isRelevantObject(o.key) && objectDate(o) === options.date);
    log(ctx, 'info', `OSS ${config.prefix} 日期 ${options.date}: ${targets.length} 个相关文件（总 ${all.length}）`);
    for (const o of targets) {
      if (signal?.aborted) throw new sdk.AbortError();
      const dest = localPathFor(root, options.date, o.key, config.prefix);
      const prev = downloads.objects[o.key];
      if (prev && prev.etag === o.etag && prev.size === o.size && fs.existsSync(dest)) {
        result.skipped += 1;
        continue;
      }
      const n = await client.download(o.key, dest);
      downloads.objects[o.key] = { etag: o.etag, size: o.size, path: dest, day: options.date, downloadedAt: new Date().toISOString() };
      writeJson(downloadsPath, downloads);
      const isVideo = VIDEO_EXTS.has(path.extname(dest).toLowerCase());
      result.downloaded.push({ key: o.key, path: dest, bytes: n, video: isVideo });
      log(ctx, 'info', `downloaded ${o.key} -> ${dest} (${n} bytes)${isVideo ? ' [video]' : ''}`);
    }

    // 2) 发布该日期目录下的视频（未发布/上次可重试失败才发）
    const videos = await listVideoFiles(dayDir);
    result.videos = videos.length;
    progress(ctx, 20, `publishing ${videos.length} video(s)`);
    const deadline = Date.now() + Math.max(60000, (Number(ctx.timeoutMs) || 1800000) - 60000);
    outer:
    for (const videoPath of videos) {
      const rel = path.relative(root, videoPath).split(path.sep).join('/');
      const rec = published.videos[rel] || (published.videos[rel] = {});
      const caption = await findCaption(videoPath, options.caption);
      for (const platform of options.platforms) {
        if (signal?.aborted) throw new sdk.AbortError();
        const prev = rec[platform];
        if (!options.force && prev && ['published', 'post_unknown', 'skipped_language'].includes(prev.status)) {
          result.results.push({ video: rel, platform, status: 'skipped', reason: prev.status });
          continue;
        }
        const sp = PLATFORM_MAP[platform];
        const accountRef = (config.accounts && config.accounts[platform]) || `${platform}-main`;
        const remaining = Math.max(30000, deadline - Date.now());
        const timeoutMs = Math.min(options.timeoutPerUploadMs, remaining);
        log(ctx, 'info', `publish ${rel} -> ${sp} (account=${accountRef}, dryRun=${options.dryRun})`);
        try {
          const r = await social.execute({
            params: {
              platform: sp,
              videoPath,
              caption,
              dryRun: options.dryRun,
              deleteVideoAfterPublish: false,
              timeoutMs,
              accountRef,
              ...(platform === 'youtube' ? { visibility: options.visibility } : {}),
            },
            ctx: {
              ...ctx,
              log(level, message) { log(ctx, level, `[${sp}] ${message}`); },
              progress(pct, note) { /* sub-skill progress is noise here */ },
            },
          });
          if (options.dryRun) {
            result.results.push({ video: rel, platform, status: 'dry_run', previewPath: r?.previewPath, postUrl: r?.postUrl });
          } else if (r && r.status === 'published') {
            rec[platform] = { status: 'published', postUrl: r.postUrl || null, verifiedBy: r.verifiedBy || null, at: new Date().toISOString() };
            writeJson(publishedPath, published);
            result.results.push({ video: rel, platform, status: 'published', postUrl: r.postUrl || null });
          } else {
            rec[platform] = { status: 'failed_retryable', message: `unexpected status: ${r?.status}`, at: new Date().toISOString() };
            writeJson(publishedPath, published);
            result.results.push({ video: rel, platform, status: 'failed_retryable' });
          }
        } catch (e) {
          if (e?.name === 'AbortError') throw e;
          const code = e?.code || 'post_failed';
          const now = new Date().toISOString();
          if (code === 'chinese_video_blocked') {
            rec[platform] = { status: 'skipped_language', code, message: e.message || String(e), at: now };
            writeJson(publishedPath, published);
            result.results.push({ video: rel, platform, status: 'skipped_language', code, message: e.message || String(e) });
            log(ctx, 'warn', `skipped (${code}): ${rel} ${e.message || e}`);
            continue;
          }
          if (code === 'need_human' || code === 'post_unknown') {
            rec[platform] = { status: code, message: e.message || String(e), at: now };
            writeJson(publishedPath, published);
            result.results.push({ video: rel, platform, status: code, message: e.message || String(e) });
            result.stopped = `${code}: ${platform} on ${rel}`;
            log(ctx, 'warn', `stopping: ${result.stopped}`);
            break outer;
          }
          rec[platform] = { status: 'failed_retryable', code, message: e.message || String(e), at: now };
          writeJson(publishedPath, published);
          result.results.push({ video: rel, platform, status: 'failed_retryable', code, message: e.message || String(e) });
          log(ctx, 'warn', `${rel} -> ${sp} failed (${code}): ${e.message || e}`);
        }
      }
    }
    progress(ctx, 100, 'done');
    return result;
  } finally {
    if (config.proxy && oldProxy === undefined) delete process.env.OPS_CHROME_PROXY;
    else if (oldProxy !== undefined) process.env.OPS_CHROME_PROXY = oldProxy;
  }
}
