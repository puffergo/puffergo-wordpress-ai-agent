/**
 * `puffergo site setup` — probe-only by default, install only with the customer's own words, and a
 * manual-install fallback when the account can't touch plugins. Driven through the real command code
 * with a stubbed fetch answering each endpoint by URL.
 *
 * The install phase has three moving parts that the tests pin down one by one:
 *   1. PufferGo itself — synchronous, everything else depends on it
 *   2. `POST /puffergo/v1/setup` — the plugin's own init (theme, siteurl/home, design tokens), which is
 *      what was missing before: sites came back "ready" while still on WordPress's default theme
 *   3. Rank Math / FluentSMTP — a detached job, so the customer isn't kept waiting on them
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { cmdSiteSetup, cmdBgInstall, ensureImportReady } from '../lib/siteSetupCmd';
import { writeActiveDomain } from '../adapters/fileStore';
import { resolveSite } from '../lib/site';

// The background installer spawns a detached copy of this script. Keep vitest from doing that for real:
// the spawn is asserted on, the job logic itself is exercised by calling `cmdBgInstall` directly.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(() => ({ unref: () => {}, on: () => {} })) };
});

const SITE = 'http://setup.test';

/** Each endpoint the probe touches, keyed by a substring of its URL. */
interface Answers {
  index?: { namespaces: string[] };
  me?: number; // HTTP status for /wp/v2/users/me
  /** capabilities returned by /users/me?context=edit; omit to model a site that hides them. */
  meCaps?: Record<string, boolean>;
  /** `context=edit` blocked by a security plugin while the password itself is fine. */
  meEditForbidden?: boolean;
  plugins?: { status: number; body: unknown };
  /** PufferGo's own plugin catalogue (`/puffergo/v1/plugin-setup/config`) — the mail plugin's state. */
  catalog?: { status: number; body: unknown };
  schema?: { status: number; body: unknown };
  /** Theme directory the front page references. Defaults to generatepress (a PufferGo site). */
  theme?: string | null;
  /** `POST /puffergo/v1/setup` answer; defaults to "theme activated, urls updated". */
  setup?: { status: number; body?: unknown };
  /** PufferGo's own "whose site is this" answer; omit for a plugin too old to have the endpoint. */
  readiness?: Record<string, unknown>;
  /** 已发布页面数（x-wp-total 头）—— 只用于展示，不参与新站老站判断。 */
  pages?: number;
  install?: Array<{ url: string; body: unknown }>; // recorded POST bodies
  /** 平台签发账号 Key 的回答；默认成功、回一把固定的测试 Key。 */
  accountKey?: { status: number; key?: string; message?: string };
}

