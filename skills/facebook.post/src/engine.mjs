// facebook.post 的执行编排层。
//
// 浏览器细节由 adapter 注入（skill.mjs 用真实 Chrome，单测用假 adapter），
// 因此 dryRun、配额、去重、逐目标回执、风控转人工这些关键行为都可以离线覆盖。
//
// 硬约束：
//   - dryRun=true 时绝不调用任何提交动作；
//   - 只有显式 dryRun=false 才消耗每日配额；
//   - 点击提交后结果不确定 → 抛 need_human（附部分回执），绝不自动重试；
//   - 命中风控/检查点 → 立即停止并抛 need_human，不绕过验证码。

import {
  buildAction,
  buildPostResult,
  buildReceipt,
  bumpDailyCounter,
  contentKey,
  isDuplicatePost,
  markLastPost,
  matchRiskControl,
  pickInterval,
  quotaFor,
  recordPost,
} from './params.mjs';

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function progress(ctx, percent, note) {
  try {
    ctx.progress(percent, note);
  } catch {
    // 进度上报失败不影响主流程。
  }
}

function assertLive(ctx) {
  if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
}

function previewText(text) {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean === '' ? null : clean.slice(0, 120);
}

function scopeOf(target) {
  return target.kind === 'personal' ? 'personal' : 'page';
}

function normalizeAdapterEnumeration(raw, requested) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const personalRaw = input.personal && typeof input.personal === 'object' ? input.personal : {};
  const pagesRaw = input.pages && typeof input.pages === 'object' ? input.pages : {};
  const items = Array.isArray(pagesRaw.items) ? pagesRaw.items : [];

  return {
    personal: requested.includePersonal
      ? {
        status: personalRaw.status === 'ok' ? 'ok' : 'failed',
        url: personalRaw.url ?? 'https://www.facebook.com/me',
        name: personalRaw.name ?? null,
        errorCode: personalRaw.status === 'ok' ? null : (personalRaw.errorCode ?? 'personal_enumeration_failed'),
      }
      : { status: 'not_requested', url: null, name: null, errorCode: null },
    pages: !requested.includeAllPages
      ? { status: 'not_requested', items: [], errorCode: null }
      : {
        status: pagesRaw.status === 'ok' || pagesRaw.status === 'empty'
          ? pagesRaw.status
          : 'failed',
        items: items
          .filter((item) => item && typeof item.target === 'string' && item.target.startsWith('page:'))
          .map((item) => ({
            target: item.target,
            pageId: item.pageId ?? item.target.slice('page:'.length),
            url: item.url ?? null,
            name: item.name ?? null,
          })),
        errorCode: pagesRaw.status === 'ok' || pagesRaw.status === 'empty'
          ? null
          : (pagesRaw.errorCode ?? 'pages_enumeration_failed'),
      },
  };
}

function buildTargetList(requested, enumeration, maxTargets) {
  const targets = [];
  const seen = new Set();

  if (requested.includePersonal && enumeration.personal.status === 'ok') {
    targets.push({
      kind: 'personal',
      target: 'personal',
      url: enumeration.personal.url || 'https://www.facebook.com/me',
      name: enumeration.personal.name,
    });
    seen.add('personal');
  }

  if (requested.includeAllPages && enumeration.pages.status === 'ok') {
    for (const item of enumeration.pages.items) {
      if (seen.has(item.target)) continue;
      if (targets.length >= maxTargets) return targets;
      seen.add(item.target);
      targets.push({ kind: 'page', ...item });
    }
  }

  for (const page of requested.directPages) {
    if (seen.has(page.target)) continue;
    if (targets.length >= maxTargets) break;
    seen.add(page.target);
    targets.push({ kind: 'page', ...page, url: page.url ?? null, name: null });
  }

  return targets;
}

