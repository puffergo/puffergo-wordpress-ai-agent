#!/usr/bin/env node
/**
 * puffergo-static — 静态站发布工具（Cloudflare Workers Static Assets）
 *
 * 定位：只提供工具，不做内容质检。页面好坏由用户和 AI 自己负责。
 * 多站点：每个站一个工作目录，各自带 .puffergo-site.json；全局 ~/.puffergo/static-sites.json
 *         只是索引（目录 → 项目名），删了能重建，不作为真相来源。
 *
 * 用法：
 *   node puffergo-static.mjs check                          # 体检：wrangler / CF 登录态 / workers.dev
 *   node puffergo-static.mjs login                          # OAuth：打印授权链接给用户点，守进程等 token
 *   node puffergo-static.mjs init [名字] [--dir <目录>]      # 建工作区骨架（幂等）
 *   node puffergo-static.mjs deploy [--dir <目录>]          # 发布；回读线上 200 才算成功
 *   node puffergo-static.mjs bind-domain <域名> [--dir <目录>]  # NS 检查→改名→检测→重配→发布→轮询 https
 *   node puffergo-static.mjs status [--dir <目录>|--all]    # 现状一屏；--all 列全部站点
 *
 * 输出协议（对齐 silo-cli）：单个 JSON 对象 { ok, code?, message?, fix?, ...data }
 * 凭据纪律：CF token 只落 wrangler 自己的存储（~/.wrangler），本脚本不读、不打印明文。
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, basename } from 'node:path';

const WRANGLER = ['wrangler@4']; // pin 大版本：升级必须人工验证后再放开
const STATE_FILE = '.puffergo-site.json';
const INDEX_FILE = join(homedir(), '.puffergo', 'static-sites.json');
const PAGES_DEV = (n) => `https://${n}.workers.dev`;

// ---------------------------------------------------------------- utilities

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  process.exit(obj.ok ? 0 : 1);
}

function fail(code, message, extra = {}) {
  out({ ok: false, code, message, ...extra });
}

/** 跑 wrangler（npx -y wrangler@4 …），返回 {code, stdout, stderr}。 */
function wrangler(args, opts = {}) {
  try {
    const stdout = execFileSync('npx', ['-y', ...WRANGLER, ...args], {
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 240_000,
      env: { ...process.env, ...(opts.env || {}), CLOUDFLARE_ACCOUNT_ID: undefined },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status ?? 1, stdout: e.stdout || '', stderr: e.stderr || String(e.message) };
  }
}

/** 从任意起点向上找带状态文件的工作目录（支持在子目录里直接跑）。 */
function locateDir(explicit) {
  if (explicit) {
    const d = resolve(explicit);
    return existsSync(join(d, STATE_FILE)) ? d : null;
  }
  let d = process.cwd();
  for (;;) {
    if (existsSync(join(d, STATE_FILE))) return d;
    const up = resolve(d, '..');
    if (up === d) return null;
    d = up;
  }
}

function readState(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8'));
  } catch {
    return null;
  }
}

function writeState(dir, state) {
  writeFileSync(join(dir, STATE_FILE), JSON.stringify(state, null, 2) + '\n');
  // 全局索引尽力而为：写失败不影响本次操作（真相永远以目录里的状态文件为准）
  try {
    mkdirSync(join(homedir(), '.puffergo'), { recursive: true });
    const idx = existsSync(INDEX_FILE) ? JSON.parse(readFileSync(INDEX_FILE, 'utf8')) : { sites: {} };
    idx.sites[dir] = { name: state.name, domain: state.domain || null, updatedAt: new Date().toISOString() };
    writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2));
  } catch { /* noop */ }
}

/** 名字合法性：Workers 项目名要求小写字母数字和横线，1-63 字符。 */
function normalizeName(raw) {
  const n = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  return /^[a-z0-9]/.test(n) ? n : null;
}

function wranglerConfig(name) {
  return `{
  "name": ${JSON.stringify(name)},
  "compatibility_date": "2026-12-31",
  "assets": { "directory": "./site" }
}
`;
}

