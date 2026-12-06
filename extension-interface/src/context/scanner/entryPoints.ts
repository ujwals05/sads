import * as path from 'node:path';

import { isSensitiveDirectoryName, isSensitiveFileName } from './sensitiveFiles';
import type { EntryPoint, EntryPointSource } from './types';

const posix = path.posix;

/** Reads a small JSON/JSONC file from the project; null if missing, oversized or invalid. */
export type JsonReader = (relativePath: string) => Promise<unknown>;

const MAX_MANIFESTS = 25;
const MAX_EXPORT_TARGETS = 50;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const BUILD_OUTPUT_DIRS = ['dist', 'build', 'out', 'lib', 'esm', 'cjs'];
const RUN_SCRIPTS = ['start', 'dev', 'serve', 'main'];

/** Conventional entry files, relative to a package directory. */
const CONVENTIONAL_ENTRIES: readonly string[] = [
  ...['src/index', 'src/main', 'src/server', 'src/app', 'src/extension', 'index', 'main', 'server', 'app'].flatMap(
    (base) => SOURCE_EXTENSIONS.map((ext) => `${base}${ext}`),
  ),
  // Next.js (app and pages routers), with and without src/.
  ...['app/layout', 'app/page', 'pages/_app', 'pages/index', 'src/app/layout', 'src/pages/_app'].flatMap(
    (base) => ['.tsx', '.jsx', '.ts', '.js'].map((ext) => `${base}${ext}`),
  ),
  // Vite and other bundlers use an HTML entry.
  'index.html',
];

/**
 * Remove // and /* *\/ comments and trailing commas from JSONC (tsconfig),
 * leaving string contents untouched.
 */
