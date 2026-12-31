---
name: puffergo-wordpress-analytics
description: >-
  Look at how the customer's own WordPress site is doing and what to fix: whether Google Tag Manager
  is wired correctly, what visitors actually click, where inquiries come from, and turn that into a
  chart the customer can look at. Use when the user asks 数据怎么样 / 有多少人访问 / 询盘从哪来 /
  统计装了吗 / 接 GA4 / 接 GTM / 转化率 / 做个报表 / analytics / traffic / conversion rate.
  All site access goes through the bundled `puffergo` script; the site password never enters the chat.
---

# WordPress 数据与统计

## 四个技能各管什么（问到了要能答，不确定就切过去）

PufferGo 的技能是四个，装在一起、共用同一个 `puffergo` 脚本，但**各管一段，别越界，也别一问三不知**：

| 技能 | 管什么 | 什么时候切过去 |
|---|---|---|
| `puffergo-wordpress-deploy` | **从零把站建起来**：买域名、买主机、装 WordPress、装插件主题、配 DNS 和 SSL，直到 `site setup` 报 `coreReady: true` | 站还没建好、客户问域名/主机/网站打不开 |
| `puffergo-wordpress-content` | **站建好之后的页面与内容**：建页面、改页面某一块、改网址和 SEO、导航菜单、站点画像、SEO silo 与批量文章；整站页面生成走 `puffergo build fast` | 客户要页面、要文章、要改现有内容 |
| `puffergo-wordpress-products` | **产品**：上架产品、改产品、产品分类、样板 | 客户说产品、产品分类、批量上传产品 |
| `puffergo-wordpress-analytics` | **数据**：统计接得对不对、访客点了什么、询盘从哪来、出报表 | 客户问数据、问转化、问统计装没装 |

四条规矩：

- **客户问的事不在本技能范围，直接说「这个交给 XX 管」并把技能切过去**，不要硬答，也不要自己拼一套做法。
- **四个技能共用同一个 `puffergo` 脚本和同一份授权**，所以切换不需要重新登录、不需要重新装东西。
- **不确定归谁，按「站建好没有」分**：站没好 → deploy；站好了，要页面/文章/菜单/画像 → content；要产品 → products。
- **不要在别人负责的事情上给半套做法**。比如 content 不自己一页页拼整站，products 不管页面。半套做法比不答更糟——客户以为做完了。

## 先搞清楚一件事：数据从哪来

有两份数据，用途不同，**别混着说**：

| 来源 | 有什么 | 什么时候用 |
|---|---|---|
| **本站自己的库**（`analytics report`） | 点击、CTA、表单提交、询盘、产品浏览，带页面/位置/渠道/产品/时区 | 回答「谁点了什么」，出报表、画图 |
| **GA4**（`analytics status` 里的容器） | 访问量、来源渠道、落地页、实时人数 | 回答「来了多少人、从哪来」 |

本技能**只能读到本站自己的库**。客户问「这个月多少访问」——那是 GA4 的数，告诉他去 GA4 看实时/流量获取，或者先把容器接好。**不要用点击数据冒充访问量。**

## 命令

`node <本技能目录>/scripts/puffergo.mjs <命令>`，下文简写为 `puffergo`。

| 命令 | 作用 |
|---|---|
| `puffergo analytics status` | 接没接、自检过没过、库里有多少数据。返回 `state` 是 `not_connected` / `collecting` / `wired_no_data` / `not_wired` / `legacy_gtag` 之一 |
| `puffergo analytics setup --gtm-id GTM-XXXXXXX` | 写入容器 ID 并立刻自检（会去抓一次首页验证代码真的输出了） |
| `puffergo analytics setup --gtm-id … --no-log` | 同上，但关掉本站留底（只发 GA4，本地不存） |
| `puffergo analytics check` | 不动配置，只重跑自检 |
| `puffergo analytics report --days 30` | 聚合数据：按事件、按天、按位置、按渠道、按产品，外加提交→成功漏斗 |
| `puffergo analytics report --days 7 --html report.html` | 同上，另存一张单文件 HTML 图，客户用浏览器打开 |

所有命令返回 JSON。失败时是 `{ok:false, code, message}`。

**字段和取值的准确定义在 `references/events.md`**，回答「placement 有几种」「点了算不算转化」时照那里说，不要自己造字段名。

## 场景一：客户要「把统计接上」

**先看状态，别急着动手：**

```
puffergo analytics status
```

看 `state`：

| state | 意思 | 下一步 |
|---|---|---|
| `not_connected` | 这个站还没接任何统计（`mode` 是 `not_connected`）。**不是「默认帮你选了 gtag」** | 走「没接过的新站」顺序：建容器 → 读 ID → setup |
| `legacy_gtag` | 老办法直连 GA4，能用，但没有容器 | 问一句要不要迁到容器；不迁也能出报表 |
| `not_wired` | 配了但没生效 | 看 `checks` 里哪条 `pass:false`，按 `hint` 修 |
| `wired_no_data` | 接好了，还没人点 | 让他去站上点一次，再跑 report |
| `collecting` | 正常收数据 | 直接看数据 |

**没接过的新站，顺序是：建容器 → 读 ID → setup → 验收。**

