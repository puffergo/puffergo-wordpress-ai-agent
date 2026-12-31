/**
 * Thin client for the plugin's `puffergo/*` WordPress Abilities (spec section 6), run through core REST at
 * `/wp-abilities/v1/abilities/puffergo/<name>/run`. Deliberately not built on WpClient (silo-core) — that
 * class targets the generic `/wp/v2` + Rank Math surface for the SEO Silo. Uses node's global fetch directly
 * (Node ≥18 never rides HTTP_PROXY/HTTPS_PROXY env vars automatically).
 */

import type { SiloConfig } from '../adapters/credentials';
import type { ContentBlock } from './productTypes';

/** The plugin's product post type (PufferGo_Product_CPT::CPT_SLUG). */
export const PRODUCT_TYPE = 'puffergo_product';

/** A post's slug, SEO title / description, focus keywords (core + long-tail) and featured image (a media id). */
export interface SeoInput {
  slug: string;
  seoTitle: string;
  seoDescription: string;
  focusKeyword: string;
  keywords?: string[];
  featuredImage?: number;
}

export class AgentHttpError extends Error {
  constructor(
    public status: number,
    public body: unknown,
  ) {
    super(`HTTP ${status}`);
  }
}

/** One image the site's search found (`POST /puffergo/v1/images/search`). `{}` (no `url`) means nothing was
 *  found for that keyword. `url` already carries the width/height crop when the search asked for one. */
export interface ImageSearchResult {
  id?: string;
  url?: string;
  previewUrl?: string;
  width?: number;
  height?: number;
  alt?: string;
  provider?: string;
  author?: { name?: string; url?: string };
}

/** What sideloading one image answers: the media-library attachment, or why it could not be saved. */
export interface ImageSideloadResult {
  success?: boolean;
  attachmentId?: number;
  url?: string;
  width?: number;
  height?: number;
  srcset?: string;
  alt?: string;
  title?: string;
  message?: string;
  code?: string;
}

/** One image search is a proxied third-party call; one image must never hang a whole fetch. */
const IMAGE_SEARCH_TIMEOUT_MS = 45_000;
/** The site downloads the image itself (download_url allows 30s), so give it room before giving up. */
const IMAGE_SIDELOAD_TIMEOUT_MS = 90_000;

export class AgentClient {
  private readonly base: string;
  private readonly authHeader: string;

  constructor(private readonly cfg: SiloConfig) {
    this.base = `${cfg.siteUrl.replace(/\/+$/, '')}/wp-json/wp-abilities/v1/abilities/puffergo`;
    this.authHeader = `Basic ${Buffer.from(`${cfg.username}:${cfg.appPassword}`).toString('base64')}`;
  }

