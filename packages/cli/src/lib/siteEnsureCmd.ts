/**
 * `puffergo site ensure` — 建站环境：判定 + 修复，一条命令。
 *
 * 只关心"能不能开始建站"：WordPress 版本、插件、主题、站点地址、上传目录、设计变量、组件库、缓存。
 * 内容（画像、文案、图片、logo）不在这里。
 *
 * 判定和动作都在插件里（PHP 才读得准主题/上传目录/option），CLI 只转发和展示：
 *   puffergo site ensure              → 只读，逐项报 ok / blocked
 *   puffergo site ensure --fix        → 能修的自己修，修完再判一遍
 *   puffergo site ensure --fix --preset preset_apple
 *
 * 退出码：0 = 全部 ok/fixed；1 = 有 blocked（此时不要往下建站）。
 */
import { client, siteErrorOutput, abilityError, type CmdCtx } from './siteCmd';
import { AgentHttpError } from './agentClient';

export const SITE_ENSURE_USAGE = 'puffergo site ensure [--fix true] [--preset <scheme id>] [--site <url>]';

type Item = { id: string; state: 'ok' | 'fixed' | 'blocked'; evidence?: string; action?: string; detail?: string };

export async function cmdSiteEnsure(ctx: CmdCtx): Promise<unknown> {
  try {
    const c = await client(ctx);
    const fix = ctx.flags.get('fix') === 'true';
    const preset = ctx.flags.get('preset') ?? '';

    const res = (await c.ability('site-ensure', { fix, preset })) as {
      ok?: boolean;
      items?: Item[];
      summary?: Record<string, number>;
    };

    const items = Array.isArray(res.items) ? res.items : [];
    const blocked = items.filter(i => i.state === 'blocked');
    return {
      ok: blocked.length === 0,
      site: c.siteUrl,
      fixed: items.filter(i => i.state === 'fixed').length,
      summary: res.summary ?? {},
      items,
      ...(blocked.length
        ? {
            next: '上面 blocked 的那几项修完再建站；ok/fixed 的不用管。',
          }
        : {}),
    };
  } catch (e) {
    const site = siteErrorOutput(e);
    if (site) return site;
    if (e instanceof AgentHttpError) return { ...abilityError(e), ok: false };
    return { ok: false, code: 'ensure_error', message: e instanceof Error ? e.message : String(e) };
  }
}
