// 平台注册表。新增平台时：
//   1. 在本目录加 <id>.mjs（导出 config / prepare / confirmPublish，可选
//      captionFor / afterCaption / ensurePublicVisibility）；
//   2. 在这里挂进 PLATFORMS；
//   3. 同步 manifest 的 platform 枚举与 description 里的 accountRef 说明。

import {
  config as facebookReels,
  prepare as fbPrepare,
  confirmPublish as fbConfirm,
  afterCaption as fbAfterCaption,
  captureBaseline as fbCaptureBaseline,
  verifyPublished as fbVerifyPublished,
} from './facebook_reels.mjs';
import {
  config as tiktok,
  prepare as ttPrepare,
  confirmPublish as ttConfirm,
  ensurePublicVisibility as ttEnsurePublic,
} from './tiktok.mjs';
import {
  config as instagramReels,
  prepare as igPrepare,
  confirmPublish as igConfirm,
  verifyPublished as igVerifyPublished,
} from './instagram_reels.mjs';
import {
  config as youtube,
  prepare as ytPrepare,
  confirmPublish as ytConfirm,
  captionFor as ytCaptionFor,
  afterCaption as ytAfterCaption,
  afterAttach as ytAfterAttach,
  verifyPublished as ytVerifyPublished,
} from './youtube.mjs';

export const PLATFORMS = Object.freeze({
  facebook_reels: Object.freeze({
    ...facebookReels,
    prepare: fbPrepare,
    confirmPublish: fbConfirm,
    afterCaption: fbAfterCaption,
    captureBaseline: fbCaptureBaseline,
    verifyPublished: fbVerifyPublished,
  }),
  tiktok: Object.freeze({
    ...tiktok, prepare: ttPrepare, confirmPublish: ttConfirm, ensurePublicVisibility: ttEnsurePublic,
  }),
  instagram_reels: Object.freeze({
    ...instagramReels, prepare: igPrepare, confirmPublish: igConfirm, verifyPublished: igVerifyPublished,
  }),
  youtube: Object.freeze({
    ...youtube,
    prepare: ytPrepare,
    confirmPublish: ytConfirm,
    captionFor: ytCaptionFor,
    afterCaption: ytAfterCaption,
    afterAttach: ytAfterAttach,
    verifyPublished: ytVerifyPublished,
  }),
});

export const PLATFORM_IDS = Object.freeze(Object.keys(PLATFORMS));

export function getPlatform(id) {
  return PLATFORMS[id] ?? null;
}
