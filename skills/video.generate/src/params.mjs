// video.generate 纯函数层：参数归一/校验、素材判定、分镜与提示词组装、DeepSeek 识图结果解析。
// 不启动进程、不读写文件、不发网络请求，可在 `node --test` 中直接单测。

export const SKILL_ID = 'video.generate';

// 需求第 1 步：车辆图片必须「大于 7 张」，即至少 8 张。
export const MIN_IMAGES = 8;
export const IMAGES_MAX = 60;
// sd-2.6-flash-480 单次最多 10 张参考图。
export const MAX_VIDEO_REF_IMAGES = 10;

export const DURATION_DEFAULT = 16;
export const DURATION_MIN = 15; // 需求：一次性生成 15s+
export const DURATION_MAX = 30; // sd-2.6-flash-480 上限 30s

export const ASPECTS = Object.freeze({ '9:16': 'portrait', '16:9': 'landscape' });
export const DEFAULT_ASPECT = '9:16';
export const UPSCALE_RESOLUTIONS = Object.freeze(['720p', '1080p', '4k']);
export const DEFAULT_UPSCALE_RESOLUTION = '1080p';
export const DEFAULT_ANALYSIS_MODEL = 'deepseek-v4.1-flash-pj';
export const DEFAULT_VIDEO_MODEL = 'sd-2.6-flash-480';
export const UPSCALE_MODEL = 'video-upscale';
export const OUTPUT_WIDTH = 1080;
export const OUTPUT_HEIGHT = 1920;

export const TIMEOUT_DEFAULT = 1500000;
export const TIMEOUT_MIN = 60000;
export const TIMEOUT_MAX = 2400000;

export const IMAGE_EXTENSIONS = Object.freeze(
  new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']),
);
export const TITLE_MAX = 200;
export const PRICE_MAX = 60;
export const CAPTION_MAX = 2200;
export const EXTRA_PROMPT_MAX = 2000;

export const STYLE_DEFAULT = [
  '整体高燃汽车广告质感，冷峻夜晚城市空旷道路，湿沥青反光，强对比光影，硬质轮廓光，',
  '冷色调电影级调色，电影级运动模糊与镜头冲击力，IMAX 质感。',
  '所有镜头由远及近平稳推进，像专业车况查验，不飙车、不漂移。',
  '画面中不出现任何新增文字、字幕、水印、slogan、新增车标或贴纸，不改动车辆原有标识，',
  '不改变车辆颜色、比例与可见细节。',
].join('');

/** 参数/URL 校验失败。execute 会转换成 ctx.sdk.SkillError。 */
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

function cleanText(value, max, name) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const s = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (s.length > max) throw invalid(`${name} exceeds ${max} characters`);
  return s;
}

function clampInt(value, fallback, min, max, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw invalid(`${name} must be an integer`);
  if (n < min || n > max) throw invalid(`${name} must be between ${min} and ${max}`);
  return n;
}

export function hasImageExtension(filePath) {
  const p = String(filePath).split(/[?#]/)[0].toLowerCase();
  const dot = p.lastIndexOf('.');
  return dot >= 0 && IMAGE_EXTENSIONS.has(p.slice(dot));
}

/** 判断输入项是 https URL 还是本地绝对路径，并做基础安全校验。 */
export function classifyImageSource(raw, index) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalid(`images[${index}] must be a non-empty string`);
  }
  const value = raw.trim();
  if (value.includes('\u0000')) throw invalid(`images[${index}] must not contain NUL`);
  if (/^https?:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw invalid(`images[${index}] is not a valid URL`);
    }
    if (url.protocol !== 'https:') {
      throw new InputError('url_not_allowed', `images[${index}] must use https`);
    }
    if (url.username || url.password) {
      throw new InputError('url_not_allowed', `images[${index}] must not contain credentials`);
    }
    const base = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
    if (base.includes('.') && !hasImageExtension(url.pathname)) {
      throw invalid(`images[${index}] is not a supported image type`);
    }
    return { kind: 'url', value: url.toString(), index, host: url.hostname };
  }
  if (value.startsWith('/')) {
    if (!hasImageExtension(value)) throw invalid(`images[${index}] is not a supported image type`);
    return { kind: 'path', value, index };
  }
  throw invalid(`images[${index}] must be an https URL or absolute local path`);
}

