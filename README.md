# automation-skills

官方 skill 仓库。运营后台的「Skill 市场」从这个仓库同步：服务端读取每个 skill 目录下的
`manifest.json`，把目录、版本与参数契约写入数据库，市场页面从这里展示与发布。

## 目录约定

```
skills/<skill-id>/
  manifest.json    # 唯一事实源：介绍、icon、参数、依赖、权限、安装元数据
  icon.svg         # 32×32 图标，市场列表与终端 UI 共用
```

`<skill-id>` 必须与 `manifest.json` 的 `id` 完全一致。

## 字段定义

完整字段说明见运营平台仓库的
`docs/04-编码实现/接口契约/06-skill-manifest.md`。

要点：

- `schemaVersion` 固定 `1`；
- `version` 用语义化版本，同一 `id` 下不能重复；
- `executor` 为 `native`（runner 内实现）或 `sidecar`（Node 脚本，`entry` 指向 `sidecar/` 下的文件）；
- `sideEffects=true` 的动作失败不自动重试，建任务必须过确认卡；
- `params` 必须与服务端 `params_schema` 一致，市场同步时按字段排序算哈希。

## 当前 skill

| skill | 分类 | 执行者 | 副作用 |
|---|---|---|---|
| `builtin.http_probe` | diagnostics | native | 否 |
| `nairaland.board` | collect | sidecar | 否 |
| `nairaland.post` | publish | sidecar | 是 |
| `china-usedcar.collect` | collect | sidecar | 否 |
| `sinoautocars.collect` | collect | sidecar | 否 |
| `vehicle.collect` | collect | sidecar | 否 |
| `web.screenshot` | collect | sidecar | 否 |
| `web.page_text` | collect | sidecar | 否 |

## 校验

提交前在运营平台仓库执行：

```bash
cd automation/runner && cargo test manifest::
```

会校验 id 与目录一致、summary 长度、icon 存在、sidecar skill 声明 `entry` 与 `node`。
