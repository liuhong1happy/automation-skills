import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSlideshowPlan, pickSlideshowImages } from '../src/slideshow.mjs';

test('pickSlideshowImages samples evenly when more than 12 images', () => {
  const many = Array.from({ length: 18 }, (_, i) => `/tmp/${i}.jpg`);
  const picked = pickSlideshowImages(many);
  assert.equal(picked.length, 12);
  assert.equal(picked[0], '/tmp/0.jpg');
  assert.equal(picked[11], '/tmp/17.jpg');
  assert.equal(new Set(picked).size, 12);
  assert.deepEqual(pickSlideshowImages(many.slice(0, 5)), many.slice(0, 5));
});

test('buildSlideshowPlan cycles motions/styles/transitions and produces valid ffmpeg args', () => {
  const paths = Array.from({ length: 6 }, (_, i) => `/tmp/${i}.jpg`);
  const plan = buildSlideshowPlan({
    ffmpeg: '/usr/local/bin/ffmpeg',
    imagePaths: paths,
    width: 1080, height: 1920, durationSec: 16, outputPath: '/tmp/out.mp4',
  });
  assert.equal(plan.effects.length, 6);
  assert.equal(plan.effects[0].style, 'contain_blur');
  assert.equal(plan.effects[1].style, 'cover_zoom');
  assert.equal(plan.effects[0].motion, 'in');
  assert.equal(plan.effects[1].motion, 'out');
  assert.ok(plan.effects[1].transition);
  assert.ok(plan.effects.some((e) => e.transition === 'slideleft'));
  assert.ok(plan.effects.some((e) => e.transition === 'circleopen'));
  const filter = plan.args[plan.args.indexOf('-filter_complex') + 1];
  assert.match(filter, /zoompan=/);
  assert.match(filter, /xfade=transition=slideleft/);
  assert.match(filter, /xfade=transition=circleopen/);
  assert.match(filter, /gblur=sigma=/);
  assert.ok(plan.args.includes('-an'));
  assert.equal(plan.args[plan.args.length - 1], '/tmp/out.mp4');
});