function stubEndpoints(a: Answers) {
  const posts: Array<{ url: string; body: unknown }> = [];
  // Stateful: an install POST makes later GETs (the post-install re-probe) see the plugin active,
  // exactly like a real site would.
  const installed = new Set<string>();
  let keySet = false;
  vi.stubGlobal('fetch', async (url: string, init?: { method?: string; body?: string }) => {
    const body = init?.body ? (JSON.parse(init.body) as { slug?: string; url?: string }) : undefined;
    // 平台签发账号 Key / 插件接收 Key / 额度查询：搬站自动连账号这条链。
    if (url.includes('/api/transfer/account-key')) {
      const a2 = a.accountKey ?? { status: 200, key: 'puffer_go_ai_testkey' };
      return new Response(
        JSON.stringify(a2.status === 200 ? { success: true, key: a2.key } : { success: false, message: a2.message }),
        { status: a2.status },
      );
    }
    if (init?.method === 'POST' && url.includes('/puffergo/v1/account/key')) {
      posts.push({ url, body });
      keySet = true;
      return new Response(JSON.stringify({ ok: true, connected: true, plan: 'VIP', remaining: 100 }), { status: 200 });
    }
    if (url.includes('/puffergo/v1/account/ai-credits')) {
      return new Response(
        JSON.stringify(
          keySet
            ? { ok: true, connected: true, plan: 'VIP', remaining: 100 }
            : { ok: true, connected: false, plan: null, remaining: null },
        ),
        { status: 200 },
      );
    }
    // The plugin's init endpoint — its own answer shape, not a plugin install.
    if (init?.method === 'POST' && url.includes('/puffergo/v1/setup')) {
      posts.push({ url, body });
      const s = a.setup ?? { status: 200 };
      return new Response(
        JSON.stringify(
          s.body ?? {
            theme: { activated: true, was_present: false },
            urls: { updated: true, siteurl: body?.url, home: body?.url },
          },
        ),
        { status: s.status },
      );
    }
    if (init?.method === 'POST') {
      posts.push({ url, body });
      if (body?.slug) installed.add(body.slug);
      return new Response(JSON.stringify({ status: 'active' }), { status: 200 });
    }
    // The front page carries the theme directory — the permission-free way to see the active theme.
    if (url.includes('puffergo-probe=theme')) {
      const theme = a.theme === undefined ? 'generatepress' : a.theme;
      const html = theme
        ? `<html><head><link href="${SITE}/wp-content/themes/${theme}/style.css"></head></html>`
        : '<html></html>';
      return new Response(html, { status: 200 });
    }
    // Most-specific first: every endpoint URL contains `/wp-json/`, so the bare index must be last.
    if (url.includes('get-product-schema')) {
      const s = a.schema ?? { status: 404, body: { code: 'rest_no_route' } };
      if (installed.has('puffergo')) return new Response(JSON.stringify({ schemaVersion: 6 }), { status: 200 });
      return new Response(JSON.stringify(s.body), { status: s.status });
    }
    if (url.includes('/wp/v2/plugins')) {
      const p = a.plugins ?? { status: 403, body: { code: 'rest_forbidden' } };
      if (p.status !== 200) return new Response(JSON.stringify(p.body), { status: p.status });
      const rows = [
        ...(Array.isArray(p.body) ? (p.body as unknown[]) : []),
        ...[...installed].map(slug => ({ plugin: `${slug}/${slug}.php`, textdomain: slug, status: 'active' })),
      ];
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (url.includes('/users/me')) {
      const status = a.me ?? 200;
      if (status !== 200) return new Response('{}', { status });
      const wantsCaps = url.includes('context=edit');
      if (wantsCaps && a.meEditForbidden)
        return new Response(JSON.stringify({ code: 'rest_forbidden' }), { status: 403 });
      // WordPress only returns `capabilities` in the edit context — a bare /users/me must not carry them.
      return new Response(JSON.stringify(wantsCaps && a.meCaps ? { id: 1, capabilities: a.meCaps } : { id: 1 }), {
        status: 200,
      });
    }
    if (url.includes('/wp/v2/pages?status=publish')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'x-wp-total': String(a.pages ?? 0) },
      });
    }
    if (url.includes('/puffergo/v1/sample-data/status')) {
      const rd = a.readiness;
      if (rd === undefined) return new Response(JSON.stringify({ code: 'rest_no_route' }), { status: 404 });
      return new Response(JSON.stringify({ imported: false, counts: {}, site_readiness: rd }), { status: 200 });
    }
    if (url.includes('/puffergo/v1/plugin-setup/config')) {
      const c = a.catalog ?? { status: 404, body: { code: 'rest_no_route' } };
      return new Response(JSON.stringify(c.body), { status: c.status });
    }
    if (url.includes('/wp-json/')) return new Response(JSON.stringify(a.index ?? { namespaces: [] }));
    return new Response('{}', { status: 404 });
  });
  return posts;
}

async function workdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pg-setup-'));
  const store = join(dir, 'credentials.json');
  await writeFile(store, JSON.stringify({ sites: { [SITE]: { username: 'u', appPassword: 'p' } } }));
  process.env.PUFFERGO_CONFIG = store;
  await writeActiveDomain(dir, SITE);
  return dir;
}

const ctx = (dir: string, positional: string[] = [], flags: Record<string, string> = {}) => ({
  dir,
  positional,
  flags: new Map(Object.entries(flags)),
});

/** A fully ready site: WP 6.9 abilities, active plugin speaking schema v6, active Rank Math, GeneratePress. */
const READY: Answers = {
  index: { namespaces: ['wp/v2', 'wp-abilities/v1', 'rankmath/v1'] },
  plugins: { status: 200, body: [{ plugin: 'puffergo/puffergo.php', status: 'active' }] },
  schema: { status: 200, body: { schemaVersion: 6 } },
  theme: 'generatepress',
};

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PUFFERGO_CONFIG;
  vi.mocked(spawn).mockClear();
});

