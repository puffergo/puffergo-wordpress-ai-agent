/**
 * `puffergo site check` — the finishing check before handing a site over.
 *
 * Two questions, one pass:
 *   1. Is the site configured?      → `puffergo/get-site-config` (every setting + its value)
 *   2. Do the addresses work?       → every published page is fetched once; anything that is not
 *                                     200 is reported with the status it gave.
 *
 * The permalink structure is RECORDED, not judged: the value is printed as stored and the check
 * never says it is right or wrong, and never changes it. What a site is configured to be is the
 * plugin's (and the customer's) decision.
 *
 * Read-only: GETs only, writes nothing. The configured checks reused here are the same ones
 * `site doctor` uses to fetch pages, so both commands see the world the same way.
 */

import { PRODUCT_TYPE } from './agentClient';
import { client, runWith, type CmdCtx, type Out } from './siteCmd';
import { fetchPages, publishedInventory, type FetchedPage } from './siteDoctorCmd';
import {
  buildIndexReport,
  hasIndexProblems,
  loadSitemap,
  normalizeUrl,
  type IndexItem,
  type Probe,
} from './siteSitemap';

export const SITE_CHECK_USAGE = 'puffergo site check [--max-pages <n>] [--site <url>]';

interface ConfigField {
  id: string;
  label: string;
  layer: string;
  scope: string;
  readonly: boolean;
  help: string;
}

interface SiteConfigResponse {
  fields: Record<string, ConfigField>;
  values: Record<string, { value: unknown; error: string | null; readonly: boolean }>;
}

