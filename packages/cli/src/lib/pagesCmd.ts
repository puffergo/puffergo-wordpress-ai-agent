/**
 * `puffergo pages …` — write a post's blocks (body text as Markdown, Tailwind sections as HTML, components as
 * data) into pages, posts and other content, through the plugin's generic content abilities (list-post-types /
 * find-posts / get-blocks / preview-blocks / create-post / replace-block / update-seo). The plugin turns Markdown
 * into core WordPress blocks and compiles each section; this side reads the block files (see contentBlocks.ts),
 * uploads the local images they reference, and keeps each post's baseModified so a replace never overwrites an
 * edit made in wp-admin in the meantime.
 */

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { AgentHttpError, type AgentClient, type SeoInput } from './agentClient';
import { claimWarning } from './claims';
import { configImages, configTexts, isLocalImage, type ConfigSchema } from './configData';
import { openBrowser } from './loginCmd';
import {
  client,
  runWith,
  abilityError,
  errorOutput,
  conflictOutput,
  publishRefusal,
  isLive,
  liveLockedMessage,
  customerSaid,
  UsageError,
  type CmdCtx,
  type Out,
} from './siteCmd';
import { readUploadsCache, writeUploadsCache } from './productFiles';
import { siteState } from './workdirState';
import { editLiveAllowed } from './site';
import { resolveUpload } from './uploadImage';
import { refreshSitemapQuietly } from './siteSitemapCmd';
import { blockFiles, blockWarnings, blocksFromFiles, insertedBlock, withFileNames, FileError } from './contentBlocks';
import {
  blocksPathOf,
  blockPaths,
  comparePaths,
  insertionPoint,
  InsertPathError,
  previewPair,
  wholeBlock,
  wholeBody,
  type FullBlock,
  type Insertion,
} from './blockInsert';
import { readCategoriesFile, syncCategories, categoriesFileFor } from './categories';
import type { ContentBlock } from './productTypes';

interface PostSummary {
  id: number;
  type: string;
  title: string;
  status: string;
  baseModified: string;
  link: string;
  editUrl: string;
  /** The category slugs it is filed under; null for a type filed nowhere (a page). */
  categories: string[] | null;
}

interface BlockInfo {
  path: string;
  name: string;
  kind: 'prose' | 'static' | 'config' | 'native';
  scopeId?: string;
  text?: string;
  innerBlocks?: BlockInfo[];
}

/** Editable here: body text as Markdown, a static block as HTML, a config component as its data. */
const editable = (b: BlockInfo) => b.kind === 'prose' || b.kind === 'static' || b.kind === 'config';

/** The file `get` saves a block in, and `replace` reads it back from: one suffix per kind. */
const SUFFIX_OF_KIND = { prose: '.md', static: '.html', config: '.json' } as const;

/** What `get` saves for a config component: `schema` says what each field is; only `data` is sent back. */
interface ComponentFile {
  component?: string;
  /** How to fill this component, written with it. */
  guide?: string;
  schema?: ConfigSchema;
  data: Record<string, unknown>;
  /** 可选：根元素样式覆盖，形状 { root: { classes: [...] }, container: { classes: [...] } }。
   *  背景只能写在这里——写进 data 或 HTML 都会被下一次重渲染抹掉。 */
  blockStyle?: unknown;
}

/** blockStyle 只认 root/container 两个作用元素，每个只认 classes（字符串数组）和 bgImage。 */
function cleanBlockStyle(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  // 传了空对象就是「清掉背景」，和没传（保持原样）要能区分开。
  const input = raw as Record<string, unknown>;
  // 旧形态 { classes, bgImage } 一律当 root
  const shaped: Record<string, unknown> = 'classes' in input || 'bgImage' in input ? { root: input } : input;
  const out: Record<string, unknown> = {};
  for (const part of ['root', 'container'] as const) {
    const node = shaped[part];
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const n = node as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    if (Array.isArray(n.classes)) {
      const classes = n.classes.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(v => v.trim());
      if (classes.length) clean.classes = classes;
    }
    if (typeof n.bgImage === 'string' && /^https?:\/\//.test(n.bgImage)) clean.bgImage = n.bgImage;
    if (Object.keys(clean).length) out[part] = clean;
  }
  return out;
}

/** A config component's new data from its file: local images (paths relative to the workdir) uploaded and
 *  replaced by their URL, and the claims the edit added. Works the same for every component. */
async function componentInput(
  c: AgentClient,
  ctx: CmdCtx,
  file: string,
): Promise<{ data: unknown; blockStyle?: unknown; uploaded: string[]; warnings: unknown[] }> {
  const name = relative(ctx.dir, file);
  const read = async (f: string): Promise<ComponentFile | null> =>
    existsSync(f) ? (JSON.parse(await readFile(f, 'utf8')) as ComponentFile) : null;
  let cf: ComponentFile | null;
  try {
    cf = await read(file);
  } catch {
    throw new FileError('format', `${name} is not valid JSON.`);
  }
  // A component file names its component and carries its data. The `guide`/`schema` that `get` saves next to
  // them are for the AI to read, not fields of the component: a file made from that save still works.
  if (!cf || !cf.data || typeof cf.data !== 'object' || Array.isArray(cf.data))
    throw new FileError(
      'format',
      `${name} must name a component and carry its data: {"component": "<component id>", "data": {…}}.`,
    );
  const cache = await readUploadsCache(ctx.dir, c.siteUrl);
  const uploaded: string[] = [];
  try {
    for (const { value, set } of configImages(cf.data, cf.schema)) {
      if (!isLocalImage(value)) continue;
      // Next to the .json file (as in a .html section), else from the workdir (as in a product file).
      const abs = [resolve(dirname(file), value), resolve(ctx.dir, value)].find(p => existsSync(p));
      if (!abs)
        throw new FileError(
          'image_not_found',
          `${name} uses the image "${value}", which isn't there. Paths are relative to the .json file or the workdir.`,
        );
      const up = await resolveUpload(c, cache, abs);
      if (!up.reused) uploaded.push(value);
      set(up.url);
    }
  } finally {
    await writeUploadsCache(ctx.dir, c.siteUrl, cache);
  }
  const orig = await read(file.replace(/\.json$/i, '.orig.json')).catch(() => null);
  const was = new Map(configTexts(orig?.data, cf.schema).map(t => [t.path, t.value]));
  const warnings = configTexts(cf.data, cf.schema)
    .map(t => claimWarning(`${name}:${t.path}`, t.value, was.get(t.path) ?? ''))
    .filter(Boolean);
  return { data: cf.data, blockStyle: cleanBlockStyle(cf.blockStyle), uploaded, warnings };
}

/** Every command runs through the shared error mapping, with this module's own `client`. */
const run = (ctx: CmdCtx, body: Parameters<typeof runWith>[2]): Promise<Out> => runWith(client, ctx, body);

// ---------------------------------------------------------------------------
// What the commands remember per site: each post's baseModified (between `get`/`blocks` and `replace`),
// and which set of section files already became which post (so `create` twice doesn't make a duplicate).
// ---------------------------------------------------------------------------

const bases = siteState<Record<string, string>>('post-bases.json');
const created = siteState<Record<string, number>>('created.json');

async function baseOf(dir: string, siteUrl: string, id: number): Promise<string | undefined> {
  return (await bases.read(dir, siteUrl))[id];
}

async function rememberBase(dir: string, siteUrl: string, post: { id: number; baseModified: string }): Promise<void> {
  await bases.remember(dir, siteUrl, post.id, post.baseModified);
}

// ---------------------------------------------------------------------------
// Block files → blocks (contentBlocks.ts), with this module's component reader
// ---------------------------------------------------------------------------

/** The blocks of these files, a `.json` one read through componentInput (schema, images, claims). */
async function blocksOf(
  c: AgentClient,
  ctx: CmdCtx,
  files: string[],
): Promise<{ blocks: ContentBlock[]; uploaded: string[]; warnings: unknown[] }> {
  const componentWarnings: unknown[] = [];
  const { blocks, uploaded } = await blocksFromFiles(c, ctx, files, async file => {
    const { data, blockStyle, uploaded: up, warnings } = await componentInput(c, ctx, file);
    componentWarnings.push(...warnings);
    const component = JSON.parse(await readFile(file, 'utf8')).component as string | undefined;
    return { component, data, blockStyle, uploaded: up };
  });
  return { blocks, uploaded, warnings: [...(await blockWarnings(ctx.dir, files, blocks)), ...componentWarnings] };
}

// ---------------------------------------------------------------------------
// Targets: an id or any link to the post
// ---------------------------------------------------------------------------

async function resolvePostId(c: AgentClient, target: string | undefined): Promise<number> {
  if (!target) throw new UsageError('Give the page/post id or a link to it.');
  if (/^\d+$/.test(target)) return Number(target);
  if (!/^https?:\/\//i.test(target)) throw new UsageError(`Not an id or a link: ${target}`);
  const host = (u: string) => new URL(u).host.replace(/^www\./, '').toLowerCase();
  if (host(target) !== host(c.siteUrl)) {
    throw new FileError('other_site', `This link is on ${new URL(target).host}, not the connected site ${c.siteUrl}.`);
  }
  const found = await c.findPosts<{ items: PostSummary[] }>({ url: target });
  if (!found.items[0]) throw new FileError('not_found', `No page or post found at ${target}`);
  return found.items[0].id;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export function cmdTypes(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => ({ ok: true, ...(await c.postTypes<Record<string, unknown>>()) }));
}

export function cmdFind(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => ({
    ok: true,
    ...(await c.findPosts<Record<string, unknown>>({
      type: ctx.flags.get('type'),
      status: ctx.flags.get('status'),
      search: ctx.flags.get('search'),
      url: ctx.flags.get('url'),
      page: Number(ctx.flags.get('page')) || undefined,
    })),
  }));
}

export function cmdBlocks(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const id = await resolvePostId(c, ctx.positional[0]);
    const post = await c.getBlocks<PostSummary & NonBlock & { blocks: BlockInfo[] }>(id);
    await rememberBase(ctx.dir, c.siteUrl, post);
    return notBlockContent(post) ?? { ok: true, ...post };
  });
}