/**
 * 执行发帖工作流。adapter 需提供：
 *   enumerateTargets({ includePersonal, includePages, deadline })
 *     -> { personal:{status:'ok'|'failed',url,name,errorCode},
 *          pages:{status:'ok'|'empty'|'failed',items:[{target,pageId,url,name}],errorCode} }
 *   publishTarget({ target, text, imagePaths, dryRun, deadline })
 *     -> { status:'dry_run'|'posted'|'failed'|'post_unknown'|'rate_limited'|'need_human',
 *          url?, errorCode?, message? }
 *   sleep(ms)
 */
export async function runPostWorkflow({ options, ctx, adapter, now = Date.now(), random = Math.random }) {
  const { sdk } = ctx;
  const startedAt = now;
  const nowDate = new Date(now);
  const deadline = startedAt + options.timeoutMs;
  const state = options.state;
  const key = contentKey(options);
  const requested = options.targetPlan;
  const receipts = [];
  const actions = [];
  const posts = [];
  let enumeration = {
    personal: { status: 'not_requested', url: null, name: null, errorCode: null },
    pages: { status: 'not_requested', items: [], errorCode: null },
  };
  let enumerationFailed = false;

  const quotaSnapshot = () => quotaFor(state, 'posts', options.dailyQuota, nowDate);

  const snapshot = (status, extra = {}) => buildPostResult({
    status,
    dryRun: options.dryRun,
    accountRef: options.accountRef,
    enumeration,
    targets: receipts,
    posts,
    actions,
    quota: quotaSnapshot(),
    state,
    sourceUrl: options.sourceUrl,
    quotaScope: options.quotaScope,
    warnings: options.warnings,
    tookMs: Date.now() - startedAt,
    needHuman: status === 'need_human',
    ...extra,
  });

  const throwNeedHuman = (message, extra = {}) => {
    const result = snapshot('need_human', extra);
    const error = new sdk.SkillError('need_human', message);
    error.result = result;
    error.state = state;
    throw error;
  };

  const handleRiskOutcome = (target, outcome) => {
    const notice = matchRiskControl(outcome?.message ?? '')
      ?? matchRiskControl(outcome?.errorCode ?? '');
    receipts.push(buildReceipt({
      target: target.target,
      status: 'blocked',
      errorCode: 'need_human',
    }));
    actions.push(buildAction({
      action: 'post',
      scope: scopeOf(target),
      status: 'blocked',
      target: target.target,
      at: new Date(),
    }));
    throwNeedHuman(
      `Facebook 风控/检查点中断发帖进程${notice ? `（${notice}）` : ''}；`
        + '已停止后续目标，请人工在持久 profile 中处理，禁止自动重试。',
      { errorCode: 'need_human' },
    );
  };

  /* -------------------- 1) 枚举目标 -------------------- */

  if (requested.includePersonal || requested.includeAllPages) {
    progress(ctx, 10, 'enumerating post targets');
    let rawEnumeration;
    try {
      rawEnumeration = await adapter.enumerateTargets({
        includePersonal: requested.includePersonal,
        includePages: requested.includeAllPages,
        deadline,
      });
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      if (error?.code === 'need_human') throw error;
      log(ctx, 'warn', `target enumeration failed: ${error?.message ?? error}`);
      rawEnumeration = {
        personal: requested.includePersonal
          ? { status: 'failed', errorCode: 'personal_enumeration_failed' }
          : undefined,
        pages: requested.includeAllPages
          ? { status: 'failed', errorCode: 'pages_enumeration_failed' }
          : undefined,
      };
    }
    enumeration = normalizeAdapterEnumeration(rawEnumeration, requested);
    enumerationFailed = (
      (requested.includePersonal && enumeration.personal.status !== 'ok')
      || (requested.includeAllPages && enumeration.pages.status === 'failed')
    );
    log(
      ctx,
      'info',
      `targets: personal=${enumeration.personal.status}, pages=${enumeration.pages.status}`
        + `${enumeration.pages.status === 'ok' ? ` (${enumeration.pages.items.length})` : ''}`,
    );
    actions.push(buildAction({
      action: 'enumerate',
      scope: requested.includeAllPages ? 'pages' : 'personal',
      status: enumerationFailed ? 'failed' : 'observed',
      target: requested.includeAllPages ? 'all_pages' : 'personal',
      url: enumeration.personal.url,
      at: nowDate,
    }));
  }

  const targets = buildTargetList(requested, enumeration, options.maxTargets);

  // 只发 all_pages 且没有任何 Page：这是「空」，但不能当作成功。
  if (targets.length === 0) {
    const emptyReason = enumerationFailed ? null : 'no_targets';
    const status = enumerationFailed ? 'partial' : 'empty';
    progress(ctx, 100, emptyReason ? 'no targets' : 'enumeration failed');
    return snapshot(status, {
      errorCode: enumerationFailed
        ? (enumeration.pages.errorCode ?? enumeration.personal.errorCode ?? 'enumeration_failed')
        : 'no_targets',
      emptyReason,
    });
  }

  /* -------------------- 2) 逐目标发布 -------------------- */

  let submittedThisRun = 0;
  for (let index = 0; index < targets.length; index += 1) {
    assertLive(ctx);
    const target = targets[index];
    const scope = scopeOf(target);
    const percent = Math.min(95, 20 + Math.round((70 * index) / targets.length));
    progress(ctx, percent, `posting to ${target.target}`);

    // 已发过同一内容 + 同一目标：直接跳过，不重复写（dryRun 也如实报告）。
    if (isDuplicatePost(state, key, target.target, nowDate)) {
      receipts.push(buildReceipt({
        target: target.target,
        status: 'skipped',
        url: state.posted?.[key]?.[target.target]?.url ?? null,
        errorCode: 'duplicate',
      }));
      actions.push(buildAction({
        action: 'post',
        scope,
        status: 'skipped',
        target: target.target,
        url: state.posted?.[key]?.[target.target]?.url ?? null,
        at: new Date(),
      }));
      log(ctx, 'info', `${target.target}: duplicate content, skipped`);
      continue;
    }

    // 配额只在真正要写时检查；dryRun 不消耗配额。
    if (!options.dryRun) {
      const quota = quotaSnapshot();
      if (quota.remaining <= 0) {
        receipts.push(buildReceipt({
          target: target.target,
          status: 'skipped',
          errorCode: 'quota_exceeded',
        }));
        actions.push(buildAction({
          action: 'post',
          scope,
          status: 'skipped',
          target: target.target,
          at: new Date(),
        }));
        log(ctx, 'warn', `${target.target}: daily post quota exhausted, skipped`);
        continue;
      }

      if (submittedThisRun > 0) {
        const waitMs = pickInterval(options.intervalMinMs, options.intervalMaxMs, random);
        if (waitMs > 0) {
          log(ctx, 'info', `waiting ${waitMs}ms before the next target`);
          await adapter.sleep(waitMs);
          assertLive(ctx);
        }
      }
      submittedThisRun += 1;
    }

    let outcome;
    try {
      outcome = await adapter.publishTarget({
        target,
        text: options.text,
        imagePaths: options.imagePaths ?? [],
        artifactDir: options.artifactDir,
        dryRun: options.dryRun,
        deadline,
        // 用于从账户菜单反推个人主页名（会话可能停在主页身份上）。
        pageNames: targets
          .filter((item) => item.kind === 'page' && item.name)
          .map((item) => item.name),
      });
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      if (error?.code === 'need_human') {
        handleRiskOutcome(target, error);
      }
      outcome = {
        status: 'failed',
        errorCode: 'post_failed',
        message: error?.message ?? String(error),
      };
    }

    const at = new Date();
    const status = outcome?.status ?? 'failed';

    if (status === 'rate_limited' || status === 'need_human') {
      handleRiskOutcome(target, outcome);
    }

    if (status === 'dry_run') {
      receipts.push(buildReceipt({ target: target.target, status: 'dry_run' }));
      actions.push(buildAction({
        action: 'post', scope, status: 'dry_run', target: target.target, at,
      }));
      continue;
    }

    if (status === 'posted' && typeof outcome.url === 'string' && outcome.url !== '') {
      recordPost(state, { key, target: target.target, url: outcome.url, at });
      bumpDailyCounter(state, 'posts', nowDate);
      markLastPost(state, at);
      receipts.push(buildReceipt({
        target: target.target,
        status: 'posted',
        url: outcome.url,
      }));
      actions.push(buildAction({
        action: 'post',
        scope,
        status: 'posted',
        target: target.target,
        url: outcome.url,
        at,
      }));
      posts.push({
        target: target.target,
        url: outcome.url,
        postedAt: at,
        textPreview: previewText(options.text),
      });
      log(ctx, 'info', `${target.target}: posted (url withheld from logs)`);
      continue;
    }

    if (status === 'posted' || status === 'post_unknown') {
      // 点击已经发生但拿不到帖子 URL：计入配额并落去重，转人工，绝不自动重试。
      bumpDailyCounter(state, 'posts', nowDate);
      markLastPost(state, at);
      recordPost(state, {
        key,
        target: target.target,
        url: outcome?.url ?? null,
        at,
        unknown: true,
      });
      receipts.push(buildReceipt({
        target: target.target,
        status: 'post_unknown',
        url: outcome?.url ?? null,
        errorCode: 'post_unknown',
      }));
      actions.push(buildAction({
        action: 'post',
        scope,
        status: 'post_unknown',
        target: target.target,
        url: outcome?.url ?? null,
        at,
      }));
      throwNeedHuman(
        `已点击发布到 ${target.target}，但无法确认帖子 URL；结果未知，禁止自动重试以免重复发布。`
          + (outcome?.message ? ` 页面提示: ${outcome.message}` : ''),
        { errorCode: 'post_unknown' },
      );
    }

    // 提交前失败（按钮没出现/不可点/图片上传失败等）可安全继续下一个目标。
    const errorCode = outcome?.errorCode ?? 'post_failed';
    receipts.push(buildReceipt({
      target: target.target,
      status: 'failed',
      errorCode,
    }));
    actions.push(buildAction({
      action: 'post',
      scope,
      status: 'failed',
      target: target.target,
      at,
    }));
    log(
      ctx,
      'warn',
      `${target.target}: post failed before submission (${errorCode})`
        + `${outcome?.message ? `: ${outcome.message}` : ''}`,
    );
  }

  /* -------------------- 3) 汇总 -------------------- */

  const failed = receipts.some((receipt) => receipt.status === 'failed');
  const quotaSkipped = receipts.some((receipt) => receipt.errorCode === 'quota_exceeded');
  let status = 'ok';
  if (enumerationFailed) status = 'partial';
  else if (failed || quotaSkipped) status = 'partial';
  else if (options.dryRun) status = 'dry_run';
  else if (receipts.length === 0) status = 'empty';

  let errorCode = null;
  if (enumerationFailed) {
    errorCode = enumeration.pages.errorCode ?? enumeration.personal.errorCode ?? 'enumeration_failed';
  } else if (quotaSkipped) {
    errorCode = 'quota_exceeded';
  } else if (failed) {
    errorCode = receipts.find((receipt) => receipt.status === 'failed')?.errorCode ?? 'post_failed';
  }

  progress(ctx, 100, status === 'dry_run' ? 'dry run complete' : 'done');
  log(
    ctx,
    'info',
    `finished: ${receipts.filter((receipt) => receipt.status === 'posted').length} posted, `
      + `${receipts.filter((receipt) => receipt.status === 'failed').length} failed, `
      + `${receipts.filter((receipt) => receipt.errorCode === 'quota_exceeded').length} quota-skipped`,
  );

  return snapshot(status, {
    errorCode,
    emptyReason: status === 'empty' ? 'no_targets' : null,
  });
}
