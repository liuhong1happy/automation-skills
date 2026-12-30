# youtube.account_login

用终端持久 Chrome profile 管理 YouTube（Google 账号）会话：检查登录态、登录、登出。只做登录/检查/登出，不做注册。

- `check`：打开 `https://www.youtube.com/` 只读判断是否已登录（头像/账号菜单、Google 登录入口、google SID/SAPISID cookie），并顺带尝试访问 `https://studio.youtube.com/` 提取频道名 / 频道 ID（取不到不报错，`hasChannel: null`）。
- `login`：打开 `https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/`，填写邮箱 → 下一步 → 密码 → 提交，成功后回 YouTube 首页复核；已登录默认直接返回，`force=true` 清掉本地 cookie 后重新登录（用于切换账号）。
- `logout`：清除该 profile 的 Google/YouTube cookie 并确认回到未登录。
- `cdp_shot` / `cdp_act` / `cdp_close`：配合 `leaveOpen=true` 保留的 Chrome 做人工验证协作。

## 凭据

- 任务参数 `email` / `password`（只在内存中使用，不写日志、不返回结果）；
- 或终端本机 `~/.ops/secrets/sites.json` 的 `youtube` / `youtube-main` / `google` 条目：

```json
{
  "youtube": { "username": "user@gmail.com", "password": "<口令>" }
}
```

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `action` | `check` | `check` / `login` / `logout` / `cdp_shot` / `cdp_act` / `cdp_close` |
| `email` | 空 | 登录邮箱 |
| `password` | 空 | 登录密码 |
| `force` | `false` | 已登录时是否清会话后重登 |
| `leaveOpen` | `false` | 遇 `need_human` 时保留 Chrome 窗口 |
| `commands` | `[]` | `cdp_act` 命令数组 |
| `accountRef` | `youtube-main` | 持久 profile 名 |
| `headless` | `false` | 是否无头；需要人工验证时保持 false |
| `verifySeconds` | `180` | 有头遇到验证挑战等待人工/system.remote_ui 的秒数 |
| `timeoutMs` | `300000` | 执行预算，范围 30000–900000 |

## 验证挑战

遇到两步验证 / 2-Step Verification / 验证您的身份 / 输入验证码 / passkey / 此浏览器或应用可能不安全 / reCAPTCHA / Turnstile / 账号选择等一律 `need_human`，不自动绕过验证码。有头模式会保持窗口并等待最多 `verifySeconds`，期间可用 `system.remote_ui` 的 `observe`/`act` 完成验证；验证通过后 skill 自动继续。`headless=true` 时直接返回 `need_human` 并保存截图到 artifactDir。

## 测试

```bash
node --check skills/youtube.account_login/src/params.mjs
node --check skills/youtube.account_login/src/skill.mjs
node --test skills/youtube.account_login/test/params.test.mjs
```
