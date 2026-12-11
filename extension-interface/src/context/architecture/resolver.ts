import { builtinModules } from 'node:module';
import * as path from 'node:path';

import { DEFAULT_EXCLUDED_DIRECTORIES } from '../scanner/ignoreRules';
import type { ResolutionVia, UnresolvedReason } from './types';

const posix = path.posix;

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
/** TypeScript ESM sources are imported with their emitted extension ("./x.js" -> x.ts). */
const EMITTED_TO_SOURCE: Readonly<Record<string, string[]>> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};
const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));
const EXCLUDED = new Set(DEFAULT_EXCLUDED_DIRECTORIES);

export interface PathAlias {
  pattern: string;
  /** Target patterns, relative to the project root. */
  targets: string[];
}

/** Aliases declared by one tsconfig/jsconfig (after following "extends"). */
export interface AliasConfig {
  /** Config file path (relative to root). */
  config: string;
  /** Directory whose files the config applies to. */
  scopeDir: string;
  baseUrl: string | null;
  aliases: PathAlias[];
}

export interface PackageImports {
  /** Directory of the package.json declaring "imports". */
  dir: string;
  manifest: string;
  entries: Array<{ pattern: string; target: string }>;
}

export interface WorkspacePackage {
  name: string;
  dir: string;
  /** Candidate entry files (source preferred), relative to the root. */
  entries: string[];
}

export type Resolution =
  | { kind: 'file'; path: string; via: ResolutionVia }
  | { kind: 'existing-non-source'; path: string }
  | { kind: 'external'; packageName: string; builtin: boolean }
  | { kind: 'unresolved'; reason: UnresolvedReason; detail: string };

export interface ResolverContext {
  /** Every file the scanner listed. */
  scannedFiles: ReadonlySet<string>;
  /** Files whose contents were analysed (graph nodes). */
  analyzedFiles: ReadonlySet<string>;
  aliasConfigs: readonly AliasConfig[];
  packageImports: readonly PackageImports[];
  workspacePackages: readonly WorkspacePackage[];
  /** Subproject directory owning a file. */
  subprojectOf: (file: string) => string;
}

export function packageRootName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0];
}

function dirOf(file: string): string {
  const dir = posix.dirname(file);
  return dir === '.' ? '' : dir;
}

function isInside(dir: string, file: string): boolean {
  return dir === '' || file === dir || file.startsWith(`${dir}/`);
}

/** Normalise a project-relative path; null if it escapes the root. */
function normalize(p: string): string | null {
  const normalized = posix.normalize(p === '' ? '.' : p);
  if (normalized === '..' || normalized.startsWith('../') || posix.isAbsolute(normalized)) {
    return null;
  }
  return normalized === '.' ? '' : normalized.replace(/\/$/, '');
}

export class ImportResolver {
  /** Alias configs sorted deepest scope first, for nearest-config lookup. */
  private readonly configs: AliasConfig[];

  constructor(private readonly ctx: ResolverContext) {
    this.configs = [...ctx.aliasConfigs].sort((a, b) => b.scopeDir.length - a.scopeDir.length);
  }

  /** Try a base path with TS/JS resolution rules against the scanned file set. */
  private tryCandidates(base: string): string | null {
    const files = this.ctx.scannedFiles;
    const candidates: string[] = [];
    const ext = posix.extname(base);
    // Prefer the TypeScript source over an emitted file with the same stem.
    for (const replacement of EMITTED_TO_SOURCE[ext] ?? []) {
      candidates.push(base.slice(0, -ext.length) + replacement);
    }
    candidates.push(base);
    for (const extension of RESOLVE_EXTENSIONS) {
      candidates.push(`${base}${extension}`);
    }
    for (const extension of RESOLVE_EXTENSIONS) {
      candidates.push(base ? `${base}/index${extension}` : `index${extension}`);
    }
    // Analysed sources win over other existing files.
    return candidates.find((c) => this.ctx.analyzedFiles.has(c)) ?? candidates.find((c) => files.has(c)) ?? null;
  }

  private found(target: string, via: ResolutionVia): Resolution {
    return this.ctx.analyzedFiles.has(target)
      ? { kind: 'file', path: target, via }
      : { kind: 'existing-non-source', path: target };
  }

  private missing(base: string, reason: UnresolvedReason = 'not-in-scan'): Resolution {
    const excluded = base.split('/').some((segment) => EXCLUDED.has(segment));
    return excluded
      ? { kind: 'unresolved', reason: 'excluded-directory', detail: `target "${base}" is in an excluded directory` }
      : {
          kind: 'unresolved',
          reason,
          detail: `no scanned file matches "${base}" (missing, ignored, generated, or beyond scan limits)`,
        };
  }

