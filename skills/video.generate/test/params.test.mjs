// video.generate 纯函数单测：参数校验、识图解析、参考图选择、分镜与提示词、响应提取。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  MAX_VIDEO_REF_IMAGES,
  buildStoryboard,
  buildVideoPrompt,
  classifyImageSource,
  extractVideoResult,
  fallbackAnalysis,
  normalizeParams,
  orderedRefUrls,
  parseAnalysisText,
  selectReferenceImages,
} from '../src/params.mjs';

const URL_IMG = (i) => `https://cdn.example.com/car/photo-${i}.jpg`;
const EIGHT = Array.from({ length: 8 }, (_, i) => URL_IMG(i));

test('normalizeParams allows <=7 images (slideshow fallback) and requires images or videoUrl', () => {
  const seven = normalizeParams({ images: EIGHT.slice(0, 7) });
  assert.equal(seven.images.length, 7);
  assert.equal(seven.videoUrl, '');
  assert.throws(() => normalizeParams({}), /images is required/);
  assert.throws(() => normalizeParams({ images: [] }), /images is required/);
  const video = normalizeParams({ videoUrl: 'https://cdn.example.com/car.mp4' });
  assert.equal(video.videoUrl, 'https://cdn.example.com/car.mp4');
  assert.equal(video.images.length, 0);
  assert.throws(() => normalizeParams({ videoUrl: 'http://x.com/a.mp4' }), (e) => e.code === 'url_not_allowed');
  assert.throws(() => normalizeParams({ videoUrl: 'https://u:p@x.com/a.mp4' }), (e) => e.code === 'url_not_allowed');
});

test('normalizeParams accepts mixed local paths and urls', () => {
  const mixed = [
    ...Array.from({ length: 7 }, (_, i) => URL_IMG(i)),
    ...Array.from({ length: 3 }, (_, i) => `/tmp/local-${i}.jpg`),
  ];
  assert.equal(normalizeParams({ images: mixed }).images.length, 10);
});

test('normalizeParams validates image sources', () => {
  assert.throws(() => classifyImageSource('http://x.com/a.jpg', 0), (e) => e.code === 'url_not_allowed');
  assert.throws(() => classifyImageSource('https://u:p@x.com/a.jpg', 0), (e) => e.code === 'url_not_allowed');
  assert.throws(() => classifyImageSource('https://x.com/a.mp4', 0), /not a supported image/);
  assert.throws(() => classifyImageSource('relative/a.jpg', 0), /https URL or absolute/);
  assert.equal(classifyImageSource('https://x.com/img?id=1', 0).kind, 'url');
  assert.equal(classifyImageSource('/tmp/a.png', 0).kind, 'path');
  assert.throws(() => normalizeParams({ images: [...EIGHT, '/tmp/x.jpg'], sourceUrl: 'http://x.com' }), (e) => e.code === 'url_not_allowed');
});

test('normalizeParams applies duration/aspect/upscale defaults and bounds', () => {
  const o = normalizeParams({ images: EIGHT });
  assert.equal(o.durationSec, 16);
  assert.equal(o.aspect, '9:16');
  assert.equal(o.orientation, 'portrait');
  assert.equal(o.upscale, true);
  assert.equal(o.upscaleResolution, '1080p');
  assert.equal(o.analysisModel, 'deepseek-v4.1-flash-pj');
  assert.equal(o.videoModel, 'sd-2.6-flash-480');
  assert.equal(o.timeoutMs, 1500000);

  assert.equal(normalizeParams({ images: EIGHT, durationSec: 15 }).durationSec, 15);
  assert.equal(normalizeParams({ images: EIGHT, durationSec: 30 }).durationSec, 30);
  assert.throws(() => normalizeParams({ images: EIGHT, durationSec: 14 }), /durationSec/);
  assert.throws(() => normalizeParams({ images: EIGHT, durationSec: 31 }), /durationSec/);
  assert.throws(() => normalizeParams({ images: EIGHT, aspect: '1:1' }), /aspect/);
  assert.throws(() => normalizeParams({ images: EIGHT, upscale: 'yes' }), /upscale/);
  assert.equal(normalizeParams({ images: EIGHT, aspect: '16:9' }).orientation, 'landscape');
  assert.throws(() => normalizeParams({ images: EIGHT, upscaleResolution: '480p' }), /upscaleResolution/);
  assert.throws(() => normalizeParams({ images: EIGHT, timeoutMs: 1000 }), /timeoutMs/);
});

test('parseAnalysisText extracts JSON from plain/fenced text and guesses view', () => {
  const plain = parseAnalysisText('{"kind":"exterior","view":"front45_left","description":"深蓝前45","quality":"good","usable":true}');
  assert.deepEqual(plain, { kind: 'exterior', view: 'front45_left', description: '深蓝前45', quality: 'good', usable: true });

  const fenced = parseAnalysisText('```json\n{"kind":"interior","view":"方向盘","description":"方向盘特写","usable":true}\n```');
  assert.equal(fenced.kind, 'interior');
  assert.equal(fenced.view, 'interior_steering');

  const loose = parseAnalysisText('结果如下：{"kind":"detail","view":"轮毂与胎纹","usable":true} 以上');
  assert.equal(loose.kind, 'detail');
  assert.equal(loose.view, 'wheel');

  assert.equal(parseAnalysisText('not json'), null);
  assert.equal(parseAnalysisText(''), null);
});

test('fallbackAnalysis is unusable and marked other', () => {
  const f = fallbackAnalysis({ index: 0 }, 'timeout');
  assert.equal(f.usable, false);
  assert.equal(f.kind, 'other');
  assert.equal(f.error, 'timeout');
});