1. 让客户在 [GTM](https://tagmanager.google.com/) 建一个容器，填自己的网站地址。**容器必须在他自己的 Google 账号下**——容器不能转让，用我们的账号建等于把数据锁死在我们这儿。
2. 建好后页面右上角有个 `GTM-XXXXXXX`，**原样抄给我**（客户不用懂它是什么）。
3. 跑 `puffergo analytics setup --gtm-id GTM-XXXXXXX`。
4. 自检会抓一次首页，确认：容器输出了、只有一个容器、没有第二条 GA4、加载顺序对。四条全过才算接上。

**说人话的验收**：「代码已经接上了，Google 那边能收到访问了。接下来要在容器里把『询盘』这类事件也配上，我去做/你点两下。」

**容器里的 GA4 事件还没配时会怎样**：GA4 只看得到访问量，看不到询盘。本站自己的库不受影响，事件照常记。要区分清楚，别让客户以为「没数据 = 没人点」。

## 场景二：客户问「数据怎么样」

```
puffergo analytics report --days 30
```

**怎么念这份数据**（按这个顺序说，别一上来念字段）：

1. **多少人来、做了多少事**：`totals.visitors` / `totals.events`。
2. **他们更愿意怎么联系**：`by_channel`。`action:open` 是真点了，`action:copy` 是复制了号码。
3. **哪个位置在起作用**：`by_cta`，看 `placement`（`header` 顶栏 / `content` 正文 / `footer` 页脚 / `product_detail` 产品页）和 `label`（按钮原文）。
4. **哪个产品带来询盘**：`by_product`。
5. **表单有没有卡住**：`funnel`。`form_submit` 是提交，`inquiry` 是成功，`dropped` 是差——差的那部分是服务端或网络失败，**这是真问题，要主动说**。

**要能给判断，不要只报数**：

- 「8 个询盘里有 5 个来自产品页」→ 产品页的 CTA 在起作用。
- 「WhatsApp 点了 20 次，复制号码 15 次」→ 客户更爱先复制、再自己加，说明按钮位置没问题。
- 「提交 10 次成功 6 次」→ 发信或接口有问题，先查这个，别谈转化率。
- 「页脚 CTA 点了 40 次，正文 5 次」→ 页脚是装饰，真正的位置不在那儿。

**数据太少不要硬分析。** 十来个事件说明不了趋势，直接说「现在样本太少，跑一周再看」。

## 场景三：客户要「一张图 / 一份报表」

```
puffergo analytics report --days 30 --html analytics.html
```

返回里的 `html` 是文件路径。这张图是单文件、内联 SVG、不连外网，客户双击就能用浏览器打开，不用装东西。

**发微信别发 HTML 文件**——手机微信收到 `.html` 只会当附件，打不开。要在微信里发，就用宿主自带的截图能力把图截成 PNG 再发；或者把 HTML 放到网站上给个链接。

图里有四块：每天发生了什么、表单漏斗、哪个位置的 CTA 有人点、客户更愿意怎么联系。

**发之前先把结论说出来**，图是证据不是答案：「上个月 42 次点击、3 个询盘，八成来自产品页——图我放这儿了。」

如果客户要的是**访问量趋势**（不是点击），那是 GA4 的事：`analytics status` 里的容器 ID 给他，让他去 GA4 看「报告 → 互动 → 流量获取」。**我们不重复造一个访问量看板。**

## 几个必须记住的判断

- **不要凭感觉报数。** 任何数字都必须来自 `analytics report` 的返回，不许估算、不许拿行业平均值代替。
- **先说人话，再给证据。** 「上周有 12 个人点了 WhatsApp，3 个提交了询盘」比一堆字段名有用。
- **点击次数 ≠ 人数。** `by_cta` 里同一个人可能点十次。说「点了 40 次」可以，说「40 个人点了」是错的。
- **IP 和时区只是参考。** 挂了 VPN 的人，时区能对上、IP 对不上；反过来也一样。别拿它当「这个客户在德国」的证据。
- **本站留底默认开着，保留 90 天。** 客户说不要，跑 `setup` 时加 `--no-log`；但要说清代价：关掉之后，GA4 那边的明细最多留 14 个月，过了就查不到了。
- **访客拒绝 Cookie 时，本站也不记。** 所以欧洲访客的数据天然偏少，这是合规，不是 bug。
- **不要承诺「接上就有数据」。** 新站没流量，接完还是 0，要先有访问。

## 出问题怎么查

| 现象 | 先看 | 大概率是 |
|---|---|---|
| `state: not_wired` | `checks` 里哪条 false | 容器 ID 抄错、缓存没刷、别的插件又插了一条 GA4 |
| `state: wired_no_data` | 自己点一次再看 | 事件层没加载（页面有缓存）、或用户没点 |
| `report` 全是 0 但 GA4 有访问 | `status.log_enabled` | 留底被关了 |
| 询盘有、点击没有 | `by_event` | 点击事件没接上，看是不是老主题模板 |
| 提交多、成功少 | `funnel` | 发信挂了 / 接口挂了，先修这个 |

## 底线

- **不替客户改 GA4 里的东西**（媒体资源、转化设置），只读不写。
- **不在对话里出现网站密码。** 全部走 `puffergo` 脚本持有的凭据。
- **不编数据。** 报告里没有的，就说没有。