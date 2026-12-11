/**
 * Small, dependency-free syntax highlighter for code blocks in AI responses.
 * It recognises comments, strings, numbers and keywords for common language
 * families; unknown languages are shown as plain text. Output is a token list
 * rendered as React text nodes (never HTML).
 */

export type TokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword';

export interface Token {
  kind: TokenKind;
  text: string;
}

interface Grammar {
  lineComment?: string[];
  blockComment?: [string, string];
  quotes: string[];
  keywords: ReadonlySet<string>;
}

const words = (list: string) => new Set(list.split(/\s+/).filter(Boolean));

const JS = words(
  'abstract as async await break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of private protected public readonly return set static super switch this throw true try type typeof undefined var void while with yield',
);
const PY = words(
  'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda match case nonlocal not or pass raise return self try while with yield',
);
const SH = words('if then else elif fi for in do done while until case esac function return export local readonly echo exit set unset source cd sudo');
const SQL = words(
  'select from where and or not insert into values update set delete create table drop alter add index primary key foreign references join left right inner outer on group by order having limit offset as distinct null is in like between union all case when then else end',
);
const C = words(
  'auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while class public private protected virtual template typename namespace using new delete this true false nullptr bool package import func go defer chan map range type var fn let mut impl trait pub use mod match loop struct enum self Self crate where async await dyn ref move unsafe val fun object when is override interface extends implements final throws throw try catch finally null boolean byte string',
);

const GRAMMARS: Record<string, Grammar> = {
  js: { lineComment: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'", '`'], keywords: JS },
  py: { lineComment: ['#'], quotes: ['"', "'"], keywords: PY },
  sh: { lineComment: ['#'], quotes: ['"', "'"], keywords: SH },
  sql: { lineComment: ['--'], blockComment: ['/*', '*/'], quotes: ["'", '"'], keywords: SQL },
  c: { lineComment: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'"], keywords: C },
  json: { quotes: ['"'], keywords: words('true false null') },
  yaml: { lineComment: ['#'], quotes: ['"', "'"], keywords: words('true false null yes no on off') },
};

const ALIASES: Record<string, keyof typeof GRAMMARS> = {
  js: 'js', javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', typescript: 'js', tsx: 'js',
  py: 'py', python: 'py',
  sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh',
  sql: 'sql',
  c: 'c', h: 'c', cpp: 'c', 'c++': 'c', cs: 'c', csharp: 'c', java: 'c', go: 'c', golang: 'c', rust: 'c', rs: 'c', kotlin: 'c', kt: 'c', swift: 'c', php: 'c',
  json: 'json', jsonc: 'js',
  yaml: 'yaml', yml: 'yaml', toml: 'yaml',
};

export function grammarFor(lang: string): Grammar | null {
  const key = ALIASES[lang.toLowerCase()];
  return key ? GRAMMARS[key] : null;
}

function push(tokens: Token[], kind: TokenKind, text: string) {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) last.text += text;
  else tokens.push({ kind, text });
}

export function highlight(code: string, lang: string): Token[] {
  const grammar = grammarFor(lang);
  if (!grammar) return code ? [{ kind: 'plain', text: code }] : [];
  const tokens: Token[] = [];
  let i = 0;
  while (i < code.length) {
    const rest = code.slice(i);

    const line = grammar.lineComment?.find((marker) => rest.startsWith(marker));
    if (line) {
      const end = code.indexOf('\n', i);
      const stop = end === -1 ? code.length : end;
      push(tokens, 'comment', code.slice(i, stop));
      i = stop;
      continue;
    }
    if (grammar.blockComment && rest.startsWith(grammar.blockComment[0])) {
      const end = code.indexOf(grammar.blockComment[1], i + grammar.blockComment[0].length);
      const stop = end === -1 ? code.length : end + grammar.blockComment[1].length;
      push(tokens, 'comment', code.slice(i, stop));
      i = stop;
      continue;
    }
    const quote = grammar.quotes.find((q) => rest.startsWith(q));
    if (quote) {
      let j = i + 1;
      while (j < code.length && code[j] !== quote && !(quote !== '`' && code[j] === '\n')) {
        j += code[j] === '\\' ? 2 : 1;
      }
      const stop = Math.min(code.length, j + 1);
      push(tokens, 'string', code.slice(i, stop));
      i = stop;
      continue;
    }
    const number = /^(?:0x[\da-f]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)\b/i.exec(rest);
    if (number && !/[\w$]/.test(code[i - 1] ?? '')) {
      push(tokens, 'number', number[0]);
      i += number[0].length;
      continue;
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (word) {
      const isKeyword = grammar.keywords.has(word[0]) || (grammar === GRAMMARS.sql && grammar.keywords.has(word[0].toLowerCase()));
      push(tokens, isKeyword ? 'keyword' : 'plain', word[0]);
      i += word[0].length;
      continue;
    }
    push(tokens, 'plain', code[i]);
    i += 1;
  }
  return tokens;
}
