// video.promo 的纯函数层：参数归一、画幅/时间线计算、ffmpeg 参数与滤镜组装。
// 不启动进程、不读写文件，可在 `node --test` 中直接单测。

import path from 'node:path';

export const SKILL_ID = 'video.promo';

export const ASPECT_PRESETS = Object.freeze({
  '9:16': Object.freeze({ width: 1080, height: 1920 }),
  '1:1': Object.freeze({ width: 1080, height: 1080 }),
  '16:9': Object.freeze({ width: 1920, height: 1080 }),
});

export const DEFAULT_ASPECT = '9:16';
export const DURATION_PER_IMAGE_DEFAULT = 2.5;
export const DURATION_PER_IMAGE_MIN = 1;
export const DURATION_PER_IMAGE_MAX = 5;
export const IMAGES_MAX = 20;
export const TIMEOUT_DEFAULT = 300000;
export const TIMEOUT_MIN = 10000;
export const TIMEOUT_MAX = 900000;
export const FPS_DEFAULT = 30;
export const CROSSFADE_DEFAULT = 0.5;
export const INTRO_SEC = 2.0;
export const OUTRO_SEC = 2.0;
export const TEXT_MAX = 200;
export const BRAND_MAX = 80;
export const LOCATION_MAX = 120;
export const PRICE_MAX = 60;

export const IMAGE_EXTENSIONS = Object.freeze(
  new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.tif', '.tiff']),
);
export const AUDIO_EXTENSIONS = Object.freeze(
  new Set(['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac']),
);

const MOTION_CYCLE = Object.freeze(['in', 'left', 'out', 'right']);

/** 参数/URL 校验失败。execute 会把它转换成 ctx.sdk.SkillError。 */
export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

function invalid(message) {
  return new InputError('invalid_params', message);
}

function urlNotAllowed(message) {
  return new InputError('url_not_allowed', message);
}

/** child 是否等于 parent 或位于 parent 目录内（两者都先 resolve）。 */
export function isPathInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 本地/下载图片的扩展名是否在 ffmpeg 可解码的白名单内。 */
export function isDecodableImageFile(filePath) {
  return IMAGE_EXTENSIONS.has(path.extname(String(filePath)).toLowerCase());
}

/** 保证宽高是偶数（yuv420p / libx264 要求）。 */
export function nextEven(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 2;
  return n % 2 === 0 ? n : n + 1;
}

/** "9:16" -> { width: 1080, height: 1920 }；未知值抛 invalid_params。 */
export function resolveAspect(value) {
  const aspect = value === undefined || value === null || value === '' ? DEFAULT_ASPECT : String(value).trim();
  const preset = ASPECT_PRESETS[aspect];
  if (!preset) {
    throw invalid(`aspect must be one of ${Object.keys(ASPECT_PRESETS).join(' / ')}`);
  }
  return { aspect, width: preset.width, height: preset.height };
}

function asNumber(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n)) throw invalid(`${name} must be a number`);
  return n;
}

function asInteger(value, fallback, name) {
  const n = asNumber(value, fallback, name);
  if (!Number.isInteger(n)) throw invalid(`${name} must be an integer`);
  return n;
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asText(value, name, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const text = value.trim();
  if (text.length > max) throw invalid(`${name} must be at most ${max} characters`);
  return text;
}

function asAbsolutePath(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`${name} must be a non-empty absolute path`);
  }
  const raw = value.trim();
  if (raw.includes('\u0000')) throw invalid(`${name} must not contain NUL`);
  if (!path.isAbsolute(raw)) throw invalid(`${name} must be an absolute path`);
  return path.normalize(raw);
}

function asOptionalAbsoluteDir(value, name) {
  if (value === undefined || value === null || value === '') return null;
  return asAbsolutePath(value, name);
}

/**
 * 归一 images：每项可以是
 *   - https 绝对地址（远端下载），或
 *   - 本地绝对路径（jpg/jpeg/png/webp/bmp/gif/tif/tiff）。
 * 保持输入顺序；不存在的本地文件由 execute 检查（这里只做纯格式校验）。
 */