export function normalizeParams(raw) {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw invalid('params must be an object');
  }
  const input = raw ?? {};

  // 第一层：车辆详情自带视频时，直接下载使用。
  let videoUrl = '';
  if (input.videoUrl !== undefined && input.videoUrl !== null && input.videoUrl !== '') {
    videoUrl = cleanText(input.videoUrl, 1000, 'videoUrl');
    let vu;
    try {
      vu = new URL(videoUrl);
    } catch {
      throw invalid('videoUrl must be a valid URL');
    }
    if (vu.protocol !== 'https:') throw new InputError('url_not_allowed', 'videoUrl must use https');
    if (vu.username || vu.password) throw new InputError('url_not_allowed', 'videoUrl must not contain credentials');
  }

  const imagesRaw = input.images === undefined || input.images === null ? [] : input.images;
  if (!Array.isArray(imagesRaw)) throw invalid('images must be an array');
  if (imagesRaw.length > IMAGES_MAX) {
    throw invalid(`images supports at most ${IMAGES_MAX} items (got ${imagesRaw.length})`);
  }
  const images = imagesRaw.map((item, i) => classifyImageSource(item, i));
  if (!videoUrl && images.length === 0) {
    throw invalid('images is required when videoUrl is not provided');
  }

  const aspect = input.aspect === undefined || input.aspect === null || input.aspect === ''
    ? DEFAULT_ASPECT
    : String(input.aspect).trim();
  if (!ASPECTS[aspect]) throw invalid(`aspect must be one of ${Object.keys(ASPECTS).join(' / ')}`);

  const upscale = input.upscale === undefined || input.upscale === null ? true : input.upscale;
  if (typeof upscale !== 'boolean') throw invalid('upscale must be a boolean');

  const upscaleResolution = input.upscaleResolution === undefined || input.upscaleResolution === null
    || input.upscaleResolution === ''
    ? DEFAULT_UPSCALE_RESOLUTION
    : String(input.upscaleResolution).trim();
  if (!UPSCALE_RESOLUTIONS.includes(upscaleResolution)) {
    throw invalid(`upscaleResolution must be one of ${UPSCALE_RESOLUTIONS.join(' / ')}`);
  }

  const analysisModel = input.analysisModel
    ? cleanText(input.analysisModel, 80, 'analysisModel')
    : DEFAULT_ANALYSIS_MODEL;
  const videoModel = input.videoModel
    ? cleanText(input.videoModel, 80, 'videoModel')
    : DEFAULT_VIDEO_MODEL;

  let sourceUrl = '';
  if (input.sourceUrl !== undefined && input.sourceUrl !== null && input.sourceUrl !== '') {
    sourceUrl = cleanText(input.sourceUrl, 1000, 'sourceUrl');
    let u;
    try {
      u = new URL(sourceUrl);
    } catch {
      throw invalid('sourceUrl must be a valid URL');
    }
    if (u.protocol !== 'https:') throw new InputError('url_not_allowed', 'sourceUrl must use https');
  }

  return {
    videoUrl,
    images,
    title: cleanText(input.title, TITLE_MAX, 'title'),
    price: cleanText(input.price, PRICE_MAX, 'price'),
    vin: cleanText(input.vin, 64, 'vin'),
    sourceUrl,
    caption: cleanText(input.caption, CAPTION_MAX, 'caption'),
    durationSec: clampInt(input.durationSec, DURATION_DEFAULT, DURATION_MIN, DURATION_MAX, 'durationSec'),
    aspect,
    orientation: ASPECTS[aspect],
    upscale,
    upscaleResolution,
    analysisModel,
    videoModel,
    style: input.style ? cleanText(input.style, 3000, 'style') : STYLE_DEFAULT,
    extraPrompt: cleanText(input.extraPrompt, EXTRA_PROMPT_MAX, 'extraPrompt'),
    timeoutMs: clampInt(input.timeoutMs, TIMEOUT_DEFAULT, TIMEOUT_MIN, TIMEOUT_MAX, 'timeoutMs'),
  };
}

