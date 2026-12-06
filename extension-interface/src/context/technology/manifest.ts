import type { DependencyType } from './types';

/** The parts of package.json the detector uses, validated field by field. */
export interface PackageManifest {
  name: string | null;
  dependencies: Partial<Record<DependencyType, Record<string, string>>>;
  scripts: Record<string, string>;
  engines: Record<string, string>;
  /** Corepack "packageManager" field, e.g. "pnpm@9.1.0". */
  packageManager: string | null;
  /** Workspace glob patterns ("workspaces" array or { packages: [...] }). */
  workspaces: string[];
  hasBin: boolean;
  hasLibraryEntry: boolean;
  /** VS Code extension manifest fields (engines.vscode / contributes). */
  hasVscodeContributes: boolean;
}

export const DEPENDENCY_TYPES: readonly DependencyType[] = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

const MAX_ENTRIES = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(value)) {
    return out;
  }
  for (const [key, entry] of Object.entries(value).slice(0, MAX_ENTRIES)) {
    if (typeof entry === 'string' && key.length <= 214) {
      out[key] = entry.slice(0, 200);
    }
  }
  return out;
}

export type ManifestParseResult =
  | { ok: true; manifest: PackageManifest }
  | { ok: false; error: string };

/** Parse package.json text. Wrong-typed fields are ignored rather than failing. */
export function parsePackageManifest(text: string): ManifestParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'is not valid JSON' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: 'does not contain a JSON object' };
  }

  const dependencies: PackageManifest['dependencies'] = {};
  for (const type of DEPENDENCY_TYPES) {
    const map = stringMap(parsed[type]);
    if (Object.keys(map).length > 0) {
      dependencies[type] = map;
    }
  }

  let workspaces: string[] = [];
  const rawWorkspaces = isRecord(parsed.workspaces) ? parsed.workspaces.packages : parsed.workspaces;
  if (Array.isArray(rawWorkspaces)) {
    workspaces = rawWorkspaces.filter((w): w is string => typeof w === 'string').slice(0, 100);
  }

  const engines = stringMap(parsed.engines);
  return {
    ok: true,
    manifest: {
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 214) : null,
      dependencies,
      scripts: stringMap(parsed.scripts),
      engines,
      packageManager: typeof parsed.packageManager === 'string' ? parsed.packageManager.slice(0, 200) : null,
      workspaces,
      hasBin: typeof parsed.bin === 'string' || isRecord(parsed.bin),
      hasLibraryEntry: ['main', 'module', 'exports'].some((key) => parsed[key] !== undefined),
      hasVscodeContributes: typeof engines.vscode === 'string' || isRecord(parsed.contributes),
    },
  };
}

/** Find a declared package; earlier dependency types take precedence. */
export function findDeclaration(
  manifest: PackageManifest,
  packageName: string,
): { type: DependencyType; range: string } | null {
  for (const type of DEPENDENCY_TYPES) {
    const range = manifest.dependencies[type]?.[packageName];
    if (range !== undefined) {
      return { type, range };
    }
  }
  return null;
}

/** Split Corepack's "pnpm@9.1.0+sha512.abc" into manager and version. */
export function parsePackageManagerField(value: string): { manager: string; version: string | null } | null {
  const match = /^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+[\w.-]*)?/i.exec(value.trim());
  if (!match) {
    return null;
  }
  return { manager: match[1].toLowerCase(), version: match[2] ?? null };
}

/** Accept only plain version strings from .nvmrc/.node-version (no arbitrary content). */
export function parseNodeVersionFile(text: string): string | null {
  const first = text.split(/\r?\n/)[0]?.trim() ?? '';
  return /^(v?\d+(\.\d+){0,2}|lts\/[\w*-]+|node|stable)$/i.test(first) ? first : null;
}