export function normalizeImageList(value) {
  if (!Array.isArray(value)) throw invalid('images must be an array');
  if (value.length === 0) throw invalid('images must contain at least 1 item');
  if (value.length > IMAGES_MAX) throw invalid(`images must contain at most ${IMAGES_MAX} items`);

  return value.map((raw, index) => {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw invalid(`images[${index}] must be a non-empty string`);
    }
    const item = raw.trim();
    if (/^https:\/\//i.test(item)) {
      let url;
      try {
        url = new URL(item);
      } catch {
        throw urlNotAllowed(`images[${index}] is not a valid URL`);
      }
      if (url.username || url.password) {
        throw urlNotAllowed(`images[${index}] must not contain credentials`);
      }
      if (!url.hostname) throw urlNotAllowed(`images[${index}] has no host`);
      return { kind: 'url', value: url.href, index };
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(item)) {
      throw urlNotAllowed(`images[${index}] must use https`);
    }
    if (item.startsWith('//')) {
      throw urlNotAllowed(`images[${index}] must use an explicit https scheme`);
    }
    const local = asAbsolutePath(item, `images[${index}]`);
    const ext = path.extname(local).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) {
      throw invalid(`images[${index}] must be one of ${[...IMAGE_EXTENSIONS].join(' ')}`);
    }
    return { kind: 'path', value: local, index };
  });
}

/** 每张图的运镜表达式；按 in/left/out/right 循环。 */
export function motionFor(index) {
  return MOTION_CYCLE[index % MOTION_CYCLE.length];
}

/**
 * zoompan 表达式。d=1 时每个输入帧输出一帧，`on` 是输出帧号。
 * frames = round(duration*fps)。
 */
export function buildZoompanExpr(motion, frames = 60) {
  const n = Math.max(1, Math.round(frames));
  const centerX = 'iw/2-(iw/zoom/2)';
  const centerY = 'ih/2-(ih/zoom/2)';
  const zoomAmount = 0.12;
  switch (motion) {
    case 'out':
      return { z: `${1 + zoomAmount}-${zoomAmount}*on/${n}`, x: centerX, y: centerY };
    case 'left':
      return { z: `${1 + zoomAmount}`, x: `(iw-iw/zoom)*on/${n}`, y: centerY };
    case 'right':
      return { z: `${1 + zoomAmount}`, x: `(iw-iw/zoom)*(1-on/${n})`, y: centerY };
    case 'in':
    default:
      return { z: `1+${zoomAmount}*on/${n}`, x: centerX, y: centerY };
  }
}

/**
 * 计算段落与交叉淡入时间线。
 * 段序：可选片头卡 -> 每张图 -> 可选片尾卡。
 *
 * @returns {{segments: Array<{kind:string,index:number|null,duration:number,offset:number,start:number}>,
 *   crossfadeSec:number,totalSec:number,totalMs:number}}
 */
export function buildTimeline({
  imageCount,
  durationPerImageSec = DURATION_PER_IMAGE_DEFAULT,
  hasIntro = false,
  hasOutro = false,
  crossfadeSec = CROSSFADE_DEFAULT,
} = {}) {
  if (!Number.isInteger(imageCount) || imageCount < 1 || imageCount > IMAGES_MAX) {
    throw invalid(`imageCount must be 1-${IMAGES_MAX}`);
  }
  const per = Number(durationPerImageSec);
  if (!Number.isFinite(per) || per < DURATION_PER_IMAGE_MIN || per > DURATION_PER_IMAGE_MAX) {
    throw invalid(`durationPerImageSec must be ${DURATION_PER_IMAGE_MIN}-${DURATION_PER_IMAGE_MAX}`);
  }

  const segments = [];
  if (hasIntro) {
    segments.push({ kind: 'intro', index: null, duration: INTRO_SEC, offset: 0, start: 0 });
  }
  for (let i = 0; i < imageCount; i += 1) {
    segments.push({ kind: 'image', index: i, duration: per, offset: 0, start: 0 });
  }
  if (hasOutro) {
    segments.push({ kind: 'outro', index: null, duration: OUTRO_SEC, offset: 0, start: 0 });
  }

  const shortest = Math.min(...segments.map((segment) => segment.duration));
  const fade = Math.max(0, Math.min(Number(crossfadeSec) || 0, shortest / 2));

  // 第一个片段从 0 开始；后续片段与前一片段交叉 fade 秒。
  let acc = segments[0].duration;
  segments[0].start = 0;
  segments[0].offset = 0;
  for (let i = 1; i < segments.length; i += 1) {
    const start = Math.max(0, acc - fade);
    segments[i].start = start;
    segments[i].offset = start;
    acc = acc + segments[i].duration - fade;
  }

  const totalSec = Math.max(0, acc);
  return {
    segments,
    crossfadeSec: fade,
    totalSec,
    totalMs: Math.round(totalSec * 1000),
  };
}

