# automation-skills

**市场 skill 仓库。** 运营后台的「Skill 市场」与终端「已安装 Skills」从这里同步：
服务端读取每个 skill 目录下的 `manifest.json` 与 `src/` 实现，写入数据库；终端按需安装到
`~/.ops/skills/<id>/<version>/`。

## 内置 skill 不放这里

随 runner 编译进二进制的内置 skill（`automation/skills/`）**不再复制到本仓库**：

- 内置 skill 由服务端直接从 `automation/skills` 读取，市场里标记 `builtin`，终端自带、不提供安装；
- 本仓库只放**额外的市场 skill**（Facebook / Jiji / Autos and Car Talk / Nairaland 帖子与回帖等）；
- 同一 `id` 同时出现在两处时，内置优先，市场同步会在 `warnings` 里提示并忽略市场副本。

## 独立站 skill 化约定

独立站（china-usedcar、sinoautocars 及后续新增独立站）的采集与车源发现**全部以市场 skill 提供**，
服务端不再维护站点 API 地址、域名白名单或详情页 URL 模板：

- `<site>.collect`：详情页采集 skill（manifest 的 `sites` 声明域名、`params` 必须有必填的 `url`）；
- `<site>.vehicle_discover`：最新车源发现 skill（接受 `maxItems`，输出 `items[]`，每条带 `vin` 与 `url`）；
- 新增独立站只需新建这两个 skill 包（或先提供 `*.collect`），注册市场并分发到终端；
  定时任务选择对应的发现 skill 即可自动进入车源发现与发帖流程。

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
- `domains` 声明允许运行的营销域编码（`["*"]` 表示任意域），`offer_kind` 声明依赖的标的类型，`account_scoped=true` 表示账号由服务端按域注入、skill 不得自行选号；类目 skill 包须声明 `domains`（见 `automation/docs/01-需求/28-跨类目营销域设计.md` §6）；
- `sideEffects=true` 的发布类 skill：`dryRun` 默认 `true`，提交后必须回查，拿不到确认抛
  `need_human`，**不能**报 failed（否则服务端重试会重复发布）；
- 代码与日志不允许出现用户名、密码、Cookie、token 明文；
- 不实现验证码识别/绕过、批量私信/群发/关注。

## 当前 skill

见各目录；新增市场 skill 时同步更新本表。

