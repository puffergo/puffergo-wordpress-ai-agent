/**
 * `puffergo site build --plan plan.json` — the deterministic part of a site build in one command:
 * environment check → pages (placeholder blocks) → publish + homepage → menu + footer.
 *
 * Why one command: every step is mechanical, and each separate CLI call costs a model round-trip when an
 * agent drives it. The agent should only write content; this command must not require judgement.
 * Menus are applied leniently by default: duplicate destinations and unresolved paths are reported as
 * warnings, not blockers.
 */
import { existsSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { cmdMenuApply, cmdMenuInit } from './menuCmd';
import { readScaffoldPlan, scaffoldPlan } from './pagesCmd';
import { client, runWith, type CmdCtx, type Out } from './siteCmd';

export const SITE_BUILD_USAGE =
  'puffergo site build --plan <plan.json> [--site <url>]   # 环境 + 建页 + 首页 + 菜单，一条命令';

export async function cmdSiteBuild(ctx: CmdCtx): Promise<Out> {
  return runWith(client, ctx, async c => {
    const started = Date.now();

    const plan = await readScaffoldPlan(ctx);
    // menu init 只认工作区根目录的 plan.json；--plan 指向别处时先落一份，避免菜单拿不到施工单。
    const planArg = ctx.flags.get('plan') ?? ctx.positional[0] ?? 'plan.json';
    const planFile = resolve(ctx.dir, planArg);
    const linkedPlan = resolve(ctx.dir, 'plan.json');
    if (planFile !== linkedPlan && existsSync(planFile)) await copyFile(planFile, linkedPlan);

    const scaffoldStarted = Date.now();
    const scaffold = await scaffoldPlan(c, plan);
    const scaffoldMs = Date.now() - scaffoldStarted;

    if (!scaffold.ok) {
      return { ...scaffold, timings: { scaffoldMs, totalMs: Date.now() - started } };
    }

    // Menus: one pass, lenient. A missing policy page or a repeated destination must not stop a build.
    const flags = new Map(ctx.flags);
    flags.set('from', 'plan');
    flags.set('allow-duplicates', 'true');
    flags.set('allow-dead-links', 'true');
    const menuCtx: CmdCtx = { ...ctx, flags };

    const menuStarted = Date.now();
    // menu.json is the single source of truth. Re-running init against a site that already has the menu
    // merges plan + live and grows the tree; only create the draft when there is no file yet.
    const init = existsSync(resolve(ctx.dir, 'menu.json'))
      ? ({ ok: true, reused: true } as Out)
      : await cmdMenuInit(menuCtx);
    const apply = init.ok ? await cmdMenuApply(menuCtx) : { ok: false };
    const menuMs = Date.now() - menuStarted;

    return {
      ok: Boolean(init.ok && apply.ok),
      homepageId: scaffold.homepageId ?? null,
      // 首页当场有没有真的被设成首页（page_on_front）。客户打开域名看到的第一屏就是它。
      isFrontPage: (scaffold as Record<string, unknown>).isFrontPage ?? null,
      pages: scaffold.pages ?? [],
      menu: {
        init: Boolean(init.ok),
        apply: Boolean(apply.ok),
        ...(apply.ok ? {} : { initResult: init, applyResult: apply }),
      },
      timings: { scaffoldMs, menuMs, totalMs: Date.now() - started },
      next: '壳和菜单已就绪：主 Agent 生成 facts.json，按页分派 subagent 填充。',
    };
  });
}