// ---------------------------------------------------------------------------
// DeepSeek 识图
// ---------------------------------------------------------------------------

export const PHOTO_KINDS = Object.freeze(['exterior', 'interior', 'detail', 'other']);
export const PHOTO_VIEWS = Object.freeze([
  'front45_left', 'front45_right', 'front', 'side', 'rear45', 'rear',
  'wheel', 'headlight',
  'interior_steering', 'interior_dash', 'interior_seats', 'interior_rear_seats',
  'interior_trunk', 'interior_door', 'interior_roof', 'other',
]);

export const ANALYSIS_PROMPT = [
  '你是二手车出口广告的分镜助理。请识别这张车辆实拍照片，只返回一个 JSON 对象，不要 markdown、不要多余文字。',
  '字段：',
  `- kind: ${PHOTO_KINDS.join(' | ')}（外观/内饰/细节/其他）`,
  `- view: ${PHOTO_VIEWS.join(' | ')}`,
  '- description: 一句中文描述（颜色、角度、可见细节），不超过 80 字',
  '- quality: good | ok | poor',
  '- usable: boolean（这张图是否适合作为视频参考图，模糊/跑题/带水印为 false）',
  '示例：{"kind":"exterior","view":"front45_left","description":"深蓝色 SUV 左前45度，可见大灯、轮毂和绿色车牌","quality":"good","usable":true}',
].join('\n');

export function buildAnalysisPayload({ model, imageDataUrl }) {
  return {
    model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: ANALYSIS_PROMPT },
          { type: 'image_url', image_url: { url: imageDataUrl } },
        ],
      },
    ],
    temperature: 0,
    max_tokens: 300,
  };
}

/** 从模型输出里抠出第一个 JSON 对象并归一化。解析失败返回 null。 */
export function parseAnalysisText(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  let obj = null;
  try {
    obj = JSON.parse(s);
  } catch {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        obj = JSON.parse(s.slice(start, end + 1));
      } catch {
        obj = null;
      }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const kind = PHOTO_KINDS.includes(obj.kind) ? obj.kind : 'other';
  let view = typeof obj.view === 'string' ? obj.view.trim().toLowerCase() : 'other';
  if (!PHOTO_VIEWS.includes(view)) view = guessViewFromText(`${obj.view ?? ''} ${obj.description ?? ''}`);
  const description = typeof obj.description === 'string'
    ? obj.description.replace(/\s+/g, ' ').trim().slice(0, 200)
    : '';
  const quality = ['good', 'ok', 'poor'].includes(obj.quality) ? obj.quality : 'ok';
  const usable = typeof obj.usable === 'boolean' ? obj.usable : kind !== 'other';
  return { kind, view, description, quality, usable };
}

const VIEW_KEYWORDS = [
  ['interior_steering', /方向盘|steering/i],
  ['interior_dash', /中控|仪表|屏幕|dashboard|dash ?board|center screen|touchscreen/i],
  ['interior_rear_seats', /后排|rear seat|back seat/i],
  ['interior_seats', /座椅|seat/i],
  ['interior_trunk', /后备箱|尾箱|trunk|boot|cargo/i],
  ['interior_door', /门板|door panel/i],
  ['interior_roof', /车顶|天窗|roof/i],
  ['wheel', /轮毂|车轮|轮胎|wheel|tire|tyre/i],
  ['headlight', /大灯|头灯|headlight|headlamp/i],
  ['rear45', /后45|rear three|rear three-quarter|后侧/i],
  ['front45', /前45|front three|front three-quarter|前侧/i],
  ['side', /侧面|正侧|side profile/i],
  ['rear', /尾部|正后|rear view|back view|tailgate/i],
  ['front', /正面|正前|front view|front fascia/i],
];

export function guessViewFromText(text) {
  const s = String(text ?? '');
  for (const [view, re] of VIEW_KEYWORDS) {
    if (re.test(s)) return view;
  }
  return 'other';
}