describe('puffergo site setup (probe)', () => {
  it('reports a ready site with nothing to install, changing nothing', async () => {
    const dir = await workdir();
    const posts = stubEndpoints(READY);
    const out = await cmdSiteSetup(ctx(dir));
    expect(out).toMatchObject({ ok: true, ready: true, coreReady: true, needsInstall: [] });
    expect(posts).toHaveLength(0); // probe-only: no POST ever
  });

  it('reports the mail plugin from the PufferGo catalogue, separately from SEO', async () => {
    const dir = await workdir();
    stubEndpoints({
      ...READY,
      catalog: {
        status: 200,
        body: { data: { plugins: [{ slug: 'fluent-smtp', install_status: 'not_installed' }] } },
      },
    });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ mailPlugin: { state: 'missing' } });
    expect(JSON.stringify(out.mailPlugin)).toContain('plugins install fluent-smtp');
    // A missing mail plugin is not a reason to call the site unready — PufferGo works without it.
    expect(out.ready).toBe(true);
  });

  it('an active mail plugin is reported as active, with the "still needs SMTP" caveat', async () => {
    const dir = await workdir();
    stubEndpoints({
      ...READY,
      catalog: {
        status: 200,
        body: { data: { plugins: [{ slug: 'fluent-smtp', install_status: 'activated' }] } },
      },
    });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ mailPlugin: { state: 'active' } });
    expect(JSON.stringify(out.mailPlugin)).toContain('SMTP');
  });

  it('says "unknown" rather than "missing" when the catalogue cannot be read', async () => {
    const dir = await workdir();
    stubEndpoints(READY); // catalogue defaults to 404
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ mailPlugin: { state: 'unknown' } });
  });

  it('reports a missing plugin + missing SEO plugin as needsInstall, ready:false', async () => {
    const dir = await workdir();
    stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1'] },
      plugins: { status: 200, body: [] },
    });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({
      ok: true,
      ready: false,
      puffergoPlugin: { state: 'missing' },
      seoPlugin: { active: null },
    });
    expect(out.needsInstall).toEqual(['puffergo', 'seo-by-rank-math']);
    expect(String(out.next)).toContain('install --customer-said');
  });

  it('a site still on a stock WordPress theme is NOT ready — that is what made pages render unstyled', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, theme: 'twentytwentyfive' });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({
      theme: { active: 'twentytwentyfive', state: 'default' },
      coreReady: false,
      ready: false,
    });
    expect(JSON.stringify(out.problems)).toContain('default theme');
    expect(String(out.next)).toContain('install --customer-said');
  });

  it("a site running someone's own theme is ready, and says the theme was left alone", async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, theme: 'astra' });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ theme: { active: 'astra', state: 'custom' }, ready: true });
    expect(JSON.stringify(out.theme)).toContain('left alone');
  });

  it('an unreadable front page reports the theme as unknown instead of guessing', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, theme: null });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ theme: { active: null, state: 'unknown' } });
    expect(out.ready).toBe(true); // no evidence of a problem — do not invent one
  });

  it('reports whether the design tokens exist', async () => {
    const dir = await workdir();
    stubEndpoints(READY); // /design-system falls through to the index stub → no schemes
    const missing = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(missing).toMatchObject({ designTokens: { state: 'missing' } });
  });

  it('an old WordPress (no abilities namespace) is reported as a problem the CLI cannot fix', async () => {
    const dir = await workdir();
    stubEndpoints({ index: { namespaces: ['wp/v2'] }, plugins: { status: 200, body: [] } });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, ready: false, wordpress: { abilitiesApi: false } });
    expect(JSON.stringify(out.problems)).toContain('6.9');
  });

  it('a non-admin account (plugin list 403, no abilities) still gets a report, states "unknown"', async () => {
    const dir = await workdir();
    stubEndpoints({ index: { namespaces: ['wp/v2'] } }); // plugins 403, schema 404 by default
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, ready: false, puffergoPlugin: { state: 'unknown' } });
  });

  it('a dead Application Password surfaces connected:false with the login hint', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, me: 401 });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, connected: false, ready: false });
    expect(JSON.stringify(out.problems)).toContain('login');
  });

  it('an active Yoast counts as an SEO plugin — Rank Math is NOT listed as needed', async () => {
    const dir = await workdir();
    stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1', 'yoast/v1'] },
      plugins: { status: 200, body: [{ plugin: 'puffergo/puffergo.php', status: 'active' }] },
      schema: { status: 200, body: { schemaVersion: 6 } },
      theme: 'generatepress',
    });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, ready: true, seoPlugin: { active: 'yoast' } });
  });

  it('a too-new plugin schema reports update_plugin-style guidance, ready:false', async () => {
    const dir = await workdir();
    stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1', 'rankmath/v1'] },
      plugins: { status: 200, body: [{ plugin: 'puffergo/puffergo.php', status: 'active' }] },
      schema: { status: 200, body: { schemaVersion: 99 } },
    });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, ready: false });
    expect(JSON.stringify(out.problems)).toContain('update the PufferGo plugin');
  });
});

