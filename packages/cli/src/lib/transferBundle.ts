/**
 * 按授权码从 PufferGo 服务端取源站内容包。
 *
 * 客户手里只有码；源站的凭据在服务端，不发给客户。
 * 服务端用现成的 `site export` 导出、打包，这里只负责下载和解压。
 */
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CodedError } from './siteCmd';

const run = promisify(execFile);

function apiBase(override?: string): string {
  return (override || process.env.PUFFER_API_URL || 'https://api.puffergo.com').replace(/\/+$/, '');
}

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * 先绑定目标域名：服务端会顺手确认那是个能打开的 WordPress，并把域名锁在码上。
 * 单独拆出来，是因为领账号 Key 要拿这个域名去对——对不上就不该发。
 */
export async function bindCode(code: string, targetSiteUrl: string, api?: string): Promise<{ boundDomain: string }> {
  const base = apiBase(api);
  const host = new URL(targetSiteUrl).host;
  const res = await postJson(`${base}/api/transfer/bind`, { code, domain: host });
  const body = (await res.json().catch(() => ({}))) as { message?: string; boundDomain?: string };
  if (!res.ok) throw new CodedError('bind_failed', body.message || `目标站绑定失败（HTTP ${res.status}）`, 'user');
  return { boundDomain: body.boundDomain ?? host };
}

/**
 * 按码给这个域名领一把 PufferGo 账号 Key —— 明文只回这一次。
 *
 * 调用方必须立刻写进站点（并先落本机），**不要**把它放进任何要打印的结构里：
 * 它是账号级凭据，进了 AI 上下文就等于交出去了。
 */
export async function fetchAccountKey(code: string, domain: string, api?: string): Promise<string> {
  const base = apiBase(api);
  const res = await postJson(`${base}/api/transfer/account-key`, { code, domain });
  const body = (await res.json().catch(() => ({}))) as { message?: string; key?: string };
  if (!res.ok || !body.key)
    throw new CodedError('account_key_failed', body.message || `领账号 Key 失败（HTTP ${res.status}）`, 'user');
  return body.key;
}

/** 解压到临时目录，返回内容包所在目录（manifest.json 就在这一层）。 */
export async function fetchBundleByCode(
  code: string,
  targetSiteUrl: string,
  api?: string,
): Promise<{ dir: string; source: string }> {
  const base = apiBase(api);
  const host = new URL(targetSiteUrl).host;

  // 先绑定：服务端会顺手检查目标站是不是能打开的 WordPress。
  const bind = await postJson(`${base}/api/transfer/bind`, { code, domain: host });
  const bindBody = (await bind.json().catch(() => ({}))) as { message?: string };
  if (!bind.ok) {
    throw new CodedError('bind_failed', bindBody.message || `目标站绑定失败（HTTP ${bind.status}）`, 'user');
  }

  const res = await postJson(`${base}/api/transfer/bundle`, { code });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new CodedError('bundle_failed', body.message || `取内容包失败（HTTP ${res.status}）`, 'user');
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  const dir = await mkdtemp(join(tmpdir(), 'puffergo-bundle-'));
  const zip = join(dir, 'bundle.zip');
  await writeFile(zip, bytes);

  // bsdtar 在 macOS / Linux / Windows 10+ 都能解 zip，不额外依赖。
  try {
    await run('tar', ['-xf', zip, '-C', dir], { timeout: 120_000 });
  } catch (err) {
    throw new CodedError(
      'bundle_unzip_failed',
      `内容包解不开：${err instanceof Error ? err.message.slice(0, 200) : '未知错误'}`,
      'user',
    );
  }

  return { dir, source: host };
}