/** 对识图失败/缺失项做兜底：按文件名/序号猜测，标记 usable=false 留档。 */
export function fallbackAnalysis(item, reason = '') {
  return {
    kind: 'other',
    view: 'other',
    description: '',
    quality: 'poor',
    usable: false,
    error: reason,
  };
}

// ---------------------------------------------------------------------------
// 参考图选择 + 分镜 + 提示词
// ---------------------------------------------------------------------------

const REF_PRIORITY = [
  ['exterior', 'front45_left', 1],
  ['exterior', 'front45_right', 2],
  ['exterior', 'side', 3],
  ['exterior', 'front', 4],
  ['exterior', 'rear45', 5],
  ['exterior', 'rear', 6],
  ['detail', 'wheel', 20],
  ['detail', 'headlight', 21],
  ['interior', 'interior_steering', 30],
  ['interior', 'interior_dash', 31],
  ['interior', 'interior_trunk', 32],
  ['interior', 'interior_seats', 33],
  ['interior', 'interior_rear_seats', 34],
  ['interior', 'interior_door', 50],
  ['interior', 'interior_roof', 60],
  ['exterior', 'other', 70],
  ['detail', 'other', 71],
  ['other', 'other', 80],
];

/**
 * 从全部识图结果里挑出最多 10 张参考图，返回按「外观→细节→内饰」排好序的列表。
 * 每项 { photoIndex, refIndex(1-based), kind, view }。
 */
export function selectReferenceImages(photos, maxRefs = MAX_VIDEO_REF_IMAGES) {
  const candidates = [];
  for (const p of photos) {
    if (!p.usable) continue;
    if (!p.publicUrl) continue; // 本地图无法作为参考图
    const view = normalizeViewKey(p.view);
    let rank = 90;
    for (const [kind, v, prio] of REF_PRIORITY) {
      const matchView = v === 'front45' ? (view === 'front45_left' || view === 'front45_right') : (view === v);
      if (p.kind === kind && matchView) {
        rank = prio;
        break;
      }
    }
    if (rank === 90) {
      // 识图 kind 与 view 不一致时按 view 兜底。
      if (view === 'interior_trunk') rank = 32;
      else if (view.startsWith('interior_')) rank = 40;
      else if (view === 'wheel') rank = 20;
      else if (view === 'headlight') rank = 21;
      else if (['front', 'side', 'rear', 'rear45', 'front45_left', 'front45_right'].includes(view)) rank = 10;
    }
    const group = p.kind === 'exterior' ? 1 : p.kind === 'detail' ? 2 : p.kind === 'interior' ? 3 : 4;
    candidates.push({ photo: p, view, rank, group });
  }
  candidates.sort((a, b) => (a.rank - b.rank) || (a.photo.index - b.photo.index));

  // 同 view 只保留第一张，再按 maxRefs 截断。
  const seenViews = new Set();
  const picked = [];
  for (const c of candidates) {
    const key = `${c.group}:${c.view}`;
    if (seenViews.has(key) && c.view !== 'front45_left' && c.view !== 'front45_right') continue;
    seenViews.add(key);
    picked.push(c);
    if (picked.length >= maxRefs) break;
  }
  picked.sort((a, b) => (a.rank - b.rank) || (a.photo.index - b.photo.index));
  return picked.map((c, i) => ({
    photoIndex: c.photo.index,
    refIndex: i + 1,
    kind: c.photo.kind,
    view: c.view,
    publicUrl: c.photo.publicUrl,
  }));
}

function normalizeViewKey(view) {
  if (typeof view !== 'string') return 'other';
  const v = view.trim();
  return PHOTO_VIEWS.includes(v) ? v : guessViewFromText(v);
}

function refsFor(refs, views) {
  const want = new Set(views);
  return refs.filter((r) => want.has(r.view));
}

/**
 * 按参考图类别生成分镜场景（只包含有素材支撑的场景），并分配时间。
 * 返回 { scenes, references }。scenes 含 id, startSec, endSec, label, refIndices。
 */
