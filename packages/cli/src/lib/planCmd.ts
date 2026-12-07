/**
 * `puffergo plan` — 施工单（plan.json）。
 *
 * 这一层只做两件事，不多做：
 *   `get`   取现成的：把技能资产里的版式套系落成工作区的 plan.json
 *   `check` 校验格式：AI 自己写的 plan.json 也走同一套校验，过了才允许施工
 *
 * plan.json 是唯一产物，`apply` 只认它，不关心它是取来的还是写出来的。
 */

import { readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { scriptDir } from './locate';
import type { CmdCtx } from './siteCmd';

export const PLAN_USAGE =
  'puffergo plan <get --set <setId> [--out plan.json] | list | check [--file plan.json]> [--dir <workdir>]';

/** 版式背景只允许这几档（与站点 quick-style 白名单一致）。 */
const BACKGROUNDS = new Set(['surface-base', 'surface-raised', 'surface-dark', 'surface-brand']);
const MODES = new Set(['auto', 'free']);

/** 归档页与系统页：不进 plan.pages，但允许被菜单和区块链接引用。 */
const ARCHIVE_PATHS = new Set(['/products', '/solutions', '/blog', '/case-studies', '/news']);

/** 菜单里子项由站点实时生成的节点。菜单文件（menu.json）与 plan 初稿共用这一份取值。 */
export const MENU_DYNAMIC = new Set(['product-categories']);

interface Section {
  name?: string;
  mode?: string;
  templateId?: string | null;
  background?: string;
  purpose?: string;
  length?: string;
  keywords?: string[];
  links?: Array<{ to?: string; anchor?: string }>;
}
interface Page {
  key?: string;
  name?: string;
  path?: string;
  pageType?: string;
  purpose?: string;
  sections?: Section[];
}
interface MenuItem {
  title?: string;
  path?: string;
  /** 子项由站点实时生成（产品分类），plan 里不写 children。 */
  dynamic?: string;
  children?: MenuItem[];
}
export interface SitePlan {
  planVersion?: number;
  setId?: string;
  name?: string;
  menu?: MenuItem[];
  footer?: Array<{ title?: string; path?: string; links?: MenuItem[] }>;
  pages?: Page[];
}

/** 套系资产目录：跟脚本同级的 ../assets/plans/<setId>/plan.json */
function plansRoot(): string {
  return resolve(scriptDir(), '..', 'assets', 'plans');
}

async function listSets(): Promise<string[]> {
  const root = plansRoot();
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (existsSync(join(root, entry.name, 'plan.json'))) out.push(entry.name);
  }
  return out.sort();
}

interface CheckIssue {
  path: string;
  code: string;
  message: string;
  fix: 'ai' | 'user';
}

/**
 * 校验一份 plan。返回错误与警告：**错误一条都不许放过**，警告只提示。
 * 这里只判格式，不判内容好坏——内容好坏是 verify 的事。
 */
