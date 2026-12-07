import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentHttpError, type AgentClient } from '../lib/agentClient';
import type * as SiteCmd from '../lib/siteCmd';

const fake: { current: AgentClient | null } = { current: null };
vi.mock('../lib/siteCmd', async orig => ({
  ...(await orig<typeof SiteCmd>()),
  client: async () => fake.current,
}));
process.env.PUFFERGO_NO_BROWSER = '1';

const { cmdMedia } = await import('../lib/mediaCmd');

const SITE = 'http://site.test';
const PEXELS = 'https://images.pexels.com/photos/1/a.jpg?auto=compress&cs=tinysrgb';

interface SideloadInput {
  previewUrl: string;
  filename: string;
  alt: string;
  title?: string;
  postId?: number;
  authorCredit?: string;
}

const ctx = (dir: string, positional: string[] = [], flags: Record<string, string> = {}) => ({
  dir,
  positional,
  flags: new Map(Object.entries(flags)),
});

async function workdir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'pg-media-'));
}

async function specFile(dir: string, spec: unknown): Promise<void> {
  await writeFile(join(dir, 'spec.json'), JSON.stringify(spec));
}

async function fetched(dir: string, file = 'images/fetch.json'): Promise<Record<string, any>> {
  return JSON.parse(await readFile(join(dir, file), 'utf8')) as Record<string, any>;
}