/** 按字符数折行（CJK 按字、拉丁按词），最多 maxLines 行，超出加省略号。 */
export function wrapText(text, maxChars, maxLines = 3) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned === '') return '';
  if (!Number.isInteger(maxChars) || maxChars < 1) return cleaned;

  // 切成「单元」：CJK 每字一个，拉丁/数字连续段一个；空格单独标记。
  const units = [];
  let word = '';
  const flushWord = () => {
    if (word !== '') {
      units.push({ text: word, width: [...word].length });
      word = '';
    }
  };
  for (const ch of cleaned) {
    if (ch === ' ') {
      flushWord();
      units.push({ space: true });
    } else if (ch.codePointAt(0) > 0x2e7f) {
      flushWord();
      units.push({ text: ch, width: 1 });
    } else {
      word += ch;
    }
  }
  flushWord();

  const lines = [];
  let line = '';
  let width = 0;
  let pendingSpace = false;
  let truncated = false;

  for (const unit of units) {
    if (unit.space) {
      if (line !== '') pendingSpace = true;
      continue;
    }
    const separator = line !== '' && pendingSpace ? 1 : 0;
    if (width + separator + unit.width > maxChars) {
      lines.push(line);
      if (lines.length >= maxLines) {
        truncated = true;
        break;
      }
      line = unit.text;
      width = unit.width;
    } else {
      line = line === '' ? unit.text : `${line}${separator ? ' ' : ''}${unit.text}`;
      width += separator + unit.width;
    }
    pendingSpace = false;
  }
  if (!truncated && line !== '') lines.push(line);

  if (truncated && lines.length === maxLines) {
    const last = [...lines[maxLines - 1]];
    while (last.length > 0 && last.length >= maxChars) last.pop();
    lines[maxLines - 1] = `${last.join('')}…`;
  }
  return lines.join('\n');
}

/**
 * ffmpeg filtergraph 值的转义。路径/文本都可能来自调用方，必须转义后再拼进 filter。
 * 调用方仍应优先把文本写进 textfile，避免 drawtext 的转义地狱。
 */
export function escapeFilterValue(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/:/g, '\\:')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\r?\n/g, '\\n');
}

/** 用单引号包住 filtergraph 值。 */
export function quoteFilterValue(value) {
  return `'${escapeFilterValue(value)}'`;
}

/**
 * 生成 drawtext 过滤器。文本一律走 textfile（调用方先写文件），
 * 因此用户文案不会出现在 argv 里，也不受 drawtext 的文本转义影响。
 */
export function drawtextFilter({
  textFile,
  fontFile = 'font.ttf',
  fontSize,
  color = '0xFFFFFF',
  x = '(w-text_w)/2',
  y = '(h-text_h)/2',
  box = false,
  boxColor = '0x000000@0.45',
  boxBorder = 18,
  lineSpacing = 10,
} = {}) {
  if (!textFile) throw invalid('drawtextFilter requires textFile');
  const options = [
    `fontfile=${quoteFilterValue(fontFile)}`,
    `textfile=${quoteFilterValue(textFile)}`,
    // 文案里的 % 与 %{...} 必须原样显示，否则 "100% off" 会报错、
    // "%{pts}" 会被替换成帧号。
    'expansion=none',
    `fontsize=${Math.max(1, Math.round(fontSize))}`,
    `fontcolor=${color}`,
    `x=${x}`,
    `y=${y}`,
    `line_spacing=${lineSpacing}`,
    'shadowcolor=0x000000@0.55',
    'shadowx=0',
    'shadowy=3',
  ];
  if (box) {
    options.push('box=1', `boxcolor=${boxColor}`, `boxborderw=${boxBorder}`);
  }
  return `drawtext=${options.join(':')}`;
}

function seconds(value) {
  return Number(value).toFixed(3);
}

