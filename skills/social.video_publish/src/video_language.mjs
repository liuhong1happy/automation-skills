// 视频语言预检：抽取视频底部字幕区域截图，交给服务端 OCR 判断是否中文字幕/中文画面文字，
// 避免把中文口播/中文字幕的视频误发到海外社媒。依赖 core.ocr。
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

import { extractJsonObject, requestOcr } from '../deps/core.ocr/src/ocr.mjs';

export const SUBTITLE_LANGUAGE_PROMPT = '这是一张竖屏视频底部字幕区域的截图。请判断画面底部叠加的字幕文字主要是什么语言：只返回严格 JSON，不要 markdown，不要解释：{"language":"zh|en|other|none","subtitle":"识别到的字幕原文（没有则空字符串）"}。如果底部叠加字幕含中文汉字，language 返回 zh；只有英文返回 en；没有叠加字幕返回 none。忽略背景招牌上的文字，只看前景字幕。';

const FFMPEG_CANDIDATES = [
  process.env.OPS_FFMPEG,
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg',
  'ffmpeg',
].filter(Boolean);

export function findFfmpeg() {
  for (const candidate of FFMPEG_CANDIDATES) {
    if (candidate === 'ffmpeg') {
      const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
      if (!probe.error && probe.status === 0) return 'ffmpeg';
      continue;
    }
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function durationSeconds(ffmpeg, videoPath) {
  const res = spawnSync(ffmpeg, ['-hide_banner', '-i', videoPath], { encoding: 'utf8', timeout: 15000 });
  const text = `${res.stderr || ''}`;
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function sampleTimes(videoPath, ffmpeg) {
  const dur = durationSeconds(ffmpeg, videoPath);
  if (!Number.isFinite(dur) || dur <= 1) return [8, 20, 32];
  return [0.15, 0.45, 0.75].map((r) => Math.max(1, Math.min(dur - 1, dur * r)));
}

function extractBottomFrame(ffmpeg, videoPath, seconds) {
  const res = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(seconds),
    '-i', videoPath,
    '-frames:v', '1',
    '-vf', 'crop=iw:ih*0.30:0:ih*0.70',
    '-f', 'image2pipe', '-vcodec', 'png', '-',
  ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0 || !res.stdout || res.stdout.length === 0) return null;
  return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout);
}

/**
 * 检测视频底部字幕是否含中文。
 * 返回 { checked, chinese, language, subtitle, samples }；ffmpeg 缺失/OCR 不可用时尽量不阻塞发布，
 * 由调用方根据返回值决定是否放行。
 */
export async function detectChineseSubtitle(videoPath, ctx, log) {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    log?.('warn', 'video language check skipped: ffmpeg not found');
    return { checked: false, chinese: false, samples: [] };
  }
  const samples = [];
  for (const seconds of sampleTimes(videoPath, ffmpeg)) {
    const png = extractBottomFrame(ffmpeg, videoPath, seconds);
    if (!png) continue;
    try {
      const raw = await requestOcr(ctx, png, { prompt: SUBTITLE_LANGUAGE_PROMPT, mime: 'image/png' });
      const obj = extractJsonObject(raw) || {};
      const language = String(obj.language || '').toLowerCase();
      const subtitle = typeof obj.subtitle === 'string' ? obj.subtitle.trim() : '';
      samples.push({ seconds, language, subtitle });
      if (language === 'zh' || /[\u4e00-\u9fff]/.test(subtitle)) {
        return { checked: true, chinese: true, language: 'zh', subtitle, samples };
      }
    } catch (error) {
      log?.('warn', `video language OCR failed at ${seconds}s: ${error?.message ?? error}`);
    }
  }
  const last = samples.find((s) => s.language && s.language !== 'none') || samples[0] || {};
  return { checked: samples.length > 0, chinese: false, language: last.language || 'unknown', subtitle: last.subtitle || '', samples };
}
