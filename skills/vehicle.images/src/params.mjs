// vehicle.images 的纯函数层：输入校验、统一画布、ffmpeg 滤镜与参数组装。
// 不启动进程、不读写文件，可在 `node --test` 中直接单测。
//
// 图片处理用 ffmpeg（与 video.promo 相同的工具假设），不引入 sharp/jimp：
// 市场 skill 安装到 ~/.ops/skills 后解析不到 sidecar 的 node_modules。

import path from 'node:path';

export const SKILL_ID = 'vehicle.images';

export const MAX_IMAGES = 40;
export const DEFAULT_MAX_IMAGES = 20;
export const DEFAULT_MAX_WIDTH = 1600;
export const DEFAULT_MAX_HEIGHT = 1600;
export const MAX_DIMENSION = 6000;
export const MIN_DIMENSION = 320;
export const DEFAULT_QUALITY = 82;
export const DEFAULT_TIMEOUT_MS = 300000;
export const TIMEOUT_MIN_MS = 10000;
export const TIMEOUT_MAX_MS = 900000;
export const DEFAULT_WATERMARK_POSITION = 'bottom-right';
export const DEFAULT_WATERMARK_OPACITY = 0.55;
export const DEFAULT_WATERMARK_FONT_SIZE = 28;
export const WATERMARK_MAX = 120;

// 本地输入上限：单张 / 全部。读取前先用 stat 判断，避免把巨型文件读进内存。
export const MAX_LOCAL_INPUT_BYTES = 30 * 1024 * 1024;
export const MAX_LOCAL_INPUT_TOTAL_BYTES = 200 * 1024 * 1024;
// 完整解码前先解析图片头，挡住解压炸弹 / 超大画布。
export const MAX_INPUT_DIMENSION = 12000;
export const MAX_INPUT_PIXELS = 80 * 1000 * 1000;
export const MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
export const MAX_ALLOWED_HOSTS = 100;

export const IMAGE_EXTENSIONS = Object.freeze(
  new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.tif', '.tiff']),
);

export const FORMATS = Object.freeze({
  jpeg: '.jpg',
  webp: '.webp',
  png: '.png',
});

export const ASPECTS = Object.freeze({
  source: null,
  '1:1': [1, 1],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '16:9': [16, 9],
  '9:16': [9, 16],
});

export const POSITIONS = Object.freeze({
  'top-left': { x: '24', y: '24' },
  'top-right': { x: 'w-text_w-24', y: '24' },
  'bottom-left': { x: '24', y: 'h-text_h-24' },
  'bottom-right': { x: 'w-text_w-24', y: 'h-text_h-24' },
  center: { x: '(w-text_w)/2', y: '(h-text_h)/2' },
});

const NAMED_COLORS = Object.freeze({
  white: '0xFFFFFF',
  black: '0x000000',
  grey: '0x808080',
  gray: '0x808080',
});

/** 参数校验失败。execute 会把它转换成 ctx.sdk.SkillError。 */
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

function isBlank(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function asNumber(value, fallback, name) {
  if (isBlank(value)) return fallback;
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(number)) throw invalid(`${name} must be a number`);
  return number;
}

function asInteger(value, fallback, name) {
  const number = asNumber(value, fallback, name);
  if (!Number.isInteger(number)) throw invalid(`${name} must be an integer`);
  return number;
}

function asEnum(value, allowed, fallback, name) {
  if (isBlank(value)) return fallback;
  const text = String(value).trim();
  if (!allowed.includes(text)) {
    throw invalid(`${name} must be one of ${allowed.join(' / ')}`);
  }
  return text;
}

function asText(value, name, max) {
  if (isBlank(value)) return '';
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
  if (isBlank(value)) return null;
  return asAbsolutePath(value, name);
}

/** child 是否等于 parent 或位于 parent 目录内（两者都先 resolve）。 */
export function isPathInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  // `..foo` 是根目录内的合法文件名，不能因为以 `..` 开头就误判为越界。
  return rel === ''
    || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** 执行预算取参数预算与 runner ctx.timeoutMs 的较小值；ctx 无效时只用参数预算。 */
export function resolveBudget(timeoutMs, ctxTimeoutMs) {
  const budget = Number(ctxTimeoutMs);
  return Number.isFinite(budget) && budget > 0 ? Math.min(timeoutMs, budget) : timeoutMs;
}

export function isDecodableImageFile(filePath) {
  return IMAGE_EXTENSIONS.has(path.extname(String(filePath)).toLowerCase());
}

/** 保证宽高是偶数（yuv420p / libwebp 友好）。 */
export function nextEven(value) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number) || number <= 0) return 2;
  return number % 2 === 0 ? number : number + 1;
}

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_RE = /^\[[0-9a-f:.]+\]$/;