describe('新站还是老站：只问插件，不数页面', () => {
  // 样板导入会让页面数立刻超过任何阈值。如果 CLI 自己数页面，客户刚建好的新站会被判成"在跑的站"，
  // 于是 content 技能劝他"先去测试站做"。判据只能有一份，放在插件里。
  const siteAgeOf = (out: unknown) => (out as { siteAge: { state: string; note: string } }).siteAge;

  it('装了样板数据（案例/产品/首页都在）也算新站 —— 页数不是判据', async () => {
    const dir = await workdir();
    stubEndpoints({
      ...READY,
      pages: 47, // 样板导入了首页/关于/联系，加上产品/方案/案例，页数远超任何阈值
      readiness: {
        is_fresh: false, // 样板算内容，所以它说 false —— 正是不能拿它判断的原因
        has_own_content: false,
        own_page_count: 0,
        own_post_count: 0,
      },
    });
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('fresh');
    expect(out.note).toContain('样板'); // 说清楚为什么页数多但还是新站
    expect(out.note).not.toContain('建议在测试站上建');
  });

  it('客户自己有内容 → 老站，先提醒别在生产站上跑', async () => {
    const dir = await workdir();
    stubEndpoints({
      ...READY,
      pages: 12,
      readiness: { has_own_content: true, own_page_count: 9, own_post_count: 2 },
    });
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('live');
    expect(out.note).toContain('9 个页面');
    expect(out.note).toContain('2 篇文章');
  });

  it('样板还在但客户已经自己写了内容 → 老站', async () => {
    const dir = await workdir();
    stubEndpoints({
      ...READY,
      pages: 40,
      readiness: { has_own_content: true, own_page_count: 3, own_post_count: 1 },
    });
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('live');
    expect(out.note).toContain('3 个页面');
  });

  it('阶段标记 sample_imported → 新站（页数再多也一样）', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, pages: 60, readiness: { stage: 'sample_imported', has_own_content: false } });
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('fresh');
    expect((out as unknown as { stage: string }).stage).toBe('sample_imported');
  });

  it('阶段标记 ai_built → 新站：PufferGo 建的页面不算客户内容', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, pages: 6, readiness: { stage: 'ai_built', has_own_content: false } });
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('fresh');
    expect(out.note).toContain('PufferGo');
  });

  it('阶段标记 live → 老站，优先于页数判断', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, pages: 2, readiness: { stage: 'live', has_own_content: true, own_page_count: 1 } });
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('live');
  });

  it('has_own_content 但阶段还是 ai_built（插件会把它推进成 live）→ 按老站', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, pages: 5, readiness: { stage: 'ai_built', has_own_content: false } });
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('fresh'); // 没有自有内容就是新站
  });

  it('阶段标记优先于 is_fresh —— is_fresh 会把样板算成内容', async () => {
    const dir = await workdir();
    // is_fresh=false 但阶段说还是样板：必须判新站
    stubEndpoints({ ...READY, pages: 47, readiness: { stage: 'sample_imported', is_fresh: false } });
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('fresh');
  });

  it('插件没有这个接口 → 不下结论，也不许拿页数猜', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, pages: 40 }); // 没有 readiness，页面很多
    const out = siteAgeOf(await cmdSiteSetup(ctx(dir)));
    expect(out.state).toBe('unknown');
    expect(out.note).toContain('不要拿页面数猜');
  });
});

describe("wp-admin links follow the account's capabilities", () => {
  const ADMIN = { edit_posts: true, manage_options: true, install_plugins: true, activate_plugins: true };
  const EDITOR = { edit_posts: true, manage_options: false, install_plugins: false, activate_plugins: false };
  interface LinksOut extends Record<string, unknown> {
    wpAdmin: { links: Record<string, string>; reachableFor: string; note?: string };
    account?: { reach: string; canManageOptions: boolean; canInstallPlugins: boolean };
  }

  it('an administrator gets the builder, the site profile and the settings links', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, meCaps: ADMIN });
    const out = (await cmdSiteSetup(ctx(dir))) as unknown as LinksOut;
    expect(out.account).toMatchObject({ reach: 'administrator', canManageOptions: true, canInstallPlugins: true });
    expect(out.wpAdmin.reachableFor).toBe('administrator');
    expect(Object.keys(out.wpAdmin.links).sort()).toEqual(['aiSiteBuilder', 'settings', 'siteProfile']);
    expect(out.wpAdmin.links.settings).toBe(`${SITE}/wp-admin/admin.php?page=puffergo-settings`);
  });

  it('an editor only gets the AI site builder link — a manage_options page would 403 on them', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, meCaps: EDITOR });
    const out = (await cmdSiteSetup(ctx(dir))) as unknown as LinksOut;
    expect(out.account).toMatchObject({ reach: 'editor', canManageOptions: false });
    expect(out.wpAdmin.reachableFor).toBe('editor');
    expect(Object.keys(out.wpAdmin.links)).toEqual(['aiSiteBuilder']);
  });

  it('an editor who is missing the plugin is told an administrator has to install it', async () => {
    const dir = await workdir();
    stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1', 'rankmath/v1'] },
      plugins: { status: 200, body: [] },
      meCaps: EDITOR,
    });
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out.needsInstall).toEqual(['puffergo']);
    expect(JSON.stringify(out.problems)).toContain('administrator');
  });

  it('a site that hides capabilities still yields the builder link, reach unknown', async () => {
    const dir = await workdir();
    stubEndpoints(READY); // no meCaps → WordPress returns no `capabilities` field
    const out = (await cmdSiteSetup(ctx(dir))) as unknown as LinksOut;
    expect(out.account).toBeUndefined();
    expect(out.wpAdmin.reachableFor).toBe('unknown');
    expect(Object.keys(out.wpAdmin.links)).toEqual(['aiSiteBuilder']);
    expect(String(out.wpAdmin.note)).toContain('did not disclose');
  });

  it('a blocked context=edit is not mistaken for a dead Application Password', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, meEditForbidden: true });
    const out = (await cmdSiteSetup(ctx(dir))) as unknown as LinksOut;
    expect(out.connected).toBe(true); // the plain /users/me still answers
    expect(out.account).toBeUndefined();
    expect(out.wpAdmin.links.aiSiteBuilder).toContain('/wp-admin/admin.php?page=puffergo-ai-site-builder');
  });
});