  private matchPattern(pattern: string, specifier: string): string | null {
    const star = pattern.indexOf('*');
    if (star === -1) {
      return pattern === specifier ? '' : null;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length) {
      return specifier.slice(prefix.length, specifier.length - suffix.length);
    }
    return null;
  }

  private resolveAlias(fromFile: string, specifier: string): Resolution | null {
    const config = this.configs.find((c) => isInside(c.scopeDir, fromFile));
    if (!config) {
      return null;
    }
    // TypeScript picks the pattern with the longest prefix before "*".
    const matches = config.aliases
      .map((alias) => ({ alias, captured: this.matchPattern(alias.pattern, specifier) }))
      .filter((m): m is { alias: PathAlias; captured: string } => m.captured !== null)
      .sort((a, b) => b.alias.pattern.indexOf('*') - a.alias.pattern.indexOf('*'));
    if (matches.length > 0) {
      const { alias, captured } = matches[0];
      for (const target of alias.targets) {
        const base = normalize(target.replace('*', captured));
        const hit = base !== null ? this.tryCandidates(base) : null;
        if (hit) {
          return this.found(hit, 'alias');
        }
      }
      const first = normalize(alias.targets[0]?.replace('*', captured) ?? '');
      return {
        kind: 'unresolved',
        reason: 'alias-target-not-in-scan',
        detail: `alias "${alias.pattern}" (${config.config}) maps to "${first ?? alias.targets[0]}", which was not found in the scan`,
      };
    }
    if (config.baseUrl !== null) {
      const base = normalize(posix.join(config.baseUrl, specifier));
      const hit = base !== null ? this.tryCandidates(base) : null;
      if (hit) {
        return this.found(hit, 'base-url');
      }
    }
    return null;
  }

  private resolvePackageImports(fromFile: string, specifier: string): Resolution {
    const owner = [...this.ctx.packageImports]
      .sort((a, b) => b.dir.length - a.dir.length)
      .find((p) => isInside(p.dir, fromFile));
    if (owner) {
      for (const entry of owner.entries) {
        const captured = this.matchPattern(entry.pattern, specifier);
        if (captured === null) {
          continue;
        }
        const base = normalize(posix.join(owner.dir, entry.target.replace('*', captured)));
        const hit = base !== null ? this.tryCandidates(base) : null;
        return hit ? this.found(hit, 'package-imports') : this.missing(base ?? specifier, 'alias-target-not-in-scan');
      }
    }
    return {
      kind: 'unresolved',
      reason: 'alias-target-not-in-scan',
      detail: `no package.json "imports" entry matches "${specifier}"`,
    };
  }

  resolve(fromFile: string, specifier: string): Resolution {
    // Relative imports
    if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
      const base = normalize(posix.join(dirOf(fromFile), specifier));
      if (base === null) {
        return { kind: 'unresolved', reason: 'outside-project', detail: `"${specifier}" points outside the project root` };
      }
      const hit = this.tryCandidates(base);
      return hit ? this.found(hit, 'relative') : this.missing(base);
    }

    // Root-relative imports (Vite and similar resolve these from the package root)
    if (specifier.startsWith('/')) {
      const base = normalize(posix.join(this.ctx.subprojectOf(fromFile), specifier.slice(1)));
      const hit = base !== null ? this.tryCandidates(base) : null;
      return hit ? this.found(hit, 'relative') : this.missing(base ?? specifier);
    }

    if (specifier.startsWith('#')) {
      return this.resolvePackageImports(fromFile, specifier);
    }

    const alias = this.resolveAlias(fromFile, specifier);
    if (alias) {
      return alias;
    }

    const bare = specifier.replace(/^node:/, '');
    const root = packageRootName(bare);
    if (specifier.startsWith('node:') || BUILTINS.has(root)) {
      return { kind: 'external', packageName: specifier.startsWith('node:') ? specifier : root, builtin: true };
    }

    const workspace = this.ctx.workspacePackages.find((p) => p.name === root);
    if (workspace) {
      const subpath = bare.slice(root.length).replace(/^\//, '');
      const candidates = subpath
        ? [posix.join(workspace.dir, subpath), posix.join(workspace.dir, 'src', subpath)]
        : workspace.entries;
      for (const candidate of candidates) {
        const hit = this.tryCandidates(candidate);
        if (hit) {
          return this.found(hit, 'workspace-package');
        }
      }
      return {
        kind: 'unresolved',
        reason: 'not-in-scan',
        detail: `workspace package "${root}" (${workspace.dir || '.'}) has no resolvable ${subpath ? `"${subpath}"` : 'entry'} in the scan`,
      };
    }

    return { kind: 'external', packageName: root, builtin: false };
  }
}

/** Strip a leading "./" and normalise a config-relative path to a root-relative one. */
export function joinConfigPath(configDir: string, value: string): string | null {
  return normalize(posix.join(configDir, value));
}
