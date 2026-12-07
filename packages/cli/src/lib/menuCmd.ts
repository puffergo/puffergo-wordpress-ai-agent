/**
 * `puffergo menu` — 头部/页脚菜单，一份文件，一个事实源。
 *
 * 为什么不是「每次从 plan 推导」：菜单是站点的骨架，页只是素材。用户会想加一个阿里店铺、
 * 一个 LinkedIn、一个条款页；这些不长在 plan 里，但都长在菜单里。所以菜单是一份独立的
 * `menu.json`，plan 只是它的一次性初稿来源：
 *
 *   init   初稿：从 plan 取，和站点现状对齐（保住已有 id）
 *   check  校验格式 + 干跑：会建什么、会改什么、站点上有但文件没提的（不动）
 *   health 只读体检：入口覆盖、层级、一级项数量、重复、页脚联系方式……给出改法，不改文件
 *   apply  写：把文件推到站点，回写 id
 *
 * 三条铁律：
 *  - 菜单里子项由系统实时填的节点（产品下拉），文件只留标记 `dynamic`，**子项不写**；
 *    校验发现有人塞子项就报错，apply 主动剥掉。
 *  - 永远不删。文件没提到的项留在站点上（leftAlone），删是 wp-admin 的事。
 *  - 改菜单只有一条路：改 `menu.json` → check → apply。health 只出结论，不写文件。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { AgentClient } from './agentClient';
import { client, errorOutput, CodedError, type CmdCtx, type Out } from './siteCmd';
import { checkPlan, MENU_DYNAMIC, type SitePlan } from './planCmd';

export const MENU_USAGE =
  'puffergo menu <init [--from plan|site] [--out menu.json] | check [menu.json] | health [menu.json] | apply [menu.json]> [--allow-duplicates] [--allow-dead-links] [--dir <workdir>] [--site <url>]';

const MENU_VERSION = 1;

type Link = { slug?: string; url?: string };

export interface MenuNode {
  id?: number;
  title?: string;
  link?: Link;
  description?: string;
  target?: string;
  attrTitle?: string;
  /** 子项不落盘，由站点实时填（目前只有产品分类）。 */
  dynamic?: string;
  children?: MenuNode[];
}

export interface MenuFile {
  menuVersion?: number;
  site?: string;
  header?: MenuNode[];
  footer?: MenuNode[];
  headerMenuId?: number;
  footerMenuId?: number;
}

interface Issue {
  code: string;
  severity: 'error' | 'warn' | 'info';
  where: string;
  message: string;
  fix: 'ai' | 'user';
  suggest?: string;
}

// ---------------------------------------------------------------------------
// 路径与节点：内部统一用 "/path" 比较，外部链接永远不动
// ---------------------------------------------------------------------------

/**
 * 站点地址：WordPress 存菜单时常把站内链接存成绝对地址（https://site/about/）。
 * 判断「站内/站外」必须先知道站点自己的 origin，否则会把站内链接当成外链。
 */
let SITE_ORIGIN = '';
function setOrigin(siteUrl: string): void {
  try {
    SITE_ORIGIN = new URL(siteUrl).origin;
  } catch {
    SITE_ORIGIN = '';
  }
}

/** 站内路径：去掉结尾斜杠，根是 "/"。外部链接（别的域名 / mailto / tel）返回空串。 */
function toPath(link: Link | undefined): string {
  const slug = (link?.slug ?? '').trim();
  const url = (link?.url ?? '').trim();
  if (/^(mailto:|tel:)/i.test(url)) return '';
  const raw = slug || url;
  if (!raw || raw === '#') return '';
  if (/^(https?:)?\/\//i.test(raw)) {
    const abs = raw.startsWith('//') ? `https:${raw}` : raw;
    if (!SITE_ORIGIN || !abs.startsWith(SITE_ORIGIN)) return '';
    try {
      return new URL(abs).pathname.replace(/\/+$/, '') || '/';
    } catch {
      return '';
    }
  }
  const path = raw.startsWith('/') ? raw : `/${raw}`;
  return path.replace(/\/+$/, '') || '/';
}

