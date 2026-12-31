/**
 * 搬完站的图检：报告必须能把「真丢了」和「被主机限流」分开。
 *
 * 背景：客户看到的是「图没出来」，但原因可能是 404（图没传上去）、429（共享主机限流，过一会儿就好）、
 * 或者 200 的 HTML 404 页。处理方式完全相反，所以这里锁住三件事：
 *   1. 页面里的图不止 <img src>：srcset 的每个候选、<source>、行内与<style> 里的 url() 都算；
 *   2. 429 先重试一次，仍 429 报「限流」而不是「缺失」；
 *   3. 同一张图出现在多页只查一次，且报告里能指回页面。
 */
import { describe, expect, it } from 'vitest';
import { imageUrlsInHtml, verifyPageImages } from '../lib/siteVerify';

const PAGE = 'https://shop.example.com/products/x/';

function response(status: number, type?: string): Response {
  return new Response(null, { status, headers: type ? { 'content-type': type } : {} });
}

describe('imageUrlsInHtml', () => {
  it('img/srcset/source/行内 url()/style url() 都收，data: 和字体不收', () => {
    const html = `
      <img src="/wp-content/uploads/a.webp"
           srcset="/wp-content/uploads/a-300.webp 300w, https://cdn.example.com/b.png 2x">
      <picture><source srcset="c.jpg 1x"></picture>
      <div style="background-image:url('/wp-content/uploads/d.png')"></div>
      <style>.x{background:url(https://shop.example.com/e.svg)} @font-face{src:url(/fonts/f.woff2)}</style>
      <img src="data:image/png;base64,AAAA">
      <a href="#top">top</a>`;

    expect(imageUrlsInHtml(html, PAGE).sort()).toEqual(
      [
        'https://cdn.example.com/b.png',
        'https://shop.example.com/products/x/c.jpg',
        'https://shop.example.com/e.svg',
        'https://shop.example.com/wp-content/uploads/a-300.webp',
        'https://shop.example.com/wp-content/uploads/a.webp',
        'https://shop.example.com/wp-content/uploads/d.png',
      ].sort(),
    );
  });
});

describe('verifyPageImages', () => {
  it('只有 src 本身写成字段名才算问题；纯 x-bind 绑定不算', async () => {
    // A template whose data never arrived renders `<img src="image">`: the browser asks for /image and 404s.
    // A correct template renders `<img x-bind:src="it.image">` with no src at all — Alpine fills it at
    // runtime, nothing is fetched, and reporting it would be a false alarm on every working page.
    const html = `
      <img src="/wp-content/uploads/ok.webp">
      <img src="image" alt="missing data">
      <img x-bind:src="it.image" x-bind:alt="it.imageAlt">
      <img x-bind:src="contact.wechat.qr_url">`;
    const report = await verifyPageImages([{ url: PAGE, html }], {
      fetchImpl: (async (input: string | URL | Request) =>
        String(input).includes('ok.webp') ? response(200, 'image/webp') : response(404)) as typeof fetch,
    });
    expect(report.unbound.map(u => u.url)).toEqual(['image']);
    expect(report.images.missing).toBe(0);
    expect(report.warnings.join(' ')).toContain('字段名');
  });

  it('404 报缺失，429 先重试、第二次成功就不算问题', async () => {
    let attempts = 0;
    const report = await verifyPageImages(
      [
        {
          url: PAGE,
          html: '<img src="https://shop.example.com/missing.webp"><img src="https://shop.example.com/slow.webp">',
        },
      ],
      {
        retryDelayMs: 0,
        fetchImpl: (async (url: string) => {
          if (String(url).endsWith('missing.webp')) return response(404);
          attempts += 1;
          return attempts === 1 ? response(429) : response(200, 'image/webp');
        }) as unknown as typeof fetch,
        sleep: async () => {},
      },
    );

    expect(report.images.total).toBe(2);
    expect(report.images.ok).toBe(1);
    expect(report.images.missing).toBe(1);
    expect(report.images.throttled).toBe(0);
    expect(report.problems[0]).toMatchObject({ reason: 'missing', status: 404, page: PAGE });
  });

  it('连续 429 报「限流」而不是「缺失」，并说清不是搬丢的', async () => {
    const report = await verifyPageImages([{ url: PAGE, html: '<img src="https://shop.example.com/hot.webp">' }], {
      retryDelayMs: 0,
      fetchImpl: (async () => response(429)) as unknown as typeof fetch,
      sleep: async () => {},
    });

    expect(report.images.throttled).toBe(1);
    expect(report.images.missing).toBe(0);
    expect(report.warnings.join('\n')).toContain('不是搬丢的');
  });

  it('200 但返回 HTML（404 页顶替）算 not_image', async () => {
    const report = await verifyPageImages([{ url: PAGE, html: '<img src="https://shop.example.com/fake.webp">' }], {
      retryDelayMs: 0,
      fetchImpl: (async () =>
        new Response('<html>not found</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })) as unknown as typeof fetch,
      sleep: async () => {},
    });

    expect(report.images.other).toBe(1);
    expect(report.problems[0].reason).toBe('not_image');
  });

  it('给了源站地址时，还指着源站的图直接报「指向源站」，不用等它 404', async () => {
    let calls = 0;
    const report = await verifyPageImages(
      [
        {
          url: PAGE,
          html:
            '<img src="https://zhiyuan.puffergo.com/wp-content/uploads/a.webp">' +
            '<img src="https://shop.example.com/wp-content/uploads/b.webp">',
        },
      ],
      {
        sourceOrigin: 'https://zhiyuan.puffergo.com',
        retryDelayMs: 0,
        fetchImpl: (async () => {
          calls += 1;
          return response(200, 'image/webp');
        }) as unknown as typeof fetch,
        sleep: async () => {},
      },
    );

    expect(calls).toBe(1); // 只请求了目标站那张；源站那张不该再去确认
    expect(report.images.sourceLeftover).toBe(1);
    expect(report.problems[0]).toMatchObject({ reason: 'source_leftover', status: 'source' });
    expect(report.hosts).toMatchObject({ 'zhiyuan.puffergo.com': 1, 'shop.example.com': 1 });
    expect(report.warnings.join('\n')).toContain('源站');
  });

  it('同一张图出现在两页只查一次，报告指回第一次发现它的页面', async () => {
    let calls = 0;
    const report = await verifyPageImages(
      [
        { url: 'https://shop.example.com/a/', html: '<img src="/wp-content/uploads/same.webp">' },
        { url: 'https://shop.example.com/b/', html: '<img src="/wp-content/uploads/same.webp">' },
      ],
      {
        retryDelayMs: 0,
        fetchImpl: (async () => {
          calls += 1;
          return response(404);
        }) as unknown as typeof fetch,
        sleep: async () => {},
      },
    );

    expect(calls).toBe(1);
    expect(report.images.total).toBe(1);
    expect(report.problems[0].page).toBe('https://shop.example.com/a/');
    expect(report.images.missing).toBe(1);
  });
});
