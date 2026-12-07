/**
 * `puffergo profile …` — the site profile (brand, audience, trust data, keywords) as something an AI can
 * read before it writes, and write without a human copying text between windows.
 *
 * The profile is the one source every generated page, product and post is written from, so `get` is the
 * first thing to run before authoring anything for a site: it says what the site sells, who it sells to,
 * what it is proud of, and which of those are still blank.
 *
 * Everything that has to be enforced — products<=3, keywords<=30, the tone and channel whitelists — is
 * enforced by the plugin, not here: `check` is the same sanitizing pass `set` runs, just without writing.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { AgentClient, AgentHttpError } from './agentClient';
import { ABILITIES_MISSING } from './siteSchema';
import { client, errorOutput, CodedError, type CmdCtx, type Out } from './siteCmd';

export const PROFILE_USAGE = [
  'puffergo profile brief [--out f.json]',
  '                                    给 AI 的生成说明：必填字段、编号规则、骨架、写完跑哪条命令（不写站点）',
  'puffergo profile get                读回画像 + 还缺哪些字段',
  'puffergo profile ask [--out f.json] 按服务端字段清单生成待填模板',
  "puffergo profile check <file.json | --data '{}' | ->   只读校验：必填非空 + 值可用（不写）",
  "puffergo profile set <file.json | --data '{}' | ->  [--dry] [--replace] [--backup <file>]",
  '                                    校验 → 无变化则 noop → 写入 → 回读比对',
  '  退出码：0 通过 / 1 校验失败 / 2 授权或环境 / 3 站点返回错',
  '  [--dir <workdir>] [--site <url>]',
].join('\n');

export interface ProfileCompleteness {
  filled: number;
  total: number;
  percent: number;
  missing: string[];
}

export interface ProfileWarning {
  field: string;
  kind: string;
  message: string;
}

export interface SiteProfileResult {
  profile?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  completeness?: ProfileCompleteness;
  warnings?: ProfileWarning[];
  previous?: Record<string, unknown>;
  mode?: string;
  updatedAt?: string | null;
  written?: boolean;
}

/**
 * An old plugin simply has no `*-site-profile` abilities; core answers `rest_ability_not_found`. That is
 * not something the AI can fix in the file it is holding, so it becomes the same "update the plugin"
 * answer every other missing ability gives.
 */
function profileError(e: unknown): Out | null {
  if (e instanceof AgentHttpError) {
    const code = (e.body as { code?: string } | undefined)?.code;
    if (code && ABILITIES_MISSING.has(code)) {
      return {
        ok: false,
        code: 'update_plugin',
        fix: 'user',
        message:
          "This site's PufferGo plugin is too old to read or write the site profile. In wp-admin, update the PufferGo plugin to the latest version, then try again.",
      };
    }
  }
  return null;
}

/**
 * Where the profile comes from: a file, a JSON string, or stdin.
 *
 * Two ways to write a profile are legitimate and both are supported: the AI keeps the file and hands us
 * the path (`profile.json`), or it holds the data in the conversation and hands us the JSON itself
 * (`--data '{"identity":…}'`, or `-` for stdin). Validation, writing and readback are the same either way.
 */
async function readProfileInput(
  ctx: Pick<CmdCtx, 'positional' | 'flags'>,
  verb: string,
): Promise<Record<string, unknown>> {
  const inline = ctx.flags.get('data');
  if (inline !== undefined) return parseProfileJson(inline, '--data');
  const target = ctx.positional[0];
  if (target === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return parseProfileJson(Buffer.concat(chunks).toString('utf8'), 'stdin');
  }
  return readProfileFile(target, verb);
}

/** The same object-shape rules for every source, so a bad `--data` reads like a bad file. */
function parseProfileJson(raw: string, where: string): Record<string, unknown> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new CodedError('invalid_json', `${where} 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new CodedError('invalid_json', `${where} 顶层必须是一个对象（站点画像 JSON）。`);
  }
  const inner = (json as { profile?: unknown }).profile;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner as Record<string, unknown>;
  return json as Record<string, unknown>;
}

/** Read a profile file, telling the agent apart "not there" from "not JSON" from "not an object". */
async function readProfileFile(file: string | undefined, verb: string): Promise<Record<string, unknown>> {
  if (!file) throw new CodedError('usage', `用法：puffergo profile ${verb} <file.json | --data '{}' | ->`);
  let raw: string;
  try {
    raw = await readFile(resolve(file), 'utf8');
  } catch {
    throw new CodedError('file_not_found', `未找到 profile 文件：${file}`, 'ai');
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new CodedError('invalid_json', `profile 文件不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new CodedError('invalid_json', 'profile 文件顶层必须是一个对象（站点画像 JSON）。');
  }
  // A file holding `{"profile": {...}}` (what `get` prints, or what the ability takes) is accepted as-is.
  const inner = (json as { profile?: unknown }).profile;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
    return inner as Record<string, unknown>;
  }
  return json as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// The one validator both `check` and `set` run.