/** Set by the site when the post was made with the classic editor or a page builder. */
interface NonBlock {
  editor?: string;
  editorNote?: string;
}

/** Such a post's content is edited in its own editor, not here; its SEO still can be (`pages seo`). */
function notBlockContent(post: PostSummary & NonBlock): Out | undefined {
  if (!post.editor) return undefined;
  return {
    ok: false,
    code: 'not_block_content',
    fix: 'user',
    editor: post.editor,
    message:
      post.editorNote ?? `This ${post.type} was made with the ${post.editor}; its content can't be changed here.`,
    editUrl: post.editUrl,
  };
}

const BLOCK_PATH = /^[1-9]\d*(\.[1-9]\d*)*$/;

/**
 * 改动前的整页快照只留最近 `keep` 份。
 *
 * 为什么留：客户说"改回去"时，`pages restore` 要的是**改动前的原始字节**，不是让 AI 凭记忆重写一遍
 * （重写出来的只是"差不多"，只是看着像）。为什么只留几份：真出问题都在最近几次改动，更早的没人翻，
 * 而一个站改 20 次就是十几 MB，全留着只是占磁盘。文件名里带时间，按名字排就是按时间排。
 */
export async function pruneBackups(dir: string, id: number | string, keep = 5): Promise<void> {
  const folder = join(dir, 'pages', String(id));
  const names = await readdir(folder).catch(() => [] as string[]);
  const snaps = names.filter(n => /^body-.+\.(orig|before-restore)\.json$/.test(n)).sort();
  for (const old of snaps.slice(0, Math.max(0, snaps.length - keep))) {
    await unlink(join(folder, old)).catch(() => undefined);
  }
}

function flatten(blocks: BlockInfo[]): BlockInfo[] {
  return blocks.flatMap(b => [b, ...flatten(b.innerBlocks ?? [])]);
}

/**
 * Saves a block to `pages/<id>/block-<path>.<suffix>` for the AI to edit (plus an untouched `.orig.<suffix>`),
 * then `replace` sends it back: body text as `.md`, a section as `.html`, a component as `.json`. Without a
 * path, every editable block of the page is saved, so the AI can match the rest.
 */
export function cmdGet(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const id = await resolvePostId(c, ctx.positional[0]);
    const want = ctx.positional[1];
    if (want && !BLOCK_PATH.test(want)) throw new UsageError('usage: puffergo pages get <id|link> [block path]');
    let all: BlockInfo[] = [];
    if (!want) {
      const post = await c.getBlocks<PostSummary & NonBlock & { blocks: BlockInfo[] }>(id);
      const other = notBlockContent(post);
      if (other) return other;
      all = flatten(post.blocks);
    }
    const paths = want ? [want] : all.filter(editable).map(b => b.path);

    const saved: { path: string; file: string; text?: string }[] = [];
    let base: PostSummary | undefined;
    for (const path of paths) {
      const res = await c.getBlocks<
        PostSummary & {
          block: BlockInfo & {
            html?: string;
            markdown?: string;
            component?: string;
            guide?: string;
            schema?: unknown;
            data?: unknown;
          };
        }
      >(id, path);
      base = res;
      const { block } = res;
      // What goes in the file, by kind: the body's Markdown, the section's HTML, or the component's data
      // together with how to fill it and the schema saying what each field is.
      const content =
        block.kind === 'prose'
          ? (block.markdown ?? '')
          : block.kind === 'static'
            ? (block.html ?? '')
            : block.data
              ? JSON.stringify(
                  { component: block.component, guide: block.guide, schema: block.schema, data: block.data },
                  null,
                  2,
                ) + '\n'
              : null;
      if (content === null) {
        if (!want) continue; // Reading the whole page: listed in notSaved.
        await rememberBase(ctx.dir, c.siteUrl, res);
        return {
          ok: false,
          code: 'not_editable',
          fix: 'user',
          message:
            block.kind === 'config'
              ? 'This component has no data to edit here; the customer edits it in the WordPress editor.'
              : 'Only body text, PufferGo Tailwind blocks and components can be edited here.',
          block: { path: block.path, name: block.name, text: block.text },
        };
      }
      const suffix = SUFFIX_OF_KIND[block.kind as keyof typeof SUFFIX_OF_KIND];
      const file = join('pages', String(id), `block-${path}${suffix}`);
      await mkdir(join(ctx.dir, 'pages', String(id)), { recursive: true });
      // Ends with a newline, as an editor would leave it; the trailing one is dropped again when it is sent.
      const text = content.endsWith('\n') ? content : content + '\n';
      await writeFile(join(ctx.dir, file), text, 'utf8');
      // The block as it was on the site, to put back with `replace` if the customer changes their mind.
      await writeFile(join(ctx.dir, 'pages', String(id), `block-${path}.orig${suffix}`), text, 'utf8');
      saved.push({ path, file, text: block.text });
    }
    if (!base)
      return {
        ok: false,
        code: 'no_editable_blocks',
        fix: 'user',
        message: 'This page has no body text, PufferGo Tailwind blocks or components to edit here.',
      };
    await rememberBase(ctx.dir, c.siteUrl, base);
    const head = { ok: true, id, title: base.title, status: base.status };
    if (want) {
      return {
        ...head,
        path: want,
        file: saved[0].file,
        original: saved[0].file.replace(/\.(md|html|json)$/, '.orig.$1'),
        text: saved[0].text,
      };
    }
    // Blocks not saved (components, WordPress blocks): their text still tells the AI what sits around its edit.
    const savedPaths = new Set(saved.map(s => s.path));
    const notSaved = all
      .filter(b => !savedPaths.has(b.path) && !b.innerBlocks)
      .map(b => ({ path: b.path, kind: b.kind, name: b.name, text: b.text }));
    return { ...head, saved, notSaved };
  });
}

