# 授权与排障（AI 操作手册）

本技能只有一个授权：Cloudflare（wrangler OAuth）。静态站不要主机，不涉及任何主机商。

## wrangler login 的正确姿势

1. `node scripts/puffergo-static.mjs login` —— 脚本会先吐一行 JSON，里面的
   `authorize_url` 就是要给用户的链接。**进程必须活着等回调**（约 5 分钟超时），
   所以不要用会提前退出的方式跑它（后台管道、一次性 shell 都会把接收服务带死，
   用户点完只会看到 connection refused）。
2. 用户在自己的 Chrome 里打开链接 → 登录 → 在「Wrangler wants to access your
   account」页点 **Authorize**。这一下是他在授权自己的账号，**AI 不代点**。
3. 成功标志：脚本输出 `loggedIn: true`。token 落 `~/.wrangler/config/default.toml`，
   自动续期，之后所有命令免登录。判断连没连上永远看 `check`，不看文件时间。

## 实测踩过的坑（按出现顺序）

| 现象 | 根因 | 解法 |
|---|---|---|
| 用户点完 Allow，浏览器显示 localhost 拒绝连接 | 发起 login 的进程已死，8976 端口没人监听，授权码作废 | 重新 login，确认进程活着再让用户点 |
| 回调报 `request_forbidden` / CSRF value does not match | 同一浏览器同时开了多个授权页，或页面处于自动化/调试上下文，state 对不上 | 关掉多余标签页；让用户用正常窗口只点这一次；别连续重试 |
| 首次 deploy 报错误码 `10063`（subdomain） | 新 Cloudflare 账号的 workers.dev 子域名未开通 | 让用户打开一次 dash 的 Workers & Pages 页面，自动开通后重发 |
| deploy 成功但域名要过几分钟才通 | DNS 传播 + Let's Encrypt 签证书需要时间 | `bind-domain` 内置轮询；返回 `domain_pending` 时几分钟后 `status` 复查，不要当失败重绑 |
| npx 拉 wrangler 很慢 | 默认 npm 源在国内慢 | 配国内 npm 镜像（如腾讯云镜像）后重试 |

## 权限说明（为什么必须走 OAuth）

普通 API token 若没有 Workers/Pages 写权限，deploy 会报
`No access to the specified resource`。wrangler OAuth 自带 `workers_scripts.write`
+ `pages.write`，且用户在 My Profile → Access Management → Connected Applications
随时可撤销——这正是我们选它的原因：**客户本人授权、随时可撤销、密码不进上下文**。

## 验证连通的标准动作

- `check`：红绿灯，全绿才开工。
- 部署后以脚本返回的 `verified: true` 为准（内部已回读线上 200），
  不要凭"命令退出码 0"就跟用户说上线了。
