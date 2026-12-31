/**
 * 搬完站的图检：页面里的每一张图，在目标站上到底能不能打开。
 *
 * 为什么要有它：搬站成不成功，客户第一眼看的就是图。图片没显示有三种完全不同的原因——
 * 文件没传上去（404）、目标站主机限流（429）、或者地址还在指源站（跨域/被拦）——处理方式完全相反，
 * 而肉眼看页面只能看到「空白」，分不出来。这里把每张图实际请求一遍，按状态码归类，给出可执行的清单。
 *
 * 两条事实决定了实现方式：
 *   - 页面 HTML 里的图不只是 <img src>：还有 srcset 的每个候选、<source>、行内 style 和 <style> 里的 url()。
 *   - 429 不一定是丢图：共享主机（Hostinger/LiteSpeed）会按 IP 限流，隔一会儿就好。所以先重试一次，
 *     仍 429 就报「被限流」而不是「缺失」——否则每次搬站都会吓客户一跳。
 *
 * 只读：只发 GET，拿到响应头就断开，不下载整张图。
 */

export type ImageProblemReason = 'missing' | 'throttled' | 'not_image' | 'error' | 'source_leftover';

/**
 * An `<img src>` that is not an address but a field name (`image`, `it.image`, `contact.wechat.qr_url`).
 *
 * That is a template whose data never arrived: the browser resolves it against the page and requests
 * `/image`, which 404s. Checking it as a URL would report "missing image" — true of the URL, useless about
 * the cause; the cause is the block, and every page using that component is affected the same way.
 */
const UNBOUND_SRC = /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/;

