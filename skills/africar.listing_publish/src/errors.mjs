// africar.listing_publish 的参数错误。execute 会把它转换成 ctx.sdk.SkillError。
// 单独成文件，避免 sites.mjs 与 lib.mjs 互相 import。

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

export function invalid(message) {
  return new InputError('invalid_params', message);
}
