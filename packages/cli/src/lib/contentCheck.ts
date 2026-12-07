/**
 * `puffergo content check` — 只看不改：这一页（或整站）写完之后哪儿还空着、哪儿会点空。
 *
 * 分两层，和 validate 的分工是清楚的：
 *   validate  只认本地目录里的块，不连站点（写之前用）
 *   check     连站点读全文，判「这一页作为成品能不能交」（写之后用）
 *
 * 检查项一律来自站点自己：必填字段来自组件的 configSchema（插件从模板推出来的），
 * SEO 的建议来自 get-blocks 返回的 seo.checks（SEO 插件自己的规则）。
 * CLI 不重新发明任何一条阈值。
 */

import type { CmdCtx, Out } from './siteCmd';
import { client, runWith } from './siteCmd';
import { PRODUCT_TYPE } from './agentClient';
import type { FullBlock } from './blockInsert';

/** 一条发现：页内位置 + 怎么改。severity=error 是「不能交」，warn 是「该改」。 */
export interface Finding {
  id: number;
  page: string;
  path?: string;
  code: string;
  severity: 'error' | 'warn' | 'info';
  where: string;
  message: string;
  fix?: 'ai' | 'user';
}

interface FieldSchema {
  type?: string;
  label?: string;
  required?: boolean;
  hidden?: boolean;
  itemSchema?: Record<string, FieldSchema>;
}

interface Compiled {
  configTemplate?: string;
  configSchema?: Record<string, FieldSchema>;
}

interface PostItem {
  id: number;
  title?: string;
  link?: string;
  permalink?: string;
  status?: string;
  slug?: string;
}

type PageBlock = FullBlock & { kind: string; path: string };