//
// The profile has exactly two jobs here: (1) the facts are settled — nothing a
// required field is supposed to hold is still blank; (2) the values are usable —
// a year is a year, an email is an email, a phone can be dialled.
//
// Everything else (does the footer show the same phone? does the contact page
// agree?) belongs to those blocks, not here. Checking it twice is how a small
// job turns into an endless one.
// ---------------------------------------------------------------------------

export interface ProfileFinding {
  /** `required` = blank; `format` = present but unusable; `sanitize` = the site would cut it. */
  id: 'required' | 'format' | 'sanitize';
  ok: boolean;
  missing?: string[];
  invalid?: Array<{ path: string; reason: string }>;
  warnings?: ProfileWarning[];
}

/** Read a dotted path (`contact.email`) out of the profile object. */
function readPath(source: Record<string, unknown>, path: string): unknown {
  let node: unknown = source;
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/**
 * Preferences, not facts: a site can be delivered without them, so they are asked but never block.
 * Keeping the exception here (next to the list it modifies) is what stops a second required-list forming.
 */
const OPTIONAL_PATHS = new Set(['special_instructions', 'contact.channels']);

/** The paths a delivered profile must have something in. Derived from the ask groups, not a second list. */
export function requiredProfilePaths(): string[] {
  const paths: string[] = [];
  for (const group of ASK_GROUPS) {
    if (group.canSkip) continue;
    for (const field of group.fields) {
      if (!OPTIONAL_PATHS.has(field.path)) paths.push(field.path);
    }
  }
  if (!paths.includes('language')) paths.push('language');
  return paths;
}

/** Blank fields, in the order the ask groups put them. Empty strings cannot be told from "not set", so both count. */
export function blankRequiredPaths(profile: Record<string, unknown>): string[] {
  return requiredProfilePaths().filter(path => isEmptyValue(readPath(profile, path)));
}

/** Values that are present but unusable. A blank value is `required`'s problem, not this one. */
export function invalidProfileValues(profile: Record<string, unknown>): Array<{ path: string; reason: string }> {
  const bad: Array<{ path: string; reason: string }> = [];

  const founded = readPath(profile, 'identity.founded');
  if (!isEmptyValue(founded) && !/^(18|19|20)\d{2}$/.test(String(founded).trim()))
    bad.push({ path: 'identity.founded', reason: '成立年份要写四位数，比如 2012' });

  const email = readPath(profile, 'contact.email');
  if (!isEmptyValue(email) && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email).trim()))
    bad.push({ path: 'contact.email', reason: '邮箱格式不对，比如 sales@yourdomain.com' });

  const phone = readPath(profile, 'contact.phone');
  if (!isEmptyValue(phone) && String(phone).replace(/\D/g, '').length < 7)
    bad.push({ path: 'contact.phone', reason: '电话要能拨，至少 7 位数字，带国家区号' });

  const products = readPath(profile, 'business.products');
  if (Array.isArray(products) && products.length > 3)
    bad.push({ path: 'business.products', reason: '主推产品最多 3 个，多了页面会散' });

  const keywords = readPath(profile, 'seo.keywords');
  if (Array.isArray(keywords) && keywords.length > 30)
    bad.push({ path: 'seo.keywords', reason: '关键词最多 30 个，多的站点会截掉' });

  return bad;
}

/**
 * The validator `check` and `set` share.
 *
 * `requireComplete` is the only difference between the two callers: `check` is the gate before a site
 * is called done, so a blank required field fails it. `set` may write a single field at a time, so it
 * only refuses values that are unusable.
 */
export function validateProfileLocally(
  profile: Record<string, unknown>,
  options: { requireComplete?: boolean } = {},
): ProfileFinding[] {
  const findings: ProfileFinding[] = [];
  if (options.requireComplete) {
    const missing = blankRequiredPaths(profile);
    findings.push({ id: 'required', ok: missing.length === 0, missing });
  }
  const invalid = invalidProfileValues(profile);
  findings.push({ id: 'format', ok: invalid.length === 0, invalid });
  return findings;
}

/** One sentence a human (or an agent) can act on, from the findings. */
export function profileNextStep(findings: ProfileFinding[]): string {
  const blank = findings.find(f => f.id === 'required')?.missing ?? [];
  const bad = findings.find(f => f.id === 'format')?.invalid ?? [];
  const cut = findings.find(f => f.id === 'sanitize')?.warnings ?? [];
  const parts: string[] = [];
  if (blank.length) parts.push(`填这几个必填字段：${blank.join('、')}`);
  if (bad.length) parts.push(`改这几个值：${bad.map(b => `${b.path}（${b.reason}）`).join('、')}`);
  if (cut.length) parts.push(`这 ${cut.length} 处会被站点改掉，先改文件：${cut.map(w => w.field).join('、')}`);
  return parts.length ? `${parts.join('；')}。改完再跑一遍 profile check。` : '画像已就绪，可以往下走。';
}

