/**
 * `puffergo content …` — 内容（页面 / 文章 / 方案）的读写。
 *
 * 这一层只做两件事：
 *   `get`      把某一页的区块拉到本地（单页、按需、用完即弃）
 *   `validate` 用组件定义在本地校验块文件，不连站点写
 *
 * 站点是唯一真源：`get` 只读，`validate` 只比对，两者都不写站点。
 * 写入（add / apply / publish）另在 contentWrite 里做，入口保持一条。
 */

import { readFile, readdir, mkdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { client, runWith, UsageError, customerSaid, isLive, liveLockedMessage, type CmdCtx, type Out } from './siteCmd';
import { editLiveAllowed } from './site';
import { wholeBlock, type FullBlock } from './blockInsert';
import { cmdCreate } from './pagesCmd';
import { refreshSitemapQuietly } from './siteSitemapCmd';
import { cmdContentCheck } from './contentCheck';
import type { ContentBlock } from './productTypes';

export const CONTENT_USAGE = [
  'puffergo content get <id|link|path> [--out <dir>]      读一页的块，落成本地文件',
  'puffergo content validate <dir>                        本地校验这些块（不连站点写）',
  'puffergo content check [<id|link|path>] [--type page|post|all]   只看不改：全站或单页体检',
  'puffergo content components [--purpose <name>]         库里能复用的块，按用途分组',
  'puffergo content component <id>                        这一块要装什么：配置型给字段，骨架给结构',
  'puffergo content add <dir> --type page --title …       整页新建（草稿）',
  'puffergo content apply <dir> --path /x                 整页覆盖已有页（先备份）',
  'puffergo content restore <备份.json>                   撤回到那次写入之前（先再存一份）',
  '[--dir <workdir>] [--site <url>]',
].join('\n');

/** 站点组件清单里的一项：`slug` 是编译接口要的 `分类/id`。 */
interface ComponentEntry {
  id: string;
  slug: string;
  title?: string;
  description?: string;
  kind?: string;
  locked?: boolean;
}

/** 组件编译数据里我们关心的部分：有 configTemplate 才是按字段填的组件。 */
interface Compiled {
  configTemplate?: string;
  configSchema?: Record<string, FieldSchema>;
  initialConfigData?: Record<string, unknown>;
}

interface FieldSchema {
  type?: string;
  label?: string;
  required?: boolean;
  hidden?: boolean;
  options?: Array<{ value?: string }>;
  itemSchema?: Record<string, FieldSchema>;
}

/** 块文件里可辨认的类型后缀。 */
const BLOCK_FILE = /\.(json|html)$/i;

export async function cmdContent(ctx: CmdCtx): Promise<Out> {
  const sub = ctx.positional[0] ?? '';
  if (sub === 'get') return cmdContentGet(ctx);
  if (sub === 'validate') return cmdContentValidate(ctx);
  if (sub === 'check') return cmdContentCheck(ctx);
  if (sub === 'components' || sub === 'catalog') return cmdComponentList(ctx);
  if (sub === 'component') return cmdComponentDetail(ctx);
  if (sub === 'add') return cmdContentAdd(ctx);
  if (sub === 'apply') return cmdContentApply(ctx);
  if (sub === 'restore') return cmdContentRestore(ctx);
  return { ok: false, code: 'usage', message: CONTENT_USAGE };
}

// ---------------------------------------------------------------------------
// get：单页区块 → 本地文件
// ---------------------------------------------------------------------------

async function cmdContentGet(ctx: CmdCtx): Promise<Out> {
  const target = ctx.positional[1];
  if (!target) throw new UsageError('Give the page/post id, its link, or its path (e.g. /about/).');
  return runWith(client, ctx, async c => {
    const id = await resolveTarget(c, target);
    const full = await c.getBlockContents<{ id?: number; title?: string; status?: string; blocks: FullBlock[] }>(id);
    const blocks = Array.isArray(full.blocks) ? full.blocks : [];
    const out = ctx.flags.get('out');

    // 不带 --out 就把结构打出来：AI 看结构，人看标题。
    if (!out) {
      return {
        ok: true,
        id,
        title: full.title,
        status: full.status,
        blocks: blocks.map(b => ({
          path: b.path,
          kind: b.kind,
          component: b.component || b.templateId,
          fields: b.data && typeof b.data === 'object' ? Object.keys(b.data) : undefined,
          bytes: b.html ? b.html.length : undefined,
        })),
      };
    }

    await mkdir(out, { recursive: true });
    const written: string[] = [];
    const index: Array<Record<string, unknown>> = [];
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i]!;
      const stem = String(i + 1).padStart(2, '0');
      if (b.kind === 'config') {
        const file = `${stem}.json`;
        await writeFile(
          join(out, file),
          JSON.stringify({ component: b.component || b.templateId || '', data: b.data ?? {} }, null, 1) + '\n',
          'utf8',
        );
        written.push(file);
        index.push({ file, kind: 'config', component: b.component || b.templateId });
        continue;
      }
      if (b.kind === 'static') {
        const file = `${stem}.html`;
        await writeFile(join(out, file), `${b.html ?? ''}\n`, 'utf8');
        written.push(file);
        index.push({ file, kind: 'static' });
        continue;
      }
      // 原生块 / 正文：原样留一份，validate 不认，写回时整块替换。
      const file = `${stem}.json`;
      await writeFile(join(out, file), JSON.stringify(wholeBlock(b), null, 1) + '\n', 'utf8');
      written.push(file);
      index.push({ file, kind: b.kind });
    }
    return { ok: true, id, title: full.title, status: full.status, out, files: written, index };
  });
}