export function buildStoryboard(refs, durationSec) {
  const has = (views) => refs.some((r) => views.includes(r.view));
  const refIdx = (views) => refs.filter((r) => views.includes(r.view)).map((r) => r.refIndex);

  const extViews = ['front45_left', 'front45_right', 'front', 'side', 'rear45', 'rear'];
  const scenes = [];

  if (has(extViews)) {
    scenes.push({
      id: 'far_pushin',
      label: '远景推近',
      weight: 2.0,
      refIndices: refIdx(['front45_left', 'front45_right', 'front']).slice(0, 3),
      text: '冷雾笼罩的夜晚城市空旷道路远景，车辆独自停在路中，大灯亮起，镜头从远处低机位由远及近缓缓推近，湿沥青倒映灯光',
    });
  }
  if (has(['front45_left', 'front45_right', 'side', 'rear45'])) {
    scenes.push({
      id: 'approach',
      label: '车身滑行',
      weight: 1.6,
      refIndices: refIdx(['front45_left', 'front45_right', 'side', 'rear45']).slice(0, 3),
      text: '镜头从车前45°由远及近贴近车身，再沿侧面缓缓滑行，展示车漆、车门缝隙、轮眉与腰线，背景冷色灯光拖影',
    });
  }
  if (has(['wheel']) || has(['side'])) {
    scenes.push({
      id: 'wheel',
      label: '轮毂细节',
      weight: 1.0,
      refIndices: refIdx(['wheel', 'side']).slice(0, 2),
      text: '轮毂与胎纹特写，镜头由远及近缓缓推近，细节清晰锐利，湿沥青与冷色灯光反射其上',
    });
  }
  if (has(['headlight']) || has(['front'])) {
    scenes.push({
      id: 'headlight',
      label: '前脸细节',
      weight: 1.0,
      refIndices: refIdx(['headlight', 'front']).slice(0, 2),
      text: '前大灯与光滑前机盖特写，大灯在冷雾中点亮，车漆反光，浅景深',
    });
  }
  const hasInterior = has(['interior_steering', 'interior_dash', 'interior_door']);
  if (hasInterior) {
    scenes.push({
      id: 'interior_cabin',
      label: '座舱查验',
      weight: 1.6,
      refIndices: refIdx(['interior_steering', 'interior_dash', 'interior_door']).slice(0, 3),
      text: '打开的驾驶侧车门由外向内推入车内，滑过方向盘、木纹饰板仪表台与大尺寸中控屏，无人物入镜，屏幕内容虚焦不可读',
    });
  }
  if (has(['interior_steering']) && has(['interior_dash', 'interior_steering'])) {
    scenes.push({
      id: 'interior_closeup',
      label: '内饰特写',
      weight: 1.0,
      refIndices: refIdx(['interior_steering', 'interior_dash']).slice(0, 2),
      text: '内饰特写：方向盘与右侧中控屏同时清晰可见、全程不消失，焦点从方向盘平滑移到中控屏，浅景深',
    });
  }
  if (has(['interior_seats', 'interior_rear_seats'])) {
    scenes.push({
      id: 'interior_seats',
      label: '座椅空间',
      weight: 1.0,
      refIndices: refIdx(['interior_seats', 'interior_rear_seats']).slice(0, 2),
      text: '前排座椅与后排座椅、全景玻璃车顶，镜头缓慢滑过展示座椅成色与后排空间',
    });
  }
  if (has(['interior_trunk'])) {
    scenes.push({
      id: 'trunk',
      label: '后备箱',
      weight: 1.0,
      refIndices: refIdx(['interior_trunk']).slice(0, 1),
      text: '打开的尾门由远及近推入整洁宽大的后备箱，可见后排座椅可放倒',
    });
  }
  if (has(['front', 'front45_left', 'front45_right'])) {
    scenes.push({
      id: 'front_hero',
      label: '正面定格',
      weight: 2.2,
      refIndices: refIdx(['front', 'front45_left', 'front45_right']).slice(0, 2),
      text: '正面对称英雄镜头，车辆在画面中央停稳，镜头由远及近缓缓推近并短暂定格，大灯常亮，湿沥青倒影',
    });
  }

  // 保底：素材都是 other 时也要有一条镜头。
  if (scenes.length === 0) {
    scenes.push({
      id: 'generic_pushin',
      label: '车辆展示',
      weight: 1,
      refIndices: refs.slice(0, 3).map((r) => r.refIndex),
      text: '镜头由远及近平稳推近车辆，展示车身外观与可见细节，冷峻夜晚，湿沥青反光',
    });
  }

  // 时间分配：0.5s 粒度，每条至少 1.5s，总时长严格等于 durationSec。
  const totalWeight = scenes.reduce((s, x) => s + x.weight, 0);
  const step = 0.5;
  const durations = scenes.map((s) => {
    const raw = (durationSec * s.weight) / totalWeight;
    return Math.max(1.5, Math.round(raw / step) * step);
  });
  const sum = () => durations.reduce((a, b) => a + b, 0);
  let guard = 0;
  while (Math.round(sum() / step) !== Math.round(durationSec / step) && guard < 1000) {
    guard += 1;
    const diff = durationSec - sum();
    if (diff > 0) {
      // 把余量加到权重最大的镜头（通常是正面定格）。
      let maxIdx = 0;
      for (let i = 1; i < scenes.length; i += 1) {
        if (scenes[i].weight > scenes[maxIdx].weight) maxIdx = i;
      }
      durations[maxIdx] = Number((durations[maxIdx] + step).toFixed(1));
    } else {
      // 超了就从当前最长且仍大于 1.5s 的镜头扣 0.5s。
      let cutIdx = -1;
      for (let i = 0; i < durations.length; i += 1) {
        if (durations[i] <= 1.5 + 1e-9) continue;
        if (cutIdx < 0 || durations[i] > durations[cutIdx]) cutIdx = i;
      }
      if (cutIdx < 0) {
        // 所有镜头都已到最小 1.5s，只能放宽到 1.0s。
        for (let i = 0; i < durations.length; i += 1) {
          if (durations[i] <= 1.0 + 1e-9) continue;
          if (cutIdx < 0 || durations[i] > durations[cutIdx]) cutIdx = i;
        }
      }
      if (cutIdx < 0) break;
      durations[cutIdx] = Number((durations[cutIdx] - step).toFixed(1));
    }
  }

  let cursor = 0;
  const out = scenes.map((s, i) => {
    const startSec = Number(cursor.toFixed(1));
    const endSec = Number((cursor + durations[i]).toFixed(1));
    cursor = endSec;
    return {
      id: s.id,
      label: s.label,
      startSec,
      endSec,
      refIndices: s.refIndices,
      text: s.text,
    };
  });
  return out;
}