function normalizeAllowedHosts(value) {
  if (isBlank(value)) return null;
  if (!Array.isArray(value)) throw invalid('allowedHosts must be an array of host names');
  if (value.length > MAX_ALLOWED_HOSTS) {
    throw invalid(`allowedHosts must contain at most ${MAX_ALLOWED_HOSTS} items`);
  }
  const hosts = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw invalid('allowedHosts must contain non-empty strings');
    }
    const host = raw.trim().toLowerCase();
    if (!HOSTNAME_RE.test(host) && !IPV4_RE.test(host) && !IPV6_RE.test(host)) {
      throw invalid(`allowedHosts contains an invalid host: ${JSON.stringify(raw)}`);
    }
    hosts.push(host);
  }
  return hosts;
}

/**
 * 归一 images：每项是 https 绝对地址或本地绝对路径，保持输入顺序。
 *
 * 本地路径必须位于 root（runner 注入的 artifactDir）内；
 * 这里只做词法 containment，execute 还会用 realpath + O_NOFOLLOW 复核并复制到
 * 私有工作目录。远端地址在 allowedHosts 非空时只允许白名单主机。
 */
export function normalizeImageList(value, { root = null, allowedHosts = null } = {}) {
  if (!Array.isArray(value)) throw invalid('images must be an array');
  if (value.length === 0) throw invalid('images must contain at least 1 item');
  if (value.length > MAX_IMAGES) throw invalid(`images must contain at most ${MAX_IMAGES} items`);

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
      // null = 未指定（由输入主机集合推导）；空数组 = 显式拒绝所有远端主机。
      if (allowedHosts !== null && !allowedHosts.includes(url.hostname.toLowerCase())) {
        throw urlNotAllowed(`images[${index}] host is not in allowedHosts`);
      }
      return { kind: 'url', value: url.href, index };
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(item)) {
      throw urlNotAllowed(`images[${index}] must use https`);
    }
    if (item.startsWith('//')) {
      throw urlNotAllowed(`images[${index}] must use an explicit https scheme`);
    }
    const local = asAbsolutePath(item, `images[${index}]`);
    if (!isDecodableImageFile(local)) {
      throw invalid(`images[${index}] must be one of ${[...IMAGE_EXTENSIONS].join(' ')}`);
    }
    if (root === null) {
      throw invalid(
        `images[${index}] is a local path but artifactDir was not provided`,
      );
    }
    if (!isPathInside(local, root)) {
      throw invalid(`images[${index}] must stay inside artifactDir`);
    }
    return { kind: 'path', value: local, index };
  });
}

/**
 * 计算统一画布。aspect=source 时返回 null（只缩不放宽高比，不 pad）。
 */
export function resolveCanvas({ aspect = 'source', maxWidth = DEFAULT_MAX_WIDTH, maxHeight = DEFAULT_MAX_HEIGHT } = {}) {
  if (aspect === 'source') return null;
  const ratio = ASPECTS[aspect];
  if (!ratio) throw invalid(`aspect must be one of ${Object.keys(ASPECTS).join(' / ')}`);
  const [ar, br] = ratio;
  let width = Math.min(maxWidth, Math.round((maxHeight * ar) / br));
  let height = Math.round((width * br) / ar);
  if (height > maxHeight) {
    height = maxHeight;
    width = Math.round((height * ar) / br);
  }
  return { width: nextEven(width), height: nextEven(height) };
}

/** #fff / #ffffff / white -> 0xFFFFFF。 */
export function normalizeBackground(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') return NAMED_COLORS.white;
  if (NAMED_COLORS[raw.toLowerCase()]) return NAMED_COLORS[raw.toLowerCase()];
  if (/^0x[0-9a-f]{6}$/i.test(raw)) return `0x${raw.slice(2).toUpperCase()}`;
  const match = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) throw invalid('background must be #rgb, #rrggbb, 0xrrggbb or white/black/grey');
  const hex = match[1].length === 3
    ? match[1].split('').map((ch) => `${ch}${ch}`).join('')
    : match[1];
  return `0x${hex.toUpperCase()}`;
}

/**
 * scale 只缩小不放大（w=min(iw,maxWidth)），可选 pad 到统一画布。
 * 表达式里的逗号必须转义，否则会被 ffmpeg 当成 filter 分隔符。
 */