function isExternal(node: MenuNode): boolean {
  const url = (node.link?.url ?? '').trim();
  if (/^(mailto:|tel:)/i.test(url)) return true;
  if (!/^(https?:)?\/\//i.test(url)) return false;
  const abs = url.startsWith('//') ? `https:${url}` : url;
  return !SITE_ORIGIN || !abs.startsWith(SITE_ORIGIN);
}

/** 写文件时把站内绝对地址收成路径：换域名、换协议都不影响这份文件。 */
function normalizeLinks(nodes: MenuNode[]): MenuNode[] {
  return nodes.map(node => {
    const out: MenuNode = { ...node };
    const p = toPath(node.link);
    if (p && isExternal(node) === false) out.link = { url: p };
    if (out.children?.length) out.children = normalizeLinks(out.children);
    return out;
  });
}

function walk(
  nodes: MenuNode[] | undefined,
  fn: (node: MenuNode, parent: MenuNode | null, depth: number, at: string) => void,
  parent: MenuNode | null = null,
  depth = 1,
  prefix = 'menu',
): void {
  (nodes ?? []).forEach((node, i) => {
    const at = `${prefix}[${i}]`;
    fn(node, parent, depth, at);
    if (node.children?.length) walk(node.children, fn, node, depth + 1, `${at}.children`);
  });
}

// ---------------------------------------------------------------------------
// 读文件
// ---------------------------------------------------------------------------

async function readMenu(dir: string, file?: string): Promise<{ file: MenuFile; path: string }> {
  const path = resolve(dir, file ?? 'menu.json');
  if (!existsSync(path)) {
    throw new CodedError(
      'no_file',
      `没有 ${path}。先跑 \`puffergo menu init\` 生成初稿（可以从 plan 取），之后以这个文件为准。`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    throw new CodedError('invalid_json', `menu.json 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new CodedError('invalid_json', 'menu.json 顶层必须是 {"menuVersion":1,"header":[…],"footer":[…]}。');
  }
  const o = json as MenuFile;
  if (o.menuVersion !== MENU_VERSION) {
    throw new CodedError(
      'invalid_json',
      `menuVersion 必须是 ${MENU_VERSION}（当前：${o.menuVersion ?? '空'}）。旧格式不要手改，删掉重新 \`menu init\`。`,
    );
  }
  if (!Array.isArray(o.header) && !Array.isArray(o.footer)) {
    throw new CodedError('invalid_json', 'header 和 footer 至少要有一个，且都得是数组。');
  }
  return { file: { ...o, header: o.header ?? [], footer: o.footer ?? [] }, path };
}

// ---------------------------------------------------------------------------
// 校验：只判格式，不判好坏（好坏是 health 的事）
// ---------------------------------------------------------------------------

export function checkMenu(file: MenuFile): Issue[] {
  const issues: Issue[] = [];
  const err = (code: string, where: string, message: string, suggest?: string) =>
    issues.push({ code, severity: 'error', where, message, fix: 'ai', ...(suggest ? { suggest } : {}) });
  const warn = (code: string, where: string, message: string, suggest?: string) =>
    issues.push({ code, severity: 'warn', where, message, fix: 'ai', ...(suggest ? { suggest } : {}) });

  // 重复只在同级里算：插件的重复判定也是「同一个父项下同一个地址」。
  // 父项 About Us 和它下面的 Company 指向同一页是合法结构，不能报错。
  const checkList = (nodes: MenuNode[], prefix: string, depth: number): void => {
    const byPath = new Map<string, string>();
    const byTitle = new Map<string, string>();
    nodes.forEach((node, i) => {
      const at = `${prefix}[${i}]`;
      const title = (node.title ?? '').trim();
      if (!title) err('missing_title', `${at}.title`, '菜单项要有 title。');
      const link = node.link ?? {};
      if (!((link.slug ?? '').trim() || (link.url ?? '').trim()))
        err('missing_link', `${at}.link`, `「${title || at}」没有落地页：link.slug（站内）或 link.url（外部）二选一。`);

      const key = isExternal(node) ? (link.url ?? '').trim() : toPath(link);
      if (key) {
        const twin = byPath.get(key);
        if (twin) warn('duplicate_link', at, `同级里「${twin}」和「${title || at}」指向同一个地址 ${key}。`);
        else byPath.set(key, title || at);
      }
      if (title) {
        if (byTitle.has(title)) warn('duplicate_title', at, `同级有两个「${title}」，用户分不清。`);
        else byTitle.set(title, at);
      }

      if (node.dynamic) {
        if (!MENU_DYNAMIC.has(node.dynamic))
          err('bad_dynamic', at, `dynamic 只能是 ${[...MENU_DYNAMIC].join(' / ')}，收到「${node.dynamic}」。`);
        if (node.children?.length)
          err(
            'dynamic_children',
            `${at}.children`,
            `「${title}」的子项由站点实时生成，文件里不能写子项（站点会覆盖掉，白写）。删掉 children，只留 "dynamic": "product-categories"。`,
          );
      }
      if (depth > 3) warn('too_deep', at, `「${title}」在第 ${depth} 层，超过 3 层的菜单在手机上基本点不到。`);
      if (node.children?.length) checkList(node.children, `${at}.children`, depth + 1);
    });
  };

  checkList(file.header ?? [], 'header', 1);
  checkList(file.footer ?? [], 'footer', 1);

  if (!(file.header ?? []).length) warn('header_empty', 'header', '头部菜单是空的，站点没有导航。');
  if (!(file.footer ?? []).length) warn('footer_empty', 'footer', '页脚菜单是空的。');
  return issues;
}

// ---------------------------------------------------------------------------
// 转成插件吃的那份：剥掉 dynamic 标记和它的子项
// ---------------------------------------------------------------------------

function toTransfer(nodes: MenuNode[] | undefined): unknown[] {
  return (nodes ?? []).map(node => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'dynamic' || k === 'children') continue;
      if (v === undefined || v === null || v === '') continue;
      out[k] = v;
    }
    if (!node.dynamic && node.children?.length) out.children = toTransfer(node.children);
    return out;
  });
}

