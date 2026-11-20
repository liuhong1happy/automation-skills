# automation-skills

**市场 skill 仓库。** 运营后台的「Skill 市场」与终端「已安装 Skills」从这里同步：
服务端读取每个 skill 目录下的 `manifest.json` 与 `src/` 实现，写入数据库；终端按需安装到
`~/.ops/skills/<id>/<version>/`。

## 内置 skill 不放这里

随 runner 编译进二进制的内置 skill（`automation/skills/`）**不再复制到本仓库**：

- 内置 skill 由服务端直接从 `automation/skills` 读取，市场里标记 `builtin`，终端自带、不提供安装；
- 本仓库只放**额外的市场 skill**（Facebook / Jiji / Autos and Car Talk / Nairaland 帖子与回帖等）；
- 同一 `id` 同时出现在两处时，内置优先，市场同步会在 `warnings` 里提示并忽略市场副本。

## 目录结构

```
skills/<skill-id>/
  manifest.json      # 事实源：介绍、icon、参数、依赖、权限、安装元数据
  icon.svg           # 32×32 图标，市场列表与终端 UI 共用
  src/skill.mjs      # sidecar 类 skill 的入口（manifest.entry 指向它）
  test/*.test.mjs    # 纯函数单测，`node --test` 直接跑
```

`<skill-id>` 必须与 `manifest.json` 的 `id` 完全一致；版本用语义化版本，新 skill 从 `0.1.0` 起步。

## 字段定义

完整字段说明：

- `automation/docs/04-编码实现/接口契约/06-skill-manifest.md`（manifest 全字段）
- `automation/docs/04-编码实现/接口契约/07-market-skill-package.md`（市场包入口、`ctx.sdk`、副作用与测试要求）

要点：

- `executor` 目前为 `sidecar`；`entry` 相对 skill 目录且禁止 `..`；
- `sites` 填 `automation-sites` 里的站点域名（`["*"]` 表示任意公网），站点详情据此显示关联 skill；
- `sideEffects=true` 的发布类 skill：`dryRun` 默认 `true`，提交后必须回查，拿不到确认抛
  `need_human`，**不能**报 failed（否则服务端重试会重复发布）；
- 代码与日志不允许出现用户名、密码、Cookie、token 明文；
- 不实现验证码识别/绕过、批量私信/群发/关注。

## 当前 skill

见各目录；新增市场 skill 时同步更新本表。

| skill | 分类 | 副作用 | 说明 |
|---|---|---|---|
| `facebook.group_collect` | collect | 否 | Facebook 群组帖子采集（含可选评论） |
| `facebook.group_post` | publish | **是** | Facebook 群组发帖（默认只预览） |
| `facebook.lead_monitor` | collect | 否 | 关注用户的汽车销售帖与回复线索采集（含购买意向识别） |
| `jiji.listing_collect` | collect | 否 | Jiji 车源/询价线索采集 |
| `jiji.listing_publish` | publish | **是** | Jiji 车源发布（默认只预览） |
| `nairaland.thread_collect` | collect | 否 | Nairaland 单帖正文与回复采集 |
| `nairaland.reply` | publish | **是** | Nairaland 回帖（默认只预览） |
| `autosandcartalk.collect` | collect | 否 | Autos and Car Talk 版块采集 |
| `autosandcartalk.post` | publish | **是** | Autos and Car Talk 发帖（默认只预览） |
| `africar.listing_publish` | publish | **是** | AfriCar 五站（Gambia/Liberia/Angola/Benin/Congo-B）分类广告发布 |
| `drccars.listing_publish` | publish | **是** | DRCCARS（刚果金）法语分类广告发布，提交后待审核 |
| `video.promo` | transform | 否 | 车辆图片 + ffmpeg 生成竖版营销短视频（可选 BGM/字幕卡） |
| `social.video_publish` | publish | **是** | 视频分发到 Facebook Reels / TikTok / Instagram（默认只预览） |

## 校验

```bash
node --test skills/*/test/*.test.mjs      # 纯函数单测
node --check skills/*/src/skill.mjs       # 语法检查
python3 -m json.tool skills/*/manifest.json > /dev/null
```

服务端同步：

```bash
curl -X POST -H "Authorization: Bearer <token>" \
  http://127.0.0.1:8080/api/admin/v1/skills/sync
```

返回里的 `skipped`/`warnings` 必须为空（内置 skill 的重复副本会出现在 warnings 里）。

## HTTP 同步索引

生产服务端通过 Gitee raw 文件接口同步本仓库，读取根目录的 `repo-index.json`。
新增/删除文件后运行：

```bash
node scripts/gen-repo-index.mjs
```