function cfFetch(path, init = {}) {
  // 只用 wrangler 已登录的会话拿账号 id（whoami），不碰 token 明文
  const r = wrangler(['whoami', '--json'], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(r.stderr.slice(0, 300));
  const acct = JSON.parse(r.stdout).user?.account_id;
  if (!acct) throw new Error('whoami 没返回 account_id');
  return { acct };
}

async function headStatus(url, ms = 20_000) {
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(ms) });
    return res.status;
  } catch {
    return 0;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- commands

/** check：红绿灯。全过 READY；否则缺什么给什么动作。 */
async function cmdCheck() {
  const missing = [];
  const npx = wrangler(['--version'], { timeoutMs: 90_000 });
  if (npx.code !== 0) missing.push({ item: 'wrangler', fix: '首次运行会自动经 npx 拉取；若持续失败请配置 npm 镜像' });

  let who = null;
  try {
    const w = wrangler(['whoami', '--json'], { timeoutMs: 30_000 });
    if (w.code === 0) who = JSON.parse(w.stdout);
  } catch { /* fallthrough */ }
  if (!who) missing.push({ item: 'cloudflare_login', fix: '跑 login 子命令，把授权链接发给用户本人点开 Allow' });

  let subdomainOk = true;
  if (who?.user?.account_id) {
    // workers.dev 路由开关是账号级；新账号可能未开，deploy 会报 10063
    const list = wrangler(['deployments', 'list'], { timeoutMs: 60_000 });
    if (/10063|subdomain/i.test(list.stderr) && list.code !== 0) subdomainOk = false;
  }
  if (!subdomainOk) missing.push({ item: 'workers_dev_subdomain', fix: '让用户打开一次 dash.cloudflare.com 的 Workers & Pages 页面，子域名会自动开通' });

  if (missing.length) return fail('not_ready', '环境还没就绪', { missing });
  out({
    ok: true,
    ready: true,
    account: who.user?.email,
    note: '可以开工。没有域名的用户先用免费 *.workers.dev 地址看效果，之后随时可绑正式域名。',
  });
}

/** login：起 OAuth，打印链接给用户点，守进程直到回调完成。 */
async function cmdLogin() {
  const child = spawn('npx', ['-y', ...WRANGLER, 'login'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  let url = '';
  const onData = (buf) => {
    log += buf.toString();
    const m = log.match(/https:\/\/dash\.cloudflare\.com\/oauth2\/auth\S+/);
    if (m && !url) {
      url = m[0];
      // 立即把链接吐出来，AI 转给用户；不要替用户点
      process.stdout.write(JSON.stringify({ ok: true, stage: 'await_user', authorize_url: url, note: '把链接发给用户本人在浏览器打开并点 Allow；本进程会等到完成为止（约 5 分钟超时）' }) + '\n');
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const done = await new Promise((res) => child.on('close', res));
  if (done === 0 && /Successfully logged in/.test(log)) {
    return out({ ok: true, loggedIn: true, message: 'Cloudflare 授权完成，token 已落本机 wrangler 存储' });
  }
  if (/CSRF|request_forbidden/.test(log)) {
    return fail('csrf_mismatch', '授权会话对不上（常见于同一浏览器开了多个授权页或用了自动化上下文）', {
      fix: '关掉多余标签，重新跑 login，让用户在正常 Chrome 窗口里只点这一次',
    });
  }
  if (/Timed out/.test(log)) return fail('timeout', '用户在时限内没完成点击', { fix: '重新跑 login 再发一次链接' });
  return fail('login_failed', '登录未完成', { detail: log.slice(-400) });
}

/** init：建骨架。名字=用户给的或随口起的；幂等；多站点互不干扰。 */
async function cmdInit(nameArg, dirArg) {
  const dir = resolve(dirArg || process.cwd());
  const name = normalizeName(nameArg || basename(dir));
  if (!name) return fail('bad_name', '名字不合法（用小写字母/数字/横线开头）', { fix: `如 acme-gear 或 example-com` });

  const existing = readState(dir);
  if (existing && existing.name === name) {
    return out({ ok: true, unchanged: true, dir, name: existing.name, message: '工作区已存在且名字一致，未改动' });
  }

  mkdirSync(join(dir, 'site', 'assets'), { recursive: true });
  if (!existsSync(join(dir, 'wrangler.jsonc'))) writeFileSync(join(dir, 'wrangler.jsonc'), wranglerConfig(name));
  else writeFileSync(join(dir, 'wrangler.jsonc'), wranglerConfig(name)); // 名字变了要同步配置

  const state = existing || {};
  Object.assign(state, { name, dir, domain: state.domain || null, createdAt: state.createdAt || new Date().toISOString() });
  // 占位首页只在没有 index.html 时生成，绝不覆盖已有内容
  const idx = join(dir, 'site', 'index.html');
  if (!existsSync(idx)) {
    writeFileSync(idx, `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${name}</title></head>\n<body><h1>${name}</h1></body>\n</html>\n`);
  }
  writeState(dir, state);
  out({ ok: true, dir, name, message: '骨架就绪。把页面写进 site/（见格式约定），然后 deploy。线上地址以 deploy 返回的 url 为准（真实地址由 Cloudflare 账号决定，不要向用户预报猜测地址）' });
}

/** deploy：发布 + 回读确认。"上传了"不等于"能访问"。 */
async function cmdDeploy(dirArg) {
  const dir = locateDir(dirArg);
  if (!dir) return fail('no_workspace', '这里不是静态站工作区（找不到 .puffergo-site.json）', { fix: '先 init，或用 --dir 指向工作区' });
  const state = readState(dir);
  if (!existsSync(join(dir, 'site', 'index.html'))) return fail('no_index', 'site/index.html 不存在', { fix: '至少要有首页才能发布' });

  const r = wrangler(['deploy', '--config', join(dir, 'wrangler.jsonc')], { timeoutMs: 240_000 });
  if (r.code !== 0) {
    const blob = (r.stderr + r.stdout).slice(-500);
    if (/10063|subdomain/i.test(blob)) return fail('workers_dev_off', '账号的 workers.dev 子域名未开通', { fix: '让用户打开一次 Workers & Pages 页面自动开通后重试' });
    if (/Unauthorized|Authentication/i.test(blob)) return fail('not_logged_in', 'Cloudflare 授权失效', { fix: '跑 login 子命令重新授权' });
    return fail('deploy_failed', '发布失败', { detail: blob });
  }

  // 线上地址优先取 wrangler 输出里的 https URL（含账号后缀的 workers.dev 或自定义域），
  // 取不到再退回按项目名猜 <name>.workers.dev —— 真实格式带账号后缀，不能只靠拼名字。
  const urls = [...r.stdout.matchAll(/https:\/\/[a-z0-9.-]+\/?/g)].map((m) => m[0].replace(/\/$/, ''));
  let previewUrl = urls.find((u) => /\.workers\.dev$/.test(u)) || urls[0] || null;
  let live = previewUrl ? await headStatus(previewUrl) : 0;
  if (live !== 200 && !/\.workers\.dev$/.test(previewUrl || '')) {
    // 兜底：从 whoami 拿账号名拼 <name>.<account>.workers.dev
    try {
      const w = JSON.parse(wrangler(['whoami', '--json'], { timeoutMs: 30_000 }).stdout);
      const acctName = (w.user?.email || '').split('@')[0];
      const guess = PAGES_DEV(state.name).replace('.workers.dev', `.${acctName}.workers.dev`);
      if ((await headStatus(guess)) === 200) { previewUrl = guess; live = 200; }
    } catch { /* noop */ }
  }
  if (live !== 200) return fail('deploy_unverified', `已上传但线上回读不是 200（最后 ${live}）`, { url: previewUrl, fix: '稍等几秒重跑 deploy 或 status 复查；持续不通检查 workers.dev 是否开通' });

  Object.assign(state, { deployedAt: new Date().toISOString(), previewUrl });
  writeState(dir, state);
  out({ ok: true, name: state.name, url: previewUrl, domain: state.domain, verified: true, message: '已上线并可访问' });
}

/** bind-domain：NS 检查→改名→检测冲突→重配→发布→轮询 https 真通。 */
async function cmdBind(domainArg, dirArg) {
  const dir = locateDir(dirArg);
  if (!dir) return fail('no_workspace', '找不到工作区', { fix: '先 init 或 --dir 指定' });
  const domain = String(domainArg || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return fail('bad_domain', '域名格式不对', { fix: '如 example.com 或 shop.example.com' });

  // 前置：NS 必须在 Cloudflare，否则 Worker 自定义域无从谈起（dig 只读，不依赖授权）
  let ns = '';
  try { ns = execFileSync('dig', ['+short', 'NS', domain.split('.').slice(-2).join('.')], { encoding: 'utf8', timeout: 15_000 }); } catch { /* unknown */ }
  if (!ns) return fail('ns_unknown', '查不到该域名的 NS（网络或 dig 不可用）', { fix: '手动确认域名 NS 是否指向 cloudflare.com 后再来' });
  if (!/cloudflare/i.test(ns)) {
    return fail('ns_not_cloudflare', `${domain} 的 NS 不在 Cloudflare`, { fix: '按 deploy 技能流程先把 NS 迁到 Cloudflare（客户在注册商后台改），或换域名' });
  }

  const newName = normalizeName(domain.replace(/\./g, '-'));
  // 改名：状态与配置跟着域名走（文件夹本身不强求移动，避免打断用户手头的东西）
  const cfgPath = join(dir, 'wrangler.jsonc');
  writeFileSync(cfgPath, wranglerConfig(newName));
  const state = readState(dir) || {};
  Object.assign(state, { name: newName, domain, renamedAt: new Date().toISOString() });
  writeState(dir, state);

  // 发布新项目（旧项目留着不动；如需清理，让用户/AI 决定后手动 wrangler delete）
  const dep = cmdDeployQuiet(dir);
  if (!dep.ok) return fail(dep.code, dep.message, dep.extra || {});

  // 加自定义域 route 并重发
  const withRoute = wranglerConfig(newName).replace('"assets": { "directory": "./site" }',
    `"assets": { "directory": "./site" },\n  "routes": [{ "pattern": "${domain}", "zone_name": "${domain.split('.').slice(-2).join('.')}", "custom_domain": true }]`);
  writeFileSync(cfgPath, withRoute);
  const r2 = wrangler(['deploy', '--config', cfgPath], { timeoutMs: 240_000 });
  if (r2.code !== 0) return fail('bind_deploy_failed', '绑定发布失败', { detail: (r2.stderr + r2.stdout).slice(-500) });

  // 轮询到 https 真通为止（DNS 传播 + 证书签发要时间；最多等 5 分钟）
  let code = 0;
  for (let i = 0; i < 20; i++) {
    code = await headStatus(`https://${domain}/`, 15_000);
    if (code === 200) break;
    await sleep(15_000);
  }
  if (code !== 200) {
    return fail('domain_pending', `已提交绑定，但 https://${domain} 暂未通（最后 ${code}）`, { fix: '这不是失败——DNS/证书还在生效，几分钟后跑 status 复查即可' });
  }
  Object.assign(state, { boundAt: new Date().toISOString() });
  writeState(dir, state);
  out({ ok: true, domain, url: `https://${domain}/`, message: '域名已绑定且 https 可访问' });
}

function cmdDeployQuiet(dir) {
  const r = wrangler(['deploy', '--config', join(dir, 'wrangler.jsonc')], { timeoutMs: 240_000 });
  return r.code === 0 ? { ok: true } : { ok: false, code: 'deploy_failed', message: '发布失败', extra: { detail: (r.stderr + r.stdout).slice(-500) } };
}

/** status：单站一屏；--all 列注册表里所有站。 */
async function cmdStatus(dirArg, all) {
  if (all) {
    let idx = { sites: {} };
    try { if (existsSync(INDEX_FILE)) idx = JSON.parse(readFileSync(INDEX_FILE, 'utf8')); } catch { /* noop */ }
    const sites = Object.entries(idx.sites).map(([dir, s]) => ({ dir, ...s, dirExists: existsSync(dir) }));
    return out({ ok: true, count: sites.length, sites, note: '真相以各目录里的 .puffergo-site.json 为准；此列表是索引' });
  }
  const dir = locateDir(dirArg);
  if (!dir) return fail('no_workspace', '找不到工作区', { fix: '用 --dir 或 --all' });
  const st = readState(dir);
  const probe = st?.domain ? await headStatus(`https://${st.domain}/`) : st?.previewUrl ? await headStatus(st.previewUrl) : 0;
  out({ ok: true, dir, name: st?.name, domain: st?.domain || null, previewUrl: st?.previewUrl || null, deployedAt: st?.deployedAt || null, liveStatus: probe });
}

// ---------------------------------------------------------------- dispatch

const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = new Map();
for (let i = 1; i < argv.length; i++) {
  if (argv[i].startsWith('--')) { flags.set(argv[i].slice(2), argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'); }
}
const pos = argv.slice(1).filter((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== undefined && !String(argv[argv.indexOf(a) - 1]).startsWith('--'));

switch (cmd) {
  case 'check': await cmdCheck(); break;
  case 'login': await cmdLogin(); break;
  case 'init': await cmdInit(pos[0], flags.get('dir')); break;
  case 'deploy': await cmdDeploy(flags.get('dir')); break;
  case 'bind-domain': await cmdBind(pos[0], flags.get('dir')); break;
  case 'status': await cmdStatus(flags.get('dir'), flags.get('all') === 'true'); break;
  default:
    out({ ok: false, code: 'usage', message: '用法: check | login | init [名字] [--dir] | deploy [--dir] | bind-domain <域名> [--dir] | status [--dir|--all]' });
}
