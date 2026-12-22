// skill: proton.account_register@0.1.0
//
// 在 account.proton.me 注册 Proton 邮箱账号：
//   - 注册表单的「用户名」输入框在 Proton challenge iframe（account-api.proton.me）内，
//     密码与确认密码在主页面表单；本 skill 按这个结构填写；
//   - dryRun 默认 true：只填表并校验提交按钮可用，不点提交；
//   - dryRun=false 才点提交；提交后必须确认结果：
//       * 接口 2xx 且进入 mail.proton.me → created + loggedIn=true；
//       * 需要邮箱/手机验证码或人机验证 → 抛 need_human（不自动过验证码）；
//       * 接口 422 Code 2028（网络被 Proton 反滥用拦截）→ 抛 rate_limited；
//   - 口令优先用任务参数 password，缺省从本机 ~/.ops/secrets/sites.json 读取
//     （proton-<username> → <username> → proton，且 username 必须一致）；
//     绝不写日志或返回结果。
//
// 错误码：invalid_params / missing_credentials / browser_launch_failed /
//         page_load_timeout / need_human / rate_limited / username_taken /
//         registration_failed / selector_timeout。

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  MAIL_URL,
  ParamError,
  SIGNUP_URL,
  buildResult,
  classifySignupResponse,
  normalizeParams,
  pickSecret,
} from './lib.mjs';

export const id = 'proton.account_register';
export const version = '0.1.0';

