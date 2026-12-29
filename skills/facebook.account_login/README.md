# facebook.account_login

用终端持久 Chrome profile 管理 Facebook 账号会话：检查登录态、登录、登出。

- `check`：打开 `https://www.facebook.com/me` 只读判断是否已登录，返回当前 profile 名称 / URL / id。
- `login`：打开登录页填写邮箱/密码提交，成功后回 `/me` 复核；已登录默认直接返回，`force=true` 清掉本地 cookie 后重新登录（用于切换账号）。
- `logout`：清除该 profile 的 Facebook cookie 并回到登录页。

## 凭据

- 任务参数 `email` / `password`（只在内存中使用，不写日志、不返回结果）；
- 或终端本机 `~/.ops/secrets/sites.json` 的 `facebook` / `facebook-main` 条目：

```json
{
  "facebook": { "username": "user@example.com", "password": "<口令>" }
}
```

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `action` | `check` | `check` / `login` / `logout` |
| `email` | 空 | 登录邮箱 |
| `password` | 空 | 登录密码 |
| `force` | `false` | 已登录时是否清会话后重登 |
| `accountRef` | `facebook-main` | 持久 profile 名 |
| `headless` | `false` | 是否无头；需要人工验证时保持 false |
| `verifySeconds` | `180` | 有头遇到验证挑战等待人工/system.remote_ui 的秒数 |
| `timeoutMs` | `300000` | 执行预算，范围 30000–900000 |

## 验证挑战

遇到 2FA、检查点、reCAPTCHA/Turnstile 一律 `need_human`，不自动绕过。有头模式会保持窗口并等待最多 `verifySeconds`，期间可用 `system.remote_ui` 的 `observe`/`act` 完成验证；验证通过后 skill 自动继续。`headless=true` 时直接返回 `need_human` 并保存截图到 artifactDir。

## 测试

```bash
node --test skills/facebook.account_login/test/params.test.mjs
```
