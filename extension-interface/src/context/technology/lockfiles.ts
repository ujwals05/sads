/**
 * Minimal, dependency-free lockfile readers. They only extract exact
 * resolved versions for direct dependencies. A lockfile pins what *would* be
 * installed; it does not prove anything is installed.
 */

export type LockfileManager = 'npm' | 'yarn' | 'pnpm';

export interface LockfileIndex {
  /** Lockfile path relative to the project root. */
  file: string;
  manager: LockfileManager;
  /** Whether the lockfile records the package at `subPath` (relative to the lockfile directory). */
  covers(subPath: string): boolean;
  /** Exact version for a direct dependency of the package at `subPath`, or null. */
  resolve(subPath: string, packageName: string, declaredRange: string): string | null;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;

function exact(value: unknown): string | null {
  return typeof value === 'string' && EXACT_VERSION.test(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** package-lock.json / npm-shrinkwrap.json (lockfileVersion 1, 2 and 3). */
export function parseNpmLockfile(file: string, text: string): LockfileIndex | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const packages = isRecord(parsed.packages) ? parsed.packages : null;
  const legacy = isRecord(parsed.dependencies) ? parsed.dependencies : null;
  if (!packages && !legacy) {
    return null;
  }

  const entryVersion = (key: string): string | null => {
    const entry = packages?.[key];
    return isRecord(entry) && entry.link !== true ? exact(entry.version) : null;
  };

  return {
    file,
    manager: 'npm',
    covers: (subPath) => subPath === '' || (packages !== null && isRecord(packages[subPath])),
    resolve(subPath, name) {
      if (packages) {
        if (subPath) {
          if (!isRecord(packages[subPath])) {
            return null;
          }
          const nested = entryVersion(`${subPath}/node_modules/${name}`);
          if (nested) {
            return nested;
          }
        }
        return entryVersion(`node_modules/${name}`);
      }
      // lockfileVersion 1 only describes the root package.
      const entry = subPath === '' ? legacy?.[name] : undefined;
      return isRecord(entry) ? exact(entry.version) : null;
    },
  };
}

/** yarn.lock, classic (v1) and Berry formats. Keys are "name@range". */
export function parseYarnLockfile(file: string, text: string): LockfileIndex | null {
  const versions = new Map<string, string>();
  let currentKeys: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (!/^\s/.test(line)) {
      currentKeys = line.endsWith(':')
        ? line
            .slice(0, -1)
            .split(/,\s*/)
            .map((key) => key.trim().replace(/^"|"$/g, ''))
        : [];
      continue;
    }
    const match = /^\s+version:?\s+"?([^"\s]+)"?\s*$/.exec(line);
    if (match && currentKeys.length > 0) {
      const version = exact(match[1]);
      if (version) {
        for (const key of currentKeys) {
          versions.set(key, version);
        }
      }
      currentKeys = [];
    }
  }

  if (versions.size === 0) {
    return null;
  }
  return {
    file,
    manager: 'yarn',
    // Workspace membership is checked by the caller.
    covers: () => true,
    resolve: (_subPath, name, range) =>
      versions.get(`${name}@${range}`) ?? versions.get(`${name}@npm:${range}`) ?? null,
  };
}

type YamlMap = { [key: string]: string | YamlMap };

/**
 * Parse the block-mapping subset of YAML used by pnpm-lock.yaml, keeping
 * only the given top-level sections. Sequences and flow collections are
 * ignored (flow values are kept as plain strings).
 */
export function parseYamlSections(text: string, sections: ReadonlySet<string>): YamlMap {
  const root: YamlMap = {};
  const stack: Array<{ indent: number; map: YamlMap }> = [{ indent: -1, map: root }];
  let active = false;
  const linePattern = /^(\s*)(?:'([^']*)'|"([^"]*)"|([^\s'"#-][^:]*?|-[^\s:][^:]*?)):(?:\s+(.*?))?\s*$/;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#') || line.trim().startsWith('- ')) {
      continue;
    }
    const match = linePattern.exec(line);
    if (!match) {
      continue;
    }
    const indent = match[1].length;
    const key = match[2] ?? match[3] ?? match[4];
    const rawValue = match[5];

    if (indent === 0) {
      active = sections.has(key);
      stack.length = 1;
    }
    if (!active) {
      continue;
    }
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].map;
    if (rawValue === undefined || rawValue === '') {
      const child: YamlMap = {};
      parent[key] = child;
      stack.push({ indent, map: child });
    } else {
      parent[key] = rawValue.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
    }
  }
  return root;
}

/** pnpm-lock.yaml v5.x, v6.x and v9.x (importers or single-project layout). */
export function parsePnpmLockfile(file: string, text: string): LockfileIndex | null {
  const sections = new Set(['importers', 'dependencies', 'devDependencies', 'optionalDependencies']);
  const doc = parseYamlSections(text, sections);
  const importers = typeof doc.importers === 'object' ? doc.importers : null;

  const importerFor = (subPath: string): YamlMap | null => {
    if (importers) {
      const entry = importers[subPath || '.'];
      return typeof entry === 'object' ? entry : null;
    }
    return subPath === '' ? doc : null;
  };

  if (!importers && !['dependencies', 'devDependencies', 'optionalDependencies'].some((s) => s in doc)) {
    return null;
  }

  const clean = (value: string): string | null => {
    if (/^(link|file|workspace|portal):/.test(value)) {
      return null;
    }
    // v6+: "18.2.0(react@18.2.0)"; v5: "18.2.0_react@18.2.0".
    return exact(value.replace(/\(.*$/, '').replace(/_.*$/, ''));
  };

  return {
    file,
    manager: 'pnpm',
    covers: (subPath) => importerFor(subPath) !== null,
    resolve(subPath, name) {
      const importer = importerFor(subPath);
      if (!importer) {
        return null;
      }
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        const deps = importer[section];
        if (typeof deps !== 'object') {
          continue;
        }
        const entry = deps[name];
        if (typeof entry === 'string') {
          return clean(entry);
        }
        if (entry && typeof entry === 'object' && typeof entry.version === 'string') {
          return clean(entry.version);
        }
      }
      return null;
    },
  };
}

export const LOCKFILE_PARSERS: Readonly<Record<string, { manager: LockfileManager; parse: (file: string, text: string) => LockfileIndex | null }>> = {
  'package-lock.json': { manager: 'npm', parse: parseNpmLockfile },
  'npm-shrinkwrap.json': { manager: 'npm', parse: parseNpmLockfile },
  'yarn.lock': { manager: 'yarn', parse: parseYarnLockfile },
  'pnpm-lock.yaml': { manager: 'pnpm', parse: parsePnpmLockfile },
};
