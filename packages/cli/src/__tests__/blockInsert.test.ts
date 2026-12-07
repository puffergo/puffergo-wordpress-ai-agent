/**
 * `pages insert` rebuilds a whole page from what it holds plus one block, so the two things that can go wrong
 * are silent: a block landing at the wrong path (or inside a nested block), and a section or component losing
 * what the site stores on it (`scopeId`, data) on the way back out. Both are pinned here.
 */

import { describe, expect, it } from 'vitest';
import {
  blockPaths,
  comparePaths,
  insertionPoint,
  InsertPathError,
  wholeBlock,
  wholeBody,
  withNewBlock,
  type FullBlock,
} from '../lib/blockInsert';

const section = (path: string, html = `<section>${path}</section>`): FullBlock => ({
  path,
  kind: 'static',
  html,
  scopeId: `scope-${path}`,
  innerBlocks: [],
});

const component = (path: string, id = 'hero-split'): FullBlock => ({
  path,
  kind: 'config',
  component: id,
  templateVersion: '2.1.0',
  data: { heading: id },
});

describe('block paths', () => {
  it('are numbered in body order: a parent, then its children', () => {
    const tree = [
      section('1'),
      { ...section('2'), innerBlocks: [{ ...section('2.1'), innerBlocks: [section('2.1.1')] }, section('2.2')] },
      component('3'),
    ];
    expect(blockPaths(tree)).toEqual(['1', '2', '2.1', '2.1.1', '2.2', '3']);
  });

  it('sort numerically, not as text', () => {
    expect(['10', '9', '2.1', '2', '2.10'].sort(comparePaths)).toEqual(['2', '2.1', '2.10', '9', '10']);
  });
});

describe('where an inserted block goes', () => {
  const paths = ['1', '2', '2.1', '3'];

  it('takes the path of the block it now sits before', () => {
    expect(insertionPoint(paths, '1')).toEqual({ path: '2', after: '1' });
    expect(insertionPoint(paths, '3')).toEqual({ path: '4', after: '3' });
  });

  it('with no path given, goes after the last top-level block — never inside it', () => {
    expect(insertionPoint(['1', '2', '2.1'], undefined)).toEqual({ path: '3' });
  });

  it('refuses a path the page has no block at, naming the ones it has', () => {
    expect(() => insertionPoint(paths, '9')).toThrow(InsertPathError);
    try {
      insertionPoint(paths, '9');
    } catch (e) {
      expect((e as InsertPathError).paths).toEqual(['1', '2', '3']);
      expect((e as Error).message).toContain('1, 2, 3');
    }
  });

  it('refuses a nested path: a flat block there would take its siblings with it', () => {
    expect(() => insertionPoint(paths, '2.1')).toThrow(/inside a block/);
    expect(() => insertionPoint(paths, '2')).toThrow(/holds blocks of its own \(2\.1\)/);
  });

  it('a page with no blocks has nowhere to insert', () => {
    expect(() => insertionPoint([], '1')).toThrow(InsertPathError);
  });
});

describe('the body sent back', () => {
  const tree = [section('1'), component('2'), section('3')];

  it('keeps every section’s scopeId and every component’s data', () => {
    expect(wholeBody(tree)).toEqual([
      { type: 'static', html: '<section>1</section>', scopeId: 'scope-1' },
      { type: 'config', component: 'hero-split', data: { heading: 'hero-split' }, templateVersion: '2.1.0' },
      { type: 'static', html: '<section>3</section>', scopeId: 'scope-3' },
    ]);
  });

  it('reads an older plugin’s component id from templateId', () => {
    expect(
      wholeBlock({ path: '1', kind: 'config', templateId: 'faq', data: { items: [] } }),
    ).toEqual({ type: 'config', component: 'faq', data: { items: [] } });
  });

  it('puts the new block at its path, and leaves the rest in body order', () => {
    const body = wholeBody(tree);
    const out = withNewBlock(blockPaths(tree), body, { path: '3', after: '2' }, {
      type: 'config',
      component: 'cta-band',
      data: {},
    });
    expect(out.map(b => (b.type === 'config' ? b.component : b.type === 'static' ? b.html : ''))).toEqual([
      '<section>1</section>',
      'hero-split',
      'cta-band',
      '<section>3</section>',
    ]);
  });

  it('appends when the insertion path is past the last block', () => {
    const body = wholeBody(tree);
    const out = withNewBlock(blockPaths(tree), body, { path: '4' }, { type: 'prose', markdown: 'x' });
    expect(out.at(-1)).toEqual({ type: 'prose', markdown: 'x' });
  });
});