function segmentChain({
  index,
  kind,
  width,
  height,
  fps,
  duration,
  motion,
  fontAvailable,
  texts,
}) {
  const out = `v${index}`;
  const base = `${out}base`;

  if (kind === 'image') {
    const sw = nextEven(width * 1.5);
    const sh = nextEven(height * 1.5);
    const frames = Math.max(1, Math.round(duration * fps));
    const { z, x, y } = buildZoompanExpr(motion, frames);
    // 竖版放横拍车图时，直接裁切会把车头车尾切掉：用同一张图模糊铺底，
    // 原图完整居中（contain），再做运镜。竖图/竖版时模糊底不可见。
    const sigma = Math.max(16, Math.floor(Math.min(sw, sh) / 55));
    const parts = [
      `[${index}:v]split=2[bg${index}][fg${index}]`,
      `[bg${index}]scale=${sw}:${sh}:force_original_aspect_ratio=increase,crop=${sw}:${sh},`
        + `gblur=sigma=${sigma},eq=brightness=-0.10:saturation=0.85[bgb${index}]`,
      `[fg${index}]scale=${sw}:${sh}:force_original_aspect_ratio=decrease[fgs${index}]`,
      `[bgb${index}][fgs${index}]overlay=x=(W-w)/2:y=(H-h)/2,setsar=1,`
        + `zoompan=z='${z}':x='${x}':y='${y}':d=1:s=${width}x${height}:fps=${fps},`
        + `trim=duration=${seconds(duration)},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB,`
        + `format=yuv420p[${base}]`,
    ];
    if (fontAvailable && texts.length > 0) {
      parts.push(`[${base}]${texts.join(',')}[${out}]`);
    } else {
      parts.push(`[${base}]null[${out}]`);
    }
    return parts;
  }

  // 片头/片尾卡：纯色底 + 文字图层。
  const cardTexts = fontAvailable ? texts : [];
  const lead = `[${index}:v]format=yuv420p,setsar=1,fps=${fps},settb=AVTB`;
  if (cardTexts.length > 0) {
    return [`${lead},${cardTexts.join(',')}[${out}]`];
  }
  return [`${lead},null[${out}]`];
}

function imageOverlayTexts({ width, height, title, price, fontAvailable, index, textFiles }) {
  if (!fontAvailable) return [];
  const minSide = Math.min(width, height);
  const texts = [];
  if (title) {
    const file = `img${index}_title.txt`;
    textFiles.push({ name: file, text: wrapText(title, Math.max(10, Math.round(width / (minSide * 0.045) * 1.1))) });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.045),
      color: '0xFFFFFF',
      x: `${Math.round(width * 0.05)}`,
      y: `h-${Math.round(height * 0.16)}-text_h`,
      box: true,
      boxBorder: Math.max(12, Math.round(minSide * 0.014)),
    }));
  }
  if (price) {
    const file = `img${index}_price.txt`;
    textFiles.push({ name: file, text: price });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.05),
      color: '0xFFFFFF',
      x: `${Math.round(width * 0.05)}`,
      y: `h-${Math.round(height * 0.075)}-text_h`,
      box: true,
      boxColor: '0xE11D2E@0.90',
      boxBorder: Math.max(14, Math.round(minSide * 0.018)),
    }));
  }
  return texts;
}

function introTexts({ width, height, brand, title, price, location, fontAvailable, textFiles }) {
  if (!fontAvailable) return [];
  const minSide = Math.min(width, height);
  const texts = [];
  if (brand) {
    const file = 'intro_brand.txt';
    textFiles.push({ name: file, text: brand.toUpperCase() });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.045),
      color: '0xF2F2F2',
      x: '(w-text_w)/2',
      y: Math.round(height * 0.30),
    }));
  }
  if (title) {
    const file = 'intro_title.txt';
    textFiles.push({ name: file, text: wrapText(title, Math.max(10, Math.round(width / (minSide * 0.075) * 1.05))) });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.075),
      color: '0xFFFFFF',
      x: '(w-text_w)/2',
      y: Math.round(height * (brand ? 0.38 : 0.42)),
      lineSpacing: 14,
    }));
  }
  if (price) {
    const file = 'intro_price.txt';
    textFiles.push({ name: file, text: price });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.055),
      color: '0xFFFFFF',
      x: '(w-text_w)/2',
      y: Math.round(height * (title ? 0.56 : 0.50)),
      box: true,
      boxColor: '0xE11D2E@0.92',
      boxBorder: Math.max(16, Math.round(minSide * 0.02)),
    }));
  }
  if (location) {
    const file = 'intro_location.txt';
    textFiles.push({ name: file, text: location });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.034),
      color: '0xB8C0CB',
      x: '(w-text_w)/2',
      y: Math.round(height * 0.86),
    }));
  }
  return texts;
}

