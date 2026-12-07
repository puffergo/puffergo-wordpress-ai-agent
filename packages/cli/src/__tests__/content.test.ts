import { describe, expect, it } from 'vitest';
import { describeFields, validateConfig, validateStatic } from '../lib/contentCmd';

const hero = {
  configTemplate: '<section></section>',
  configSchema: {
    heading: { type: 'text', label: 'Heading' },
    subheading: { type: 'text', label: 'Subheading' },
    assurance: {
      type: 'array',
      label: 'Assurance items',
      itemSchema: { title: { type: 'text', label: 'Title', required: true } },
    },
  },
};

describe('content validate', () => {
  it('accepts a filled config block', () => {
    expect(validateConfig({ heading: 'A', subheading: 'B', assurance: [{ title: 'C' }] }, hero)).toEqual([]);
  });

  it('reports a wrong type', () => {
    const problems = validateConfig({ heading: 'A', assurance: 'nope' }, hero);
    expect(problems.join(' ')).toContain('应该是数组');
  });

  it('reports a missing required field of an array item', () => {
    const problems = validateConfig({ heading: 'A', assurance: [{ note: 'x' }] }, hero);
    expect(problems.join(' ')).toContain('缺 Title');
  });

  it('refuses a static-only component in a json block', () => {
    const problems = validateConfig({}, { configTemplate: '' });
    expect(problems.join(' ')).toContain('静态组件');
  });

  it('checks a static block has exactly one section and no script', () => {
    expect(validateStatic('<section><h1>x</h1></section>')).toEqual([]);
    expect(validateStatic('<section></section><section></section>').join(' ')).toContain('只能有一个');
    expect(validateStatic('<section><script>1</script></section>').join(' ')).toContain('<script>');
  });
});

describe('content component：字段清单', () => {
  it('跳过内部状态，标必填，数组只说几项', () => {
    const fields = describeFields(
      {
        activeIndex: { type: 'number', label: 'ActiveIndex', hidden: true },
        heading: { type: 'text', label: 'Heading', required: true },
        align: { type: 'select', label: 'Align', options: [{ value: 'left' }, { value: 'center' }] },
        items: { type: 'array', label: 'Items', itemSchema: { title: { type: 'text' }, note: { type: 'text' } } },
      },
      { heading: 'Send us your drawings', align: 'center', items: [{ title: 'a' }, { title: 'b' }] },
    );
    expect(fields.map(f => f.key)).toEqual(['heading', 'align', 'items']);
    expect(fields[0]).toMatchObject({ required: true, example: 'Send us your drawings' });
    expect(fields[1]!.choice).toEqual(['left', 'center']);
    expect(fields[2]!.example).toBe('[2 项]');
    expect(fields[2]!.itemFields).toEqual(['title', 'note']);
  });

  it('长示例截断，免得一份字段清单比正文还长', () => {
    const long = 'x'.repeat(200);
    const [field] = describeFields({ heading: { type: 'text' } }, { heading: long });
    expect(field!.example!.length).toBeLessThanOrEqual(91);
    expect(field!.example!.endsWith('…')).toBe(true);
  });
});