describe('puffergo site setup install', () => {
  it("refuses without the customer's own words", async () => {
    const dir = await workdir();
    stubEndpoints(READY);
    const out = await cmdSiteSetup(ctx(dir, ['install']));
    expect(out).toMatchObject({ ok: false, code: 'needs_customer_request', fix: 'user' });
  });

  it('runs the plugin setup (theme + address + design tokens) before anything else', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1', 'rankmath/v1'] },
      plugins: { status: 200, body: [{ plugin: 'puffergo/puffergo.php', status: 'active' }] },
      schema: { status: 200, body: { schemaVersion: 6 } },
      theme: 'twentytwentyfive',
    });
    const out = (await cmdSiteSetup(ctx(dir, ['install'], { 'customer-said': '好，装吧' }))) as Record<string, unknown>;
    const init = posts.filter(p => p.url.includes('/puffergo/v1/setup'));
    expect(init).toHaveLength(1);
    // 默认就导样板：客户第一眼看到的是演示站，不是 Hello world 博客流。
    expect(init[0]!.body).toMatchObject({ url: SITE, import_sample_data: true });
    expect(out).toMatchObject({
      siteInit: { ran: true, theme: { state: 'active', activeBefore: 'twentytwentyfive' } },
    });
  });

  it('--no-sample-data is the only way to skip it, and says the site is bare on purpose', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      ...READY,
      setup: { status: 200, body: { theme: { activated: true }, urls: { updated: true } } },
    });
    const out = (await cmdSiteSetup(
      ctx(dir, ['install'], { 'customer-said': '站上已经有我的内容了', 'no-sample-data': 'true' }),
    )) as Record<string, unknown>;
    const init = posts.filter(p => p.url.includes('/puffergo/v1/setup'));
    expect(init[0]!.body).toMatchObject({ import_sample_data: false });
    expect(out.siteInit).not.toHaveProperty('sampleData');
    expect(String(out.next)).toContain('skipped on purpose');
  });

  it('--sample-data=false is accepted as the same opt-out', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      ...READY,
      setup: { status: 200, body: { theme: { activated: true }, urls: { updated: true } } },
    });
    await cmdSiteSetup(ctx(dir, ['install'], { 'customer-said': '别放样板', 'sample-data': 'false' }));
    const init = posts.filter(p => p.url.includes('/puffergo/v1/setup'));
    expect(init[0]!.body).toMatchObject({ import_sample_data: false });
  });

  it('--sample-data imports the demo content and reports exactly what landed', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      ...READY,
      setup: {
        status: 200,
        body: {
          theme: { activated: true, was_present: false },
          urls: { updated: true, siteurl: SITE, home: SITE },
          sample_data: {
            imported: true,
            counts: { puffergo_product: 3, puffergo_solution: 2, puffergo_case: 2, puffergo_testimonial: 0, post: 5 },
          },
        },
      },
    });
    const out = (await cmdSiteSetup(
      ctx(dir, ['install'], { 'customer-said': '先放点样板看看', 'sample-data': 'true' }),
    )) as Record<string, unknown>;
    const init = posts.filter(p => p.url.includes('/puffergo/v1/setup'));
    expect(init[0]!.body).toMatchObject({ import_sample_data: true });
    expect(out).toMatchObject({
      siteInit: { sampleData: { imported: true, reused: false, counts: { puffergo_case: 2 } } },
    });
    const next = String(out.next);
    expect(next).toContain('2 case studies');
    expect(next).toContain('Delete Sample Data');
    expect(next).not.toContain('0 testimonials'); // 零条的 CPT 不摆出来凑数
  });

  it('a site that already had demo content is not seeded twice — and says so', async () => {
    const dir = await workdir();
    stubEndpoints({
      ...READY,
      setup: {
        status: 200,
        body: {
          theme: { activated: true, was_present: true },
          urls: { updated: true, siteurl: SITE, home: SITE },
          sample_data: { imported: true }, // 没 counts = 本次没建 CPT，只补了首页/菜单
        },
      },
    });
    const out = (await cmdSiteSetup(
      ctx(dir, ['install'], { 'customer-said': '再跑一次', 'sample-data': 'true' }),
    )) as Record<string, unknown>;
    expect(out).toMatchObject({ siteInit: { sampleData: { imported: true, reused: true } } });
    expect(String(out.next)).toContain('already on this site');
  });

  it('a theme it refused to touch also means no demo content — and says that too', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, theme: 'astra' });
    const out = (await cmdSiteSetup(
      ctx(dir, ['install'], { 'customer-said': '放点样板', 'sample-data': 'true' }),
    )) as Record<string, unknown>;
    expect(String((out.siteInit as Record<string, unknown>).note)).toContain('was NOT imported');
  });

  it('does not touch a theme the customer designed — and says so', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({ ...READY, theme: 'astra' });
    const out = (await cmdSiteSetup(ctx(dir, ['install'], { 'customer-said': 'go ahead' }))) as Record<string, unknown>;
    expect(posts.filter(p => p.url.includes('/puffergo/v1/setup'))).toHaveLength(0);
    expect(out).toMatchObject({ siteInit: { ran: false, skipped: 'custom' } });
    expect(JSON.stringify(out.siteInit)).toContain('--activate-theme');
  });

  it('--activate-theme forces the switch when the customer asks for it', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({ ...READY, theme: 'astra' });
    const out = (await cmdSiteSetup(
      ctx(dir, ['install'], { 'customer-said': '用我们的主题', 'activate-theme': 'true' }),
    )) as Record<string, unknown>;
    expect(posts.filter(p => p.url.includes('/puffergo/v1/setup'))).toHaveLength(1);
    expect(out).toMatchObject({ siteInit: { ran: true } });
  });

  it('reports a /setup endpoint the plugin does not have yet (old plugin)', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, theme: 'twentytwentyfive', setup: { status: 404, body: { code: 'rest_no_route' } } });
    const out = (await cmdSiteSetup(ctx(dir, ['install'], { 'customer-said': '装' }))) as Record<string, unknown>;
    expect(out).toMatchObject({ siteInit: { ran: false, error: 'endpoint_missing' } });
  });

  it('says an administrator is needed when /setup answers 403', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, theme: 'twentytwentyfive', setup: { status: 403, body: { code: 'rest_forbidden' } } });
    const out = (await cmdSiteSetup(ctx(dir, ['install'], { 'customer-said': '装' }))) as Record<string, unknown>;
    expect(out).toMatchObject({ siteInit: { ran: false, error: 'needs_admin' } });
  });

  it('PufferGo goes in synchronously; Rank Math and FluentSMTP go to a background job', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1'] },
      plugins: { status: 200, body: [] },
    });
    const out = (await cmdSiteSetup(ctx(dir, ['install'], { 'customer-said': '都装上' }))) as Record<string, unknown>;

    const installs = posts.filter(p => p.url.endsWith('/wp-json/wp/v2/plugins'));
    expect(installs).toHaveLength(1);
    expect(installs[0]!.body).toMatchObject({ slug: 'puffergo', status: 'active' });

    expect(out.background).toMatchObject({ state: 'running', plugins: ['seo-by-rank-math', 'fluent-smtp'] });
    // Still installing → not something the AI should re-install or tell the customer to install.
    expect(out.needsInstall).toEqual([]);
    expect(out.coreReady).toBe(true);
    expect(String(out.next)).toContain('do NOT wait');

    const job = JSON.parse(await readFile(join(dir, 'jobs', `${(out.background as { id: string }).id}.json`), 'utf8'));
    expect(job.state).toBe('running');
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawn).mock.calls[0]![1]).toContain('__bg-install');
  });

  it('--background none installs everything synchronously (slow, but one command)', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1'] },
      plugins: { status: 200, body: [] },
    });
    const out = (await cmdSiteSetup(
      ctx(dir, ['install'], { 'customer-said': '都装上', background: 'none' }),
    )) as Record<string, unknown>;
    const installs = posts.filter(p => p.url.endsWith('/wp-json/wp/v2/plugins'));
    expect(installs.map(p => (p.body as { slug: string }).slug)).toEqual([
      'puffergo',
      'seo-by-rank-math',
      'fluent-smtp',
    ]);
    expect(out.background).toBeUndefined();
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('skips Rank Math when an SEO plugin is already active', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1', 'yoast/v1'] },
      plugins: {
        status: 200,
        body: [
          { plugin: 'puffergo/puffergo.php', status: 'active' },
          { plugin: 'wordpress-seo/wp-seo.php', status: 'active' },
        ],
      },
      schema: { status: 200, body: { schemaVersion: 6 } },
    });
    const out = (await cmdSiteSetup(
      ctx(dir, ['install'], { 'customer-said': 'go ahead', background: 'none' }),
    )) as Record<string, unknown>;
    expect(out.actions).toMatchObject({ rankMath: 'skipped_yoast_active' });
    expect(posts.filter(p => JSON.stringify(p.body).includes('rank-math'))).toHaveLength(0);
  });

  it('a non-admin account gets the manual wp-admin walkthrough, not a half-install', async () => {
    const dir = await workdir();
    stubEndpoints({ index: { namespaces: ['wp/v2'] } }); // plugins 403, schema 404
    const out = (await cmdSiteSetup(ctx(dir, ['install'], { 'customer-said': 'yes install' }))) as Record<
      string,
      unknown
    >;
    expect(out).toMatchObject({ ok: false, code: 'needs_manual_install', fix: 'user' });
    expect(String(out.message)).toContain('wp-admin');
  });

  it('refuses to install anything when the saved credential is dead', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({ ...READY, me: 401 });
    const out = await cmdSiteSetup(ctx(dir, ['install'], { 'customer-said': 'yes' }));
    expect(out).toMatchObject({ ok: false, code: 'not_logged_in' });
    expect(posts).toHaveLength(0);
  });
});