// ---------------------------------------------------------------------------
// get — read the site's profile back, with what is still missing
// ---------------------------------------------------------------------------

export async function cmdProfileGet(ctx: CmdCtx): Promise<Out> {
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return withExit(errorOutput(e), 2);
  }
  try {
    const res = await c.getSiteProfile<SiteProfileResult>();
    const gaps = res.completeness?.missing ?? blankRequiredPaths((res.profile ?? {}) as Record<string, unknown>);
    return {
      ok: true,
      ...res,
      gaps,
      required: requiredProfilePaths(),
      next: gaps.length
        ? `还缺 ${gaps.length} 项：${gaps.join('、')}。跑 \`puffergo profile ask\` 生成待填模板。`
        : '画像已就绪。',
    } as Out;
  } catch (e) {
    return profileError(e) ? withExit(profileError(e)!, 2) : withExit(errorOutput(e), 2);
  }
}

// ---------------------------------------------------------------------------
// check — the same validator `set` runs, without writing
// ---------------------------------------------------------------------------

export async function cmdProfileCheck(ctx: CmdCtx): Promise<Out> {
  let profile: Record<string, unknown>;
  try {
    profile = await readProfileInput(ctx, 'check');
  } catch (e) {
    return withExit(errorOutput(e), 1);
  }
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return withExit(errorOutput(e), 2);
  }
  try {
    const findings = validateProfileLocally(profile, { requireComplete: true });
    // The site is the only party that knows what it would cut (limits), so its sanitize pass still runs.
    const res = await c.validateSiteProfile<SiteProfileResult>(profile);
    const warnings = res.warnings ?? [];
    findings.push({ id: 'sanitize', ok: warnings.length === 0, warnings });
    const ok = findings.every(f => f.ok);
    if (!ok) {
      return withExit(
        {
          ok: false,
          code: warnings.length ? 'profile_warnings' : 'profile_incomplete',
          fix: 'ai',
          message: profileNextStep(findings),
          findings,
          gaps: findings.find(f => f.id === 'required')?.missing ?? [],
          profile: res.profile,
          completeness: res.completeness,
          next: profileNextStep(findings),
        },
        1,
      );
    }
    return {
      ok: true,
      valid: true,
      status: 'valid',
      profile: res.profile,
      completeness: res.completeness,
      findings,
      gaps: [],
      next: profileNextStep(findings),
    } as Out;
  } catch (e) {
    return profileError(e) ? withExit(profileError(e)!, 2) : withExit(errorOutput(e), 3);
  }
}

// ---------------------------------------------------------------------------
// set — validate, skip the write when nothing changed, write, read back
// ---------------------------------------------------------------------------

/** Every leaf the file carries, as dotted paths. Arrays count as leaves. */
function leafPaths(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return prefix ? [prefix] : [];
  const out: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out.push(...leafPaths(child, prefix ? `${prefix}.${key}` : key));
  }
  return out;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (isEmptyValue(a) && isEmptyValue(b)) return true;
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** 站点自己维护的字段：文件里可能带着上一次 `profile get` 的旧值，回读不能拿它判失败。 */
const SERVER_MANAGED_PROFILE_PATHS = new Set(['updated_at', 'created_at']);

/** Paths whose value on the site differs from the file — what a readback compares. */
function diffPaths(file: Record<string, unknown>, site: Record<string, unknown>): string[] {
  return leafPaths(file)
    .filter(path => !SERVER_MANAGED_PROFILE_PATHS.has(path))
    .filter(path => !sameValue(readPath(file, path), readPath(site, path)));
}

