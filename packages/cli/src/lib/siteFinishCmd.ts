/**
 * `puffergo site finish <manifest.json>` — put a template site's whole configuration onto this site,
 * then run the finishing check. One call, one report.
 *
 * The manifest is a plain JSON object of `{ "<setting id>": <value>, … }` — exactly what
 * `puffergo config get` prints as `config`, so copying a finished site's config to a new site is:
 *   puffergo config get --out cfg.json        (on the source)
 *   puffergo site finish cfg.json --site <new site>
 * It also accepts the ability envelope `{changes:{…}}`. Field ids and value shapes are owned by the
 * plugin's catalog; this command hard-codes none of them, so a setting added in the plugin needs no
 * CLI change to be applied here.
 *
 * Order matters and is fixed here: content modules first (their archive slugs decide every product
 * URL), then everything else, then the check. A field that fails does not stop the others — the
 * report lists each one with before/after, and `ok:false` says at least one did not land.
 *
 * The check at the end is `site check`: published pages fetched once, 404s reported as blockers,
 * the permalink recorded without being judged.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { client, errorOutput, type CmdCtx, type Out } from './siteCmd';
import { cmdSiteCheck } from './siteCheckCmd';

export const SITE_FINISH_USAGE =
  'puffergo site finish <manifest.json | -> [--dry] [--max-pages <n>] [--site <url>]   # 配置单一次套完 + 收尾自检';

interface UpdateResponse {
  ok?: boolean;
  results?: Record<string, { ok: boolean; before: unknown; after: unknown; error: string | null }>;
  failed?: string[];
}

/** Modules go first: their archive prefixes shape every product/case/solution URL written after. */
const FIRST = ['modules'];

/**
 * Paths where `wanted` differs from `current`, limited to the leaves the manifest names.
 * A scalar wanted compares whole; an object recurses into its own keys only — keys the manifest
 * does not mention are left alone by the write, so they must not count as a change.
 */
function diffPaths(
  current: unknown,
  wanted: unknown,
  prefix = '',
): Array<{ path: string; from: unknown; to: unknown }> {
  if (wanted === null || typeof wanted !== 'object' || Array.isArray(wanted)) {
    return JSON.stringify(current) === JSON.stringify(wanted)
      ? []
      : [{ path: prefix || '.', from: current, to: wanted }];
  }
  const out: Array<{ path: string; from: unknown; to: unknown }> = [];
  const cur =
    current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
  for (const [k, v] of Object.entries(wanted as Record<string, unknown>)) {
    out.push(...diffPaths(cur[k], v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

async function readManifest(ctx: CmdCtx): Promise<Record<string, unknown>> {
  const target = ctx.positional[0];
  let raw: string;
  if (target === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    raw = Buffer.concat(chunks).toString('utf8');
  } else {
    if (!target) throw Object.assign(new Error(`用法：${SITE_FINISH_USAGE}`), { code: 'usage' });
    try {
      raw = await readFile(resolve(target), 'utf8');
    } catch {
      throw Object.assign(new Error(`未找到配置单：${target}`), { code: 'file_not_found' });
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`配置单不是合法 JSON：${e instanceof Error ? e.message : String(e)}`), {
      code: 'invalid_json',
    });
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw Object.assign(new Error('配置单顶层必须是对象：{ "<setting>": <value>, … }'), { code: 'invalid_json' });
  }
  const doc = json as Record<string, unknown>;
  // Accept both the plain map and the ability envelope; a `config get` output carries values under
  // `config`, which is also what its own printing suggests copying back.
  const inner = (doc.changes ?? doc.config) as Record<string, unknown> | undefined;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner;
  return doc;
}

export async function cmdSiteFinish(ctx: CmdCtx): Promise<Out> {
  let changes: Record<string, unknown>;
  try {
    changes = await readManifest(ctx);
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return {
      ok: false,
      code: err.code ?? 'usage',
      fix: 'ai',
      message: err.message ?? String(e),
      ...(err.code === 'usage' ? { usage: SITE_FINISH_USAGE } : {}),
    };
  }
  const ids = Object.keys(changes);
  if (!ids.length) {
    return { ok: false, code: 'usage', fix: 'ai', message: `配置单是空的。用法：${SITE_FINISH_USAGE}` };
  }

  const dry = ctx.flags.get('dry') === 'true';
  // Stable order: known-first fields, then the rest in manifest order.
  const ordered = [...FIRST.filter(id => ids.includes(id)), ...ids.filter(id => !FIRST.includes(id))];

  let c: Awaited<ReturnType<typeof client>>;
  try {
    c = await client(ctx);
  } catch (e) {
    return errorOutput(e);
  }

  const applied: Record<string, unknown> = {};
  const failed: string[] = [];

  if (dry) {
    // Dry run answers "what WOULD change" without touching anything. Whole-object equality lies on
    // partial manifests ({design:{activeSchemeId}} never equals the stored {schemes, activeSchemeId…}),
    // so compare what the manifest actually names: one line per dotted path inside each field.
    try {
      const cfg = (await c.getSiteConfig()) as { values: Record<string, { value: unknown }> };
      for (const id of ordered) {
        const current = cfg.values?.[id]?.value;
        const wanted = changes[id];
        const paths = diffPaths(current, wanted);
        applied[id] = {
          wouldChange: paths.length > 0,
          ...(paths.length ? { changes: paths } : {}),
        };
      }
      return { ok: true, site: c.siteUrl, mode: 'dry_run', planned: applied };
    } catch (e) {
      return errorOutput(e);
    }
  }

  for (const id of ordered) {
    try {
      const res = (await c.updateSiteConfig({ [id]: changes[id] })) as UpdateResponse;
      applied[id] = res.results?.[id] ?? { ok: res.ok === true };
      if (!res.results?.[id]?.ok) failed.push(id);
    } catch (e) {
      const out = errorOutput(e);
      applied[id] = { ok: false, error: out.message ?? String(e) };
      failed.push(id);
    }
  }

  // Then the same finishing check `site check` runs, on this client's site.
  const check = (await cmdSiteCheck(ctx)) as Record<string, any>;

  const blockers = Number(check.summary?.blockers ?? 0);
  return {
    ok: failed.length === 0 && blockers === 0,
    site: c.siteUrl,
    mode: 'apply',
    applied,
    failed,
    check: {
      ok: check.ok,
      summary: check.summary,
      findings: (check.findings ?? []).slice(0, 50),
      permalinkStructure: check.checks?.config?.permalinkStructure ?? null,
    },
    next: failed.length
      ? `有 ${failed.length} 项配置没写进去（见 applied 里每项的 error）。修好值再跑一次，只传这几项即可。`
      : blockers
        ? `配置都写上了，但收尾检查发现 ${blockers} 个打不开的页面（见 check.findings）：先处理这些地址再交付。`
        : '配置全部落地、页面都能打开。人工过一眼首页和联系页即可交付。',
  };
}