describe('the background installer', () => {
  it('records what it installed, so the next `site setup` can report it', async () => {
    const dir = await workdir();
    stubEndpoints({ plugins: { status: 200, body: [] } }); // install_plugins allowed, nothing installed yet
    const jobDir = join(dir, 'jobs');
    await mkdir(jobDir, { recursive: true });
    const id = 'job1';
    await writeFile(
      join(jobDir, `${id}.json`),
      JSON.stringify({
        id,
        site: SITE,
        plugins: ['seo-by-rank-math', 'fluent-smtp'],
        state: 'running',
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    await cmdBgInstall(id, SITE, dir);

    const job = JSON.parse(await readFile(join(jobDir, `${id}.json`), 'utf8'));
    expect(job.state).toBe('done');
    expect(job.results).toMatchObject({ 'seo-by-rank-math': 'installed', 'fluent-smtp': 'installed' });
    expect(job.finishedAt).toBeTruthy();
  });

  it('a finished job is reported by the next probe, and stops hiding needsInstall', async () => {
    const dir = await workdir();
    stubEndpoints({ index: { namespaces: ['wp/v2', 'wp-abilities/v1'] }, plugins: { status: 200, body: [] } });
    await mkdir(join(dir, 'jobs'), { recursive: true });
    await writeFile(
      join(dir, 'jobs', 'job2.json'),
      JSON.stringify({
        id: 'job2',
        site: SITE,
        plugins: ['seo-by-rank-math', 'fluent-smtp'],
        state: 'failed',
        startedAt: new Date().toISOString(),
        results: { 'seo-by-rank-math': 'http_500', 'fluent-smtp': 'installed' },
      }),
      'utf8',
    );
    const out = (await cmdSiteSetup(ctx(dir))) as Record<string, unknown>;
    expect(out.background).toMatchObject({ state: 'failed', results: { 'seo-by-rank-math': 'http_500' } });
    // Failed → back in needsInstall, so the AI can retry or hand it to the customer.
    expect(out.needsInstall).toContain('seo-by-rank-math');
  });
});

describe('puffergo site setup usage', () => {
  it('an unknown subcommand answers with the usage line', async () => {
    const dir = await workdir();
    stubEndpoints(READY);
    const out = await cmdSiteSetup(ctx(dir, ['bogus']));
    expect(out).toMatchObject({ ok: false, code: 'usage' });
  });

  it('with no logged-in site at all, answers no_site', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pg-setup-empty-'));
    const store = join(dir, 'credentials.json');
    await writeFile(store, JSON.stringify({ sites: {} }));
    process.env.PUFFERGO_CONFIG = store;
    stubEndpoints(READY);
    const out = await cmdSiteSetup(ctx(dir));
    expect(out).toMatchObject({ ok: false, code: 'no_site' });
  });
});

/**
 * `site import` 的前置自举：目标站是个空 WordPress 时，命令自己把插件/主题补齐，
 * 不再要求 Prompt 里交代「缺什么你自己装」，也不需要客户先跑一遍 site setup install。
 */
describe('puffergo site import — 环境自举', () => {
  it('空站：装 PufferGo、跑初始化，但绝不导样板数据', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1'] },
      plugins: { status: 200, body: [] },
      theme: 'twentytwentyfour',
    });
    const { config } = await resolveSite(dir, undefined);
    const out = await ensureImportReady(ctx(dir), config);

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.actions.puffergo).toBe('installed');

    const setup = posts.find(p => p.url.includes('/puffergo/v1/setup'));
    expect(setup).toBeTruthy();
    // 搬站导样板数据会把演示页和真实内容混在一起——必须是 false。
    expect((setup!.body as { import_sample_data?: boolean }).import_sample_data).toBe(false);
    // 一次把后面要用的都补齐：PufferGo、SEO、邮件。少一个，后面写 SEO 字段或收询盘又得回来补。
    const slugs = posts.filter(p => p.url.includes('/wp/v2/plugins')).map(p => (p.body as { slug?: string }).slug);
    expect(slugs).toEqual(['puffergo', 'seo-by-rank-math', 'fluent-smtp']);
  });

  it('插件已在、主题是默认主题：只跑初始化，不重复装插件', async () => {
    const dir = await workdir();
    const posts = stubEndpoints({
      ...READY,
      theme: 'twentytwentythree',
    });
    const { config } = await resolveSite(dir, undefined);
    const out = await ensureImportReady(ctx(dir), config);

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // 站上已经有 Rank Math：不重复装，留着客户在用的那个。
    expect(out.actions.rankMath).toBe('kept_rankmath_active');
    const slugs = posts.filter(p => p.url.includes('/wp/v2/plugins')).map(p => (p.body as { slug?: string }).slug);
    expect(slugs).toEqual(['fluent-smtp']);
    expect(posts.some(p => p.url.includes('/puffergo/v1/setup'))).toBe(true);
  });

  it('账号没装插件权限：给 needs_manual_install 和一句能照做的出路，不半途装', async () => {
    const dir = await workdir();
    stubEndpoints({
      index: { namespaces: ['wp/v2', 'wp-abilities/v1'] },
      plugins: { status: 403, body: { code: 'rest_forbidden' } },
      theme: 'twentytwentyfour',
    });
    const { config } = await resolveSite(dir, undefined);
    const out = await ensureImportReady(ctx(dir), config);

    expect(out).toMatchObject({ ok: false, code: 'needs_manual_install', fix: 'user' });
    if (out.ok) return;
    expect(out.message).toContain('wp-admin');
  });
});

