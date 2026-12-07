/**
 * `puffergo media fetch` — keywords → one stock image per slot → the site's own media library.
 *
 * The AI writing a page knows which picture a section needs ("led video wall stage"), not where to get one.
 * This command turns that into what the page actually uses: an attachment in the site's media library, cropped
 * to the section's shape. Both the Agent and the server run it, so it does one job and answers in one JSON line.
 *
 *   puffergo media fetch --spec spec.json --out ./images [--width 1600] [--height 900] [--site <url>]
 *
 * spec.json is `{ "<slot>": ["keyword", "keyword 2"] }`: each slot tries its keywords in order and keeps the
 * first image it can download. A slot that fails is written to `fetch.json` as `{ "error": "…" }` and does not
 * stop the others — a page with nine of ten pictures is worth more than no page.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { AgentHttpError, type AgentClient, type ImageSearchResult } from './agentClient';
import { client, runWith, errorOutput, CodedError, UsageError, type CmdCtx, type Out } from './siteCmd';

export const MEDIA_USAGE =
  'puffergo media fetch --spec <spec.json> --out <dir> [--width 1600] [--height 900] [--site <url>]';

/** The shape a page section wants; 16:9 unless the caller asks otherwise. */
const DEFAULT_WIDTH = 1600;
const DEFAULT_HEIGHT = 900;

interface Size {
  width: number;
  height: number;
}

/** One slot of the spec: the name the page refers to, and the keywords to try for it, in order. */
interface Slot {
  slot: string;
  keywords: string[];
}

/** One entry of `fetch.json`: the attachment, or why this slot could not get one. */
interface SlotOutcome {
  attachmentId?: number;
  url?: string;
  source?: string;
  keyword?: string;
  error?: string;
}

/**
 * `puffergo media fetch …` — the command the site and the Agent both call. Anything but `fetch` prints the usage
 * line, the way the other groups do.
 *
 * The spec and the flags are read BEFORE connecting: a typo in the file is then a plain usage/format error, not
 * "no site", and the command can be checked without a site being reachable.
 */
export async function cmdMedia(sub: string | undefined, ctx: CmdCtx): Promise<Out> {
  if (sub !== 'fetch') return { ok: false, code: 'usage', message: MEDIA_USAGE };
  const specFile = flagValue(ctx, 'spec');
  const outFlag = flagValue(ctx, 'out');
  let slots: Slot[];
  let size: Size;
  try {
    if (!specFile || !outFlag) throw new UsageError(MEDIA_USAGE);
    size = sizeFrom(ctx);
    slots = await readSpec(resolve(ctx.dir, specFile));
  } catch (e) {
    return errorOutput(e);
  }
  return runWith(client, ctx, c => fetchAll(c, ctx, slots, size, outFlag));
}

