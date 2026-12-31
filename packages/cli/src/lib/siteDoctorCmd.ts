/**
 * `puffergo site doctor` —— 站外体检：站上已发布的内容，搜索引擎和 AI 到底能不能看到、能不能读懂。
 *
 * 两组检查共用一次抓页：
 *   index  能不能被发现——站点地图覆盖、地图里的地址能不能打开、robots 挡没挡、页面自己声不声明不收录
 *   images 能不能用——页面打得开、页面里的图在不在、有没有还指着源站
 *
 * 为什么合并成一条命令：这两组都要把每个页面抓一遍，分开跑就是抓两遍。共享主机上一次多余的抓取
 * 就是一次限流风险（429 会被误当成丢图）。
 *
 * 为什么只查这两组：按页的内容检查（标题、H1、alt、占位、死链）归 `content check`——它登录插件、
 * 读得到内容本身，而且已经在用渲染后的 HTML 判 H1。这里只看「外面看到的是什么」，不重复那一层。
 *
 * 只读：只发 GET，不写任何东西。
 */
import { PRODUCT_TYPE } from './agentClient';
import { client, runWith, type CmdCtx, type Out } from './siteCmd';
import {
  buildIndexReport,
  hasIndexProblems,
  isNoindex,
  loadSitemap,
  normalizeUrl,
  type IndexItem,
  type IndexProblem,
  type Probe,
} from './siteSitemap';
import { verifyPageImages, type ImageProblem, type PageHtml } from './siteVerify';

export interface SiteItem {
  link?: string;
  permalink?: string;
  status?: string;
  title?: string;
}

/** 一条发现：编号稳定，客户和 AI 对得上号。 */
interface Finding {
  code: string;
  level: 'blocker' | 'warning';
  url: string;
  title?: string;
  message: string;
}

const TYPE_LABEL: Record<string, string> = { page: 'page', post: 'post', [PRODUCT_TYPE]: 'product' };

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export interface FetchedPage {
  url: string;
  kind: Probe['kind'];
  status: number | string;
  html: string;
  noindex: boolean;
}

/**
 * 抓一个页面。429/5xx/网络抖动各重试一次——共享主机会按 IP 限流，一次瞬断就判「页面挂了」是误报。
 */
export async function fetchPage(url: string): Promise<FetchedPage> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; PufferGoDoctor/1.0)', accept: 'text/html,*/*' },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 200) {
        const html = await res.text();
        return { url, kind: 'ok', status: 200, html, noindex: isNoindex(res.headers, html) };
      }
      try {
        await res.body?.cancel();
      } catch {
        /* 断开失败不影响结论 */
      }
      if ((res.status === 429 || res.status === 503 || res.status >= 500) && attempt === 0) {
        await sleep(1500);
        continue;
      }
      if (res.status === 429 || res.status === 503)
        return { url, kind: 'throttled', status: res.status, html: '', noindex: false };
      if (res.status === 404 || res.status === 410)
        return { url, kind: 'dead', status: res.status, html: '', noindex: false };
      return { url, kind: 'error', status: res.status, html: '', noindex: false };
    } catch (e) {
      if (attempt === 0) {
        await sleep(1500);
        continue;
      }
      return {
        url,
        kind: 'error',
        status: e instanceof Error ? e.message.slice(0, 60) : 'error',
        html: '',
        noindex: false,
      };
    }
  }
  return { url, kind: 'error', status: 'error', html: '', noindex: false };
}

export async function fetchPages(urls: string[], concurrency = 6): Promise<FetchedPage[]> {
  const out: FetchedPage[] = [];
  for (let i = 0; i < urls.length; i += concurrency) {
    const batch = urls.slice(i, i + concurrency);
    out.push(...(await Promise.all(batch.map(fetchPage))));
  }
  return out;
}

/** 已发布的内容，按类型分页取全（插件每页 50，返回里带总页数）。 */
export async function publishedInventory(
  c: Awaited<ReturnType<typeof client>>,
  warnings: string[],
): Promise<IndexItem[]> {
  const items: IndexItem[] = [];
  const seen = new Set<string>();

  for (const type of ['page', 'post', PRODUCT_TYPE]) {
    const label = TYPE_LABEL[type] ?? type;
    try {
      for (let page = 1; page < 60; page++) {
        const res = await c.findPosts<{ items?: SiteItem[]; pages?: number }>({ type, status: 'publish', page });
        for (const item of res?.items ?? []) {
          const url = item.link ?? item.permalink;
          if (!url || (item.status && item.status !== 'publish')) continue;
          const key = normalizeUrl(url);
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({ type: label, url, title: item.title });
        }
        if (!res?.pages || page >= res.pages) break;
      }
    } catch {
      // 这个站没有这个内容类型（比如没装产品）：跳过，不算失败。
      warnings.push(`读不到 ${label} 清单（这个站可能没有这种内容），这一类没参与对账。`);
    }
  }
  return items;
}

