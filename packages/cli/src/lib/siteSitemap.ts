/**
 * 收录自检：站上已发布的内容，有多少真的进了站点地图，地图里的地址能不能打开。
 *
 * 为什么要有它：页面发布成功、前台也打得开，不代表搜索引擎会来看。只要它不在站点地图里，
 * 一个十几页的小站可能几个月都爬不到——这个错是静默的，页面是好的，就是搜不到，谁都不会主动发现。
 * 所以这里不问「有没有站点地图」，而是拿两份清单对账：
 *   站上已发布 12 页，地图里只有 9 页 → 那 3 页就是漏的。
 *
 * 三条事实决定了实现方式：
 *   - 入口不固定：Rank Math / Yoast 用 /sitemap_index.xml，WordPress 自带 /wp-sitemap.xml。
 *     所以先读 robots.txt 的 Sitemap 行，再依次试常见地址，谁先给出合法地图就用谁。
 *   - 入口通常是索引（sitemapindex），真正的地址在子图里，要跟进去；子图数量有上限，防止大站把命令拖死。
 *   - 漏页分两种，处理完全相反：noindex 的页面本来就不该进地图（报出来就是误报），
 *     能收录却没进才是问题。所以每个页面都要取一次 HTML 看 robots。
 *
 * 只读：只发 GET，不写任何东西。
 */

export interface IndexItem {
  type: string;
  url: string;
  title?: string;
}

export interface SitemapDocument {
  url: string;
  status: number | string;
}

export interface SitemapLoad {
  /** 实际用上的入口（没找到就是空）。 */
  entry?: string;
  urls: string[];
  /** 读了几份文档（入口 + 子图）。 */
  documents: number;
  tried: SitemapDocument[];
  /** 子图太多，只跟了前 N 份：地址清单不完整，对账会误报漏页。 */
  truncated: boolean;
  warnings: string[];
}

export type ProblemKind = 'missing' | 'dead' | 'unreachable' | 'noindex_in_sitemap' | 'foreign_host';

export interface IndexProblem {
  kind: ProblemKind;
  url: string;
  type?: string;
  title?: string;
  status?: number | string;
}

export interface Probe {
  /** ok：拿到了 200 的页面；dead：404/410；throttled：429/503 重试后仍然限流；error：其它。 */
  kind: 'ok' | 'dead' | 'throttled' | 'error';
  status: number | string;
  /** 这一页自己声明了 noindex：它本来就不该进站点地图。 */
  noindex: boolean;
}

export interface IndexReport {
  /** 站上已发布的内容，按类型计数。 */
  inventory: { total: number; byType: Record<string, number> };
  /** 站点地图里有多少地址，其中多少和站上内容对上了。 */
  sitemap: { entry?: string; urls: number; documents: number; matched: number; extra: number };
  /** 该进没进：已发布、能收录，却不在站点地图里。这是本命令存在的理由。 */
  missing: IndexProblem[];
  /** 地图里有、但打不开（404/410）。 */
  dead: IndexProblem[];
  /** 地图里有、但这次取不到（限流/网络），没有结论。 */
  unreachable: IndexProblem[];
  /** 在地图里，却自己声明了 noindex：递了会被排除的地址。 */
  noindexInSitemap: IndexProblem[];
  /** 地图里的地址不在这个站上（多半还指着源站）。 */
  foreignHost: IndexProblem[];
  /** 已发布的页面本身打不开。 */
  pageUnreachable: IndexProblem[];
  /** 不在地图里、也不是内容页的地址（分类、作者页、归档）：正常的，只报数。 */
  extraSamples: string[];
  warnings: string[];
}

interface HttpSettings {
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  retryDelayMs: number;
  timeoutMs: number;
  userAgent: string;
}

const DEFAULT_SETTINGS = {
  retryDelayMs: 1500,
  timeoutMs: 20_000,
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
};

/** 常见入口：前两个是 SEO 插件，最后一个是 WordPress 自带。 */
const CANDIDATE_ENTRIES = ['/sitemap_index.xml', '/sitemap.xml', '/wp-sitemap.xml'];

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function settingsOf(options: {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
  timeoutMs?: number;
}): HttpSettings {
  return {
    fetchImpl: options.fetchImpl ?? fetch,
    sleep: options.sleep ?? defaultSleep,
    retryDelayMs: options.retryDelayMs ?? DEFAULT_SETTINGS.retryDelayMs,
    timeoutMs: options.timeoutMs ?? DEFAULT_SETTINGS.timeoutMs,
    userAgent: DEFAULT_SETTINGS.userAgent,
  };
}

