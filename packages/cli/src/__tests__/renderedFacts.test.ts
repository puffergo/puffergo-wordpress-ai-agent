/**
 * 渲染后才有的事实。
 *
 * 这四条和 content check 里其它检查的区别：那些看的是插件里的内容数据，这四条只有拿到页面真的
 * 输出成 HTML 才存在——主题有没有输出 lang、结构化数据有没有被真的渲染出来、正文是不是全靠 JS。
 *
 * 最容易误判的是最后一条（正文量），所以它分两档：低于 60 字是空壳（阻断），低于 200 字只是提醒。
 * 中文按两字折一词算，否则中文页会被系统性判成空壳。
 */
import { describe, expect, it } from 'vitest';
import { renderedFacts, visibleText, wordCount } from '../lib/contentCheck';

const URL_ = 'https://shop.example.com/about/';

describe('visibleText / wordCount', () => {
  it('脚本、样式、注释、标签都不算正文', () => {
    const html =
      '<html><head><style>.x{color:red}</style></head><body><!-- c --><h1>Hello</h1><p>world</p><script>var a=1</script></body></html>';
    expect(visibleText(html)).toBe('Hello world');
  });

  it('中文按两字折一词，不会把中文页当空壳', () => {
    expect(wordCount('防水连接器')).toBe(3); // 5 字 → ceil(5/2)
    expect(wordCount('waterproof connector')).toBe(2);
  });
});

describe('renderedFacts', () => {
  it('取 lang、正文量、混合内容、JSON-LD', () => {
    const html = `
      <html lang="en-US"><head>
        <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization"},{"@type":"Product"}]}</script>
      </head><body>
        <img src="http://cdn.example.com/a.jpg">
        <div style="background:url('http://old.example.com/b.png')"></div>
        <p>${'word '.repeat(80)}</p>
      </body></html>`;

    const facts = renderedFacts(html, URL_);
    expect(facts.lang).toBe('en-US');
    expect(facts.wordCount).toBeGreaterThan(70);
    expect(facts.mixedContent).toEqual(['http://cdn.example.com/a.jpg', 'http://old.example.com/b.png']);
    expect(facts.jsonLd.blocks).toBe(1);
    expect(facts.jsonLd.invalid).toBe(0);
    expect(facts.jsonLd.types.sort()).toEqual(['Organization', 'Product']);
  });

  it('没声明语言时给空串（上层据此报 no_lang）', () => {
    expect(renderedFacts('<html><body><p>hi</p></body></html>', URL_).lang).toBe('');
  });

  it('https 页面才查混合内容：http 页面里的 http 资源不算问题', () => {
    const html = '<html lang="en"><body><img src="http://cdn.example.com/a.jpg"></body></html>';
    expect(renderedFacts(html, 'http://shop.example.com/about/').mixedContent).toEqual([]);
  });

  it('本地地址不算混合内容', () => {
    const html = '<html lang="en"><body><img src="http://localhost:3000/a.jpg"></body></html>';
    expect(renderedFacts(html, URL_).mixedContent).toEqual([]);
  });

  it('JSON-LD 写错要能数出来，不能静默当没有', () => {
    const html =
      '<html lang="en"><head><script type="application/ld+json">{"@type": Organization,}</script></head><body><p>x</p></body></html>';
    const facts = renderedFacts(html, URL_);
    expect(facts.jsonLd.blocks).toBe(1);
    expect(facts.jsonLd.invalid).toBe(1);
    expect(facts.jsonLd.types).toEqual([]);
  });

  it('空壳页面：正文只剩几个字', () => {
    const html = '<html lang="en"><body><div id="app"></div><script>render()</script></body></html>';
    expect(renderedFacts(html, URL_).wordCount).toBe(0);
  });
});
