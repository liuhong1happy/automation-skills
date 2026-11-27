// 平台注册表。新增平台时：
//   1. 在本目录加 <id>.mjs（导出 config / prepare / confirmPublish）；
//   2. 在这里挂进 PLATFORMS；
//   3. 同步 manifest 的 platform 枚举与 description 里的 accountRef 说明。

import { config as facebookReels, prepare as fbPrepare, confirmPublish as fbConfirm } from './facebook_reels.mjs';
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
} from './instagram_reels.mjs';

export const PLATFORMS = Object.freeze({
  facebook_reels: Object.freeze({ ...facebookReels, prepare: fbPrepare, confirmPublish: fbConfirm }),
  tiktok: Object.freeze({
    ...tiktok, prepare: ttPrepare, confirmPublish: ttConfirm, ensurePublicVisibility: ttEnsurePublic,
  }),
  instagram_reels: Object.freeze({ ...instagramReels, prepare: igPrepare, confirmPublish: igConfirm }),
});

export const PLATFORM_IDS = Object.freeze(Object.keys(PLATFORMS));

export function getPlatform(id) {
  return PLATFORMS[id] ?? null;
}