/**
 * 把地址压成可比的形式：主机小写、去掉 www、路径去尾斜杠、丢掉锚点。
 * 查询串要留着——固定链接是朴素形式的站，页面地址就是 `/?page_id=12`，丢了查询串所有页会变成同一个 `/`。
 */
export function normalizeUrl(url: string): string {
  const raw = (url ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const host = u.host.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return `${host}${path}${u.search}`;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

/** robots.txt 里的 `Sitemap:` 行。可能有多条（主站、子站各一）。 */
export function sitemapsFromRobots(txt: string): string[] {
  const out: string[] = [];
  for (const line of (txt ?? '').split(/\r?\n/)) {
    const hit = line.match(/^\s*sitemap\s*:\s*(\S+)/i);
    if (hit) out.push(hit[1]);
  }
  return out;
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 一份 XML 是地图还是索引。
 * 判断依据是根元素：`sitemapindex` 装的是子图，`urlset` 装的是页面地址，
 * 两个都不是就说明这不是地图（常见于返回 200 的首页或 404 页）。
 */
export function parseSitemap(xml: string): {
  kind: 'index' | 'urlset' | 'unknown';
  urls: string[];
  children: string[];
} {
  const text = xml ?? '';
  const locs = [...text.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)].map(m => decodeXml(m[1]).trim()).filter(Boolean);
  if (/<sitemapindex[\s>]/i.test(text)) return { kind: 'index', urls: [], children: locs };
  if (/<urlset[\s>]/i.test(text)) return { kind: 'urlset', urls: locs, children: [] };
  return { kind: 'unknown', urls: [], children: [] };
}

function absolute(url: string, siteUrl: string): string {
  try {
    return new URL(url, siteUrl).href;
  } catch {
    return url;
  }
}

interface Fetched {
  status: number | string;
  ok: boolean;
  text: string;
  headers: Headers | null;
}

/** 取一份文档；限流和网络抖动各重试一次，避免一次瞬断就判「没有站点地图」。 */
async function get(url: string, settings: HttpSettings, accept: string): Promise<Fetched> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await settings.fetchImpl(url, {
        redirect: 'follow',
        headers: { 'user-agent': settings.userAgent, accept },
        signal: AbortSignal.timeout(settings.timeoutMs),
      });
      if (res.status === 200) return { status: 200, ok: true, text: await res.text(), headers: res.headers };
      try {
        await res.body?.cancel();
      } catch {
        /* 断开失败不影响结论 */
      }
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        await settings.sleep(settings.retryDelayMs);
        continue;
      }
      return { status: res.status, ok: false, text: '', headers: res.headers };
    } catch (e) {
      if (attempt === 0) {
        await settings.sleep(settings.retryDelayMs);
        continue;
      }
      return { status: e instanceof Error ? e.message.slice(0, 80) : 'error', ok: false, text: '', headers: null };
    }
  }
  return { status: 'error', ok: false, text: '', headers: null };
}

export interface LoadOptions {
  /** 最多读几份文档（入口 + 子图），默认 50。 */
  maxDocuments?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
  timeoutMs?: number;
}

/**
 * 找到这个站的站点地图，把里面所有页面地址取出来。
 *
 * 顺序：robots.txt 声明的 → 常见地址。找到就停，不合并多套——同一个站两套地图并存时，
 * 合并会把已经废弃的那套里的旧地址也带进来，对账时反而变成假问题。
 */