/** 图片那边的问题 → 统一的编号。 */
function imageFindings(problems: ImageProblem[]): Finding[] {
  return problems.map(p => {
    if (p.reason === 'source_leftover') {
      return {
        code: 'G3',
        level: 'blocker' as const,
        url: p.url,
        title: p.page,
        message: '这张图还指着源站，原站一关就裂。',
      };
    }
    if (p.reason === 'missing') {
      return {
        code: 'G2',
        level: 'blocker' as const,
        url: p.url,
        title: p.page,
        message: '这张图在目标站打不开（404），文件没传上去。',
      };
    }
    if (p.reason === 'throttled') {
      return {
        code: 'G2',
        level: 'warning' as const,
        url: p.url,
        title: p.page,
        message: '主机在限流（429），不是图丢了，过几分钟再看。',
      };
    }
    return {
      code: 'G2',
      level: 'warning' as const,
      url: p.url,
      title: p.page,
      message: '取不到这张图，地址或响应有问题。',
    };
  });
}

/** 收录那边的问题 → 统一的编号。 */
function indexFindings(report: ReturnType<typeof buildIndexReport>): Finding[] {
  const out: Finding[] = [];
  for (const p of report.missing) {
    out.push({
      code: 'I1',
      level: 'blocker',
      url: p.url,
      title: p.title,
      message: '这页已发布、也没声明不收录，但不在站点地图里：搜索引擎可能永远不知道它存在。',
    });
  }
  for (const p of report.dead) {
    out.push({ code: 'I2', level: 'blocker', url: p.url, message: `地图里有这个地址，但打不开（${p.status}）。` });
  }
  for (const p of report.foreignHost) {
    out.push({ code: 'I3', level: 'blocker', url: p.url, message: '地图里的地址不在这个站上，多半还指着别的域名。' });
  }
  for (const p of report.noindexInSitemap) {
    out.push({
      code: 'I6',
      level: 'blocker',
      url: p.url,
      message: '地址在地图里，页面自己却声明了 noindex：递上去也会被排除。',
    });
  }
  for (const p of report.pageUnreachable) {
    out.push({
      code: 'G1',
      level: 'blocker',
      url: p.url,
      title: p.title,
      message: `这个已发布页面打不开（${p.status}）。`,
    });
  }
  return out;
}

type Group = 'index' | 'images';

/** `--checks` 的解析：不给就两组都跑。 */
function wantedGroups(raw: string | undefined): { groups: Set<Group>; error?: string } {
  const items = (raw ?? 'index,images')
    .toLowerCase()
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const unknown = items.filter(i => i !== 'index' && i !== 'images' && i !== 'all');
  if (unknown.length)
    return { groups: new Set(), error: `--checks 只认 index、images 或 all，不认：${unknown.join('、')}` };
  if (items.includes('all')) return { groups: new Set<Group>(['index', 'images']) };
  return { groups: new Set(items as Group[]) };
}