export async function cmdContentCheck(ctx: CmdCtx): Promise<Out> {
  const target = ctx.positional[1];
  const typeFlag = (ctx.flags.get('type') ?? 'page').toLowerCase();
  const status = (ctx.flags.get('status') ?? 'publish').toLowerCase();
  if (!['page', 'post', 'all'].includes(typeFlag))
    return { ok: false, code: 'usage', message: '--type 只能是 page、post 或 all。' };
  const limit = Number(ctx.flags.get('limit') ?? '0') || 0;

  return runWith(client, ctx, async c => {
    // 1) 要检查哪些页
    let pages: PostItem[];
    if (target) {
      const id = /^\d+$/.test(target)
        ? Number(target)
        : (await c.findPosts<{ items?: PostItem[] }>({ url: absolute(c.siteUrl, target) })).items?.[0]?.id;
      if (!id) return { ok: false, code: 'not_found', message: `没有这一页：${target}` };
      pages = [{ id, title: target }];
    } else {
      const types = typeFlag === 'all' ? ['page', 'post'] : [typeFlag];
      pages = [];
      for (const type of types) {
        const res = await c.findPosts<{ items?: PostItem[] }>({ type, status });
        pages.push(...(res.items ?? []));
      }
      if (limit > 0) pages = pages.slice(0, limit);
      // 同一次列表偶尔会带重复项，按 id 去重，免得同一条问题报两遍。
      pages = [...new Map(pages.map(p => [p.id, p])).values()];
    }

    // 2) 站内已知地址：站内链接、菜单项都对着它比，没在里面的再去探一次活。
    // 草稿也算「这一页存在」——只是还没对访客可见，指过去是提醒，不是死链。
    const known = new Map<string, string>([['/', 'publish']]);
    for (const type of ['page', 'post', PRODUCT_TYPE]) {
      for (const status of ['publish', 'draft', 'future', 'private']) {
        const res = await c.findPosts<{ items?: PostItem[] }>({ type, status });
        for (const item of res.items ?? []) {
          const path = pathOfItem(item, c.siteUrl);
          if (!path || (path === '/' && known.has('/'))) continue;
          known.set(path, status);
        }
      }
    }

    // 3) 菜单：进不了菜单也没人链的页，等于藏在站里。
    const inMenu = new Set<string>();
    try {
      const chrome = await c.getChrome<Record<string, { menu?: unknown[]; items?: unknown[] }>>();
      for (const zone of ['header', 'footer']) {
        const nodes = (chrome?.[zone]?.menu ?? chrome?.[zone]?.items ?? []) as unknown[];
        walkLinks(nodes, url => {
          if (url && url.startsWith('/')) inMenu.add(pathOf(url, c.siteUrl));
        });
      }
    } catch {
      // 读不到菜单不拦着检查往下走：孤儿页那一条就跳过，别的照查。
    }

    // 4) 逐页读全文
    const compiledCache = new Map<string, Compiled | null>();
    const slugs = new Map<string, string>();
    const all = await c.listComponents<Array<{ id?: string; slug?: string }>>();
    for (const entry of Array.isArray(all) ? all : []) if (entry?.id && entry?.slug) slugs.set(entry.id, entry.slug);

    const findings: Finding[] = [];
    const inbound = new Map<string, Set<number>>();
    const deferred: Array<{ finding: Finding; url: string }> = [];
    let checked = 0;
    const skipped: Array<{ id: number; title?: string; reason: string }> = [];

    for (const post of pages) {
      let full: {
        title?: string;
        status?: string;
        permalink?: string;
        link?: string;
        blocks?: PageBlock[];
        seo?: { checks?: Array<Record<string, unknown>> };
      };
      try {
        full = await c.getBlockContents<typeof full>(post.id);
      } catch (e) {
        skipped.push({ id: post.id, title: post.title, reason: shortError(e) });
        continue;
      }
      const name = full.title || post.title || String(post.id);
      const blocks = Array.isArray(full.blocks) ? full.blocks : [];
      checked++;

      for (const check of full.seo?.checks ?? []) {
        findings.push({
          id: post.id,
          page: name,
          code: String(check.code ?? 'seo'),
          severity: 'warn',
          where: String(check.where ?? 'seo'),
          message: String(check.message ?? ''),
          fix: 'ai',
        });
      }

      const local: Finding[] = [];
      if (blocks.length === 0) {
        local.push({
          id: post.id,
          page: name,
          code: 'empty_page',
          severity: 'error',
          where: 'blocks',
          message: '这一页没有内容块。',
          fix: 'ai',
        });
      }

      let blockH1 = 0;
      let skeletonBlocks = 0;
      for (const block of blocks) {
        if (block.kind === 'config') {
          const component = block.component || block.templateId || '';
          if (!component) {
            // 旧版组件块：属性里没有 templateId，站点也认不出它是哪个组件。这类块只能整块重写，检测跳不过去也没意义。
            local.push({
              id: post.id,
              page: name,
              code: 'legacy_block',
              severity: 'warn',
              where: block.path,
              message: '旧版组件块（没有组件 id），检测跳过这一块；要改就整块换掉。',
              fix: 'ai',
            });
            continue;
          }
          const compiled = await compiledOf(component);
          if (!compiled) {
            local.push({
              id: post.id,
              page: name,
              code: 'unknown_component',
              severity: 'error',
              where: block.path,
              message: `组件 ${component} 不在站点组件库里。`,
              fix: 'ai',
            });
            continue;
          }
          blockH1 += countH1(compiled.configTemplate ?? '');
          local.push(...configFindings(post.id, name, block, compiled));
        } else if (block.kind === 'native') {
          // 建壳阶段每个区块都是 native（成品 HTML 空壳，只有标题）；换过内容的页面不会有这种块。
          skeletonBlocks += 1;
        } else if (block.kind === 'static') {
          const html = block.html ?? '';
          blockH1 += countH1(html);
          if (html.includes('data-pg-skeleton')) skeletonBlocks += 1;
          local.push(...staticFindings(post.id, name, block.path, html));
        } else if (block.kind === 'prose') {
          if (/lorem ipsum/i.test(block.markdown ?? '')) {
            local.push({
              id: post.id,
              page: name,
              code: 'placeholder_text',
              severity: 'error',
              where: block.path,
              message: '正文还是占位文字（lorem ipsum）。',
              fix: 'ai',
            });
          }
        }
        if (skeletonBlocks > 0 && block === blocks[blocks.length - 1]) {
          local.push({
            id: post.id,
            page: name,
            code: 'skeleton_left',
            severity: 'error',
            where: 'blocks',
            message: `这一页还有 ${skeletonBlocks} 个骨架占位块（data-pg-skeleton），没有换成真内容。`,
            fix: 'ai',
          });
        }
        for (const link of linksOf(block)) {
          const path = pathOf(link, c.siteUrl);
          if (!path) continue;
          if (known.has(path) && known.get(path) !== 'publish') {
            local.push({
              id: post.id,
              page: name,
              code: 'link_to_draft',
              severity: 'info',
              where: block.path,
              message: `链到 ${link}，那一页还是草稿（${known.get(path)}），发布前访客点开是空的。`,
              fix: 'ai',
            });
          }
          if (!known.has(path)) {
            deferred.push({
              url: link,
              finding: {
                id: post.id,
                page: name,
                code: 'dead_link',
                severity: 'error',
                where: block.path,
                message: `站内链接 ${link} 指向的页面不存在。`,
                fix: 'ai',
              },
            });
          }
          if (path !== pathOf(post.permalink ?? post.link ?? '', c.siteUrl)) {
            if (!inbound.has(path)) inbound.set(path, new Set());
            inbound.get(path)!.add(post.id);
          }
        }
      }
      // H1 以访客看到的页面为准：标题常常是模板/主题渲染的，只数内容块会误判。
      // 草稿打不开，就退回数内容块。
      const rendered = 'publish' === full.status ? await renderedHtml(full.permalink ?? post.permalink ?? '') : '';
      const h1 = rendered ? countH1(rendered) : blockH1;
      const where = rendered ? 'html' : 'blocks';
      if (h1 === 0)
        local.push({
          id: post.id,
          page: name,
          code: 'no_h1',
          severity: 'warn',
          where,
          message: '整页没有一个 H1，搜索会拿不准这一页讲什么。',
          fix: 'ai',
        });
      if (h1 > 1)
        local.push({
          id: post.id,
          page: name,
          code: 'many_h1',
          severity: 'warn',
          where,
          message: `整页有 ${h1} 个 H1（应该只有一个）。`,
          fix: 'ai',
        });
      findings.push(...local);
    }

    // 5) 站内死链：不在已知地址里的，实际探一次，免得把分类页、表单页误判成死链。
    const probed = new Map<string, boolean>();
    for (const item of deferred) {
      if (!probed.has(item.url)) probed.set(item.url, await alive(absolute(c.siteUrl, item.url)));
    }
    for (const item of deferred) {
      if (probed.get(item.url)) continue;
      findings.push(item.finding);
    }

    // 6) 孤儿页：发布了，但菜单里没有、也没有别的页链过来。
    if (inMenu.size > 0) {
      for (const post of pages) {
        const link = post.permalink ?? post.link;
        if (!link) continue;
        const path = pathOf(link, c.siteUrl);
        if (inMenu.has(path) || inbound.has(path)) continue;
        findings.push({
          id: post.id,
          page: post.title ?? String(post.id),
          code: 'orphan_page',
          severity: 'warn',
          where: 'menu',
          message: '菜单里没有这一页，站内也没有别的页链到它，访客翻不到。',
          fix: 'ai',
        });
      }
    }

    const rank = (f: Finding): number => (f.severity === 'error' ? 0 : f.severity === 'warn' ? 1 : 2);
    findings.sort((a, b) => rank(a) - rank(b));
    const errors = findings.filter(f => f.severity === 'error');
    const warns = findings.filter(f => f.severity === 'warn');
    const byCode: Record<string, number> = {};
    for (const f of findings) byCode[f.code] = (byCode[f.code] ?? 0) + 1;
    const shown = findings.slice(0, 100);
    return {
      ok: errors.length === 0,
      verdict: errors.length ? 'broken' : warns.length ? 'needs_work' : 'ok',
      pages: pages.length,
      checked,
      summary: `${checked} 页：${errors.length} 个必须改、${warns.length} 条建议。`,
      byCode,
      findings: shown,
      ...(findings.length > shown.length ? { truncated: findings.length - shown.length } : {}),
      ...(skipped.length ? { skipped } : {}),
      next: errors.length
        ? '按 findings 逐条改：content get <页> → 改块文件 → validate → apply。改完重跑 content check。'
        : '这一轮没查出必须改的。要发就发，要改就按 findings 里的建议。',
    } as Out;

    async function compiledOf(component: string): Promise<Compiled | null> {
      if (!component) return null;
      if (compiledCache.has(component)) return compiledCache.get(component) ?? null;
      const slug = slugs.get(component);
      let compiled: Compiled | null = null;
      if (slug) {
        try {
          compiled = await c.compiledComponent<Compiled>(slug);
        } catch {
          compiled = null;
        }
      }
      compiledCache.set(component, compiled);
      return compiled;
    }
  });
}

