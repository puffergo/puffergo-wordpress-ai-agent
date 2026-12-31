/**
 * `puffergo site verify <bundle-dir> --site <url>` — 搬完之后对账，只出报告，不改站。
 *
 * 为什么只报告：迁移能不能纠正，取决于源站有什么、目标站该长什么样，这两件事检查器都无权决定。
 * 检查器唯一能做对的事，是把「源」「目标」摆在一起，让不一致的地方自己显形，并把结论交给
 * 能改的那一侧（重跑导入、或者修迁移代码）。所以这里全部是读操作。
 *
 * 比的是四层，从便宜到贵：
 *   1. 内容清单   每类内容的地址集合（页面/文章/产品/案例/解决方案…）
 *   2. 站点外壳   页头页脚菜单的顺序与标题、模板选择、站点配置
 *   3. 页面活着   每个地址返回 200、没有源站域名残留
 *   4. 页面内容   每张图请求得到 200
 *
 * 不比较「图片地址是否逐字相同」：同一张图在两边各有各的编号与文件名，那正是迁移该做的事。
 */

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { client, runWith, type CmdCtx, type Out } from './siteCmd';
import { resolveSite } from './site';
import { originOf, readJson } from './siteBundle';

interface Row {
  item: string;
  source: string;
  target: string;
  ok: boolean;
}

interface MenuNode {
  title?: string;
  link?: { slug?: string; url?: string };
  children?: MenuNode[];
}

/** 菜单里每一项的标题，按渲染顺序摊平：少一项、顺序变了都看得出来。 */
function flattenTitles(nodes: MenuNode[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    const title = typeof node.title === 'string' ? node.title.trim() : '';
    if (title) out.push(title);
    if (Array.isArray(node.children)) out.push(...flattenTitles(node.children));
  }
  return out;
}

/** WordPress 自带的默认内容 + 导入自己建的博客列表页：不是搬漏，不该算问题。 */
const IGNORED_SLUGS = new Set(['sample-page', 'hello-world', 'privacy-policy', 'blog']);

function dropNoise(slugs: string[]): string[] {
  return slugs.filter(slug => !IGNORED_SLUGS.has(slug));
}