function fmtSec(n) {
  return (Math.round(n * 10) / 10).toString().replace(/\.0$/, '');
}

function refMentions(indices) {
  return indices.map((i) => `@image${i}`).join(' ');
}

/**
 * 把分镜、参考图与识图结论合成一次性生成用的中文提示词。
 * @param {{ references: Array, scenes: Array, title?: string, price?: string, style?: string, extraPrompt?: string }} args
 */
export function buildVideoPrompt({ references, scenes, title = '', price = '', style, extraPrompt = '' }) {
  const refCount = references.length;
  const exteriorRefs = references.filter((r) => r.kind === 'exterior').map((r) => r.refIndex);
  const interiorRefs = references.filter((r) => r.kind === 'interior').map((r) => r.refIndex);
  const detailRefs = references.filter((r) => r.kind === 'detail').map((r) => r.refIndex);

  const parts = [];
  const subject = title ? `同一台 ${title} 二手车` : '同一台二手车';
  parts.push(`一条 ${fmtSec(scenes[scenes.length - 1]?.endSec ?? 16)} 秒的竖屏汽车广告，${subject}。`);
  if (refCount > 0) {
    const all = references.map((r) => `@image${r.refIndex}`).join(' ');
    parts.push(`参考图 ${all} 为同一台车的实拍照片：车辆外观、颜色、比例与可见细节严格与参考图一致`);
    if (exteriorRefs.length) parts.push(`（外观参考 ${refMentions(exteriorRefs)}）`);
    if (detailRefs.length) parts.push(`（细节参考 ${refMentions(detailRefs)}）`);
    if (interiorRefs.length) parts.push(`（内饰参考 ${refMentions(interiorRefs)}）`);
    parts.push('，外观、内饰与后备箱以对应参考图为准。');
  }
  if (price) parts.push(`该车源报价：${price}。`);

  parts.push('严格按照以下分镜时间线剪辑，镜头之间硬切：');
  const shots = scenes.map((s) => {
    const refs = s.refIndices.length ? `（参考 ${refMentions(s.refIndices)}）` : '';
    return `${fmtSec(s.startSec)}-${fmtSec(s.endSec)}秒：${s.text}${refs}`;
  });
  parts.push(`${shots.join('；')}。`);
  parts.push(extraPrompt || '');
  parts.push(style || STYLE_DEFAULT);
  return parts.filter(Boolean).join('').replace(/\s+/g, ' ').trim();
}