/** `2026-11-22T02:28:54` → `20261122-022854`: a file name that says when the body it holds was the page's. */
const modifiedAt = (baseModified: string) => baseModified.replace(/[^0-9]/g, '').slice(0, 14);

const IN_PAGE_NOTE =
  'Opened in the browser: the whole page, with this block changed; the live page is unchanged. The customer must be logged in to wp-admin to see it; the link works for 7 days, until the block is previewed again or replaced.';

/**
 * `preview <files|folder…>`: new blocks on their own page in wp-admin.
 * `preview <id|link> <path> <file>`: the edited block in place on the post's own page, every other block as it is now.
 */
export function cmdPreview(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const [target, path, fileArg, ...rest] = ctx.positional;
    const inPage = !!fileArg && !rest.length && BLOCK_PATH.test(path ?? '');
    const files = await blockFiles(ctx.dir, inPage ? [fileArg] : ctx.positional);
    const at = inPage ? { id: await resolvePostId(c, target), path: path! } : undefined;
    const { blocks, uploaded, warnings } = await blocksOf(c, ctx, files);
    try {
      const res = await c.previewBlocks<{ previewUrl: string; expiresIn: number }>(blocks, ctx.flags.get('title'), at);
      openBrowser(res.previewUrl);
      return {
        ok: true,
        previewUrl: res.previewUrl,
        blocks: files.map(f => relative(ctx.dir, f)),
        uploaded,
        warnings,
        note: at
          ? IN_PAGE_NOTE
          : 'Opened in the browser. The customer must be logged in to wp-admin to see it; the link works for 7 days.',
      };
    } catch (e) {
      if (e instanceof AgentHttpError) return withFileNames(abilityError(e), files, ctx.dir);
      throw e;
    }
  });
}

/** Archive URLs are generated by WordPress; a page post at the same path buries them. */
const SCAFFOLD_ARCHIVE_PATHS = new Set(['/products', '/solutions', '/blog', '/case-studies', '/news']);

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/**
 * A placeholder section: the same shape as a real section, with one sentence saying what the block is
 * for. This renderer lives here and only here: the plan is the CLI's input, the plugin receives
 * finished HTML and stores it as a native block (no Tailwind compile, no AI round-trip).
 */
function scaffoldPlaceholder(index: number, section: Record<string, any>): string {
  const rawBg = String(section.background ?? 'base');
  const bg = rawBg.startsWith('surface-') ? rawBg.slice('surface-'.length) : rawBg;
  const dark = bg === 'dark' || bg === 'brand';
  const bgColor =
    bg === 'raised'
      ? 'var(--pg-surface,#eef1f5)'
      : bg === 'brand'
        ? 'var(--pg-brand-600,#1d4ed8)'
        : bg === 'dark'
          ? 'var(--pg-surface-dark,#171a20)'
          : 'var(--pg-base,#f7f8fa)';
  const badgeColor = dark ? 'rgba(255,255,255,.72)' : 'rgba(100,116,139,.9)';
  const nameColor = dark ? 'rgba(255,255,255,.45)' : 'rgba(148,163,184,.95)';
  const dotColor = dark ? '#93c5fd' : '#3b82f6';
  const barFrom = dark ? 'rgba(255,255,255,.14)' : 'rgba(148,163,184,.18)';
  const barMid = dark ? 'rgba(255,255,255,.34)' : 'rgba(148,163,184,.42)';
  const style = index === 1 ? SKELETON_STYLE : '';
  return (
    style +
    `<section class="section-py relative isolate overflow-hidden" data-pg-skeleton="1" data-pg-state="generating" style="background-color:${bgColor};">` +
    `<div class="max-w-canvas mx-auto px-6">` +
    `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">` +
    `<span class="pg-skel-badge" style="color:${badgeColor}"><span class="pg-skel-dot" style="background:${dotColor}"></span>正在生成中</span>` +
    `<span class="pg-skel-name" style="color:${nameColor}">${escapeHtml(String(section.name ?? ''))}</span>` +
    `</div>` +
    `<div style="display:flex;flex-direction:column;gap:12px;max-width:760px;margin-top:32px;" aria-hidden="true">` +
    `<div class="pg-skel-bar" style="width:100%;background-image:linear-gradient(90deg,${barFrom} 0%,${barMid} 50%,${barFrom} 100%)"></div>` +
    `<div class="pg-skel-bar" style="width:83%;background-image:linear-gradient(90deg,${barFrom} 0%,${barMid} 50%,${barFrom} 100%)"></div>` +
    `<div class="pg-skel-bar" style="width:64%;background-image:linear-gradient(90deg,${barFrom} 0%,${barMid} 50%,${barFrom} 100%)"></div>` +
    `</div></div></section>`
  );
}

/**
 * 占位骨架的样式：跟着第一个占位一起进页面，所以一个页面只会带一份。
 * 全部用 class + 内联兜底，不依赖主题或编译后的 Tailwind 里有没有这两个工具类。
 */