function sameSet(a: string[], b: string[]): boolean {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function diffSet(a: string[], b: string[]): string[] {
  const onlyB = new Set(b);
  const onlyA = new Set(a);
  const missing = a.filter(v => !onlyB.has(v));
  const extra = b.filter(v => !onlyA.has(v));
  return [...missing.map(v => `缺 ${v}`), ...extra.map(v => `多 ${v}`)];
}

export async function cmdSiteVerify(ctx: CmdCtx): Promise<Out> {
  const arg = ctx.positional[0];
  if (!arg) {
    return {
      ok: false,
      code: 'usage',
      fix: 'ai',
      message: 'usage: puffergo site verify <bundle-dir> --site <url>',
    };
  }
  const site = await resolveSite(ctx.dir, ctx.flags.get('site'));
  const bundleDir = resolve(ctx.dir, arg);
  if (!existsSync(join(bundleDir, 'manifest.json'))) {
    return { ok: false, code: 'bundle_missing', fix: 'user', message: `${bundleDir} 不是内容包。` };
  }

  return runWith(client, ctx, async c => {
    const origin = originOf(c.siteUrl);
    const auth = `Basic ${Buffer.from(`${site.config.username}:${site.config.appPassword}`).toString('base64')}`;
    const rows: Row[] = [];
    const add = (item: string, source: string, target: string, ok: boolean) => rows.push({ item, source, target, ok });

    // ---- 1. 内容清单 -------------------------------------------------------------------------
    const countByType = new Map<string, string[]>();
    const addSlugs = (type: string, slugs: string[]) => {
      const list = countByType.get(type) ?? [];
      countByType.set(type, [...list, ...slugs]);
    };
    for (const entry of await readDirEntries(join(bundleDir, 'pages'), 'page.json')) addSlugs('page', [entry.slug]);
    for (const entry of await readDirEntries(join(bundleDir, 'posts'), 'post.json')) addSlugs('post', [entry.slug]);
    const productDir = join(bundleDir, 'products');
    if (existsSync(productDir)) {
      for (const file of await readdir(productDir)) {
        if (!file.endsWith('.json') || file === 'categories.json') continue;
        const product = await readJson<{ key?: string; slug?: string }>(join(productDir, file)).catch(() => null);
        const slug = product?.slug ?? product?.key ?? '';
        if (slug) addSlugs('puffergo_product', [slug]);
      }
    }
    const contentDir = join(bundleDir, 'content');
    if (existsSync(contentDir)) {
      for (const type of await readdir(contentDir)) {
        const entries = await readDirEntries(join(contentDir, type), 'item.json');
        if (entries.length)
          addSlugs(
            type,
            entries.map(e => e.slug),
          );
      }
    }
    for (const [type, slugs] of countByType) {
      let target: string[] = [];
      try {
        const found = await c.findPosts<{ items?: Array<{ slug?: string }> }>({ type });
        target = (found.items ?? []).map(i => String(i.slug ?? '')).filter(Boolean);
      } catch (e) {
        add(type, `${slugs.length} 条`, `读不到（${e instanceof Error ? e.message : String(e)}）`, false);
        continue;
      }
      const kept = dropNoise(target);
      const ok = sameSet(slugs, kept);
      add(
        type,
        `${slugs.length} 条`,
        `${kept.length} 条${ok ? '' : `｜${diffSet(slugs, kept).slice(0, 6).join('、')}`}`,
        ok,
      );
    }

    // ---- 2. 站点外壳：菜单 ---------------------------------------------------------------
    for (const target of ['header', 'footer'] as const) {
      const file = join(bundleDir, 'menus', `${target}.json`);
      if (!existsSync(file)) continue;
      const bundled = await readJson<{ menu?: MenuNode[] }>(file).catch(() => null);
      const want = flattenTitles(bundled?.menu ?? []);
      let got: string[] = [];
      try {
        const chrome = await c.getChrome<Record<string, { menu?: MenuNode[] }>>();
        got = flattenTitles(chrome[target]?.menu ?? []);
      } catch {
        add(`${target} 菜单`, `${want.length} 项`, '读不到', false);
        continue;
      }
      const ok = want.length === got.length && want.every((t, i) => t === got[i]);
      add(
        `${target} 菜单`,
        want.join(' / '),
        ok
          ? `${got.length} 项，顺序一致`
          : `${got.length} 项｜${diffSet(want, got).slice(0, 6).join('、') || '顺序不同'}`,
        ok,
      );
    }

    // ---- 2. 站点外壳：模板与配置 -----------------------------------------------------------
    const bundledConfig = await readJson<{ providers?: Record<string, { options?: Record<string, unknown> }> }>(
      join(bundleDir, 'config.json'),
    ).catch(() => null);
    if (bundledConfig?.providers) {
      let targetConfig: Record<string, unknown> = {};
      try {
        const res = await fetch(`${origin}/wp-json/puffergo/v1/site-config`, {
          headers: { Authorization: auth },
          signal: AbortSignal.timeout(30_000),
        });
        const body = (await res.json().catch(() => ({}))) as {
          providers?: Record<string, { options?: Record<string, unknown> }>;
        };
        targetConfig = body.providers?.puffergo?.options ?? {};
      } catch {
        /* reported below as unreadable */
      }
      const sourceOptions = bundledConfig.providers.puffergo?.options ?? {};
      const names = Object.keys(sourceOptions);
      if (!names.length) add('站点配置', '包内没有', '—', true);
      for (const name of names) {
        const want = sourceOptions[name];
        const got = targetConfig[name];
        // 图片类配置：两边各指自己上传的那张，编号和地址本来就该不同。只查它别指回源站。
        const refersToImage = holdsImageReference(want);
        if (refersToImage) {
          const residue = typeof got === 'string' && got.includes('playground.local');
          add(name, '图片引用', residue ? '指回源站' : '指向目标站自己的图', !residue);
          continue;
        }
        const ok = JSON.stringify(want) === JSON.stringify(got);
        add(name, String(want).slice(0, 40), ok ? '一致' : `${String(got).slice(0, 40)}`, ok);
      }
      // 模板选择在配置里，但值得单独一行，因为它最容易整段丢
      const slots = ['puffergo_template_header', 'puffergo_template_footer', 'puffergo_template_product-archive'];
      const slotOk = slots.every(s => JSON.stringify(sourceOptions[s]) === JSON.stringify(targetConfig[s]));
      add(
        '模板选择',
        slots.map(s => String(sourceOptions[s] ?? '—')).join(' / '),
        slotOk ? '一致' : slots.map(s => String(targetConfig[s] ?? '缺')).join(' / '),
        slotOk,
      );
    }

    // ---- 3+4. 页面活着 + 页面上的图 --------------------------------------------------------
    const links = await targetLinks(c);
    for (const link of links) {
      let status: number | string = 'error';
      let html = '';
      try {
        const res = await fetch(link, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
        status = res.status;
        if (res.ok) html = await res.text();
      } catch (e) {
        status = e instanceof Error ? e.message : 'error';
      }
      const alive = status === 200;
      add(`页面 ${shortPath(link)}`, '200', String(status), alive);
      if (!alive) continue;
      const residue = html.includes('playground.local');
      if (residue) add(`残留 ${shortPath(link)}`, '不含源站域名', '含源站域名', false);
      const images = [...new Set(extractImages(html, origin))];
      const broken: string[] = [];
      for (const image of images) {
        try {
          const res = await fetch(image, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
          if (!res.ok) broken.push(`${res.status} ${image.split('/').pop()}`);
        } catch {
          broken.push(`打不开 ${image.split('/').pop()}`);
        }
      }
      if (broken.length) add(`图片 ${shortPath(link)}`, `${images.length} 张`, broken.slice(0, 4).join('、'), false);
    }

    const problems = rows.filter(r => !r.ok);
    return {
      ok: problems.length === 0,
      site: c.siteUrl,
      bundle: bundleDir,
      summary: { checks: rows.length, problems: problems.length },
      problems,
      next:
        problems.length === 0
          ? '对账通过：内容、菜单、模板、配置、页面与图片都和内容包一致。'
          : `有 ${problems.length} 项不一致，见 problems。检查器不改站：要么重跑导入，要么修迁移代码后重跑。`,
    };
  });
}

/** 目标站所有公开地址：每类内容一条。 */
async function targetLinks(c: Awaited<ReturnType<typeof client>>): Promise<string[]> {
  const out = new Set<string>();
  for (const type of ['page', 'post', 'puffergo_product', 'puffergo_case', 'puffergo_solution']) {
    try {
      const found = await c.findPosts<{ items?: Array<{ link?: string }> }>({ type, status: 'publish' });
      for (const item of found.items ?? []) if (item.link) out.add(item.link);
    } catch {
      /* 没有这个内容类型就跳过 */
    }
  }
  return [...out];
}

/** 配置值里是否存着一张图（{id,url}），可能还套在 JSON 字符串里。 */
function holdsImageReference(value: unknown): boolean {
  const looks = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.some(looks);
    if (v && typeof v === 'object') {
      const record = v as Record<string, unknown>;
      if (typeof record.url === 'string' && 'id' in record) return true;
      return Object.values(record).some(looks);
    }
    return false;
  };
  if (looks(value)) return true;
  if (typeof value === 'string' && (value.trim().startsWith('{') || value.trim().startsWith('['))) {
    try {
      return looks(JSON.parse(value));
    } catch {
      return false;
    }
  }
  return false;
}

function extractImages(html: string, origin: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/<img[^>]+src="([^"]+)"/gi)) {
    const url = match[1];
    if (url.startsWith(origin)) found.push(url);
  }
  return found;
}

function shortPath(url: string): string {
  try {
    return new URL(url).pathname || '/';
  } catch {
    return url;
  }
}

async function readDirEntries(dir: string, file: string): Promise<Array<{ slug: string }>> {
  if (!existsSync(dir)) return [];
  const out: Array<{ slug: string }> = [];
  for (const name of await readdir(dir)) {
    const entry = await readJson<{ slug?: string }>(join(dir, name, file)).catch(() => null);
    if (entry?.slug) out.push({ slug: entry.slug });
  }
  return out;
}
