// africar.account_register 的参数错误。execute 会把它转换成 ctx.sdk.SkillError。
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