interface Finding {
  code: string;
  level: 'blocker' | 'warning';
  setting?: string;
  url?: string;
  message: string;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Configuration findings. Only things a caller can act on are listed:
 *   — a setting whose read failed (the site says so);
 *   — a core setting still empty where an empty value is a known problem (title, tagline).
 * Everything else is reported by value; whether a value is "right" is not this command's call.
 */
function configFindings(cfg: SiteConfigResponse, fields: Record<string, ConfigField>): Finding[] {
  const out: Finding[] = [];
  const values = cfg.values ?? {};

  for (const id of Object.keys(fields)) {
    const v = values[id];
    if (!v) continue;
    if (v.error) {
      out.push({
        code: 'C1',
        level: 'warning',
        setting: id,
        message: `${fields[id].label} 读不出来：${v.error}`,
      });
    }
  }

  const title = (values['title']?.value ?? cfg.values?.['siteTitle']?.value) as string | undefined;
  if (typeof title === 'string' && title.trim() === '') {
    out.push({
      code: 'C2',
      level: 'warning',
      setting: 'title',
      message: '站点标题是空的：浏览器标签和搜索结果里会显示默认名称。',
    });
  }
  return out;
}

export async function cmdSiteCheck(ctx: CmdCtx): Promise<Out> {
  const maxPages = clampInt(ctx.flags.get('max-pages'), 200, 1, 1000);

  return runWith(client, ctx, async c => {
    // 1) configuration, from the same catalog the config commands use
    const cfg = (await c.getSiteConfig()) as SiteConfigResponse;
    const fields = cfg.fields ?? {};
    const findings: Finding[] = configFindings(cfg, fields);

    // 2) addresses: every published page/post/product fetched once
    const warnings: string[] = [];
    const inventory: IndexItem[] = await publishedInventory(c, warnings);
    const capped = inventory.slice(0, maxPages);
    if (capped.length < inventory.length) {
      warnings.push(`已发布内容超过 ${maxPages} 个，只查了前 ${maxPages} 个（用 --max-pages 调高）。`);
    }

    const pages: FetchedPage[] = await fetchPages(capped.map(i => i.url));
    const dead = pages.filter(p => p.kind === 'dead' || p.kind === 'error');
    const throttled = pages.filter(p => p.kind === 'throttled');
    for (const p of dead) {
      findings.push({
        code: 'U1',
        level: 'blocker',
        url: p.url,
        message: `这页打不开（${p.status}）。`,
      });
    }
    for (const p of throttled) {
      findings.push({
        code: 'U2',
        level: 'warning',
        url: p.url,
        message: '主机在限流（429），这页这次没取到，过几分钟再查。',
      });
    }

    // 3) sitemap reconciliation — the same bidirectional check `site doctor --checks index` runs,
    // folded into the finish pass so a handover never ships with published pages missing from the
    // map or dead URLs inside it. Only sitemap-only extras get probed additionally; inventory pages
    // reuse the responses already fetched above.
    let indexReport: ReturnType<typeof buildIndexReport> | null = null;
    try {
      const sitemap = await loadSitemap(c.siteUrl);
      if (sitemap.urls.length) {
        const probes = new Map<string, Probe>();
        for (const page of pages)
          probes.set(normalizeUrl(page.url), { kind: page.kind, status: page.status, noindex: page.noindex });
        const extra = sitemap.urls.filter(u => !probes.has(normalizeUrl(u))).slice(0, 60);
        if (extra.length) {
          for (const page of await fetchPages(extra))
            probes.set(normalizeUrl(page.url), { kind: page.kind, status: page.status, noindex: page.noindex });
        }
        indexReport = buildIndexReport({ siteUrl: c.siteUrl, inventory: capped, sitemap, probes, sampleSize: 0 });
        for (const m of indexReport.missing) {
          findings.push({
            code: 'I1',
            level: 'blocker',
            url: m.url,
            message: '这页已发布、也没声明不收录，但不在站点地图里：搜索引擎可能永远不知道它存在。',
          });
        }
        for (const dl of indexReport.dead) {
          findings.push({
            code: 'I2',
            level: 'blocker',
            url: dl.url,
            message: `地图里有这个地址，但打不开（${dl.status}）。`,
          });
        }
        for (const f of indexReport.foreignHost) {
          findings.push({
            code: 'I3',
            level: 'blocker',
            url: f.url,
            message: '地图里的地址不在这个站上，多半还指着别的域名。',
          });
        }
        for (const n of indexReport.noindexInSitemap.slice(0, 20)) {
          findings.push({
            code: 'I6',
            level: 'warning',
            url: n.url,
            message: '地址在地图里，页面自己却声明了 noindex：递上去也会被排除。',
          });
        }
        warnings.push(...indexReport.warnings.slice(0, 5));
      } else {
        findings.push({
          code: 'I0',
          level: 'warning',
          message: '这个站没有可读的站点地图（或地图为空）：新页面可能长期不进索引。',
        });
      }
    } catch {
      warnings.push('站点地图对账没跑成（读取失败），本条结果不含地图检查。');
    }

    const statusCounts: Record<string, number> = {};
    for (const p of pages) {
      const key = p.kind === 'ok' ? '200' : String(p.status);
      statusCounts[key] = (statusCounts[key] ?? 0) + 1;
    }

    const blockers = findings.filter(f => f.level === 'blocker');
    const warningFindings = findings.filter(f => f.level === 'warning');

    return {
      ok: blockers.length === 0,
      target: c.siteUrl,
      checks: {
        config: {
          ok: !findings.some(f => f.code === 'C1'),
          // The permalink is recorded exactly as stored. This command does not judge it or change it.
          permalinkStructure: cfg.values?.['permalink']?.value ?? null,
          values: Object.fromEntries(Object.keys(fields).map(id => [id, cfg.values?.[id]?.value ?? null])),
        },
        addresses: {
          ok: dead.length === 0,
          checked: pages.length,
          statusCounts,
        },
        ...(indexReport
          ? {
              sitemap: {
                ok: !hasIndexProblems(indexReport),
                entry: indexReport.sitemap.entry ?? null,
                urls: indexReport.sitemap.urls,
                matched: indexReport.sitemap.matched,
                missing: indexReport.missing.length,
                dead: indexReport.dead.length,
                foreignHost: indexReport.foreignHost.length,
                noindexInSitemap: indexReport.noindexInSitemap.length,
                extrasCount: indexReport.sitemap.extra,
                extraSamples: indexReport.extraSamples.slice(0, 10),
              },
            }
          : {}),
      },
      summary: {
        blockers: blockers.length,
        warnings: warningFindings.length,
        pagesChecked: pages.length,
      },
      findings,
      warnings,
      next: blockers.length
        ? '先处理上面 blocker 的页面地址（逐个打开确认），再重跑本条命令。'
        : '页面地址都能打开，配置已读出；人工再看一眼配置和首页即可。',
    };
  });
}
