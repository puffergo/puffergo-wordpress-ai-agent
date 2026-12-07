import { describe, expect, it } from 'vitest';
import { configFindings, countH1, linksOf, pathOf, staticFindings } from '../lib/contentCheck';
import type { FullBlock } from '../lib/blockInsert';

type PageBlock = FullBlock & { kind: string; path: string };

const block = (over: Partial<PageBlock>): PageBlock => ({ kind: 'config', path: '1', ...over });

const hero = {
  configTemplate: '<section><h1 x-text="heading"></h1></section>',
  configSchema: {
    heading: { type: 'text', label: 'Heading', required: true },
    image: { type: 'image', label: 'Photo' },
    imageAlt: { type: 'text', label: 'ALT' },
    items: {
      type: 'array',
      label: 'Items',
      itemSchema: { title: { type: 'text', label: 'Title', required: true } },
    },
    slides: {
      type: 'array',
      label: 'Slides',
      itemSchema: { nav: { type: 'text', label: 'Dot label', required: true } },
    },
  },
};

describe('content check: 组件块', () => {
  it('必填空着就报，位置指到字段', () => {
    const found = configFindings(7, 'About', block({ data: { heading: '  ', items: [{ title: '' }] } }), hero);
    const codes = found.map(f => `${f.code}@${f.where}`);
    expect(codes).toContain('missing_required@1.heading');
    expect(codes).toContain('missing_required@1.items[0].title');
    expect(found.every(f => f.severity === 'error')).toBe(true);
  });

  it('填好的不报', () => {
    const found = configFindings(7, 'About', block({ data: { heading: 'A', items: [{ title: 'B' }] } }), hero);
    expect(found).toEqual([]);
  });

  it('零宽字符不算填写，并单独报 invisible_text', () => {
    const found = configFindings(7, 'About', block({ data: { heading: '\u200b', items: [{ title: 'B' }] } }), hero);
    const codes = found.map(f => `${f.code}@${f.where}`);
    expect(codes).toContain('invisible_text@1.heading');
    expect(codes).toContain('missing_required@1.heading');
  });

  it('配图空着、图和 alt 不配对', () => {
    const found = configFindings(7, 'About', block({ data: { heading: 'A', image: 'https://x/y.jpg' } }), hero);
    expect(found.map(f => f.code)).toContain('img_no_alt');
    const empty = configFindings(7, 'About', block({ data: { heading: 'A', image: '' } }), hero);
    expect(empty.map(f => f.code)).toContain('img_empty');
  });
});

describe('content check: 静态块', () => {
  it('数图缺 alt 的张数，占位文字算必须改', () => {
    const html = '<section><img src="a.jpg"><img src="b.jpg" alt=""><img src="c.jpg" alt="ok">Lorem Ipsum</section>';
    const found = staticFindings(7, 'Home', '3', html);
    expect(found.find(f => f.code === 'img_no_alt')?.message).toContain('2 张图');
    expect(found.find(f => f.code === 'placeholder_text')?.severity).toBe('error');
  });
});

describe('content check: 链接', () => {
  it('静态块收 href，组件数据收以 / 开头的地址，跳过图片和锚点', () => {
    const html = block({
      kind: 'static',
      path: '2',
      html: '<a href="/about/">x</a><a href="#top">y</a><img src="/a.jpg">',
    });
    expect(linksOf(html)).toEqual(['/about/']);
    const config = block({
      data: { heading: 'A', cta: '/contact/', image: '/wp-content/uploads/x.jpg', pdf: '/a.pdf' },
    });
    expect(linksOf(config)).toEqual(['/contact/']);
  });

  it('只认本站地址，去尾斜杠比较', () => {
    expect(pathOf('/about/', 'https://x.com')).toBe('/about');
    expect(pathOf('https://x.com/about?q=1', 'https://x.com')).toBe('/about');
    expect(pathOf('https://other.com/about/', 'https://x.com')).toBe('');
    expect(pathOf('mailto:a@b.com', 'https://x.com')).toBe('');
  });
});

describe('content check: H1', () => {
  it('数 h1，不算 h10 之类的假象', () => {
    expect(countH1('<h1>a</h1><h1 class="x">b</h1>')).toBe(2);
    expect(countH1('<h10>a</h10>')).toBe(0);
    expect(countH1('<header><h2>a</h2></header>')).toBe(0);
  });
});