describe('media fetch', () => {
  it('tries the keywords in order and saves the cropped URL into the media library', async () => {
    const dir = await workdir();
    await specFile(dir, { hero: ['led video wall stage', 'concert stage'] });
    const searchImages = vi.fn(async (keyword: string) => {
      if (keyword === 'led video wall stage') return {}; // nothing found: the next keyword gets its turn
      return { url: PEXELS, alt: 'Concert stage', author: { name: 'Jane Doe' } };
    });
    const sideloadImage = vi.fn(async (_input: SideloadInput) => ({
      success: true,
      attachmentId: 12,
      url: `${SITE}/wp-content/uploads/2026/11/concert-stage.jpg`,
    }));
    fake.current = { siteUrl: SITE, searchImages, sideloadImage } as unknown as AgentClient;

    const out = await cmdMedia('fetch', ctx(dir, [], { spec: 'spec.json', out: 'images' }));

    expect(out).toMatchObject({ ok: true, requested: 1, fetched: 1, failed: [], out: 'images/fetch.json' });
    expect(searchImages).toHaveBeenNthCalledWith(1, 'led video wall stage', 1600, 900);
    expect(searchImages).toHaveBeenNthCalledWith(2, 'concert stage', 1600, 900);
    const sent = sideloadImage.mock.calls[0]![0];
    // 16:9 crop in the URL; `source` keeps the original the search answered.
    expect(sent.previewUrl).toContain('images.pexels.com');
    expect(sent.previewUrl).toContain('w=1600');
    expect(sent.previewUrl).toContain('h=900');
    expect(sent.previewUrl).toContain('fit=crop');
    expect(sent).toMatchObject({ filename: 'concert-stage', alt: 'Concert stage', authorCredit: 'Jane Doe' });
    expect(await fetched(dir)).toEqual({
      hero: {
        attachmentId: 12,
        url: `${SITE}/wp-content/uploads/2026/11/concert-stage.jpg`,
        source: PEXELS,
        keyword: 'concert stage',
      },
    });
  });

  it('a random placeholder image (picsum) is treated as nothing found, and the next keyword is tried', async () => {
    const dir = await workdir();
    await specFile(dir, { hero: ['led high bay warehouse', 'industrial warehouse lights'] });
    const searchImages = vi.fn(async (keyword: string) =>
      keyword === 'led high bay warehouse'
        ? { url: 'https://picsum.photos/id/37/800/600?fm=webp', alt: 'random photo' }
        : { url: PEXELS, alt: 'Warehouse lights' },
    );
    const sideloadImage = vi.fn(async (_input: SideloadInput) => ({
      success: true,
      attachmentId: 21,
      url: `${SITE}/wp-content/uploads/2026/11/warehouse-lights.jpg`,
    }));
    fake.current = { siteUrl: SITE, searchImages, sideloadImage } as unknown as AgentClient;

    const out = await cmdMedia('fetch', ctx(dir, [], { spec: 'spec.json', out: 'images' }));

    expect(out).toMatchObject({ ok: true, fetched: 1, failed: [] });
    expect(searchImages).toHaveBeenNthCalledWith(2, 'industrial warehouse lights', 1600, 900);
    const sent = sideloadImage.mock.calls[0]![0];
    // The random image never reaches the media library.
    expect(sent.previewUrl).not.toContain('picsum');
    expect((await fetched(dir)).hero.source).toBe(PEXELS);
  });

  it('an Unsplash image is cropped too, a host that takes no crop params is used as it is', async () => {
    const dir = await workdir();
    await specFile(dir, { a: ['factory'], b: ['warehouse'] });
    const sideloadImage = vi.fn(async (input: SideloadInput) => ({
      success: true,
      attachmentId: input.filename === 'factory' ? 1 : 2,
      url: `${SITE}/uploads/${input.filename}.jpg`,
    }));
    fake.current = {
      siteUrl: SITE,
      searchImages: async (keyword: string) =>
        keyword === 'factory'
          ? { url: 'https://images.unsplash.com/photo-1?w=800' }
          : { url: 'https://wordpress.org/photos/wp-content/uploads/warehouse.jpg' },
      sideloadImage,
    } as unknown as AgentClient;

    const out = await cmdMedia(
      'fetch',
      ctx(dir, [], { spec: 'spec.json', out: 'images', width: '1200', height: '675' }),
    );
    expect(out).toMatchObject({ ok: true, requested: 2, fetched: 2, failed: [] });
    const sent = sideloadImage.mock.calls.map(c => c[0]);
    expect(sent[0]!.previewUrl).toContain('w=1200');
    expect(sent[0]!.previewUrl).toContain('h=675');
    expect(sent[0]!.previewUrl).toContain('fit=crop');
    expect(sent[1]!.previewUrl).toBe('https://wordpress.org/photos/wp-content/uploads/warehouse.jpg');
  });

  it('a slot with no image is written as an error and the other slots still land', async () => {
    const dir = await workdir();
    await specFile(dir, { hero: ['nothing here'], card: ['factory floor'] });
    fake.current = {
      siteUrl: SITE,
      searchImages: async (keyword: string) =>
        keyword === 'factory floor' ? { url: 'https://images.unsplash.com/photo-2' } : {},
      sideloadImage: async () => ({ success: true, attachmentId: 7, url: `${SITE}/uploads/factory-floor.jpg` }),
    } as unknown as AgentClient;

    const out = await cmdMedia('fetch', ctx(dir, [], { spec: 'spec.json', out: 'images' }));

    expect(out).toMatchObject({ ok: true, requested: 2, fetched: 1, failed: ['hero'] });
    const saved = await fetched(dir);
    expect(saved.hero).toEqual({ error: 'no image found for "nothing here"' });
    expect(saved.card).toMatchObject({ attachmentId: 7, keyword: 'factory floor' });
  });

  it('a slot the site refuses to sideload keeps the site’s reason, and only that slot fails', async () => {
    const dir = await workdir();
    await specFile(dir, { hero: ['stage'], card: ['factory'] });
    fake.current = {
      siteUrl: SITE,
      searchImages: async () => ({ url: PEXELS }),
      sideloadImage: async (input: SideloadInput) => {
        if (input.filename === 'stage')
          throw new AgentHttpError(400, { code: 'rest_invalid_param', message: 'Image source domain is not allowed' });
        return { success: true, attachmentId: 9, url: `${SITE}/uploads/factory.jpg` };
      },
    } as unknown as AgentClient;

    const out = await cmdMedia('fetch', ctx(dir, [], { spec: 'spec.json', out: 'images' }));

    expect(out).toMatchObject({ ok: true, requested: 2, fetched: 1, failed: ['hero'] });
    const saved = await fetched(dir);
    expect(saved.hero.error).toContain('Image source domain is not allowed');
    expect(saved.card).toMatchObject({ attachmentId: 9 });
  });

  it('refuses a spec it cannot read, and never touches the site', async () => {
    const dir = await workdir();
    fake.current = { siteUrl: SITE } as unknown as AgentClient;

    expect(await cmdMedia('fetch', ctx(dir, [], { out: 'images' }))).toMatchObject({ ok: false, code: 'usage' });
    expect(await cmdMedia('fetch', ctx(dir, [], { spec: 'missing.json', out: 'images' }))).toMatchObject({
      ok: false,
      code: 'file_not_found',
    });
    await writeFile(join(dir, 'bad.json'), '{');
    expect(await cmdMedia('fetch', ctx(dir, [], { spec: 'bad.json', out: 'images' }))).toMatchObject({
      ok: false,
      code: 'format',
    });
    await specFile(dir, ['not', 'an', 'object']);
    expect(await cmdMedia('fetch', ctx(dir, [], { spec: 'spec.json', out: 'images' }))).toMatchObject({
      ok: false,
      code: 'format',
    });
    expect(await cmdMedia('download', ctx(dir, []))).toMatchObject({ ok: false, code: 'usage' });
  });
});