/** apply 回来后把 dynamic 标记按路径补回去：站点不知道这个字段，是文件自己的。 */
function restoreDynamic(next: MenuNode[], local: MenuNode[]): MenuNode[] {
  const byPath = new Map<string, string>();
  walk(local, node => {
    const p = toPath(node.link);
    if (p && node.dynamic) byPath.set(p, node.dynamic);
  });
  const apply = (nodes: MenuNode[] | undefined): MenuNode[] =>
    (nodes ?? []).map(node => {
      const p = toPath(node.link);
      const dyn = p ? byPath.get(p) : undefined;
      const out: MenuNode = { ...node };
      if (dyn && !out.children?.length) out.dynamic = dyn;
      else delete out.dynamic;
      if (out.children?.length) out.children = apply(out.children);
      return out;
    });
  return apply(next);
}

// ---------------------------------------------------------------------------
// init：初稿。plan 定顺序和文案，站点只贡献 id
// ---------------------------------------------------------------------------

interface PlanMenuItem {
  title?: string;
  path?: string;
  dynamic?: string;
  children?: PlanMenuItem[];
}

function fromPlanNodes(items: PlanMenuItem[] | undefined): MenuNode[] {
  return (items ?? []).map(item => {
    const node: MenuNode = { title: item.title ?? '', link: { url: item.path ?? '' } };
    if (item.dynamic) node.dynamic = item.dynamic;
    if (item.children?.length && !item.dynamic) node.children = fromPlanNodes(item.children);
    return node;
  });
}

/** 站点现状：url → id，用来把初稿对到已有菜单项上（保住 id，第二次就不会重复创建）。 */
function liveIds(
  res: unknown,
  target: 'header' | 'footer',
): { idByPath: Map<string, number>; nodes: MenuNode[]; menuId: number } {
  const payload = (
    res as Record<
      string,
      { items?: Array<{ id?: number; title?: string; url?: string }>; menu?: MenuNode[]; menuId?: number }
    >
  )[target];
  const idByPath = new Map<string, number>();
  for (const item of payload?.items ?? []) {
    const p = toPath({ url: item.url });
    if (p && typeof item.id === 'number' && !idByPath.has(p)) idByPath.set(p, item.id);
  }
  return { idByPath, nodes: payload?.menu ?? [], menuId: payload?.menuId ?? 0 };
}

/** 初稿定顺序与文案；站点上有、初稿没提的项按原顺序附在最后，不丢。 */
function mergeSeed(seed: MenuNode[], live: MenuNode[]): MenuNode[] {
  const used = new Set<string>();
  const take = (nodes: MenuNode[]): MenuNode[] =>
    nodes.map(node => {
      const p = toPath(node.link);
      if (p) used.add(p);
      const out: MenuNode = { ...node };
      if (node.children?.length) out.children = take(node.children);
      return out;
    });
  const merged = take(seed);
  const extra = live.filter(node => {
    const p = toPath(node.link);
    return p ? !used.has(p) : true;
  });
  if (extra.length) {
    // 保留站点自己的项，但去掉 id 之外的空字段噪声
    for (const node of extra) merged.push(node);
  }
  return attachIds(merged, live);
}

function attachIds(nodes: MenuNode[], live: MenuNode[]): MenuNode[] {
  // 同一个地址可以出现两次（About Us 和它下面的 Company 都指向 /about），所以每个地址存一队，
  // 按遍历顺序一个一个领，领过的 id 不再给别人——否则子项会拿到父项的 id，把父项改掉。
  const index = new Map<string, MenuNode[]>();
  walk(live, node => {
    const p = toPath(node.link);
    if (p) index.set(p, [...(index.get(p) ?? []), node]);
  });
  const assign = (list: MenuNode[]): MenuNode[] =>
    list.map(node => {
      const p = toPath(node.link);
      const queue = p ? index.get(p) : undefined;
      const hit = queue?.shift();
      const out: MenuNode = { ...node };
      if (hit?.id) out.id = hit.id;
      if (out.children?.length) out.children = assign(out.children);
      return out;
    });
  return assign(nodes);
}

