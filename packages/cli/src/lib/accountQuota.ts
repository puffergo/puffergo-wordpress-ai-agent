/**
 * `puffergo site setup` 顺带报一句「这个站还能不能用 AI」。
 *
 * 额度的唯一真源是 PufferGo 账号：服务端返回 `plan.name` 与 `quota.aiCreditsRemaining`。
 * CLI 手上没有那把 Key，也不该有——Key 存在插件的站点 option 里，所以这里经插件的后台代理去问。
 *
 * **必须出示凭据**：额度与套餐是站点所有者的商业信息，不是谁都能扫的公开数据，所以插件只给
 * 「有资格问的人」答卷。CLI 用 `puffergo login` 换来的 WordPress 应用密码走 HTTP Basic
 * （插件用 `current_user_can('edit_posts')` 认这个身份），和改页面、传产品同一套凭据——
 * 站点 API Key 始终留在插件里，不进 CLI、不进 AI 的上下文。
 *
 * 三条纪律：
 *   1. **拿不到就返回 null，什么都不说。** 返回 `unknown: true` 会被 AI 讲成「你没钱了」，那是最坏的结果：
 *      客户明明有额度，却被劝去充值（或反过来，以为还能用结果 401）。
 *   2. **只报状态，不报怎么买、多少钱。** 价格随套餐变，写进 CLI 就等于写进技能文件、写进客户机器。
 *   3. **不因为额度停下来。** 额度为 0 时改页面、上产品照样能用，所以这里不返回问题项，只给一句 note。
 */

/** 问额度时要出示的站点凭据：`puffergo login` 存下来的应用密码那一对。 */
export interface SiteAuth {
  username: string;
  appPassword: string;
}

export interface AiCredits {
  /** 账号当前套餐的名字（Free / Pro / VIP / Ultimate …），插件没给就是 null。 */
  plan: string | null;
  /** 剩余 AI 积分；插件没给就是 null。 */
  remaining: number | null;
  /** 订阅已过期时插件会把这个数归零，单独标出来，免得 AI 说成「用完了」。 */
  expired: boolean;
  /** 站点有没有连上 PufferGo 账号；false 时 AI 功能一律 401。 */
  connected: boolean;
  /** 给 AI 看的一句话结论；额度充足时不填，省得每次播报都提钱。 */
  note?: string;
}

/**
 * 问插件「这个站的 PufferGo 账号还有额度吗」。
 *
 * `auth` 是 `puffergo login` 存下来的那一对（用户名 + 应用密码），转成 HTTP Basic 发给插件。
 * 插件不认识匿名请求：没有凭据的人连「这个站有没有连账号」都探不到。
 *
 * 任何一步失败都返回 null：凭据不在（没登录 / 授权被撤销）、站点不支持这个接口（插件太旧）、
 * 账号没连、网络抖动——对技能来说都属于「不知道」，而不是「没有」。
 */
export async function fetchAiCredits(siteUrl: string, auth?: SiteAuth): Promise<AiCredits | null> {
  if (!auth || !auth.username || !auth.appPassword) return null;
  // 插件自己的 REST 命名空间；走站点同源，凭据是 WordPress 应用密码（Basic），不是 PufferGo 的 Key。
  const url = `${siteUrl.replace(/\/+$/, '')}/wp-json/puffergo/v1/account/ai-credits`;
  const authorization = `Basic ${Buffer.from(`${auth.username}:${auth.appPassword}`).toString('base64')}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: authorization },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      ok?: boolean;
      plan?: string | null;
      remaining?: number | null;
      expired?: boolean;
      connected?: boolean;
    };
    if (!body || body.ok !== true) return null;

    // 插件明确说「这个站还没连 PufferGo 账号」——这不是没额度，是没连。
    if (body.connected === false) {
      return {
        plan: null,
        remaining: null,
        expired: false,
        connected: false,
        note: 'This site has NOT connected a PufferGo account yet (plugin → PufferGo → Connect now). PufferGo AI features will return 401 until it does; editing pages and products through this CLI still works.',
      };
    }

    const remaining = typeof body.remaining === 'number' ? body.remaining : null;
    const out: AiCredits = {
      plan: body.plan ?? null,
      remaining,
      expired: body.expired === true,
      connected: true,
    };
    if (body.expired) {
      out.note =
        'The PufferGo subscription behind this site has expired, so AI credits read as 0. Tell the customer their plan needs renewing in the PufferGo dashboard; one-off work through this CLI still works.';
    } else if (remaining === 0) {
      out.note =
        'PufferGo AI credits are used up. Say so plainly and point them to their PufferGo dashboard to top up — do not quote prices, do not invent plans. Page edits and product uploads through this CLI do not need credits and should continue.';
    } else if (remaining !== null && remaining <= 200) {
      out.note = `Only ${remaining} PufferGo AI credits left — mention it once before starting anything that generates content.`;
    }
    return out;
  } catch {
    return null;
  }
}