/** 数字、链接、站内路径都认。 */
async function resolveTarget(c: Awaited<ReturnType<typeof client>>, target: string): Promise<number> {
  if (/^\d+$/.test(target)) return Number(target);
  const url = /^https?:\/\//i.test(target)
    ? target
    : `${c.siteUrl.replace(/\/+$/, '')}${target.startsWith('/') ? '' : '/'}${target}`;
  const found = await c.findPosts<{ items: Array<{ id: number }> }>({ url });
  const hit = found.items?.[0];
  if (!hit) throw new UsageError(`No page or post at ${url}`);
  return hit.id;
}

// ---------------------------------------------------------------------------
// validate：块文件 → 按组件定义判对错
// ---------------------------------------------------------------------------

export function cmdContentValidate(ctx: CmdCtx): Promise<Out> {
  const sources = ctx.positional.slice(1);
  if (sources.length === 0) throw new UsageError('Give the directory or the page JSON that holds the blocks.');
  return runWith(client, ctx, async c => {
    // 目录老写法逐文件校验；整页一份 JSON 的写法按数组逐块校验，文件名用 <file>[i]。
    const files: Array<{ name: string; raw: string }> = [];
    for (const source of sources) {
      const abs = resolve(ctx.dir, source);
      const info = await stat(abs).catch(() => null);
      if (info?.isDirectory()) {
        for (const file of (await readdir(abs)).filter(f => BLOCK_FILE.test(f)).sort()) {
          files.push({ name: file, raw: await readFile(join(abs, file), 'utf8') });
        }
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(abs, 'utf8'));
      } catch (e) {
        files.push({ name: source, raw: '' });
        continue;
      }
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { blocks?: unknown })?.blocks)
          ? (parsed as { blocks: unknown[] }).blocks
          : [parsed];
      list.forEach((item, i) => files.push({ name: `${source}[${i}]`, raw: JSON.stringify(item) }));
    }
    if (files.length === 0) return { ok: false, code: 'empty', message: `${sources.join(', ')} has no block files.` };

    const slugs = await componentSlugs(c);
    const compiledCache = new Map<string, Compiled>();
    const items: Array<{ file: string; ok: boolean; problems: string[] }> = [];

    files.forEach(entry => items.push({ file: entry.name, ok: true, problems: [] }));

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]!.name;
      const item = items[i]!;
      const raw = files[i]!.raw;
      if (file.toLowerCase().endsWith('.html')) {
        item.problems.push(...validateStatic(raw));
        item.ok = item.problems.length === 0;
        continue;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch (e) {
        item.problems.push(`不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
        item.ok = false;
        continue;
      }
      // 原生块（整段 HTML 原样写回，例如视频块或手写 section）：没有组件字段可校验，raw 非空就是合法。
      if (parsed.type === 'native' && typeof parsed.raw === 'string' && parsed.raw.trim() !== '') {
        item.ok = true;
        continue;
      }
      const template =
        typeof parsed.component === 'string'
          ? parsed.component
          : typeof parsed._template === 'string'
            ? parsed._template
            : '';
      if (!template) {
        item.problems.push('缺少 component（这一块用哪个组件）');
        item.ok = false;
        continue;
      }
      const payload =
        parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : parsed;
      const slug = slugs.get(template);
      if (!slug) {
        item.problems.push(`组件 ${template} 不在站点组件库里`);
        item.ok = false;
        continue;
      }
      let compiled = compiledCache.get(slug);
      if (!compiled) {
        compiled = await c.compiledComponent<Compiled>(slug);
        compiledCache.set(slug, compiled);
      }
      const problems = validateConfig(payload, compiled);
      item.problems.push(...problems);
      item.ok = item.problems.length === 0;
    }

    const failed = items.filter(i => !i.ok);
    return {
      ok: failed.length === 0,
      code: failed.length ? 'invalid' : undefined,
      dir: sources.join(', '),
      blocks: items.length,
      failed: failed.length,
      items: failed.length ? items : items.map(i => ({ file: i.file, ok: true })),
    };
  });
}

/** 组件 id → slug（`分类/id`），编译接口只认 slug。 */
async function componentSlugs(c: Awaited<ReturnType<typeof client>>): Promise<Map<string, string>> {
  const list = await c.listComponents<ComponentEntry[]>();
  const map = new Map<string, string>();
  for (const entry of Array.isArray(list) ? list : []) {
    if (entry?.id && entry?.slug) map.set(entry.id, entry.slug);
  }
  return map;
}

/** 按组件 schema 判字段：必填在、类型对、数组里每项也按 itemSchema 判。 */
export function validateConfig(data: Record<string, unknown>, compiled: Compiled): string[] {
  const problems: string[] = [];
  if (!compiled.configTemplate) {
    problems.push('这个组件不是按字段填的（静态组件），要手写 HTML');
    return problems;
  }
  const schema = compiled.configSchema ?? {};
  for (const [key, field] of Object.entries(schema)) {
    const value = data[key];
    const label = field.label || key;
    if (field.required && isEmpty(value)) {
      problems.push(`缺必填字段：${label}（${key}）`);
      continue;
    }
    if (isEmpty(value)) continue;
    problems.push(...typeProblems(value, field, key, label));
  }
  return problems;
}

function typeProblems(value: unknown, field: FieldSchema, key: string, label: string): string[] {
  const problems: string[] = [];
  const type = field.type ?? 'text';
  if (type === 'array') {
    if (!Array.isArray(value)) return [`${label}（${key}）应该是数组`];
    const itemSchema = field.itemSchema ?? {};
    value.forEach((entry, i) => {
      if (itemSchema && typeof itemSchema === 'object' && entry && typeof entry === 'object') {
        for (const [k, f] of Object.entries(itemSchema)) {
          if (f.required && isEmpty((entry as Record<string, unknown>)[k]))
            problems.push(`${label} 第 ${i + 1} 项缺 ${f.label || k}`);
        }
      }
    });
    return problems;
  }
  if (type === 'number' && typeof value !== 'number') problems.push(`${label}（${key}）应该是数字`);
  if (
    (type === 'text' || type === 'textarea' || type === 'url' || type === 'image' || type === 'select') &&
    typeof value !== 'string'
  )
    problems.push(`${label}（${key}）应该是字符串`);
  return problems;
}

/** 静态块只做基本结构检查：一个 section、不带脚本和表单。 */
export function validateStatic(html: string): string[] {
  const problems: string[] = [];
  const sections = (html.match(/<section[\s>]/gi) ?? []).length;
  if (sections === 0) problems.push('没有 <section>');
  if (sections > 1) problems.push(`一个文件只能有一个 <section>，这里有 ${sections} 个`);
  for (const tag of ['script', 'style', 'form']) {
    if (new RegExp(`<${tag}[\\s>]`, 'i').test(html)) problems.push(`静态块里不能有 <${tag}>`);
  }
  return problems;
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
}

// ---------------------------------------------------------------------------
// add / apply：写。add = 新建（走 pages create），apply = 整页覆盖现有页
// ---------------------------------------------------------------------------

/** `content add <dir> --type --title [--slug]`：新建一页/一篇，块来自目录。 */
function cmdContentAdd(ctx: CmdCtx): Promise<Out> {
  // pages create 的第一个位置参数就是目录，这里把子命令换成它。
  return cmdCreate({ ...ctx, positional: ctx.positional.slice(1) });
}

/** 一个块长什么样：{component,data} / {type:'static',html} / {type:'prose',markdown} / {native:'<html>'}。 */
type BlockInput = {
  component?: string;
  data?: Record<string, unknown>;
  blockStyle?: unknown;
  type?: string;
  html?: string;
  markdown?: string;
  native?: string;
};

function toContentBlock(item: BlockInput, where: string): ContentBlock {
  if (item && typeof item === 'object' && item.native) return { type: 'static', html: String(item.native) };
  if (item?.type === 'static' || (item?.html && !item?.component))
    return { type: 'static', html: String(item.html ?? '') };
  if (item?.type === 'prose' || (item?.markdown && !item?.component))
    return { type: 'prose', markdown: String(item.markdown ?? '') };
  if (!item?.component || !item?.data) {
    throw new UsageError(`${where} 里的块必须是 {"component": "<id>", "data": {…}}`);
  }
  return {
    type: 'config',
    component: item.component,
    data: item.data,
    ...(item.blockStyle ? { blockStyle: item.blockStyle } : {}),
  };
}

/**
 * 读一页的块。三种写法都收：
 *   - 目录：目录里按文件名排序的块文件（老写法，一次一块）；
 *   - 单个 .json 文件：里面是一个数组（整页一次写完，AI 只花一次写文件的时间）；
 *   - 多个位置参数：按给的顺序拼起来（半页一个 Agent 时，两半各写一份，最后一起写进去）。
 */
async function readBlocks(sources: string[]): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  for (const source of sources) {
    let info: { isDirectory: () => boolean };
    try {
      info = await stat(source);
    } catch {
      throw new UsageError(`找不到 ${source}`);
    }
    if (info.isDirectory()) {
      const files = (await readdir(source)).filter(f => BLOCK_FILE.test(f)).sort();
      if (files.length === 0) throw new UsageError(`${source} has no block files.`);
      for (const file of files) {
        const raw = await readFile(join(source, file), 'utf8');
        if (/\.html$/i.test(file)) {
          blocks.push({ type: 'static', html: raw.trimEnd() });
        } else if (/\.md$/i.test(file)) {
          blocks.push({ type: 'prose', markdown: raw });
        } else {
          const parsed = JSON.parse(raw) as BlockInput;
          blocks.push(toContentBlock(parsed, file));
        }
      }
      continue;
    }
    // 文件：数组（整页）或者单块
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(source, 'utf8'));
    } catch (e) {
      throw new UsageError(`${source} 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
    }
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { blocks?: unknown })?.blocks)
        ? (parsed as { blocks: unknown[] }).blocks
        : [parsed];
    list.forEach((item, i) => blocks.push(toContentBlock(item as BlockInput, `${source}[${i}]`)));
  }
  if (blocks.length === 0) throw new UsageError('这一页一个块都没有。');
  return blocks;
}

