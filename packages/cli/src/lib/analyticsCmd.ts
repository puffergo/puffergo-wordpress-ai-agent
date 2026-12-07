/**
 * `puffergo analytics` — 统计接入了没有、数据长什么样、把容器接上。
 *
 * 数据来自插件自己的库（wp_puffergo_events），不是 GA4。原因很实在：GA4 的事件明细有保留期，
 * 而且客户换一个媒体资源历史就断了；自己的库是唯一能跨年比对的一份。
 *
 *   puffergo analytics status            → 接没接、自检过没过、库里有多少数据（三种状态一句话说清）
 *   puffergo analytics report            → 聚合数据（按事件/天/位置/渠道/产品 + 提交→成功漏斗）
 *   puffergo analytics report --html f   → 同上，另存一张能直接打开的图
 *   puffergo analytics setup --gtm-id …  → 写入容器 ID 并立刻自检
 *   puffergo analytics check             → 不动配置，只重跑自检
 *
 * 只给聚合，不给原始行：几千行塞进对话，AI 读不完也答不了「哪个 CTA 最有效」。
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { client, siteErrorOutput, type CmdCtx, type Out } from './siteCmd';

export const ANALYTICS_USAGE =
  'puffergo analytics <status|report [--days 30] [--html <file>]|setup --gtm-id GTM-XXXXXXX [--no-log]|check> [--site <url>]';

interface EventRow {
  event: string;
  total: number;
}

interface Report {
  days: number;
  generated?: string;
  totals: { events: number; visitors: number; ips: number };
  by_event: EventRow[];
  by_day: Array<{ day: string; event: string; total: number }>;
  by_cta: Array<{ placement: string; cta: string; label: string; total: number }>;
  by_channel: Array<{ channel: string; action: string; placement: string; total: number }>;
  by_product: Array<{ product_id: number; product_name: string; total: number }>;
  by_tz: Array<{ tz: string; region: string; visitors: number; total: number; inquiries: number }>;
  daily: Array<{ day: string; events: number; visitors: number; inquiries: number }>;
  by_page: Array<{
    page_path: string;
    page_type: string;
    visitors: number;
    total: number;
    cta_clicks: number;
    contact_clicks: number;
    inquiries: number;
  }>;
  segments: Array<{ type: string; label: string; visitors: number; pages: number }>;
  hours: Array<{ hour: number; events: number; inquiries: number }>;
  tz?: string;
  funnel: {
    landed: number;
    engaged: number;
    visitors?: number;
    submitters: number;
    inquired: number;
    form_submit: number;
    inquiry: number;
    dropped: number;
  };
}

/** 中文说法只在这里写一次，免得 AI 每次自己翻译出第二套口径。 */
const EVENT_ZH: Record<string, string> = {
  pg_landing: '落地',
  pg_contact_click: '联系渠道点击',
  pg_cta_click: 'CTA 点击',
  pg_form_submit: '表单提交',
  pg_inquiry: '询盘成功',
  pg_view_product: '产品页浏览',
};

const STATE_ZH: Record<string, { text: string; next: string }> = {
  collecting: { text: '已接入，正在收数据', next: '看数据用 `puffergo analytics report`' },
  wired_no_data: {
    text: '已接入，但还没有数据',
    next: '去站点点一次 WhatsApp、点一次 CTA、提交一次表单，再跑 `analytics report`',
  },
  not_wired: { text: '容器没接对', next: '看 `checks` 里哪一条没过；修好后 `analytics check`' },
  legacy_gtag: {
    text: '还是老办法直连 GA4（gtag），没有走容器',
    next: '要用容器就 `analytics setup --gtm-id GTM-XXXXXXX`',
  },
};

