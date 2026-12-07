/**
 * `puffergo build …` — run a full AI site build on the server, headlessly.
 *
 * Same server-side build API the web wizard uses (`/builds` on the site, through the plugin).
 * The plugin proxy injects the site profile / theme context from WordPress, so the CLI never
 * has to reconstruct them — exactly the same generation the Web "Fast" / "Custom" flows produce.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { client, siteErrorOutput, abilityError, type CmdCtx } from './siteCmd';
import { resolveSite } from './site';
import { probe } from './siteSetupCmd';
import { AgentHttpError } from './agentClient';

export const BUILD_USAGE =
  'puffergo build <fast|plan <file.json>|status <buildId>|commit <buildId>|retry <buildId>> [--dir <workdir>] [--site <url>] [--wait <seconds>] [--no-commit] [--json <file>]';

type Out = Record<string, unknown> & { ok: boolean };

const TERMINAL = new Set(['READY', 'PARTIAL', 'FAILED']);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 把 build 的产物落成 WordPress 页面：POST /puffergo/v1/create-pages。
 *
 * `/builds` 只负责生成（结果留在服务端 Redis 与日志目录里），**从不写 WordPress**。
 * 浏览器链路由前端把结果再提交一次才算建站完成；CLI 少了这一步，等于生成完就撒手，
 * 站点上什么都不会出现 —— 这正是 `build fast` 反复返回 READY 却看不到页面的原因。
 *
 * 这里只做搬运：sections 原样交给插件。config-only 组件（轮播/FAQ/产品网格，html 天然为空，
 * 内容在 configData 里）由插件侧的 PufferGo_Alpine_SSR::inject_config_data() 就地注入，
 * 与编辑器、翻译、组件插入用的是同一份实现，CLI 不再自己拼一遍。
 */
async function commitBuild(c: Awaited<ReturnType<typeof client>>, snapshot: Record<string, any>) {
  const pages = Array.isArray(snapshot.pages) ? snapshot.pages : [];
  if (pages.length === 0) {
    return { committed: false, reason: 'build 没有产出任何页面，未提交' };
  }

  // 每页的 sections 直接用 build 的结果：sectionIndex 保持原序（页面里区块顺序靠它）。
  const payload = {
    pages: pages.map((p: Record<string, any>) => ({
      name: p.name,
      path: p.path,
      pageType: p.pageType,
      seo: p.seo,
      sections: (Array.isArray(p.sections) ? p.sections : []).map((s: Record<string, any>) => ({
        html: s.html ?? '',
        css: s.css ?? '',
        scopeId: s.scopeId ?? '',
        configTemplate: s.configTemplate ?? null,
        configSchema: s.configSchema ?? null,
        configData: s.configData ?? null,
        editing: s.editing ?? null,
        blockStyle: s.blockStyle ?? null,
      })),
    })),
    // 首页由 path 指认，交给插件判定（它优先取 pageType=HOME_PAGE）。
    homepagePath: '/',
  };

  const res = await c.createPages(payload);
  // 插件的返回是 { success, data: { results, summary, homepage } }。
  const data = (res?.data ?? res ?? {}) as Record<string, any>;
  const created = (Array.isArray(data.results) ? data.results : [])
    .filter((r: Record<string, any>) => r?.success)
    .map((r: Record<string, any>) => ({ pageId: r.pageId, pageName: r.pageName, viewUrl: r.viewUrl }));

  if (created.length === 0) {
    return { committed: false, pageCount: 0, pages: [], failedCount: Number(data.summary?.failed ?? 0) };
  }

  // 建页落库只是草稿，紧接着把这一批发布上线、并把首页指向本次的首页 ——
  // 与浏览器链路 Step 5 的 publishPages(pageIds, homepageId) 同一口径：
  //   · pageIds   = 本批所有建成功的页
  //   · homepageId = create_pages 认出的首页，且必须在本批里（前端 homepageIdFor 同一规则）
  // 一气呵成：中间不落任何"已建页但未发布"的状态，站点不会出现半成品。
  const homeId =
    Number(data.homepage?.pageId ?? 0) ||
    Number(created.find((p: Record<string, any>) => p.pageName && /^(home|首页)$/i.test(String(p.pageName)))?.pageId ?? 0);
  const pageIds = created.map((p: Record<string, any>) => p.pageId);

  const published = await c.publishPages({
    pageIds,
    ...(homeId > 0 && pageIds.includes(homeId) ? { homepageId: homeId } : {}),
  });
  const pubData = (published?.data ?? published ?? {}) as Record<string, any>;
  const perPage = Array.isArray(pubData.results) ? pubData.results : [];
  const publishFailed = perPage.filter((r: Record<string, any>) => !r?.success);

  return {
    committed: true,
    pageCount: created.length,
    pages: created,
    failedCount: Number(data.summary?.failed ?? 0),
    published: publishFailed.length === 0,
    publishFailed: publishFailed.map((r: Record<string, any>) => ({ pageId: r.pageId, error: r.error })),
    homepageId: pubData.homepage?.pageId ?? null,
    homepageIsFront: pubData.homepage?.isFrontPage ?? null,
    previousHomepageId: pubData.homepage?.previousPageId ?? null,
  };
}