/** `content apply <目录|page.json|a.json b.json> --path /x`：把这一页的块整体换掉，先备份再写。 */
export function cmdContentApply(ctx: CmdCtx): Promise<Out> {
  const sources = ctx.positional.slice(1);
  const target = ctx.flags.get('path') ?? ctx.flags.get('url');
  if (sources.length === 0) throw new UsageError('content apply <目录|page.json> --path /x');
  if (!target) throw new UsageError('Give the page to write with --path /about/ (or --url).');
  return runWith(client, ctx, async c => {
    const id = await resolveTarget(c, target);
    const current = await c.getBlockContents<{
      id: number;
      status?: string;
      baseModified: string;
      blocks: FullBlock[];
    }>(id);
    // 和 pages replace 同一条规矩：已发布的页，客户点头才改。
    if (isLive(current.status) && !customerSaid(ctx) && !(await editLiveAllowed(ctx.dir, c.siteUrl))) {
      return { ok: false, code: 'live_locked', fix: 'ai', message: liveLockedMessage('page', 'pages') };
    }
    const blocks = await readBlocks(sources.map(s => resolve(ctx.dir, s)));

    // 备份：写完还能回去。
    const backup = join(ctx.dir, 'pages', String(id), `before-apply-${Date.now()}.json`);
    await mkdir(join(ctx.dir, 'pages', String(id)), { recursive: true });
    await writeFile(
      backup,
      JSON.stringify({ id, baseModified: current.baseModified, blocks: current.blocks.map(wholeBlock) }, null, 1) +
        '\n',
      'utf8',
    );

    const updated = await c.updateBody<{ id: number; blocks: number; revision: boolean }>({
      id,
      blocks,
      baseModified: current.baseModified,
    });
    // 写入后顺手清一次 sitemap 缓存（已发布页面的 lastmod 才会更新）。
    const sitemap = await refreshSitemapQuietly(c);
    return { ok: true, id, blocks: updated.blocks, backup, changed: blocks.length, sitemap };
  });
}