export async function cmdMenuInit(ctx: CmdCtx): Promise<Out> {
  const from = (ctx.flags.get('from') ?? '').trim();
  if (from && from !== 'plan' && from !== 'site') {
    return { ok: false, code: 'usage', message: `--from 只能是 plan 或 site（当前：${from}）。` };
  }
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return errorOutput(e);
  }
  setOrigin(c.siteUrl);

  const planPath = resolve(ctx.dir, 'plan.json');
  const usePlan = from === 'plan' || (!from && existsSync(planPath));
  let plan: SitePlan | undefined;
  if (usePlan) {
    if (!existsSync(planPath)) {
      return {
        ok: false,
        code: 'no_file',
        message: `没有 ${planPath}。先 \`puffergo plan get --set <setId>\`，或改用 \`--from site\` 只按站点现状生成。`,
      };
    }
    try {
      plan = JSON.parse(await readFile(planPath, 'utf8')) as SitePlan;
    } catch (e) {
      return {
        ok: false,
        code: 'parse',
        message: `plan.json 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const { errors } = checkPlan(plan);
    if (errors.length)
      return { ok: false, code: 'bad_plan', message: 'plan.json 没通过校验，先用它生成初稿会带错误进来。', errors };
  }

  try {
    const live = await c.getChrome<unknown>();
    const headerLive = liveIds(live, 'header');
    const footerLive = liveIds(live, 'footer');

    const headerSeed = plan?.menu?.length ? fromPlanNodes(plan.menu as PlanMenuItem[]) : headerLive.nodes;
    const footerSeed = plan?.footer?.length
      ? (plan.footer as Array<{ title?: string; path?: string; links?: PlanMenuItem[] }>).map(col => ({
          title: col.title ?? '',
          // 页脚一级项是列标题：不跳转，只当分组（"#" 就是插件的「纯标签」约定）
          link: { url: '#' },
          children: fromPlanNodes(col.links),
        }))
      : footerLive.nodes;

    const header = normalizeLinks(mergeSeed(headerSeed, headerLive.nodes));
    const footer = normalizeLinks(mergeSeed(footerSeed, footerLive.nodes));

    const file: MenuFile = {
      menuVersion: MENU_VERSION,
      site: c.siteUrl,
      headerMenuId: headerLive.menuId,
      footerMenuId: footerLive.menuId,
      header,
      footer,
    };
    const out = resolve(ctx.dir, ctx.flags.get('out') ?? 'menu.json');
    await writeFile(out, JSON.stringify(file, null, 2) + '\n', 'utf8');

    // 初稿里指向的站内路径，站点上现在有没有对应页面：只报告，不替用户删
    // （页面可能是还没建，也可能是产品/博客/方案这类归档页——归档页本来就不在页面列表里）。
    let unresolved: string[] = [];
    try {
      const known = new Set((await listPages(c)).map(pg => toPath({ url: pg.permalink })).filter(Boolean));
      const seen = new Set<string>();
      walk([...header, ...footer], node => {
        if (node.dynamic) return;
        const p = toPath(node.link);
        if (p && p !== '/' && !known.has(p)) seen.add(p);
      });
      unresolved = [...seen];
    } catch {
      // 读不到页面列表不影响初稿：已写好的文件仍然可用
    }

    const count = (nodes: MenuNode[]): number => nodes.reduce((n, node) => n + 1 + count(node.children ?? []), 0);
    const dynamic = (nodes: MenuNode[]): string[] => {
      const out: string[] = [];
      walk(nodes, node => {
        if (node.dynamic) out.push(node.title ?? toPath(node.link));
      });
      return out;
    };
    const dyn = [...dynamic(header), ...dynamic(footer)];

    return {
      ok: true,
      site: c.siteUrl,
      file: out,
      header: { items: count(header), menuId: headerLive.menuId },
      footer: { items: count(footer), menuId: footerLive.menuId },
      sources: usePlan ? ['plan.json', 'site'] : ['site'],
      ...(dyn.length
        ? { dynamic: dyn, dynamicNote: `${dyn.join('、')} 的子项由站点实时生成（产品分类），文件里不写。` }
        : {}),
      ...(unresolved.length
        ? {
            unresolvedPaths: unresolved,
            unresolvedNote: `这些初稿里的站内路径，站点页面列表里没有对应页面：${unresolved.join('、')}。产品/博客/方案这类归档页本来就不在页面列表里，属正常；其余是页面还没建——先挂上可以，但 apply 后会成为死链，最好先建页或删掉这几项。`,
          }
        : {}),
      note: '这份 menu.json 从现在起是菜单的唯一事实源：加第三方链接、改标题、删项、调顺序都改它。plan.json 以后不再影响菜单。',
      next: '`puffergo menu check` 干跑，再 `puffergo menu apply` 写入。想先看菜单合不合理，跑 `puffergo menu health`。',
    } as Out;
  } catch (e) {
    return errorOutput(e);
  }
}

// ---------------------------------------------------------------------------
// check：格式 + 干跑
// ---------------------------------------------------------------------------

export async function cmdMenuCheck(ctx: CmdCtx): Promise<Out> {
  let parsed: { file: MenuFile; path: string };
  try {
    parsed = await readMenu(ctx.dir, ctx.flags.get('file') ?? ctx.positional[0]);
  } catch (e) {
    return errorOutput(e);
  }
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return errorOutput(e);
  }
  setOrigin(c.siteUrl);
  // 站内/站外的判断依赖站点地址，所以放在拿到 client 之后
  const issues = checkMenu(parsed.file);
  const errors = issues.filter(i => i.severity === 'error');
  if (errors.length) {
    return {
      ok: false,
      code: 'bad_menu',
      file: parsed.path,
      errors,
      warnings: issues.filter(i => i.severity === 'warn'),
    };
  }
  try {
    const targets: Array<'header' | 'footer'> = ['header', 'footer'];
    const report: Record<string, unknown> = {};
    let skippedAll: unknown[] = [];
    for (const target of targets) {
      const nodes = toTransfer(parsed.file[target]);
      const res = await c.planChrome<{
        changes?: Array<{ op?: string }>;
        skipped?: unknown[];
        kept?: number;
        leftAlone?: unknown[];
        warnings?: string[];
        menuId?: number;
      }>(target, nodes);
      report[target] = {
        menuId: res.menuId ?? 0,
        create: (res.changes ?? []).filter(ch => ch?.op === 'create').length,
        update: (res.changes ?? []).filter(ch => ch?.op === 'update').length,
        kept: res.kept ?? 0,
        skipped: res.skipped ?? [],
        leftAlone: res.leftAlone ?? [],
        warnings: res.warnings ?? [],
      };
      skippedAll = skippedAll.concat(res.skipped ?? []);
    }
    const out: Out = {
      ok: true,
      dry: true,
      site: c.siteUrl,
      file: parsed.path,
      ...report,
      warnings: issues.filter(i => i.severity === 'warn'),
    };
    const allowDuplicates = ctx.flags.get('allow-duplicates') === 'true';
    const blocking = allowDuplicates
      ? skippedAll.filter(item => (item as { reason?: string })?.reason !== 'duplicate')
      : skippedAll;
    if (blocking.length) {
      return {
        ...out,
        ok: false,
        code: 'menu_skipped',
        fix: 'ai',
        message: `${blocking.length} 个节点会被跳过——读到原因、改 menu.json（或有意删掉），再 check 一次。`,
        skipped: blocking,
      };
    }
    if (skippedAll.length) {
      out.allowed = skippedAll;
      out.note = `${skippedAll.length} 个重复节点按 --allow-duplicates 放行（菜单项已存在或刻意重复）。`;
    }
    const dynamic = [...(parsed.file.header ?? []), ...(parsed.file.footer ?? [])]
      .filter(n => n.dynamic)
      .map(n => n.title);
    return {
      ...out,
      ...(dynamic.length ? { dynamic: dynamic.map(t => `${t}：子项由站点实时填充，不写入`) } : {}),
      next: '没问题就 `puffergo menu apply`。',
    };
  } catch (e) {
    return errorOutput(e);
  }
}

// ---------------------------------------------------------------------------
// health：只读体检，出结论和改法，不改文件
// ---------------------------------------------------------------------------

interface PageRef {
  id: number;
  title: string;
  permalink: string;
}

async function listPages(c: AgentClient): Promise<PageRef[]> {
  const out: PageRef[] = [];
  for (let page = 1; page < 40; page++) {
    const res = await c.findPosts<{ items?: PageRef[]; pages?: number }>({ type: 'page', status: 'publish', page });
    out.push(...(res.items ?? []));
    if (!res.pages || page >= res.pages) break;
  }
  return out;
}

export async function cmdMenuHealth(ctx: CmdCtx): Promise<Out> {
  const fileArg = ctx.flags.get('file') ?? ctx.positional[0];
  const hasFile = existsSync(resolve(ctx.dir, fileArg ?? 'menu.json'));
  let parsed: { file: MenuFile; path: string } | null = null;
  if (fileArg || hasFile) {
    try {
      parsed = await readMenu(ctx.dir, fileArg);
    } catch (e) {
      return errorOutput(e);
    }
  }
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return errorOutput(e);
  }
  setOrigin(c.siteUrl);

  const issues: Issue[] = [];
  const add = (i: Issue) => issues.push(i);

  try {
    // 没有菜单文件时，按站点现状分析（只读，不落盘）
    let chrome: unknown;
    if (!parsed) {
      chrome = await c.getChrome<Record<string, unknown>>();
      const shape = (t: 'header' | 'footer') =>
        ((chrome as Record<string, { menu?: MenuNode[] }>)[t]?.menu ?? []) as MenuNode[];
      parsed = {
        path: '(未生成 menu.json，按站点现状分析)',
        file: { menuVersion: MENU_VERSION, header: shape('header'), footer: shape('footer') },
      };
    } else {
      chrome = await c.getChrome<Record<string, unknown>>();
    }

    const header = parsed.file.header ?? [];
    const footer = parsed.file.footer ?? [];
    const notes: string[] = [];
    for (const t of ['header', 'footer'] as const) {
      const note = (chrome as Record<string, { note?: string }>)[t]?.note;
      if (note) notes.push(note);
    }

    // 1) 规模与层级
    const topLevel = header.length;
    if (topLevel === 0)
      add({
        code: 'header_empty',
        severity: 'error',
        where: 'header',
        message: '头部菜单是空的，站点没有导航。',
        fix: 'ai',
      });
    else if (topLevel > 8)
      add({
        code: 'too_many_top',
        severity: 'warn',
        where: 'header',
        message: `一级项有 ${topLevel} 个，手机上会折成汉堡菜单、用户看不到全貌。建议收到 5–8 个。`,
        fix: 'ai',
        suggest: '把最不重要的两项并到一个「More」或放进页脚',
      });
    else if (topLevel < 3 && topLevel > 0)
      add({
        code: 'few_top',
        severity: 'info',
        where: 'header',
        message: `一级项只有 ${topLevel} 个，访客能到的入口太少。`,
        fix: 'ai',
      });

    let maxDepth = 0;
    let deepest = '';
    let total = 0;
    walk(header, (node, _p, depth) => {
      total++;
      if (depth > maxDepth) {
        maxDepth = depth;
        deepest = node.title ?? '';
      }
    });
    if (maxDepth > 2)
      add({
        code: 'too_deep',
        severity: 'warn',
        where: 'header',
        message: `最深的菜单项「${deepest}」在第 ${maxDepth} 层，三层以上在手机上很难点中。`,
        fix: 'ai',
        suggest: '把它提上一层，或改成分类页再往下列',
      });
    if (total > 40)
      add({
        code: 'many_items',
        severity: 'warn',
        where: 'header',
        message: `头部一共 ${total} 个链接，正常 B2B 站在 20–35 之间。`,
        fix: 'ai',
      });

    // 2) 重复与死项（同级比较：父项和它下面的同名子项指向同一页是合法结构）
    const scanLevel = (nodes: MenuNode[], prefix: string): void => {
      const byPath = new Map<string, string>();
      nodes.forEach((node, i) => {
        const at = `${prefix}[${i}]`;
        const title = node.title ?? at;
        const p = toPath(node.link);
        if (!p) {
          if (!isExternal(node))
            add({
              code: 'dead_item',
              severity: 'warn',
              where: at,
              message: `「${title}」没有落地页（url 是空的或 #），点了没反应。`,
              fix: 'ai',
            });
        } else {
          const twin = byPath.get(p);
          if (twin)
            add({
              code: 'duplicate_link',
              severity: 'warn',
              where: at,
              message: `同级里「${title}」和「${twin}」指向同一个地址 ${p}。`,
              fix: 'ai',
            });
          else byPath.set(p, title);
        }
        if (node.children?.length) scanLevel(node.children, `${at}.children`);
      });
    };
    scanLevel(header, 'header');
    scanLevel(footer, 'footer');

    // 3) 页面覆盖：建好的页面有没有入口
    const pages = await listPages(c);
    const menuPaths = new Set<string>();
    walk([...header, ...footer], node => {
      const p = toPath(node.link);
      if (p) menuPaths.add(p);
    });
    const orphans = pages.filter(pg => {
      const path = toPath({ url: pg.permalink });
      return path && !menuPaths.has(path);
    });
    if (orphans.length) {
      add({
        code: 'page_not_in_menu',
        severity: 'info',
        where: 'header',
        message: `${orphans.length} 个已发布的页面从菜单点不到：${orphans
          .slice(0, 6)
          .map(p => p.title)
          .join('、')}${orphans.length > 6 ? '…' : ''}。其中可能是刻意不放的（谢谢页、条款页），其余是漏了。`,
        fix: 'user',
        suggest: '确认哪些要进菜单；要进的写进 menu.json 对应位置',
      });
    }

    // 4) 菜单里的站内链接：站点页面列表里有没有对应页（归档页本来就不在列表里，所以只作参考）
    const pagePaths = new Set(pages.map(pg => toPath({ url: pg.permalink })).filter(Boolean));
    const unresolved: string[] = [];
    walk([...header, ...footer], node => {
      if (node.dynamic) return;
      const p = toPath(node.link);
      if (p && p !== '/' && !pagePaths.has(p) && !unresolved.includes(p)) unresolved.push(p);
    });
    if (unresolved.length) {
      add({
        code: 'menu_path_no_page',
        severity: 'info',
        where: 'header',
        message: `这些菜单链接在站点的页面列表里找不到对应页面：${unresolved.slice(0, 8).join('、')}${unresolved.length > 8 ? '…' : ''}。产品/博客/方案这类归档页本来就不在页面列表里，属正常；其余要么是页面还没建，要么是死链。`,
        fix: 'user',
        suggest: '确认一遍；缺页就先建页，确定不要的从 menu.json 里删掉',
      });
    }

    // 5) 产品下拉是实时生成的
    walk(
      header,
      (node, _p, _d, at) => {
        if (node.dynamic) {
          add({
            code: 'dynamic_node',
            severity: 'info',
            where: at,
            message: `「${node.title ?? ''}」的子项由产品分类实时生成，分类改了菜单自动跟着变，不用动这里。`,
            fix: 'user',
          });
        }
      },
      null,
      1,
      'header',
    );

    // 5) 页脚
    let footerLinks = 0;
    walk(footer, node => {
      if (!node.children?.length) footerLinks++;
    });
    const hasContact = footer.some(col =>
      (col.children ?? []).some(node => /^(mailto:|tel:)/i.test((node.link?.url ?? '').trim())),
    );
    if (!hasContact)
      add({
        code: 'footer_no_contact',
        severity: 'warn',
        where: 'footer',
        message: '页脚里没有联系方式（邮箱或电话），B2B 客户找不到人。',
        fix: 'ai',
        suggest: '在这一列加 mailto: 和 tel: 两项',
      });
    if (footer.length === 0)
      add({ code: 'footer_empty', severity: 'warn', where: 'footer', message: '页脚菜单是空的。', fix: 'ai' });
    else if (footer.length > 5)
      add({
        code: 'footer_columns',
        severity: 'warn',
        where: 'footer',
        message: `页脚有 ${footer.length} 列，通常 3–4 列。`,
        fix: 'ai',
      });
    if (footerLinks > 24)
      add({
        code: 'footer_many',
        severity: 'info',
        where: 'footer',
        message: `页脚一共 ${footerLinks} 个链接，有点多，读者会直接划过。`,
        fix: 'ai',
      });

    const headerPaths = new Set<string>();
    walk(header, node => {
      const p = toPath(node.link);
      if (p) headerPaths.add(p);
    });
    const repeated = footer.flatMap(col =>
      (col.children ?? []).filter(n => {
        const p = toPath(n.link);
        return p && headerPaths.has(p);
      }),
    );
    if (repeated.length > 4)
      add({
        code: 'footer_repeats_header',
        severity: 'info',
        where: 'footer',
        message: `页脚有 ${repeated.length} 个链接和头部重复，页脚更适合放头部没有的（条款、隐私、证书、社媒）。`,
        fix: 'ai',
      });

    // 6) 外部链接
    let external = 0;
    walk([...header, ...footer], node => {
      if (isExternal(node)) external++;
    });
    if (external === 0)
      add({
        code: 'no_external',
        severity: 'info',
        where: 'footer',
        message: '没有任何站外链接（阿里店铺、LinkedIn、YouTube、WhatsApp）。B2B 买家习惯在这些地方核对这家公司。',
        fix: 'user',
      });

    const errors = issues.filter(i => i.severity === 'error');
    const warns = issues.filter(i => i.severity === 'warn');
    return {
      ok: true,
      site: c.siteUrl,
      file: parsed.path,
      verdict: errors.length ? 'broken' : warns.length ? 'needs_work' : 'ok',
      summary: `${issues.length} 条：${errors.length} 个问题、${warns.length} 个建议、${issues.length - errors.length - warns.length} 条参考。`,
      findings: issues,
      ...(notes.length ? { siteNotes: notes } : {}),
      note: '这只是分析，没有改任何东西。菜单的唯一事实源是 menu.json——要改就改它，然后 check → apply。',
      next: issues.length
        ? '把 findings 讲给用户（挑 severity=warn/error 的说），他要改就改 menu.json，再 `puffergo menu check` / `apply`。'
        : '菜单合理，不用动。',
    } as Out;
  } catch (e) {
    return errorOutput(e);
  }
}