const SKELETON_STYLE =
  '<style>' +
  '@keyframes pg-skel-pulse{0%,100%{opacity:.35}50%{opacity:.85}}' +
  '@keyframes pg-skel-shine{0%{background-position:-460px 0}100%{background-position:460px 0}}' +
  '.pg-skel-badge{display:inline-flex;align-items:center;gap:8px;font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;line-height:1.4}' +
  '.pg-skel-dot{width:8px;height:8px;border-radius:999px;flex:0 0 auto;animation:pg-skel-pulse 1.4s ease-in-out infinite}' +
  '.pg-skel-name{font-size:12px;font-weight:500;letter-spacing:.1em;text-transform:uppercase;line-height:1.4}' +
  '.pg-skel-bar{height:12px;border-radius:6px;background-size:920px 100%;animation:pg-skel-shine 1.6s linear infinite}' +
  '@media (prefers-reduced-motion: reduce){.pg-skel-dot,.pg-skel-bar{animation:none}}' +
  '</style>';

/**
 * `scaffold --plan plan.json` — put the plan's pages on the site in one go, then publish them with the
 * homepage bound. Reuses the existing `/create-pages` + `/publish-pages` endpoints: the only new thing
 * is that placeholder sections arrive as `native` HTML and skip the Tailwind compile step.
 * Menus are deliberately not touched (`syncMenus: false`): menu.json owns them.
 */
/** Read + validate a plan file. Shared by `pages scaffold` and `site build`. */
export async function readScaffoldPlan(ctx: CmdCtx, planArg?: string): Promise<Record<string, any>> {
  const arg = planArg ?? ctx.flags.get('plan') ?? ctx.positional[0] ?? 'plan.json';
  const file = resolve(ctx.dir, arg);
  if (!existsSync(file)) {
    throw new UsageError(`找不到施工单：${arg}。先跑 \`puffergo plan get --set <setId>\`。`);
  }
  let plan: Record<string, any>;
  try {
    plan = JSON.parse(await readFile(file, 'utf8')) as Record<string, any>;
  } catch {
    throw new UsageError(`${arg} 不是合法 JSON。`);
  }
  if (!Array.isArray(plan?.pages) || plan.pages.length === 0) {
    throw new UsageError('施工单里没有 pages[]：先 `puffergo plan get`，或补上页面。');
  }
  return plan;
}

/** Turn plan pages into the `create-pages` payload: placeholder sections as native HTML. */
export function planToPages(plan: Record<string, any>): Array<{
  name: string;
  path: string;
  pageType: string;
  sections: Array<{ native: string }>;
}> {
  return (plan.pages as Array<Record<string, any>>)
    .filter(page => page && typeof page.path === 'string' && page.path !== '')
    .filter(page => {
      // /blog /products /solutions 这些是归档页：WordPress 自己按固定路径出页面，
      // 再建一个同名页会变成 /blog-2/（插件激活时已经建过 Blog 页）。归档页不进脚手架。
      const path = page.path.replace(/\/+$/, '') || '/';
      return !SCAFFOLD_ARCHIVE_PATHS.has(path);
    })
    .map(page => ({
      name: String(page.name ?? page.path),
      path: String(page.path),
      pageType: String(page.pageType ?? ''),
      sections: (Array.isArray(page.sections) ? page.sections : []).map((section, index) => ({
        native: scaffoldPlaceholder(index + 1, section as Record<string, any>),
      })),
    }))
    .filter(page => page.sections.length > 0);
}

/**
 * Ensure the environment, create the plan's pages, publish them and bind the homepage.
 * Shared by `pages scaffold` (pages only) and `site build` (pages + menu).
 */
export async function scaffoldPlan(c: AgentClient, plan: Record<string, any>): Promise<Out> {
  const pages = planToPages(plan);
  if (pages.length === 0) {
    throw new UsageError('施工单里没有可建的页面（只有归档页，或每页都没有区块）。');
  }

  // 建页前先把地基修好：判定和修复都在插件的 site-ensure 里（这里只调用，不重复实现）。
  // 有 blocked 项就不往下建——否则建出来的页面会带着坏 URL、缺主题或缺组件的问题。
  const ensured = (await c.ability('site-ensure', { fix: true })) as {
    ok?: boolean;
    items?: Array<{ id?: string; state?: string; evidence?: string; action?: string; detail?: string }>;
  };
  const blocked = (Array.isArray(ensured.items) ? ensured.items : []).filter(item => item?.state === 'blocked');
  if (blocked.length) {
    return {
      ok: false,
      code: 'site_not_ready',
      fix: 'user',
      message:
        `站点环境还有 ${blocked.length} 项没准备好，先修好再建页：` +
        blocked
          .map(item => `${item.id ?? '?'}（${item.evidence ?? ''}）${item.action ? ` → ${item.action}` : ''}`)
          .join('；'),
      blocked: blocked.map(item => ({ id: item.id, evidence: item.evidence, action: item.action })),
    };
  }

  const created = await c.createPages({ pages, homepagePath: '/', syncMenus: false });
  const data = (created?.data ?? created) as Record<string, any>;
  const results = (Array.isArray(data.results) ? data.results : []).filter((row: any) => row?.success);
  if (results.length === 0) {
    return { ok: false, code: 'create_failed', message: '页面一个都没建出来。', raw: data };
  }

  const pageIds = results.map((row: any) => Number(row.pageId)).filter(Boolean);
  const homeId =
    Number(data.homepage?.pageId ?? 0) ||
    Number(results.find((row: any) => /^(home|首页)$/i.test(String(row.pageName ?? '')))?.pageId ?? 0) ||
    0;

  const published = await c.publishPages({
    pageIds,
    ...(homeId && pageIds.includes(homeId) ? { homepageId: homeId } : {}),
  });
  const pub = (published?.data ?? published) as Record<string, any>;
  const publishRows = Array.isArray(pub.results) ? pub.results : [];

  // 首页必须当场就是首页：客户打开域名看到的第一屏得是它，不能是博客列表或空白。
  const frontPage = (pub.homepage ?? null) as { pageId?: number; isFrontPage?: boolean; viewUrl?: string } | null;
  if (frontPage?.pageId && frontPage.isFrontPage === false) {
    return {
      ok: false,
      code: 'front_page_failed',
      fix: 'user',
      message: '首页发布了，但站点没有把它设成首页（page_on_front 没写进去），打开域名会看到博客列表。',
      raw: pub,
    };
  }

  return {
    ok: true,
    homepageId: Number(pub.homepage?.pageId ?? homeId) || null,
    isFrontPage: frontPage?.isFrontPage ?? null,
    pages: results.map((row: any) => ({ name: row.pageName, id: row.pageId, url: row.viewUrl })),
    ...(publishRows.length ? { published: publishRows.every((row: any) => row?.success) } : {}),
    next: '骨架已上线：每页都有 URL。接着 `menu init --from plan` → `menu check` → `menu apply` 挂菜单和页脚，再按页填内容（content get → 写块 → content apply），最后体检。',
  };
}

/**
 * `pages scaffold --plan plan.json` — pages only. Menus stay with `menu`; see `site build` for the
 * one-command version that also applies the menu.
 */
export function cmdScaffold(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const plan = await readScaffoldPlan(ctx);
    return scaffoldPlan(c, plan);
  });
}

