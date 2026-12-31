/**
 * `puffergo site import <bundle-dir>` — build one site's content on another (empty) site.
 *
 * This is the write half of a move. It uploads the bundle's images first (sha256-deduped, so a second run
 * reuses what the first uploaded), then writes the profile, the products, the pages and the menus, and
 * finally points WordPress's front page at the imported home page. Nothing is generated: the copy is the
 * copy, byte for byte.
 *
 * It prepares the target itself first (`ensureImportReady`): installs PufferGo when the site is still a
 * bare WordPress, switches a stock theme to GeneratePress, generates the design tokens, and installs Rank
 * Math / FluentSMTP — SEO has to be there *before* the import writes SEO titles and descriptions, or they
 * are dropped. A site running someone else's theme keeps it: that is someone's design, not a blank slate.
 *
 * Re-running is safe: pages are matched by slug and updated in place, products by key, categories by
 * slug, menu items are recreated only when the target menu is empty.
 */

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PRODUCT_TYPE } from './agentClient';
import { readUploadsCache, writeUploadsCache } from './productFiles';
import {
  BUNDLE_FORMAT,
  mapMediaIds,
  mapStrings,
  originOf,
  readJson,
  rewriteForTarget,
  syncMediaRefIds,
  type BundleManifest,
  type BundlePage,
  type MediaIndex,
} from './siteBundle';
import { client, CodedError, errorOutput, runWith, type CmdCtx, type Out } from './siteCmd';
import { resolveSite } from './site';
import { ensureImportReady } from './siteSetupCmd';
import type { ContentBlock } from './productTypes';
import { PRODUCT_CAT_REST_BASE, syncCategories } from './categories';
import { resolveUpload } from './uploadImage';
import { bindCode, fetchBundleByCode } from './transferBundle';
import { fetchAiCredits } from './accountQuota';
import { verifyPageImages } from './siteVerify';

interface FoundItem {
  id: number;
  slug: string;
  title: string;
  status: string;
  baseModified: string;
  link?: string;
  permalink?: string;
}

interface SeoShape {
  slug?: string;
  seoTitle?: string;
  seoDescription?: string;
  focusKeyword?: string;
  keywords?: string[];
  featuredImageUrl?: string;
  [k: string]: unknown;
}

/** WordPress's own pages on a fresh install: not the customer's, so they never block an import. */
const IGNORABLE_SLUGS = new Set(['sample-page', 'privacy-policy', 'blog']);

