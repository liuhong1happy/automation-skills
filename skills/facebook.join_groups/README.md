# facebook.join_groups@0.1.0

按关键词发现 Facebook 车商群并**自动加入**（需求 §2.10.3 / §2.10.4）。写操作：`sideEffects=true`，`dryRun` 默认 `true`。

```json
{
  "keywords": ["Used Car Nigeria", "car dealers Lagos"],
  "maxJoins": 10,
  "autoJoin": true,
  "dryRun": true,
  "accountRef": "facebook-main"
}
```

也可以直接给显式群：

```json
{
  "groupUrls": ["https://www.facebook.com/groups/123456789"],
  "dryRun": false
}
```

`groupUrls` 与 `keywords` 至少给一个；两者可以同时给（显式群 + 关键词发现的群合并去重）。

## 自动加入规则

候选群必须同时满足才自动加入，任一不满足都会记录原因：

| 条件 | 说明 |
|---|---|
| 关键词命中 | `keywords` 发现的群必须命中本轮关键词（整句出现，或关键词 token 覆盖 ≥60%）；**显式 `groupUrls` 视为运营已选定，不做关键词门槛** |
| 仅公开群 | 卡片/页面显示 `Private group` 直接记 `private`，不点加入；公开群但需管理员批准的，提交申请后记 `pending_approval` |
| 不在黑名单 | `blacklist`（群 URL 或 groupId）命中记 `not_joined` + `blacklisted` |
| 不是成员 | 发现时已在群内记 `already_member`，不重复点 |
| 台账去重 | 近 `lookbackDays`（默认 30）天已有 `done/unknown/failed` 的 `join_group` 台账不重复 |
| 配额未满 | 3/小时、10/天；超额记 `not_joined` + `quota_exceeded`，不回退已加入状态 |
| 全局开关 | `autoJoin=false` 时**不加入但全部记录**：`not_joined` + `auto_join_disabled`，不点任何按钮 |

`maxJoins`（默认 10，范围 1–10）限制本轮尝试次数，超出部分记 `not_joined` + `max_joins_reached`。

## 不自动做的事

- **不回答入群问题**（membership questions）：打开对话框后直接记 `requires_questions`，不填写、不提交。
- **不勾选同意群规/条款**：记 `requires_questions` + `terms_required`。
- **不绕过验证码/检查点**：命中登录墙、checkpoint、限流或风控文案立即抛 `need_human` 并停止后续所有写操作，不重试。
- 点击已派发但结果读不到时记 `join_unconfirmed` 并抛 `need_human`，不重复点击。

## 配额与节奏

- 加入群组 **3/小时、10/天**；`dailyQuota` / `hourlyQuota` 只能调低（`0` 表示停用），超过上限按上限截断。
- 每次点击加入后随机等待 **30–90 秒**。
- 配额状态持久化在 runner 注入 `artifactDir` 派生的可信目录（文件锁 + `O_NOFOLLOW`）；`quotaUsed` 只是下界，不能重置持久化计数。
- 到 `timeoutMs` 预算时，剩余群记 `not_joined` + `deadline_reached`。

## 输出

```json
{
  "site": "facebook.com",
  "dryRun": true,
  "autoJoin": true,
  "accountRef": "facebook-main",
  "quota": {"joinGroup": {"dailyUsed": 1, "dailyLimit": 10, "hourlyUsed": 1, "hourlyLimit": 3, "dailyRemaining": 9, "hourlyRemaining": 2}},
  "counts": {"joined": 0, "pending_approval": 0, "requires_questions": 0, "private": 1, "already_member": 0, "blocked": 0, "not_joined": 2, "planned": 1},
  "planned": [{"groupId": "2001", "groupUrl": "https://www.facebook.com/groups/2001", "name": "Used Cars Nigeria", "memberCount": 1200, "matchedKeywords": ["Used Car Nigeria"], "privacy": "public"}],
  "groups": [
    {"targetType": "group", "groupId": "2001", "groupUrl": "https://www.facebook.com/groups/2001", "name": "Used Cars Nigeria", "countryCode": null, "memberCount": 1200, "privacy": "public", "matchedKeywords": ["Used Car Nigeria"], "result": "not_joined", "statusReason": "dry_run", "joinedAt": null}
  ],
  "actions": [
    {"action": "join_group", "scope": "group", "status": "planned", "target": "2001", "url": "https://www.facebook.com/groups/2001", "at": "2026-12-01T00:00:00.000Z", "ledger": {"targetType": "group", "targetUrl": "https://www.facebook.com/groups/2001", "groupId": "2001", "groupName": "Used Cars Nigeria", "result": null}}
  ],
  "state": {"version": 1, "days": {}, "hours": {}},
  "quotaScope": "server",
  "warnings": [],
  "stateSaveError": null,
  "tookMs": 12345
}
```

- `groups[]` 为**发现即记录**：所有被发现或显式给出的群，无论是否加入都有记录，供服务端 upsert `ops.facebook_group`。
- `result` 固定枚举：`joined` / `pending_approval` / `requires_questions` / `private` / `already_member` / `blocked` / `not_joined`。
- `actions[]` 对应 `ops.social_action`：`action=join_group`、`scope=group`，`ledger` 固定写 `{targetType:"group", targetUrl, groupId, groupName, result}`；`status` 映射到 `observed/planned/done/failed/skipped`（`joined`/`pending_approval` → `done`，未执行结果 → `skipped`，`blocked` → `failed`）。
- `dryRun` 时 `actions` 为 `status=planned` 的计划，不代表已执行；服务端不应把 dryRun 结果当写操作入库。

## 错误码

除契约内置的 `need_human` / `page_load_timeout` / `browser_launch_failed` 外：

- `invalid_params`：参数校验失败（`groupUrls`/`keywords` 全空、`maxJoins` 越界、布尔类型错误、传 `statePath` 等）。
- `url_not_allowed`：群地址或黑名单条目不是合法的 Facebook 群地址。
- `artifact_write_failed`：可信配额状态落盘失败。

## 纯函数与测试

`src/params.mjs` 不依赖浏览器、网络或 sidecar 内部模块：

`normalizeParams` / `parseGroupUrl` / `normalizeCandidate` / `keywordMatches` / `matchKeywords` / `parsePrivacy` / `buildQuota` / `planJoinGroups` / `nextJoinDelayMs` / `ledgerEntry` / `buildJoinResult` / `parseMemberCount`。

```bash
cd skills/facebook.join_groups
node --test
node --check src/skill.mjs
python3 -m json.tool manifest.json > /dev/null
```