export function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === '\\') {
        out += text[i + 1] ?? '';
        i++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
      out += '\n';
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
    } else {
      out += char;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Join a declared path onto its package dir; null if it escapes the root or is not a plain path. */
function resolveDeclared(packageDir: string, declared: string): string | null {
  const trimmed = declared.trim();
  if (!trimmed || trimmed.includes('*') || trimmed.includes('\0') || posix.isAbsolute(trimmed) || /^[a-z]+:/i.test(trimmed)) {
    return null;
  }
  const joined = posix.normalize(posix.join(packageDir || '.', trimmed));
  if (joined === '.' || joined.startsWith('../') || joined === '..') {
    return null;
  }
  const result = joined.replace(/\/$/, '');
  // Never surface secret-looking paths, even by name.
  if (result.split('/').some((segment) => isSensitiveFileName(segment) || isSensitiveDirectoryName(segment))) {
    return null;
  }
  return result;
}

function collectExportTargets(value: unknown, into: string[], depth = 0): void {
  if (into.length >= MAX_EXPORT_TARGETS || depth > 8) {
    return;
  }
  if (typeof value === 'string') {
    if (value.startsWith('./')) {
      into.push(value);
    }
  } else if (Array.isArray(value)) {
    value.forEach((item) => collectExportTargets(item, into, depth + 1));
  } else if (isRecord(value)) {
    Object.values(value).forEach((item) => collectExportTargets(item, into, depth + 1));
  }
}

interface SourceMapping {
  outDir: string;
  rootDir: string;
}

/** Guess the source file for a build-output path, using tsconfig outDir/rootDir and common layouts. */
function findSourcePath(
  entry: string,
  packageDir: string,
  files: ReadonlySet<string>,
  mappings: readonly SourceMapping[],
): string | null {
  if (/\.(tsx?|mts|cts)$/.test(entry) && !entry.endsWith('.d.ts') && files.has(entry)) {
    return null; // Already source.
  }
  const withinPackage = packageDir ? entry.slice(packageDir.length + 1) : entry;
  const stem = withinPackage.replace(/(\.d)?\.(c|m)?[jt]sx?$/, '');

  const candidates: string[] = [];
  for (const { outDir, rootDir } of mappings) {
    if (stem === outDir || stem.startsWith(`${outDir}/`)) {
      candidates.push(posix.join(rootDir, stem.slice(outDir.length + 1)));
    }
  }
  for (const dir of BUILD_OUTPUT_DIRS) {
    if (stem.startsWith(`${dir}/`)) {
      const rest = stem.slice(dir.length + 1);
      candidates.push(posix.join('src', rest), rest);
    }
  }
  candidates.push(stem);

  for (const candidate of candidates) {
    for (const ext of SOURCE_EXTENSIONS) {
      const full = posix.join(packageDir, `${candidate}${ext}`);
      if (full !== entry && files.has(full)) {
        return full;
      }
    }
  }
  return null;
}

function sourceMappingFromTsconfig(tsconfig: unknown): SourceMapping | null {
  if (!isRecord(tsconfig) || !isRecord(tsconfig.compilerOptions)) {
    return null;
  }
  const { outDir, rootDir } = tsconfig.compilerOptions;
  if (typeof outDir !== 'string') {
    return null;
  }
  const out = posix.normalize(outDir).replace(/^\.\//, '').replace(/\/$/, '');
  const root = typeof rootDir === 'string' ? posix.normalize(rootDir).replace(/^\.\//, '').replace(/\/$/, '') : 'src';
  if (out.startsWith('..') || root.startsWith('..')) {
    return null;
  }
  return { outDir: out, rootDir: root === '.' ? '' : root };
}

/** Extract file-looking tokens from a script command, e.g. "node dist/server.js" -> dist/server.js. */
function scriptFileTokens(command: string): string[] {
  return command
    .split(/[\s;&|()'"=]+/)
    .filter((token) => /^[\w@./-]+\.(c|m)?[jt]sx?$/.test(token));
}

export interface EntryPointInput {
  /** All scanned file paths (POSIX, relative to root). */
  files: ReadonlySet<string>;
  readJson: JsonReader;
  isCancelled: () => boolean;
}

/**
 * Detect Node.js/TypeScript entry points. Only package.json and tsconfig.json
 * files already found by the scan are read; script commands are inspected
 * for file paths but never stored or executed.
 */
export async function detectEntryPoints(input: EntryPointInput): Promise<EntryPoint[]> {
  const { files } = input;
  const results: EntryPoint[] = [];
  const seen = new Set<string>();

  const manifests = [...files]
    .filter((file) => posix.basename(file) === 'package.json')
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .slice(0, MAX_MANIFESTS);

  const packageDirs = manifests.map((file) => posix.dirname(file)).map((dir) => (dir === '.' ? '' : dir));
  if (!packageDirs.includes('')) {
    packageDirs.unshift('');
  }

  const add = (
    packageDir: string,
    declared: string,
    source: EntryPointSource,
    declaredIn: string,
    mappings: readonly SourceMapping[],
    confidence: EntryPoint['confidence'] = 'declared',
  ) => {
    const resolved = resolveDeclared(packageDir, declared);
    if (!resolved) {
      return;
    }
    const key = `${resolved}\u0000${source}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    results.push({
      path: resolved,
      source,
      declaredIn,
      exists: files.has(resolved),
      sourcePath: findSourcePath(resolved, packageDir, files, mappings),
      confidence,
    });
  };

  for (const packageDir of packageDirs) {
    if (input.isCancelled()) {
      return results;
    }
    const manifestPath = posix.join(packageDir, 'package.json');
    const tsconfigPath = posix.join(packageDir, 'tsconfig.json');

    const tsconfig = files.has(tsconfigPath) ? await input.readJson(tsconfigPath) : null;
    const mapping = sourceMappingFromTsconfig(tsconfig);
    const mappings = mapping ? [mapping] : [];

    const pkg = files.has(manifestPath) ? await input.readJson(manifestPath) : null;
    if (isRecord(pkg)) {
      for (const field of ['main', 'module', 'types', 'typings'] as const) {
        const value = pkg[field];
        if (typeof value === 'string') {
          const source: EntryPointSource =
            field === 'typings' ? 'package.json#types' : (`package.json#${field}` as EntryPointSource);
          add(packageDir, value, source, manifestPath, mappings);
        }
      }

      if (typeof pkg.bin === 'string') {
        add(packageDir, pkg.bin, 'package.json#bin', manifestPath, mappings);
      } else if (isRecord(pkg.bin)) {
        for (const value of Object.values(pkg.bin)) {
          if (typeof value === 'string') {
            add(packageDir, value, 'package.json#bin', manifestPath, mappings);
          }
        }
      }

      const exportTargets: string[] = [];
      collectExportTargets(pkg.exports, exportTargets);
      for (const target of exportTargets) {
        add(packageDir, target, 'package.json#exports', manifestPath, mappings);
      }

      if (isRecord(pkg.scripts)) {
        for (const name of RUN_SCRIPTS) {
          const command = pkg.scripts[name];
          if (typeof command !== 'string') {
            continue;
          }
          for (const token of scriptFileTokens(command)) {
            const resolved = resolveDeclared(packageDir, token);
            // Only keep paths that point at a scanned file or a build output
            // with a matching source, so arbitrary tokens are not reported.
            if (resolved && (files.has(resolved) || findSourcePath(resolved, packageDir, files, mappings))) {
              add(packageDir, token, 'package.json#scripts', manifestPath, mappings);
            }
          }
        }
      }
    }

    if (isRecord(tsconfig) && Array.isArray(tsconfig.files)) {
      for (const file of tsconfig.files.slice(0, 20)) {
        if (typeof file === 'string') {
          add(packageDir, file, 'tsconfig.json#files', tsconfigPath, mappings);
        }
      }
    }

    // Conventions only when nothing was declared for this package.
    const declaredHere = results.some((entry) => entry.declaredIn === manifestPath || entry.declaredIn === tsconfigPath);
    if (!declaredHere) {
      for (const conventional of CONVENTIONAL_ENTRIES) {
        const full = posix.join(packageDir, conventional);
        if (files.has(full)) {
          add(packageDir, conventional, 'convention', '', mappings, 'inferred');
        }
      }
    }
  }

  return results;
}