/**
 * 视频模型参考图顺序与 @imageN 对应关系：按 refIndex 排序输出 images 数组。
 */
export function orderedRefUrls(references) {
  return [...references].sort((a, b) => a.refIndex - b.refIndex).map((r) => r.publicUrl);
}

// ---------------------------------------------------------------------------
// 结果整形
// ---------------------------------------------------------------------------

export function buildGenerateResult({
  options, photos, references, scenes, prompt, video, upscale, outputPath, outputBytes,
  mode = 'ai', fallback = false, fallbackReason = '', sourceVideoUrl = '', slideshowEffects = [],
}) {
  const safePhotos = photos ?? [];
  const safeReferences = references ?? [];
  const safeScenes = scenes ?? [];
  return {
    ok: true,
    path: outputPath,
    videoPath: outputPath,
    mode,
    fallback: Boolean(fallback),
    fallbackReason: fallbackReason || '',
    sourceVideoUrl: sourceVideoUrl || '',
    slideshowEffects,
    width: upscale?.width ?? video?.width ?? OUTPUT_WIDTH,
    height: upscale?.height ?? video?.height ?? OUTPUT_HEIGHT,
    durationSec: options.durationSec,
    aspect: options.aspect,
    orientation: options.orientation,
    imageCount: safePhotos.length,
    referenceCount: safeReferences.length,
    photos: safePhotos.map((p) => ({
      index: p.index,
      name: p.name ?? '',
      kind: p.kind,
      view: p.view,
      description: p.description ?? '',
      usable: Boolean(p.usable),
      referenceIndex: safeReferences.find((r) => r.photoIndex === p.index)?.refIndex ?? null,
    })),
    summary: summarizePhotos(safePhotos),
    scenes: safeScenes,
    videoPrompt: prompt,
    videoTaskId: video?.taskId ?? '',
    upscaleTaskId: upscale?.taskId ?? '',
    model: options.videoModel,
    upscaleModel: options.upscale ? UPSCALE_MODEL : '',
    upscaleResolution: options.upscale ? options.upscaleResolution : '',
    bytes: outputBytes ?? 0,
    vin: options.vin,
    sourceUrl: options.sourceUrl,
    caption: options.caption,
    next: {
      skill: 'social.video_publish',
      params: {
        videoPath: outputPath,
        caption: options.caption,
        sourceUrl: options.sourceUrl,
      },
    },
  };
}

export function summarizePhotos(photos) {
  const counts = { exterior: 0, interior: 0, detail: 0, other: 0 };
  for (const p of photos) if (p.kind in counts) counts[p.kind] += 1;
  return `共 ${photos.length} 张实拍图：外观 ${counts.exterior}、细节 ${counts.detail}、内饰 ${counts.interior}、其他 ${counts.other}`;
}

export function extractVideoResult(resp) {
  const data = resp && typeof resp === 'object' && resp.data && typeof resp.data === 'object'
    ? resp.data
    : (resp ?? {});
  const status = String(data.status ?? resp?.status ?? '').toLowerCase();
  const detail = data.detail && typeof data.detail === 'object' ? data.detail : {};
  const url = data.video_url || data.result_url || detail.url
    || detail.result_url || data.url || '';
  const failReason = data.fail_reason || detail.fail_reason || resp?.fail_reason || '';
  return { status, url, failReason, progress: data.progress ?? detail.progress ?? null };
}
