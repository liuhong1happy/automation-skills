// 第三层兜底：本机 ffmpeg 把车辆图片做成带多种运镜/转场/切图风格的竖版轮播视频。
// 只依赖本机 ffmpeg，不调用任何外部 API。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export const SLIDESHOW_MAX_IMAGES = 12;
export const SLIDESHOW_FPS = 30;
export const SLIDESHOW_CROSSFADE_SEC = 0.5;
export const SLIDESHOW_MOTIONS = Object.freeze(['in', 'out', 'left', 'right']);
export const SLIDESHOW_STYLES = Object.freeze(['contain_blur', 'cover_zoom']);
export const SLIDESHOW_TRANSITIONS = Object.freeze([
  'fade', 'slideleft', 'circleopen', 'slideright',
  'dissolve', 'slideup', 'smoothleft', 'wipeleft',
]);

function isExecutableFile(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function imageioFfmpegCandidates(home = os.homedir()) {
  const roots = [...new Set([
    process.env.VIRTUAL_ENV,
    process.env.CONDA_PREFIX,
    path.join(home, '.venv'),
    path.join(process.cwd(), '.venv'),
  ].filter(Boolean))];
  const found = [];
  for (const root of roots) {
    const libDir = path.join(root, 'lib');
    let versions = [];
    try {
      versions = fs.readdirSync(libDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('python'))
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const version of versions) {
      const binDir = path.join(libDir, version, 'site-packages', 'imageio_ffmpeg', 'binaries');
      let files = [];
      try {
        files = fs.readdirSync(binDir);
      } catch {
        continue;
      }
      for (const file of files.sort()) {
        if (!file.startsWith('ffmpeg-')) continue;
        const candidate = path.join(binDir, file);
        if (isExecutableFile(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

/** 解析本机 ffmpeg：env VIDEO_GENERATE_FFMPEG_BIN → PATH → python3 imageio-ffmpeg → venv。 */
export function resolveFfmpeg() {
  const override = process.env.VIDEO_GENERATE_FFMPEG_BIN || process.env.VIDEO_PROMO_FFMPEG_BIN;
  if (override !== undefined && override.trim() !== '') {
    const candidate = path.resolve(override.trim());
    if (!isExecutableFile(candidate)) {
      return null;
    }
    return { path: candidate, source: 'env' };
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'ffmpeg');
    if (isExecutableFile(candidate)) return { path: candidate, source: 'path' };
  }
  try {
    const result = spawnSync('python3', ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], {
      encoding: 'utf8',
      timeout: 8000,
    });
    const candidate = String(result.stdout || '').trim().split('\n').pop();
    if (result.status === 0 && candidate && isExecutableFile(candidate)) {
      return { path: candidate, source: 'imageio-ffmpeg' };
    }
  } catch {
    // 继续找 venv。
  }
  for (const candidate of imageioFfmpegCandidates()) {
    return { path: candidate, source: 'imageio-ffmpeg-venv' };
  }
  return null;
}

function sec(n) {
  return (Math.round(Number(n) * 1000) / 1000).toString();
}

function nextEven(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 2;
  return n % 2 === 0 ? n : n + 1;
}

/** 图片过多时均匀抽样，保证既覆盖外观也覆盖内饰。 */
export function pickSlideshowImages(paths, max = SLIDESHOW_MAX_IMAGES) {
  if (paths.length <= max) return [...paths];
  const picked = [];
  for (let i = 0; i < max; i += 1) {
    const idx = Math.round((i * (paths.length - 1)) / (max - 1));
    picked.push(paths[idx]);
  }
  return [...new Set(picked)];
}

export function buildZoompanExpr(motion, frames) {
  const n = Math.max(1, Math.round(frames));
  const cx = 'iw/2-(iw/zoom/2)';
  const cy = 'ih/2-(ih/zoom/2)';
  const amount = 0.12;
  switch (motion) {
    case 'out':
      return { z: `${1 + amount}-${amount}*on/${n}`, x: cx, y: cy };
    case 'left':
      return { z: `${1 + amount}`, x: `(iw-iw/zoom)*on/${n}`, y: cy };
    case 'right':
      return { z: `${1 + amount}`, x: `(iw-iw/zoom)*(1-on/${n})`, y: cy };
    case 'in':
    default:
      return { z: `1+${amount}*on/${n}`, x: cx, y: cy };
  }
}

function segmentFilter({ index, style, motion, duration, width, height, fps, sw, sh }) {
  const frames = Math.max(1, Math.round(duration * fps));
  const { z, x, y } = buildZoompanExpr(motion, frames);
  const zoompan = `zoompan=z='${z}':x='${x}':y='${y}':d=1:s=${width}x${height}:fps=${fps}`;
  const trim = `trim=duration=${sec(duration)},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB,format=yuv420p`;
  if (style === 'cover_zoom') {
    return `[${index}:v]scale=${sw}:${sh}:force_original_aspect_ratio=increase,crop=${sw}:${sh},`
      + `${zoompan},${trim}[v${index}]`;
  }
  // contain_blur：模糊铺底 + 完整原图居中（车头车尾不被裁掉），再做运镜。
  const sigma = Math.max(16, Math.floor(Math.min(sw, sh) / 55));
  return [
    `[${index}:v]split=2[bg${index}][fg${index}]`,
    `[bg${index}]scale=${sw}:${sh}:force_original_aspect_ratio=increase,crop=${sw}:${sh},`
      + `gblur=sigma=${sigma},eq=brightness=-0.10:saturation=0.85[bgb${index}]`,
    `[fg${index}]scale=${sw}:${sh}:force_original_aspect_ratio=decrease[fgs${index}]`,
    `[bgb${index}][fgs${index}]overlay=x=(W-w)/2:y=(H-h)/2,setsar=1,${zoompan},${trim}[v${index}]`,
  ].join(';');
}

/**
 * 生成 ffmpeg 轮播参数。每张图轮换运镜与切图风格，图片之间轮换 xfade 转场。
 * @returns {{args: string[], effects: Array<{index:number,motion:string,transition:string,style:string}>, totalSec:number}}
 */
export function buildSlideshowPlan({
  ffmpeg = 'ffmpeg', imagePaths, width, height, durationSec, outputPath, fps = SLIDESHOW_FPS,
}) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) {
    throw new Error('slideshow requires at least one image');
  }
  const w = nextEven(width);
  const h = nextEven(height);
  const sw = nextEven(w * 1.5);
  const sh = nextEven(h * 1.5);
  const fpsValue = Math.max(1, Math.round(fps));
  const selected = pickSlideshowImages(imagePaths);
  const n = selected.length;
  const total = Number(durationSec);
  const fade = n > 1 ? Math.min(SLIDESHOW_CROSSFADE_SEC, total / (n * 2)) : 0;
  const seg = (total + (n - 1) * fade) / Math.max(1, n);

  const args = [ffmpeg, '-hide_banner', '-y'];
  const chains = [];
  const effects = [];
  for (let i = 0; i < n; i += 1) {
    args.push('-loop', '1', '-framerate', String(fpsValue), '-t', sec(seg + 0.05), '-i', selected[i]);
    const style = SLIDESHOW_STYLES[i % SLIDESHOW_STYLES.length];
    const motion = SLIDESHOW_MOTIONS[i % SLIDESHOW_MOTIONS.length];
    const transition = i === 0 ? '' : SLIDESHOW_TRANSITIONS[(i - 1) % SLIDESHOW_TRANSITIONS.length];
    effects.push({ index: i, motion, transition, style });
    chains.push(segmentFilter({ index: i, style, motion, duration: seg, width: w, height: h, fps: fpsValue, sw, sh }));
  }
  let previous = 'v0';
  for (let i = 1; i < n; i += 1) {
    const label = `x${i}`;
    const transition = SLIDESHOW_TRANSITIONS[(i - 1) % SLIDESHOW_TRANSITIONS.length];
    const offset = i * (seg - fade);
    chains.push(
      `[${previous}][v${i}]xfade=transition=${transition}:duration=${sec(fade)}:offset=${sec(offset)}[${label}]`,
    );
    previous = label;
  }
  const fadeOutStart = Math.max(0, total - 0.5);
  chains.push(
    `[${previous}]fade=t=in:st=0:d=0.3,fade=t=out:st=${sec(fadeOutStart)}:d=0.5,`
      + 'scale=out_range=tv,format=yuv420p[vout]',
  );
  args.push(
    '-filter_complex', chains.join(';'),
    '-map', '[vout]', '-an',
    '-t', sec(total), '-r', String(fpsValue),
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
    '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-movflags', '+faststart',
    outputPath,
  );
  return { args, effects, totalSec: total };
}

export function runFfmpeg(args, { signal, timeoutMs = 600000, onAbort } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', abortHandler);
      if (error) reject(error);
      else resolve();
    };
    const abortHandler = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(onAbort ? onAbort() : Object.assign(new Error('aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error('ffmpeg timed out'));
    }, Math.max(1000, timeoutMs));
    if (signal?.aborted) {
      abortHandler();
      return;
    }
    signal?.addEventListener?.('abort', abortHandler, { once: true });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-8000);
    });
    child.on('error', (error) => finish(new Error(`failed to run ffmpeg: ${error?.message ?? error}`)));
    child.on('close', (code) => {
      if (code === 0) finish(null);
      else finish(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-1500) || 'no stderr'}`));
    });
  });
}