export async function cmdProfileSet(ctx: CmdCtx): Promise<Out> {
  let profile: Record<string, unknown>;
  try {
    profile = await readProfileInput(ctx, 'set');
  } catch (e) {
    return withExit(errorOutput(e), 1);
  }
  const replace = ctx.flags.get('replace') === 'true' || ctx.flags.get('replace') === '';
  const dry = ctx.flags.get('dry') === 'true' || ctx.flags.get('dry') === '';
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return withExit(errorOutput(e), 2);
  }

  // A partial merge is legitimate (change one sentence), so `set` only refuses values that are unusable.
  const invalid = invalidProfileValues(profile);
  if (invalid.length) {
    return withExit(
      {
        ok: false,
        code: 'profile_invalid',
        fix: 'ai',
        message: `没有写入：${invalid.map(v => `${v.path}（${v.reason}）`).join('、')}。改完再 set。`,
        findings: [{ id: 'format', ok: false, invalid }],
        exitCode: 1,
      },
      1,
    );
  }

  // What the site holds now: the base for "nothing changed, do not write" and for the readback diff.
  let current: Record<string, unknown> | null = null;
  try {
    current = ((await c.getSiteProfile<SiteProfileResult>())?.profile ?? null) as Record<string, unknown> | null;
  } catch {
    current = null; // an unreadable profile must not stop a write; the site validates on its own side
  }

  const unchanged = !replace && current ? diffPaths(profile, current).length === 0 : false;
  if (unchanged) {
    return {
      ok: true,
      status: 'noop',
      mode: 'merge',
      site: c.siteUrl,
      written: false,
      changed: [],
      message: '站点上的画像与你给的文件一致，没有写入。',
    } as Out;
  }
  if (dry) {
    const changed = current ? diffPaths(profile, current) : leafPaths(profile);
    return {
      ok: true,
      status: 'dry_run',
      mode: replace ? 'replace' : 'merge',
      site: c.siteUrl,
      written: false,
      changed,
      message: `预演：将写入 ${changed.length} 个字段${replace ? '（整份覆盖）' : '（合并）'}。`,
    } as Out;
  }

  try {
    const res = await c.updateSiteProfile<SiteProfileResult>(profile, replace ? 'replace' : 'merge');

    const fromFile = ctx.positional[0] && ctx.positional[0] !== '-' && ctx.flags.get('data') === undefined;
    const backup =
      ctx.flags.get('backup') ??
      resolve(ctx.dir, fromFile ? `${stripJson(ctx.positional[0]!)}.previous.json` : 'profile.previous.json');
    if (res.previous) {
      await writeFile(backup, JSON.stringify({ profile: res.previous }, null, 2) + '\n', 'utf8');
    }

    const warnings = res.warnings ?? [];
    if (warnings.length) {
      return withExit(
        {
          ok: false,
          code: 'profile_warnings',
          fix: 'ai',
          mode: res.mode ?? (replace ? 'replace' : 'merge'),
          site: c.siteUrl,
          warnings,
          previous: backup,
          message: `写进去了，但站点改动了 ${warnings.length} 处（见 warnings）。把文件改成站点接受的值，再 set 一次。`,
        },
        1,
      );
    }

    // Read back and compare field by field: "the write said ok" is not evidence that the site kept it.
    let readback: { ok: boolean; skipped?: boolean; reason?: string; diff?: string[] } = { ok: true };
    try {
      const after = ((await c.getSiteProfile<SiteProfileResult>())?.profile ?? {}) as Record<string, unknown>;
      const diff = diffPaths(profile, after);
      readback = diff.length ? { ok: false, diff } : { ok: true };
    } catch (e) {
      readback = { ok: true, skipped: true, reason: e instanceof Error ? e.message : '回读失败' };
    }
    if (!readback.ok) {
      return withExit(
        {
          ok: false,
          code: 'readback_diff',
          fix: 'ai',
          site: c.siteUrl,
          mode: res.mode ?? 'merge',
          diff: readback.diff,
          previous: backup,
          message: `写进去了，但回读不一致：${(readback.diff ?? []).join('、')}。先看这几个字段站点实际存了什么。`,
        },
        3,
      );
    }

    return {
      ok: true,
      status: 'written',
      mode: res.mode ?? 'merge',
      site: c.siteUrl,
      completeness: res.completeness,
      warnings: [],
      readback,
      changed: current ? diffPaths(profile, current) : leafPaths(profile),
      previous: backup,
      note: '合并写入：文件没提到的块保持原样。撤销用 previous 文件加 --replace 再写一次。',
    } as Out;
  } catch (e) {
    return profileError(e) ? withExit(profileError(e)!, 2) : withExit(errorOutput(e), 3);
  }
}

/** Exit codes: 0 pass, 1 validation failed, 2 auth/environment, 3 site returned an error. */
function withExit(result: Out, code: number): Out {
  return { ...result, exitCode: code };
}

// ---------------------------------------------------------------------------
// brief — what the AI must write, not what the site should generate
//
// The AI is the generator: it already writes every page, so it writes the profile too. What it cannot
// guess is the site's field list, which fields are required, and how demo data must be marked. This
// command answers exactly those three questions and stops there — it writes nothing to the site.
// ---------------------------------------------------------------------------

export const DEMO_RULES = [
  'Fill every field. A demo site must not show blanks or "TBD" — invent a plausible value instead.',
  'Brand, story, address and contact details read like a real company: no marker in visible copy.',
  'Put PGDEMO- on identifiers only: registration_number (e.g. PGDEMO-91440605MA5C8K2X7Q) and every certificate number (e.g. PGDEMO-CERT-01).',
  'Numbers must be specific and mutually consistent; write them to facts.json once and take them from there everywhere else.',
  'Give at least four certifications. Certifications are plain strings: standard + issuer + PGDEMO- number.',
];

/** Build the nested skeleton the AI fills in, from dotted paths. */
function skeleton(paths: string[]): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const path of paths) {
    const parts = path.split('.');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (typeof node[part] !== 'object' || node[part] === null) node[part] = {};
      node = node[part] as Record<string, unknown>;
    }
    node[parts[parts.length - 1]!] = '';
  }
  return root;
}