/**
 * 建站前的环境体检：把 `site setup` 的探测结果折成「能不能现在建」。
 *
 * 只拦真正会让这次生成白跑或让页面毁容的问题（PufferGo 插件没启用、WP 版本/能力接口缺失、
 * 主题不是 PufferGo 设计系统假定的那个）。SEO 插件缺失只提示、不拦：页面本身能建出来。
 * 探测不安装任何东西 —— 客户同意装什么，是 `puffergo site setup install` 的事。
 *
 * @returns 不能建时返回给 AI 的错误结果；能建时返回 null。
 */
async function preflight(ctx: CmdCtx): Promise<Out | null> {
  const { config } = await resolveSite(ctx.dir, ctx.flags.get('site'));
  const p = await probe(config);

  const blockers: string[] = [];
  if (!p.connected) blockers.push('授权无效（Application Password 不通），先跑 `puffergo login <网站地址>`');
  if (!p.abilitiesApi) blockers.push('WordPress 版本过低（缺 Abilities API，需 6.9+）');
  if (p.puffergo !== 'active') {
    blockers.push(`PufferGo 插件未启用（当前：${p.puffergo}），先跑 \`puffergo site setup install --customer-said "<客户原话>"\``);
  }
  // 自定义主题不动：/setup 会把客户自己的设计换掉。只提醒，不拦——
  // 页面照样能建，只是版式可能和设计系统对不上。
  const themeNote =
    p.theme && !/^generatepress/i.test(p.theme)
      ? `当前主题是 ${p.theme}，PufferGo 的版式按 GeneratePress 设计，页面可能需要额外调整`
      : null;

  if (blockers.length > 0) {
    return {
      ok: false,
      code: 'not_ready',
      message: `站点还没准备好建站：${blockers.join('；')}`,
      blockers,
      theme: p.theme,
      seo: p.seo,
      next: '先把上面的问题解决（跑 `puffergo site setup` 看全貌），再重新执行 build。确认可以强行建站就加 --skip-setup-check。',
    };
  }

  if (themeNote) {
    // stderr：stdout 只留给那一个 JSON 结果。
    process.stderr.write(`⚠ ${themeNote}\n`);
  }
  // 老站才提醒 —— 判据与 `puffergo site setup` 的 siteAge 保持一致：
  // 先看插件记的阶段（live 就是老站），没有阶段才退回 has_own_content。
  // 不能用页面数：样板导入的页面不算客户内容，按页数判断会把刚建好的新站误判成在跑的站。
  const stage = (p.siteReadiness?.stage ?? '').trim();
  const readiness = p.siteReadiness;
  const isLiveSite = stage === 'live' || (stage === '' && readiness?.has_own_content === true);
  if (isLiveSite) {
    process.stderr.write(
      `⚠ 这个站已经有客户自己的内容（${readiness?.own_page_count ?? 0} 个页面 / ${readiness?.own_post_count ?? 0} 篇文章）。这次建站会把首页换成 AI 新生成的版本、同名页面内容会被覆盖。建议在测试站上建；确认就在本站建则继续。\n`,
    );
  }
  return null;
}

async function waitForBuild(
  c: Awaited<ReturnType<typeof client>>,
  buildId: string,
  waitSeconds: number,
): Promise<Record<string, any>> {
  const deadline = Date.now() + waitSeconds * 1000;
  let last: Record<string, any> = {};
  while (true) {
    last = await c.getBuild(buildId);
    if (TERMINAL.has(String(last.status))) return last;
    if (Date.now() >= deadline) return { ...last, timedOut: true };
    await sleep(5000);
  }
}

