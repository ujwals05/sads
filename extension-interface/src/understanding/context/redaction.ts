/**
 * Redaction for source excerpts. Runs locally on text that SADS has already
 * read; it never adds or removes lines, so line numbers stay valid.
 *
 * - Private keys: the whole file is excluded (no partial redaction).
 * - Files where secrets are extensive are excluded as a whole.
 * - Otherwise secret values are replaced by "[REDACTED:<kind>]". Variable
 *   names are kept (they help understanding); values never are.
 *
 * This is pattern based: it catches common credential formats and
 * assignments, not every possible secret. The scanner already never lists
 * .env files, key stores or credential files by name.
 */

export type RedactionKind =
  | 'connection-string'
  | 'url-credentials'
  | 'google-api-key'
  | 'openai-style-key'
  | 'aws-access-key'
  | 'github-token'
  | 'slack-token'
  | 'stripe-key'
  | 'jwt'
  | 'bearer-token'
  | 'secret-assignment';

export interface RedactionResult {
  text: string;
  total: number;
  byKind: Partial<Record<RedactionKind, number>>;
}

export type ContentExclusion = 'private-key' | 'extensive-secrets';

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;
const PUTTY_KEY = /^PuTTY-User-Key-File-\d+:/m;

/** More redactions than this, or redactions covering a large share of the file, exclude it. */
export const MAX_REDACTIONS_PER_FILE = 25;
const MAX_REDACTED_SHARE = 0.2;
/** The share rule applies from this many redactions (a short config file with a few secrets is redacted, not dropped). */
const MIN_REDACTIONS_FOR_SHARE = 5;

const DB_SCHEMES = 'postgres(?:ql)?|mysql|mariadb|mongodb(?:\\+srv)?|redis|rediss|amqps?|mssql|sqlserver|oracle|cockroachdb|couchbase|neo4j(?:\\+s)?|clickhouse';
const SECRET_NAME = '[A-Za-z0-9_.-]*(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?key|credentials?|connection[_-]?string|database[_-]?url|db[_-]?url|dsn)[A-Za-z0-9_]*';

/** Config-style files where unquoted `name: value` / `NAME=value` carries literal values. */
const CONFIG_STYLE = /\.(ya?ml|toml|ini|cfg|conf|properties|env\.[a-z]+|md|mdx|txt|rst)$|(^|\/)(dockerfile|containerfile)(\.[^/]*)?$/i;

interface Rule {
  kind: RedactionKind;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const tag = (kind: RedactionKind) => `[REDACTED:${kind}]`;

const RULES: readonly Rule[] = [
  // Database/broker connection strings: the whole URL (host names can be sensitive too).
  { kind: 'connection-string', pattern: new RegExp(`\\b(?:jdbc:)?(?:${DB_SCHEMES})://[^\\s'"\`<>]+`, 'gi'), replace: () => tag('connection-string') },
  // Any other URL with embedded credentials: drop the user-info.
  {
    kind: 'url-credentials',
    pattern: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/'"`<>@:]+:[^\s/'"`<>@]+@/gi,
    replace: (_m, scheme) => `${scheme}${tag('url-credentials')}@`,
  },
  { kind: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{30,}/g, replace: () => tag('google-api-key') },
  { kind: 'openai-style-key', pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g, replace: () => tag('openai-style-key') },
  { kind: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: () => tag('aws-access-key') },
  { kind: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, replace: () => tag('github-token') },
  { kind: 'slack-token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: () => tag('slack-token') },
  { kind: 'stripe-key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, replace: () => tag('stripe-key') },
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: () => tag('jwt') },
  { kind: 'bearer-token', pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, replace: (_m, scheme) => `${scheme} ${tag('bearer-token')}` },
  // name = "literal" / name: 'literal' in any file (values that are references stay).
  {
    kind: 'secret-assignment',
    pattern: new RegExp(`\\b(${SECRET_NAME})(["']?\\s*[:=]\\s*)(["'\`])([^"'\`\\r\\n]{4,})\\3`, 'gi'),
    replace: (match, name, separator, quote, value) => (isPlaceholder(value) ? match : `${name}${separator}${quote}${tag('secret-assignment')}${quote}`),
  },
];

/** name: value / NAME=value without quotes; only applied to config-style files. */
const UNQUOTED_ASSIGNMENT = new RegExp(`\\b(${SECRET_NAME})(\\s*[:=]\\s*)(?!["'\`])([^\\s#;,]{4,})`, 'gi');

/**
 * Values that are not literal secrets: references, placeholders, prose
 * (secrets do not contain spaces) and version ranges ("^9.0.0").
 */
function isPlaceholder(value: string): boolean {
  const v = value.trim();
  return (
    /\s/.test(v) ||
    /^(password|passwd|secret|token|api[_-]?key|apikey|key|credentials?)$/i.test(v) ||
    /^[\^~<>=]*\d+(\.[\dx*]+)*([-+][\w.]+)?$/i.test(v) ||
    /^(workspace|npm|file|link|git\+?\w*):/i.test(v) ||
    v.startsWith('${') ||
    v.startsWith('$') ||
    v.startsWith('{{') ||
    v.startsWith('<') ||
    /^process\.env\b/.test(v) ||
    /^env\(/i.test(v) ||
    /^\[REDACTED/.test(v) ||
    /^(x{3,}|\*{3,}|\.{3,}|changeme|change-me|your[-_ ].*|example.*|placeholder|todo|null|none|true|false|string|number|undefined)$/i.test(v)
  );
}

/** Content that must exclude the whole file, or null. */
export function contentExclusion(text: string): ContentExclusion | null {
  return PRIVATE_KEY.test(text) || PUTTY_KEY.test(text) ? 'private-key' : null;
}

/**
 * Redact secrets in `text`. Returns null-safe counts; `excluded` is set when
 * the file should be left out entirely.
 */
export function redactSource(text: string, filePath: string): RedactionResult & { excluded: ContentExclusion | null } {
  const contentProblem = contentExclusion(text);
  if (contentProblem) {
    return { text: '', total: 0, byKind: {}, excluded: contentProblem };
  }
  const byKind: Partial<Record<RedactionKind, number>> = {};
  let total = 0;
  let redactedChars = 0;
  let result = text;
  const apply = (kind: RedactionKind, pattern: RegExp, replace: (match: string, ...groups: string[]) => string) => {
    result = result.replace(pattern, (match: string, ...rest: unknown[]) => {
      // rest = capture groups..., offset, whole string (no named groups are used).
      const groups = rest.slice(0, -2).map((g) => (typeof g === 'string' ? g : ''));
      const replacement = replace(match, ...groups);
      if (replacement !== match) {
        byKind[kind] = (byKind[kind] ?? 0) + 1;
        total++;
        redactedChars += match.length;
      }
      return replacement;
    });
  };
  for (const rule of RULES) {
    apply(rule.kind, rule.pattern, rule.replace);
  }
  if (CONFIG_STYLE.test(filePath)) {
    apply('secret-assignment', UNQUOTED_ASSIGNMENT, (match, name, separator, value) =>
      isPlaceholder(value) ? match : `${name}${separator}${tag('secret-assignment')}`,
    );
  }
  const extensive = total > MAX_REDACTIONS_PER_FILE || (total >= MIN_REDACTIONS_FOR_SHARE && text.length > 0 && redactedChars / text.length > MAX_REDACTED_SHARE);
  return { text: result, total, byKind, excluded: extensive ? 'extensive-secrets' : null };
}
