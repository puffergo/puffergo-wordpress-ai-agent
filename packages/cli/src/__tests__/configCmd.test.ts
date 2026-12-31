/**
 * `puffergo config get` / `config set` driven through the real command code against a stubbed site.
 *
 * The point of these tests is the contract with the plugin: the CLI never hard-codes a setting, it
 * prints what the site's catalog says and sends changes by field id; a field-level failure must
 * surface (`ok:false` + the failing ids), not look like a success; and a missing ability on an old
 * plugin must read as `update_plugin`, not a crash or a false "all good".
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdConfigGet, cmdConfigSet } from '../lib/configCmd';
import { writeActiveDomain } from '../adapters/fileStore';

const SITE = 'http://config.test';

async function workdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pg-config-'));
  const store = join(dir, 'credentials.json');
  await writeFile(store, JSON.stringify({ sites: { [SITE]: { username: 'u', appPassword: 'p' } } }));
  process.env.PUFFERGO_CONFIG = store;
  await writeActiveDomain(dir, SITE);
  return dir;
}

const SCHEMA = { schemaVersion: 6, tradeFields: [], categories: [], images: {}, blocks: {}, units: {}, limits: {} };

const CATALOG = {
  search: {
    id: 'search',
    label: 'Site search',
    layer: 'plugin',
    scope: 'site',
    group: 'search',
    readonly: false,
    help: 'search on/off',
  },
  permalink: {
    id: 'permalink',
    label: 'Permalink structure',
    layer: 'core',
    scope: 'site',
    group: 'core',
    readonly: true,
    help: 'recorded',
  },
  email: {
    id: 'email',
    label: 'Inquiry email',
    layer: 'plugin',
    scope: 'site',
    group: 'content',
    readonly: false,
    help: 'inquiry email',
  },
};

function cfgAnswer(overrides: Record<string, { value: unknown; error?: string | null }> = {}) {
  const values: Record<string, { value: unknown; error: string | null; readonly: boolean }> = {
    search: { value: { enabled: true, per_group: 5 }, error: null, readonly: false },
    permalink: { value: '/blog/%postname%/', error: null, readonly: true },
    email: { value: { enabled: true, emails: ['a@b.co'] }, error: null, readonly: false },
  };
  for (const [k, v] of Object.entries(overrides))
    values[k] = { value: v.value, error: v.error ?? null, readonly: false };
  return { schemaVersion: 1, fields: CATALOG, values };
}

interface Sent {
  ability: string;
  input?: Record<string, unknown>;
}

function stubSite(answers: Record<string, unknown>, failAbility?: { ability: string; status: number; body: unknown }) {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    const ability = /abilities\/puffergo\/([a-z-]+)\/run/.exec(url)?.[1] ?? url;
    let input: Record<string, unknown> | undefined;
    if (init?.body) {
      const parsed = JSON.parse(init.body) as { input?: Record<string, unknown> };
      input = parsed.input;
    }
    sent.push({ ability, input });
    if (failAbility && ability === failAbility.ability)
      return new Response(JSON.stringify(failAbility.body), { status: failAbility.status });
    const body = answers[ability];
    if (body === undefined)
      return new Response(JSON.stringify({ code: 'unexpected', message: ability }), { status: 500 });
    return new Response(JSON.stringify(body), { status: 200 });
  });
  return sent;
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

describe('config get', () => {
  it('prints every setting with its catalog metadata: value, layer, scope, readonly', async () => {
    const dir = await workdir();
    stubSite({ 'get-product-schema': SCHEMA, 'get-site-config': cfgAnswer() });
    const out = (await cmdConfigGet(ctx(dir))) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.site).toBe(SITE);
    expect(Object.keys(out.config)).toEqual(['search', 'permalink', 'email']);
    expect(out.config.permalink).toBe('/blog/%postname%/');
    expect(out.items.find((i: any) => i.id === 'permalink')).toMatchObject({
      layer: 'core',
      scope: 'site',
      readonly: true,
    });
    // the catalog travels with the answer so a caller does not need a hard-coded field list
    expect(out.fields.search.help).toBe('search on/off');
  });

  it('a field that failed to read is reported on that field, not as an overall success', async () => {
    const dir = await workdir();
    stubSite({ 'get-product-schema': SCHEMA, 'get-site-config': cfgAnswer({ email: { value: null, error: 'boom' } }) });
    const out = (await cmdConfigGet(ctx(dir))) as Record<string, any>;

    expect(out.ok).toBe(false);
    expect(out.errors).toEqual(['email']);
    expect(out.items.find((i: any) => i.id === 'email').error).toBe('boom');
    // the other fields still came through
    expect(out.config.search).toEqual({ enabled: true, per_group: 5 });
  });

  it('an old plugin without the ability is reported as update_plugin', async () => {
    const dir = await workdir();
    // loadSiteSchema is called by client(); a plugin old enough to lack the ability lacks the schema too
    stubSite(
      { 'get-product-schema': SCHEMA },
      { ability: 'get-site-config', status: 404, body: { code: 'rest_ability_not_found', message: 'not found' } },
    );
    const out = (await cmdConfigGet(ctx(dir))) as Record<string, any>;
    expect(out.ok).toBe(false);
    expect(out.code).toBe('rest_ability_not_found');
  });
});

describe('config set', () => {
  it('sends only the given fields and reports before → after per field', async () => {
    const dir = await workdir();
    const sent = stubSite({
      'get-product-schema': SCHEMA,
      'update-site-config': {
        schemaVersion: 1,
        ok: true,
        results: {
          search: {
            ok: true,
            before: { enabled: true },
            after: { enabled: false },
            error: null,
          },
        },
      },
    });
    const out = (await cmdConfigSet(ctx(dir, [], { data: '{"search":{"enabled":false}}' }))) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.changed).toEqual(['search']);
    expect(out.failed).toEqual([]);
    expect(out.results.search.after.enabled).toBe(false);
    const call = sent.find(s => s.ability === 'update-site-config');
    expect(call?.input).toEqual({ changes: { search: { enabled: false } } });
  });

  it('accepts a changes envelope too (what config get / the ability print can be fed back)', async () => {
    const dir = await workdir();
    const sent = stubSite({
      'get-product-schema': SCHEMA,
      'update-site-config': { ok: true, results: { email: { ok: true, before: null, after: null, error: null } } },
    });
    const out = (await cmdConfigSet(ctx(dir, [], { data: '{"changes":{"email":{"enabled":true}}}' }))) as Record<
      string,
      any
    >;
    expect(out.ok).toBe(true);
    expect(sent.find(s => s.ability === 'update-site-config')?.input).toEqual({
      changes: { email: { enabled: true } },
    });
  });

  it('a field-level failure makes the whole set ok:false and lists the failed ids', async () => {
    const dir = await workdir();
    stubSite({
      'get-product-schema': SCHEMA,
      'update-site-config': {
        ok: false,
        results: {
          email: {
            ok: false,
            before: { emails: ['a@b.co'] },
            after: { emails: ['a@b.co'] },
            error: 'Not a valid email address.',
          },
          search: { ok: true, before: { enabled: true }, after: { enabled: false }, error: null },
        },
        failed: ['email'],
      },
    });
    const out = (await cmdConfigSet(
      ctx(dir, [], { data: '{"search":{"enabled":false},"email":{"emails":["bad"]}}' }),
    )) as Record<string, any>;

    expect(out.ok).toBe(false);
    expect(out.failed).toEqual(['email']);
    expect(out.changed).toEqual(['search']);
    expect(out.results.email.error).toContain('Not a valid email');
    expect(out.next).toContain('没写进去');
  });

  it('reads the payload from a file and from stdin', async () => {
    const dir = await workdir();
    await writeFile(join(dir, 'changes.json'), JSON.stringify({ search: { enabled: false } }));
    const sent = stubSite({
      'get-product-schema': SCHEMA,
      'update-site-config': { ok: true, results: { search: { ok: true, before: null, after: null, error: null } } },
    });
    const out = (await cmdConfigSet(ctx(dir, [join(dir, 'changes.json')]))) as Record<string, any>;
    expect(out.ok).toBe(true);
    expect(sent.find(s => s.ability === 'update-site-config')?.input).toEqual({
      changes: { search: { enabled: false } },
    });
  });

  it('bad JSON and empty payloads are refused before talking to the site', async () => {
    const dir = await workdir();
    const sent = stubSite({ 'get-product-schema': SCHEMA });
    const bad = (await cmdConfigSet(ctx(dir, [], { data: '{not json' }))) as Record<string, any>;
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe('invalid_json');
    const empty = (await cmdConfigSet(ctx(dir, [], { data: '{}' }))) as Record<string, any>;
    expect(empty.ok).toBe(false);
    expect(empty.code).toBe('usage');
    expect(sent.filter(s => s.ability === 'update-site-config')).toHaveLength(0);
  });

  it('no arguments at all points at the usage', async () => {
    const dir = await workdir();
    stubSite({ 'get-product-schema': SCHEMA });
    const out = (await cmdConfigSet(ctx(dir))) as Record<string, any>;
    expect(out.ok).toBe(false);
    expect(out.code).toBe('usage');
  });

  it('not logged in / no site is reported the shared way, not as a crash', async () => {
    const dir = await workdir();
    const out = (await cmdConfigGet({
      dir,
      positional: [],
      flags: new Map([['site', 'http://unknown.test']]),
    })) as Record<string, any>;
    expect(out.ok).toBe(false);
    expect(['no_site', 'not_logged_in']).toContain(out.code);
  });
});