export function cmdCreate(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const type = ctx.flags.get('type');
    const title = ctx.flags.get('title');
    if (!type || !title) {
      throw new UsageError(
        'usage: puffergo pages create --type <type> --title "<title>" [--excerpt "…"] <files|folder…>',
      );
    }
    // The SEO flags are all optional. A draft the customer's material is worth having before its SEO is agreed,
    // so the site creates it and says what is still missing (`seo.checks` → `missing_seo`); `pages seo <id>`
    // fills that in later. Nothing here is gated on it.
    const seo = seoFlags(ctx);
    const files = await blockFiles(ctx.dir, ctx.positional);
    const key = files.map(f => relative(ctx.dir, f)).join('|');
    const earlier = (await created.read(ctx.dir, c.siteUrl))[key];
    if (earlier && ctx.flags.get('new') !== 'true') {
      return {
        ok: false,
        code: 'already_created',
        fix: 'ai',
        id: earlier,
        message: `These files were already made into post ${earlier}. To change it, edit its blocks (\`pages blocks ${earlier}\`, then get / replace). Only if the customer wants one more separate copy, run create again with --new.`,
      };
    }
    const { blocks, uploaded, warnings } = await blocksOf(c, ctx, files);
    const categories = categoryFlag(ctx);
    const featured = await featuredImage(c, ctx);
    if (featured?.uploaded) uploaded.push(featured.uploaded);
    try {
      const excerpt = ctx.flags.get('excerpt');
      const post = await c.createPost<PostSummary & { blocks: number; seo: unknown }>({
        type,
        title,
        blocks,
        ...(excerpt ? { excerpt } : {}),
        ...seoInput(seo),
        ...(featured ? { featuredImage: featured.id } : {}),
        ...(categories ? { categories } : {}),
      });
      await rememberBase(ctx.dir, c.siteUrl, post);
      await created.remember(ctx.dir, c.siteUrl, key, post.id);
      return {
        ok: true,
        id: post.id,
        type: post.type,
        status: post.status,
        blocks: post.blocks,
        previewUrl: post.link,
        editUrl: post.editUrl,
        seo: post.seo,
        categories: post.categories,
        uploaded,
        warnings: [...warnings, ...seoWarnings(seo)],
      };
    } catch (e) {
      if (e instanceof AgentHttpError) return withFileNames(abilityError(e), files, ctx.dir);
      throw e;
    }
  });
}

export function cmdReplace(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const [target, path, fileArg] = ctx.positional;
    if (!target || !path || !fileArg)
      throw new UsageError('usage: puffergo pages replace <id|link> <block path> <file>');
    const id = await resolvePostId(c, target);
    const base = await baseOf(ctx.dir, c.siteUrl, id);
    if (!base) {
      return {
        ok: false,
        code: 'get_first',
        fix: 'ai',
        message: `Read the post first (\`puffergo pages get ${id} ${path}\`), then edit the file it saves.`,
      };
    }
    const post = await c.getBlocks<PostSummary>(id);
    if (isLive(post.status) && !customerSaid(ctx) && !(await editLiveAllowed(ctx.dir, c.siteUrl))) {
      return {
        ok: false,
        code: 'live_locked',
        fix: 'ai',
        message: liveLockedMessage('page', 'pages'),
      };
    }
    const files = await blockFiles(ctx.dir, [fileArg]);
    const { blocks, uploaded, warnings } = await blocksOf(c, ctx, files);
    try {
      const updated = await c.replaceBlock<PostSummary & { revision: boolean }>({
        id,
        path,
        block: blocks[0],
        baseModified: base,
      });
      await rememberBase(ctx.dir, c.siteUrl, updated);
      return {
        ok: true,
        id,
        path,
        status: updated.status,
        previewUrl: updated.link,
        editUrl: updated.editUrl,
        uploaded,
        warnings,
        revision: updated.revision,
        ...(isLive(updated.status) ? { note: 'This changed the live page.' } : {}),
      };
    } catch (e) {
      const conflict = conflictOutput(e, `puffergo pages get ${id} ${path}`);
      if (conflict) return conflict;
      if (e instanceof AgentHttpError) return withFileNames(abilityError(e), files, ctx.dir);
      throw e;
    }
  });
}

// ---------------------------------------------------------------------------
// Insert: one more block on an existing page (a component from the library, or an .html section)
// What the library offers, so `--component` has a list to pick from
// ---------------------------------------------------------------------------

/** One entry of the site's component library (`/puffergo/v1/components`). */
interface ComponentEntry {
  id: string;
  slug: string;
  title?: string;
  description?: string;
  blockType?: string;
  locked?: boolean;
}

/** How many components are checked when no `--kind` was asked for; past that the rest are listed unclassified.
 *  Asking for a kind is what turns the limit off (see `cmdComponents`). */
const CLASSIFY_LIMIT = 60;

/** How many component templates are compiled at once. Each one is a request to the site; 172 at once is how a
 *  shared host starts answering 503. */
const CLASSIFY_CONCURRENCY = 8;

/** Runs `fn` over `items`, at most `limit` at a time, and answers in the same order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * `pages components [--kind config|static] [--search 词]` — the library `--component` picks from, as the site
 * itself lists it. Only a compiled template says whether a component is filled from data (`config`, the only
 * kind `pages insert --component` takes), so each one is asked for its template.
 *
 * A component that was never asked is listed as `unknown`. That is fine while browsing, but a `--kind` filter
 * then drops it — and a dropped component reads as "the site has none of those", which is the mistake this
 * command used to make on any site with more than 60 components. So a `--kind` asks for every match to be
 * classified; without it the first batch keeps the command fast, and the note says so.
 */
export function cmdComponents(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const all = await c.listComponents<ComponentEntry[]>();
    const search = (ctx.flags.get('search') ?? '').toLowerCase();
    const kind = ctx.flags.get('kind');
    const items = (Array.isArray(all) ? all : []).filter(
      p => !search || `${p.id} ${p.title ?? ''} ${p.description ?? ''}`.toLowerCase().includes(search),
    );
    const checked = kind ? items : items.slice(0, CLASSIFY_LIMIT);
    const classified = await mapLimit(checked, CLASSIFY_CONCURRENCY, async p => {
      if (p.locked) return { kind: 'locked' as const };
      try {
        const compiled = await c.compiledComponent<{ configTemplate?: string }>(p.slug);
        return { kind: typeof compiled.configTemplate === 'string' ? ('config' as const) : ('static' as const) };
      } catch (e) {
        // A component the site can't compile (locked, gone upstream): still listed, with why. `unknown` is
        // also what the site says when a classification fails, so keep the reason instead of swallowing it.
        const body = e instanceof AgentHttpError ? (e.body as { code?: string; message?: string }) : undefined;
        if (body?.code === 'pattern_locked') return { kind: 'locked' as const };
        return { kind: 'unknown' as const, error: body?.message ?? (e instanceof Error ? e.message : String(e)) };
      }
    });
    const found = new Map(checked.map((p, i) => [p.id, classified[i]!]));
    const list = items
      .map(p => {
        const c = found.get(p.id);
        return {
          id: p.id,
          title: p.title ?? '',
          description: p.description ?? '',
          kind: c?.kind ?? ('unknown' as const),
          ...(c && 'error' in c && c.error ? { error: c.error } : {}),
          ...(p.blockType ? { blockType: p.blockType } : {}),
        };
      })
      .filter(p => !kind || p.kind === kind)
      .map(p => ({ ...p, description: p.description.slice(0, 120) }));
    const limited = checked.length < items.length;
    return {
      ok: true,
      count: list.length,
      total: Array.isArray(all) ? all.length : 0,
      kinds: {
        config: list.filter(p => p.kind === 'config').length,
        static: list.filter(p => p.kind === 'static').length,
      },
      // `--component <id>` takes this `id`; `pages insert --html` takes a whole page section instead.
      items: list,
      note:
        '`pages insert <id|link> after <path> --component <component id>` adds one of these to a page. A `config` component is filled from its data (no --data file = its own defaults); a `static` one is a fixed design — copy it with --html or preview it, do not insert it as a component.' +
        (limited
          ? ` Only the first ${checked.length} of ${items.length} components were classified to keep this fast: the rest are listed with kind "unknown" and a --kind filter would drop them. Add --kind config (or --kind static) to classify every match.`
          : ''),
    };
  });
}