/** `content restore <备份.json>`：把 apply 之前存的那份整页写回去。写前再存一份，撤错了还能回来。 */
export function cmdContentRestore(ctx: CmdCtx): Promise<Out> {
  const file = ctx.positional[1];
  if (!file) throw new UsageError('Give the backup file content apply printed (pages/<id>/before-apply-<ts>.json).');
  return runWith(client, ctx, async c => {
    let backup: { id?: number; blocks?: ContentBlock[] };
    try {
      backup = JSON.parse(await readFile(file, 'utf8')) as { id?: number; blocks?: ContentBlock[] };
    } catch (e) {
      return {
        ok: false,
        code: 'bad_file',
        message: `${file} 不是合法的备份：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const id = Number(backup?.id);
    const blocks = Array.isArray(backup?.blocks) ? backup.blocks : [];
    if (!id || blocks.length === 0)
      return { ok: false, code: 'bad_file', message: `${file} 里没有 id 或 blocks，不像是 content apply 存的备份。` };

    const current = await c.getBlockContents<{
      id: number;
      status?: string;
      baseModified: string;
      blocks: FullBlock[];
    }>(id);
    if (isLive(current.status) && !customerSaid(ctx) && !(await editLiveAllowed(ctx.dir, c.siteUrl))) {
      return { ok: false, code: 'live_locked', fix: 'ai', message: liveLockedMessage('page', 'pages') };
    }

    // 先存撤回之前的样子，撤错了还能再撤回来。
    const undo = join(ctx.dir, 'pages', String(id), `before-restore-${Date.now()}.json`);
    await mkdir(join(ctx.dir, 'pages', String(id)), { recursive: true });
    await writeFile(undo, JSON.stringify({ id, blocks: current.blocks.map(wholeBlock) }, null, 1) + '\n', 'utf8');

    const updated = await c.updateBody<{ id: number; blocks: number; revision: boolean }>({
      id,
      blocks,
      baseModified: current.baseModified,
    });
    return {
      ok: true,
      id,
      blocks: updated.blocks,
      restoredFrom: file,
      undo,
      note: '撤到了那次写入之前。撤错了用 undo 那个文件再 restore 一次。',
    };
  });
}

// ---------------------------------------------------------------------------
// components / component：库里有哪些块、某一块要装什么
//
// 组件分三类，命令给的东西不一样：
//   配置型   有模板 + 字段（configTemplate + configSchema）→ 给字段、必填、示例
//   静态     只有模板（processedHtml），是排版骨架        → 给结构，照着写自己的
//   自生成   不在库里，AI 直接写 .html                    → 不用命令
// ---------------------------------------------------------------------------

/** `content components [--purpose hero]`：库里能复用的块，按用途分组。一次调用，不逐块分类。 */
function cmdComponentList(ctx: CmdCtx): Promise<Out> {
  return runWith(client, ctx, async c => {
    const all = await c.listComponents<ComponentEntry[]>();
    const items = (Array.isArray(all) ? all : []).filter(p => !p.locked);
    const purpose = (ctx.flags.get('purpose') ?? '').trim();
    const groups = groupByPurpose(items);
    if (purpose) {
      const picked = groups[purpose];
      if (!picked)
        return { ok: false, code: 'usage', message: `没有 ${purpose} 这一类。有：${Object.keys(groups).join('、')}` };
      return { ok: true, purpose, components: picked.length, items: picked.map(i => brief(i)) };
    }
    return {
      ok: true,
      components: items.length,
      groups: Object.fromEntries(Object.entries(groups).map(([name, list]) => [name, list.map(brief)])),
      note: '这是能复用的块，不是版式。要一块的字段用 content component <id>；这类页面该排哪几块，等版式目录（content layouts）上了再给。',
    };
  });
}

/** 列表里每块只带足够挑选的信息。 */
function brief(entry: ComponentEntry): { id: string; title?: string; description?: string } {
  return {
    id: entry.id,
    ...(entry.title ? { title: entry.title } : {}),
    ...(entry.description ? { description: entry.description.slice(0, 90) } : {}),
  };
}

/** `content component <id>`：配置型给字段和示例，静态型给骨架。 */
function cmdComponentDetail(ctx: CmdCtx): Promise<Out> {
  const id = ctx.positional[1];
  if (!id) throw new UsageError('Give a component id from `content components`.');
  return runWith(client, ctx, async c => {
    const all = await c.listComponents<ComponentEntry[]>();
    const entry = (Array.isArray(all) ? all : []).find(p => p.id === id || p.slug === id);
    if (!entry)
      return { ok: false, code: 'not_found', message: `组件库里没有 ${id}。用 content components 看有哪些。` };
    const compiled = await c.compiledComponent<{
      configTemplate?: string;
      configSchema?: Record<string, FieldSchema>;
      initialConfigData?: Record<string, unknown>;
      processedHtml?: string;
    }>(entry.slug);

    if (compiled.configTemplate) {
      return {
        ok: true,
        id: entry.id,
        kind: 'config',
        title: entry.title,
        note: '按字段填：写成 {"component": "<id>", "data": {…}}。required 是必填，example 是组件自带的示例，照它的语气写客户的。',
        fields: describeFields(compiled.configSchema ?? {}, compiled.initialConfigData ?? {}),
      };
    }
    return {
      ok: true,
      id: entry.id,
      kind: 'static',
      title: entry.title,
      note: '这是骨架：结构和 class 照它，文案换成客户的，写成 .html 块。每段文案要落在自己的标签里，客户端才能点着改。',
      skeleton: compiled.processedHtml ?? '',
    };
  });
}

export interface FieldInfo {
  key: string;
  label: string;
  type: string;
  required?: boolean;
  example?: string;
  choice?: string[];
  itemFields?: string[];
}

/** 组件字段 → 给 AI 看的清单。示例值截短，数组只说几项、每项有哪些字段。 */
export function describeFields(schema: Record<string, FieldSchema>, demo: Record<string, unknown>): FieldInfo[] {
  const out: FieldInfo[] = [];
  for (const [key, field] of Object.entries(schema)) {
    if (!field || field.hidden) continue;
    const info: FieldInfo = { key, label: field.label || key, type: field.type ?? 'text' };
    if (field.required) info.required = true;
    if (Array.isArray(field.options))
      info.choice = field.options.map(o => (typeof o === 'string' ? o : String(o?.value ?? ''))).filter(Boolean);
    if (field.itemSchema) info.itemFields = Object.keys(field.itemSchema);
    const sample = demo[key];
    if (Array.isArray(sample)) info.example = `[${sample.length} 项]`;
    else if (typeof sample === 'string') info.example = sample.length > 90 ? `${sample.slice(0, 90)}…` : sample;
    else if (typeof sample === 'number' || typeof sample === 'boolean') info.example = String(sample);
    out.push(info);
  }
  return out;
}

/** 按组件 id 里的词把候选分堆，方便 AI 找“讲流程的”“放数字的”。 */
function groupByPurpose(items: ComponentEntry[]): Record<string, ComponentEntry[]> {
  const buckets: Record<string, RegExp> = {
    hero: /hero/,
    trust: /logo|partner|cert/,
    products: /product|category|model/,
    process: /how-it-works|step|process|timeline/,
    proof: /testimonial|quote|press|stat|number|metric/,
    factory: /factory|about|culture|honor/,
    faq: /faq/,
    cta: /cta|contact-form|status-track/,
    media: /gallery|carousel|band|video|grid/,
  };
  const out: Record<string, ComponentEntry[]> = {};
  for (const [name, re] of Object.entries(buckets)) out[name] = items.filter(i => re.test(i.id)).slice(0, 12);
  return out;
}