export function buildScaleFilter({
  maxWidth = DEFAULT_MAX_WIDTH,
  maxHeight = DEFAULT_MAX_HEIGHT,
  canvas = null,
  background = '#ffffff',
} = {}) {
  const width = Math.max(2, Math.round(Number(maxWidth)));
  const height = Math.max(2, Math.round(Number(maxHeight)));
  const parts = [
    `scale=w=min(iw\\,${width}):h=min(ih\\,${height}):`
      + 'force_original_aspect_ratio=decrease:flags=lanczos',
  ];
  if (canvas) {
    const color = normalizeBackground(background);
    parts.push(`pad=${canvas.width}:${canvas.height}:(ow-iw)/2:(oh-ih)/2:color=${color}`);
  }
  parts.push('setsar=1');
  return parts.join(',');
}

/** 水印文字只走 textfile，绝不把用户文案拼进 argv。 */
export function buildWatermarkFilter({
  textFile = 'watermark.txt',
  position = DEFAULT_WATERMARK_POSITION,
  opacity = DEFAULT_WATERMARK_OPACITY,
  fontSize = DEFAULT_WATERMARK_FONT_SIZE,
} = {}) {
  if (typeof textFile !== 'string' || textFile === '' || /[\\/\u0000]/.test(textFile)) {
    throw invalid('watermark textFile must be a bare file name');
  }
  const spot = POSITIONS[position];
  if (!spot) throw invalid(`watermarkPosition must be one of ${Object.keys(POSITIONS).join(' / ')}`);
  const alpha = Math.min(1, Math.max(0, Number(opacity)));
  if (!Number.isFinite(alpha)) throw invalid('watermarkOpacity must be 0-1');
  const size = Math.max(8, Math.min(200, Math.round(Number(fontSize))));
  const color = `white@${alpha.toFixed(2)}`;
  return [
    'drawtext=',
    "fontfile='font.ttf':",
    `textfile='${textFile}':`,
    'expansion=none:',
    `fontsize=${size}:`,
    `fontcolor=${color}:`,
    'box=1:boxcolor=black@0.35:boxborderw=10:',
    'shadowcolor=black@0.45:shadowx=0:shadowy=2:',
    `x=${spot.x}:y=${spot.y}`,
  ].join('');
}

export function buildFilter({
  maxWidth,
  maxHeight,
  canvas,
  background,
  watermark = false,
  watermarkPosition,
  watermarkOpacity,
  watermarkFontSize,
} = {}) {
  const filters = [buildScaleFilter({ maxWidth, maxHeight, canvas, background })];
  if (watermark) {
    filters.push(buildWatermarkFilter({
      textFile: 'watermark.txt',
      position: watermarkPosition,
      opacity: watermarkOpacity,
      fontSize: watermarkFontSize,
    }));
  }
  return filters.join(',');
}

/** quality 1-100 -> mjpeg q:v 2-31（越大越差）。 */
export function qualityToJpegQ(quality) {
  const q = Math.min(100, Math.max(1, Number(quality)));
  return Math.max(2, Math.min(31, Math.round(31 - ((q - 1) * 29) / 99)));
}

export function outputName(orderIndex, format = 'jpeg') {
  const ext = FORMATS[format];
  if (!ext) throw invalid(`format must be one of ${Object.keys(FORMATS).join(' / ')}`);
  return `${String(orderIndex + 1).padStart(2, '0')}${ext}`;
}

/**
 * 组装单张图片的 ffmpeg argv。输入/输出路径与 filter 都走 argv 数组，不经过 shell。
 */
export function buildFfmpegArgs({
  ffmpeg = 'ffmpeg',
  inputPath,
  outputPath,
  filter,
  format = 'jpeg',
  quality = DEFAULT_QUALITY,
} = {}) {
  if (typeof inputPath !== 'string' || !path.isAbsolute(inputPath)) {
    throw invalid('inputPath must be an absolute path');
  }
  if (typeof outputPath !== 'string' || !path.isAbsolute(outputPath)) {
    throw invalid('outputPath must be an absolute path');
  }
  if (typeof filter !== 'string' || filter.trim() === '') throw invalid('filter is required');
  const ext = FORMATS[format];
  if (!ext) throw invalid(`format must be one of ${Object.keys(FORMATS).join(' / ')}`);
  if (path.extname(outputPath).toLowerCase() !== ext) {
    throw invalid(`outputPath must end with ${ext} for ${format}`);
  }

  // 输入格式与协议白名单显式钉死：
  //   - `-f image2` 避免 ffmpeg 按内容探测到别的 demuxer；
  //   - `-protocol_whitelist file,crypto,data` 禁止 http/rtmp 等协议被图片引用；
  //   - `-nostdin` 防止子进程与 runner 的 stdin 抢输入。
  // 输出由 execute 先写到私有 workDir，再用 O_EXCL 复制进 artifactDir，
  // 因此这里的 outputPath 永远是临时路径，不会直接落到用户目录。
  const args = [
    ffmpeg, '-hide_banner', '-nostdin', '-y',
    '-protocol_whitelist', 'file,crypto,data',
    '-f', 'image2',
    '-i', inputPath,
    '-vf', filter,
    '-map_metadata', '-1',
    '-frames:v', '1',
  ];
  if (format === 'jpeg') {
    args.push('-c:v', 'mjpeg', '-q:v', String(qualityToJpegQ(quality)), '-pix_fmt', 'yuvj420p');
  } else if (format === 'webp') {
    args.push('-c:v', 'libwebp', '-quality', String(Math.round(quality)), '-compression_level', '4');
  } else {
    args.push('-c:v', 'png', '-compression_level', '6');
  }
  args.push(outputPath);
  return args;
}