const FORM_WAIT_MS = 30000;
const SUBMIT_WAIT_MS = 25000;

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function log(ctx, level, message) {
  try {
    ctx.log?.(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress?.(pct, note);
  } catch {
    // 进度失败不影响主流程。
  }
}

async function resolvePassword(options) {
  if (options.password) return options.password;
  const secretsPath = path.join(os.homedir(), '.ops', 'secrets', 'sites.json');
  let secrets;
  try {
    secrets = JSON.parse(await readFile(secretsPath, 'utf8'));
  } catch {
    secrets = null;
  }
  const secret = pickSecret(secrets, options.username);
  if (secret) return secret;
  throw new Error('missing_credentials');
}

async function launchBrowser(ctx, profileDir, headless) {
  const { sdk, signal } = ctx;
  let handle = null;
  const launch = sdk.launchChrome({ profileDir, headless }).then((late) => {
    handle = late;
    if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
    return late;
  });
  try {
    return await sdk.abortable(launch, signal);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to launch Chrome: ${error?.message ?? error}`,
    );
  }
}

async function findUsernameField(page) {
  // 优先 challenge iframe 内的 #username，其次主页面可见 #username。
  for (const frame of page.frames()) {
    const loc = frame.locator('#username').first();
    try {
      if (await loc.count() && await loc.isVisible()) return loc;
    } catch {
      // 尝试下一个 frame。
    }
  }
  return null;
}

async function waitForForm(page, ctx, deadline) {
  for (;;) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    const field = await findUsernameField(page);
    if (field) return field;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new ctx.sdk.SkillError('selector_timeout', 'Proton 注册页未出现用户名输入框（challenge iframe 未加载或页面已改版）');
}

async function saveScreenshot(page, options, name) {
  if (!options.artifactDir) return null;
  try {
    await page.screenshot({ path: path.join(options.artifactDir, name), fullPage: false });
    return name;
  } catch {
    return null;
  }
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    if (error instanceof ParamError) throw new sdk.SkillError(error.code, error.message);
    throw error;
  }
  let password;
  try {
    password = await resolvePassword(options);
  } catch (error) {
    if (error?.message === 'missing_credentials') {
      throw new sdk.SkillError(
        'missing_credentials',
        `缺少口令：任务未传 password，且 ~/.ops/secrets/sites.json 里没有 proton-${options.username} / ${options.username} / proton 对应口令`,
      );
    }
    throw error;
  }

  const deadline = Date.now() + options.timeoutMs;
  const profileDir = options.profileDir || sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  try {
    progress(ctx, 5, '启动 Chrome');
    handle = await launchBrowser(ctx, profileDir, options.headless);
    const { page } = handle;

    progress(ctx, 15, '打开 Proton 注册页');
    try {
      await sdk.abortable(
        page.goto(SIGNUP_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }),
        signal,
      );
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('page_load_timeout', `failed to open signup page: ${error?.message ?? error}`);
    }

    progress(ctx, 30, '等待注册表单');
    const usernameField = await waitForForm(page, ctx, Math.min(deadline, Date.now() + FORM_WAIT_MS));
    await sdk.abortable(usernameField.fill(options.username), signal);
    await page.locator('#password').fill(password);
    await new Promise((r) => setTimeout(r, 800));

    // 输入密码后出现确认密码框。
    const confirm = page.locator('#password-confirm');
    try {
      await sdk.abortable(confirm.waitFor({ state: 'visible', timeout: 8000 }), signal);
      await confirm.fill(password);
    } catch {
      log(ctx, 'warn', '未出现 #password-confirm，跳过确认密码');
    }
    await new Promise((r) => setTimeout(r, 1500));

    const submit = page.locator('button[type="submit"]').first();
    const disabled = await submit.isDisabled().catch(() => true);
    const bodyText = await page.locator('body').innerText().catch(() => '');
    const shot = await saveScreenshot(page, options, `proton-signup-${options.username}-filled.png`);

    if (options.dryRun) {
      progress(ctx, 90, 'dryRun：不提交');
      return {
        ...buildResult({
          accountRef: options.accountRef,
          username: options.username,
          status: disabled ? 'dry_run_blocked' : 'dry_run_ready',
          dryRun: true,
          nextStep: disabled ? 'submit button disabled; check form errors' : 'set dryRun=false to submit',
        }),
        screenshot: shot,
      };
    }

    if (disabled) {
      throw new sdk.SkillError('invalid_params', '注册表单校验未通过（提交按钮不可用），请检查用户名是否可用或页面提示');
    }

    progress(ctx, 60, '提交注册');
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => /\/api\/core\/v4\/users$/i.test(r.url()) && r.request().method() === 'POST',
        { timeout: Math.min(SUBMIT_WAIT_MS, deadline - Date.now()) },
      ).catch(() => null),
      sdk.abortable(submit.click(), signal),
    ]);
    await new Promise((r) => setTimeout(r, 4000));

    if (!response) {
      const afterShot = await saveScreenshot(page, options, `proton-signup-${options.username}-after-submit.png`);
      const text = await page.locator('body').innerText().catch(() => '');
      if (/验证|verify|code|captcha|human/i.test(text)) {
        throw new sdk.SkillError('need_human', `注册已提交但需要人工验证（截图 ${afterShot || '无'}）`);
      }
      throw new sdk.SkillError('registration_failed', `未观察到注册接口响应（截图 ${afterShot || '无'}）`);
    }

    const status = response.status();
    const rawBody = await response.text().catch(() => '');
    const verdict = classifySignupResponse(status, rawBody);
    if (!verdict.ok) {
      const afterShot = await saveScreenshot(page, options, `proton-signup-${options.username}-error.png`);
      throw new sdk.SkillError(verdict.code, `${verdict.message}（截图 ${afterShot || '无'}）`);
    }

    // 2xx：等待跳转；若进入 mail.proton.me 视为已登录成功。
    const waitUntil = Math.min(deadline, Date.now() + 15000);
    let loggedIn = false;
    while (Date.now() < waitUntil) {
      const url = page.url();
      if (/^https:\/\/mail\.proton\.me\//i.test(url)) {
        loggedIn = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 600));
    }
    if (!loggedIn) {
      const text = await page.locator('body').innerText().catch(() => '');
      await saveScreenshot(page, options, `proton-signup-${options.username}-verify.png`);
      if (/验证|verify|code|手机|phone|邮箱|email|captcha|human/i.test(text)) {
        throw new sdk.SkillError(
          'need_human',
          '账号注册已提交，但 Proton 要求邮箱/手机验证码或人机验证；请在终端有头浏览器里人工完成验证后，再执行 ops-runner login 保存登录态',
        );
      }
      throw new sdk.SkillError(
        'need_human',
        '注册接口已返回成功，但未自动进入 mail.proton.me；请人工确认是否创建成功并完成后续步骤',
      );
    }

    progress(ctx, 98, '注册完成');
    return buildResult({
      accountRef: options.accountRef,
      username: options.username,
      status: 'created',
      loggedIn: true,
      dryRun: false,
      nextStep: `login with ${MAIL_URL}`,
    });
  } finally {
    try {
      await handle?.close?.();
    } catch {
      // 忽略关闭错误。
    }
  }
}
