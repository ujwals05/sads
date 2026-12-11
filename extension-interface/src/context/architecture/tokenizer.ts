/**
 * A small, dependency-free JavaScript/TypeScript tokenizer. It is not a full
 * parser: its job is to skip comments, strings, template literals and regex
 * literals correctly so that import/export statements and a few content
 * patterns can be recognised without regex false positives.
 *
 * Template literal `${...}` expressions are tokenized recursively with the
 * same rules (so regexes, strings and nested templates inside them are
 * handled correctly, and calls inside them are visible).
 *
 * It never throws on malformed input. Unterminated strings stop at the end
 * of the line (this also makes JSX text such as "Don't" harmless);
 * unterminated comments/templates are reported in `problems`.
 */

export type TokenType = 'id' | 'str' | 'tpl' | 'num' | 'regex' | 'punc';

export interface Token {
  type: TokenType;
  /** Identifier name, punctuator, or string/template contents. */
  value: string;
  line: number;
  /** Template literal containing `${...}` (its value is then empty). */
  hasSubstitution?: boolean;
}

export interface TokenizeResult {
  tokens: Token[];
  problems: string[];
}

/** After these keywords a "/" starts a regex rather than a division. */
const EXPRESSION_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await', 'export', 'default', 'extends',
]);

const IDENT_START = /[A-Za-z_$À-￿]/;
const IDENT_PART = /[\w$À-￿]/;
const WHITESPACE = new Set([' ', '\t', '\r', '\f', '\v', ' ', '﻿']);
/** Guards against pathological nesting of templates inside templates. */
const MAX_TEMPLATE_NESTING = 32;