function photo(index, kind, view, extra = {}) {
  return {
    index,
    kind,
    view,
    description: `${kind}/${view}`,
    usable: true,
    publicUrl: URL_IMG(index),
    ...extra,
  };
}

const FULL_PHOTOS = [
  photo(0, 'exterior', 'front45_left'),
  photo(1, 'exterior', 'front'),
  photo(2, 'exterior', 'side'),
  photo(3, 'exterior', 'rear45'),
  photo(4, 'detail', 'wheel'),
  photo(5, 'detail', 'headlight'),
  photo(6, 'interior', 'interior_steering'),
  photo(7, 'interior', 'interior_dash'),
  photo(8, 'interior', 'interior_seats'),
  photo(9, 'interior', 'interior_rear_seats'),
  photo(10, 'interior', 'interior_trunk'),
  photo(11, 'other', 'other', { usable: false }),
];

test('selectReferenceImages picks ≤10 usable public images, exterior→detail→interior', () => {
  const refs = selectReferenceImages(FULL_PHOTOS);
  assert.ok(refs.length <= MAX_VIDEO_REF_IMAGES);
  assert.equal(refs.length, 10);
  assert.equal(refs[0].view, 'front45_left');
  assert.equal(refs[0].refIndex, 1);
  assert.ok(refs.every((r) => r.publicUrl.startsWith('https://')));
  assert.ok(!refs.some((r) => r.photoIndex === 11));
  const kinds = refs.map((r) => r.kind);
  assert.equal(kinds[0], 'exterior');
  assert.ok(kinds.lastIndexOf('exterior') < kinds.indexOf('interior'));
  assert.deepEqual(orderedRefUrls(refs).length, 10);
  // 本地图（无 publicUrl）即使 usable 也不能作为参考图
  const localOnly = selectReferenceImages([photo(0, 'exterior', 'front', { publicUrl: '' })]);
  assert.equal(localOnly.length, 0);
});

test('buildStoryboard covers full arc and sums exactly to durationSec', () => {
  const refs = selectReferenceImages(FULL_PHOTOS);
  const scenes = buildStoryboard(refs, 16);
  const ids = scenes.map((s) => s.id);
  assert.deepEqual(ids, [
    'far_pushin', 'approach', 'wheel', 'headlight',
    'interior_cabin', 'interior_closeup', 'interior_seats', 'trunk', 'front_hero',
  ]);
  assert.equal(scenes[0].startSec, 0);
  assert.equal(scenes[scenes.length - 1].endSec, 16);
  for (let i = 1; i < scenes.length; i += 1) {
    assert.equal(scenes[i].startSec, scenes[i - 1].endSec);
    assert.ok(scenes[i].endSec > scenes[i].startSec);
  }
  for (const s of scenes) assert.ok(s.endSec - s.startSec >= 1.5);

  const short = buildStoryboard(refs, 15);
  assert.equal(short[short.length - 1].endSec, 15);
  const long = buildStoryboard(refs, 30);
  assert.equal(long[long.length - 1].endSec, 30);
});

test('buildStoryboard skips interior when only exterior photos exist, and falls back on other', () => {
  const extOnly = selectReferenceImages(FULL_PHOTOS.slice(0, 4));
  const scenes = buildStoryboard(extOnly, 16);
  assert.ok(scenes.every((s) => !s.id.startsWith('interior')));
  assert.equal(scenes[0].id, 'far_pushin');
  assert.equal(scenes[scenes.length - 1].endSec, 16);

  const fallbackRefs = [{ photoIndex: 0, refIndex: 1, kind: 'other', view: 'other', publicUrl: URL_IMG(0) }];
  const generic = buildStoryboard(fallbackRefs, 16);
  assert.equal(generic.length, 1);
  assert.equal(generic[0].endSec, 16);
});

test('buildVideoPrompt includes timeline, @image refs and anti-hallucination constraints', () => {
  const refs = selectReferenceImages(FULL_PHOTOS);
  const scenes = buildStoryboard(refs, 16);
  const prompt = buildVideoPrompt({
    references: refs,
    scenes,
    title: '2021 Tesla Model Y',
    price: 'USD 24,561',
    style: undefined,
    extraPrompt: '保持车身为深蓝色。',
  });
  assert.match(prompt, /一条 16 秒/);
  assert.match(prompt, /2021 Tesla Model Y/);
  assert.match(prompt, /@image1/);
  assert.match(prompt, /0-[\d.]+秒：/);
  assert.match(prompt, /-16秒：正面对称英雄镜头/);
  assert.match(prompt, /由远及近/);
  assert.match(prompt, /方向盘与右侧中控屏同时清晰可见/);
  assert.match(prompt, /不出现任何新增文字/);
  assert.match(prompt, /保持车身为深蓝色/);
  assert.ok(prompt.length < 6000);
});

test('extractVideoResult handles bare and data-wrapped responses', () => {
  const bare = extractVideoResult({ id: 't1', status: 'COMPLETED', video_url: 'https://v/x.mp4' });
  assert.equal(bare.status, 'completed');
  assert.equal(bare.url, 'https://v/x.mp4');
  const wrapped = extractVideoResult({ data: { status: 'in_progress', progress: 50, detail: { url: 'https://v/y.mp4' } } });
  assert.equal(wrapped.status, 'in_progress');
  assert.equal(wrapped.url, 'https://v/y.mp4');
  assert.equal(wrapped.progress, 50);
  const failed = extractVideoResult({ data: { status: 'failed', fail_reason: '画布参考素材上传未成功' } });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failReason, '画布参考素材上传未成功');
});
