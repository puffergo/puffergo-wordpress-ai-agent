/**
 * `menu check` 的规则层：文件本身就是事实源，所以这些判断必须硬——
 * 产品下拉不能写子项、重复只在同级算、页脚列标题不跳转。都只跑纯函数，不碰网络。
 */

import { describe, expect, it } from 'vitest';
import { checkMenu, type MenuFile } from '../lib/menuCmd';

const file = (over: Partial<MenuFile> = {}): MenuFile => ({ menuVersion: 1, header: [], footer: [], ...over });

const codes = (f: MenuFile) => checkMenu(f).map(i => i.code);
const errors = (f: MenuFile) =>
  checkMenu(f)
    .filter(i => i.severity === 'error')
    .map(i => i.code);

describe('menu check', () => {
  it('基础结构通过', () => {
    const f = file({
      header: [
        { title: 'Home', link: { url: '/' } },
        { title: 'Products', link: { url: '/products' }, dynamic: 'product-categories' },
      ],
      footer: [{ title: 'Company', link: { url: '#' }, children: [{ title: 'About', link: { url: '/about' } }] }],
    });
    expect(errors(f)).toEqual([]);
  });

  it('产品下拉写了子项就是错（站点会覆盖）', () => {
    const f = file({
      header: [
        {
          title: 'Products',
          link: { url: '/products' },
          dynamic: 'product-categories',
          children: [{ title: 'Casement', link: { url: '/products/casement' } }],
        },
      ],
    });
    expect(errors(f)).toContain('dynamic_children');
  });

  it('没写落地页的项过不了', () => {
    expect(errors(file({ header: [{ title: 'Orphan' }] }))).toContain('missing_link');
  });

  it('同级重复才提示，父项和子项指向同一页是合法结构', () => {
    const parentChild = file({
      header: [
        {
          title: 'About Us',
          link: { url: '/about' },
          children: [{ title: 'Company', link: { url: '/about' } }],
        },
      ],
    });
    expect(codes(parentChild)).not.toContain('duplicate_link');

    const siblings = file({
      header: [
        { title: 'About', link: { url: '/about' } },
        { title: 'Company', link: { url: '/about' } },
      ],
    });
    expect(codes(siblings)).toContain('duplicate_link');
  });

  it('第三方链接不会被当成站内重复', () => {
    const f = file({
      header: [
        { title: 'LinkedIn', link: { url: 'https://www.linkedin.com/company/a' } },
        { title: 'Alibaba', link: { url: 'https://ventora.en.alibaba.com' } },
      ],
    });
    expect(errors(f)).toEqual([]);
  });

  it('页脚列标题不跳转是正常的（url 是 #）', () => {
    const f = file({
      header: [{ title: 'Home', link: { url: '/' } }],
      footer: [{ title: 'Support', link: { url: '#' }, children: [{ title: 'Contact', link: { url: '/contact' } }] }],
    });
    expect(errors(f)).not.toContain('missing_link');
  });
});