export async function cmdProfileBrief(ctx: CmdCtx): Promise<Out> {
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return withExit(errorOutput(e), 2);
  }
  try {
    const res = await c.getSiteProfile<SiteProfileResult>();
    const current = res.profile ?? {};
    const blocks = (res.limits as { blocks?: ServerBlocks } | undefined)?.blocks;
    const required = new Set(requiredProfilePaths());

    const fields = askPlan(blocks).flatMap(group =>
      group.fields.map(field => {
        const value = valueAt(current, field.path);
        const filled = !isEmptyValue(value);
        return {
          path: field.path,
          required: required.has(field.path),
          group: group.id,
          write: field.question,
          example: field.example,
          ...(filled ? { keep: true, current: briefValue(value) } : {}),
        };
      }),
    );

    const out = {
      ok: true,
      site: c.siteUrl,
      task: 'Write the site profile yourself, from the facts the customer gave and the rules below.',
      writeTo: { profile: 'profile.json', facts: 'facts.json' },
      then: ['puffergo profile check profile.json', 'puffergo profile set profile.json'],
      rules: DEMO_RULES,
      factsFile: { demo: 'PufferGoDemo', note: 'Every number on every page comes from this file.' },
      fields,
      fieldCount: fields.length,
      skeleton: skeleton(fields.map(f => f.path)),
      next: 'Write profile.json (and facts.json) now. Fields marked keep already hold real data — do not overwrite them.',
    };
    if (ctx.flags.get('out')) {
      await writeFile(resolve(ctx.dir, ctx.flags.get('out')!), JSON.stringify(out, null, 2) + '\n', 'utf8');
    }
    return out as Out;
  } catch (e) {
    return profileError(e) ? withExit(profileError(e)!, 2) : withExit(errorOutput(e), 3);
  }
}

function stripJson(file: string): string {
  return file.replace(/\.json$/i, '');
}

// ---------------------------------------------------------------------------
// ask — the profile turned into the questions a customer can answer in one pass
// ---------------------------------------------------------------------------

/**
 * 画像那 28 项是按数据结构排的，不是按人脑子排的。客户坐在对面时，一次问 28 个字段没人答得完，
 * 所以这里把它们折成几组能一口气说完的话，并标出哪些不答也能开工（trustData、证言这类
 * 大多数站本来就没有）。已填的字段不再问 —— 客户说过一遍的东西不能再让他说第二遍。
 *
 * 顺序照 COMPLETENESS_FIELDS 走，否则插件那头加字段、这头悄悄漏问，谁都发现不了。
 */