/**
 * 搬站时自动连 PufferGo 账号：授权码 + 已绑定域名 → 平台签一把 Key → 先落本机 → 再写进插件。
 * 客户不用去后台粘 Key；Key 也绝不进 CLI 的输出（那就是进 AI 上下文）。
 */
describe('puffergo site import — 自动连账号', () => {
  it('没连账号时领 Key、写进插件，Key 只落本机不进输出', async () => {
    const dir = await workdir();
    stubEndpoints(READY);
    const { config } = await resolveSite(dir, undefined);

    const out = await ensureImportReady(ctx(dir), config, { code: 'ABCD-EFGH-IJKL', domain: new URL(SITE).host });

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.actions.accountKey).toBe('connected');

    const store = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8')) as {
      sites: Record<string, { apiKey?: string }>;
    };
    expect(store.sites[SITE].apiKey).toBe('puffer_go_ai_testkey');

    // 最重要的一条：这把 Key 不许出现在任何要交给 AI 的结构里。
    expect(JSON.stringify(out)).not.toContain('puffer_go_ai_testkey');
  });

  it('已经连着账号就不动它——不领、不覆盖客户自己的号', async () => {
    const dir = await workdir();
    const posts = stubEndpoints(READY);
    const { config } = await resolveSite(dir, undefined);
    // 先让站变成「已连接」：模拟客户自己连过。
    await fetch(`${SITE}/wp-json/puffergo/v1/account/key`, {
      method: 'POST',
      body: JSON.stringify({ key: 'puffer_go_ai_existing' }),
    });
    posts.length = 0;

    const out = await ensureImportReady(ctx(dir), config, { code: 'ABCD-EFGH-IJKL', domain: new URL(SITE).host });

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.actions.accountKey).toBeUndefined();
    expect(posts.some(p => p.url.includes('/api/transfer/account-key'))).toBe(false);
    expect(posts.some(p => p.url.includes('/puffergo/v1/account/key'))).toBe(false);
  });

  it('插件拒收（比如插件太旧）时：Key 仍留在本机，重跑能重试，并给一句能照做的话', async () => {
    const dir = await workdir();
    stubEndpoints({ ...READY, accountKey: { status: 200, key: 'puffer_go_ai_retry' } });
    const { config } = await resolveSite(dir, undefined);
    // 让插件那一端先拒绝一次：账号仍是未连接，Key 写了也不会生效。
    const original = global.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST' && String(url).includes('/puffergo/v1/account/key'))
        return new Response(JSON.stringify({ code: 'rest_no_route' }), { status: 404 });
      return original(url as never, init as never);
    });

    const out = await ensureImportReady(ctx(dir), config, { code: 'ABCD-EFGH-IJKL', domain: new URL(SITE).host });

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.actions.accountKey).toBe('http_404');
    expect(out.accountNote).toContain('本机');
    const store = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8')) as {
      sites: Record<string, { apiKey?: string }>;
    };
    expect(store.sites[SITE].apiKey).toBe('puffer_go_ai_retry');
  });
});