export async function cmdBuild(ctx: CmdCtx): Promise<Out> {
  const sub = ctx.positional[0] || '';
  // help / 空参数不值得连站点：先给用法，避免没登录时报 no_site 掩盖了真正原因
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    return { ok: false, code: 'usage', message: BUILD_USAGE };
  }
  try {
    const c = await client(ctx);

    if (sub === 'status') {
      const id = ctx.positional[1];
      if (!id) return { ok: false, code: 'usage', message: BUILD_USAGE };
      return { ok: true, ...(await c.getBuild(id)) };
    }
    // 生成早就跑完了、只是当时没等到：把已有结果落成页面，不用重新生成（不重花额度）。
    // 生成和落库是两件事，服务端把结果留在 Redis 一段时间，这中间断了不该让整站白跑。
    if (sub === 'commit') {
      const id = ctx.positional[1];
      if (!id) return { ok: false, code: 'usage', message: BUILD_USAGE };
      const snapshot = (await c.getBuild(id)) as Record<string, any>;
      if (!snapshot?.pages?.length) {
        return {
          ok: false,
          code: 'nothing_to_commit',
          message: '这次 build 还没有产出页面（可能还在生成中）。先跑 `puffergo build status <buildId>` 等到 READY 再 commit。',
          status: snapshot?.status,
        };
      }
      const commit = await commitBuild(c, snapshot);
      return { ok: commit.committed !== false, ...snapshot, commit };
    }
    if (sub === 'retry') {
      const id = ctx.positional[1];
      if (!id) return { ok: false, code: 'usage', message: BUILD_USAGE };
      const r = await c.retryBuild(id);
      const wait = Number(ctx.flags.get('wait') ?? 0);
      const snapshot = wait > 0 ? await waitForBuild(c, id, wait) : r;
      return { ok: true, ...snapshot };
    }

    // 建站前先体检：主题/插件/SEO/WP 版本不到位时，生成会白跑（还烧额度）、
    // 页面也可能渲染成没样式。这里只探测、不安装——装什么由客户点头决定。
    if (ctx.flags.get('skip-setup-check') !== 'true') {
      const pre = await preflight(ctx);
      if (pre) return pre;
    }

    let mode: 'fast' | 'stepwise';
    let plan: unknown;
    if (sub === 'fast') {
      mode = 'fast';
    } else if (sub === 'plan') {
      const file = ctx.positional[1];
      if (!file) return { ok: false, code: 'usage', message: BUILD_USAGE };
      const text = await readFile(resolve(ctx.dir, file), 'utf8');
      plan = JSON.parse(text);
      if (!Array.isArray((plan as any)?.pages) || (plan as any).pages.length === 0) {
        return { ok: false, code: 'bad_plan', message: 'plan 文件需要非空 pages[]' };
      }
      mode = 'stepwise';
    } else {
      return { ok: false, code: 'usage', message: BUILD_USAGE };
    }

    const body: Record<string, unknown> = { mode, context: {} };
    if (plan) body.plan = plan;
    const created = await c.createBuild(body);
    if (!created?.success || !created.buildId) {
      return { ok: false, code: 'create_failed', message: created?.message || 'build create failed' };
    }
    const wait = Number(ctx.flags.get('wait') ?? 0);
    if (wait <= 0) {
      return { ok: true, buildId: created.buildId, totalSections: created.totalSections, status: 'QUEUED' };
    }
    const snapshot = await waitForBuild(c, created.buildId, wait);
    const failed = Number(snapshot.failedSections ?? 0);
    if (snapshot.timedOut) {
      // 生成没等到，但服务端可能还在跑/已经跑完 —— buildId 必须交给 AI，
      // 否则这次生成要么白等、要么（更糟）下次重跑一遍白花额度。
      return {
        ...snapshot,
        ok: false,
        code: 'not_finished',
        buildId: created.buildId,
        next: `生成还没跑完（已等 ${wait}s）。**不要重新跑 build**——用 \`puffergo build status ${created.buildId}\` 等它到 READY，再 \`puffergo build commit ${created.buildId}\` 落成页面。`,
      };
    }
    if (failed > 0) {
      return { ...snapshot, ok: false, buildId: created.buildId };
    }

    // 生成成功 → 落库。默认提交，`--no-commit` 只生成不写站点（预览/比对用）。
    if (ctx.flags.get('no-commit') === 'true') {
      return { ...snapshot, ok: true };
    }
    const commit = await commitBuild(c, snapshot);
    return { ...snapshot, ok: true, commit };
  } catch (e) {
    const site = siteErrorOutput(e);
    if (site) return site;
    if (e instanceof AgentHttpError) return { ...abilityError(e), ok: false };
    return { ok: false, code: 'build_error', message: e instanceof Error ? e.message : String(e) };
  }
}
