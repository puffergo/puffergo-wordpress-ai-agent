/**
 * `puffergo site setup` 的额度那一行必须只说确定的事，而且只对「有资格问的人」说。
 *
 * 背景：AI 一旦拿到「额度」这个词，很容易在拿不到数的时候自己编一个结论（「你没钱了」）。
 * 所以这里锁死三条：
 *   1. **必须带凭据**：额度与套餐是站点所有者的商业信息，匿名请求一律不发、也不采信；
 *   2. 拿不到就完全不出现在报告里；
 *   3. 拿到了只给状态，不给价格、不给方案。
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { fetchAiCredits, type SiteAuth } from '../lib/accountQuota';

const SITE = 'https://shop.example.com';
const AUTH: SiteAuth = { username: 'admin', appPassword: 'aaaa bbbb cccc dddd eeee ffff' };
const BASIC = `Basic ${Buffer.from(`${AUTH.username}:${AUTH.appPassword}`).toString('base64')}`;

interface Seen {
  url: string;
  headers: Record<string, string>;
}

function mockFetch(impl: (url: string, headers: Record<string, string>) => Promise<Response>): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((u: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url: u, headers });
      return impl(u, headers);
    }),
  );
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

describe('fetchAiCredits', () => {
  it('asks the site itself with the WordPress application password — never the PufferGo key', async () => {
    const seen = mockFetch(
      async () =>
        new Response(JSON.stringify({ ok: true, plan: 'VIP', remaining: 4200, expired: false }), { status: 200 }),
    );
    await fetchAiCredits(SITE, AUTH);
    expect(seen[0].url).toBe(`${SITE}/wp-json/puffergo/v1/account/ai-credits`);
    expect(seen[0].headers.Authorization).toBe(BASIC);
    expect(Object.keys(seen[0].headers).map(k => k.toLowerCase())).not.toContain('x-puffergo-key');
  });

  it('sends nothing at all without credentials — an anonymous request is not even attempted', async () => {
    const seen = mockFetch(async () => new Response('{}', { status: 200 }));
    expect(await fetchAiCredits(SITE)).toBeNull();
    expect(await fetchAiCredits(SITE, { username: '', appPassword: '' })).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('treats a 401/403 as unknown, not as "no credits" and not as "not connected"', async () => {
    for (const status of [401, 403]) {
      mockFetch(async () => new Response(JSON.stringify({ code: 'rest_forbidden' }), { status }));
      expect(await fetchAiCredits(SITE, AUTH)).toBeNull();
    }
  });

  it('returns null — says nothing — when the site has no such endpoint', async () => {
    mockFetch(async () => new Response('not found', { status: 404 }));
    expect(await fetchAiCredits(SITE, AUTH)).toBeNull();
  });

  it('returns null on a network failure instead of claiming zero credits', async () => {
    mockFetch(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(await fetchAiCredits(SITE, AUTH)).toBeNull();
  });

  it('treats ok:false as unknown, not as empty', async () => {
    mockFetch(async () => new Response(JSON.stringify({ ok: false }), { status: 200 }));
    expect(await fetchAiCredits(SITE, AUTH)).toBeNull();
  });

  it('keeps quiet when credits are healthy — no note, no mention of money', async () => {
    mockFetch(async () => new Response(JSON.stringify({ ok: true, plan: 'Free', remaining: 5000 }), { status: 200 }));
    const r = await fetchAiCredits(SITE, AUTH);
    expect(r).toEqual({ plan: 'Free', remaining: 5000, expired: false, connected: true });
  });

  it('names the real situation when the account is not connected at all', async () => {
    mockFetch(async () => new Response(JSON.stringify({ ok: true, connected: false }), { status: 200 }));
    const r = await fetchAiCredits(SITE, AUTH);
    expect(r?.note).toMatch(/has NOT connected a PufferGo account/);
    expect(r?.remaining).toBeNull();
  });

  it('when credits hit zero, says "top up in the dashboard" and never quotes a price', async () => {
    mockFetch(
      async () =>
        new Response(JSON.stringify({ ok: true, plan: 'Free', remaining: 0, expired: false }), { status: 200 }),
    );
    const r = await fetchAiCredits(SITE, AUTH);
    expect(r?.note).toMatch(/used up/);
    expect(r?.note).toMatch(/dashboard/);
    // 价格/套餐名一律不出现：它们会随套餐变化，也绝不能进技能文件
    expect(r?.note).not.toMatch(/998|12800|6800|¥|元|VIP|SVIP/);
  });

  it('distinguishes an expired subscription from "used up"', async () => {
    mockFetch(
      async () =>
        new Response(JSON.stringify({ ok: true, plan: 'Ultimate', remaining: 0, expired: true }), { status: 200 }),
    );
    const r = await fetchAiCredits(SITE, AUTH);
    expect(r?.expired).toBe(true);
    expect(r?.note).toMatch(/expired/);
    expect(r?.note).not.toMatch(/used up/);
  });
});