/** 固定结果形状：count/failed/errors 明确，绝不静默返回 0。 */
export function buildImagesResult({ requested, artifactDir, images = [], errors = [] }) {
  const sortedErrors = [...errors].sort((left, right) => left.index - right.index);
  return {
    ok: images.length > 0,
    artifactDir,
    requested,
    count: images.length,
    failed: sortedErrors.length,
    images,
    paths: images.map((image) => image.path),
    errors: sortedErrors,
  };
}

/** 归一参数并应用默认值。artifactDir 由 runner 注入，execute 负责必填校验。 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const artifactDir = asOptionalAbsoluteDir(input.artifactDir, 'artifactDir');
  const allowedHosts = normalizeAllowedHosts(input.allowedHosts);
  // 本地输入只能来自 runner 注入的 artifactDir。inputRoot / inputDir 是调用方可控
  // 参数，绝不参与 containment，否则任务可以指向任意目录读取本机文件。
  const images = normalizeImageList(input.images ?? input.imageUrls, {
    root: artifactDir,
    allowedHosts,
  });

  const maxWidth = Math.min(
    MAX_DIMENSION,
    Math.max(MIN_DIMENSION, asInteger(input.maxWidth, DEFAULT_MAX_WIDTH, 'maxWidth')),
  );
  const maxHeight = Math.min(
    MAX_DIMENSION,
    Math.max(MIN_DIMENSION, asInteger(input.maxHeight, DEFAULT_MAX_HEIGHT, 'maxHeight')),
  );
  const quality = Math.min(100, Math.max(1, asInteger(input.quality, DEFAULT_QUALITY, 'quality')));
  const format = asEnum(input.format, Object.keys(FORMATS), 'jpeg', 'format');
  const aspect = asEnum(input.aspect, Object.keys(ASPECTS), 'source', 'aspect');
  const canvas = resolveCanvas({ aspect, maxWidth, maxHeight });
  const background = normalizeBackground(input.background);
  const watermark = asText(input.watermark, 'watermark', WATERMARK_MAX);
  const watermarkPosition = asEnum(
    input.watermarkPosition,
    Object.keys(POSITIONS),
    DEFAULT_WATERMARK_POSITION,
    'watermarkPosition',
  );
  const watermarkOpacity = Math.min(
    1,
    Math.max(0, asNumber(input.watermarkOpacity, DEFAULT_WATERMARK_OPACITY, 'watermarkOpacity')),
  );
  const watermarkFontSize = Math.min(
    200,
    Math.max(
      8,
      asInteger(input.watermarkFontSize, DEFAULT_WATERMARK_FONT_SIZE, 'watermarkFontSize'),
    ),
  );

  const maxImages = Math.min(
    MAX_IMAGES,
    Math.max(1, asInteger(input.maxImages, DEFAULT_MAX_IMAGES, 'maxImages')),
  );
  if (images.length > maxImages) {
    throw invalid(`images has ${images.length} items but maxImages is ${maxImages}`);
  }

  const timeoutMs = Math.min(
    TIMEOUT_MAX_MS,
    Math.max(TIMEOUT_MIN_MS, asInteger(input.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs')),
  );

  const requestedOutDir = asOptionalAbsoluteDir(input.outDir, 'outDir');
  if (requestedOutDir && !artifactDir) {
    throw invalid('outDir requires the runner-injected artifactDir');
  }
  if (requestedOutDir && artifactDir && !isPathInside(requestedOutDir, artifactDir)) {
    throw invalid('outDir must stay inside artifactDir');
  }

  return {
    images,
    maxWidth,
    maxHeight,
    quality,
    format,
    aspect,
    canvas,
    background: input.background ?? '#ffffff',
    watermark: watermark || null,
    watermarkPosition,
    watermarkOpacity,
    watermarkFontSize,
    maxImages,
    timeoutMs,
    artifactDir,
    allowedHosts,
    outDir: requestedOutDir ?? artifactDir,
  };
}
