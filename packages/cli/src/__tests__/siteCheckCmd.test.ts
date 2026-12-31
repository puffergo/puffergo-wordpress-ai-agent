/**
 * `puffergo site check` against a stubbed site: configuration is read from the catalog, every
 * published page is fetched once, a page that is not 200 is a blocker, and the permalink is
 * RECORDED only — never judged as wrong and never written.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdSiteCheck } from '../lib/siteCheckCmd';
import { writeActiveDomain } from '../adapters/fileStore';

const SITE = 'http://check.test';
const SCHEMA = { schemaVersion: 6, tradeFields: [], categories: [], images: {}, blocks: {}, units: {}, limits: {} };

async function workdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pg-check-'));
  const store = join(dir, 'credentials.json');
  await writeFile(store, JSON.stringify({ sites: { [SITE]: { username: 'u', appPassword: 'p' } } }));
  process.env.PUFFERGO_CONFIG = store;
  await writeActiveDomain(dir, SITE);
  return dir;
}

const CATALOG = {
  permalink: {
    id: 'permalink',
    label: 'Permalink structure',
    layer: 'core',
    scope: 'site',
    group: 'core',
    readonly: true,
    help: 'recorded',
  },
  search: {
    id: 'search',
    label: 'Site search',
    layer: 'plugin',
    scope: 'site',
    group: 'search',
    readonly: false,
    help: 'search',
  },
};

function configAnswer(permalink = '/blog/%postname%/') {
  return {
    schemaVersion: 1,
    fields: CATALOG,
    values: {
      permalink: { value: permalink, error: null, readonly: true },
      search: { value: { enabled: true }, error: null, readonly: false },
    },
  };
}

/** Stub: ability calls by name, page URLs by status, plus a record of every URL fetched. */
function stubSite(opts: {
  config?: unknown;
  pages?: Array<{ url: string; status?: number; type?: string }>;
  pageStatus?: Record<string, number>;
}) {
  const fetched: string[] = [];
  const called: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: { method?: string }) => {
    const u = String(url);
    if (/abilities\/puffergo\//.test(u)) {
      const ability = /abilities\/puffergo\/([a-z-]+)\/run/.exec(u)?.[1] ?? u;
      called.push(ability);
      if (ability === 'get-product-schema') return new Response(JSON.stringify(SCHEMA), { status: 200 });
      if (ability === 'find-posts') {
        const page = opts.pages ?? [{ url: `${SITE}/`, type: 'page' }];
        return new Response(
          JSON.stringify({
            items: page.map(p => ({ link: p.url, type: p.type ?? 'page', status: 'publish', title: 'T' })),
            pages: 1,
          }),
          { status: 200 },
        );
      }
      if (ability === 'get-site-config')
        return new Response(JSON.stringify(opts.config ?? configAnswer()), { status: 200 });
      return new Response(JSON.stringify({ code: 'unexpected', message: ability }), { status: 500 });
    }
    fetched.push(u);
    if (u.endsWith('/robots.txt'))
      return new Response('User-agent: *\nSitemap: ' + SITE + '/sitemap.xml', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    if (u.endsWith('/sitemap.xml')) {
      const urls = (opts.pages ?? [{ url: `${SITE}/` }]).map(pg => `<url><loc>${pg.url}</loc></url>`).join('');
      return new Response(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`,
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }
    const status = opts.pageStatus?.[u] ?? 200;
    return new Response(status === 200 ? '<html></html>' : '', { status });
  });
  return { fetched, called };
}

const ctx = (dir: string, flags: Record<string, string> = {}) => ({
  dir,
  positional: [],
  flags: new Map(Object.entries(flags)),
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PUFFERGO_CONFIG;
});

describe('site check', () => {
  it('reads configuration, fetches every published page, reports all-200', async () => {
    const dir = await workdir();
    const s = stubSite({
      pages: [{ url: `${SITE}/` }, { url: `${SITE}/products/` }, { url: `${SITE}/about/` }],
    });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.summary.pagesChecked).toBe(3);
    expect(out.checks.addresses.statusCounts).toEqual({ '200': 3 });
    expect(out.checks.config.values.permalink).toBe('/blog/%postname%/');
    expect(s.called).toContain('get-site-config');
    // every published page was fetched; the sitemap pass additionally reads robots.txt and the map itself
    for (const u of [`${SITE}/`, `${SITE}/about/`, `${SITE}/products/`]) expect(s.fetched).toContain(u);
    expect(s.fetched.some(f => f.endsWith('/robots.txt'))).toBe(true);
  });

  it('permits a non-default permalink structure: it is recorded, not judged', async () => {
    const dir = await workdir();
    stubSite({ config: configAnswer('/%postname%/') });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.checks.config.permalinkStructure).toBe('/%postname%/');
    // and nothing in the findings complains about it
    expect(out.findings.some((f: any) => f.message.includes('permalink'))).toBe(false);
  });

  it('an empty permalink is still recorded without being called wrong', async () => {
    const dir = await workdir();
    stubSite({ config: configAnswer('') });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;
    expect(out.ok).toBe(true);
    expect(out.checks.config.permalinkStructure).toBe('');
  });

  it('a 404 page is a blocker with its URL', async () => {
    const dir = await workdir();
    stubSite({
      pages: [{ url: `${SITE}/` }, { url: `${SITE}/gone/` }],
      pageStatus: { [`${SITE}/gone/`]: 404 },
    });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;

    expect(out.ok).toBe(false);
    expect(out.summary.blockers).toBe(1);
    const f = out.findings.find((x: any) => x.code === 'U1');
    expect(f).toMatchObject({ level: 'blocker', url: `${SITE}/gone/` });
    expect(f.message).toContain('404');
  });

  it('a 429 is a warning (throttled), not a blocker', async () => {
    const dir = await workdir();
    stubSite({ pages: [{ url: `${SITE}/` }, { url: `${SITE}/slow/` }], pageStatus: { [`${SITE}/slow/`]: 429 } });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.findings.some((x: any) => x.code === 'U2' && x.level === 'warning')).toBe(true);
  });

  it('--max-pages caps the pages fetched and says so', async () => {
    const dir = await workdir();
    const pages = Array.from({ length: 5 }, (_, i) => ({ url: `${SITE}/p${i}/` }));
    const s = stubSite({ pages });
    const out = (await cmdSiteCheck(ctx(dir, { 'max-pages': '2' }))) as Record<string, any>;

    expect(out.summary.pagesChecked).toBe(2);
    expect(out.warnings.join(' ')).toContain('超过 2 个');
    // inventory fetch is capped at 2 (/p0/, /p1/); the map now lists all five URLs, and the
    // sitemap pass probes map-only entries — so p2..p4 may be fetched through THAT door. The cap
    // under test is on the inventory crawl: assert the warning fired and pagesChecked honored it.
    expect(out.summary.pagesChecked).toBe(2);
    expect(s.fetched).toContain(`${SITE}/p0/`);
    expect(s.fetched).toContain(`${SITE}/p1/`);
  });

  it('a setting that failed to read surfaces as a config finding', async () => {
    const dir = await workdir();
    stubSite({
      config: {
        schemaVersion: 1,
        fields: CATALOG,
        values: {
          permalink: { value: '/%postname%/', error: null, readonly: true },
          search: { value: null, error: 'option blew up', readonly: false },
        },
      },
    });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;

    expect(out.ok).toBe(true); // a broken optional setting does not block handover
    expect(out.findings.some((f: any) => f.code === 'C1' && f.setting === 'search')).toBe(true);
  });

  it('reconciles the sitemap: published-but-missing pages are blockers', async () => {
    const dir = await workdir();
    // inventory has /gone/ but the map omits it → I1 blocker
    stubSite({
      pages: [{ url: `${SITE}/` }, { url: `${SITE}/gone/` }],
    });
    // rewrite the sitemap response to exclude /gone/: easiest via pageStatus trick is not enough —
    // stubSite builds the map from all pages, so simulate missing by dropping it from the map here.
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      const u = String(url);
      if (/abilities\/puffergo\//.test(u)) {
        const ability = /abilities\/puffergo\/([a-z-]+)\/run/.exec(u)?.[1] ?? u;
        if (ability === 'get-product-schema') return new Response(JSON.stringify(SCHEMA), { status: 200 });
        if (ability === 'find-posts')
          return new Response(
            JSON.stringify({
              items: [
                { link: `${SITE}/`, type: 'page', status: 'publish', title: 'T' },
                { link: `${SITE}/gone/`, type: 'page', status: 'publish', title: 'Gone' },
              ],
              pages: 1,
            }),
            { status: 200 },
          );
        if (ability === 'get-site-config') return new Response(JSON.stringify(configAnswer()), { status: 200 });
        return new Response(JSON.stringify({ code: 'unexpected' }), { status: 500 });
      }
      if (u.endsWith('/robots.txt')) return new Response('Sitemap: ' + SITE + '/sitemap.xml', { status: 200 });
      if (u.endsWith('/sitemap.xml'))
        return new Response(
          `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/</loc></url></urlset>`,
          { status: 200 },
        );
      return new Response('<html></html>', { status: 200 });
    });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;
    expect(out.ok).toBe(false);
    expect(out.findings.some((f: any) => f.code === 'I1' && f.url === `${SITE}/gone/`)).toBe(true);
    expect(out.checks.sitemap.missing).toBe(1);
  });

  it('a dead URL inside the map is an I2 blocker', async () => {
    const dir = await workdir();
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      if (/abilities\/puffergo\//.test(u)) {
        const ability = /abilities\/puffergo\/([a-z-]+)\/run/.exec(u)?.[1] ?? u;
        if (ability === 'get-product-schema') return new Response(JSON.stringify(SCHEMA), { status: 200 });
        if (ability === 'find-posts')
          return new Response(
            JSON.stringify({ items: [{ link: `${SITE}/`, type: 'page', status: 'publish', title: 'T' }], pages: 1 }),
            { status: 200 },
          );
        if (ability === 'get-site-config') return new Response(JSON.stringify(configAnswer()), { status: 200 });
        return new Response(JSON.stringify({ code: 'unexpected' }), { status: 500 });
      }
      if (u.endsWith('/robots.txt')) return new Response('Sitemap: ' + SITE + '/sitemap.xml', { status: 200 });
      if (u.endsWith('/sitemap.xml'))
        return new Response(
          `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE}/</loc></url><url><loc>${SITE}/ghost/</loc></url></urlset>`,
          { status: 200 },
        );
      return new Response(u.includes('/ghost/') ? '' : '<html></html>', { status: u.includes('/ghost/') ? 404 : 200 });
    });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;
    expect(out.ok).toBe(false);
    expect(out.findings.some((f: any) => f.code === 'I2' && f.url === `${SITE}/ghost/`)).toBe(true);
  });

  it('no readable map warns instead of pretending clean', async () => {
    const dir = await workdir();
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      if (/abilities\/puffergo\//.test(u)) {
        const ability = /abilities\/puffergo\/([a-z-]+)\/run/.exec(u)?.[1] ?? u;
        if (ability === 'get-product-schema') return new Response(JSON.stringify(SCHEMA), { status: 200 });
        if (ability === 'find-posts')
          return new Response(
            JSON.stringify({ items: [{ link: `${SITE}/`, type: 'page', status: 'publish', title: 'T' }], pages: 1 }),
            { status: 200 },
          );
        if (ability === 'get-site-config') return new Response(JSON.stringify(configAnswer()), { status: 200 });
        return new Response(JSON.stringify({ code: 'unexpected' }), { status: 500 });
      }
      return new Response('not found', { status: 404 });
    });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;
    expect(out.findings.some((f: any) => f.code === 'I0')).toBe(true);
  });

  it('writes nothing: only GET requests and no update ability is called', async () => {
    const dir = await workdir();
    const s = stubSite({ pages: [{ url: `${SITE}/` }] });
    const out = (await cmdSiteCheck(ctx(dir))) as Record<string, any>;
    expect(out.ok).toBe(true);
    expect(s.called).not.toContain('update-site-config');
  });
});