export async function cmdAnalytics(sub: string | undefined, ctx: CmdCtx): Promise<Out> {
  try {
    const c = await client(ctx);

    switch (sub) {
      case 'status': {
        const s = (await c.analyticsStatus()) as Record<string, unknown> & { state?: string };
        const state = STATE_ZH[String(s.state)] ?? { text: String(s.state ?? '未知'), next: '' };
        return {
          ok: true,
          ...s,
          summary: state.text,
          next: state.next,
        };
      }

      case 'report': {
        const days = Number(ctx.flags.get('days') ?? 30) || 30;
        const report = (await c.analyticsReport(days)) as unknown as Report;
        const out: Out = { ok: true, ...report };

        const html = ctx.flags.get('html');
        if (html !== undefined) {
          const file = resolve(ctx.dir, html === 'true' ? 'analytics-report.html' : html);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, renderAnalyticsHtml(report, c.siteUrl), 'utf8');
          out.html = file;
        }

        return out;
      }

      case 'setup': {
        const gtmId = ctx.flags.get('gtm-id') ?? '';
        if (!/^GTM-[A-Z0-9]{4,}$/i.test(gtmId)) {
          return {
            ok: false,
            code: 'usage',
            message: '要一个 GTM 容器 ID，形如 GTM-XXXXXXX。没建容器就先建，再回来接。',
          };
        }
        return {
          ok: true,
          ...((await c.analyticsSetup({
            mode: 'gtm',
            gtm_id: gtmId.toUpperCase(),
            ...(ctx.flags.get('no-log') === 'true' ? { log_enabled: false } : {}),
          })) as Record<string, unknown>),
        };
      }

      case 'check': {
        // 只重跑自检，不碰配置。
        return { ok: true, ...((await c.analyticsSetup({})) as Record<string, unknown>) };
      }

      default:
        return { ok: false, code: 'usage', message: ANALYTICS_USAGE };
    }
  } catch (e) {
    const siteErr = siteErrorOutput(e);
    if (siteErr) return siteErr;
    return { ok: false, code: 'error', message: e instanceof Error ? e.message : String(e) };
  }
}

/* --------------------------------------------------------------------------
 * 一张能直接发给客户看的图：单文件、内联 SVG、不连外网（微信里打开也能看）。
 * ----------------------------------------------------------------------- */

const PALETTE = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2'];

function esc(s: string): string {
  return s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] ?? ch);
}

/** 按天分组的堆叠柱：一眼看出「哪天有动静、动的是什么」。 */
function renderDailyChart(report: Report): string {
  // 最多画 14 天：再多柱子就细得看不出差别，趋势去 GA4 看。
  const allDays = [...new Set(report.by_day.map(r => r.day))].sort();
  const days = allDays.slice(-14);
  if (!days.length) return '<p class="muted">这段时间没有数据。</p>';

  const events = [...new Set(report.by_day.map(r => r.event))];
  const map = new Map<string, number>();
  report.by_day.forEach(r => map.set(`${r.day}|${r.event}`, r.total));

  const W = 760;
  const H = 240;
  const padL = 36;
  const padB = 28;
  const slot = (W - padL - 12) / days.length;
  // 只有一两天时别把柱子拉成整屏宽，封顶 56px，剩下的留白。
  const barW = Math.max(8, Math.min(56, slot - 10));
  const max = Math.max(1, ...days.map(d => events.reduce((s, e) => s + (map.get(`${d}|${e}`) ?? 0), 0)));
  const scale = (v: number) => (H - padB) * (v / max);

  const bars = days
    .map((day, i) => {
      const x = padL + i * slot + (slot - barW) / 2;
      let y = H - padB;
      const segs = events
        .map((e, ei) => {
          const v = map.get(`${day}|${e}`) ?? 0;
          if (!v) return '';
          const h = scale(v);
          y -= h;
          return `<rect x="${x}" y="${y.toFixed(1)}" width="${barW}" height="${h.toFixed(1)}" fill="${
            PALETTE[ei % PALETTE.length]
          }"><title>${esc(day)} ${esc(EVENT_ZH[e] ?? e)}：${v}</title></rect>`;
        })
        .join('');
      const label = `<text x="${x + barW / 2}" y="${H - 8}" font-size="10" text-anchor="middle" fill="#6b7280">${esc(
        day.slice(5),
      )}</text>`;
      return segs + label;
    })
    .join('');

  const legend = events
    .map(
      (e, i) =>
        `<span class="lg"><i style="background:${PALETTE[i % PALETTE.length]}"></i>${esc(EVENT_ZH[e] ?? e)}</span>`,
    )
    .join('');

  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="每日事件">
  <line x1="${padL}" y1="${H - padB}" x2="${W - 8}" y2="${H - padB}" stroke="#e5e7eb"/>
  <text x="4" y="16" font-size="10" fill="#9ca3af">${max}</text>
  ${bars}
</svg><div class="legend">${legend}</div>`;
}

/**
 * 漏斗：三级，全部是「人」——只有同单位才画得成漏斗。
 * 没有「访问→点击」这一段：库里只记买点，没动作的人一行都没有。
 */
function renderFunnel(report: Report): string {
  const { landed, engaged, submitters, inquired, form_submit, inquiry, dropped } = report.funnel;
  const max = Math.max(1, landed);
  const row = (label: string, value: number, color: string, note: string) =>
    `<div class="bar"><span class="n">${value}</span><span class="track"><i style="width:${
      (value / max) * 100
    }%;background:${color}"></i></span><span class="t">${esc(label)}${note ? `（${esc(note)}）` : ''}</span></div>`;

  return (
    row('访问', landed, '#c7d2fe', '人') +
    row('有动作', engaged, '#93c5fd', '人') +
    row('提交表单', submitters, '#16a34a', `${form_submit} 次`) +
    row('询盘成功', inquired, '#dc2626', `${inquiry} 次`) +
    `<p class="muted">四级都是「人」，括号里是次数。提交 ${form_submit} 次、成功 ${inquiry} 次，差 ${dropped} 次是服务端或网络失败；GA4 里看不到这一截，因为它只记成功。</p>`
  );
}

