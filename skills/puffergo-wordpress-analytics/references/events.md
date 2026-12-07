# 事件与字段取值（回答「记了什么」时照这个说）

> 客户问「点了什么算数」「placement 有几种」「能不能加 Telegram」，都从这里取词，**不要自己造字段名或取值**。

## 事件

| 事件 | 什么时候发 | 参数 |
|---|---|---|
| `pg_contact_click` | 点直接联系方式（WhatsApp / 电话 / 邮箱 / 复制号码） | `channel`、`action`、`placement` |
| `pg_cta_click` | 点引导型按钮（去联系页 / 滚到表单 / 产品页询盘） | `cta`、`placement`、`label` |
| `pg_form_submit` | 必填项过了、请求发出前 | `form_source`、`product_id` |
| `pg_inquiry` | 服务端返回成功 | `form_source`、`product_id`、`product_name` |
| `pg_view_product` | 产品详情页加载 | `product_id`、`product_name` |

公共参数：`page_path`、`page_type`、`page_title`、`tz`、`visitor_id`。

## placement 五值

| 值 | 在哪 | 用在哪 |
|---|---|---|
| `header` | 页面顶栏 | 两种点击都用 |
| `content` | 正文 | 两种点击都用 |
| `footer` | 页脚 | 两种点击都用 |
| `float` | 右下角浮动联系组件 | 只用于 `pg_contact_click` |
| `product_detail` | 产品页正文里的 CTA | 只用于 `pg_cta_click` |

判断顺序：浮动组件 → `<header>` → `<footer>` → 其余算正文；产品页正文里的 CTA 再改记为 `product_detail`。

## 其余取值

- `channel`：`whatsapp` `phone` `email` `zalo` `wechat` `telegram` `line` `viber` `messenger` `skype` `sms`
- `action`：`open` | `copy`
- `cta`：`contact_page` | `inquiry_form`（也可由元素上的 `data-pg-cta` 自定义）
- `form_source`：`product` | `contact_page`
- `page_type`：`home` | `product` | `page` | `post` | `other`

## 报数时最容易说错的三句

1. **「40 个人点了」→ 错。** `by_cta` 是点击次数，不是人数；说「点了 40 次」。
2. **「页脚点了 40 次说明很有效」→ 错。** 页脚位置意向最低，要和 `content` / `product_detail` 比。
3. **「提交 10 次成功 6 次 = 转化率 60%」→ 错。** 那是**失败率 40%**，先修失败，再谈转化。

## 加渠道不用改代码

浮动组件里加 `pg-fc-<name>` class、正文放 `t.me` / `line.me` / `viber.com` / `m.me` 链接、或任意元素写 `data-pg-channel="<name>"`，都会被识别。客户问「能不能加 Telegram」——能，加完不用动统计。