const ASK_GROUPS: Array<{
  id: string;
  label: string;
  why: string;
  canSkip: boolean;
  /** Extra paths this group covers when the server never says one way or the other. */
  also?: string[];
  fields: Array<{ path: string; question: string; example: string }>;
}> = [
  {
    id: 'identity',
    label: '你是谁',
    why: '公司名、行业、产品是每一页都会用到的底层信息；这几项空着，写出来的就是谁都能套的通用话。',
    canSkip: false,
    also: ['identity.legal_name', 'identity.registration_number'],
    fields: [
      {
        path: 'identity.brand_name',
        question: '公司/品牌的正式名称是什么？',
        example: 'Ningbo Axion Lighting Co., Ltd.',
      },
      {
        path: 'identity.slogan',
        question: '一句话说清你卖什么、给谁。',
        example: 'Industrial LED lighting for warehouses and factories',
      },
      { path: 'identity.founded', question: '哪一年成立的？', example: '2012' },
      {
        path: 'identity.story',
        question: '公司是怎么起来的？两三句就够。',
        example: '2012 年从模具车间起家，2016 年开始做整灯出口。',
      },
      {
        path: 'business.industry',
        question: '你所在的行业怎么说？用英文更准。',
        example: 'Commercial & industrial LED lighting',
      },
      {
        path: 'business.products',
        question: '主要卖哪几类产品？最多三个。',
        example: 'LED high bay / linear light / floodlight',
      },
    ],
  },
  {
    id: 'audience',
    label: '卖给谁',
    why: '同一个产品，写给仓库经理和写给采购，句子完全不一样；地域还决定写不写认证、写不写运费。',
    canSkip: false,
    fields: [
      {
        path: 'audience.role',
        question: '你的客户在公司里一般是什么角色？',
        example: 'Facility manager, procurement manager',
      },
      {
        path: 'audience.priorities',
        question: '他们挑供应商时最在意什么？',
        example: '交期、认证齐不齐、能不能小批量试单',
      },
      { path: 'audience.regions', question: '主要卖到哪些国家或地区？', example: '德国、墨西哥、中东' },
    ],
  },
  {
    id: 'advantage',
    label: '凭什么选你',
    why: '这是页面里最有说服力的部分，也是 AI 最容易编套话的地方——你不给，它只能写「品质保证、价格合理」。',
    canSkip: false,
    also: ['advantage.tone'],
    fields: [
      {
        path: 'advantage.pillars',
        question: '客户为什么选你、不选隔壁？列两三条。',
        example: '自有工厂 / 五年质保 / 七天打样',
      },
      { path: 'advantage.certifications', question: '有哪些认证或资质？', example: 'CE, RoHS, DLC, ISO 9001' },
      {
        path: 'advantage.pain_points',
        question: '客户下单前最常担心什么？',
        example: '怕货不对板、怕认证过不了、怕交期拖',
      },
    ],
  },
  {
    id: 'trustData',
    label: '实力数字',
    why: '数字比形容词可信。有几项写几项，没有就空着——编出来的数字一旦被客户看到，比不写更糟。',
    canSkip: true,
    fields: [
      { path: 'trustData.employees', question: '公司多少人？', example: '120' },
      { path: 'trustData.factoryAreaSqm', question: '厂房多少平米？', example: '8000' },
      { path: 'trustData.annualCapacity', question: '年产能大概多少？', example: '500,000 pcs / year' },
      { path: 'trustData.productionLines', question: '几条产线？', example: '6' },
      { path: 'trustData.passRate', question: '良品率多少？', example: '99.3%' },
      { path: 'trustData.servedCountries', question: '卖过多少个国家和地区？', example: '32' },
      { path: 'trustData.servedClients', question: '服务过多少客户？', example: '400+' },
      { path: 'trustData.avgResponseHours', question: '询盘平均多久回复？', example: '8' },
      {
        path: 'trustData.representativeClients',
        question: '有代表性的大客户吗？不方便说名字就写类型。',
        example: '某欧洲连锁仓储',
      },
    ],
  },
  {
    id: 'testimonials',
    label: '客户评价',
    why: '一句真人说的话，抵得上一段自夸。现在没有也能开工，有了随时补。',
    canSkip: true,
    fields: [
      {
        path: 'testimonials',
        question: '有客户愿意给你一句话评价吗？一条也行，注明是谁说的。',
        example: 'Hans Mueller, LogiTech GmbH：灯装完电费降了一半。',
      },
    ],
  },
  {
    id: 'contact',
    label: '怎么联系你',
    why: '页脚、联系我们、询盘表单都从这里取；写错了客户就联系不上你。',
    canSkip: false,
    fields: [
      { path: 'contact.email', question: '对外收询盘的邮箱是哪个？', example: 'sales@yourdomain.com' },
      { path: 'contact.phone', question: '对外电话？带国家区号。', example: '+86 574 8888 6666' },
      { path: 'contact.address', question: '公司地址怎么写？', example: 'Ningbo, Zhejiang, China' },
      {
        path: 'contact.channels',
        question: '还用哪些沟通方式？（WhatsApp / 微信 / 领英…）',
        example: 'WhatsApp +86 138…, LinkedIn /company/…',
      },
    ],
  },
  {
    id: 'seo',
    label: '搜索与写法',
    why: '关键词决定页面往哪个方向写；写法的禁忌（不能说「最便宜」这类）说了我就会照做。',
    canSkip: false,
    also: ['language'],
    fields: [
      {
        path: 'seo.keywords',
        question: '你希望客户搜哪些词找到你？最多 30 个，想不全就写三五个核心词，其余我来调研补。',
        example: 'led high bay, warehouse lighting, industrial led light',
      },
      {
        path: 'special_instructions',
        question: '有什么必须照做或必须避开的写法？',
        example: '不写「最便宜」；型号必须带 AeroPro 前缀',
      },
    ],
  },
];

/** 插件那边的 is_empty 规则，照抄一份：判据不一致的话，"已填"和"还要问"会互相打脸。 */
function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'number') return value === 0;
  return false;
}

// ---------------------------------------------------------------------------
// Which fields to ask about: the server's list, not this file's
// ---------------------------------------------------------------------------

/** Field name → the words a customer would use for it, for paths this file has no question for. */
const FIELD_LABELS: Record<string, string> = {
  brand_name: '公司名',
  legal_name: '公司注册全称',
  registration_number: '工商注册号',
  slogan: '一句话介绍',
  founded: '成立年份',
  story: '公司来历',
  industry: '所在行业',
  products: '主推产品',
  role: '买家角色',
  priorities: '买家最在意的事',
  regions: '销售地区',
  tone: '文案语气',
  pillars: '竞争优势',
  certifications: '认证资质',
  pain_points: '买家下单前的担忧',
  employees: '公司人数',
  factoryAreaSqm: '厂房面积',
  annualCapacity: '年产能',
  productionLines: '产线数量',
  passRate: '良品率',
  servedCountries: '出口国家数',
  servedClients: '服务客户数',
  avgResponseHours: '询盘响应时长',
  representativeClients: '代表性客户',
  email: '联系邮箱',
  phone: '联系电话',
  address: '公司地址',
  channels: '其他联系方式',
  keywords: '目标关键词',
  language: '站点语言',
  special_instructions: '写作禁忌',
};