/**
 * `pages restore <id|link> <backup.json>` — put a page's body back as `pages insert` found it. The backup is
 * written before every insert (`pages/<id>/body-<time>.orig.json`, named in its result); sending it back as a
 * whole body needs the live gate and a `baseModified`, exactly like the insert did. What the page holds now is
 * kept too (`body-<time>.before-restore.json`), so a restore, like an insert, can be taken back.
 */
export function cmdRestore(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const [file] = ctx.positional.slice(1);
    const id = await resolvePostId(c, ctx.positional[0]);
    if (!file) throw new UsageError('usage: puffergo pages restore <id|link> <backup.json> [--customer-said "…"]');
    let kept: { id?: number; baseModified?: string; blocks?: unknown };
    try {
      kept = JSON.parse(await readFile(resolve(ctx.dir, file), 'utf8')) as typeof kept;
    } catch {
      throw new FileError(
        'file_not_found',
        `No readable backup at ${file}. Give the file an insert's result named as its backup.`,
      );
    }
    if (!Array.isArray(kept.blocks) || !kept.blocks.length)
      throw new FileError('format', `${file} is not a page backup: it must hold { "blocks": [ … ] }.`);
    if (kept.id !== undefined && kept.id !== id)
      throw new FileError('other_site', `${file} is a backup of post ${kept.id}, not ${id}.`);

    const post = await c.getBlocks<PostSummary & NonBlock>(id);
    const other = notBlockContent(post);
    if (other) return other;
    if (isLive(post.status) && !customerSaid(ctx) && !(await editLiveAllowed(ctx.dir, c.siteUrl)))
      return { ok: false, code: 'live_locked', fix: 'ai', message: liveLockedMessage('page', 'pages') };
    const full = await c.getBlockContents<PostSummary & NonBlock & { blocks: FullBlock[] }>(id);
    const classic = notBlockContent(full);
    if (classic) return classic;

    // What is on the page now, kept before it goes: a restore can be taken back the same way an insert is.
    const safety = `pages/${id}/body-${modifiedAt(full.baseModified)}.before-restore.json`;
    await mkdir(join(ctx.dir, 'pages', String(id)), { recursive: true });
    const now = wholeBody(full.blocks);
    await writeFile(
      join(ctx.dir, safety),
      JSON.stringify({ id, baseModified: full.baseModified, blocks: now }, null, 2) + '\n',
      'utf8',
    );
    await pruneBackups(ctx.dir, id);
    try {
      const updated = await c.updateBody<PostSummary & { blocks: number; revision: boolean }>({
        id,
        blocks: kept.blocks as ContentBlock[],
        baseModified: full.baseModified,
      });
      await rememberBase(ctx.dir, c.siteUrl, updated);
      return {
        ok: true,
        id,
        restoredFrom: file,
        blocks: updated.blocks,
        status: updated.status,
        link: updated.link,
        editUrl: updated.editUrl,
        undo: safety,
        note: isLive(updated.status) ? 'This changed the live page.' : 'The page is back as it was.',
      };
    } catch (e) {
      const conflict = conflictOutput(e, `puffergo pages blocks ${id}`);
      if (conflict) return conflict;
      if (e instanceof AgentHttpError) return abilityError(e);
      throw e;
    }
  });
}

/**
 * `insert <id|link> [after <path>|last] (--component <id> [--data <file.json>] | --html <file.html>)`. With
 * `after <path>`, the block goes AFTER that path — or takes that path's place when what is added is the kind of
 * block already there (a section where a section is, body text where body text is), the way a customer means
 * "换掉这一块": same place, same kind, nothing else touched.
 */
const INSERT_USAGE =
  'usage: puffergo pages insert <id|link> [after <path>|last] --component <component id> [--data <file.json>] [--customer-said "…"] | puffergo pages insert <id|link> [after <path>|last] --html <file.html> [--customer-said "…"]';

/**
 * `pages insert` — one block goes onto an existing page where the customer wants it, and every other block
 * stays exactly as it is. Two ways to get there, chosen by what the page holds:
 *
 *   - `after <path>` where that block is the kind being added: same place, same kind, so `replace-block` does
 *     it — one block, exact, and it is what "把这一块换成…" means.
 *   - otherwise the site writes the whole body back in body order (`update-body`), so a section keeps its
 *     `scopeId` (its compiled CSS is scoped by it) and a component keeps its data. Every block is sent back
 *     exactly as it was read; a block that can't be (a component the site no longer names) stops the command
 *     before anything is written, because the page would come back missing it.
 *
 * The old body is saved first, at `pages/<id>/body-<time>.orig.json`, so `pages restore` can put it back.
 *
 * A component is sent as `{type:"config", component, data}` and the site renders it from its own compiled
 * template — the only path that carries the behaviour such a component needs (`x-data`); the static-channel
 * checks that forbid `<script>`, `x-data` and `<style>` never apply to it. An `.html` file is sent as
 * `{type:"static", html}` and goes through the same compile and checks as `pages replace`.
 *
 * Nothing can be previewed first: `preview-blocks` swaps exactly one block, and what the customer needs to see
 * is the whole page with the block in it. What they see is what `pages insert` writes, so a published page asks
 * for their agreement first (`--customer-said`), like `replace`.
 */
