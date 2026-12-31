---
name: puffergo-static-site
description: >-
  给只要几个页面的客户做轻量静态网站：聊天收集业务信息 → AI 生成纯静态 HTML →
  一条命令发布到 Cloudflare Workers Static Assets → 免费子域名立刻能看，之后买了域名再绑上。
  与 WordPress 路线（puffergo-wordpress-deploy）相对：这是轻量档，不要主机、不要服务器、除域名外全免费。
  当用户说「做个简单网站 / 三五个页面就行 / 不要 WordPress / 静态站 / 先免费看看效果 /
  我没有域名能不能先做」时使用。已有 WordPress 站要改内容用 puffergo-wordpress-content。
---

# 静态站上线（轻量档）

一句话：**AI 建站、AI 发布，用户只做两件事——授权点一下、（可选）买域名付款。**

本技能只提供工具（`scripts/puffergo-static.mjs`），不做内容质检、不做回滚。
页面做成什么样由你和用户自己负责；版本安全交给 git——骨架不自动 `git init`，
要不要给工作目录建仓库你自己定（建议：发布成功后顺手 `git init && git add -A && git commit`，
之后每次 deploy 前提交一次，改坏了用 git 恢复）。

## 开工前：问清楚 + 红绿灯

1. 先问三件事：**做什么业务**（用来起名字和写内容）、**有没有域名**、**要什么语言**。
2. 没有域名的用户直接告诉他：「我先给你一个免费地址，马上能看效果；以后想挂正式域名，买一个我再一条命令绑上。」两条路共用同一条发布链，转正零迁移。
3. 跑 `node <技能目录>/scripts/puffergo-static.mjs check`：
   - 全绿长这样：`{"ok":true,"ready":true,...}` → 往下走；
   - 没就绪时返回 `code:"not_ready"` + `missing:[{item,fix}]`，`item` 只会是这三个值：
     `wrangler` / `cloudflare_login`（→ 跑 login）/ `workers_dev_subdomain`
     （→ 让用户打开一次 dash.cloudflare.com 的 Workers & Pages 页面，自动开通）。

## 主流程

```
check → init [名字] → AI 写 site/ → deploy →（有域名才 bind-domain）→ status 汇报
```

- **init**：名字随口起（如 `acme-gear`），用户给了域名就用域名派生。就是个文件夹，
  以后绑域名时状态会自动改名，不用纠结。多站点 = 多个工作目录，互不干扰；
  `status --all` 列出本机所有站点。**不要向用户预报预览地址**——真实地址带账号后缀，
  由 Cloudflare 决定，一律以 deploy 返回的 `url` 为准。
- **写内容**：全部写进 `site/`。格式约定：
  - 每页一个文件夹（`about/index.html`），根目录必须有 `index.html`；
  - 共享资源放 `site/assets/`，页面里**一律用绝对路径引用**（`/assets/style.css`、
    `/about/`）——相对路径在子目录页面下会 404；
  - 样式是编译好的静态 CSS，**不要 `<script>`、外部 CDN、模板表达式残留**。
  演示性质站点内容编满编像，不留空。
- **deploy**：脚本会回读线上确认 200 才算成功；把返回的 `url` 发给用户看效果。
  首次跑要经 npx 拉 wrangler，**预留约 2 分钟**，别设短超时。
- **bind-domain**：前提是该域名 NS 已在 Cloudflare——判断方法就是 `dig +short NS <根域>`，
  输出含 `cloudflare.com` 才算；不在的话按 puffergo-wordpress-deploy 技能「NS 不在
  Cloudflare，怎么引导」一节的迁移话术处理（客户在注册商后台改 NS，我们碰不到他的账号）。
  脚本内部完成改名→重配→发布→轮询 https 真通，可能要等几分钟；返回
  `domain_pending` 不是失败，几分钟后 `status` 复查即可。
- **日常改站**：读状态文件找到工作区 → 改 `site/` → `deploy` → 生效。

## 授权红线

Cloudflare 授权页上的 Allow **必须用户本人点**，你不代点。链接送达方式不限
（消息里发给他，或宿主有浏览器能力就替他打开标签页都行）；**同一浏览器不要同时开
多个授权页**，失败一次（CSRF/超时）就关掉重来，不要原地反复重试。
token 落本机 wrangler 存储，你不读、不打印明文。

## 命令没覆盖的情况

本技能只覆盖高频动作。遇到命令管不到的事（查账号设置、特殊域名场景、清理旧项目、
账单问题），**基于实际情况直接回答用户并给指导**，必要时引导他在 Cloudflare 控制台
完成，不必强行走命令。删除站点就是例子：低频操作，确认后手动跑
`npx wrangler delete <项目名> --force` 即可。

## 排障

- 发布报 `10063` / subdomain → workers.dev 未开通，见上面红绿灯。
- `Unauthorized` → 授权失效，重跑 `login`。
- npx 拉包慢/失败 → 配置国内 npm 镜像（如腾讯云镜像）后重试。
- 完整 OAuth 踩坑对照表见 `references/oauth-and-troubleshooting.md`。
