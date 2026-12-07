/**
 * `puffergo site credits` — 「这个站的 PufferGo 账号还有多少 AI 额度」。
 *
 * 为什么单独一条命令：`site setup` 是开工前的体检，太长、太重；客户在写文章、生成页面之前
 * 随手问一句「还能用吗」时，AI 需要一条又快又只读的命令，而不是把整份体检再跑一遍。
 *
 * 它只读，不做任何改动；拿不到就老实说拿不到（`unknown`），绝不返回 0 冒充「用完了」。
 */
import { fetchAiCredits } from './accountQuota';
import { resolveSite } from './site';
import { siteErrorOutput, type CmdCtx, type Out } from './siteCmd';

export const ACCOUNT_USAGE = 'puffergo site credits [--site <url>]';

export async function cmdAccountCredits(ctx: CmdCtx): Promise<Out> {
  try {
    const { config } = await resolveSite(ctx.dir, ctx.flags.get('site'));
    const ai = await fetchAiCredits(config.siteUrl, config);
    if (!ai) {
      return {
        ok: true,
        site: config.siteUrl,
        known: false,
        message:
          'The site did not answer the credits question. That is NOT "out of credits" — you simply do not know. This is usually an expired/re-logged-in site (run `puffergo login` again) or a plugin older than the version that added the endpoint. Editing pages and uploading products do not need credits and still work.',
      };
    }
    return { ok: true, site: config.siteUrl, known: true, ...ai };
  } catch (e) {
    const siteErr = siteErrorOutput(e);
    if (siteErr) return siteErr;
    return { ok: false, code: 'error', message: e instanceof Error ? e.message : String(e) };
  }
}