export async function cmdSiteImport(ctx: CmdCtx): Promise<Out> {
  const arg = ctx.positional[0];
  const code = (ctx.flags.get('code') || '').trim();
  if (!arg && !code)
    return {
      ok: false,
      code: 'usage',
      fix: 'ai',
      message:
        'usage: puffergo site import <bundle-dir> [--force] [--site <url>] | puffergo site import --code <授权码> [--site <url>]',
    };

  // 环境自举必须在连 client 之前：client 一上来就要读插件的能力表（loadSiteSchema），
  // 目标站还是空的 WordPress 时，这一步就已经失败了。客户要求搬站，就等于同意把搬站
  // 必需的插件装上——所以这里直接补，不用再去问一遍，也不该让 Prompt 去交代。
  const targetSite = await resolveSite(ctx.dir, ctx.flags.get('site'));
  const domain = new URL(targetSite.config.siteUrl).host;
  const restAuthEarly = `Basic ${Buffer.from(`${targetSite.config.username}:${targetSite.config.appPassword}`).toString('base64')}`;

  const targetRoute = (type: string) => (type === 'post' ? 'posts' : 'pages');

  /**
   * Whether the target's copy of this item is block content.
   *
   * WordPress only treats a body as blocks when it starts with a block comment; anything else — classic
   * editor, hand-pasted HTML — is refused by the block API with "made with the classic editor". Checking
   * first is what lets such an item still be moved instead of failing the whole run.
   */
  const targetBodyIsBlocks = async (type: string, id: number): Promise<boolean> => {
    try {
      const res = await fetch(
        `${targetSite.config.siteUrl.replace(/\/+$/, '')}/wp-json/wp/v2/${targetRoute(type)}/${id}?context=edit&_fields=content`,
        { headers: { Authorization: restAuthEarly }, signal: AbortSignal.timeout(30_000) },
      );
      if (!res.ok) return true;
      const body = (await res.json()) as { content?: { raw?: unknown } };
      return typeof body?.content?.raw === 'string' ? body.content.raw.trimStart().startsWith('<!-- wp:') : true;
    } catch {
      return true;
    }
  };

  /** Writes a body through WordPress's own endpoint: the only route into a classic-editor item. */
  const writeBodyDirect = async (type: string, id: number, content: string): Promise<boolean> => {
    try {
      const res = await fetch(
        `${targetSite.config.siteUrl.replace(/\/+$/, '')}/wp-json/wp/v2/${targetRoute(type)}/${id}`,
        {
          method: 'POST',
          headers: { Authorization: restAuthEarly, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content }),
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  };

  // 先绑定：服务端顺手确认目标是能打开的 WordPress，并把域名锁在码上。
  // 领账号 Key 时要拿这个域名去对，所以必须排在补环境之前。
  if (code) {
    try {
      await bindCode(code, targetSite.config.siteUrl, ctx.flags.get('api'));
    } catch (e) {
      return errorOutput(e);
    }
  }

  const envReady = await ensureImportReady(ctx, targetSite.config, code ? { code, domain } : {});
  if (!envReady.ok)
    return {
      ok: false,
      code: envReady.code,
      fix: envReady.fix,
      message: envReady.message,
      ...(envReady.actions ? { actions: envReady.actions } : {}),
    };

  const credits = await fetchAiCredits(targetSite.config.siteUrl, targetSite.config);
  if (credits && credits.connected === false)
    return {
      ok: false,
      code: 'site_not_connected',
      fix: 'user',
      message: envReady.accountNote
        ? `${envReady.accountNote}组件编译需要账号，连上再重跑这条命令。`
        : '目标站的 PufferGo 插件装好了，但还没连 PufferGo 账号（组件编译会 401）。到目标站后台 PufferGo → 连接账号，连上再重跑这条命令。',
      ...(envReady.actions ? { actions: envReady.actions } : {}),
    };

  return runWith(client, ctx, async c => {
    // 有码就从服务端取包：源站凭据在我们这边，客户电脑上只拿到内容。
    const bundleDir = code
      ? (await fetchBundleByCode(code, c.siteUrl, ctx.flags.get('api'))).dir
      : resolve(ctx.dir, arg);
    const force = ctx.flags.get('force') === 'true';

    let manifest: BundleManifest;
    try {
      manifest = await readJson<BundleManifest>(join(bundleDir, 'manifest.json'));
    } catch {
      throw new CodedError(
        'bundle_missing',
        `${bundleDir} 不是内容包（没有 manifest.json）。先运行 puffergo site export。`,
        'user',
      );
    }
    if (manifest.formatVersion !== BUNDLE_FORMAT) {
      throw new CodedError(
        'bundle_version',
        `这个内容包是格式 ${manifest.formatVersion}，本 CLI 只认 ${BUNDLE_FORMAT}。导出端和导入端的 puffergo 版本要一致。`,
        'user',
      );
    }
    const targetOrigin = originOf(c.siteUrl);
    const sourceOrigin = manifest.source.origin;
    const warnings: string[] = [];

    // The shell the content will be rendered in. Nothing breaks loudly when it differs — the pages just
    // come out with the wrong type scale, wrong colours or a feature missing — so it is said up front.
    // 读的是刚自举完的真实状态：插件和主题已经在上面补过了，这里只剩「补不了」的那几种。
    const shell = envReady.probe;
    if (!shell.seo)
      warnings.push('目标站还没有 SEO 插件（Rank Math / Yoast），产品和页面的 SEO 标题、描述会写不进去。');
    if (shell.design === 'missing')
      warnings.push('目标站还没生成设计令牌（配色/字体），页面会掉色。让 AI 跑一次 puffergo site setup install。');
    if (shell.siteReadiness?.stage === 'sample_imported')
      warnings.push(
        '目标站导入过样板数据（演示页 / 演示产品）。它们会和搬过来的内容混在一起——先到 wp-admin → PufferGo → 样板数据 里删掉，再导入。',
      );
    const theme = shell.theme ?? '';
    if (theme && !/^(generatepress|puffergo|twentytwenty)/.test(theme))
      warnings.push(
        `目标站跑的是主题「${theme}」，不是 PufferGo 的页面壳（GeneratePress）；标题字号、间距、页头页脚会按那个主题来。`,
      );

    // ---- what the target already holds -------------------------------------------------------
    const existingPages = (await c.findPosts<{ items?: FoundItem[] }>({ type: 'page' })).items ?? [];
    const pageBySlug = new Map(existingPages.map(p => [p.slug, p]));
    const bundlePages = await readEntries(join(bundleDir, 'pages'), 'page.json');
    const bundlePosts = await readEntries(join(bundleDir, 'posts'), 'post.json');
    const existingPosts = (await c.findPosts<{ items?: FoundItem[] }>({ type: 'post' })).items ?? [];
    const bundleSlugs = new Set(bundlePages.map(p => p.slug));
    const occupied = existingPages.filter(p => !IGNORABLE_SLUGS.has(p.slug) && !bundleSlugs.has(p.slug));
    if (occupied.length && !force) {
      return {
        ok: false,
        code: 'target_not_empty',
        fix: 'user',
        message: `目标站已经有 ${occupied.length} 个不属于这个内容包的页面（${occupied
          .slice(0, 5)
          .map(p => p.slug)
          .join(
            '、',
          )}${occupied.length > 5 ? '…' : ''}）。导入会覆盖同名页面、并接管首页；确认是空站再跑，或加 --force。`,
        pages: occupied.map(p => ({ slug: p.slug, title: p.title, status: p.status })),
      };
    }

    // ---- component schema drift -------------------------------------------------------------
    // 源站的组件可能比目标站新或旧。多出来的字段会被目标站整页拒收，所以写之前先按
    // 目标站的 configSchema 把不认识的字段去掉，并在 warnings 里点名——不静默丢数据。
    let componentSlugs: Map<string, string> | null = null;
    const schemaCache = new Map<string, Record<string, unknown> | null>();
    const schemaFor = async (component: string): Promise<Record<string, unknown> | null> => {
      if (schemaCache.has(component)) return schemaCache.get(component)!;
      if (!componentSlugs) {
        const list = await c
          .listComponents<Array<{ id?: string; slug?: string }>>()
          .catch(() => [] as Array<{ id?: string; slug?: string }>);
        componentSlugs = new Map();
        for (const item of list) {
          if (item?.id && item?.slug) componentSlugs.set(String(item.id), String(item.slug));
        }
      }
      const slug = componentSlugs.get(component) ?? component;
      const compiled = await c.compiledComponent<{ configSchema?: Record<string, unknown> }>(slug).catch(() => null);
      const schema = compiled?.configSchema ?? null;
      schemaCache.set(component, schema);
      return schema;
    };

    // ---- media: upload first, so every URL can be rewritten before it is written --------------
    const mediaIndex = await readJson<MediaIndex>(join(bundleDir, 'media.json')).catch(() => ({}) as MediaIndex);
    // The remembered sha → media id map is how a second run avoids re-uploading; a remembered id can also be
    // stale (an attachment deleted on the target), and trusting it would write images that point at nothing.
    // So each remembered id is checked against the site first, and only the live ones stay in the cache.
    const cache = await readUploadsCache(ctx.dir, c.siteUrl);
    for (const [sha, entry] of Object.entries(cache)) {
      try {
        const item = await c.mediaItem<{ id?: number; source_url?: string }>(entry.mediaId);
        if (!item?.source_url) delete cache[sha];
      } catch {
        delete cache[sha];
      }
    }
    const urlMap = new Map<string, string>();
    const idMap = new Map<number, number>();
    const urlToId = new Map<string, number>();
    let uploaded = 0;
    let reused = 0;
    for (const entry of Object.values(mediaIndex)) {
      const abs = join(bundleDir, entry.file);
      if (!existsSync(abs)) {
        warnings.push(`内容包里缺文件：${entry.file}（原图 ${entry.sourceUrl}）`);
        continue;
      }
      try {
        const up = await resolveUpload(c, cache, abs, entry.filename);
        if (up.reused) reused++;
        else uploaded++;
        urlMap.set(entry.sourceUrl, up.url);
        urlToId.set(up.url, up.mediaId);
        if (entry.sourceId) idMap.set(entry.sourceId, up.mediaId);
      } catch (e) {
        warnings.push(`图传不上去：${entry.filename}（${e instanceof Error ? e.message : String(e)}）`);
      }
    }
    await writeUploadsCache(ctx.dir, c.siteUrl, cache);

    const rewrite = <T>(value: T): T => rewriteForTarget(mapMediaIds(value, idMap), urlMap, sourceOrigin, targetOrigin);

    // ---- profile -----------------------------------------------------------------------------
    const profile = (await readJson<Record<string, unknown>>(join(bundleDir, 'profile.json')).catch(
      () => null,
    )) as Record<string, unknown> | null;
    const identity = (profile?.identity ?? {}) as Record<string, unknown>;
    let profileSaved = false;
    if (profile && Object.keys(profile).length) {
      const profileOut = rewrite(profile);
      // The profile's logo is a URL plus an attachment id; the URL came across, the id has to be the
      // target's own upload or the plugin falls back to its generic mark.
      const assetsOut = (profileOut.assets ?? {}) as Record<string, unknown>;
      for (const [urlKey, idKey] of [
        ['logo_url', 'logo_attachment_id'],
        ['footer_logo_url', 'footer_logo_attachment_id'],
      ] as const) {
        const url = typeof assetsOut[urlKey] === 'string' ? (assetsOut[urlKey] as string) : '';
        const id = url ? urlToId.get(url) : undefined;
        if (id) assetsOut[idKey] = id;
      }
      profileOut.assets = assetsOut;
      await c.updateSiteProfile(profileOut, 'replace');
      profileSaved = true;
    }

    // ---- the site's plugin configuration, whole -----------------------------------------------
    // Which template each layout uses, each template's colours, the archive URL prefixes, the module
    // switches, Rank Math's own settings — carried as one opaque JSON and written by the plugin that owns
    // it. Applied BEFORE the content: a page's address is derived from the archive slug and the module
    // switches, so the other order would mint every product link against the target's default prefixes.
    let configReport: Record<string, unknown> | null = null;
    const bundledConfig = (await readJson<{ providers?: Record<string, unknown> }>(
      join(bundleDir, 'config.json'),
    ).catch(() => null)) as { providers?: Record<string, unknown> } | null;
    if (bundledConfig?.providers && Object.keys(bundledConfig.providers).length) {
      // Configuration is opaque, but its URLs and image ids are not: rewrite the one, re-point the other.
      // `rewrite` is handed down so that a value stored as a JSON *string* is opened first — an escaped
      // `https:\/\/host\/…` inside it would otherwise never match the plain-URL rewrite.
      const providers = syncMediaRefIds(bundledConfig.providers, urlToId, rewrite);
      try {
        const res = await fetch(`${targetOrigin}/wp-json/puffergo/v1/site-config`, {
          method: 'POST',
          headers: { Authorization: restAuthEarly, 'Content-Type': 'application/json' },
          body: JSON.stringify({ providers }),
        });
        if (res.ok) {
          const body = (await res.json().catch(() => ({}))) as {
            applied?: Record<string, string[]>;
            skipped?: Array<{ name?: string; reason?: string }>;
            failed?: Array<{ name?: string }>;
          };
          configReport = {
            applied: Object.fromEntries(
              Object.entries(body.applied ?? {}).map(([provider, names]) => [provider, names.length]),
            ),
            ...(body.skipped?.length ? { skipped: body.skipped.map(s => `${s.name}（${s.reason ?? '—'}）`) } : {}),
            ...(body.failed?.length ? { failed: body.failed.map(f => f.name) } : {}),
          };
          if (body.failed?.length)
            warnings.push(`有 ${body.failed.length} 项站点配置没写进去：${body.failed.map(f => f.name).join('、')}`);
        } else if (res.status === 404) {
          warnings.push(
            '目标站插件版本太旧，没有站点配置接口：页头、页脚、归档页会用目标站的默认模板，外观和源站不一样。把目标站插件升到最新版后重导。',
          );
        } else {
          warnings.push(`站点配置没写进去（HTTP ${res.status}）：页头页脚会用目标站的默认模板。`);
        }
      } catch (e) {
        warnings.push(`站点配置没写进去：${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      warnings.push(
        '这个内容包没有站点配置（config.json）：页头、页脚、归档页会用目标站的默认模板。用新版插件重新导出一次。',
      );
    }

    // ---- article categories ------------------------------------------------------------------
    // The same file shape as `products categories push`, for the post type's own taxonomy.
    const postCategoriesFile = join(bundleDir, 'posts', 'categories.json');
    if (existsSync(postCategoriesFile)) {
      try {
        const tree = await readJson<unknown>(postCategoriesFile);
        const res = await syncCategories(c, {
          tree,
          restBase: 'categories',
          file: 'posts/categories.json',
          push: true,
          editLive: false,
          editLiveHint: 'posts categories',
        });
        if (!res.ok)
          warnings.push(`文章分类没全建好：${JSON.stringify(res.errors ?? res.message ?? '').slice(0, 300)}`);
      } catch (e) {
        warnings.push(`文章分类没建：${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // ---- product categories ------------------------------------------------------------------
    // Before the products: a product filed under a category the target does not have is refused outright.
    let categoriesCreated: unknown[] = [];
    const categoriesFile = join(bundleDir, 'products', 'categories.json');
    if (existsSync(categoriesFile)) {
      try {
        const rawTree = await readJson<unknown>(categoriesFile);
        // The push file is {"categories":[…]} — the shape `products categories push` reads.
        const tree = Array.isArray(rawTree) ? { categories: rawTree } : rawTree;
        const res = await syncCategories(c, {
          tree,
          restBase: PRODUCT_CAT_REST_BASE,
          file: 'products/categories.json',
          push: true,
          editLive: false,
          editLiveHint: 'products categories',
        });
        categoriesCreated = Array.isArray(res.changes) ? res.changes : [];
        if (!res.ok)
          warnings.push(`产品分类没全建好：${JSON.stringify(res.errors ?? res.message ?? '').slice(0, 300)}`);
      } catch (e) {
        warnings.push(`产品分类没建：${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // ---- the other content types' categories -------------------------------------------------
    // Same reason as the product ones: an item filed under a term the target lacks is refused. The file is
    // named after the term base the plugin reported, so the taxonomy is never guessed from the type name.
    const termsDir = join(bundleDir, 'terms');
    if (existsSync(termsDir)) {
      for (const file of (await readdir(termsDir)).sort()) {
        if (!file.endsWith('.json')) continue;
        const restBase = file.replace(/\.json$/, '');
        try {
          const rawTree = await readJson<unknown>(join(termsDir, file));
          const tree = Array.isArray(rawTree) ? { categories: rawTree } : rawTree;
          const res = await syncCategories(c, {
            tree,
            restBase,
            file: `terms/${file}`,
            push: true,
            editLive: false,
            editLiveHint: 'site import',
          });
          if (!res.ok)
            warnings.push(
              `词条没全建好（${restBase}）：${JSON.stringify(res.errors ?? res.message ?? '').slice(0, 300)}`,
            );
        } catch (e) {
          warnings.push(`词条没建（${restBase}）：${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }

    // ---- products ----------------------------------------------------------------------------
    const productDir = join(bundleDir, 'products');
    const productFiles = existsSync(productDir)
      ? (await readdir(productDir)).filter(f => f.endsWith('.json') && f !== 'categories.json')
      : [];
    const products: Array<Record<string, unknown>> = [];
    /** key → the product's stored detail body; written after the product exists. */
    const productDetails = new Map<string, string>();
    /** key → the product's cover picture (source URL); becomes the target attachment after the product exists. */
    const productCovers = new Map<string, string>();
    const productPaths: Array<{ key: string; sourceLink: string }> = [];
    for (const file of productFiles) {
      const product = await readJson<Record<string, unknown>>(join(productDir, file));
      const copy = rewrite(product);
      if (!copy.key && copy.slug) copy.key = String(copy.slug);
      const derived = deriveSeo(copy);
      if (derived) {
        copy.seo = derived;
        warnings.push(
          `产品「${String(copy.title)}」在源站没有 SEO 标题/描述，目标站不填就建不了，已按标题与摘要补上——请人工复核。`,
        );
      }
      if (typeof copy.link === 'string') productPaths.push({ key: String(copy.key ?? ''), sourceLink: copy.link });
      delete copy.link;
      delete copy.editUrl;
      // A gallery ref is an attachment: send the id the upload produced, not a URL that may not resolve.
      if (Array.isArray(copy.gallery)) {
        copy.gallery = (copy.gallery as Array<Record<string, unknown>>).map(ref => {
          const url = typeof ref.url === 'string' ? ref.url : '';
          const id = urlToId.get(url);
          return { ...(id ? { mediaId: id } : {}), ...(url ? { url } : {}), alt: ref.alt ?? '' };
        });
      }
      // The detail body travels as its stored string and is written through WordPress's own content endpoint,
      // after the product exists (see below). It is post_content like any other body, so it needs no
      // re-interpretation — only its addresses rewritten.
      // Kept on the copy: it is read again below, after the product exists. Deleting it here made the write
      // silently find nothing and leave every product detail empty.
      if (typeof copy.detailSource === 'string' && copy.detailSource.trim()) {
        productDetails.set(String(copy.key ?? copy.slug ?? ''), copy.detailSource);
      }
      delete copy.detailSource; // travels through productDetails, not through the product payload
      // The cover picture travels the same way: a URL in the bundle, an attachment on the target. It is
      // written after the product exists, through the same core endpoint that sets the slug.
      if (typeof copy.featuredImageSource === 'string' && copy.featuredImageSource) {
        productCovers.set(String(copy.key ?? copy.slug ?? ''), copy.featuredImageSource);
      }
      delete copy.featuredImageSource;
      // The block-shaped detail would go through the plugin's block API, which refuses a product body that is
      // not block content. The raw string above is the same body, so it is the one that travels.
      if ('detail' in copy) delete copy.detail;
      delete copy.id;
      delete copy.baseModified;
      // Upserting a product that already exists needs its baseModified (otherwise the plugin refuses: it will
      // not overwrite a product behind the customer's back). Find it by key and update that one in place.
      if (copy.key) {
        try {
          const hit = (await c.findPosts<{ items?: FoundItem[] }>({ type: PRODUCT_TYPE, key: String(copy.key) }))
            .items?.[0];
          if (hit) {
            copy.id = hit.id;
            copy.baseModified = hit.baseModified;
          }
        } catch {
          /* no match found: a straight create */
        }
      }
      products.push(copy);
    }
    const productResults: Array<{ key: string; ok: boolean; id?: number | null; errors?: unknown[] }> = [];
    if (products.length) {
      // upsert-products answers with the per-product list itself (not wrapped in {results}).
      const res = await c.upsert<
        | Array<{ key: string | null; id: number | null; ok?: boolean; errors?: unknown[]; warnings?: unknown[] }>
        | {
            ok?: boolean;
            results?: Array<{
              key: string | null;
              id: number | null;
              ok?: boolean;
              errors?: unknown[];
              warnings?: unknown[];
            }>;
          }
      >(products);
      const list = Array.isArray(res) ? res : (res.results ?? []);
      for (const r of list) {
        productResults.push({
          key: String(r.key ?? ''),
          ok: r.ok !== false && !(r.errors ?? []).length,
          id: r.id,
          errors: r.errors,
        });
      }
      // The product API files a new product under its title, not the key the bundle kept; menus and every
      // in-page link use that key, so the address is set here, after the product exists.
      for (const product of products) {
        const id = productResults.find(r => r.key === String(product.key ?? '') && r.ok)?.id;
        const detail = productDetails.get(String(product.key ?? product.slug ?? '')) ?? '';
        if (id && detail) {
          // Written through the plugin's own ability, never through `/wp/v2/…`: on a multisite the write goes
          // through kses, which re-escapes a block's CSS (`>` becomes `&gt;`) and quietly breaks the layout.
          // The plugin drops kses for its own endpoints; the core REST one has no such protection.
          try {
            const fresh = await c.getBlockContents<{ baseModified?: string }>(id).catch(() => null);
            const baseModified = fresh?.baseModified;
            if (!baseModified) throw new Error('读不到产品的修改时间');
            await c.updateBody({
              id,
              baseModified,
              blocks: splitBlockSource(rewriteForTarget(detail, urlMap, sourceOrigin, targetOrigin)).map(raw => ({
                type: 'native',
                raw,
              })) as unknown as ContentBlock[],
            });
          } catch (e) {
            warnings.push(
              `产品「${String(product.title)}」的详情正文没写进去：${e instanceof Error ? e.message : String(e)}`,
            );
          }
        }
        const slug = typeof product.slug === 'string' ? product.slug : '';
        if (!slug || !id) continue;
        // The cover picture and the address are set in one call: core REST takes `featured_media` for any post
        // type, and the product file carries the picture as a URL we uploaded a moment ago.
        const coverUrl = productCovers.get(String(product.key ?? ''));
        const coverId = coverUrl ? urlToId.get(coverUrl) : undefined;
        try {
          const res = await fetch(
            `${targetSite.config.siteUrl.replace(/\/+$/, '')}/wp-json/wp/v2/${PRODUCT_TYPE}/${id}`,
            {
              method: 'POST',
              headers: { Authorization: restAuthEarly, 'Content-Type': 'application/json' },
              body: JSON.stringify({ slug, ...(coverId ? { featured_media: coverId } : {}) }),
            },
          );
          if (coverUrl && !coverId) warnings.push(`产品「${String(product.title)}」的封面图没上传成功，卡片会没有图。`);
          else if (coverId && !res.ok) warnings.push(`产品「${String(product.title)}」的封面图没设上。`);
        } catch {
          warnings.push(`产品「${String(product.title)}」的地址没设成 ${slug}。`);
        }
      }
      if (!list.length) warnings.push('产品没写进去：插件没有返回结果。');
      const failed = productResults.filter(r => !r.ok);
      if (failed.length) warnings.push(`${failed.length} 个产品没写进去，看 products[].errors。`);
    }

    // A product's address on the target may differ (WordPress titles it from the product name); every link
    // that pointed at the old address has to follow it, or the menus and in-page links 404.
    const productPathMap = new Map<string, string>();
    for (const result of productResults) {
      if (!result.id) continue;
      const source = productPaths.find(p => p.key === result.key);
      if (!source) continue;
      try {
        const fresh = await c.getProduct<{ link?: string }>(result.id);
        if (fresh.link) productPathMap.set(new URL(source.sourceLink).pathname, fresh.link);
      } catch {
        /* the product is in; a missing link costs one rewrite, not the import */
      }
    }

    // ---- pages and posts ---------------------------------------------------------------------
    const importedIds = new Map<string, number>();
    const importEntries = async (
      entries: BundlePage[],
      existing: FoundItem[],
      kind: 'page' | 'post',
    ): Promise<Array<{ slug: string; id: number; action: string; blocks: number; link?: string }>> => {
      const bySlug = new Map(existing.map(item => [item.slug, item]));
      const results: Array<{ slug: string; id: number; action: string; blocks: number; link?: string }> = [];
      for (const entry of entries) {
        // The body as the source stored it wins whenever the bundle carries it: every block keeps its own
        // attributes (template, data, compiled CSS), so a byte-level copy cannot lose a picture or a colour.
        // Only addresses inside the string are rewritten — source domain → target domain, source upload URLs
        // → the uploads this run just made. Nothing here decides what kind of block it is.
        const sourceContent = typeof entry.sourceContent === 'string' ? entry.sourceContent : '';
        const blocks = sourceContent
          ? (splitBlockSource(sourceContent).map(raw => ({
              type: 'native',
              raw: rewriteForTarget(raw, urlMap, sourceOrigin, targetOrigin),
            })) as unknown as ContentBlock[])
          : (rewriteWithPaths(rewrite(entry.blocks), productPathMap, targetOrigin) as unknown as ContentBlock[]);
        for (const block of blocks as Array<Record<string, unknown>>) {
          const component = typeof block.component === 'string' ? block.component : '';
          if (!component || !block.data || typeof block.data !== 'object') continue;
          const schema = await schemaFor(component);
          if (!schema) continue;
          const { value, dropped } = sanitizeComponentData(schema, block.data);
          if (dropped.length) {
            warnings.push(`${entry.slug} 的组件 ${component} 去掉了目标站不认识的字段：${dropped.join('、')}`);
            block.data = value;
          }
        }

        // The SEO read points at the SOURCE's featured image; `urlToId` is keyed by the TARGET's addresses,
        // because that is what this run just uploaded. Rewrite first, or the lookup never matches and the
        // item silently arrives without its picture (Rank Math's article schema has no image either).
        const seoRewritten = rewrite(entry.seo);
        const seo = seoInput(seoRewritten, urlToId);
        // `slug` is a core field (the item's address); the rest need an SEO plugin, and a target without one
        // must still keep every address the bundle promises — menus and in-page links point at them.
        const seoCore = seoInput(seoRewritten, urlToId, { coreOnly: true });
        const categories = entry.categories?.length ? { categories: entry.categories } : {};
        const hit = bySlug.get(entry.slug);
        // An existing item whose body is not block content (written before this move, or by the classic
        // editor) cannot be updated through the block API. Its body is written through WordPress's own
        // endpoint instead, below, where the raw source is available.
        if (hit && sourceContent && !(await targetBodyIsBlocks(entry.type || kind, hit.id))) {
          const ok = await writeBodyDirect(
            entry.type || kind,
            hit.id,
            rewriteForTarget(sourceContent, urlMap, sourceOrigin, targetOrigin),
          );
          results.push({
            slug: entry.slug,
            id: hit.id,
            action: ok ? 'body-rewritten' : 'body-failed',
            blocks: splitBlockSource(sourceContent).length,
            link: hit.link,
          });
          if (!ok) warnings.push(`${entry.title} 的正文没写进去（${entry.type || kind} ${hit.id}）。`);
          importedIds.set(entry.slug, hit.id);
          continue;
        }
        if (!hit) {
          const create = (withSeo: boolean) =>
            c.createPost<{ id: number; baseModified: string; link?: string; status?: string }>({
              type: entry.type || kind,
              title: entry.title,
              blocks,
              ...categories,
              ...(withSeo ? seo : {}),
            });
          let created: { id: number; baseModified: string; link?: string; status?: string };
          try {
            created = await create(true);
          } catch (e) {
            // A target with no SEO plugin refuses SEO fields; the item still moves, the SEO is reported.
            if (isNoSeoPlugin(e) && Object.keys(seo).length) {
              warnings.push(`目标站没有 SEO 插件，${entry.slug} 的 SEO 标题/描述没写进去。`);
              created = await c.createPost<{ id: number; baseModified: string; link?: string; status?: string }>({
                type: entry.type || kind,
                title: entry.title,
                blocks,
                ...categories,
                ...seoCore,
              });
            } else {
              throw e;
            }
          }
          const published = await c
            .publishPost<{ link?: string }>({ id: created.id, baseModified: created.baseModified })
            .catch((e: unknown) => {
              warnings.push(
                `${kind === 'page' ? '页面' : '文章'} ${entry.slug} 建好了但没发布：${e instanceof Error ? e.message : String(e)}`,
              );
              return created as unknown as { link?: string };
            });
          importedIds.set(entry.slug, created.id);
          results.push({
            slug: entry.slug,
            id: created.id,
            action: 'created',
            blocks: blocks.length,
            link: published.link ?? created.link,
          });
        } else {
          const body = await c.updateBody<{ baseModified?: string; link?: string }>({
            id: hit.id,
            baseModified: hit.baseModified,
            blocks,
          });
          const after = body.baseModified ?? hit.baseModified;
          if (Object.keys(seo).length) {
            await c.updateSeo({ id: hit.id, baseModified: after, ...seo }).catch(async (e: unknown) => {
              if (isNoSeoPlugin(e) && Object.keys(seoCore).length) {
                await c.updateSeo({ id: hit.id, baseModified: after, ...seoCore }).catch(() => undefined);
                warnings.push(`目标站没有 SEO 插件，${entry.slug} 的 SEO 标题/描述没写进去（地址已保留）。`);
              } else {
                warnings.push(
                  `${kind === 'page' ? '页面' : '文章'} ${entry.slug} 的 SEO 没更新：${e instanceof Error ? e.message : String(e)}`,
                );
              }
            });
          }
          if (Object.keys(categories).length) {
            await c.updateSeo({ id: hit.id, baseModified: after, ...categories }).catch(() => undefined);
          }
          if (hit.status !== 'publish') {
            await c.publishPost({ id: hit.id, baseModified: after }).catch((e: unknown) => {
              warnings.push(
                `${kind === 'page' ? '页面' : '文章'} ${entry.slug} 没发布：${e instanceof Error ? e.message : String(e)}`,
              );
            });
          }
          importedIds.set(entry.slug, hit.id);
          results.push({
            slug: entry.slug,
            id: hit.id,
            action: 'updated',
            blocks: blocks.length,
            link: body.link ?? hit.link,
          });
        }
      }
      return results;
    };

    const pageResults = await importEntries(bundlePages, existingPages, 'page');
    const postResults = bundlePosts.length ? await importEntries(bundlePosts, existingPosts, 'post') : [];
    const importedEntries = [...pageResults, ...postResults];

    // ---- every other content type ------------------------------------------------------------
    // Case studies, solutions, testimonials: one folder per type under content/, the same entry shape as a
    // page. Written the same way, through the same ability — the plugin's own list decided they exist, so
    // nothing here names them.
    const contentResults: Record<string, unknown[]> = {};
    const contentDir = join(bundleDir, 'content');
    if (existsSync(contentDir)) {
      for (const type of (await readdir(contentDir)).sort()) {
        const entries = await readEntries(join(contentDir, type), 'item.json');
        if (!entries.length) continue;
        let existingOfType: FoundItem[] = [];
        try {
          existingOfType = (await c.findPosts<{ items?: FoundItem[] }>({ type })).items ?? [];
        } catch (e) {
          // The target does not know this type at all (module off, or an older plugin): say it, keep going.
          warnings.push(
            `${type} 这类内容没搬：目标站没有这个内容类型（${e instanceof Error ? e.message : String(e)}）。`,
          );
          continue;
        }
        contentResults[type] = await importEntries(entries, existingOfType, 'post');
      }
    }

    // ---- the posts page, before anything that links to it -------------------------------------
    // The header menu points at the blog list, and a menu item resolves by slug when it is written: if the
    // page is not there yet the plugin skips that item and the header silently arrives one link short. So the
    // page is created here, before the menus, and pointed at later.
    const bundledSettings = (await readJson<Record<string, unknown>>(join(bundleDir, 'settings.json')).catch(
      () => null,
    )) as Record<string, unknown> | null;
    const slugToTargetId = (slug: unknown): number | undefined =>
      typeof slug === 'string' && slug ? importedIds.get(slug) : undefined;
    const postsPageId = slugToTargetId(bundledSettings?.postsPageSlug);
    // The posts page is where the blog list lives; a target without one answers 404 on /blog/ and the menu
    // link to it goes nowhere. It is created here when the source had one but the target has none.
    let ensuredPostsPageId = postsPageId;
    if (bundledSettings?.postsPageSlug && !postsPageId) {
      // A page already sitting at that slug is the blog list, not something to duplicate: WordPress would
      // file a second one as "blog-2", and the next run would find it again and add "blog-3".
      const wanted = String(bundledSettings.postsPageSlug);
      try {
        const found = await fetch(
          `${targetOrigin}/wp-json/wp/v2/pages?slug=${encodeURIComponent(wanted)}&status=publish,draft&_fields=id`,
          { headers: { Authorization: restAuthEarly } },
        );
        const existing = (await found.json().catch(() => [])) as Array<{ id?: number }>;
        if (Array.isArray(existing) && existing[0]?.id) {
          ensuredPostsPageId = existing[0].id;
        }
      } catch {
        /* fall through to creating one */
      }
    }
    if (bundledSettings?.postsPageSlug && !ensuredPostsPageId) {
      try {
        const res = await fetch(`${targetOrigin}/wp-json/wp/v2/pages`, {
          method: 'POST',
          headers: { Authorization: restAuthEarly, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Blog', slug: String(bundledSettings.postsPageSlug), status: 'publish' }),
        });
        const created = (await res.json().catch(() => ({}))) as { id?: number };
        if (created?.id) ensuredPostsPageId = created.id;
        else warnings.push('博客列表页没建出来。');
      } catch (e) {
        warnings.push(`博客列表页没建出来：${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // ---- menus -------------------------------------------------------------------------------
    const menus: Array<{ target: 'header' | 'footer'; items: number; changes: number }> = [];
    for (const target of ['header', 'footer'] as const) {
      const file = join(bundleDir, 'menus', `${target}.json`);
      if (!existsSync(file)) continue;
      const parsed = await readJson<{ menu?: unknown[] }>(file);
      const rewritten = rewriteWithPaths(rewrite(parsed.menu ?? []), productPathMap, targetOrigin);
      if (!Array.isArray(rewritten) || !rewritten.length) continue;
      // The bundle's menu items are names and links, not the target's ids. Matching them by title (or by the
      // URL they point at) is what turns a second run into an update instead of a second menu.
      let existingMenu: Array<Record<string, unknown>> = [];
      try {
        const current = await c.getChrome<Record<string, { menu?: Array<Record<string, unknown>> }>>();
        existingMenu = current[target]?.menu ?? [];
      } catch {
        /* an older plugin may not return the tree; creating the items is still the right first move */
      }
      const menu = matchMenuIds(rewritten as Array<Record<string, unknown>>, existingMenu);
      try {
        const res = await c.applyChrome<{ changes?: unknown[] }>(target, menu);
        menus.push({ target, items: menu.length, changes: (res.changes ?? []).length });
      } catch (e) {
        warnings.push(
          `${target === 'header' ? '头部' : '底部'}菜单没写进去：${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    // ---- front page + site title -------------------------------------------------------------
    let site: { frontPageId?: number; showOnFront?: string; title?: string } = {};
    const frontSlug = manifest.frontPageSlug;
    const frontId =
      slugToTargetId(bundledSettings?.frontPageSlug) ?? (frontSlug ? importedIds.get(frontSlug) : undefined);
    // A name someone chose on purpose is not ours to overwrite; only WordPress's placeholder names are.
    const DEFAULT_TITLES = new Set(['', 'My Blog', 'My Site', 'Just another WordPress site', 'WordPress']);
    let keepTargetTitle = false;
    try {
      const current = await fetch(`${targetOrigin}/wp-json/wp/v2/settings?_fields=title`, {
        headers: { Authorization: restAuthEarly },
      }).then(r => r.json() as Promise<{ title?: string }>);
      const currentTitle = (current?.title ?? '').trim();
      const sourceTitle = typeof bundledSettings?.title === 'string' ? bundledSettings.title.trim() : '';
      keepTargetTitle = Boolean(currentTitle) && !DEFAULT_TITLES.has(currentTitle) && currentTitle !== sourceTitle;
    } catch {
      /* unreadable title: fall back to the source's, the old behaviour */
    }
    try {
      site = await c.setSiteOptions({
        // The title a person gave the target wins. Only a target still carrying WordPress's own default name
        // takes the source's — otherwise importing a sample called "playground" would rename a subsite that
        // was deliberately created as "Wall Systems", and every page title would follow it.
        ...(keepTargetTitle
          ? {}
          : typeof bundledSettings?.title === 'string' && bundledSettings.title
            ? { title: bundledSettings.title }
            : typeof identity.brand_name === 'string' && identity.brand_name
              ? { title: identity.brand_name }
              : {}),
        ...(typeof bundledSettings?.description === 'string'
          ? { tagline: bundledSettings.description }
          : typeof identity.slogan === 'string' && identity.slogan
            ? { tagline: identity.slogan }
            : {}),
        ...(frontId ? { frontPageId: frontId } : {}),
        // Arriving on a host whose permalinks were never flushed makes every imported address 404.
        flushRewrite: true,
      });
    } catch (e) {
      if (frontId) {
        warnings.push(
          `首页没设成 ${frontSlug}（id ${frontId}）：目标站插件太旧，没有 set-site-options 能力。把插件升到最新版后重跑，或让客户在 设置 → 阅读 里把首页指到这一页。`,
        );
      }
    }

    // ---- the rest of the site's settings, through WordPress's own endpoint --------------------
    // set-site-options covers title/tagline/front page; the posts page, the permalink shape and the language
    // have no ability of their own, and on a fresh target the "blog" list and every pretty URL depend on
    // them. Excluded here for good: nothing identity or machine (siteurl, home, admin_email) is ever sent.
    const restAuth = `Basic ${Buffer.from(`${targetSite.config.username}:${targetSite.config.appPassword}`).toString('base64')}`;
    const restPatch = async (body: Record<string, unknown>): Promise<boolean> => {
      try {
        const res = await fetch(`${targetOrigin}/wp-json/wp/v2/settings`, {
          method: 'POST',
          headers: { Authorization: restAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) warnings.push(`站点设置没写进去（${res.status}）：${Object.keys(body).join('、')}`);
        return res.ok;
      } catch (e) {
        warnings.push(`站点设置没写进去：${e instanceof Error ? e.message : String(e)}`);
        return false;
      }
    };
    let settingsApplied = false;
    if (bundledSettings) {
      const patch: Record<string, unknown> = {};
      if (ensuredPostsPageId) patch.page_for_posts = ensuredPostsPageId;
      if (typeof bundledSettings.permalink_structure === 'string' && bundledSettings.permalink_structure) {
        patch.permalink_structure = bundledSettings.permalink_structure;
      }
      if (typeof bundledSettings.language === 'string' && bundledSettings.language)
        patch.language = bundledSettings.language;
      if (Object.keys(patch).length) settingsApplied = await restPatch(patch);
    }

    // ---- the design system, whole ------------------------------------------------------------
    // A sample site is approved in certain colours. The scheme list carries its own compiled CSS, so it is
    // written back as it was rather than rebuilt from tokens; a target that has no schemes yet gets all of
    // them, an existing one keeps its own unless it is the same site being updated.
    let designApplied: string | null = null;
    const design = (await readJson<{ data?: Record<string, unknown> }>(join(bundleDir, 'design.json')).catch(
      () => null,
    )) as { data?: Record<string, unknown> } | null;
    if (design?.data && Array.isArray(design.data.schemes) && design.data.schemes.length) {
      try {
        const res = await fetch(`${targetOrigin}/wp-json/puffergo/v1/design-system`, {
          method: 'POST',
          headers: { Authorization: restAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify(design.data),
        });
        const body = (await res.json().catch(() => ({}))) as { success?: boolean; message?: string };
        if (res.ok && body.success !== false) {
          designApplied = String(design.data.activeSchemeId ?? '');
        } else {
          warnings.push(`设计系统没写进去：${body.message ?? res.status}`);
        }
      } catch (e) {
        warnings.push(`设计系统没写进去：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const checks: Array<{ url: string; status: number | string }> = [];
    const answered: Array<{ url: string; html: string }> = [];
    for (const page of importedEntries.slice(0, 60)) {
      if (!page.link) continue;
      try {
        const res = await fetch(page.link, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
        checks.push({ url: page.link, status: res.status });
        // 页面活着还不够：客户第一眼看的是图。能读到的正文顺手拿去做图检，不多发一次请求。
        if (res.status === 200) answered.push({ url: page.link, html: await res.text() });
      } catch (e) {
        checks.push({ url: page.link, status: e instanceof Error ? e.message : 'error' });
      }
    }
    const broken = checks.filter(ch => ch.status !== 200);
    // 图检只读、可重跑：分得清「没传上去」和「主机限流」，别让客户对着一片空白猜。
    const imageCheck = answered.length ? await verifyPageImages(answered, { sourceOrigin }) : null;

    // A shortcode the target does not know renders as its own text. That is how a theme-provided feature
    // (a product grid, a form) announces it did not come along — say it instead of shipping a page with
    // "[pg_product_grid …]" printed on it.
    const orphanShortcodes = new Set<string>();
    try {
      const frontHtml = frontId
        ? await (await fetch(`${targetOrigin}/`, { redirect: 'follow', signal: AbortSignal.timeout(20_000) })).text()
        : '';
      // Only what a visitor reads: styles and scripts carry bracketed tokens of their own ([hidden] is CSS,
      // not a shortcode), so they are removed before looking.
      const frontText = frontHtml
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');
      for (const match of frontText.matchAll(/\[([a-z][a-z0-9_-]{2,})[^\]]{0,160}\]/g)) orphanShortcodes.add(match[1]);
    } catch {
      /* the read-back is advisory; a failed fetch says nothing about the import */
    }

    return {
      ok: true,
      bundle: bundleDir,
      target: c.siteUrl,
      // 环境是这条命令自己补的：客户看到「插件/主题是自动装的」，才明白没有让他去后台点。
      environment: {
        ...(Object.keys(envReady.actions).length ? { prepared: envReady.actions } : {}),
        theme: envReady.probe.theme,
        ...(envReady.siteInit && !envReady.siteInit.ran ? { note: envReady.siteInit.note } : {}),
      },
      pages: pageResults,
      posts: postResults,
      products: productResults,
      ...(Object.keys(contentResults).length ? { content: contentResults } : {}),
      media: { uploaded, reused, skipped: Object.keys(mediaIndex).length - uploaded - reused },
      profileSaved,
      ...(configReport ? { config: configReport } : {}),
      menus,
      site,
      ...(settingsApplied
        ? { settings: { title: site.title, postsPageId, permalinkStructure: bundledSettings?.permalink_structure } }
        : {}),
      ...(designApplied ? { design: { activeSchemeId: designApplied } } : {}),
      checks,
      ...(imageCheck
        ? { images: imageCheck.images, imageHosts: imageCheck.hosts, imageProblems: imageCheck.problems.slice(0, 50) }
        : {}),
      warnings: [
        ...warnings,
        ...(imageCheck ? imageCheck.warnings : []),
        ...(broken.length ? [`有 ${broken.length} 个页面没返回 200：${broken.map(b => b.url).join('、')}`] : []),
        ...(orphanShortcodes.size
          ? [
              `首页上有目标站不认识的短代码：${[...orphanShortcodes].map(s => `[${s}]`).join('、')}。这类功能来自源站的主题/插件，搬站不会带过去——要么在目标站装上同一个主题/插件，要么把这块换成普通区块。`,
            ]
          : []),
      ],
      next: code
        ? `导入完成。打开 ${targetOrigin}/ 核对一遍，没问题再到后台点「确认已搬完」——不点就还能重搬；码 7 天内有效。`
        : frontId
          ? `导入完成。打开 ${targetOrigin}/ 看首页；产品在 ${targetOrigin}/products/。`
          : `导入完成，但首页没设成静态页——检查目标站插件版本后重跑。`,
    };
  });
}

/** 按目标站的组件 schema 收窄 data：只留声明过的字段；数组按 itemSchema 逐行处理。 */
function sanitizeComponentData(
  schema: Record<string, unknown>,
  data: unknown,
  prefix = '',
): { value: unknown; dropped: string[] } {
  const dropped: string[] = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { value: data, dropped };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    const field = schema[key] as Record<string, unknown> | undefined;
    if (!field) {
      dropped.push(prefix + key);
      continue;
    }
    const itemSchema = field.itemSchema as Record<string, unknown> | undefined;
    if (field.type === 'array' && Array.isArray(value) && itemSchema) {
      out[key] = value.map((row, i) => {
        const nested = sanitizeComponentData(itemSchema, row, `${prefix}${key}[${i}].`);
        dropped.push(...nested.dropped);
        return nested.value;
      });
    } else {
      out[key] = value;
    }
  }
  return { value: out, dropped };
}

async function readEntries(dir: string, file: string): Promise<BundlePage[]> {
  if (!existsSync(dir)) return [];
  const entries = (await readdir(dir, { withFileTypes: true }))
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();
  const pages: BundlePage[] = [];
  for (const entry of entries) {
    const path = join(dir, entry, file);
    if (!existsSync(path)) continue;
    pages.push(await readJson<BundlePage>(path));
  }
  return pages;
}

/** Point the source's product paths (`/products/lj-6090/`) at wherever the target filed them. */
/** Give bundle nodes the id of the item already on the target (same title, or same URL). */
function matchMenuIds(
  nodes: Array<Record<string, unknown>>,
  existing: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return nodes.map(node => {
    const title = typeof node.title === 'string' ? node.title.trim() : '';
    const url = (node.link as { url?: string } | undefined)?.url ?? '';
    const hit = existing.find(
      item =>
        (title && typeof item.title === 'string' && item.title.trim() === title) ||
        (url && (item.link as { url?: string } | undefined)?.url === url),
    );
    const out: Record<string, unknown> = { ...node };
    if (hit && typeof hit.id === 'number') out.id = hit.id;
    else delete out.id;
    if (Array.isArray(node.children))
      out.children = matchMenuIds(
        node.children as Array<Record<string, unknown>>,
        (hit?.children as Array<Record<string, unknown>> | undefined) ?? existing,
      );
    return out;
  });
}

function rewriteWithPaths<T>(value: T, paths: Map<string, string>, targetOrigin: string): T {
  if (!paths.size) return value;
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rules = [...paths].map(([from, to]) => ({
    // The link may already be absolute on the target after the origin rewrite — consume that prefix so the
    // replacement does not end up as "http://target/http://target/…".
    pattern: new RegExp(`(?:${escape(targetOrigin)})?${escape(from)}`, 'g'),
    to,
  }));
  return mapStrings(value, s => rules.reduce((out, rule) => out.replace(rule.pattern, rule.to), s));
}

/**
 * A product created on the target needs an SEO title, description and core keyword. A source product that
 * predates that rule carries none, and refusing would drop the product from the move — so derive the three
 * from what the product already says, and say out loud that a human should look at them.
 */
function deriveSeo(product: Record<string, unknown>): Record<string, unknown> | null {
  const seo = (product.seo ?? {}) as Record<string, unknown>;
  const has = (k: string) => typeof seo[k] === 'string' && String(seo[k]).trim() !== '';
  if (has('title') && has('description') && has('focusKeyword')) return null;
  const title = String(product.title ?? '').trim();
  if (!title) return null;
  const excerpt = typeof product.excerpt === 'string' ? product.excerpt.trim() : '';
  const specs = Array.isArray(product.specs) ? (product.specs as Array<Record<string, unknown>>) : [];
  const specText = specs
    .slice(0, 3)
    .map(spec => `${String(spec.key ?? '')}: ${String(spec.value ?? '')}`)
    .filter(line => line !== ': ')
    .join(' · ');
  const description = (excerpt || specText || title).slice(0, 158);
  const words = title.split(/\s+/).filter(w => w.length > 2);
  const focus = words.slice(0, 3).join(' ') || title;
  return {
    ...seo,
    title: has('title') ? seo.title : title.slice(0, 58),
    description: has('description') ? seo.description : description,
    focusKeyword: has('focusKeyword') ? seo.focusKeyword : focus,
    ...(Array.isArray(seo.keywords) ? {} : { keywords: [] }),
  };
}

/** The plugin's refusal when the target has no SEO plugin: worth degrading, not worth failing the move. */
function isNoSeoPlugin(e: unknown): boolean {
  const body = (e as { body?: { code?: string } } | undefined)?.body;
  return body?.code === 'invalid_seo';
}

function seoInput(
  seo: SeoShape | null,
  urlToId: Map<string, number>,
  opts: { coreOnly?: boolean } = {},
): Record<string, unknown> {
  if (!seo) return {};
  const out: Record<string, unknown> = {};
  const coreKeys = opts.coreOnly
    ? (['slug'] as const)
    : (['slug', 'seoTitle', 'seoDescription', 'focusKeyword'] as const);
  for (const key of coreKeys) {
    const value = seo[key];
    if (typeof value === 'string' && value) out[key] = value;
  }
  if (!opts.coreOnly && Array.isArray(seo.keywords) && seo.keywords.length) out.keywords = seo.keywords;
  const featured = typeof seo.featuredImageUrl === 'string' ? urlToId.get(seo.featuredImageUrl) : undefined;
  if (featured) out.featuredImage = featured;
  return out;
}

/**
 * The stored body cut at block boundaries, so each piece is a block the write API will take.
 *
 * The plugin caps one block's `raw` at 200,000 characters; a long page arrives as one 270,000-character
 * string. Cutting at `<!-- wp:… -->` keeps every piece a whole block, and WordPress parses the pieces back
 * into exactly the blocks the source had — nothing is re-encoded, so nothing can be lost between them.
 */
export function splitBlockSource(content: string, limit = 150_000): string[] {
  if (content.length <= limit) return [content];
  const starts = [...content.matchAll(/<!--\s*wp:[a-z0-9-]+(?:\/|\s)/gi)].map(m => m.index ?? 0);
  if (!starts.length) return [content];
  const chunks: string[] = [];
  let begin = 0;
  for (let i = 1; i < starts.length; i += 1) {
    if (starts[i] - begin > limit) {
      chunks.push(content.slice(begin, starts[i]));
      begin = starts[i];
    }
  }
  chunks.push(content.slice(begin));
  return chunks;
}
