/**
 * `puffergo config get` / `puffergo config set` — a site's settings, read and changed as one object.
 *
 * The catalog lives in the plugin (`puffergo/get-site-config`): every setting's id, name, layer
 * (core/plugin/external), scope (site/layout/page), whether it is writable, and a one-line help.
 * This command never hard-codes a setting name — it prints what the site says it has, and the
 * site decides what a change means. Adding a setting to the plugin is one catalog entry; the CLI
 * and the skills stay as they are.
 *
 *   puffergo config get                     → every setting's current value + the catalog
 *   puffergo config set --data '{"search":{"enabled":false}}'
 *   puffergo config set <file.json>          → same object shape as --data
 *
 * Values are opaque: what goes in is exactly what the setting's own writer accepts (the same
 * payload its wp-admin screen posts). `set` answers with before → after read back from the site,
 * so the reply is what the site holds now, not what was sent.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { client, errorOutput, type CmdCtx, type Out } from './siteCmd';

export const CONFIG_USAGE = [
  'puffergo config get [--site <url>]',
  'puffergo config set <file.json | --data \'{"<setting>":<value>}\'> [--site <url>]',
].join('\n');

interface ConfigField {
  id: string;
  label: string;
  layer: 'core' | 'plugin' | 'external' | string;
  scope: 'site' | 'layout' | 'page' | string;
  group?: string;
  readonly: boolean;
  help: string;
}

interface ConfigValue {
  value: unknown;
  error: string | null;
  readonly: boolean;
}

interface SiteConfigResponse {
  schemaVersion: number;
  fields: Record<string, ConfigField>;
  values: Record<string, ConfigValue>;
}

interface UpdateConfigResponse {
  schemaVersion?: number;
  ok: boolean;
  results: Record<string, { ok: boolean; before: unknown; after: unknown; error: string | null }>;
  failed?: string[];
}

/**
 * What the site says about itself: one row per setting with its value and its metadata, and a
 * short summary. The catalog is returned as `fields` (not folded into each row) so the shape
 * stays close to the ability and a caller can look a field up by id.
 */
export async function cmdConfigGet(ctx: CmdCtx): Promise<Out> {
  try {
    const c = await client(ctx);
    const res = (await c.getSiteConfig()) as SiteConfigResponse;
    const fields = res.fields ?? {};
    const values = res.values ?? {};

    const rows = Object.keys(fields).map(id => {
      const f = fields[id];
      const v = values[id] ?? { value: null, error: null, readonly: f.readonly };
      return {
        id,
        label: f.label,
        layer: f.layer,
        scope: f.scope,
        group: f.group,
        readonly: f.readonly,
        value: v.value,
        ...(v.error ? { error: v.error } : {}),
      };
    });

    const failing = rows.filter(r => r.error).map(r => r.id);
    return {
      ok: failing.length === 0,
      site: c.siteUrl,
      fields,
      config: Object.fromEntries(rows.map(r => [r.id, r.value])),
      items: rows,
      ...(failing.length ? { errors: failing } : {}),
    };
  } catch (e) {
    return errorOutput(e);
  }
}

/** Payload from a file, inline JSON, or stdin — the same sources the profile commands accept. */
async function readChanges(ctx: CmdCtx): Promise<Record<string, unknown>> {
  const inline = ctx.flags.get('data');
  if (inline !== undefined) return parseChanges(inline, '--data');
  const target = ctx.positional[0];
  if (!target) {
    throw Object.assign(new Error(`用法：${CONFIG_USAGE}`), { code: 'usage' });
  }
  if (target === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return parseChanges(Buffer.concat(chunks).toString('utf8'), 'stdin');
  }
  let raw: string;
  try {
    raw = await readFile(resolve(target), 'utf8');
  } catch {
    throw Object.assign(new Error(`未找到配置文件：${target}`), { code: 'file_not_found' });
  }
  return parseChanges(raw, target);
}

function parseChanges(raw: string, where: string): Record<string, unknown> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`${where} 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`), {
      code: 'invalid_json',
    });
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw Object.assign(new Error(`${where} 顶层必须是一个对象：{ "<setting>": <value>, … }`), {
      code: 'invalid_json',
    });
  }
  // Accept the ability's own envelope too, so what `config get` prints can be fed straight back.
  const inner = (json as { changes?: unknown }).changes;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner as Record<string, unknown>;
  return json as Record<string, unknown>;
}

/**
 * Apply the changes and report each one: whether it took, what it was, what the site reads back
 * now, and the error when it did not. `ok` is false when any field failed, so a script cannot
 * mistake a partial write for success.
 */
export async function cmdConfigSet(ctx: CmdCtx): Promise<Out> {
  let changes: Record<string, unknown>;
  try {
    changes = await readChanges(ctx);
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return {
      ok: false,
      code: err.code ?? 'usage',
      fix: 'ai',
      message: err.message ?? String(e),
      ...(err.code === 'usage' ? { usage: CONFIG_USAGE } : {}),
    };
  }

  const ids = Object.keys(changes);
  if (!ids.length) {
    return { ok: false, code: 'usage', fix: 'ai', message: `没有要改的配置。用法：${CONFIG_USAGE}` };
  }

  try {
    const c = await client(ctx);
    const res = (await c.updateSiteConfig(changes)) as UpdateConfigResponse;
    const results = res.results ?? {};
    const failed = res.failed ?? Object.keys(results).filter(id => !results[id]?.ok);

    return {
      ok: res.ok === true && failed.length === 0,
      site: c.siteUrl,
      changed: ids.filter(id => results[id]?.ok),
      failed,
      results,
      ...(failed.length
        ? {
            next: `有 ${failed.length} 项没写进去：看 results 里每项的 error。修好值再跑一次 config set，只传这几项即可。`,
          }
        : {}),
    };
  } catch (e) {
    return errorOutput(e);
  }
}