export async function cmdSiteDoctor(ctx: CmdCtx): Promise<Out> {
  const { groups, error } = wantedGroups(ctx.flags.get('checks'));
  if (error) return { ok: false, code: 'usage', message: `${error}。用法：--checks index,images` };

  const maxPages = clampInt(ctx.flags.get('max-pages'), 200, 1, 1000);
  const maxUrls = clampInt(ctx.flags.get('max-urls'), 300, 1, 2000);
  const sourceOrigin = (ctx.flags.get('source') || '').trim() || undefined;
  const doIndex = groups.has('index');
  const doImages = groups.has('images');

  return runWith(client, ctx, async c => {
    const warnings: string[] = [];
    const inventory = await publishedInventory(c, warnings);

    // 站内内容抓一遍：两组共用这一份响应，不重复请求。
    const inventoryUrls = inventory.map(item => item.url);
    const capped = inventoryUrls.slice(0, maxPages);
    if (capped.length < inventoryUrls.length) {
      warnings.push(`已发布内容超过 ${maxPages} 个，只查了前 ${maxPages} 个（用 --max-pages 调高）。`);
    }
    const pages = await fetchPages(capped);
    const probes = new Map<string, Probe>();
    for (const page of pages)
      probes.set(normalizeUrl(page.url), { kind: page.kind, status: page.status, noindex: page.noindex });

    // 站点地图只在地图组要的时候读；它多出来的地址（分类、作者页）也探一遍，才知道能不能打开。
    const sitemap = doIndex ? await loadSitemap(c.siteUrl) : null;
    if (sitemap) {
      const extra = sitemap.urls.filter(url => !probes.has(normalizeUrl(url))).slice(0, maxUrls);
      if (extra.length) {
        for (const page of await fetchPages(extra)) {
          probes.set(normalizeUrl(page.url), { kind: page.kind, status: page.status, noindex: page.noindex });
        }
      }
    }

    const html: PageHtml[] = pages.filter(p => p.html).map(p => ({ url: p.url, html: p.html }));
    const imageReport = doImages ? await verifyPageImages(html, { sourceOrigin }) : null;
    const indexReport = sitemap
      ? buildIndexReport({ siteUrl: c.siteUrl, inventory, sitemap, probes, sampleSize: 5 })
      : null;

    const pageFailures: Finding[] = pages
      .filter(p => p.kind !== 'ok')
      .map(p => ({
        code: 'G1',
        level: (p.kind === 'throttled' ? 'warning' : 'blocker') as Finding['level'],
        url: p.url,
        message: p.kind === 'throttled' ? '主机在限流（429），这页这次没取到。' : `这页打不开（${p.status}）。`,
      }));
    const imageProblems = imageReport ? [...imageFindings(imageReport.problems), ...pageFailures] : pageFailures;
    // A template asking for a field name is a blocker of its own: the URL 404s, but "image missing" sends
    // whoever reads it looking for a file, when the file was never the problem — the block has no data.
    if (imageReport?.unbound.length) {
      const byName = new Map<string, string[]>();
      for (const u of imageReport.unbound) {
        const pages = byName.get(u.url) ?? [];
        pages.push(u.page);
        byName.set(u.url, pages);
      }
      for (const [name, pages] of byName) {
        imageProblems.unshift({
          code: 'G4',
          level: 'blocker' as const,
          url: name,
          title: pages.slice(0, 3).join('、'),
          message: `这个区块的图片写的是字段名「${name}」而不是地址，共 ${pages.length} 处：模板在，数据没到。按组件＋数据把这一块重新写一遍，图才会回来。`,
        });
      }
    }
    const indexProblems = indexReport ? indexFindings(indexReport) : [];
    const allProblems = [...indexProblems, ...imageProblems];

    const checks: Record<string, unknown> = {};
    if (indexReport) {
      checks.index = {
        ok: !hasIndexProblems(indexReport),
        counts: {
          published: { total: indexReport.inventory.total, ...indexReport.inventory.byType },
          inSitemap: { urls: indexReport.sitemap.urls, matched: indexReport.sitemap.matched },
          sitemapEntry: indexReport.sitemap.entry ?? null,
          sitemapDocuments: indexReport.sitemap.documents,
        },
        problems: indexProblems.slice(0, 50),
      };
    }
    if (imageReport) {
      checks.images = {
        ok:
          imageReport.unbound.length === 0 &&
          imageReport.problems.every(p => p.reason !== 'missing' && p.reason !== 'source_leftover'),
        counts: { pages: html.length, ...imageReport.images, unbound: imageReport.unbound.length },
        hosts: imageReport.hosts,
        problems: imageProblems.slice(0, 50),
        ...(imageReport.unbound.length ? { unbound: imageReport.unbound.slice(0, 50) } : {}),
      };
    }

    return {
      ok: !allProblems.some(p => p.level === 'blocker'),
      target: c.siteUrl,
      checks,
      summary: {
        blockers: allProblems.filter(p => p.level === 'blocker').length,
        warnings: allProblems.filter(p => p.level === 'warning').length,
      },
      warnings: [...warnings, ...(indexReport?.warnings ?? []), ...(imageReport?.warnings ?? [])].slice(0, 20),
      next: nextStep(
        indexReport,
        imageReport,
        allProblems.every(p => p.level !== 'blocker'),
      ),
    };
  });
}

function nextStep(
  index: ReturnType<typeof buildIndexReport> | null,
  images: { problems: ImageProblem[] } | null,
  clean: boolean,
): string {
  if (index) {
    if (index.sitemap.urls === 0) {
      return '这个站没有可读的站点地图：搜索引擎只能靠爬链接发现页面，新页可能很久不进索引。先让站点地图能用，再重跑。';
    }
    if (index.missing.length) {
      return `有 ${index.missing.length} 个已发布内容不在站点地图里（已排除 noindex 的情况）。先确认它们不是被地图设置排除，再重跑本条命令。内容本身要不要改，跑 puffergo content check。`;
    }
    if (index.dead.length || index.noindexInSitemap.length || index.foreignHost.length) {
      return '地图本身有问题（死链／和 noindex 冲突／域名不对）：按上面列的地址逐个处理。';
    }
  }
  if (images?.problems.some(p => p.reason === 'missing')) {
    return '有图在站上打不开：重跑一次 site import（图按 sha 复用，不会重复上传）；还缺就是内容包里原本没有。';
  }
  if (clean) {
    // 只跑了其中一组时，不替另一组打包票。
    const parts = [index ? '该进地图的都在' : '', images ? '图也都在' : ''].filter(Boolean);
    const both = parts.length === 2 ? `、${parts[0]}、${parts[1]}` : parts.length ? `、${parts[0]}` : '';
    return `站外看没有问题：页面都打得开${both}。内容层面跑 puffergo content check。`;
  }
  return '按上面列的问题逐个处理，改完重跑本条命令。';
}
