/**
 * 收录自检的对账规则。
 *
 * 这里锁的是「同一份地图，结论必须一样」的那几条判断：
 *   1. 已发布、没声明 noindex、却不在地图里 → 才算「该进没进」；
 *   2. 自己声明 noindex 的页面缺席是对的，报出来就是误报；
 *   3. 地图里的地址 404 是死链，429 只是限流，两者不能混；
 *   4. 地图里指向别的域名，说明搬站还指着源站。
 * 这几条错了，客户看到的报告就不可信，所以每条都单独钉死。
 */
import { describe, expect, it } from 'vitest';
import {
  buildIndexReport,
  isNoindex,
  loadSitemap,
  normalizeUrl,
  parseSitemap,
  sitemapsFromRobots,
  type IndexItem,
  type Probe,
  type SitemapLoad,
} from '../lib/siteSitemap';

const SITE = 'https://shop.example.com';

function page(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

function fakeFetch(routes: Record<string, () => Response>): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    const hit = routes[url];
    if (!hit) return page('not found', 404);
    return hit();
  }) as typeof fetch;
}

const instant = { sleep: async () => {}, retryDelayMs: 0 };

describe('normalizeUrl', () => {
  it('去 www、去尾斜杠，但保留查询串', () => {
    expect(normalizeUrl('https://www.Shop.example.com/about/')).toBe('shop.example.com/about');
    expect(normalizeUrl('https://shop.example.com/')).toBe('shop.example.com/');
    // 朴素固定链接的站：所有页地址都靠查询串区分，丢了就全变成同一个 /
    expect(normalizeUrl('https://shop.example.com/?page_id=12')).toBe('shop.example.com/?page_id=12');
  });
});

describe('sitemapsFromRobots', () => {
  it('只认 Sitemap 行，大小写不敏感', () => {
    const txt = 'User-agent: *\nDisallow: /wp-admin/\n\nsitemap: https://shop.example.com/wp-sitemap.xml\n';
    expect(sitemapsFromRobots(txt)).toEqual(['https://shop.example.com/wp-sitemap.xml']);
  });
});

describe('parseSitemap', () => {
  it('urlset 取地址，sitemapindex 取子图，HTML 页两个都不是', () => {
    const urlset = '<?xml version="1.0"?><urlset><url><loc>https://a.test/one/</loc></url></urlset>';
    expect(parseSitemap(urlset)).toMatchObject({ kind: 'urlset', urls: ['https://a.test/one/'] });

    const index = '<sitemapindex><sitemap><loc>https://a.test/s1.xml</loc></sitemap></sitemapindex>';
    expect(parseSitemap(index)).toMatchObject({ kind: 'index', children: ['https://a.test/s1.xml'] });

    expect(parseSitemap('<!DOCTYPE html><html><body>hi</body></html>').kind).toBe('unknown');
  });

  it('loc 里的 XML 实体还原（查询串带 & 很常见）', () => {
    const xml = '<urlset><url><loc>https://a.test/?a=1&amp;b=2</loc></url></urlset>';
    expect(parseSitemap(xml).urls).toEqual(['https://a.test/?a=1&b=2']);
  });
});

describe('loadSitemap', () => {
  it('robots 声明的索引优先，子图地址全部收进来', async () => {
    const fetchImpl = fakeFetch({
      'https://shop.example.com/robots.txt': () => page('Sitemap: https://shop.example.com/sitemap_index.xml'),
      'https://shop.example.com/sitemap_index.xml': () =>
        page('<sitemapindex><sitemap><loc>https://shop.example.com/s1.xml</loc></sitemap></sitemapindex>', 200, {
          'content-type': 'application/xml',
        }),
      'https://shop.example.com/s1.xml': () =>
        page('<urlset><url><loc>https://shop.example.com/about/</loc></url></urlset>'),
    });

    const load = await loadSitemap(SITE, { ...instant, fetchImpl });
    expect(load.entry).toBe('https://shop.example.com/sitemap_index.xml');
    expect(load.urls).toEqual(['https://shop.example.com/about/']);
    expect(load.documents).toBe(2);
  });

  it('robots 没声明时按常见地址试，最终用 WordPress 自带的', async () => {
    const fetchImpl = fakeFetch({
      'https://shop.example.com/robots.txt': () => page('User-agent: *\nAllow: /\n'),
      'https://shop.example.com/wp-sitemap.xml': () =>
        page('<sitemapindex><sitemap><loc>https://shop.example.com/sub.xml</loc></sitemap></sitemapindex>'),
      'https://shop.example.com/sub.xml': () =>
        page('<urlset><url><loc>https://shop.example.com/contact/</loc></url></urlset>'),
    });

    const load = await loadSitemap(SITE, { ...instant, fetchImpl });
    expect(load.entry).toBe('https://shop.example.com/wp-sitemap.xml');
    expect(load.urls).toEqual(['https://shop.example.com/contact/']);
  });

  it('一个都没有：报告里说清没有站点地图，不抛错', async () => {
    const load = await loadSitemap(SITE, { ...instant, fetchImpl: fakeFetch({}) });
    expect(load.urls).toEqual([]);
    expect(load.entry).toBeUndefined();
    expect(load.warnings.join()).toContain('没有可读的站点地图');
  });

  it('子图超过上限时标记 truncated，提醒漏页可能是误报', async () => {
    const children = [1, 2, 3].map(i => `<sitemap><loc>https://shop.example.com/s${i}.xml</loc></sitemap>`).join('');
    const routes: Record<string, () => Response> = {
      'https://shop.example.com/robots.txt': () => page('Sitemap: https://shop.example.com/sitemap_index.xml'),
      'https://shop.example.com/sitemap_index.xml': () => page(`<sitemapindex>${children}</sitemapindex>`),
    };
    for (const i of [1, 2, 3]) {
      routes[`https://shop.example.com/s${i}.xml`] = () =>
        page(`<urlset><url><loc>https://shop.example.com/p${i}/</loc></url></urlset>`);
    }

    const load = await loadSitemap(SITE, { ...instant, fetchImpl: fakeFetch(routes), maxDocuments: 2 });
    expect(load.truncated).toBe(true);
    expect(load.urls.length).toBe(1);
  });
});