export function checkPlan(plan: SitePlan): {
  errors: CheckIssue[];
  warnings: CheckIssue[];
  summary: Record<string, number>;
} {
  const errors: CheckIssue[] = [];
  const warnings: CheckIssue[] = [];
  const err = (path: string, code: string, message: string) => errors.push({ path, code, message, fix: 'ai' });
  const warn = (path: string, code: string, message: string) => warnings.push({ path, code, message, fix: 'ai' });

  if (!plan || typeof plan !== 'object') {
    err('plan', 'format', 'plan 不是对象。');
    return { errors, warnings, summary: {} };
  }
  if (plan.planVersion !== 1) err('planVersion', 'format', 'planVersion 必须是 1。');

  const pages = Array.isArray(plan.pages) ? plan.pages : [];
  if (pages.length === 0) err('pages', 'empty', 'pages 不能为空：至少要有一页。');

  const pageKeys = new Set<string>();
  const pagePaths = new Set<string>();
  let sectionCount = 0;

  // 先收齐所有页面键与路径：内链校验必须能看见"还没轮到的页"，否则前几页永远报未知目标。
  for (const page of pages) {
    if (page.key) pageKeys.add(page.key);
    if (page.path) pagePaths.add(page.path.replace(/\/+$/, '') || '/');
  }
  const seenKeys = new Set<string>();
  const seenPaths = new Set<string>();

  pages.forEach((page, pi) => {
    const at = `pages[${pi}]`;
    if (!page.key) err(`${at}.key`, 'missing', '每页要有 key（工作区文件名用它）。');
    if (!page.name) err(`${at}.name`, 'missing', '每页要有 name。');
    if (!page.path || !page.path.startsWith('/')) err(`${at}.path`, 'format', 'path 必须是 / 开头的站内路径。');
    if (!page.pageType) err(`${at}.pageType`, 'missing', '每页要有 pageType。');
    if (!page.purpose) err(`${at}.purpose`, 'missing', '每页要有一句话 purpose：这页承载什么、不承载什么。');
    if (page.key) {
      if (seenKeys.has(page.key)) err(`${at}.key`, 'duplicate', `页 key 重复：${page.key}`);
      seenKeys.add(page.key);
    }
    if (page.path) {
      const norm = page.path.replace(/\/+$/, '') || '/';
      if (seenPaths.has(norm)) err(`${at}.path`, 'duplicate', `页面路径重复：${page.path}`);
      seenPaths.add(norm);
    }

    const sections = Array.isArray(page.sections) ? page.sections : [];
    if (sections.length === 0) err(`${at}.sections`, 'empty', '每页至少要有一个区块。');
    if (sections.length > 14)
      warn(`${at}.sections`, 'many', `这页有 ${sections.length} 个区块，超过 14 个通常意味着该拆页。`);

    sections.forEach((section, si) => {
      sectionCount++;
      const sat = `${at}.sections[${si}]`;
      if (!section.name) err(`${sat}.name`, 'missing', '区块要有 name（它就是编辑器里显示的块名）。');
      if (!section.mode || !MODES.has(section.mode))
        err(`${sat}.mode`, 'format', `mode 只能是 auto 或 free（当前：${section.mode ?? '空'}）。`);
      if (section.background && !BACKGROUNDS.has(section.background)) {
        err(
          `${sat}.background`,
          'format',
          `background 只能是 ${[...BACKGROUNDS].join(' / ')}（当前：${section.background}）。`,
        );
      }
      if (!section.purpose) err(`${sat}.purpose`, 'missing', '每个区块要有一句 purpose：这块讲什么。');
      if (!section.length) warn(`${sat}.length`, 'missing', '区块没写 length（写多长），施工时容易长短失控。');
      for (const link of section.links ?? []) {
        if (!link.to) {
          err(`${sat}.links`, 'format', '内链缺 to。');
          continue;
        }
        const target = link.to.replace(/\/+$/, '') || '/';
        const known = pageKeys.has(link.to) || pagePaths.has(target) || ARCHIVE_PATHS.has(target);
        if (!known) err(`${sat}.links`, 'unknown_target', `内链指向不存在的页面：${link.to}`);
      }
    });
  });

  // 菜单：每一项都得有落地页
  const walkMenu = (items: MenuItem[], at: string) => {
    items.forEach((item, i) => {
      const iat = `${at}[${i}]`;
      if (!item.title) err(`${iat}.title`, 'missing', '菜单项要有 title。');
      const p = (item.path ?? '').replace(/\/+$/, '');
      const okPath = p === '' || pagePaths.has(p) || ARCHIVE_PATHS.has(p);
      if (!okPath) err(`${iat}.path`, 'unknown_target', `菜单项指向不存在的页面：${item.path}`);
      if (item.dynamic) {
        if (!MENU_DYNAMIC.has(item.dynamic))
          err(`${iat}.dynamic`, 'format', `dynamic 只能是 ${[...MENU_DYNAMIC].join(' / ')}（当前：${item.dynamic}）。`);
        if (item.children?.length)
          err(
            `${iat}.children`,
            'format',
            `「${item.title}」的子项由站点实时生成，plan 里不要写 children（写进 menu.json 会被站点覆盖）。`,
          );
      }
      if (item.children?.length) walkMenu(item.children, `${iat}.children`);
    });
  };
  if (!plan.menu?.length) err('menu', 'empty', '菜单不能为空。');
  else walkMenu(plan.menu, 'menu');

  (plan.footer ?? []).forEach((col, i) => {
    if (!col.title) err(`footer[${i}].title`, 'missing', '页脚列要有 title。');
    if (!col.links?.length) warn(`footer[${i}].links`, 'empty', '页脚这一列没有链接。');
  });

  return { errors, warnings, summary: { pages: pages.length, sections: sectionCount } };
}