  get siteUrl(): string {
    return this.cfg.siteUrl;
  }

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    base = this.base,
    timeoutMs?: number,
  ): Promise<T> {
    const init: Parameters<typeof fetch>[1] = {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: this.authHeader,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Only the calls that ask for it carry a ceiling; everything else keeps the old no-timeout behaviour.
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    };
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, init);
    } catch (e) {
      // A timed-out call is otherwise indistinguishable from a dropped connection; name the real cause.
      if (timeoutMs && e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))
        throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`);
      throw e;
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = { code: 'invalid_json', message: text.slice(0, 300) };
    }
    if (!res.ok) throw new AgentHttpError(res.status, json);
    return json as T;
  }

  /** Readonly abilities run over GET. Core reads the raw `input` query param (no JSON decoding), so each
   *  field goes as `input[field]=value`; empty fields are left out. */
  private read<T>(ability: string, input: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(input)) {
      if (v !== undefined && v !== '') q.set(`input[${k}]`, String(v));
    }
    const qs = q.toString();
    return this.call('GET', `/${ability}/run${qs ? `?${qs}` : ''}`);
  }

  private write<T>(ability: string, input: unknown): Promise<T> {
    return this.call('POST', `/${ability}/run`, { input });
  }

  schema<T = unknown>(): Promise<T> {
    return this.read('get-product-schema');
  }
  /** 统计接入了没有：容器、同意、自己的库、最近一次自检，三种状态由插件判定。 */
  analyticsStatus<T = unknown>(): Promise<T> {
    return this.read('get-analytics-status');
  }

  /** 聚合数据（按事件/天/位置/渠道/产品 + 漏斗）。原始行不给 AI，给了它也读不完。 */
  analyticsReport<T = unknown>(days: number): Promise<T> {
    return this.read('get-analytics-report', { days });
  }

  /** 通用能力调用：能力名 + 入参，插件原样返回。只给"能力名本身就是协议"的命令用（如 site-ensure）。 */
  ability<T = unknown>(name: string, input: unknown = {}): Promise<T> {
    return this.write(name, input);
  }

  /** 写容器 ID 与留底开关，写完立刻自检；不带参数 = 只重跑自检。 */
  analyticsSetup<T = unknown>(input: { mode?: 'gtm' | 'gtag'; gtm_id?: string; log_enabled?: boolean }): Promise<T> {
    return this.write('setup-analytics', input);
  }

  /** Products are found through the generic find-posts ability, limited to the product type. */
  listProducts<T = unknown>(params: { search?: string; key?: string; url?: string; page?: number } = {}): Promise<T> {
    return this.findPosts({ ...params, type: PRODUCT_TYPE });
  }

  postTypes<T = unknown>(): Promise<T> {
    return this.read('list-post-types');
  }

  findPosts<T = unknown>(
    params: { type?: string; status?: string; search?: string; key?: string; url?: string; page?: number } = {},
  ): Promise<T> {
    return this.read('find-posts', params);
  }

  getBlocks<T = unknown>(id: number, path?: string): Promise<T> {
    return this.read('get-blocks', { id, path });
  }

  /** The whole body in one read: every block with its path and its whole content (`markdown`, `html`, a
   *  component's `data`…), the shape `pages insert` rebuilds a page from. */
  getBlockContents<T = unknown>(id: number): Promise<T> {
    return this.read('get-blocks', { id, full: true });
  }

  /** With `inPage`, the one block is previewed in place of that block on the post's own page. */
  previewBlocks<T = unknown>(
    blocks: ContentBlock[],
    title?: string,
    inPage?: { id: number; path: string },
  ): Promise<T> {
    return this.write('preview-blocks', {
      ...(blocks.length ? { blocks } : {}),
      ...(title ? { title } : {}),
      ...(inPage ?? {}),
    });
  }

  /**
   * Creates a draft. The SEO fields are all optional: the plugin creates the draft without them and reports
   * what is missing as advice in the result's `seo.checks`, so a draft can exist before its SEO is agreed
   * (`updateSeo` fills them in later).
   */
  createPost<T = unknown>(
    input: { type: string; title: string; excerpt?: string; blocks: ContentBlock[] } & Partial<SeoInput>,
  ): Promise<T> {
    return this.write('create-post', input);
  }

  publishPost<T = unknown>(input: { id: number; baseModified: string }): Promise<T> {
    return this.write('publish-post', input);
  }

  updateSeo<T = unknown>(input: { id: number; baseModified: string } & Partial<SeoInput>): Promise<T> {
    return this.write('update-seo', input);
  }

  /** The block that takes its place: body text as Markdown, a static block as HTML, a component as its data. */
  replaceBlock<T = unknown>(input: {
    id: number;
    path: string;
    baseModified: string;
    block: ContentBlock;
  }): Promise<T> {
    return this.write('replace-block', input);
  }

  /** Replace the post's WHOLE body with these blocks (title/slug/SEO/categories untouched). */
  updateBody<T = unknown>(input: { id: number; baseModified: string; blocks: ContentBlock[] }): Promise<T> {
    return this.write('update-body', input);
  }

  /**
   * One more block behind `after` (`'0'` = in front of the first), everything else left as it is. Unlike
   * update-body this never has to name the blocks already on the page, so a page holding components the API
   * cannot name is still editable.
   */
  insertBlock<T = unknown>(input: {
    id: number;
    after: string;
    baseModified: string;
    block: ContentBlock;
  }): Promise<T> {
    return this.write('insert-block', input);
  }

  /** The component library as this site lists it: one entry per component (`id`, `slug`, `title`, …). */
  listComponents<T = unknown>(): Promise<T> {
    return this.call('GET', '/components', undefined, this.puffergoBase);
  }

  /** One component's compiled template: `configTemplate` present means it is filled from data (`pages insert
   *  --component`); a static one carries `processedHtml` instead. */
  compiledComponent<T = unknown>(slug: string): Promise<T> {
    return this.call('GET', `/components/compiled?slug=${encodeURIComponent(slug)}`, undefined, this.puffergoBase);
  }

  getProduct<T = unknown>(id: number): Promise<T> {
    return this.read('get-product', { id });
  }

  validate<T = unknown>(products: unknown[]): Promise<T> {
    return this.write('validate-products', { products });
  }

  upsert<T = unknown>(products: unknown[]): Promise<T> {
    return this.write('upsert-products', { products });
  }

  /** The product's page as upserting this file would make it, without writing it. */
  previewProduct<T = unknown>(product: unknown): Promise<T> {
    return this.write('preview-product', { product });
  }

  mediaLookup<T = unknown>(sha256: string): Promise<T> {
    return this.read('find-media', { sha256 });
  }

  /**
   * Search ONE stock image for a keyword, through the site (`POST /puffergo/v1/images/search`, which proxies
   * the provider and already crops to `width`×`height`). `{}` means nothing was found — try the next keyword.
   */
  searchImages(keyword: string, width?: number, height?: number): Promise<ImageSearchResult> {
    return this.call(
      'POST',
      '/images/search',
      { keyword, ...(width ? { width } : {}), ...(height ? { height } : {}) },
      this.puffergoBase,
      IMAGE_SEARCH_TIMEOUT_MS,
    );
  }

  /**
   * Download an outside image into the site's own media library (`POST /puffergo/v1/images/sideload`). The site
   * requires `alt` and a `filename` of 2–60 lowercase letters/digits/hyphens; it only downloads from a fixed
   * list of stock-image hosts. Answers the attachment (`attachmentId`, `url`) or fails with its reason.
   */
  sideloadImage(input: {
    previewUrl: string;
    filename: string;
    alt: string;
    title?: string;
    postId?: number;
    authorCredit?: string;
  }): Promise<ImageSideloadResult> {
    return this.call('POST', '/images/sideload', input, this.puffergoBase, IMAGE_SIDELOAD_TIMEOUT_MS);
  }

  /** One attachment by id, from core REST: a product gallery carries ids only, and a move needs the file. */
  async mediaItem<T = { id: number; source_url: string; mime_type?: string; alt_text?: string }>(
    id: number,
  ): Promise<T> {
    const url = `${this.cfg.siteUrl.replace(/\/+$/, '')}/wp-json/wp/v2/media/${id}`;
    const res = await fetch(url, { headers: { Authorization: this.authHeader } });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = { code: 'invalid_json', message: text.slice(0, 300) };
    }
    if (!res.ok) throw new AgentHttpError(res.status, json);
    return json as T;
  }

  /** Site title, tagline and static front page (the ability the migration needs; absent on old plugins). */
  setSiteOptions<T = unknown>(input: {
    title?: string;
    tagline?: string;
    frontPageId?: number;
    flushRewrite?: boolean;
  }): Promise<T> {
    return this.write('set-site-options', input);
  }

  /** The site profile: brand, audience, trust data, keywords — what every generated page is written from. */
  getSiteProfile<T = unknown>(): Promise<T> {
    return this.read('get-site-profile');
  }

  /** Every registered site setting and its current value, plus the catalog (what can be written). */
  getSiteConfig<T = unknown>(): Promise<T> {
    return this.read('get-site-config');
  }

  /** The plugin's refreshable caches (GET /puffergo/v1/cache/resources): id, label, description. */
  listCacheResources<T = unknown>(): Promise<T> {
    return this.call('GET', '/cache/resources', undefined, this.puffergoBase);
  }

  /** Drop one or more plugin-side caches (POST /puffergo/v1/cache/refresh). e.g. ['sitemap']. */
  refreshCache<T = unknown>(resources: string[]): Promise<T> {
    return this.call('POST', '/cache/refresh', { resources }, this.puffergoBase);
  }

  /** Change settings by field id; each goes through the module that owns it. */
  updateSiteConfig<T = unknown>(changes: Record<string, unknown>): Promise<T> {
    return this.write('update-site-config', { changes });
  }

  validateSiteProfile<T = unknown>(profile: unknown): Promise<T> {
    return this.write('validate-site-profile', { profile });
  }

  /** `mode` omitted means merge: only what the profile names is written. */
  updateSiteProfile<T = unknown>(profile: unknown, mode?: 'merge' | 'replace'): Promise<T> {
    return this.write('update-site-profile', { profile, ...(mode ? { mode } : {}) });
  }

  /** The header + footer nav menus as the site stores them, with the editable tree file shape and the Polylang status. */
  getChrome<T = unknown>(): Promise<T> {
    return this.read('get-chrome');
  }

  /** Dry run: the create/update/keep diff between a menu tree and the live menu. Writes nothing. */
  planChrome<T = unknown>(target: 'header' | 'footer', menu: unknown[]): Promise<T> {
    return this.write('plan-chrome', { target, menu });
  }

  applyChrome<T = unknown>(target: 'header' | 'footer', menu: unknown[]): Promise<T> {
    return this.write('apply-chrome', { target, menu });
  }

  /** Product category terms via WordPress's own `/wp/v2/puffergo_product_cat` route; `lang` filters under Polylang. */
  /** @param restBase The taxonomy's own route: `puffergo_product_cat`, `categories`, `docs_category`… */
  async listCategoryTerms<T = unknown>(restBase: string, lang = ''): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.call<T[]>(
        'GET',
        `/${restBase}?per_page=100&page=${page}&hide_empty=false&context=edit${lang ? `&lang=${encodeURIComponent(lang)}` : ''}`,
        undefined,
        this.wpBase,
      );
      out.push(...batch);
      if (batch.length < 100) return out;
    }
  }

  saveCategoryTerm<T = unknown>(restBase: string, id: number | null, body: Record<string, unknown>): Promise<T> {
    return this.call('POST', `/${restBase}${id ? `/${id}` : ''}`, body, this.wpBase);
  }

  private get wpBase(): string {
    return `${this.cfg.siteUrl.replace(/\/+$/, '')}/wp-json/wp/v2`;
  }

  private get puffergoBase(): string {
    return `${this.cfg.siteUrl.replace(/\/+$/, '')}/wp-json/puffergo/v1`;
  }

  /** 创建一次服务端 AI 建站编排（插件代理会注入可信画像/主题上下文）。 */
  createBuild(
    body: Record<string, unknown>,
  ): Promise<{ success: boolean; buildId?: string; totalSections?: number; message?: string }> {
    return this.call('POST', '/builds', body, this.puffergoBase);
  }

  /** 拉取 build 进度与结果。 */
  getBuild(id: string): Promise<Record<string, any>> {
    return this.call('GET', `/builds/${encodeURIComponent(id)}`, undefined, this.puffergoBase);
  }

  /** 重试失败页。 */
  retryBuild(id: string): Promise<Record<string, any>> {
    return this.call('POST', `/builds/${encodeURIComponent(id)}/retry`, {}, this.puffergoBase);
  }

  /**
   * 把一次 build 的产物落成 WordPress 页面（草稿）。
   *
   * 浏览器链路里这一步是前端做的：它先调 injectAlpineData() 把 config-only 组件的
   * 模板+数据填成 html，再 POST /puffergo/v1/create-pages。CLI 拿不到浏览器里的那份 JS，
   * 所以直接把 build 的原始 sections 交出去 —— 插件侧会自己注入（见 ai-site-builder.php
   * 的 create_tailwind_page），保证两条链路落出来的页面结构一致。
   */
  createPages(body: Record<string, unknown>): Promise<Record<string, any>> {
    return this.call('POST', '/create-pages', body, this.puffergoBase);
  }

  /** 发布页面（含把其中一页设为静态首页）。 */
  publishPages(body: Record<string, unknown>): Promise<Record<string, any>> {
    return this.call('POST', '/publish-pages', body, this.puffergoBase);
  }

  /** POST /wp/v2/media — outside the puffergo/v1 namespace, so bypasses `base`. */
  /** Gives an attachment a readable title (WordPress defaults it to the file name). */
  async updateMediaTitle(id: number, title: string): Promise<void> {
    const url = `${this.cfg.siteUrl.replace(/\/+$/, '')}/wp-json/wp/v2/media/${id}`;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.authHeader },
      body: JSON.stringify({ title }),
    });
  }

  async uploadMedia(bytes: Uint8Array, filename: string, mimeType: string): Promise<{ id: number; url: string }> {
    const url = `${this.cfg.siteUrl.replace(/\/+$/, '')}/wp-json/wp/v2/media`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': mimeType,
        'Content-Disposition': `attachment; filename="${filename}"`,
        Authorization: this.authHeader,
      },
      body: bytes,
    });
    const text = await res.text();
    let json: { id?: number; source_url?: string } = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) throw new AgentHttpError(res.status, json);
    return { id: json.id ?? 0, url: json.source_url ?? '' };
  }
}
