/** Workspace glob handling for npm/yarn "workspaces" and pnpm-workspace.yaml. */

function globToRegex(pattern: string): RegExp | null {
  const cleaned = pattern.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.startsWith('!') || cleaned.startsWith('/') || cleaned.includes('..')) {
    return null;
  }
  let source = '';
  for (let i = 0; i < cleaned.length; i++) {
    const char = cleaned[i];
    if (char === '*' && cleaned[i + 1] === '*') {
      source += '.*';
      i++;
    } else if (char === '*') {
      source += '[^/]+';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

/** Whether `relativePath` (relative to the workspace root) matches any workspace pattern. */
export function matchesWorkspace(patterns: readonly string[], relativePath: string): boolean {
  const excluded = patterns
    .filter((p) => p.trim().startsWith('!'))
    .map((p) => globToRegex(p.trim().slice(1)))
    .some((regex) => regex?.test(relativePath));
  if (excluded) {
    return false;
  }
  return patterns.some((pattern) => globToRegex(pattern)?.test(relativePath) ?? false);
}

/** Extract the `packages:` list from pnpm-workspace.yaml. */
export function parsePnpmWorkspace(text: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      const item = /^\s+-\s+['"]?([^'"#]+?)['"]?\s*(#.*)?$/.exec(line);
      if (item) {
        patterns.push(item[1]);
      } else if (/^\S/.test(line)) {
        inPackages = false;
      }
    }
  }
  return patterns.slice(0, 100);
}

/** Path of `child` relative to `parent` ("" if equal), or null if not inside. */
export function relativeTo(parent: string, child: string): string | null {
  if (parent === child) {
    return '';
  }
  if (parent === '') {
    return child;
  }
  return child.startsWith(`${parent}/`) ? child.slice(parent.length + 1) : null;
}