export async function loadSitemap(siteUrl: string, options: LoadOptions = {}): Promise<SitemapLoad> {
  const settings = settingsOf(options);
  const maxDocuments = Math.max(1, options.maxDocuments ?? 50);
  const tried: SitemapDocument[] = [];
  const warnings: string[] = [];

  const robotsUrl = absolute('/robots.txt', siteUrl);
  const robots = await get(robotsUrl, settings, 'text/plain,*/*');
  const declared = robots.ok ? sitemapsFromRobots(robots.text) : [];
  if (!robots.ok) warnings.push(`读不到 robots.txt（${robots.status}），只用常见地址试。`);
  else if (!declared.length) warnings.push('robots.txt 里没有声明站点地图，按常见地址试。');

  const candidates = [...declared, ...CANDIDATE_ENTRIES.map(p => absolute(p, siteUrl))];

  let entry: string | undefined;
  let first: ReturnType<typeof parseSitemap> | undefined;

  for (const candidate of candidates) {
    const url = absolute(candidate, siteUrl);
    if (tried.some(t => t.url === url)) continue;
    const res = await get(url, settings, 'application/xml,text/xml,*/*');
    tried.push({ url, status: res.status });
    if (!res.ok) continue;
    const parsed = parseSitemap(res.text);
    if (parsed.kind === 'unknown') {
      warnings.push(`${url} 返回的不是站点地图（像首页或错误页），跳过。`);
      continue;
    }
    entry = url;
    first = parsed;
    break;
  }

  if (!entry || !first || first.kind === 'unknown') {
    return {
      urls: [],
      documents: 0,
      tried,
      truncated: false,
      warnings: [...warnings, '这个站没有可读的站点地图：搜索引擎只能靠爬链接发现页面，新页可能很久不进索引。'],
    };
  }

  const urls = new Set<string>(first.urls.map(u => absolute(u, siteUrl)));
  let documents = 1;
  let truncated = false;
  const seen = new Set<string>([entry]);
  const queue = first.kind === 'index' ? [...first.children] : [];

  for (let i = 0; i < queue.length; i++) {
    if (documents >= maxDocuments) {
      truncated = true;
      break;
    }
    const url = absolute(queue[i], siteUrl);
    if (seen.has(url)) continue;
    seen.add(url);
    const res = await get(url, settings, 'application/xml,text/xml,*/*');
    documents += 1;
    if (!res.ok) {
      warnings.push(`子图读不到：${url}（${res.status}）。`);
      continue;
    }
    const parsed = parseSitemap(res.text);
    if (parsed.kind === 'unknown') {
      warnings.push(`子图返回的不是站点地图：${url}。`);
      continue;
    }
    // 索引套索引也跟：数量由上限定住，seen 防自引用。
    if (parsed.kind === 'index') queue.push(...parsed.children);
    for (const u of parsed.urls) urls.add(absolute(u, siteUrl));
  }

  if (truncated) warnings.push(`子图超过 ${maxDocuments} 份，只读了前面的：后面的地址没算进来，漏页可能是误报。`);

  return { entry, urls: [...urls], documents, tried, truncated, warnings };
}

/** 取一个页面：状态码 + 它自己有没有声明 noindex。 */
export async function probePage(url: string, options: LoadOptions = {}): Promise<Probe> {
  const settings = settingsOf(options);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await settings.fetchImpl(url, {
        redirect: 'follow',
        headers: { 'user-agent': settings.userAgent, accept: 'text/html,*/*' },
        signal: AbortSignal.timeout(settings.timeoutMs),
      });
      if (res.status === 200) {
        const html = await res.text();
        return { kind: 'ok', status: 200, noindex: isNoindex(res.headers, html) };
      }
      try {
        await res.body?.cancel();
      } catch {
        /* 断开失败不影响结论 */
      }
      if ((res.status === 429 || res.status === 503) && attempt === 0) {
        await settings.sleep(settings.retryDelayMs);
        continue;
      }
      if (res.status === 429 || res.status === 503) return { kind: 'throttled', status: res.status, noindex: false };
      if (res.status === 404 || res.status === 410) return { kind: 'dead', status: res.status, noindex: false };
      return { kind: 'error', status: res.status, noindex: false };
    } catch (e) {
      if (attempt === 0) {
        await settings.sleep(settings.retryDelayMs);
        continue;
      }
      return { kind: 'error', status: e instanceof Error ? e.message.slice(0, 80) : 'error', noindex: false };
    }
  }
  return { kind: 'error', status: 'error', noindex: false };
}