// ---------------------------------------------------------------------------
// apply：写，并回写 id
// ---------------------------------------------------------------------------

export async function cmdMenuApply(ctx: CmdCtx): Promise<Out> {
  let parsed: { file: MenuFile; path: string };
  try {
    parsed = await readMenu(ctx.dir, ctx.flags.get('file') ?? ctx.positional[0]);
  } catch (e) {
    return errorOutput(e);
  }
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return errorOutput(e);
  }
  setOrigin(c.siteUrl);
  const issues = checkMenu(parsed.file);
  const errors = issues.filter(i => i.severity === 'error');
  if (errors.length) {
    return {
      ok: false,
      code: 'bad_menu',
      file: parsed.path,
      errors,
      message: 'menu.json 有错，没写入。按 errors 改完再跑。',
      fix: 'ai',
    };
  }

  try {
    const writeback: MenuFile = { ...parsed.file };
    const summary: Record<string, unknown> = {};
    const allSkipped: unknown[] = [];
    /** 至少有一个 target 真的执行了 apply（不是 plan 阶段就被跳过）。只有它自己的结果能回写。 */
    let applied = false;

    for (const target of ['header', 'footer'] as const) {
      const nodes = toTransfer(parsed.file[target]);
      // 先干跑：有跳过就整批不写，避免写一半
      const allowDuplicates = ctx.flags.get('allow-duplicates') === 'true';
      const plan = await c.planChrome<{ skipped?: unknown[] }>(target, nodes);
      const planSkipped = (plan.skipped ?? []).filter(
        item => !allowDuplicates || (item as { reason?: string })?.reason !== 'duplicate',
      );
      if (planSkipped.length) {
        allSkipped.push(...planSkipped.map(s => ({ target, ...(s as object) })));
        continue;
      }
      const res = await c.applyChrome<{
        changes?: Array<{ op?: string }>;
        kept?: number;
        skipped?: unknown[];
        leftAlone?: unknown[];
        menuId?: number;
        /** 站点回来的整份菜单载荷（{menuId,items,tree,menu}），也可能直接是节点数组。 */
        menu?: MenuNode[] | { menu?: MenuNode[] };
        editUrl?: string;
        polylang?: unknown;
      }>(target, nodes);
      applied = true; // apply wrote this target; its result is the new truth even if a node was skipped
      const resSkipped = (res.skipped ?? []).filter(
        item => !allowDuplicates || (item as { reason?: string })?.reason !== 'duplicate',
      );
      allSkipped.push(...resSkipped.map(s => ({ target, ...(s as object) })));
      const changes = res.changes ?? [];
      summary[target] = {
        menuId: res.menuId ?? 0,
        created: changes.filter(ch => ch?.op === 'create').length,
        updated: changes.filter(ch => ch?.op === 'update').length,
        kept: res.kept ?? 0,
        leftAlone: res.leftAlone ?? [],
        editUrl: res.editUrl,
        polylang: res.polylang,
      };
      // 站点回来的就是事实：id、真实地址、被合并的项都在里面。
      const nextNodes = Array.isArray(res.menu) ? res.menu : res.menu?.menu;
      if (Array.isArray(nextNodes)) writeback[target] = restoreDynamic(nextNodes, parsed.file[target] ?? []);
      if (res.menuId) writeback[target === 'header' ? 'headerMenuId' : 'footerMenuId'] = res.menuId;
    }

    // 回写：每一次真正执行过 apply 的 target 都写回自己的 id/nextNodes——另一个 target 被跳过
    // 不影响它，也不替被跳过的 target 写回没执行过的结果。有 skipped 时 ok 仍是 false、skipped 照报，
    // 但已成功项的 id 必须先落盘，否则下一次 apply 会把这些项当新节点、再建一遍。
    // 回写前把这份文件留一份。
    let previous: string | undefined;
    if (applied) {
      previous = `${parsed.path.replace(/\.json$/i, '')}.previous.json`;
      await writeFile(previous, JSON.stringify(parsed.file, null, 2) + '\n', 'utf8');
      writeback.site = c.siteUrl;
      await writeFile(parsed.path, JSON.stringify(writeback, null, 2) + '\n', 'utf8');
    }

    const out: Out = {
      ok: allSkipped.length === 0,
      site: c.siteUrl,
      file: parsed.path,
      ...summary,
      ...(previous ? { previous } : {}),
      warnings: issues.filter(i => i.severity === 'warn'),
    };
    if (allSkipped.length) {
      return {
        ...out,
        code: 'menu_skipped',
        fix: 'ai',
        message: applied
          ? `${allSkipped.length} 个节点被跳过；已执行 target 的成功项 id 已回写到 menu.json。读 skipped 的原因、改 menu.json，再 apply 不会重复创建。`
          : `${allSkipped.length} 个节点被跳过，没有写入任何 target，也没有回写。读 skipped 的原因、改 menu.json，再 apply。`,
        skipped: allSkipped,
      };
    }
    const leftAlone = ['header', 'footer'].flatMap(t =>
      ((summary[t] as { leftAlone?: Array<{ title?: string }> })?.leftAlone ?? []).map(i => i.title),
    );
    return {
      ...out,
      ...(leftAlone.length
        ? {
            leftAloneNote: `站点上还有 ${leftAlone.length} 项不在 menu.json 里（${leftAlone.slice(0, 5).join('、')}${leftAlone.length > 5 ? '…' : ''}），没有动、也没有删。要收进来就 \`menu init\` 重新对齐一次。`,
          }
        : {}),
      next: '菜单已写入并回写 id。以后改菜单只改 menu.json。',
    };
  } catch (e) {
    return errorOutput(e);
  }
}
