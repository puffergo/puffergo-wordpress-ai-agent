/**
 * A site's content as one portable folder — what `site export` writes and `site import` reads.
 *
 * Why a content bundle rather than a database dump: the target of a migration is a different WordPress
 * (often a single site, while the trial site is a subsite of a network), and it may already hold the
 * customer's own content. Pages, products, menus, the site profile and the media they use are the things
 * that must arrive; the plugin, the theme and the design tokens are installed by `site setup install` on
 * the target, so they are deliberately NOT in the bundle.
 *
 * Layout:
 *   manifest.json        what this is, where it came from, how many of each
 *   media.json           source URL → file in media/ + sha256 (the upload dedupe key)
 *   media/<sha>.<ext>    the image bytes, only images the source site itself hosted
 *   profile.json         the site profile, media ids replaced by URLs
 *   pages/<nn>-<slug>/page.json    title, slug, type, status, SEO, ordered blocks
 *   products/<key>.json  the product file `products pull` writes, gallery as URLs
 *   menus/header.json    {"target":"header","menu":[…]} — the tree `chrome push` reads, ids stripped
 *   menus/footer.json
 *
 * Media ids never survive: they belong to the source database. Import resolves every URL through the
 * sha256 dedupe and rebuilds the ids on the target.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';

export const BUNDLE_FORMAT = 1;

export interface MediaEntry {
  /** The absolute URL the source site served it from. */
  sourceUrl: string;
  /** The source attachment id, when the bundle learned it (gallery / logo / featured image). */
  sourceId?: number;
  sha256: string;
  /** Path inside the bundle, e.g. `media/<sha256>.jpg`. */
  file: string;
  filename: string;
  mime: string;
  bytes: number;
}

export type MediaIndex = Record<string, MediaEntry>;

export interface BundlePage {
  sourceId: number;
  title: string;
  type: string;
  status: string;
  slug: string;
  /** True for the page the source site serves at `/`. */
  frontPage: boolean;
  /** The plugin's SEO read shape, with `featuredImage` reduced to `featuredImageUrl`. */
  seo: Record<string, unknown> | null;
  /** Blocks in page order, in the plugin's create/update shape (type: prose|static|config|native|image|video). */
  blocks: Array<Record<string, unknown>>;
  /** Post categories (slugs); only posts carry them, pages are filed under none. */
  categories?: string[];
  /**
   * The body exactly as the source stored it (`post_content`), when the export could read it.
   *
   * Preferred over `blocks` on import: the string holds every block with its own attributes — template,
   * data, compiled CSS — so writing it back cannot lose a picture because a block was misread as a
   * different kind. Import rewrites the addresses inside it and writes it as one native block.
   */
  sourceContent?: string;
}

export interface BundleManifest {
  formatVersion: number;
  createdAt: string;
  source: { siteUrl: string; origin: string; title?: string };
  frontPageSlug: string | null;
  counts: {
    pages: number;
    posts: number;
    products: number;
    media: number;
    headerItems: number;
    footerItems: number;
  };
}

/** `<scheme>://<host>` with no trailing slash; throws when the site URL is not absolute. */
export function originOf(siteUrl: string): string {
  return new URL(siteUrl).origin;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every absolute URL on the site's own host, however it is written (html, css, markdown, JSON). */
export function ownUrlPattern(origin: string): RegExp {
  // The host is what identifies "our own" URL: a site configured as http:// still serves absolute links as
  // https://, and only matching the configured scheme silently skipped every one of them.
  const host = escapeRegExp(origin.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, ''));
  // Stops at whitespace, quotes, brackets and backslashes. Inside a block attribute the text is JSON-escaped
  // (`\u0022` for a quote), so the backslash stop is what keeps `…/hero.webp\u0022` from swallowing the
  // escape — without it the URL ends in `\u0022` and no file by that name is ever found.
  return new RegExp(`https?://${host}(?:/[A-Za-z0-9._~!$&()*+,;=:@%/-]*)?`, 'gi');
}

