// core.ocr@0.1.0：通用识图/OCR 客户端库 skill（通过依赖树被其他 skill 引用）。
import * as ocr from './ocr.mjs';

export const id = 'core.ocr';
export const version = '0.1.0';
export const {
  CAPTCHA_PROMPT,
  parseServerAddress,
  extractJsonObject,
  parseCaptchaReply,
  buildOcrRequest,
  loadOcrConfig,
  requestOcr,
} = ocr;

export async function execute() {
  return { ok: true, skill: id, version, message: 'core.ocr 是通用依赖库，请由其他 skill 调用其导出函数，不直接执行' };
}