async function fetchAll(c: AgentClient, ctx: CmdCtx, slots: Slot[], size: Size, outFlag: string): Promise<Out> {
  const outDir = resolve(ctx.dir, outFlag);
  await mkdir(outDir, { recursive: true });

  // One slot at a time: the site downloads every image itself, and a shared host is how a 20-slot fetch turns
  // into 20 parallel downloads and a timeout. Each slot's failure is caught here, so it never stops the rest.
  const result: Record<string, SlotOutcome> = {};
  const failed: string[] = [];
  let fetched = 0;
  for (const [i, slot] of slots.entries()) {
    const outcome = await fetchSlot(c, slot, size, i + 1);
    result[slot.slot] = outcome;
    if (outcome.error) failed.push(slot.slot);
    else fetched++;
  }

  const file = join(outDir, 'fetch.json');
  await writeFile(file, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  // `ok` stays true while slots failed: the command did its job, wrote every image it could and named the rest in
  // `failed`. Exiting non-zero (which `emit` does for ok:false) would tell the caller to throw that work away.
  return { ok: true, requested: slots.length, fetched, failed, out: relative(ctx.dir, file) };
}

/** One slot: first keyword that both finds an image and gets it into the library wins. */
async function fetchSlot(c: AgentClient, slot: Slot, size: Size, index: number): Promise<SlotOutcome> {
  if (!slot.keywords.length) return { error: 'the slot names no keyword: give it at least one search keyword' };
  const problems: string[] = [];
  for (const keyword of slot.keywords) {
    let found: ImageSearchResult;
    try {
      found = await c.searchImages(keyword, size.width, size.height);
    } catch (e) {
      problems.push(`${keyword}: ${reason(e)}`);
      continue;
    }
    const source =
      typeof found?.url === 'string' && found.url
        ? found.url
        : typeof found?.previewUrl === 'string'
          ? found.previewUrl
          : '';
    if (!source) continue; // nothing for this keyword — not an error, try the next one.
    // picsum 是搜图服务在没拿到关键词结果时给的随机图：图是真的，但和关键词无关。
    // 放到页面上比没有图更糟（买家看到森林配 LED 灯），所以当「没找到」，换下一个关键词。
    if (/^https?:\/\/(picsum\.photos|fastly\.picsum\.photos)\//i.test(source)) {
      problems.push(`${keyword}: only a random placeholder image came back, no keyword match`);
      continue;
    }

    const alt = (found.alt ?? '').trim() || keyword;
    try {
      const saved = await c.sideloadImage({
        previewUrl: croppedUrl(source, size),
        filename: fileNameFor(keyword, slot.slot, index),
        alt,
        ...(found.author?.name ? { authorCredit: found.author.name } : {}),
      });
      if (saved?.success === false || !saved?.attachmentId || !saved?.url)
        throw new CodedError('sideload_failed', saved?.message ?? 'the site did not return an attachment');
      return { attachmentId: saved.attachmentId, url: saved.url, source, keyword };
    } catch (e) {
      // The image was found but the site could not save it: the next keyword may come from a host the site
      // accepts, so keep going; if none works, this reason is what the caller needs to read.
      problems.push(`${keyword}: ${reason(e)}`);
    }
  }
  const named = slot.keywords.map(k => `"${k}"`).join(', ');
  return {
    error: problems.length
      ? `could not get an image for ${named} — ${problems[problems.length - 1]}`
      : `no image found for ${named}`,
  };
}

/**
 * Crop the stock image to the requested shape. Pexels and Unsplash answer `w`/`h`/`fit=crop` as URL parameters
 * (imgix-style); any other host is used as it is — the site's sideload has its own host whitelist, and guessing
 * parameters there would break the download.
 */
function croppedUrl(url: string, size: Size): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const host = u.hostname.toLowerCase();
  if (host === 'images.pexels.com') {
    // The search service hands back `w=940&h=650&dpr=2`: keep the dpr and a 1600 slot downloads 3200,
    // which WordPress then caps at 2560 — one product image came out at 430 KB (measured 2026-12-05).
    // `fm=webp` is the same picture at 1600² for 108 KB instead of 188 KB, and the site stores a .webp.
    u.searchParams.delete('dpr');
    u.searchParams.set('auto', 'compress');
    u.searchParams.set('cs', 'tinysrgb');
    u.searchParams.set('fm', 'webp');
    u.searchParams.set('w', String(size.width));
    u.searchParams.set('h', String(size.height));
    u.searchParams.set('fit', 'crop');
  } else if (host === 'images.unsplash.com') {
    // `auto=format` needs an Accept header and download_url sends none, so ask for webp outright.
    u.searchParams.set('fm', 'webp');
    u.searchParams.delete('dpr');
    u.searchParams.set('w', String(size.width));
    u.searchParams.set('h', String(size.height));
    u.searchParams.set('fit', 'crop');
  } else {
    return url;
  }
  return u.toString();
}

/**
 * A media-library filename the plugin accepts: 2–60 characters of lowercase letters, digits and hyphens, starting
 * and ending with a letter or digit. A keyword in another alphabet falls back to the slot name, then to the slot
 * number, so the slot still lands in the library.
 */
function fileNameFor(keyword: string, slot: string, index: number): string {
  const slug = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60)
      .replace(/-+$/g, '');
  const base = slug(keyword) || slug(slot);
  return base.length >= 2 ? base : `image-${index}`;
}

function reason(e: unknown): string {
  if (e instanceof AgentHttpError) {
    const body = e.body as { message?: string; code?: string } | undefined;
    return body?.message ?? body?.code ?? `HTTP ${e.status}`;
  }
  return e instanceof Error ? e.message : String(e);
}

/** A flag that takes a value: a bare `--out` (parsed as `"true"`) is the same as no value at all. */
function flagValue(ctx: CmdCtx, name: string): string | undefined {
  const v = ctx.flags.get(name);
  return v && v !== 'true' ? v : undefined;
}

function sizeFrom(ctx: CmdCtx): Size {
  const read = (name: string, fallback: number): number => {
    const raw = flagValue(ctx, name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 10000) throw new UsageError(MEDIA_USAGE);
    return n;
  };
  return { width: read('width', DEFAULT_WIDTH), height: read('height', DEFAULT_HEIGHT) };
}

async function readSpec(file: string): Promise<Slot[]> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    throw new CodedError(
      'file_not_found',
      `No readable spec at ${file}. It is a JSON object: { "<slot>": ["keyword", …] }.`,
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new CodedError('format', `${file} is not valid JSON. Give it { "<slot>": ["keyword", …] }.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new CodedError('format', `${file} must be a JSON object: { "<slot>": ["keyword", …] }.`);
  const slots = Object.entries(data as Record<string, unknown>).map(([slot, value]): Slot => {
    const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
    return {
      slot,
      keywords: list
        .filter((k): k is string => typeof k === 'string')
        .map(k => k.trim())
        .filter(Boolean),
    };
  });
  if (!slots.length) throw new CodedError('format', `${file} names no slot: give it { "<slot>": ["keyword", …] }.`);
  return slots;
}