describe('isNoindex', () => {
  it('meta robots 和 X-Robots-Tag 都算', () => {
    expect(isNoindex(null, '<meta name="robots" content="noindex, follow">')).toBe(true);
    expect(isNoindex(null, "<meta name='ROBOTS' content='noindex'>")).toBe(true);
    expect(isNoindex(new Headers({ 'x-robots-tag': 'noindex' }), '<html></html>')).toBe(true);
    expect(isNoindex(null, '<meta name="robots" content="max-image-preview:large">')).toBe(false);
  });
});

describe('buildIndexReport', () => {
  const inventory: IndexItem[] = [
    { type: 'page', url: 'https://shop.example.com/about/', title: 'About' },
    { type: 'page', url: 'https://shop.example.com/thank-you/', title: 'Thank you' },
    { type: 'post', url: 'https://shop.example.com/blog/a/', title: 'A' },
  ];

  function report(urls: string[], probes: Record<string, Probe>) {
    const sitemap: SitemapLoad = {
      entry: 'https://shop.example.com/sitemap_index.xml',
      urls,
      documents: 1,
      tried: [],
      truncated: false,
      warnings: [],
    };
    return buildIndexReport({
      siteUrl: SITE,
      inventory,
      sitemap,
      probes: new Map(Object.entries(probes).map(([k, v]) => [normalizeUrl(k), v])),
    });
  }

  const ok = (noindex = false): Probe => ({ kind: 'ok', status: 200, noindex });

  it('已发布、可收录、不在地图里 → 该进没进', () => {
    const r = report(['https://shop.example.com/blog/a/'], {
      'https://shop.example.com/about/': ok(),
      'https://shop.example.com/thank-you/': ok(),
      'https://shop.example.com/blog/a/': ok(),
    });
    expect(r.missing.map(p => p.url)).toEqual([
      'https://shop.example.com/about/',
      'https://shop.example.com/thank-you/',
    ]);
  });

  it('自己声明 noindex 的页面缺席，不算漏页（否则每次都是误报）', () => {
    const r = report(['https://shop.example.com/about/', 'https://shop.example.com/blog/a/'], {
      'https://shop.example.com/about/': ok(),
      'https://shop.example.com/thank-you/': ok(true),
      'https://shop.example.com/blog/a/': ok(),
    });
    expect(r.missing).toEqual([]);
    expect(r.sitemap.matched).toBe(2);
  });

  it('地图里的地址 404 是死链，429 只是限流', () => {
    const r = report(
      [
        'https://shop.example.com/about/',
        'https://shop.example.com/blog/a/',
        'https://shop.example.com/gone/',
        'https://shop.example.com/slow/',
      ],
      {
        'https://shop.example.com/about/': ok(),
        'https://shop.example.com/blog/a/': ok(),
        'https://shop.example.com/gone/': { kind: 'dead', status: 404, noindex: false },
        'https://shop.example.com/slow/': { kind: 'throttled', status: 429, noindex: false },
      },
    );
    expect(r.dead.map(p => p.url)).toEqual(['https://shop.example.com/gone/']);
    expect(r.unreachable.map(p => p.url)).toEqual(['https://shop.example.com/slow/']);
  });

  it('地图里的地址不在本站 → 还指着别的域名', () => {
    const r = report(['https://shop.example.com/about/', 'https://old.example.com/about/'], {
      'https://shop.example.com/about/': ok(),
    });
    expect(r.foreignHost.map(p => p.url)).toEqual(['https://old.example.com/about/']);
  });

  it('地址在地图里、页面自己 noindex → 递了会被排除', () => {
    const r = report(['https://shop.example.com/about/', 'https://shop.example.com/thank-you/'], {
      'https://shop.example.com/about/': ok(),
      'https://shop.example.com/thank-you/': ok(true),
    });
    expect(r.noindexInSitemap.map(p => p.url)).toEqual(['https://shop.example.com/thank-you/']);
  });

  it('分类/作者页在这些地址里不算问题，只报数', () => {
    const r = report(
      [
        'https://shop.example.com/about/',
        'https://shop.example.com/thank-you/',
        'https://shop.example.com/blog/a/',
        'https://shop.example.com/category/blog/',
      ],
      {
        'https://shop.example.com/about/': ok(),
        'https://shop.example.com/thank-you/': ok(),
        'https://shop.example.com/blog/a/': ok(),
        'https://shop.example.com/category/blog/': ok(),
      },
    );
    expect(r.missing).toEqual([]);
    expect(r.dead).toEqual([]);
    expect(r.sitemap.extra).toBe(1);
    expect(r.extraSamples).toEqual(['https://shop.example.com/category/blog/']);
  });

  it('页面本身打不开时先报页面，不重复报漏页', () => {
    const r = report([], {
      'https://shop.example.com/about/': { kind: 'dead', status: 404, noindex: false },
    });
    expect(r.pageUnreachable.map(p => p.url)).toEqual(['https://shop.example.com/about/']);
    expect(r.missing.map(p => p.url)).not.toContain('https://shop.example.com/about/');
  });
});