/** 页面是否声明 noindex：看 meta robots（含 googlebot）和 X-Robots-Tag 头。 */
export function isNoindex(headers: Headers | null, html: string): boolean {
  const header = headers?.get('x-robots-tag') ?? '';
  if (/noindex/i.test(header)) return true;
  for (const tag of (html ?? '').match(/<meta\b[^>]*>/gi) ?? []) {
    if (!/name\s*=\s*["']?(robots|googlebot)["']?/i.test(tag)) continue;
    const content =
      tag.match(/content\s*=\s*(["'])([\s\S]*?)\1/i)?.[2] ?? tag.match(/content\s*=\s*([^\s>]+)/i)?.[1] ?? '';
    if (/noindex/i.test(content)) return true;
  }
  return false;
}

export interface ReportOptions {
  siteUrl: string;
  inventory: IndexItem[];
  sitemap: SitemapLoad;
  /** 按 normalizeUrl 归键的探测结果。 */
  probes: Map<string, Probe>;
  /** 不在站上内容里的地图地址，最多列几条样例。 */
  sampleSize?: number;
}

/**
 * 两份清单对账。
 *
 * 一个页面不在地图里有两种可能，必须分开：noindex 的（感谢页、内部页）本来就不该在地图里，
 * 报出来就是误报；没声明 noindex 却不在，才是「该进没进」。
 */
export function buildIndexReport(options: ReportOptions): IndexReport {
  const sampleSize = options.sampleSize ?? 5;
  const probeOf = (url: string): Probe | undefined => options.probes.get(normalizeUrl(url));

  const byType: Record<string, number> = {};
  for (const item of options.inventory) byType[item.type] = (byType[item.type] ?? 0) + 1;

  const sitemapSet = new Set(options.sitemap.urls.map(normalizeUrl));
  const inventorySet = new Set(options.inventory.map(item => normalizeUrl(item.url)));

  const missing: IndexProblem[] = [];
  const pageUnreachable: IndexProblem[] = [];
  const dead: IndexProblem[] = [];
  const unreachable: IndexProblem[] = [];
  const noindexInSitemap: IndexProblem[] = [];
  const foreignHost: IndexProblem[] = [];
  let matched = 0;

  for (const item of options.inventory) {
    const key = normalizeUrl(item.url);
    const probe = probeOf(item.url);
    if (probe && probe.kind !== 'ok') {
      pageUnreachable.push({
        kind: 'unreachable',
        url: item.url,
        type: item.type,
        title: item.title,
        status: probe.status,
      });
      continue;
    }
    if (sitemapSet.has(key)) {
      matched += 1;
      // 在地图里、页面自己又是 noindex：递上去也会被搜索引擎排除。
      if (probe?.noindex) {
        noindexInSitemap.push({ kind: 'noindex_in_sitemap', url: item.url, type: item.type, title: item.title });
      }
      continue;
    }
    // 自己声明 noindex 的页面不在地图里是对的，不算问题。
    if (probe?.noindex) continue;
    missing.push({ kind: 'missing', url: item.url, type: item.type, title: item.title });
  }
  const extras: string[] = [];
  const siteHost = normalizeUrl(options.siteUrl).split('/')[0];

  for (const url of options.sitemap.urls) {
    const key = normalizeUrl(url);
    if (key.split('/')[0] !== siteHost) {
      foreignHost.push({ kind: 'foreign_host', url });
      continue;
    }
    if (inventorySet.has(key)) continue; // 站上内容已经在上面对过账、也探过了
    const probe = probeOf(url);
    if (!probe) {
      extras.push(url);
      continue;
    }
    if (probe.kind === 'dead') dead.push({ kind: 'dead', url, status: probe.status });
    else if (probe.kind === 'throttled' || probe.kind === 'error')
      unreachable.push({ kind: 'unreachable', url, status: probe.status });
    else if (probe.noindex) noindexInSitemap.push({ kind: 'noindex_in_sitemap', url });
    else extras.push(url);
  }

  const warnings = [...options.sitemap.warnings];
  if (options.sitemap.truncated) {
    // 子图没读完时说清楚：下面的漏页清单可能不准。
    warnings.push('站点地图没读完，漏页清单只能当参考。');
  }
  if (foreignHost.length) {
    warnings.push(
      `地图里有 ${foreignHost.length} 个地址不在这个站上（${siteHost}），多半还指着源站：搜索引擎会去爬别人的站。`,
    );
  }
  if (missing.length) {
    warnings.push(
      `有 ${missing.length} 个已发布内容不在站点地图里，也没声明 noindex：这些页面做得再好也搜不到，除非别处有链接把爬虫带过去。`,
    );
  }
  if (dead.length) warnings.push(`地图里有 ${dead.length} 个地址打不开（404/410），等于给搜索引擎递了死链。`);
  if (noindexInSitemap.length) {
    warnings.push(
      `有 ${noindexInSitemap.length} 个地址在地图里、页面自己却是 noindex：搜索引擎会报「已提交但被排除」。`,
    );
  }
  if (unreachable.length) {
    warnings.push(`${unreachable.length} 个地址这次没取到（限流或网络），没有结论——过几分钟重跑一次。`);
  }

  return {
    inventory: { total: options.inventory.length, byType },
    sitemap: {
      entry: options.sitemap.entry,
      urls: options.sitemap.urls.length,
      documents: options.sitemap.documents,
      matched,
      extra: extras.length,
    },
    missing,
    dead,
    unreachable,
    noindexInSitemap,
    foreignHost,
    pageUnreachable,
    extraSamples: extras.slice(0, sampleSize),
    warnings,
  };
}

/** 报告里有没有必须处理的问题（限流/网络这种没结论的不算）。 */
export function hasIndexProblems(report: IndexReport): boolean {
  return (
    report.missing.length > 0 ||
    report.dead.length > 0 ||
    report.noindexInSitemap.length > 0 ||
    report.foreignHost.length > 0 ||
    report.pageUnreachable.length > 0 ||
    report.sitemap.urls === 0
  );
}