/** Block name → a label and a why, the way ASK_GROUPS has one. */
const GROUP_META: Record<string, { label: string; why: string }> = {
  identity: { label: '你是谁', why: '公司名、行业、产品是每一页都会用到的底层信息。' },
  business: { label: '你卖什么', why: '行业和产品决定页面往哪个方向写。' },
  audience: { label: '卖给谁', why: '同一个产品，写给不同角色，句子完全不一样。' },
  advantage: { label: '凭什么选你', why: '这是最有说服力的部分，也是 AI 最容易编套话的地方。' },
  trustData: { label: '实力数字', why: '数字比形容词可信；没有就空着，不要编。' },
  testimonials: { label: '客户评价', why: '一句真人说的话，抵得上一段自夸；没有也能开工。' },
  contact: { label: '怎么联系你', why: '页脚、联系我们、询盘表单都从这里取。' },
  seo: { label: '搜索与写法', why: '关键词决定页面往哪个方向写。' },
  assets: { label: '品牌素材', why: 'Logo 从这里的附件 ID 或网址取，没有就用文字兜底。' },
  language: { label: '语言', why: '决定页面默认用哪种语言写。' },
};

/** One group of questions, with the paths behind it resolved into the words a customer can answer. */
interface AskGroup {
  id: string;
  label: string;
  why: string;
  canSkip: boolean;
  fields: Array<{ path: string; question: string; example: string }>;
}

interface ServerBlocks {
  [block: string]: string[] | string;
}

/** No server answer at all: the written questions are still the best list we have. */
/** Paths the written questions cover: what the site lists is asked, what it doesn't is dropped. */
const groupPaths = (group: (typeof ASK_GROUPS)[number]): string[] => group.fields.map(f => f.path);

/**
 * Paths a group carries regardless of the server's list — older plugins have no `limits.blocks` for
 * these, and dropping a top-level field silently would lose a question the customer can answer.
 */
const groupAlways = (group: (typeof ASK_GROUPS)[number]): string[] => group.also ?? [];

/** A one-segment path belongs to a top-level "profile" bucket unless a written group already owns it. */
const TOP_LEVEL = 'profile';
const OWNED_TOP_LEVEL = new Set(ASK_GROUPS.map(g => g.id));
const isTopLevel = (path: string) =>
  !path.includes('.') && !OWNED_TOP_LEVEL.has(path.replace(/^[^.]*\./, '')) && !OWNED_TOP_LEVEL.has(path);

/** `identity.brand_name` → ['identity', 'brand_name']. */
function splitPath(path: string): { block: string; name: string } {
  const i = path.lastIndexOf('.');
  return i < 0 ? { block: '', name: path } : { block: path.slice(0, i), name: path.slice(i + 1) };
}

/**
 * The customer's words for a path: the written question when this file has one, else a question built
 * from the field name. A field the server added after this Skill shipped is still asked, so a new field
 * cannot end up permanently blank.
 */
function questionFor(block: string, name: string): { path: string; question: string; example: string } {
  const path = block ? `${block}.${name}` : name;
  const written = ASK_GROUPS.flatMap(g => g.fields).find(f => f.path === path);
  if (written) return written;
  const label = FIELD_LABELS[name];
  return label
    ? { path, question: `${label}是什么？（如果还没有，直接说「没有」）`, example: '' }
    : { path, question: `「${name}」这一项，你的情况是什么？`, example: '' };
}

/**
 * The questions to ask, derived from the fields the SERVER says it has (`limits.blocks`), not only from
 * the written list above: a field the plugin added is asked even though this Skill predates it, and an
 * optional block the server has dropped is not asked at all. The written list only decides phrasing,
 * grouping and which blocks may be skipped.
 */
