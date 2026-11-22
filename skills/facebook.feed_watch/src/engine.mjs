// facebook.feed_watch 的执行编排层。
//
// adapter 注入浏览器读写（readSources / likePost / sleep），单测用假实现，
// 因此时间窗、关键词、只读、点赞配额/去重、风控转人工都可以离线覆盖。
//
// 关键约束：
//   - 默认 dryRun=true：只读 + 输出匹配帖子，不点赞；
//   - 只有 like=true 且 dryRun=false 才点赞；每日最多 80，单次最多 20；
//   - 同一作者 7 天内不重复点赞；
//   - 读不到来源时区分「空」与「失败」，绝不静默返回 0；
//   - 风控/检查点/点赞结果未知 → need_human，不自动重试。

import {
  buildAction,
  buildFeedResult,
  buildLikePlan,
  bumpDailyCounter,
  markAuthorLiked,
  markPostLiked,
  pickInterval,
  quotaFor,
  selectFeedPosts,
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

function normalizeSourceSummary(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const status = input.status === 'ok' || input.status === 'empty' ? input.status : 'failed';
  return {
    configuredSource: input.configuredSource ?? null,
    source: input.source ?? input.url ?? 'unknown',
    status,
    count: Number.isFinite(Number(input.count)) ? Math.max(0, Math.round(Number(input.count))) : 0,
    errorCode: status === 'failed' ? (input.errorCode ?? 'source_unavailable') : null,
    posts: Array.isArray(input.posts) ? input.posts : [],
  };
}

/**
 * 执行 feed watch。adapter 需提供：
 *   readSources({ sources, maxSources, maxPosts, deadline })
 *     -> { sources:[{configuredSource,source,status:'ok'|'empty'|'failed',count,errorCode,posts}] }
 *   likePost({ post, deadline })
 *     -> { status:'liked'|'already_liked'|'failed'|'post_unknown'|'rate_limited'|'need_human',
 *          errorCode?, message? }
 *   sleep(ms)
 */
export async function runFeedWatch({ options, ctx, adapter, now = Date.now(), random = Math.random }) {
  const { sdk } = ctx;
  const startedAt = now;
  const nowDate = new Date(now);
  const deadline = startedAt + options.timeoutMs;
  const state = options.state;
  const actions = [];
  const skipped = [];
  let rawSources = [];
  let readEnvelope = null;

  const quotaSnapshot = () => quotaFor(
    state,
    'likes',
    options.dailyQuota,
    nowDate,
    options.hourlyQuota,
  );

  const snapshot = (status, extra = {}) => buildFeedResult({
    status,
    dryRun: options.dryRun,
    accountRef: options.accountRef,
    xDays: options.xDays,
    keywords: options.keywords,
    like: options.like,
    sources: rawSources.map((source) => ({
      source: source.source,
      status: source.status,
      count: source.count,
      errorCode: source.errorCode,
    })),
    posts: extra.posts ?? [],
    actions,
    skipped,
    quota: quotaSnapshot(),
    state,
    quotaScope: options.quotaScope,
    warnings: options.warnings,
    needHuman: status === 'need_human',
    tookMs: Date.now() - startedAt,
    ...extra,
  });

  const throwNeedHuman = (message, extra = {}) => {
    const result = snapshot('need_human', extra);
    const error = new sdk.SkillError('need_human', message);
    error.result = result;
    error.state = state;
    throw error;
  };

  /* -------------------- 1) 读取关注源 -------------------- */

  progress(ctx, 5, 'reading sources');
  try {
    readEnvelope = await adapter.readSources({
      sources: options.sources,
      maxSources: options.maxSources,
      maxPosts: options.maxPosts,
      scanLimit: options.scanLimit,
      deadline,
    });
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    if (error?.code === 'need_human') throw error;
    const wrapped = new sdk.SkillError(
      'page_load_timeout',
      `failed to read any feed source: ${error?.message ?? error}`,
    );
    wrapped.state = state;
    throw wrapped;
  }

  rawSources = (Array.isArray(readEnvelope?.sources) ? readEnvelope.sources : [])
    .map(normalizeSourceSummary);

  // 配置了来源但执行层一条 summary 都没回：按失败处理，不能伪装成空结果。
  if (rawSources.length === 0) {
    const result = snapshot('partial', {
      errorCode: 'sources_unavailable',
      emptyReason: 'sources_failed',
    });
    const error = new sdk.SkillError(
      'page_load_timeout',
      'no source could be read; the browser adapter returned no source summaries',
    );
    error.result = result;
    error.state = state;
    throw error;
  }

  const sourceFailures = rawSources.filter((source) => source.status === 'failed').length;

  // 每个来源都落一条只读台账，便于服务端看到本次到底读了什么。
  for (const source of rawSources) {
    actions.push(buildAction({
      action: 'read',
      scope: 'source',
      status: 'observed',
      target: source.source,
      url: /^https?:\/\//i.test(source.source) ? source.source : null,
      at: nowDate,
    }));
  }

  const rawPosts = [];
  for (const source of rawSources) {
    for (const post of source.posts) {
      rawPosts.push({
        ...(post && typeof post === 'object' ? post : {}),
        sourceUrl: post?.sourceUrl ?? source.source,
      });
    }
  }

  log(
    ctx,
    'info',
    `read ${rawSources.length} source(s), ${rawPosts.length} raw post(s), `
      + `${sourceFailures} source failure(s)`,
  );

  // 所有来源都失败：这是失败，不是「0 条」。
  if (rawPosts.length === 0 && rawSources.length > 0 && sourceFailures === rawSources.length) {
    const result = snapshot('partial', {
      errorCode: 'sources_unavailable',
      emptyReason: 'sources_failed',
    });
    const error = new sdk.SkillError(
      'page_load_timeout',
      `all ${rawSources.length} feed source(s) failed; see result.sources for details`,
    );
    error.result = result;
    error.state = state;
    throw error;
  }

  /* -------------------- 2) 时间窗 + 关键词 -------------------- */

  progress(ctx, 30, 'filtering posts');
  const selection = selectFeedPosts({
    posts: rawPosts,
    keywords: options.keywords,
    xDays: options.xDays,
    now: nowDate,
    maxPosts: options.maxPosts,
  });
  skipped.push(...selection.skipped);

  if (selection.posts.length === 0) {
    const status = sourceFailures > 0 ? 'partial' : 'empty';
    const skipReasons = selection.skipped.map((item) => item.reason);
    let emptyReason = 'no_matching_posts';
    if (rawPosts.length === 0) {
      emptyReason = 'no_posts_found';
    } else if (skipReasons.length > 0 && skipReasons.every((reason) => reason === 'posted_at_unknown')) {
      emptyReason = 'posted_at_unknown';
    } else if (skipReasons.length > 0
      && skipReasons.every((reason) => reason === 'outside_window' || reason === 'posted_at_unknown')) {
      emptyReason = 'no_posts_in_window';
    }
    const errorCode = sourceFailures > 0 ? 'source_unavailable' : null;
    log(
      ctx,
      'info',
      `no matching posts (scanned=${selection.scanned}, status=${status}, reason=${emptyReason})`,
    );
    progress(ctx, 100, status);
    return snapshot(status, {
      posts: [],
      scanned: selection.scanned,
      emptyReason,
      errorCode,
    });
  }

  /* -------------------- 3) 可选点赞 -------------------- */

  const plan = buildLikePlan({
    posts: selection.posts,
    state,
    like: options.like,
    dryRun: options.dryRun,
    quota: quotaSnapshot(),
    now: nowDate,
    maxLikesPerRun: options.maxLikesPerRun,
  });

  const postByUrl = new Map(selection.posts.map((post) => [post.url, post]));
  let performed = 0;
  let actualLikes = 0;
  let likeFailures = 0;
  let likeQuotaSkips = 0;

  for (const entry of plan.entries) {
    assertLive(ctx);
    const post = postByUrl.get(entry.postUrl) ?? null;
    const at = new Date();

    if (entry.status === 'skipped') {
      if (entry.reason === 'quota_exceeded') likeQuotaSkips += 1;
      actions.push(buildAction({
        action: 'like',
        scope: 'post',
        status: 'skipped',
        target: entry.postUrl ?? post?.url ?? 'unknown',
        url: entry.postUrl,
        at,
      }));
      continue;
    }

    if (options.dryRun) {
      performed += 1;
      actions.push(buildAction({
        action: 'like',
        scope: 'post',
        status: 'dry_run',
        target: entry.postUrl,
        url: entry.postUrl,
        at,
      }));
      continue;
    }

    if (actualLikes > 0) {
      const waitMs = pickInterval(options.intervalMinMs, options.intervalMaxMs, random);
      if (waitMs > 0) {
        log(ctx, 'info', `waiting ${waitMs}ms before the next like`);
        await adapter.sleep(waitMs);
        assertLive(ctx);
      }
    }
    actualLikes += 1;

    let outcome;
    try {
      outcome = await adapter.likePost({ post, deadline });
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      if (error?.code === 'need_human') {
        actions.push(buildAction({
          action: 'like', scope: 'post', status: 'blocked', target: entry.postUrl, url: entry.postUrl, at,
        }));
        throwNeedHuman(
          `点赞 ${entry.postUrl} 时命中风控/检查点；已停止后续点赞，请人工处理。`,
          { posts: selection.posts, scanned: selection.scanned, errorCode: 'need_human' },
        );
      }
      outcome = { status: 'failed', errorCode: 'like_failed', message: error?.message ?? String(error) };
    }

    const status = outcome?.status ?? 'failed';
    if (status === 'rate_limited' || status === 'need_human') {
      actions.push(buildAction({
        action: 'like', scope: 'post', status: 'blocked', target: entry.postUrl, url: entry.postUrl, at,
      }));
      throwNeedHuman(
        `Facebook 风控中断点赞（${outcome?.message ?? outcome?.errorCode ?? 'rate_limited'}）；`
          + '已停止后续点赞，请人工处理。',
        { posts: selection.posts, scanned: selection.scanned, errorCode: 'need_human' },
      );
    }

    if (status === 'liked') {
      markPostLiked(state, entry.postUrl, at);
      if (post?.authorUrl) markAuthorLiked(state, post.authorUrl, at);
      bumpDailyCounter(state, 'likes', nowDate);
      performed += 1;
      actions.push(buildAction({
        action: 'like', scope: 'post', status: 'liked', target: entry.postUrl, url: entry.postUrl, at,
      }));
      log(ctx, 'info', 'liked a matched post (url withheld from logs)');
      continue;
    }

    if (status === 'already_liked') {
      markPostLiked(state, entry.postUrl, at);
      performed += 1;
      actions.push(buildAction({
        action: 'like', scope: 'post', status: 'skipped', target: entry.postUrl, url: entry.postUrl, at,
      }));
      continue;
    }

    if (status === 'post_unknown') {
      // 点击可能已生效：计入配额并记去重，避免重试造成重复点赞。
      bumpDailyCounter(state, 'likes', nowDate);
      markPostLiked(state, entry.postUrl, at);
      if (post?.authorUrl) markAuthorLiked(state, post.authorUrl, at);
      actions.push(buildAction({
        action: 'like', scope: 'post', status: 'post_unknown', target: entry.postUrl, url: entry.postUrl, at,
      }));
      throwNeedHuman(
        `已点击点赞 ${entry.postUrl}，但无法确认结果；禁止自动重试。`,
        { posts: selection.posts, scanned: selection.scanned, errorCode: 'post_unknown' },
      );
    }

    likeFailures += 1;
    actions.push(buildAction({
      action: 'like', scope: 'post', status: 'failed', target: entry.postUrl, url: entry.postUrl, at,
    }));
    log(ctx, 'warn', `like failed (${outcome?.errorCode ?? 'like_failed'})`);
  }

  /* -------------------- 4) 汇总 -------------------- */

  let status = 'ok';
  let errorCode = null;
  if (sourceFailures > 0) {
    status = 'partial';
    errorCode = 'source_unavailable';
  } else if (options.dryRun) {
    status = 'dry_run';
  } else if (likeFailures > 0) {
    status = 'partial';
    errorCode = 'like_failed';
  } else if (likeQuotaSkips > 0) {
    status = 'partial';
    errorCode = 'quota_exceeded';
  }

  log(
    ctx,
    'info',
    `finished: ${selection.posts.length} matched, ${performed} like action(s), `
      + `${likeFailures} like failure(s), ${sourceFailures} source failure(s)`,
  );
  progress(ctx, 100, status === 'dry_run' ? 'dry run complete' : 'done');

  return snapshot(status, {
    posts: selection.posts,
    scanned: selection.scanned,
    emptyReason: null,
    errorCode,
  });
}
