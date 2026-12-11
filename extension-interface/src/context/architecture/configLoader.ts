import * as path from 'node:path';

import { stripJsonComments } from '../scanner/entryPoints';
import { joinConfigPath, type AliasConfig, type PackageImports } from './resolver';

const posix = path.posix;

export const CONFIG_FILE_PATTERN = /^(ts|js)config(\..+)?\.json$/;
const MAX_EXTENDS_DEPTH = 5;

/** Reads a scanned, allow-listed file; null when missing/oversized/unreadable. */
export type TextReader = (relativePath: string) => Promise<string | null>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dirOf(file: string): string {
  const dir = posix.dirname(file);
  return dir === '.' ? '' : dir;
}

function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(stripJsonComments(text));
  } catch {
    return undefined;
  }
}

interface RawCompilerPaths {
  baseUrl: string | null;
  paths: Array<{ pattern: string; targets: string[] }> | null;
  /** Directory paths are resolved against when there is no baseUrl. */
  pathsBase: string;
}

/**
 * Load `baseUrl` and `paths` from a tsconfig/jsconfig, following relative
 * "extends" (package-based extends such as "@tsconfig/node20" are not
 * resolved: node_modules is never read). Child settings override parents.
 */
async function loadCompilerPaths(
  configPath: string,
  read: TextReader,
  warnings: string[],
  seen: Set<string>,
  depth = 0,
): Promise<RawCompilerPaths> {
  const empty: RawCompilerPaths = { baseUrl: null, paths: null, pathsBase: dirOf(configPath) };
  if (seen.has(configPath) || depth > MAX_EXTENDS_DEPTH) {
    return empty;
  }
  seen.add(configPath);
  const text = await read(configPath);
  if (text === null) {
    return empty;
  }
  const json = parseJsonc(text);
  if (!isRecord(json)) {
    warnings.push(`"${configPath}" is not valid JSON; its path aliases were not applied.`);
    return empty;
  }

  let inherited = empty;
  const extendsList = Array.isArray(json.extends) ? json.extends : json.extends !== undefined ? [json.extends] : [];
  for (const parent of extendsList) {
    if (typeof parent !== 'string' || !parent.startsWith('.')) {
      continue;
    }
    let parentPath = joinConfigPath(dirOf(configPath), parent);
    if (parentPath === null) {
      continue;
    }
    if (!parentPath.endsWith('.json')) {
      parentPath = `${parentPath}.json`;
    }
    const loaded = await loadCompilerPaths(parentPath, read, warnings, seen, depth + 1);
    inherited = {
      baseUrl: loaded.baseUrl ?? inherited.baseUrl,
      paths: loaded.paths ?? inherited.paths,
      pathsBase: loaded.paths ? loaded.pathsBase : inherited.pathsBase,
    };
  }

  const options = isRecord(json.compilerOptions) ? json.compilerOptions : {};
  const dir = dirOf(configPath);
  let baseUrl = inherited.baseUrl;
  if (typeof options.baseUrl === 'string') {
    baseUrl = joinConfigPath(dir, options.baseUrl);
  }
  let paths = inherited.paths;
  let pathsBase = inherited.pathsBase;
  if (isRecord(options.paths)) {
    paths = [];
    for (const [pattern, targets] of Object.entries(options.paths).slice(0, 200)) {
      if (Array.isArray(targets)) {
        paths.push({ pattern, targets: targets.filter((t): t is string => typeof t === 'string').slice(0, 10) });
      }
    }
    pathsBase = dir;
  }
  return { baseUrl, paths, pathsBase };
}

/** Collect alias configs from every tsconfig/jsconfig the scanner listed. */
export async function loadAliasConfigs(
  configFiles: readonly string[],
  read: TextReader,
  warnings: string[],
): Promise<AliasConfig[]> {
  const configs: AliasConfig[] = [];
  for (const configPath of configFiles) {
    const raw = await loadCompilerPaths(configPath, read, warnings, new Set());
    if (!raw.paths && raw.baseUrl === null) {
      continue;
    }
    const base = raw.baseUrl ?? raw.pathsBase;
    const aliases = (raw.paths ?? []).map(({ pattern, targets }) => ({
      pattern,
      targets: targets
        .map((target) => joinConfigPath(base, target))
        .filter((target): target is string => target !== null),
    }));
    configs.push({ config: configPath, scopeDir: dirOf(configPath), baseUrl: raw.baseUrl, aliases });
  }
  // Several configs in one directory (tsconfig.json + tsconfig.app.json): merge them.
  const merged = new Map<string, AliasConfig>();
  for (const config of configs) {
    const existing = merged.get(config.scopeDir);
    if (!existing) {
      merged.set(config.scopeDir, { ...config, aliases: [...config.aliases] });
      continue;
    }
    existing.config = `${existing.config}, ${config.config}`;
    existing.baseUrl ??= config.baseUrl;
    for (const alias of config.aliases) {
      if (!existing.aliases.some((a) => a.pattern === alias.pattern)) {
        existing.aliases.push(alias);
      }
    }
  }
  return [...merged.values()];
}

/** Pick a target string from a package.json "imports" value (string or condition object). */
function importTarget(value: unknown, depth = 0): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (!isRecord(value) || depth > 3) {
    return null;
  }
  for (const condition of ['import', 'node', 'default', 'require', 'types']) {
    const target = importTarget(value[condition], depth + 1);
    if (target) {
      return target;
    }
  }
  return null;
}

/** Parse the "imports" field (subpath imports such as "#db/*") of a package.json. */
export function parsePackageImports(manifest: string, text: string): PackageImports | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(json) || !isRecord(json.imports)) {
    return null;
  }
  const entries: PackageImports['entries'] = [];
  for (const [pattern, value] of Object.entries(json.imports).slice(0, 200)) {
    const target = importTarget(value);
    if (pattern.startsWith('#') && target && target.startsWith('./')) {
      entries.push({ pattern, target });
    }
  }
  return entries.length > 0 ? { dir: dirOf(manifest), manifest, entries } : null;
}