function looksUnbound(raw: string): boolean {
  const value = raw.trim();
  // Real addresses carry a path separator, a protocol, a query or an image extension; field names never do.
  if (!value || /[/:@?#\s]/.test(value)) return false;
  if (IMAGE_EXT.test(value)) return false;
  return UNBOUND_SRC.test(value);
}

export interface ImageProblem {
  /** 这张图是在哪个页面里发现的（第一个）。 */
  page: string;
  url: string;
  status: number | string;
  reason: ImageProblemReason;
}

export interface PageHtml {
  url: string;
  html: string;
}

export interface SiteVerifyReport {
  pages: number;
  images: {
    total: number;
    ok: number;
    missing: number;
    throttled: number;
    /** 还指着源站的图（原站活着时它们也是 200，所以要单独算）。 */
    sourceLeftover: number;
    other: number;
  };
  /** 每张图来自哪个主机——一眼看出图是不是都在目标站。 */
  hosts: Record<string, number>;
  problems: ImageProblem[];
  /**
   * Elements whose src is a field name, not an address (`<img src="image">`): the template is on the page but
   * its data never arrived. Kept apart from `images` because one cause fixes all of them at once.
   */
  unbound: Array<{ page: string; url: string }>;
  warnings: string[];
}

export interface VerifyOptions {
  /**
   * 源站地址。给了就把「还指着源站」的图单独挑出来：搬完站它们迟早会失效（原站关闭/被回收），
   * 但原站还活着的时候它们照样返回 200，只看状态码是发现不了的。
   */
  sourceOrigin?: string;
  /** 并发请求数，默认 6：够快，又不至于把共享主机打出限流。 */
  concurrency?: number;
  /** 429 之后等多久重试一次（毫秒）。 */
  retryDelayMs?: number;
  /** 测试用：替换 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试用：替换等待。 */
  sleep?: (ms: number) => Promise<void>;
}

const IMAGE_EXT = /\.(avif|webp|png|jpe?g|gif|svg|bmp|ico)(?:[?#]|$)/i;

/** 比较主机用：协议、端口、大小写都不该影响「是不是同一个站」的判断。 */
function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

/** data:/blob: 这类不是网络资源；空值、锚点也直接丢掉。 */
function absoluteUrl(raw: string, base: string): string | null {
  const value = raw.trim();
  if (!value || value.startsWith('#')) return null;
  if (/^(data|blob|javascript|mailto|tel):/i.test(value)) return null;
  try {
    const url = new URL(value, base);
    return /^https?:$/.test(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

function attr(tag: string, name: string): string {
  const re = new RegExp(`(?<![-\\w:])${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
  const hit = tag.match(re);
  return hit ? (hit[2] ?? hit[3] ?? '') : '';
}

/**
 * `x-bind:src="image"` — the server-rendered twin of an Alpine binding. The plugin emits it with the field
 * NAME as the value, for the browser to replace once Alpine boots. If the block carries no data, nothing
 * replaces it and the browser asks for `/image`. Only `x-bind:src` counts: `x-bind:alt` is text, not a fetch.
 */
function boundSrc(tag: string): string {
  const hit = tag.match(/(?<![-\w:])x-bind:src\s*=\s*("([^"]*)"|'([^']*)')/i);
  return hit ? (hit[2] ?? hit[3] ?? '') : '';
}

/** srcset: `a.webp 1x, b.webp 2x` —— 每个候选都会被浏览器下载，所以每个都要查。 */
function srcsetUrls(value: string): string[] {
  return value
    .split(',')
    .map(part => part.trim().split(/\s+/)[0])
    .filter(Boolean);
}

/**
 * 一页里所有会被浏览器下载的图片地址。
 * 不是所有 url() 都是图（还有字体），所以只收图片后缀或 uploads 目录下的。
 */
export function imageUrlsInHtml(html: string, pageUrl: string): string[] {
  return imageRefsInHtml(html, pageUrl).urls;
}

/** The same walk, also reporting `<img>` tags whose src is a field name rather than an address. */
export function imageRefsInHtml(
  html: string,
  pageUrl: string,
): { urls: string[]; unbound: Array<{ page: string; url: string }> } {
  const found = new Set<string>();
  const unbound: Array<{ page: string; url: string }> = [];

  for (const tag of html.match(/<(?:img|source)\b[^>]*>/gi) ?? []) {
    // `x-bind:src="it.image"` on its own is correct: Alpine fills it at runtime and the browser never
    // requests the field name. It only breaks when the element ALSO has a real `src` that is a field name —
    // that one is fetched before any script runs, which is exactly the "no data in the template" bug.
    const bound = boundSrc(tag);
    const realSrc = attr(tag, 'src');
    if (bound && looksUnbound(bound) && realSrc && looksUnbound(realSrc)) {
      unbound.push({ page: pageUrl, url: realSrc.trim() });
    }
    for (const name of ['src', 'data-src', 'data-lazy-src', 'data-original']) {
      const raw = attr(tag, name);
      if (raw && looksUnbound(raw)) {
        unbound.push({ page: pageUrl, url: raw.trim() });
        continue;
      }
      const url = absoluteUrl(raw, pageUrl);
      if (url) found.add(url);
    }
    for (const name of ['srcset', 'data-srcset']) {
      for (const candidate of srcsetUrls(attr(tag, name))) {
        const url = absoluteUrl(candidate, pageUrl);
        if (url) found.add(url);
      }
    }
  }

  for (const match of html.matchAll(/url\(\s*["']?([^"')]+?)["']?\s*\)/gi)) {
    const url = absoluteUrl(match[1], pageUrl);
    if (!url) continue;
    if (IMAGE_EXT.test(url) || url.includes('/wp-content/uploads/')) found.add(url);
  }

  return { urls: [...found], unbound };
}

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

/**
 * 单张图：只读响应头，不下正文。
 * 200 但不是 image/* 也算问题——共享主机把 404 渲染成 HTML 页面时就是这种形状。
 */
async function checkImage(
  url: string,
  opts: Required<Pick<VerifyOptions, 'retryDelayMs' | 'fetchImpl' | 'sleep'>>,
): Promise<{ ok: true } | { ok: false; status: number | string; reason: ImageProblemReason }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await opts.fetchImpl(url, {
        redirect: 'follow',
        headers: { accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
        signal: AbortSignal.timeout(20_000),
      });
      const status = res.status;
      const type = (res.headers.get('content-type') ?? '').toLowerCase();
      try {
        await res.body?.cancel();
      } catch {
        /* 断开失败不影响结论 */
      }

      if ((status === 429 || status === 503) && attempt === 0) {
        await opts.sleep(opts.retryDelayMs);
        continue;
      }
      if (status === 429 || status === 503) return { ok: false, status, reason: 'throttled' };
      if (status === 404 || status === 410) return { ok: false, status, reason: 'missing' };
      if (status < 200 || status >= 300) return { ok: false, status, reason: 'error' };
      if (type && !type.startsWith('image/')) return { ok: false, status, reason: 'not_image' };
      return { ok: true };
    } catch (e) {
      // 网络层失败（超时、DNS、被拦）重试一次再报，避免一次抖动就判死。
      if (attempt === 0) {
        await opts.sleep(opts.retryDelayMs);
        continue;
      }
      return { ok: false, status: e instanceof Error ? e.message.slice(0, 80) : 'error', reason: 'error' };
    }
  }
  return { ok: false, status: 'error', reason: 'error' };
}

function reasonText(reason: ImageProblemReason): string {
  switch (reason) {
    case 'missing':
      return '目标站上没有这张图（404）';
    case 'throttled':
      return '目标站主机限流（429），不是搬丢的';
    case 'source_leftover':
      return '还指着源站，原站关掉就会裂';
    case 'not_image':
      return '地址返回的不是图片（可能被 404 页面顶替）';
    default:
      return '取不到';
  }
}

/** 逐页收集、逐图请求，汇总成一份可执行报告。 */
export async function verifyPageImages(pages: PageHtml[], options: VerifyOptions = {}): Promise<SiteVerifyReport> {
  const concurrency = Math.max(1, options.concurrency ?? 6);
  const settings = {
    retryDelayMs: options.retryDelayMs ?? 1500,
    fetchImpl: options.fetchImpl ?? fetch,
    sleep: options.sleep ?? sleep,
  };

  // 同一张图可能出现在很多页；只查一次，记第一个发现它的页面。
  const pageOf = new Map<string, string>();
  const unbound: Array<{ page: string; url: string }> = [];
  for (const page of pages) {
    const refs = imageRefsInHtml(page.html, page.url);
    unbound.push(...refs.unbound);
    for (const url of refs.urls) {
      if (!pageOf.has(url)) pageOf.set(url, page.url);
    }
  }

  const all = [...pageOf.keys()];
  const sourceHost = options.sourceOrigin ? hostOf(options.sourceOrigin) : '';

  // 还指着源站的，不用请求也知道是错的：原站一关就全裂。先摘出来，剩下的才逐个验。
  const leftovers = sourceHost ? all.filter(url => hostOf(url) === sourceHost) : [];
  const leftoverSet = new Set(leftovers);
  const urls = all.filter(url => !leftoverSet.has(url));

  const hosts: Record<string, number> = {};
  for (const url of all) {
    const host = hostOf(url);
    if (host) hosts[host] = (hosts[host] ?? 0) + 1;
  }

  const problems: ImageProblem[] = leftovers.map(url => ({
    page: pageOf.get(url) ?? '',
    url,
    status: 'source',
    reason: 'source_leftover' as const,
  }));
  let ok = 0;

  for (let i = 0; i < urls.length; i += concurrency) {
    const batch = urls.slice(i, i + concurrency);
    const results = await Promise.all(batch.map(async url => ({ url, result: await checkImage(url, settings) })));
    for (const { url, result } of results) {
      if (result.ok) {
        ok += 1;
        continue;
      }
      problems.push({ page: pageOf.get(url) ?? '', url, status: result.status, reason: result.reason });
    }
  }

  const count = (reason: ImageProblemReason) => problems.filter(p => p.reason === reason).length;
  const report: SiteVerifyReport = {
    pages: pages.length,
    images: {
      total: all.length,
      ok,
      missing: count('missing'),
      throttled: count('throttled'),
      sourceLeftover: count('source_leftover'),
      other: count('not_image') + count('error'),
    },
    hosts,
    problems,
    unbound,
    warnings: [],
  };

  if (report.images.sourceLeftover) {
    report.warnings.push(
      `有 ${report.images.sourceLeftover} 张图还指着源站（${sourceHost}）。原站现在活着，所以它们照样打得开，但原站一关就全裂——这些要重新传到目标站自己的媒体库。`,
    );
  }
  if (report.images.missing) {
    report.warnings.push(
      `有 ${report.images.missing} 张图在目标站打不开（404）：${problems
        .filter(p => p.reason === 'missing')
        .slice(0, 5)
        .map(p => p.url)
        .join(
          '、',
        )}${report.images.missing > 5 ? '…' : ''}。这些是真丢了，重跑一次导入（图片会按 sha 复用，不会重复上传）；还缺就是内容包里原本没有。`,
    );
  }
  if (report.images.throttled) {
    report.warnings.push(
      `目标站主机在限流（429），${report.images.throttled} 张图这次没取到。这不是搬丢的——过几分钟重跑 puffergo site doctor 再看。`,
    );
  }
  if (report.images.other) {
    report.warnings.push(`有 ${report.images.other} 张图返回的不是图片或直接报错，按上面的清单逐个看地址。`);
  }
  if (unbound.length) {
    const names = [...new Set(unbound.map(u => u.url))].slice(0, 5);
    const pagesAffected = new Set(unbound.map(u => u.page));
    report.warnings.push(
      `有 ${unbound.length} 个图片位置写的是字段名而不是地址（${names.join('、')}），分布在 ${pagesAffected.size} 个页面。` +
        `这是区块只写进了模板骨架、没带数据：浏览器会把 src="image" 当成相对地址去请求 /image，所以整块图都裂——不是图没传上去，是这一块该按组件＋数据重新写。`,
    );
  }

  return report;
}

export { reasonText };
