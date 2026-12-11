import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, safeHref } from './markdown.ts';
import { highlight } from './highlight.ts';

describe('markdown blocks', () => {
  it('parses headings, paragraphs, lists, quotes, rules and code', () => {
    const blocks = parseMarkdown(
      [
        '# Title',
        'Some **bold** text',
        'next line',
        '',
        '- one',
        '- two',
        '  continued',
        '',
        '3. three',
        '4. four',
        '',
        '> quoted',
        '',
        '---',
        '```ts',
        'const x = 1;',
        '',
        '```',
      ].join('\n'),
    );
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'paragraph', 'list', 'list', 'quote', 'hr', 'code']);
    expect(blocks[0]).toMatchObject({ level: 1 });
    expect(blocks[1]).toEqual({
      type: 'paragraph',
      children: [{ type: 'text', text: 'Some ' }, { type: 'strong', children: [{ type: 'text', text: 'bold' }] }, { type: 'text', text: ' text' }, { type: 'br' }, { type: 'text', text: 'next line' }],
    });
    expect(blocks[2]).toMatchObject({ ordered: false, items: [[{ text: 'one' }], [{ text: 'two' }, { type: 'br' }, { text: 'continued' }]] });
    expect(blocks[3]).toMatchObject({ ordered: true, start: 3 });
    expect(blocks[6]).toEqual({ type: 'code', lang: 'ts', code: 'const x = 1;\n' });
  });

  it('keeps unterminated code blocks and code content verbatim', () => {
    expect(parseMarkdown('```\n**not bold** <b>x</b>')).toEqual([{ type: 'code', lang: '', code: '**not bold** <b>x</b>' }]);
  });

  it('parses tables with alignment', () => {
    const [table] = parseMarkdown('| Name | Size |\n|:---|---:|\n| a | 1 |\n| `b` | 2 |');
    expect(table).toMatchObject({ type: 'table', align: ['left', 'right'] });
    if (table.type !== 'table') throw new Error('expected a table');
    expect(table.rows[1][0]).toEqual([{ type: 'code', text: 'b' }]);
  });
});

describe('markdown inline', () => {
  it('parses code, emphasis, strikethrough and escapes', () => {
    expect(parseInline('`a*b*` *em* _em2_ ~~del~~ \\*lit\\*')).toEqual([
      { type: 'code', text: 'a*b*' },
      { type: 'text', text: ' ' },
      { type: 'em', children: [{ type: 'text', text: 'em' }] },
      { type: 'text', text: ' ' },
      { type: 'em', children: [{ type: 'text', text: 'em2' }] },
      { type: 'text', text: ' ' },
      { type: 'del', children: [{ type: 'text', text: 'del' }] },
      { type: 'text', text: ' *lit*' },
    ]);
    expect(parseInline('snake_case_name')).toEqual([{ type: 'text', text: 'snake_case_name' }]);
  });

  it('only renders http(s) and mailto links', () => {
    expect(parseInline('[docs](https://example.com/a)')).toEqual([
      { type: 'link', href: 'https://example.com/a', children: [{ type: 'text', text: 'docs' }] },
    ]);
    expect(parseInline('[x](javascript:alert(1))').some((n) => n.type === 'link')).toBe(false);
    expect(safeHref('vscode://x')).toBeNull();
    expect(safeHref('mailto:a@b.c')).toBe('mailto:a@b.c');
  });

  it('treats HTML as text (rendered with React text nodes, never as markup)', () => {
    const blocks = parseMarkdown('<img src=x onerror=alert(1)> <script>alert(1)</script>');
    expect(JSON.stringify(blocks)).not.toMatch(/"type":"(html|raw)"/);
    expect(blocks).toEqual([{ type: 'paragraph', children: [{ type: 'text', text: '<img src=x onerror=alert(1)> <script>alert(1)</script>' }] }]);
  });
});

describe('syntax highlighting', () => {
  it('tokenizes keywords, strings, numbers and comments', () => {
    expect(highlight('const a = "x"; // note\nreturn 42', 'ts')).toEqual([
      { kind: 'keyword', text: 'const' },
      { kind: 'plain', text: ' a = ' },
      { kind: 'string', text: '"x"' },
      { kind: 'plain', text: '; ' },
      { kind: 'comment', text: '// note' },
      { kind: 'plain', text: '\n' },
      { kind: 'keyword', text: 'return' },
      { kind: 'plain', text: ' ' },
      { kind: 'number', text: '42' },
    ]);
    expect(highlight('def f(): # hi', 'python').map((t) => t.kind)).toEqual(['keyword', 'plain', 'comment']);
    expect(highlight('SELECT 1', 'sql').map((t) => t.kind)).toEqual(['keyword', 'plain', 'number']);
  });

  it('leaves unknown languages as plain text and never loses characters', () => {
    expect(highlight('anything <here>', 'brainfuck')).toEqual([{ kind: 'plain', text: 'anything <here>' }]);
    const code = 'let s = "unterminated\nx = `multi\nline` /* open';
    expect(highlight(code, 'js').map((t) => t.text).join('')).toBe(code);
  });
});