const MEDIA_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'avif', 'ico', 'bmp']);

/** A URL that points at an uploaded file rather than a page. Uploads may have no extension at all. */
export function looksLikeMedia(url: string): boolean {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return false;
  }
  if (/\/wp-content\/uploads\//i.test(path)) return true;
  const ext = extname(path).slice(1).toLowerCase();
  return MEDIA_EXT.has(ext);
}

/** Deep walk: every string in the value, so nested block data and product detail are covered. */
export function mapStrings<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === 'string') return fn(value) as unknown as T;
  if (Array.isArray(value)) return value.map(v => mapStrings(v, fn)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = mapStrings(v, fn);
    return out as T;
  }
  return value;
}

/**
 * Open JSON stored inside a string, for scanning only.
 *
 * A plugin can keep a setting as an option whose value is encoded JSON (`{"showcase":{"hero":…}}`), and in
 * that form every slash is escaped (`https:\/\/host\/…`). Nothing that looks for a URL can see through that,
 * so a picture referenced only from configuration would never be collected — the target would render a
 * source address that 404s. Expanding it costs one parse and changes nothing that gets written.
 */
export function expandEmbeddedJson(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text.startsWith('{') && !text.startsWith('[')) return value;
    try {
      return expandEmbeddedJson(JSON.parse(text) as unknown);
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) return value.map(expandEmbeddedJson);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = expandEmbeddedJson(v);
    return out;
  }
  return value;
}

/** Deep walk: every string, then deduped, of the URLs on the site's own host. */
export function collectOwnUrls(value: unknown, origin: string): string[] {
  const found = new Set<string>();
  const pattern = ownUrlPattern(origin);
  mapStrings(value, s => {
    for (const m of s.matchAll(pattern)) found.add(trimUrl(m[0]));
    return s;
  });
  return [...found];
}

/** URL matches swallow the closing punctuation of prose ("see http://x/a.jpg).") — strip it. */
export function trimUrl(url: string): string {
  return url.replace(/(?:\\u0022|\\u002f|\\)+$/i, '').replace(/[.,;:!?]+$/, '');
}

/** Every own-host image URL used anywhere in the value (uploads path or an image extension). */
export function collectMediaUrls(value: unknown, origin: string): string[] {
  return collectOwnUrls(value, origin).filter(looksLikeMedia);
}

/** Deep walk that rebuilds media ids: `mediaId`, `featuredImage`, `logo_attachment_id`… */
export function mapMediaIds<T>(value: T, idMap: Map<number, number>): T {
  if (Array.isArray(value)) return value.map(v => mapMediaIds(v, idMap)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'number' && isMediaIdKey(k) && idMap.has(v)) out[k] = idMap.get(v);
      else out[k] = mapMediaIds(v, idMap);
    }
    return out as T;
  }
  return value;
}

function isMediaIdKey(key: string): boolean {
  return key === 'mediaId' || key === 'featuredImage' || /_attachment_id$/.test(key);
}

/**
 * Keep an image reference's id in step with its URL, inside configuration the CLI does not otherwise read.
 *
 * Most configuration is carried as it was stored. But a plugin can keep an image in a setting as
 * `{ id, url }` — and often as a JSON *string* holding that object, because the option itself stores encoded
 * JSON. Left alone, the id stays the source's attachment number and the target builds a `srcset` from
 * whatever attachment happens to carry it.
 *
 * A JSON string is opened, visited, and closed again: `rewrite` runs on the decoded form (so a URL written
 * with escaped slashes is rewritten like any other), then the ids are re-pointed from `urlToId`, which is
 * keyed by the TARGET url.
 */