function renderTable(head: string[], rows: string[][]): string {
  if (!rows.length) return '<p class="muted">没有数据。</p>';
  return `<table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows
    .map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

/** 趋势线：访客和询盘都是「人」的量级，放同一根轴才可比；事件是动作数，单独用柱状看构成。 */
function renderTrendChart(report: Report): string {
  const rows = (report.daily || []).slice(-14);
  if (rows.length < 2) return '<p class="muted">至少要有两天的数据才看得出趋势。</p>';

  const W = 760;
  const H = 220;
  const padL = 34;
  const padB = 26;
  const padR = 12;

  const series = [
    { key: 'visitors' as const, name: '访客', color: '#2563eb' },
    { key: 'inquiries' as const, name: '询盘', color: '#16a34a' },
  ];
  const max = Math.max(1, ...rows.flatMap(r => series.map(s => r[s.key])));
  const stepX = (W - padL - padR) / Math.max(1, rows.length - 1);
  const yOf = (v: number) => H - padB - (H - padB - 10) * (v / max);
  const xOf = (i: number) => padL + i * stepX;

  const lines = series
    .map(s => {
      const pts = rows.map((r, i) => `${xOf(i).toFixed(1)},${yOf(r[s.key]).toFixed(1)}`).join(' ');
      const dots = rows
        .map(
          (r, i) =>
            `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(r[s.key]).toFixed(1)}" r="2.5" fill="${s.color}"><title>${esc(
              r.day,
            )} ${s.name}：${r[s.key]}</title></circle>`,
        )
        .join('');
      return `<polyline fill="none" stroke="${s.color}" stroke-width="2" points="${pts}" />${dots}`;
    })
    .join('');

  const xLabels = rows
    .map((r, i) =>
      i % Math.ceil(rows.length / 7) === 0 || i === rows.length - 1
        ? `<text x="${xOf(i).toFixed(1)}" y="${H - 8}" font-size="10" text-anchor="middle" fill="#6b7280">${esc(
            r.day.slice(5),
          )}</text>`
        : '',
    )
    .join('');

  const legend = series.map(s => `<span class="lg"><i style="background:${s.color}"></i>${s.name}</span>`).join('');

  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="访客与询盘趋势">
  <line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="#e5e7eb"/>
  <text x="2" y="14" font-size="10" fill="#9ca3af">${max}</text>
  ${lines}${xLabels}
</svg><div class="legend">${legend}</div>`;
}