export function tokenize(text: string, maxTokens = 500_000): TokenizeResult {
  const tokens: Token[] = [];
  const problems: string[] = [];
  const n = text.length;
  let line = 1;
  let limitHit = false;

  const push = (type: TokenType, value: string, tokenLine: number) => {
    const token: Token = { type, value, line: tokenLine };
    tokens.push(token);
    return token;
  };

  const regexAllowed = (): boolean => {
    const last = tokens[tokens.length - 1];
    if (!last) {
      return true;
    }
    if (last.type === 'id') {
      return EXPRESSION_KEYWORDS.has(last.value);
    }
    if (last.type === 'punc') {
      return last.value !== ')' && last.value !== ']';
    }
    return false;
  };

  /** Quoted string at `start`; null if unterminated on this line. */
  const scanString = (start: number): { end: number; value: string } | null => {
    const quote = text[start];
    let j = start + 1;
    let value = '';
    let newlines = 0;
    while (j < n) {
      const ch = text[j];
      if (ch === '\\') {
        if (text[j + 1] === '\n') {
          newlines++;
        }
        value += text[j + 1] ?? '';
        j += 2;
        continue;
      }
      if (ch === quote) {
        line += newlines;
        return { end: j + 1, value };
      }
      if (ch === '\n') {
        return null;
      }
      value += ch;
      j++;
    }
    return null;
  };

  /** Template literal at `start` (the backtick); returns the index after it. */
  const scanTemplate = (start: number, nesting: number): number => {
    const token = push('tpl', '', line);
    const startLine = line;
    let j = start + 1;
    let raw = '';
    while (j < n) {
      const ch = text[j];
      if (ch === '\\') {
        if (text[j + 1] === '\n') {
          line++;
        }
        raw += text.slice(j, j + 2);
        j += 2;
        continue;
      }
      if (ch === '`') {
        if (!token.hasSubstitution) {
          token.value = raw;
        }
        return j + 1;
      }
      if (ch === '$' && text[j + 1] === '{') {
        token.hasSubstitution = true;
        if (nesting >= MAX_TEMPLATE_NESTING) {
          problems.push(`template nesting too deep at line ${line}`);
          return n;
        }
        push('punc', '${', line);
        j = lexCode(j + 2, nesting + 1);
        continue;
      }
      if (ch === '\n') {
        line++;
      }
      raw += ch;
      j++;
    }
    problems.push(`unterminated template literal starting at line ${startLine}`);
    return n;
  };

  /**
   * Tokenize code from `start`. In a template expression (nesting > 0) stop
   * after the "}" that closes it and return the index after it.
   */
  function lexCode(start: number, nesting: number): number {
    let i = start;
    let braceDepth = 0;

    while (i < n) {
      if (tokens.length >= maxTokens) {
        if (!limitHit) {
          limitHit = true;
          problems.push(`token limit (${maxTokens}) reached; the rest of the file was not analysed`);
        }
        return n;
      }
      const ch = text[i];

      if (ch === '\n') {
        line++;
        i++;
        continue;
      }
      if (WHITESPACE.has(ch)) {
        i++;
        continue;
      }

      // Comments
      if (ch === '/' && text[i + 1] === '/') {
        while (i < n && text[i] !== '\n') {
          i++;
        }
        continue;
      }
      if (ch === '/' && text[i + 1] === '*') {
        const close = text.indexOf('*/', i + 2);
        const stop = close === -1 ? n : close + 2;
        if (close === -1) {
          problems.push(`unterminated block comment starting at line ${line}`);
        }
        for (let k = i; k < stop; k++) {
          if (text[k] === '\n') {
            line++;
          }
        }
        i = stop;
        continue;
      }

      // Strings
      if (ch === '"' || ch === "'") {
        const tokenLine = line;
        const str = scanString(i);
        if (str) {
          push('str', str.value, tokenLine);
          i = str.end;
        } else {
          // Unterminated on this line (or JSX text such as "Don't"): skip the quote.
          i++;
        }
        continue;
      }

      if (ch === '`') {
        i = scanTemplate(i, nesting);
        continue;
      }

      // Identifiers and keywords (including #private names)
      if (IDENT_START.test(ch) || (ch === '#' && IDENT_START.test(text[i + 1] ?? ''))) {
        let j = i + 1;
        while (j < n && IDENT_PART.test(text[j])) {
          j++;
        }
        push('id', text.slice(i, j), line);
        i = j;
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
        let j = i + 1;
        while (j < n && /[\w.]/.test(text[j])) {
          j++;
        }
        push('num', text.slice(i, j), line);
        i = j;
        continue;
      }

      // Regex literals
      if (ch === '/' && regexAllowed()) {
        let j = i + 1;
        let inClass = false;
        let ok = false;
        while (j < n) {
          const c = text[j];
          if (c === '\\') {
            j += 2;
            continue;
          }
          if (c === '\n') {
            break;
          }
          if (inClass) {
            if (c === ']') {
              inClass = false;
            }
          } else if (c === '[') {
            inClass = true;
          } else if (c === '/') {
            ok = true;
            break;
          }
          j++;
        }
        if (ok) {
          j++;
          while (j < n && /[a-z]/i.test(text[j])) {
            j++;
          }
          push('regex', '', line);
          i = j;
          continue;
        }
        // Not a regex after all (e.g. JSX "</div>"): fall through to punctuation.
      }

      // Braces (template expressions end at their closing brace)
      if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        if (nesting > 0 && braceDepth === 0) {
          return i + 1;
        }
        braceDepth--;
      }

      // Punctuators (only the multi-character ones that matter are combined)
      if (ch === '=' && text[i + 1] === '>') {
        push('punc', '=>', line);
        i += 2;
        continue;
      }
      if (ch === '?' && text[i + 1] === '.' && !/[0-9]/.test(text[i + 2] ?? '')) {
        push('punc', '.', line); // Optional chaining behaves like member access here.
        i += 2;
        continue;
      }
      if (ch === '.' && text[i + 1] === '.' && text[i + 2] === '.') {
        push('punc', '...', line);
        i += 3;
        continue;
      }
      push('punc', ch, line);
      i++;
    }
    return n;
  }

  let begin = 0;
  if (text.startsWith('#!')) {
    while (begin < n && text[begin] !== '\n') {
      begin++;
    }
  }
  lexCode(begin, 0);
  return { tokens, problems };
}