async function readPlanFile(file: string): Promise<SitePlan> {
  return JSON.parse(await readFile(file, 'utf8')) as SitePlan;
}

export async function cmdPlan(ctx: CmdCtx): Promise<Record<string, unknown>> {
  const sub = ctx.positional[0] || '';

  if (!sub || sub === 'help' || sub === '--help') {
    return { ok: false, code: 'usage', message: PLAN_USAGE };
  }

  if (sub === 'list') {
    const sets = await listSets();
    return {
      ok: true,
      sets,
      root: plansRoot(),
      note: sets.length ? '取现成：`puffergo plan get --set <setId>`' : '没有可用的套系资产。',
    };
  }

  if (sub === 'get') {
    const setId = ctx.flags.get('set');
    if (!setId) {
      const sets = await listSets();
      return { ok: false, code: 'usage', message: `缺 --set。可用：${sets.join(', ') || '（无）'}` };
    }
    const src = join(plansRoot(), setId, 'plan.json');
    if (!existsSync(src)) {
      return {
        ok: false,
        code: 'not_found',
        message: `没有这个套系：${setId}。先跑 \`puffergo plan list\` 看可用的。`,
        sets: await listSets(),
      };
    }
    const plan = await readPlanFile(src);
    const out = resolve(ctx.dir, ctx.flags.get('out') ?? 'plan.json');
    // 取现成的也过一遍校验：资产本身坏了，不该让下游背锅。
    const { errors, warnings, summary } = checkPlan(plan);
    if (errors.length) {
      return { ok: false, code: 'bad_plan', message: `套系资产 ${setId} 没通过校验，未写入。`, errors, summary };
    }
    await writeFile(out, JSON.stringify(plan, null, 2) + '\n', 'utf8');
    return {
      ok: true,
      file: out,
      setId,
      ...summary,
      menu: plan.menu?.length ?? 0,
      warnings: warnings.length,
      next: '按 plan.json 施工；AI 自己写 plan 时，写完先跑 `puffergo plan check`。',
    };
  }

  if (sub === 'check') {
    const file = resolve(ctx.dir, ctx.flags.get('file') ?? ctx.positional[1] ?? 'plan.json');
    if (!existsSync(file)) {
      return {
        ok: false,
        code: 'no_file',
        message: `没有 ${file}。先用 \`puffergo plan get --set <setId>\`，或让 AI 写一份。`,
      };
    }
    let plan: SitePlan;
    try {
      plan = await readPlanFile(file);
    } catch (e) {
      return {
        ok: false,
        code: 'parse',
        message: `plan.json 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const { errors, warnings, summary } = checkPlan(plan);
    return {
      ok: errors.length === 0,
      file,
      ...summary,
      errors,
      warnings,
      next: errors.length
        ? '按 errors 里的 path 改 plan.json，改完再跑一次。'
        : '格式通过。施工命令会逐块照它写；写完用 verify 验收。',
    };
  }

  return { ok: false, code: 'usage', message: PLAN_USAGE };
}

/** 供别的命令（apply）复用：读 plan + 校验，坏的不让施工。 */
export async function loadCheckedPlan(dir: string, file = 'plan.json') {
  const path = resolve(dir, file);
  if (!existsSync(path)) return { error: { ok: false, code: 'no_file', message: `没有 ${path}` } };
  const plan = await readPlanFile(path);
  const { errors, warnings } = checkPlan(plan);
  if (errors.length) return { error: { ok: false, code: 'bad_plan', message: 'plan.json 没通过校验。', errors } };
  return { plan, warnings, path };
}