// ---------------------------------------------------------------------------
// 判错：纯函数，喂块和组件定义，出发现
// ---------------------------------------------------------------------------

/** 组件块的问题：必填空着、图片没 alt。 */
export function configFindings(id: number, page: string, block: PageBlock, compiled: Compiled): Finding[] {
  const out: Finding[] = [];
  const schema = compiled.configSchema ?? {};
  const data = (block.data ?? {}) as Record<string, unknown>;
  for (const [key, field] of Object.entries(schema)) {
    if (!field || typeof field !== 'object' || field.hidden) continue;
    const label = field.label || key;
    const value = data[key];
    if (field.required && isEmpty(value))
      out.push({
        id,
        page,
        code: 'missing_required',
        severity: 'error',
        where: `${block.path}.${key}`,
        message: `必填的「${label}」空着，这一块在页面上会是个洞。`,
        fix: 'ai',
      });
    if (typeof value === 'string' && /[\u200B-\u200D\uFEFF]/.test(value))
      out.push({
        id,
        page,
        code: 'invisible_text',
        severity: 'error',
        where: `${block.path}.${key}`,
        message: `「${label}」里有零宽字符，页面上看不见，但会被当成“已填写”。`,
        fix: 'ai',
      });
    if (field.type === 'array' && Array.isArray(value) && field.itemSchema) {
      value.forEach((row, i) => {
        if (!row || typeof row !== 'object') return;
        for (const [itemKey, itemField] of Object.entries(field.itemSchema ?? {})) {
          if (itemField?.required && isEmpty((row as Record<string, unknown>)[itemKey]))
            out.push({
              id,
              page,
              code: 'missing_required',
              severity: 'error',
              where: `${block.path}.${key}[${i}].${itemKey}`,
              message: `第 ${i + 1} 项缺「${itemField.label || itemKey}」。`,
              fix: 'ai',
            });
        }
      });
    }
    if (field.type === 'image' && value === '') {
      out.push({
        id,
        page,
        code: 'img_empty',
        severity: 'warn',
        where: `${block.path}.${key}`,
        message: `「${label}」没有配图。`,
        fix: 'ai',
      });
    }
    const altKey = `${key}Alt`;
    if (field.type === 'image' && value && schema[altKey] && isEmpty(data[altKey])) {
      out.push({
        id,
        page,
        code: 'img_no_alt',
        severity: 'warn',
        where: `${block.path}.${altKey}`,
        message: `「${label}」的图没写 alt 描述。`,
        fix: 'ai',
      });
    }
  }
  return out;
}