function outroTexts({ width, height, brand, price, location, fontAvailable, textFiles }) {
  if (!fontAvailable) return [];
  const minSide = Math.min(width, height);
  const texts = [];
  if (brand) {
    const file = 'outro_brand.txt';
    textFiles.push({ name: file, text: brand.toUpperCase() });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.07),
      color: '0xFFFFFF',
      x: '(w-text_w)/2',
      y: Math.round(height * 0.42),
      lineSpacing: 12,
    }));
  }
  if (location) {
    const file = 'outro_location.txt';
    textFiles.push({ name: file, text: location });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.040),
      color: '0xB8C0CB',
      x: '(w-text_w)/2',
      y: Math.round(height * (brand ? 0.54 : 0.46)),
    }));
  }
  if (price) {
    const file = 'outro_price.txt';
    textFiles.push({ name: file, text: price });
    texts.push(drawtextFilter({
      textFile: file,
      fontSize: Math.round(minSide * 0.050),
      color: '0xFFFFFF',
      x: '(w-text_w)/2',
      y: Math.round(height * (brand ? 0.64 : 0.58)),
      box: true,
      boxColor: '0xE11D2E@0.92',
      boxBorder: Math.max(14, Math.round(minSide * 0.018)),
    }));
  }
  return texts;
}

/**
 * 组装完整 ffmpeg 参数与需要写入工作目录的 textfile。
 * 返回 { args, textFiles, totalSec }；args[0] 是 ffmpeg 可执行文件。
 *
 * 用户文案只出现在 textFiles 的 text 字段里，不进 argv。
 */
export function buildRenderPlan({
  ffmpeg = 'ffmpeg',
  width,
  height,
  fps = FPS_DEFAULT,
  segments,
  imagePaths = [],
  brand = '',
  title = '',
  price = '',
  location = '',
  musicPath = null,
  outputPath,
  fontAvailable = true,
  crossfadeSec = CROSSFADE_DEFAULT,
  totalSec,
} = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw invalid('buildRenderPlan requires segments');
  }
  if (typeof outputPath !== 'string' || !path.isAbsolute(outputPath)) {
    throw invalid('outputPath must be an absolute path');
  }
  if (!Number.isFinite(Number(totalSec)) || Number(totalSec) <= 0) {
    throw invalid('buildRenderPlan requires a positive totalSec');
  }
  const w = nextEven(width);
  const h = nextEven(height);
  const fpsValue = Math.max(1, Math.round(fps));

  const textFiles = [];
  const args = [ffmpeg, '-hide_banner', '-y'];
  const chains = [];

  let imageCursor = 0;
  segments.forEach((segment, index) => {
    if (segment.kind === 'image') {
      const file = imagePaths[imageCursor];
      imageCursor += 1;
      if (typeof file !== 'string' || file === '') {
        throw invalid(`missing image path for image segment ${segment.index}`);
      }
      args.push(
        '-loop', '1', '-framerate', String(fpsValue), '-t', seconds(segment.duration),
        '-i', file,
      );
      chains.push(segmentChain({
        index,
        kind: 'image',
        width: w,
        height: h,
        fps: fpsValue,
        duration: segment.duration,
        motion: motionFor(segment.index),
        fontAvailable,
        texts: imageOverlayTexts({
          width: w,
          height: h,
          title,
          price,
          fontAvailable,
          index: segment.index,
          textFiles,
        }),
      }).join(';'));
      return;
    }

    args.push(
      '-f', 'lavfi',
      '-i', `color=c=0x0B0E13:s=${w}x${h}:r=${fpsValue}:d=${seconds(segment.duration)}`,
    );
    const texts = segment.kind === 'intro'
      ? introTexts({ width: w, height: h, brand, title, price, location, fontAvailable, textFiles })
      : outroTexts({ width: w, height: h, brand, price, location, fontAvailable, textFiles });
    chains.push(segmentChain({
      index,
      kind: segment.kind,
      width: w,
      height: h,
      fps: fpsValue,
      duration: segment.duration,
      fontAvailable,
      texts,
    }).join(';'));
  });

  // xfade 串联。
  let previous = 'v0';
  for (let i = 1; i < segments.length; i += 1) {
    const label = `x${i}`;
    chains.push(
      `[${previous}][v${i}]xfade=transition=fade:duration=${seconds(crossfadeSec)}:`
        + `offset=${seconds(segments[i].offset)}[${label}]`,
    );
    previous = label;
  }

  const fadeOutStart = Math.max(0, (Number(totalSec) || 0) - 0.5);
  chains.push(
    `[${previous}]fade=t=in:st=0:d=0.35,`
      + `fade=t=out:st=${seconds(fadeOutStart)}:d=0.5,`
      + 'scale=out_range=tv,format=yuv420p[vout]',
  );

  if (musicPath) {
    // 输入索引等于已推入的 -i 数量（每段一个输入，与 segments 一一对应）。
    const musicIndex = args.filter((arg) => arg === '-i').length;
    args.push('-i', musicPath);
    chains.push(
      `[${musicIndex}:a]aresample=48000,aformat=channel_layouts=stereo,`
        + 'aloop=loop=-1:size=2000000000,'
        + `atrim=0:${seconds(totalSec)},asetpts=PTS-STARTPTS,volume=0.80,`
        + 'afade=t=in:st=0:d=1.0,'
        + `afade=t=out:st=${seconds(Math.max(0, totalSec - 1.5))}:d=1.5[a]`,
    );
  }

  args.push(
    '-filter_complex', chains.join(';'),
    '-map', '[vout]',
  );
  if (musicPath) {
    args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  } else {
    args.push('-an');
  }
  args.push(
    '-t', seconds(totalSec),
    '-r', String(fpsValue),
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
    '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-movflags', '+faststart',
    outputPath,
  );

  return { args, textFiles, totalSec: Number(totalSec) || 0, width: w, height: h };
}

