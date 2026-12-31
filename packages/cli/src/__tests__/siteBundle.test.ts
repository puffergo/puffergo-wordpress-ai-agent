/**
 * Config values travel as opaque JSON — except when they hold a picture.
 *
 * A plugin can store a setting as `{ id, url }`, and often as a JSON *string* holding that object. The URL
 * must follow the site; the id must be the target's own attachment, or the target builds a srcset from
 * whatever attachment carries the source's number. These are the rules that keep the two halves together.
 */

import { describe, expect, it } from 'vitest';
import { rewriteForTarget, syncMediaRefIds } from '../lib/siteBundle';

const SOURCE = 'http://playground.local';
const TARGET = 'https://wall-systems.puffergo.com';
const SRC_URL = `${SOURCE}/wp-content/uploads/2026/12/hero.webp`;
const TGT_URL = `${TARGET}/wp-content/uploads/sites/139/2026/12/hero.webp`;

const rewrite = <T>(v: T): T => rewriteForTarget(v, new Map([[SRC_URL, TGT_URL]]), SOURCE, TARGET);
const urlToId = new Map([[TGT_URL, 800]]);

describe('config media references', () => {
  it('re-points an id that sits next to its url', () => {
    const out = syncMediaRefIds({ image: { id: 199, url: TGT_URL } }, urlToId);
    expect(out).toEqual({ image: { id: 800, url: TGT_URL } });
  });

  it('opens a JSON string, rewrites the escaped url inside, and closes it again as a string', () => {
    // Exactly how the plugin stores it: an option whose value is encoded JSON, with escaped slashes.
    const stored = JSON.stringify({ showcase: { hero: { bg_image: { id: 199, url: SRC_URL } } } }).replace(
      /\//g,
      '\\/',
    );
    const out = syncMediaRefIds({ puffergo_template_config_product_archive: stored }, urlToId, rewrite);
    const value = (out as Record<string, string>).puffergo_template_config_product_archive;
    expect(typeof value).toBe('string');
    expect(JSON.parse(value)).toEqual({ showcase: { hero: { bg_image: { id: 800, url: TGT_URL } } } });
  });

  it('leaves a plain string alone, even one that starts with a bracket', () => {
    expect(syncMediaRefIds('[not json', urlToId)).toBe('[not json');
  });

  it('leaves an id alone when the url is not one of the bundle’s images', () => {
    const out = syncMediaRefIds({ image: { id: 199, url: 'https://example.com/x.png' } }, urlToId);
    expect(out).toEqual({ image: { id: 199, url: 'https://example.com/x.png' } });
  });

  it('walks arrays and nested objects', () => {
    const out = syncMediaRefIds([{ a: [{ id: 1, url: TGT_URL }] }], urlToId);
    expect(out).toEqual([{ a: [{ id: 800, url: TGT_URL }] }]);
  });
});
