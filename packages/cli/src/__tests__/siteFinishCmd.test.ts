/**
 * `puffergo site finish <manifest.json>` against a stubbed site: the manifest's fields are applied
 * one by one (modules first), failures are listed per field without stopping the rest, --dry plans
 * without writing, and the finishing check runs after the writes.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdSiteFinish } from '../lib/siteFinishCmd';
import { writeActiveDomain } from '../adapters/fileStore';

const SITE = 'http://finish.test';
const SCHEMA = { schemaVersion: 6, tradeFields: [], categories: [], images: {}, blocks: {}, units: {}, limits: {} };

async function workdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pg-finish-'));
  const store = join(dir, 'credentials.json');
  await writeFile(store, JSON.stringify({ sites: { [SITE]: { username: 'u', appPassword: 'p' } } }));
  process.env.PUFFERGO_CONFIG = store;
  await writeActiveDomain(dir, SITE);
  return dir;
}

interface Call {
  ability: string;
  input?: Record<string, unknown>;
}

const DEFAULT_CONFIG = {
  schemaVersion: 1,
  fields: {
    modules: { id: 'modules', label: 'Content modules', layer: 'plugin', scope: 'site', readonly: false, help: '' },
    search: { id: 'search', label: 'Site search', layer: 'plugin', scope: 'site', readonly: false, help: '' },
    permalink: { id: 'permalink', label: 'Permalink', layer: 'core', scope: 'site', readonly: true, help: '' },
  },
  values: {
    modules: { value: { product: true }, error: null, readonly: false },
    search: { value: { enabled: true }, error: null, readonly: false },
    permalink: { value: '/%postname%/', error: null, readonly: true },
  },
};

function stub(
  opts: {
    config?: unknown;
    updateResults?: Record<string, { ok: boolean; before?: unknown; after?: unknown; error?: string | null }>;
    pages?: Array<{ url: string; status?: number }>;
  } = {},
) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    const u = String(url);
    if (/abilities\/puffergo\//.test(u)) {
      const ability = /abilities\/puffergo\/([a-z-]+)\/run/.exec(u)?.[1] ?? u;
      let input: Record<string, unknown> | undefined;
      if (init?.body) input = (JSON.parse(init.body) as { input?: Record<string, unknown> }).input;
      calls.push({ ability, input });
      if (ability === 'get-product-schema') return new Response(JSON.stringify(SCHEMA), { status: 200 });
      if (ability === 'find-posts') {
        const page = opts.pages ?? [{ url: `${SITE}/` }];
        return new Response(
          JSON.stringify({
            items: page.map(p => ({ link: p.url, type: 'page', status: 'publish', title: 'T' })),
            pages: 1,
          }),
          { status: 200 },
        );
      }
      if (ability === 'get-site-config') {
        return new Response(JSON.stringify(opts.config ?? DEFAULT_CONFIG), { status: 200 });
      }
      if (ability === 'update-site-config') {
        const changes = (input?.changes ?? {}) as Record<string, unknown>;
        const id = Object.keys(changes)[0];
        const r = opts.updateResults?.[id];
        const result = r ?? { ok: true, before: null, after: changes[id], error: null };
        return new Response(
          JSON.stringify({
            ok: result.ok,
            results: { [id]: result },
            ...(result.ok ? {} : { failed: [id] }),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ code: 'unexpected', message: ability }), { status: 500 });
    }
    const status = opts.pages?.find(p => p.url === u)?.status ?? 200;
    return new Response(status === 200 ? '<html></html>' : '', { status });
  });
  return calls;
}

const ctx = (dir: string, positional: string[] = [], flags: Record<string, string> = {}) => ({
  dir,
  positional,
  flags: new Map(Object.entries(flags)),
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PUFFERGO_CONFIG;
});

describe('site finish', () => {
  it('applies every manifest field, modules first, then runs the check', async () => {
    const dir = await workdir();
    const file = join(dir, 'cfg.json');
    await writeFile(file, JSON.stringify({ search: { enabled: false }, modules: { product: true } }));
    const calls = stub({ pages: [{ url: `${SITE}/` }] });

    const out = (await cmdSiteFinish(ctx(dir, [file]))) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.mode).toBe('apply');
    expect(out.failed).toEqual([]);
    // order: modules before search
    const updates = calls
      .filter(c => c.ability === 'update-site-config')
      .map(c => Object.keys(c.input!.changes as object)[0]);
    expect(updates).toEqual(['modules', 'search']);
    // the check ran afterwards
    expect(out.check.permalinkStructure).toBe('/%postname%/');
    expect(out.check.summary.pagesChecked).toBe(1);
  });

  it('accepts a config-get output and the changes envelope', async () => {
    const dir = await workdir();
    const file = join(dir, 'cfg.json');
    await writeFile(file, JSON.stringify({ config: { search: { enabled: true } } }));
    const calls = stub();
    const out = (await cmdSiteFinish(ctx(dir, [file]))) as Record<string, any>;
    expect(out.ok).toBe(true);
    expect(calls.some(c => c.ability === 'update-site-config')).toBe(true);

    const file2 = join(dir, 'cfg2.json');
    await writeFile(file2, JSON.stringify({ changes: { modules: { product: false } } }));
    const out2 = (await cmdSiteFinish(ctx(dir, [file2]))) as Record<string, any>;
    expect(out2.ok).toBe(true);
  });

  it('one failing field does not stop the others; it lands in failed', async () => {
    const dir = await workdir();
    const file = join(dir, 'cfg.json');
    await writeFile(file, JSON.stringify({ search: { enabled: false }, modules: { product: true } }));
    stub({
      updateResults: {
        modules: { ok: false, before: null, after: null, error: 'Unknown or paused module: x.' },
        search: { ok: true, before: { enabled: true }, after: { enabled: false }, error: null },
      },
    });
    const out = (await cmdSiteFinish(ctx(dir, [file]))) as Record<string, any>;

    expect(out.ok).toBe(false);
    expect(out.failed).toEqual(['modules']);
    expect(out.applied.search.after).toEqual({ enabled: false });
    expect(out.next).toContain('没写进去');
  });

  it('--dry reports what would change and never calls update', async () => {
    const dir = await workdir();
    const file = join(dir, 'cfg.json');
    await writeFile(file, JSON.stringify({ search: { enabled: false }, modules: { product: true } }));
    const calls = stub();

    const out = (await cmdSiteFinish(ctx(dir, [file], { dry: 'true' }))) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.mode).toBe('dry_run');
    expect(out.planned.search.wouldChange).toBe(true);
    // the diff names the exact path, not a whole-object mismatch
    expect(out.planned.search.changes[0]).toMatchObject({ path: 'enabled', from: true, to: false });
    expect(out.planned.modules.wouldChange).toBe(false);
    expect(calls.filter(c => c.ability === 'update-site-config')).toHaveLength(0);
  });

  it('the check still runs when configuration succeeded but a page is dead', async () => {
    const dir = await workdir();
    const file = join(dir, 'cfg.json');
    await writeFile(file, JSON.stringify({ search: { enabled: true } }));
    stub({ pages: [{ url: `${SITE}/` }, { url: `${SITE}/gone/`, status: 404 }] });
    const out = (await cmdSiteFinish(ctx(dir, [file]))) as Record<string, any>;

    expect(out.ok).toBe(false);
    expect(out.failed).toEqual([]);
    expect(out.check.summary.blockers).toBe(1);
    expect(out.next).toContain('打不开的页面');
  });

  it('a partial manifest naming an already-matching leaf reports wouldChange:false', async () => {
    const dir = await workdir();
    const file = join(dir, 'cfg.json');
    // stored search is { enabled: true }; the manifest only names enabled:true → nothing to do
    await writeFile(file, JSON.stringify({ search: { enabled: true } }));
    const calls = stub();
    const out = (await cmdSiteFinish(ctx(dir, [file], { dry: 'true' }))) as Record<string, any>;
    expect(out.ok).toBe(true);
    expect(out.planned.search.wouldChange).toBe(false);
    expect(calls.filter(c => c.ability === 'update-site-config')).toHaveLength(0);
  });

  it('missing file, bad JSON and an empty manifest fail before talking to the site', async () => {
    const dir = await workdir();
    const calls = stub();

    const missing = (await cmdSiteFinish(ctx(dir, [join(dir, 'nope.json')]))) as Record<string, any>;
    expect(missing.code).toBe('file_not_found');

    const bad = join(dir, 'bad.json');
    await writeFile(bad, '{oops');
    const badOut = (await cmdSiteFinish(ctx(dir, [bad]))) as Record<string, any>;
    expect(badOut.code).toBe('invalid_json');

    const empty = (await cmdSiteFinish(ctx(dir))) as Record<string, any>;
    expect(empty.code).toBe('usage');
    expect(calls.filter(c => c.ability === 'update-site-config')).toHaveLength(0);
  });
});