export function syncMediaRefIds<T>(value: T, urlToId: Map<string, number>, rewrite?: <U>(v: U) => U): T {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text.startsWith('{') && !text.startsWith('[')) return value;
    try {
      const parsed = JSON.parse(text) as unknown;
      const decoded = rewrite ? rewrite(parsed) : parsed;
      const next = syncMediaRefIds(decoded, urlToId);
      return JSON.stringify(next) as unknown as T;
    } catch {
      return value; // not JSON after all: leave the string exactly as it was
    }
  }
  if (Array.isArray(value)) return value.map(v => syncMediaRefIds(v, urlToId, rewrite)) as unknown as T;
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) out[k] = syncMediaRefIds(v, urlToId, rewrite);
    // A reference is only a reference when the same object states both halves.
    if (typeof src.id === 'number' && typeof src.url === 'string') {
      const id = urlToId.get(src.url);
      if (id) out.id = id;
    }
    return out as T;
  }
  return value;
}

/**
 * Point everything at the target: the URLs the bundle carries media for become the target's own URLs,
 * and any other same-origin absolute URL (links, canonical, leftovers) changes host. Page links stay
 * absolute rather than becoming paths, so nothing depends on the target's permalink shape.
 */
/** The host part of an origin, e.g. `playground.local`. */
function hostOfOrigin(origin: string): string {
  return origin.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
}

export function rewriteForTarget<T>(
  value: T,
  urlMap: Map<string, string>,
  sourceOrigin: string,
  targetOrigin: string,
): T {
  const host = hostOfOrigin(sourceOrigin);
  const targetHost = hostOfOrigin(targetOrigin);
  // Match the source host under EITHER protocol (a site that moved from http to https carries both), and
  // stop at the end of the address so `/contact/` stays with the page path.
  const prefix = new RegExp(`https?://${escapeRegExp(host)}(?=$|[/?#"\\\\])`, 'gi');
  // The same host inside JSON-escaped attribute text, where every slash is `\u002F` or `\/`.
  const escapedHost = escapeRegExp(host).replace(/\//g, '[\\\\/]');
  const escapedPrefix = new RegExp(
    `https?[:][\\\\/]{2}${escapedHost.replace(/\\\\/g, '(?:\\\\u002F|\\\\u002f|\\\\/|/)')}`,
    'gi',
  );
  return mapStrings(value, s => {
    // Longest URL first would be nicer, but an exact full-string hit is the common case for media.
    const direct = urlMap.get(s);
    if (direct) return direct;
    // A string holding an exact media URL plus other text (an srcset list, inline CSS, markdown alt).
    let out = s;
    for (const [from, to] of urlMap) {
      if (from !== to && out.includes(from)) out = out.split(from).join(to);
    }
    out = out.replace(prefix, targetOrigin);
    return escapedPrefix.test(out) ? out.replace(escapedPrefix, targetOrigin) : out;
  });
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/x-icon': 'ico',
  'image/bmp': 'bmp',
};

/** The extension a saved media file gets: the URL's own, else the mime's. */
export function extensionFor(url: string, mime: string): string {
  const fromUrl = extname(new URL(url).pathname).slice(1).toLowerCase();
  if (MEDIA_EXT.has(fromUrl)) return fromUrl;
  return MIME_EXT[mime.toLowerCase()] ?? 'jpg';
}

/** A URL that survives as a readable file name (uploads may be `photo 1.jpg` or `?v=2`). */
export function fileNameFor(url: string, sha: string, ext: string): string {
  let name = '';
  try {
    name = decodeURIComponent(basename(new URL(url).pathname));
  } catch {
    name = '';
  }
  name = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '');
  if (!name || !MEDIA_EXT.has(extname(name).slice(1).toLowerCase())) name = `${sha.slice(0, 12)}.${ext}`;
  return name;
}

export async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

export function pageDir(bundleDir: string, index: number, slug: string): string {
  return join(bundleDir, 'pages', `${String(index + 1).padStart(2, '0')}-${slug || 'page'}`);
}

/** Posts live beside the pages, numbered the same way (`posts/<nn>-<slug>/post.json`). */
export function postDir(bundleDir: string, index: number, slug: string): string {
  return join(bundleDir, 'posts', `${String(index + 1).padStart(2, '0')}-${slug || 'post'}`);
}

export function bundleExists(dir: string): boolean {
  return existsSync(join(dir, 'manifest.json'));
}