export function cmdInsert(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const [target, where, path, ...rest] = ctx.positional;
    const htmlFile = ctx.flags.get('html');
    const html = htmlFile && htmlFile !== 'true' ? htmlFile : undefined;
    const component = (ctx.flags.get('component') ?? '').trim() || undefined;
    const dataFlag = ctx.flags.get('data');
    const dataFile = dataFlag && dataFlag !== 'true' ? dataFlag : undefined;
    if (!target || rest.length || (component && html) || (!component && !html)) throw new UsageError(INSERT_USAGE);
    const after =
      where === undefined || where === 'last'
        ? undefined
        : where === 'after' && path !== undefined && BLOCK_PATH.test(path)
          ? path
          : (() => {
              throw new UsageError(INSERT_USAGE);
            })();
    if (where !== undefined && where !== 'last' && where !== 'after') throw new UsageError(INSERT_USAGE);

    const id = await resolvePostId(c, target);
    const post = await c.getBlocks<PostSummary & NonBlock>(id);
    const other = notBlockContent(post);
    if (other) return other;
    if (isLive(post.status) && !customerSaid(ctx) && !(await editLiveAllowed(ctx.dir, c.siteUrl)))
      return { ok: false, code: 'live_locked', fix: 'ai', message: liveLockedMessage('page', 'pages') };

    // One read of the whole body: its paths say where the block goes, its blocks are what goes back.
    const full = await c.getBlockContents<PostSummary & NonBlock & { blocks: FullBlock[] }>(id);
    const classic = notBlockContent(full);
    if (classic) return classic;
    const paths = blockPaths(full.blocks);
    const body = wholeBody(full.blocks);

    // A component the site no longer names used to block a whole-body write. `insert-block` only sends the new
    // block, so the page's own blocks are never rebuilt — and never have to be nameable.
    const current = full.blocks.find(b => after !== undefined && b.path === after);

    // The new block, made from its own file: a component's data (the `{component, data}` shape `get` saves,
    // its images uploaded) or a section's HTML. A component with no data file uses its own default data.
    const made = await insertedBlock(c, ctx, component, dataFile, html, async file => componentInput(c, ctx, file));
    if (!('block' in made)) return made as Out;
    const { block, uploaded, warnings } = made;
    // Same place, same kind: `after <path>` where `path` already holds this kind of block is a replacement
    // ("把这一块换成…"). It goes through `replace-block` below — one block, exact — instead of the whole page.
    const swap = current && current.kind === block.type ? current : undefined;

    // What the page is now, kept before anything is written: `pages restore` puts it back.
    const backup = `pages/${id}/body-${modifiedAt(full.baseModified)}.orig.json`;
    await mkdir(join(ctx.dir, 'pages', String(id)), { recursive: true });
    await writeFile(
      join(ctx.dir, backup),
      JSON.stringify({ id, baseModified: full.baseModified, blocks: body }, null, 2) + '\n',
      'utf8',
    );
    await pruneBackups(ctx.dir, id);

    let insertion: Insertion;
    try {
      insertion = insertionPoint(paths, after);
    } catch (e) {
      if (!(e instanceof InsertPathError)) throw e;
      return { ok: false, code: 'bad_position', fix: 'ai', paths: e.paths, backup, message: e.message };
    }

    const head = { id, after: insertion.after, backup, uploaded, warnings };

    if (swap) {
      try {
        const updated = await c.replaceBlock<PostSummary & { blocks?: number; revision: boolean }>({
          id,
          path: swap.path,
          block,
          baseModified: full.baseModified,
        });
        await rememberBase(ctx.dir, c.siteUrl, updated);
        return {
          ok: true,
          ...head,
          path: swap.path,
          pathAfter: insertion.path,
          replaced: swap.kind,
          blocks: updated.blocks,
          status: updated.status,
          link: updated.link,
          editUrl: updated.editUrl,
          note: isLive(updated.status)
            ? 'This replaced the block, and changed the live page.'
            : 'This replaced the block.',
        };
      } catch (e) {
        const conflict = conflictOutput(e, `puffergo pages blocks ${id}`);
        if (conflict) return conflict;
        if (e instanceof AgentHttpError) return withFileNames(abilityError(e), [dataFile ?? html!], ctx.dir);
        throw e;
      }
    }

    try {
      // One block in, one block out: the page's other blocks are never rebuilt, so their compiled CSS and scope
      // ids stay put, and components this API cannot name are no obstacle.
      const updated = await c.insertBlock<PostSummary & { blocks?: number; added?: string[]; revision: boolean }>({
        id,
        // `after` is the block it goes behind. Appending behind the last block means naming that block;
        // `'0'` alone would put it in front of the first one.
        after: insertion.after ?? paths.filter(p => !p.includes('.')).at(-1) ?? '0',
        block,
        baseModified: full.baseModified,
      });
      await rememberBase(ctx.dir, c.siteUrl, updated);
      return {
        ok: true,
        ...head,
        path: updated.added?.[0] ?? insertion.path,
        blocks: updated.blocks,
        status: updated.status,
        link: updated.link,
        editUrl: updated.editUrl,
        note: isLive(updated.status) ? 'This changed the live page.' : 'Nothing else on the page moved.',
      };
    } catch (e) {
      const conflict = conflictOutput(e, `puffergo pages blocks ${id}`);
      if (conflict) return conflict;
      if (e instanceof AgentHttpError) return withFileNames(abilityError(e), [dataFile ?? html!], ctx.dir);
      throw e;
    }
  });
}

// ---------------------------------------------------------------------------
// SEO: slug, SEO title / description, featured image
// ---------------------------------------------------------------------------

type SeoFields = Partial<Record<'slug' | 'seoTitle' | 'seoDescription' | 'focusKeyword' | 'keywords', string>>;

const FLAG: Record<keyof SeoFields, string> = {
  slug: 'slug',
  seoTitle: 'seo-title',
  seoDescription: 'seo-description',
  focusKeyword: 'focus-keyword',
  keywords: 'keywords',
};

/** The flags as the abilities take them: `--keywords "a, b"` becomes a list of long-tail keywords. */
function seoInput(seo: SeoFields): Omit<SeoFields, 'keywords'> & { keywords?: string[] } {
  const { keywords, ...rest } = seo;
  return keywords === undefined
    ? rest
    : {
        ...rest,
        keywords: keywords
          .split(',')
          .map(k => k.trim())
          .filter(Boolean),
      };
}

function flagName(k: keyof SeoFields): string {
  return `--${FLAG[k]}`;
}