/** 归一参数并应用默认值。outDir/artifactDir 由 runner 注入或调用方提供。 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const images = normalizeImageList(input.images);
  const { aspect, width, height } = resolveAspect(input.aspect);

  const durationPerImageSec = asNumber(
    input.durationPerImageSec,
    DURATION_PER_IMAGE_DEFAULT,
    'durationPerImageSec',
  );
  if (durationPerImageSec < DURATION_PER_IMAGE_MIN || durationPerImageSec > DURATION_PER_IMAGE_MAX) {
    throw invalid(
      `durationPerImageSec must be ${DURATION_PER_IMAGE_MIN}-${DURATION_PER_IMAGE_MAX}`,
    );
  }

  const timeoutMs = Math.min(
    Math.max(asInteger(input.timeoutMs, TIMEOUT_DEFAULT, 'timeoutMs'), TIMEOUT_MIN),
    TIMEOUT_MAX,
  );

  // 产物只能落在 runner 注入的 artifactDir 内；outDir 仅作为其子目录别名，
  // 防止调用方把 video.mp4 写到任意路径（配合 -y 会覆盖已有文件）。
  const artifactDir = asOptionalAbsoluteDir(input.artifactDir, 'artifactDir');
  const requestedOutDir = asOptionalAbsoluteDir(input.outDir, 'outDir');
  if (requestedOutDir && !artifactDir) {
    throw invalid('outDir requires the runner-injected artifactDir');
  }
  if (requestedOutDir && artifactDir && !isPathInside(requestedOutDir, artifactDir)) {
    throw invalid('outDir must stay inside artifactDir');
  }
  const outDir = requestedOutDir ?? artifactDir;

  let music = null;
  if (input.music !== undefined && input.music !== null && input.music !== '') {
    music = asAbsolutePath(input.music, 'music');
    if (!AUDIO_EXTENSIONS.has(path.extname(music).toLowerCase())) {
      throw invalid(`music must be one of ${[...AUDIO_EXTENSIONS].join(' ')}`);
    }
  }

  return {
    images,
    title: asText(input.title, 'title', TEXT_MAX),
    price: asText(input.price, 'price', PRICE_MAX),
    location: asText(input.location, 'location', LOCATION_MAX),
    brand: asText(input.brand, 'brand', BRAND_MAX),
    music,
    aspect,
    width,
    height,
    durationPerImageSec,
    outDir,
    timeoutMs,
    fps: FPS_DEFAULT,
    // 片头卡在标题/品牌非空时出现；片尾卡在品牌/地点/价格任一非空时出现。
    hasIntro: Boolean(asText(input.title, 'title', TEXT_MAX) || asText(input.brand, 'brand', BRAND_MAX)),
    hasOutro: Boolean(
      asText(input.brand, 'brand', BRAND_MAX)
      || asText(input.location, 'location', LOCATION_MAX)
      || asText(input.price, 'price', PRICE_MAX),
    ),
  };
}

/** 结果形状固定，方便服务端结果卡片与下游 skill 使用。 */
export function buildRenderResult({ path: outputPath, durationMs, width, height, imagesUsed, ffmpeg }) {
  return {
    path: outputPath,
    durationMs: Math.max(0, Math.round(durationMs)),
    width,
    height,
    imagesUsed,
    ffmpeg,
  };
}
