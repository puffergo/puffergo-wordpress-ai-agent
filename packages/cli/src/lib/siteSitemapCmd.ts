/**
 * `puffergo site sitemap refresh` — 让站点的 XML sitemap 重新生成一份。
 *
 * 为什么需要：Rank Math 等 SEO 插件把生成的 XML 缓存起来，而它的缓存清理
 * （Cache_Watcher）只在 admin / cron 请求里初始化——通过 REST API 发布文章
 * 时不会挂载，缓存因此不清：新文章、新分类迟迟进不了 sitemap，要等有人在
 * wp-admin 里再保存一次才更新。命令做的是让插件清掉那份缓存，下一次请求
 * 由 SEO 插件按当前内容重新生成。
 *
 * 走的是插件自己暴露的 cache 刷新注册表（POST /puffergo/v1/cache/refresh，
 * resources: ['sitemap']），不做任何绕过插件公开入口的写操作。
 */

import { client, runWith, type CmdCtx, type Out } from './siteCmd';

export const SITE_SITEMAP_USAGE = 'puffergo site sitemap <refresh> [--site <url>]';

interface RefreshResult {
  id: string;
  ok: boolean;
  detail?: string;
}

export async function cmdSiteSitemapRefresh(ctx: CmdCtx): Promise<Out> {
  return runWith(client, ctx, async c => {
    const res = (await c.refreshCache(['sitemap'])) as { results?: RefreshResult[] };
    const item = (res?.results ?? []).find(r => r.id === 'sitemap');
    if (!item) {
      return { ok: false, code: 'no_result', message: '站点没有返回 sitemap 的刷新结果。' };
    }
    if (!item.ok) {
      return {
        ok: false,
        code: 'sitemap_not_refreshed',
        message: item.detail || '站点没有清掉 sitemap 缓存（这个站可能没有装带 sitemap 缓存的 SEO 插件）。',
      };
    }
    return {
      ok: true,
      site: c.siteUrl,
      detail: item.detail || 'sitemap 缓存已清空，下次请求会按当前内容重新生成。',
    };
  });
}

/**
 * 发布/写入之后顺手清一次 sitemap 缓存：新文章、新分类才会进 sitemap。
 *
 * 不做失败重试、也不让整个命令失败 —— 老版本插件没有 sitemap 这个资源（返回
 * 「未知项目」）时静默跳过，发布本身仍然算成功；用户仍可用
 * `puffergo site sitemap refresh` 单独再刷新一次。
 */
export async function refreshSitemapQuietly(c: {
  refreshCache: (r: string[]) => Promise<unknown>;
}): Promise<'refreshed' | 'skipped'> {
  try {
    const res = (await c.refreshCache(['sitemap'])) as { results?: RefreshResult[] };
    const item = (res?.results ?? []).find(r => r.id === 'sitemap');
    return item?.ok ? 'refreshed' : 'skipped';
  } catch {
    return 'skipped';
  }
}