function seoFlags(ctx: CmdCtx): SeoFields {
  const out: SeoFields = {};
  for (const k of Object.keys(FLAG) as (keyof SeoFields)[]) {
    const v = ctx.flags.get(FLAG[k]);
    if (v && v !== 'true') out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Categories: the one taxonomy a type is filed under (a page is filed nowhere)
// ---------------------------------------------------------------------------

interface Taxonomy {
  slug: string;
  label: string;
  restBase: string;
  categories: { name: string; slug: string; parent: string }[];
}

/** `--category "a, b"`: the slugs, or undefined when the flag is absent (leaving the post's own filing alone). */
function categoryFlag(ctx: CmdCtx): string[] | undefined {
  const raw = ctx.flags.get('category');
  if (!raw || raw === 'true') return undefined;
  return raw
    .split(',')
    .map(t => t.trim())
    .filter(Boolean);
}

/** The taxonomy a type is filed under, as `list-post-types` gives it; null when it is filed nowhere. */
async function taxonomyOf(c: AgentClient, type: string): Promise<Taxonomy | null> {
  const { items } = await c.postTypes<{ items: { type: string; taxonomy: Taxonomy | null }[] }>();
  const found = items.find(i => i.type === type);
  if (!found) throw new UsageError(`No content type "${type}" on this site. Run \`puffergo pages types\` to see them.`);
  return found.taxonomy;
}

/**
 * `pages categories <type> check | push` — the type's category tree, from `<type>-categories.json`, written the
 * same way and through the same sync as the product one (see categories.ts). Its slugs are what `create` and
 * `seo` file a post under, so this runs first and the customer looks the tree over before anything is filed.
 */
export function cmdPageCategories(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const [type, sub] = ctx.positional;
    if (!type || (sub !== 'check' && sub !== 'push'))
      throw new UsageError('usage: puffergo pages categories <type> <check | push>');
    const tax = await taxonomyOf(c, type);
    if (!tax)
      return {
        ok: false,
        code: 'no_categories',
        fix: 'ai',
        message: `Content of type "${type}" is not filed under categories on this site, so it has no tree to write. Pages are filed nowhere; blog posts, case studies and solutions are.`,
      };
    const file = categoriesFileFor(type);
    const tree = await readCategoriesFile(ctx.dir, file);
    if (tree === null)
      return {
        ok: false,
        code: 'no_file',
        fix: 'ai',
        message: `No ${file} in the work folder. Write the customer's ${tax.label} tree there as { "categories": [ { "name": "…", "slug": "…", "children": [ … ] } ] }, show it to them, then run this again.`,
      };
    try {
      return {
        taxonomy: tax.slug,
        ...(await syncCategories(c, {
          tree,
          restBase: tax.restBase,
          file,
          push: sub === 'push',
          editLive: await editLiveAllowed(ctx.dir, c.siteUrl),
          editLiveHint: 'pages edit-live on --customer-said "…"',
        })),
      };
    } catch (e) {
      if (e instanceof SyntaxError) return { ok: false, code: 'invalid_json', message: `${file}: ${e.message}` };
      throw e;
    }
  });
}

/** Marketing words in the SEO title / description the customer likely never said (compared with the old text, if any). */
function seoWarnings(seo: SeoFields, before: SeoFields = {}): unknown[] {
  return (['seoTitle', 'seoDescription'] as const)
    .map(k => claimWarning(flagName(k), seo[k], before[k] ?? ''))
    .filter(w => w !== null);
}

/** `--featured-image <file>`: uploaded once (reusing earlier uploads), as a media id. */
async function featuredImage(c: AgentClient, ctx: CmdCtx): Promise<{ id: number; uploaded?: string } | null> {
  const arg = ctx.flags.get('featured-image');
  if (!arg) return null;
  const abs = resolve(ctx.dir, arg);
  if (!existsSync(abs)) throw new FileError('image_not_found', `The featured image "${arg}" isn't there.`);
  const cache = await readUploadsCache(ctx.dir, c.siteUrl);
  try {
    const up = await resolveUpload(c, cache, abs);
    return { id: up.mediaId, ...(up.reused ? {} : { uploaded: relative(ctx.dir, abs) }) };
  } finally {
    await writeUploadsCache(ctx.dir, c.siteUrl, cache);
  }
}

interface PostSeo {
  slug: string | null;
  focusKeyword: string | null;
  keywords: string[];
  score: number | null;
  checks: unknown[];
  seoTitle: string | null;
  seoDescription: string | null;
  featuredImage: { id: number; url: string } | null;
  plugin: string | null;
  /** The site's SEO rules (recommended lengths as display widths, keyword counts): advice, passed to the AI as is. */
  limits: Record<string, unknown>;
}

/** `publish <id|link> --customer-said "…"`: make a draft public, only when the customer asked to publish it. */
export function cmdPublish(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const id = await resolvePostId(c, ctx.positional[0]);
    const refused = publishRefusal(ctx, 'page');
    if (refused) return refused;
    const base = await baseOf(ctx.dir, c.siteUrl, id);
    if (!base) {
      return {
        ok: false,
        code: 'get_first',
        fix: 'ai',
        message: `Read it first (\`puffergo pages get ${id}\`) and show the customer what goes live, then publish.`,
      };
    }
    try {
      const post = await c.publishPost<PostSummary>({ id, baseModified: base });
      await rememberBase(ctx.dir, c.siteUrl, post);
      // 发布后顺手清一次 sitemap 缓存：REST 发布不经过 admin，SEO 插件不会自己清。
      const sitemap = await refreshSitemapQuietly(c);
      return { ok: true, id, status: post.status, link: post.link, editUrl: post.editUrl, sitemap };
    } catch (e) {
      return conflictOutput(e, `puffergo pages get ${id}`) ?? errorOutput(e);
    }
  });
}

export function cmdSeo(ctx: CmdCtx): Promise<Out> {
  return run(ctx, async c => {
    const id = await resolvePostId(c, ctx.positional[0]);
    const seo = seoFlags(ctx);
    const categories = categoryFlag(ctx);
    const wantsImage = !!ctx.flags.get('featured-image');
    if (!Object.keys(seo).length && !wantsImage && !categories) {
      const post = await c.getBlocks<PostSummary & { seo: PostSeo }>(id);
      await rememberBase(ctx.dir, c.siteUrl, post);
      return {
        ok: true,
        id,
        title: post.title,
        status: post.status,
        link: post.link,
        seo: post.seo,
        categories: post.categories,
      };
    }

    const base = await baseOf(ctx.dir, c.siteUrl, id);
    if (!base) {
      return {
        ok: false,
        code: 'get_first',
        fix: 'ai',
        message: `Read the post's SEO first (\`puffergo pages seo ${id}\`), then change it.`,
      };
    }
    const post = await c.getBlocks<PostSummary & { seo: PostSeo }>(id);
    if (isLive(post.status) && seo.slug && seo.slug !== post.seo.slug) {
      return {
        ok: false,
        code: 'slug_locked',
        fix: 'user',
        message:
          'This page is published, so its address (slug) is not changed here, even when the customer agrees. If the customer really wants a new address, they change it in wp-admin and add a redirect from the old one. The SEO title, description and featured image can still be changed.',
      };
    }
    if (isLive(post.status) && !customerSaid(ctx) && !(await editLiveAllowed(ctx.dir, c.siteUrl))) {
      return {
        ok: false,
        code: 'live_locked',
        fix: 'ai',
        message: liveLockedMessage('page', 'pages'),
      };
    }
    const featured = await featuredImage(c, ctx);
    try {
      const updated = await c.updateSeo<PostSummary & { seo: PostSeo }>({
        id,
        baseModified: base,
        ...seoInput(seo),
        ...(featured ? { featuredImage: featured.id } : {}),
        ...(categories ? { categories } : {}),
      });
      await rememberBase(ctx.dir, c.siteUrl, updated);
      const before: SeoFields = {
        seoTitle: post.seo.seoTitle ?? undefined,
        seoDescription: post.seo.seoDescription ?? undefined,
      };
      return {
        ok: true,
        id,
        status: updated.status,
        link: updated.link,
        editUrl: updated.editUrl,
        seo: updated.seo,
        categories: updated.categories,
        before: post.seo,
        ...(featured?.uploaded ? { uploaded: [featured.uploaded] } : {}),
        warnings: seoWarnings(seo, before),
      };
    } catch (e) {
      return conflictOutput(e, `puffergo pages seo ${id}`) ?? errorOutput(e);
    }
  });
}
