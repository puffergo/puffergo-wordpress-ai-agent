/**
 * The two Skills tell the customer the same thing about logging in and about where the site password
 * lives. That text is deliberately inline in each SKILL.md — the AI needs it before it runs the first
 * command, i.e. before it would read a reference file — so it is copied, and copies drift. This test is
 * the guard: edit one copy and it fails, naming the file that fell behind.
 *
 * Only the command each Skill verifies with differs, so that one token is normalised away.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'skills');

/** Skill → the command it runs to prove the authorisation took. */
const VERIFY_COMMAND: Record<string, string> = {
  'puffergo-wordpress-content': 'pages types',
  'puffergo-wordpress-products': 'products schema',
};

const skills = Object.keys(VERIFY_COMMAND);

const read = (skill: string) => readFileSync(join(SKILLS_DIR, skill, 'SKILL.md'), 'utf8');

/** The `## <name>` section's body, with the Skill's own verify command blanked out. Stops at the next
 *  heading of any level — the content Skill's 授权 section is followed by a `#` lane heading, not `##`. */
function section(skill: string, name: string): string {
  const doc = read(skill);
  const body = new RegExp(`\\n## ${name}\\n([\\s\\S]*?)(?=\\n#|$)`).exec(doc);
  expect(body, `${skill} has no "## ${name}" section`).not.toBeNull();
  return body![1]!.trim().split(VERIFY_COMMAND[skill]!).join('<verify>');
}

describe('SKILL.md 两份共用的段落', () => {
  it('授权 的说法完全一致', () => {
    const [first, ...rest] = skills.map(s => section(s, '授权'));
    for (const [i, body] of rest.entries())
      expect(body, `${skills[i + 1]} 的「授权」和 ${skills[0]} 不一致`).toBe(first);
  });

  it('每份都写了不要问「点好了吗」', () => {
    for (const skill of skills) expect(section(skill, '授权'), skill).toContain('不要问客户「点好了吗」');
  });

  it('每份都写了凭据在本机、不要打开', () => {
    for (const skill of skills) {
      const doc = read(skill);
      expect(doc, skill).toContain('~/.puffergo/credentials.json');
      expect(doc, skill).toMatch(/不要(打开它|打开)/);
    }
  });

  it('每份都写了 Node 版本下限和自己安装', () => {
    for (const skill of skills) expect(read(skill), skill).toContain('winget install OpenJS.NodeJS.LTS');
  });
});

describe('区块写作参考三份一致', () => {
  // `skill-refs/blocks` 是唯一真源；bundle 会把它抄进三个技能。抄完没人核对就会漂，这里兜住。
  const SOURCE = join(import.meta.dirname, '..', '..', 'skill-refs', 'blocks');
  const SKILLS = ['puffergo-wordpress-deploy', 'puffergo-wordpress-content', 'puffergo-wordpress-products'];
  const FILES = ['blocks.md', 'prose.md', 'static.md'];

  it('每个技能的 references/blocks 都和 skill-refs 一致', () => {
    for (const skill of SKILLS)
      for (const file of FILES)
        expect(
          readFileSync(join(SKILLS_DIR, skill, 'references', 'blocks', file), 'utf8'),
          `${skill}/references/blocks/${file} 和 skill-refs 不一致，跑 pnpm -F puffergo bundle`,
        ).toBe(readFileSync(join(SOURCE, file), 'utf8'));
  });
});

describe('四个技能必须互相知道', () => {
  const ALL = [
    'puffergo-wordpress-deploy',
    'puffergo-wordpress-content',
    'puffergo-wordpress-products',
    'puffergo-wordpress-analytics',
  ];

  it('每一份都有一节「四个技能各管什么」，内容完全一致', () => {
    const blocks = ALL.map(skill => {
      const doc = read(skill);
      // 块到「四条规矩」的最后一条为止 —— 后面是各技能自己的开场白，不属于这一节。
      const m = /\n## 四个技能各管什么[^\n]*\n([\s\S]*?半套做法比不答更糟[^\n]*)/.exec(doc);
      expect(m, `${skill} 没有「三个技能各管什么」一节`).not.toBeNull();
      return m![1]!.trim();
    });
    for (const [i, body] of blocks.entries()) expect(body, `${ALL[i]} 的互相说明和其它技能不一致`).toBe(blocks[0]);
  });

  it('每一份都点名了另外三个技能 —— 问到就要答得出', () => {
    for (const skill of ALL) {
      const doc = read(skill);
      const block = /\n## 四个技能各管什么[^\n]*\n([\s\S]*?半套做法比不答更糟[^\n]*)/.exec(doc)![1]!;
      for (const other of ALL.filter(s => s !== skill))
        expect(block, `${skill} 没有提到 ${other}，客户一问就答不上来`).toContain(other);
    }
  });

  it('建站只归 deploy：content 不再教怎么建站', () => {
    const content = read('puffergo-wordpress-content');
    // 允许「站没建好 → 去 deploy」这种路由句，但不允许再出现自己拼整站的步骤
    expect(content).not.toMatch(/build fast[\s\S]{0,80}你自己建/);
    expect(content).toContain('puffergo-wordpress-deploy');
  });
});