| skill | 分类 | 副作用 | 说明 |
|---|---|---|---|
| `china-usedcar.collect` | collect | 否 | 独立站 China Used Car 车辆详情采集（VIN/标题/价格/规格/图片 + 缩略图 + 详情页视频 videoUrls/videoUrl；站点配置在 skill 内） |
| `sinoautocars.collect` | collect | 否 | 独立站 SinoAutoCars 车辆详情采集（2026-12 新版 SPA 适配 + 视频抽取；站点配置在 skill 内） |
| `china-usedcar.vehicle_discover` | collect | 否 | 独立站 China Used Car 最新车源发现（目录接口按上架时间倒序，返回 VIN/详情 URL/价格等；供定时发帖发现车源） |
| `sinoautocars.vehicle_discover` | collect | 否 | 独立站 SinoAutoCars 最新车源发现（同上） |
| `cccarchina.collect` | collect | 否 | 独立站 CCCARCHINA（cccarchina.com）车辆详情采集（与 china-usedcar.collect 同模板，站点配置在 skill 内） |
| `cccarchina.vehicle_discover` | collect | 否 | 独立站 CCCARCHINA 最新车源发现（目录接口按上架时间倒序，详情链接指向 cccarchina.com） |
| `facebook.audience_analyze` | collect | 否 | Facebook 关注/好友逐人画像（dealer/importer/buyer_intent + 证据链接 + 国家标签，只读） |
| `facebook.market_scan` | collect | 否 | 车商调研 0.2.x：多采集面（关注/好友名单、首页推荐流、群组、Reels、帖子关键词搜索）→ 本地术语表判定在售/求购/采购与评论询价，产出线索批次报告（求购优先、单线程、随机间隔、只读） |
| `facebook.region_discover` | collect | 否 | 按国家/城市/关键词搜索 Facebook 车商主页、个人与群组候选（关键词可单独驱动、可选 targets，只读，供 market_scan / join_groups 或人工筛选） |
| `facebook.join_groups` | publish | **是** | 按关键词发现车商群并自动加入（配额 3/小时、10/天，默认 dryRun；只加关键词命中且公开的群） |
| `facebook.post` | publish | **是** | 个人主页 + 全部自有 Page 发图文帖（默认只预览，3 帖/天，逐目标回执） |
| `facebook.delete` | publish | **是** | 按帖子地址删除个人/主页帖子（默认只检查；删除后回查，发布记录可直接触发） |
| `facebook.business` | publish | **是** | Meta Business Suite 公共主页发帖/删帖（多图；IG 未绑定明确报错） |
| `facebook.feed_watch` | collect | 否 | 关注源近 X 天帖子按关键词筛选；可选小配额点赞（默认只读） |
| `facebook.grow` | publish | **是** | 按画像关注/加好友（配额 + 去重 + 随机间隔，默认只预览） |
| `facebook.friend_review` | publish | **是** | 好友请求按条件同意；仅清理台账 `bot_added` 范围内不符条件的好友（默认只出清单） |
| `facebook.group_collect` | collect | 否 | Facebook 群组帖子采集（含可选评论） |
| `facebook.group_post` | publish | **是** | Facebook 群组发帖（默认只预览） |
| `facebook.lead_monitor` | collect | 否 | 关注用户的汽车销售帖与回复线索采集（含购买意向识别） |
| `instagram.collect` | collect | 否 | Instagram 个人主页/话题页帖子与评论采集（只读，输出 people 证据） |
| `tiktok.collect` | collect | 否 | TikTok 个人主页/单条视频与评论采集（只读，输出 people 证据） |
| `youtube.collect` | collect | 否 | YouTube 频道视频或单条视频评论采集（只读，输出 people 证据） |
| `jiji.listing_collect` | collect | 否 | Jiji 只采不发：批量搜索/列表车源 + 详情页回复/询价（输出 items/replies） |
| `nairaland.board_collect` | collect | 否 | Nairaland 版块/搜索列表页翻页采集（标题、摘要、回复数、意向分类） |
| `africar.listing_collect` | collect | 否 | AfriCar 20 个国家站车辆列表/详情采集（站点语言/本币；含 8 个 200 站与 3 个 403 站 skill 支持） |
| `cari.listing_collect` | collect | 否 | Cari 13 个左舵国家汽车站车源采集（列表/总数/本币；只读） |
| `drccars.listing_collect` | collect | 否 | DRCCARS（刚果金法语站）车辆列表/详情采集 |
| `autochek.listing_collect` | collect | 否 | Autochek 非洲左舵多国站（实测 NG/GH/CI）车源采集；解析 Next.js `__NEXT_DATA__`，详情 JSON-LD 兜底 |
| `tayara.listing_collect` | collect | 否 | Tayara（突尼斯）二手车列表采集；解析 `__NEXT_DATA__` `searchedListingsAction.newHits` |
| `mekina.listing_collect` | collect | 否 | Mekina（埃塞俄比亚）车源采集；直连公开 API `/api/cars/search`，纯 HTTP |
| `coinafrique.listing_collect` | collect | 否 | CoinAfrique 法语非洲多国分类站车辆采集（默认 13 个可访问国家站，SSR） |
| `carlots.listing_collect` | collect | 否 | Carlots.ng（尼日利亚，原 carmart.ng）车源列表/详情采集 |
| `carxus.listing_collect` | collect | 否 | CarXus（NG/GH，ASP.NET SSR）车源列表/详情采集；支持 country 过滤 |
| `wandaloo.listing_collect` | collect | 否 | Wandaloo（摩洛哥）二手车列表/详情采集 |
| `wandaloo.forum_collect` | collect | 否 | Wandaloo 论坛（摩洛哥）公开评论求购/采购意向帖采集；默认 wantedOnly 过滤 buy/procurement，纯 HTTP SSR |
| `megebeya.listing_collect` | collect | 否 | Megebeya（埃塞俄比亚）二手车列表/详情采集 |
| `cheki.listing_collect` | collect | 否 | Cheki Ghana 车源列表采集（JSON-LD ItemList + 卡片补全） |
| `reddit.collect` | collect | 否 | Reddit 子版块/搜索帖子与前 N 条评论采集（只读，不发帖/评论/投票/私信） |
| `reddit.lead_analyze` | collect | 否 | Reddit 线索分析（求购买家/经销商/进口商/询价 + 证据链接） |
| `report.monthly` | diagnostics | 否 | 把月度聚合指标渲染成中文热销车型月报（纯计算，缺指标显式标记） |
| `jiji.listing_publish` | publish | **是** | Jiji 车源发布（默认只预览） |
| `nairaland.thread_collect` | collect | 否 | Nairaland 单帖正文与回复采集 |
| `nairaland.reply` | publish | **是** | Nairaland 回帖（默认只预览） |
| `autosandcartalk.collect` | collect | 否 | Autos and Car Talk 版块采集 |
| `autosandcartalk.post` | publish | **是** | Autos and Car Talk 发帖（默认只预览） |
| `africar.listing_publish` | publish | **是** | AfriCar 五站（Gambia/Liberia/Angola/Benin/Congo-B）分类广告发布 |
| `auto24.listing_publish` | publish | **是** | AUTO24（ci/ma/sn/za）Sell Your Car 回电线索表单；默认只预览不提交；非公开车源广告 |
| `africar.account_register` | account | **是** | AfriCar 20 个国家站自动注册账号并确认登录；邮箱已注册自动登录，需激活时用 Gmail 网页登录态读取激活邮件 |
| `youtube.account_login` | account | **是** | YouTube（Google 账号）登录/登出/登录态检查；支持持久 Chrome profile 与 cdp_shot/cdp_act 人工协作，遇 2FA/passkey/验证码返回 need_human；顺带探测 Studio 频道信息 |
| `proton.account_register` | account | **是** | Proton Mail 账号注册（account.proton.me；用户名在 challenge iframe 内）；默认 dryRun 只填表不提交；口令可取 `~/.ops/secrets/sites.json`；遇到邮箱/手机验证码转 need_human，网络被反滥用拦截（Code 2028）报 rate_limited |
| `proton.mail_read` | collect | 否 | 只读读取 Proton Mail 网页收件箱（可搜索），抽取邮件中的验证码与链接；未登录/验证挑战抛 need_human/not_logged_in |
| `outlook.bind_recovery_email` | account | **是** | Hotmail/Outlook 账号绑定备用邮箱（默认 liuhong1.happy@gmail.com）：account.live.com 安全信息页添加电子邮件，自动读 Gmail 验证码确认；可选 newPassword 同时改密；默认 dryRun 只检查 |
| `nairaland.account_register` | account | **是** | Nairaland 邮箱注册：submit_email 提交邮箱发确认邮件；complete 传邮件里的 confirmUrl 填 username/password 完成注册；Cloudflare 挑战等待自动通过，超时 need_human；默认 dryRun 只检查 |
| `auto24.account_register` | account | **是** | AUTO24 四国站（ci/ma/sn/za）邮箱注册/邮箱验证/重发验证/登录检查（纯 API）；注册后验证邮件到 Hotmail 垃圾箱；默认 dryRun 只检查 |
| `auto24rw.account_register` | account | **是** | AUTO24.rw（GraphQL）邮箱注册/验证/重发/登录；密码需含大小写数字特殊字符；登录需 `user-role: client` 头；默认 dryRun 只检查 |
| `drccars.account_register` | account | **是** | DRCCARS（Supabase Auth）邮箱注册/确认邮件验证/重发/登录；纯 HTTP；0.2.0 新增 `login_browser` 持久 Chrome 登录保存会话供发帖复用；确认邮件到 Hotmail 垃圾箱；默认 dryRun 只检查 |
| `autopartsforum.account_register` | account | **是** | Auto Parts Forum（Invision）浏览器注册/邮件验证链接/登录；invisible reCAPTCHA 可直过，遇人机验证 need_human；默认 dryRun 只检查 |
| `autosandcartalk.account_register` | account | **是** | Autos and Car Talk（XenForo）浏览器注册/验证/登录；reCAPTCHA 截图走服务端 OCR 接口（`POST /api/agent/v1/ocr`，复用大模型配置 vision provider）自动识别点选，失败回退 need_human；默认 dryRun 只检查 |
| `drccars.listing_publish` | publish | **是** | DRCCARS（刚果金）法语分类广告发布，提交后待审核 |
| `auto24rw.listing_publish` | publish | **是** | AUTO24.rw「Sell My Car Quickly」两步卖车回电线索表单（GraphQL CreateSellLead）；仅支持首次登记 Rwanda 的车辆，Abroad 被站点拒绝；默认 dryRun 填表预览不提交 |
| `autopartsforum.post` | publish | **是** | Auto Parts Forum（Invision）指定版块发主题帖；CKEditor 正文，提交后可能进版主审核队列；默认 dryRun 只填表截图 |
| `video.promo` | transform | 否 | 车辆图片 + ffmpeg 生成竖版营销短视频（可选 BGM/字幕卡） |
| `video.generate` | transform | 否 | AI 车辆视频生成（三层兜底）：详情页视频直出 → 无视频且图片 >7 张时 DeepSeek 识图 + 一次性生成 15s+ 视频并超分 → AI 失败/图片不足时本机 ffmpeg 多种运镜/转场轮播兜底；输出 videoPath 供 social.video_publish 使用（0.2.0） |
| `oss.video_publish` | publish | **是** | 从 OSS（oss://yangboxi-static/sinoautocars/）按日期拉取视频与同名文案，调用 social.video_publish 发四平台（默认 dryRun，按视频+平台去重，适合每天 02:00 拉前一天） |
| `social.video_publish` | publish | **是** | 视频分发到 Facebook Reels / TikTok / Instagram / YouTube（默认只预览；发布成功后默认删除本地视频文件） |
| `vehicle.normalize` | transform | 否 | 品牌/车型/年款/价格/里程/变速箱/币种/单位归一 |
| `vehicle.images` | transform | 否 | 下载/缩放/压缩/水印车辆图片，输出有序产物 |
| `content.ad_copy` | transform | 否 | 按渠道生成标题/正文/话题标签（模板优先，LLM 可选） |
| `content.translate` | transform | 否 | 字段级中→英（预留 ru/fr/es），VIN/URL/价格占位保护 |
| `lead.normalize` | transform | 否 | 电话/邮箱/用户名归一，稳定指纹与重复分组 |
| `lead.export` | transform | 否 | 导出 CSV（XLSX 无依赖时显式回退 CSV），固定表头 |

