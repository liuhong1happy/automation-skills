// core.recaptcha@0.1.0：通用 Google reCAPTCHA 自动完成库 skill（依赖 core.ocr）。
import { captchaVisible, challengePresent, solveRecaptcha } from './recaptcha.mjs';

export const id = 'core.recaptcha';
export const version = '0.1.2';
export { captchaVisible, challengePresent, solveRecaptcha };

export async function execute() {
  return { ok: true, skill: id, version, message: 'core.recaptcha 是通用依赖库，请由其他 skill 调用 solveRecaptcha/captchaVisible，不直接执行' };
}
