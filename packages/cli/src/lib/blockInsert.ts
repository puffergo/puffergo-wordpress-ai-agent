/**
 * `pages insert` on the CLI side: where a block goes on a page, and the page's body with it in place.
 *
 * The plugin reads and writes a post's body as a flat list of blocks in body order, but describes it to the AI
 * as a tree of units with paths — `1`, `2`, `2.1` (a block nested in the second one), `2.1.3` — and only writes
 * whole bodies (`update-body`). Putting one section in the middle of a page is therefore: read the body as it is,
 * give every block its path, and rebuild the flat list with the new block spliced in.
 *
 * Two rules keep that safe:
 *   - the new block takes the path of the block it now sits BEFORE: `--after 1` → path `2`; no `--after` → one
 *     past the last top-level path (never inside the last block, which may be body text whose paragraphs have
 *     paths of their own).
 *   - a nested block is never a target, and never a place to insert after: replacing it with one flat block would
 *     drop its siblings, and "after 2" inside a two-column section is not what the customer meant.
 *
 * Nothing here talks to WordPress: `pagesCmd` reads the page and sends the blocks.
 */

import type { ContentBlock } from './productTypes';


/** A block as `get-blocks` describes it: its path, its kind, and its children. */
export interface PathInfo {
  path: string;
  kind?: string;
  innerBlocks?: PathInfo[];
}

/** Every block in the tree with its own path: each parent first, then its children, in body order. */
export function blocksPathOf(blocks: PathInfo[]): PathInfo[] {
  return blocks.flatMap(b => [b, ...blocksPathOf(b.innerBlocks ?? [])]);
}

/** Just the paths, in the order the body holds them. */
export const blockPaths = (blocks: PathInfo[]): string[] => blocksPathOf(blocks).map(b => b.path);

/**
 * A block as `get-blocks full` gives it: the whole content of each kind, in its own field. `kind` is what
 * chooses the field — `prose` carries `markdown`, `static` its `html`, `config` its `data`.
 */
export interface FullBlock extends PathInfo {
  /** A section's scope: its compiled CSS is scoped by it, so it travels with the HTML or the CSS breaks. */
  scopeId?: string;
  markdown?: string;
  html?: string;
  /** A component's id under the name the plugin reports it as; older plugins say `templateId`. */
  component?: string;
  templateId?: string;
  templateVersion?: string;
  data?: Record<string, unknown>;
  raw?: string;
  text?: string;
}

/** One block of the body as `update-body` takes it back. */
export function wholeBlock(b: FullBlock): ContentBlock {
  if (b.kind === 'prose') return { type: 'prose', markdown: b.markdown ?? '' };
  if (b.kind === 'static') return { type: 'static', html: b.html ?? '', ...(b.scopeId ? { scopeId: b.scopeId } : {}) };
  if (b.kind === 'config')
    return {
      type: 'config',
      component: b.component || b.templateId || '',
      data: b.data && typeof b.data === 'object' ? b.data : {},
      ...(b.templateVersion ? { templateVersion: b.templateVersion } : {}),
    };
  if (b.kind === 'native') return { type: 'native', raw: b.raw ?? '', ...(b.text ? { text: b.text } : {}) };
  throw new Error(`A block of kind ${String(b.kind)} can't be sent back.`);
}

/**
 * The whole body in the order `update-body` rebuilds it from (the same order the paths number), every block
 * with what it stores: a section's `scopeId`, a component's data. Sending the body back without those would
 * re-scope every section (its compiled CSS no longer matches) and blank every component.
 */
export function wholeBody(blocks: FullBlock[]): ContentBlock[] {
  return blocksPathOf(blocks).map(wholeBlock);
}

const nums = (p: string) => p.split('.').map(Number);

/** Body order for block paths: `2` before `2.1`, `9` before `10`. */
export function comparePaths(a: string, b: string): number {
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

/** The top-level paths (`1`, `2`, …) in body order. */
const topPaths = (paths: string[]): string[] => [...new Set(paths.map(p => p.split('.')[0]!))].sort(comparePaths);

/** Where the new block goes: the path it takes (of the block that now follows it), and what it follows. */
export interface Insertion {
  path: string;
  after?: string;
}

/** A path that can't take a block here. `paths` are the ones that can, for the AI to choose from. */
export class InsertPathError extends Error {
  constructor(
    message: string,
    readonly paths: string[],
  ) {
    super(message);
  }
}

/**
 * Where a block inserted after `after` goes. Every refusal names the paths that can be used, so the AI asks the
 * customer with facts in hand instead of re-reading the page or guessing.
 */
export function insertionPoint(paths: string[], after?: string): Insertion {
  const top = topPaths(paths);
  if (!top.length) throw new InsertPathError('This page has no blocks yet, so there is no path to insert at.', []);
  if (after === undefined) return { path: String(Number(top.at(-1)) + 1) };

  if (!paths.includes(after))
    throw new InsertPathError(`There is no block at path ${after} on this page. The paths are ${top.join(', ')}.`, top);
  if (after.includes('.'))
    throw new InsertPathError(
      `Path ${after} is inside a block, not between two of them. Insert after a top-level path: ${top.join(', ')}.`,
      top,
    );
  const inside = paths.filter(p => p.startsWith(`${after}.`));
  if (inside.length)
    throw new InsertPathError(
      `Block ${after} holds blocks of its own (${inside.join(', ')}), so a new block can't go between it and them. Insert after the last of them, or at the end.`,
      [...top, ...inside],
    );
  return { path: String(Number(after) + 1), after };
}

/** The whole body (`body`) with `block` at `insertion.path`. `paths` is those blocks' paths, in body order. */
export function withNewBlock(
  paths: string[],
  body: ContentBlock[],
  insertion: Insertion,
  block: ContentBlock,
): ContentBlock[] {
  const out = [...body];
  const at = paths.findIndex(p => comparePaths(p, insertion.path) >= 0);
  out.splice(at < 0 ? out.length : at, 0, block);
  return out;
}

/**
 * What the preview shows: the block the new one follows and the new one, sent as one replacement for that block.
 * `preview-blocks` swaps ONE block, so the new block rides along in that block's slot — every other block of the
 * page is unchanged, and the customer sees the new one exactly where it will go.
 */
export function previewPair(current: ContentBlock, inserted: ContentBlock): ContentBlock[] {
  return [current, inserted];
}