function askPlan(blocks: ServerBlocks | undefined): AskGroup[] {
  const known = new Map<string, string[]>(); // block → field names, in the server's order
  if (blocks) {
    for (const [block, fields] of Object.entries(blocks)) {
      if (Array.isArray(fields)) known.set(block, fields.map(String));
    }
  }
  const serverSays = known.size > 0;
  const ordered = ASK_GROUPS.map(g => ({
    ...g,
    paths: groupPaths(g),
    always: groupAlways(g),
  }));
  const covered = new Set(ordered.flatMap(g => g.paths));
  interface ExtraGroup {
    id: string;
    label: string;
    why: string;
    canSkip: boolean;
    paths: string[];
  }
  const extra: ExtraGroup[] = [];

  if (serverSays) {
    // A field the server has that no group mentions → its own group, so it still gets asked.
    for (const [block, names] of known) {
      for (const name of names) {
        const path = block ? `${block}.${name}` : name;
        if (covered.has(path)) continue;
        const groupId = block || 'other';
        const meta = GROUP_META[groupId] ?? {
          label: groupId,
          why: '这一组字段是本项目的服务端新增的，按它的问题问客户就行。',
        };
        let group = extra.find(g => g.id === groupId);
        if (!group) {
          group = { id: groupId, label: meta.label, why: meta.why, canSkip: true, paths: [] };
          extra.push(group);
        }
        group.paths.push(path);
        covered.add(path);
      }
    }
    // The server's list is authoritative per field: a block it does not list is not asked at all, and
    // inside a block it does list a path that belongs to it is kept (a written question may cover a
    // field the site leaves implicit, like `testimonials` as a whole) while fields it newly names are
    // added below. Top-level paths are exempt — no plugin has ever listed them.
    for (const g of ordered) {
      g.paths = g.paths.filter(p => {
        if (isTopLevel(p)) return true;
        const { block } = splitPath(p);
        return known.has(block);
      });
    }
    // Keep the written order, but add the server's fields this group had no question for.
    for (const g of ordered) {
      for (const sofar of g.paths.map(splitPath)) {
        const listed = known.get(sofar.block) ?? [];
        for (const name of listed) {
          const path = `${sofar.block}.${name}`;
          if (!g.paths.includes(path)) g.paths.push(path);
        }
      }
    }
    // Always-asked paths join their group when the block exists, else ride along as top-level questions.
    for (const g of ordered) {
      for (const p of g.always) {
        const block = splitPath(p).block;
        if (block && known.has(block) && !g.paths.includes(p)) g.paths.push(p);
      }
    }
  }

  const all: Array<{ id: string; label: string; why: string; canSkip: boolean; paths: string[] }> = [
    ...ordered.map(g => ({ id: g.id, label: g.label, why: g.why, canSkip: g.canSkip, paths: g.paths })),
    ...extra,
  ];
  const planned = all.map(g => ({
    id: g.id,
    label: g.label,
    why: g.why,
    canSkip: g.canSkip,
    fields: g.paths.map(p => {
      const { block, name } = splitPath(p);
      return questionFor(block, name);
    }),
  }));
  // Whatever an always-asked path did not land in a group lands in a final one.
  const placed = new Set(planned.flatMap(g => g.fields.map(f => f.path)));
  const orphans = ordered
    .flatMap(g => g.always)
    .filter(p => !placed.has(p))
    .map(p => questionFor('', p));
  if (orphans.length) {
    planned.push({
      id: TOP_LEVEL,
      label: '写作与语言',
      why: '这几项不挂在任何一部分下面，但每条规则都会影响写出来的东西。',
      canSkip: false,
      fields: orphans,
    });
  }
  return planned;
}

function valueAt(profile: Record<string, unknown>, path: string): unknown {
  let cur: unknown = profile;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** 一句话概括已有值：客户看到"我上次说过了"就不会重复讲。 */
function briefValue(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} 条`;
  if (typeof value === 'string') {
    const flat = value.replace(/\s+/g, ' ').trim();
    return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat;
  }
  return String(value);
}

export async function cmdProfileAsk(ctx: CmdCtx): Promise<Out> {
  let c: AgentClient;
  try {
    c = await client(ctx);
  } catch (e) {
    return errorOutput(e);
  }
  try {
    const res = await c.getSiteProfile<SiteProfileResult>();
    const profile = res.profile ?? {};
    const filledNow: Array<{ path: string; value: string }> = [];
    // The server's field list decides WHAT is asked (limits.blocks); this file only words the questions.
    const blocks = (res.limits as { blocks?: ServerBlocks } | undefined)?.blocks;
    const ask = askPlan(blocks)
      .map(group => {
        const fields = group.fields.filter(f => {
          const v = valueAt(profile, f.path);
          if (isEmptyValue(v)) return true;
          filledNow.push({ path: f.path, value: briefValue(v) });
          return false;
        });
        return { id: group.id, label: group.label, why: group.why, canSkip: group.canSkip, fields };
      })
      .filter(g => g.fields.length > 0);

    const askCount = ask.reduce((n, g) => n + g.fields.length, 0);
    return {
      ok: true,
      site: c.siteUrl,
      completeness: res.completeness,
      filledNow,
      ask,
      askCount,
      next: askCount
        ? 'Ask every group above in ONE message — not one question at a time, and not a second round for the skipped ones. Say up front that this is what the AI writes every page from (and what makes the site quotable by AI answer engines). Mark the canSkip groups as "if you have it" so the customer can leave them blank and still start. One answer covers several fields, so do not re-ask anything listed in filledNow.'
        : 'Nothing to ask: every field that matters is filled. Read the profile with `puffergo profile get` and start writing.',
    };
  } catch (e) {
    return profileError(e) ?? errorOutput(e);
  }
}