## 校验

```bash
node --test skills/*/test/*.test.mjs      # 纯函数单测
node --check skills/*/src/skill.mjs       # 语法检查
python3 -m json.tool skills/*/manifest.json > /dev/null
```

## 注册到 Skill 市场

服务端不再镜像整个仓库，而是按 **manifest.json 地址** 抓包：

1. 每个 `skills/<id>/manifest.json` 都有 `files` 字段，列出运行期需要的文件
   （`icon.svg` 与 `src/**`），路径相对 manifest.json。改动源码或增删模块后运行
   `node scripts/gen-manifest-files.mjs` 重新生成；`--check` 用于 CI 校验。
2. 运营后台「Skill 市场 → 添加 Skill」填该 manifest 的 https 地址，例如
   `https://raw.giteeusercontent.com/<owner>/automation-skills/raw/master/skills/africar.listing_publish/manifest.json`
3. 需要更新时点「按来源更新」（或卡片上的「刷新」），服务端会按同一地址重新抓取
   manifest 与 `files` 声明的文件，版本号变化会新增一条版本记录。

抓取规则：只接受 https；单文件 ≤1 MiB、整包 ≤4 MiB、最多 200 个文件；`files` 里
不允许绝对路径或 `..`；`icon` 可以是相对文件，也可以是 https 地址。第三方 skill
只要满足这些条件即可被注册，不要求放在本仓库。