/** 一天里几点最活跃：按站点时区算（访客时区只用来分地区），绿色是「其中多少是询盘」。 */
function renderHourChart(report: Report): string {
  const rows = report.hours || [];
  if (!rows.length || rows.every(r => r.events === 0)) return '<p class="muted">还没有数据。</p>';

  const W = 760;
  const H = 180;
  const padL = 30;
  const padB = 24;
  const slot = (W - padL - 8) / 24;
  const barW = Math.max(6, slot - 6);
  const max = Math.max(1, ...rows.map(r => r.events));

  const bars = rows
    .map(r => {
      const x = padL + r.hour * slot + (slot - barW) / 2;
      const hTotal = (H - padB - 8) * (r.events / max);
      const hInq = (H - padB - 8) * (r.inquiries / max);
      const y = H - padB - hTotal;
      const inq = r.inquiries
        ? `<rect x="${x}" y="${H - padB - hInq}" width="${barW}" height="${hInq}" fill="#16a34a"><title>${r.hour}点 询盘 ${r.inquiries}</title></rect>`
        : '';
      return `<rect x="${x}" y="${y}" width="${barW}" height="${hTotal}" fill="#dbeafe"><title>${r.hour}点 事件 ${r.events}</title></rect>${inq}`;
    })
    .join('');

  const labels = rows
    .filter(r => r.hour % 3 === 0)
    .map(
      r =>
        `<text x="${(padL + r.hour * slot + slot / 2).toFixed(1)}" y="${H - 6}" font-size="10" text-anchor="middle" fill="#6b7280">${r.hour}</text>`,
    )
    .join('');

  const peak = rows.reduce((a, b) => (b.events > a.events ? b : a), rows[0]);
  const peakInq = rows.reduce((a, b) => (b.inquiries > a.inquiries ? b : a), rows[0]);

  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="按小时分布">
  <line x1="${padL}" y1="${H - padB}" x2="${W - 8}" y2="${H - padB}" stroke="#e5e7eb"/>
  ${bars}${labels}
</svg>
<div class="legend"><span class="lg"><i style="background:#dbeafe"></i>事件</span><span class="lg"><i style="background:#16a34a"></i>其中询盘</span></div>
<p class="muted">最活跃是 ${peak.hour} 点（${peak.events} 条）；询盘最多是 ${peakInq.inquiries ? peakInq.hour + ' 点（' + peakInq.inquiries + ' 个）' : '还没超过 1 个'}。按站点时区（${esc(report.tz || '站点设置')}）算，不是访客那边的时间。</p>`;
}

function renderAnalyticsHtml(report: Report, siteUrl: string): string {
  const title = `统计报告 · 最近 ${report.days} 天`;
  const ctaRows = report.by_cta.map(r => [r.placement || '—', r.cta || '—', r.label || '—', String(r.total)]);
  const channelRows = report.by_channel.map(r => [
    r.channel || '—',
    r.action || '—',
    r.placement || '—',
    String(r.total),
  ]);
  const pageRows = (report.by_page || [])
    .slice(0, 8)
    .map(r => [
      r.page_path,
      r.page_type || '—',
      String(r.visitors),
      String(r.cta_clicks + r.contact_clicks),
      String(r.inquiries),
    ]);

  // 同一个地区可能有好几个时区，先按地区合并，再列出明细时区。
  const regionMap = new Map<string, { visitors: number; inquiries: number; tz: string[] }>();
  (report.by_tz || []).forEach(r => {
    const cur = regionMap.get(r.region) ?? { visitors: 0, inquiries: 0, tz: [] };
    cur.visitors += r.visitors;
    cur.inquiries += r.inquiries;
    if (r.tz) cur.tz.push(r.tz);
    regionMap.set(r.region, cur);
  });
  const regionRows = [...regionMap.entries()]
    .sort((a, b) => b[1].visitors - a[1].visitors)
    .map(([region, v]) => [region, String(v.visitors), String(v.inquiries), v.tz.slice(0, 3).join(' · ')]);

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root{--fg:#111827;--muted:#6b7280;--line:#e5e7eb}
  *{box-sizing:border-box}
  body{margin:0;padding:28px;font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:var(--fg);background:#f9fafb}
  .wrap{max-width:900px;margin:0 auto}
  h1{font-size:20px;margin:0 0 4px}
  .sub{color:var(--muted);font-size:12px;margin-bottom:20px}
  .card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px;margin-bottom:16px}
  h2{font-size:15px;margin:0 0 12px}
  .kpis{display:flex;gap:12px;flex-wrap:wrap}
  .kpi{flex:1;min-width:140px;background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px}
  .kpi b{display:block;font-size:24px;line-height:1.2}
  .kpi span{color:var(--muted);font-size:12px}
  .legend{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--muted);margin-top:6px}
  .legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:middle}
  .bar{display:flex;align-items:center;gap:10px;margin:6px 0}
  .bar .n{width:38px;text-align:right;font-variant-numeric:tabular-nums}
  .bar .track{flex:1;background:#f3f4f6;border-radius:6px;height:14px;overflow:hidden}
  .bar .track i{display:block;height:100%;border-radius:6px}
  .bar .t{width:64px;color:var(--muted);font-size:12px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line)}
  th{color:var(--muted);font-weight:500;font-size:12px}
  td:last-child,th:last-child{text-align:right;font-variant-numeric:tabular-nums}
  .muted{color:var(--muted);font-size:12px}
  .notice{background:#fffbeb;border-color:#fde68a;color:#92400e;font-size:13px}
</style></head><body><div class="wrap">
<h1>${esc(title)}</h1>
<div class="sub">${esc(siteUrl)} · 数据来自本站自己的库 · 生成于 ${esc(new Date().toLocaleString('zh-CN'))}</div>

<div class="kpis">
  <div class="kpi"><b>${report.funnel.landed}</b><span>访客（人）</span></div>
  <div class="kpi"><b>${report.funnel.engaged}</b><span>有动作（人）</span></div>
  <div class="kpi"><b>${report.totals.events}</b><span>操作事件（次）</span></div>
  <div class="kpi"><b>${report.funnel.form_submit}</b><span>询盘提交（次）</span></div>
  <div class="kpi"><b>${report.funnel.inquiry}</b><span>询盘成功（次）</span></div>
</div>

${
  report.totals.events < 30
    ? `<div class="card notice">这段时间只有 ${report.totals.events} 条事件，趋势和排名都还不稳，先当参考，别急着下结论。</div>`
    : ''
}

<div class="card"><h2>趋势：访客与询盘</h2>${renderTrendChart(report)}
<p class="muted">两条线都是「人」的量级，放同一根轴才可比。事件数属于「动作」，看下面那张。</p></div>
<div class="card"><h2>几点最活跃</h2>${renderHourChart(report)}</div>
<div class="card"><h2>每天发生了什么</h2>${renderDailyChart(report)}</div>
<div class="card"><h2>表单漏斗</h2>${renderFunnel(report)}</div>
<div class="card"><h2>哪些页面在拉人</h2>${renderTable(['页面', '类型', '访客', '点击', '询盘'], pageRows)}
<p class="muted">「点击」= 这个页面上 CTA 点击 + 联系渠道点击的总和。</p></div>
<div class="card"><h2>掉队分析</h2>${renderTable(
    ['环节', '人数/次数'],
    [
      ['进来了没点东西', String(Math.max(0, report.funnel.landed - report.funnel.engaged)) + ' 人'],
      ['点了但没提交', String(Math.max(0, report.funnel.engaged - report.funnel.submitters)) + ' 人'],
      ['提交了没成功', String(report.funnel.dropped) + ' 次'],
    ],
  )}
<p class="muted">这是行为分组，不是人群画像——我们只知道他点了什么、看了几页，不知道他多大、什么职位。</p></div>
<div class="card"><h2>客户更愿意怎么联系</h2>${renderTable(['渠道', '动作', '位置', '次数'], channelRows)}</div>
<div class="card"><h2>客户从哪来</h2>${renderTable(['地区', '访客', '询盘', '时区（前三个）'], regionRows)}
<p class="muted">按访客电脑的系统时区粗分，不是精确定位。挂了 VPN 的人会对不上——这也是为什么时区只能当参考，不能当证据。</p></div>
<div class="card"><h2>哪个位置的 CTA 有人点</h2>${renderTable(['位置', '类型', '文案', '次数'], ctaRows)}</div>
</div></body></html>`;
}
