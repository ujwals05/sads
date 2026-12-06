/**
 * Exclusion rules: built-in generated/vendor directories plus a small,
 * dependency-free .gitignore matcher covering the common syntax
 * (comments, negation, dir-only "/", anchoring, *, **, ?, [...]).
 */

/** Directories that are generated, vendored or VCS metadata. Matched by name at any depth. */
export const DEFAULT_EXCLUDED_DIRECTORIES: readonly string[] = [
  'node_modules',
  'bower_components',
  'jspm_packages',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'coverage',
  '.nyc_output',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.output',
  '.vercel',
  '.netlify',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  '.angular',
  '.expo',
  '.docusaurus',
  'storybook-static',
  '.yarn',
  '.pnpm-store',
  '.vscode-test',
  '.serverless',
  '.webpack',
  '.terraform',
  '.gradle',
  '.idea',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
];

/** Generated or OS files that carry no project structure information. */
const GENERATED_FILE_PATTERNS: readonly RegExp[] = [
  /^\.ds_store$/i,
  /^thumbs\.db$/i,
  /^desktop\.ini$/i,
  /\.tsbuildinfo$/i,
  /^\.eslintcache$/i,
  /\.log$/i,
];

export function isGeneratedFileName(name: string): boolean {
  return GENERATED_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

interface GitignoreRule {
  regex: RegExp;
  negated: boolean;
  directoryOnly: boolean;
}

/** Rules from one .gitignore file; `baseDir` is its directory relative to the root ("" = root). */
export interface GitignoreRuleSet {
  baseDir: string;
  rules: GitignoreRule[];
}

function escapeRegex(char: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(char) ? `\\${char}` : char;
}

/** Translate a gitignore glob body into a regex source (no anchors). */
function globToRegexSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*') {
      if (glob[i + 1] === '*') {
        const atSegmentStart = i === 0 || glob[i - 1] === '/';
        if (atSegmentStart && glob[i + 2] === '/') {
          out += '(?:.*/)?'; // "**/" — zero or more directories
          i += 2;
          continue;
        }
        if (atSegmentStart && i + 2 === glob.length) {
          out += '.*'; // trailing "/**" — everything inside
          i += 1;
          continue;
        }
        out += '[^/]*'; // "**" elsewhere behaves like "*"
        i += 1;
        continue;
      }
      out += '[^/]*';
    } else if (char === '?') {
      out += '[^/]';
    } else if (char === '[') {
      const close = glob.indexOf(']', i + 2);
      if (close === -1) {
        out += '\\[';
        continue;
      }
      let body = glob.slice(i + 1, close);
      let negate = false;
      if (body.startsWith('!') || body.startsWith('^')) {
        negate = true;
        body = body.slice(1);
      }
      body = body.replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
      out += `[${negate ? '^' : ''}${body}]`;
      i = close;
    } else if (char === '\\' && i + 1 < glob.length) {
      out += escapeRegex(glob[i + 1]);
      i += 1;
    } else {
      out += escapeRegex(char);
    }
  }
  return out;
}

/** Parse one line; null for blanks, comments and unsupported patterns. */
export function parseGitignoreLine(line: string): GitignoreRule | null {
  let pattern = line.replace(/\r$/, '');
  // Trailing spaces are ignored unless escaped.
  pattern = pattern.replace(/(?<!\\)\s+$/, '');
  if (!pattern || pattern.startsWith('#')) {
    return null;
  }

  let negated = false;
  if (pattern.startsWith('!')) {
    negated = true;
    pattern = pattern.slice(1);
  } else if (pattern.startsWith('\\!') || pattern.startsWith('\\#')) {
    pattern = pattern.slice(1);
  }

  let directoryOnly = false;
  if (pattern.endsWith('/')) {
    directoryOnly = true;
    pattern = pattern.replace(/\/+$/, '');
  }
  if (!pattern) {
    return null;
  }

  // A slash at the start or in the middle anchors the pattern to the
  // .gitignore's directory; otherwise it matches a name at any depth.
  const anchored = pattern.includes('/');
  pattern = pattern.replace(/^\/+/, '');
  if (!pattern) {
    return null;
  }

  const body = globToRegexSource(pattern);
  const source = anchored ? `^${body}$` : `^(?:.*/)?${body}$`;
  try {
    return { regex: new RegExp(source), negated, directoryOnly };
  } catch {
    return null;
  }
}

export function parseGitignore(content: string, baseDir: string): GitignoreRuleSet {
  const rules: GitignoreRule[] = [];
  for (const line of content.split('\n')) {
    const rule = parseGitignoreLine(line);
    if (rule) {
      rules.push(rule);
    }
  }
  return { baseDir, rules };
}

/**
 * Whether `relativePath` (POSIX, relative to the project root) is ignored by
 * the given rule sets, ordered from the root outward. The last matching
 * rule wins, as in git. Children of ignored directories are never visited,
 * so git's "cannot re-include inside an excluded directory" holds naturally.
 */
export function isGitignored(
  ruleSets: readonly GitignoreRuleSet[],
  relativePath: string,
  isDirectory: boolean,
): boolean {
  let ignored = false;
  for (const set of ruleSets) {
    let local: string;
    if (set.baseDir === '') {
      local = relativePath;
    } else if (relativePath.startsWith(`${set.baseDir}/`)) {
      local = relativePath.slice(set.baseDir.length + 1);
    } else {
      continue;
    }
    for (const rule of set.rules) {
      if (rule.directoryOnly && !isDirectory) {
        continue;
      }
      if (rule.regex.test(local)) {
        ignored = !rule.negated;
      }
    }
  }
  return ignored;
}