/** 静态块的问题：图没 alt、正文是占位。 */
export function staticFindings(id: number, page: string, path: string, html: string): Finding[] {
  const out: Finding[] = [];
  const images = html.match(/<img\b[^>]*>/gi) ?? [];
  let missing = 0;
  for (const img of images) {
    const alt = /alt\s*=\s*"([^"]*)"/i.exec(img);
    if (!alt || alt[1].trim() === '') missing++;
  }
  if (missing > 0)
    out.push({
      id,
      page,
      code: 'img_no_alt',
      severity: 'warn',
      where: path,
      message: `${missing} 张图没写 alt 描述（共 ${images.length} 张）。`,
      fix: 'ai',
    });
  if (/lorem ipsum/i.test(html))
    out.push({
      id,
      page,
      code: 'placeholder_text',
      severity: 'error',
      where: path,
      message: '这一块还是占位文字（lorem ipsum）。',
      fix: 'ai',
    });
  return out;
}

/** 这一块里所有站内链接：静态块的 href、组件数据里以 / 开头的地址。 */
export function linksOf(block: PageBlock): string[] {
  const out: string[] = [];
  if (block.kind === 'static') {
    for (const m of (block.html ?? '').matchAll(/<a\b[^>]*href\s*=\s*"([^"]+)"/gi)) out.push(m[1]!);
  }
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value.startsWith('/') && !value.startsWith('//')) out.push(value);
      return;
    }
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  if (block.kind === 'config') walk(block.data);
  return out.filter(
    link =>
      !/^(\/\/|#|mailto:|tel:|javascript:)/i.test(link) &&
      // 图片、附件、主题文件不是「页面」，探它们没意义。
      !/^\/(wp-content|wp-includes|wp-admin)\//i.test(link) &&
      !/\.(jpe?g|png|webp|gif|svg|pdf|mp4|webm|css|js|ico)(\?|#|$)/i.test(link),
  );
}

/** H1 个数：模板里有几个就看几个，跟渲染结果一致。 */
export function countH1(html: string): number {
  return (html.match(/<h1[\s>]/gi) ?? []).length;
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  // 零宽字符不能算“有内容”：Agent 曾用 U+200B 通过 eyebrow 必填校验。
  if (typeof value === 'string') return value.replace(/[\u200B-\u200D\uFEFF]/g, '').trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

// ---------------------------------------------------------------------------
// 地址
// ---------------------------------------------------------------------------

/**
 * 一条列表项的比较路径。草稿的 permalink 是 `?page_id=178` 这种，路径统一成 `/`，会把首页盖掉；
 * 所以带 ?page_id / ?p 的一律改用 slug 拼。
 */
export function pathOfItem(item: { permalink?: string; link?: string; slug?: string }, siteUrl: string): string {
  const link = item.permalink || item.link || '';
  if (!link) return item.slug ? `/${item.slug}` : '';
  if (/[?&](page_id|p)=\d+/.test(link)) return item.slug ? `/${item.slug}` : '';
  return pathOf(link, siteUrl);
}

/** 站内地址 → 比较用的路径（去域名、去锚点、去尾斜杠）。外站给 ''。 */
export function pathOf(link: string, siteUrl: string): string {
  if (!link) return '';
  if (/^(mailto:|tel:|javascript:)/i.test(link)) return '';
  let url: URL;
  try {
    url = new URL(link, siteUrl);
  } catch {
    return '';
  }
  if (new URL(siteUrl).host !== url.host) return '';
  const path = url.pathname.replace(/\/+$/, '') || '/';
  return path;
}

function absolute(siteUrl: string, link: string): string {
  return new URL(link, siteUrl).toString();
}

/** 发布页的 HTML，数 H1 用；取不到就当没有（退回数内容块）。 */
async function renderedHtml(url: string): Promise<string> {
  if (!url) return '';
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
    return res.ok ? await res.text() : '';
  } catch {
    return '';
  }
}

/** 探活：HEAD 不行就 GET，状态码 <400 才算活着。 */
async function alive(url: string): Promise<boolean> {
  for (const method of ['HEAD', 'GET'] as const) {
    try {
      const res = await fetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(8000) });
      if (method === 'HEAD' && (res.status === 405 || res.status === 501)) continue;
      return res.status < 400;
    } catch {
      if (method === 'GET') return false;
    }
  }
  return false;
}

function walkLinks(nodes: unknown, visit: (url?: string) => void): void {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const item = node as { link?: { url?: string }; url?: string; children?: unknown[] };
    visit(item.link?.url ?? item.url);
    if (Array.isArray(item.children)) walkLinks(item.children, visit);
  }
}

function shortError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  return message.slice(0, 160);
}
