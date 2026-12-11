import * as path from 'node:path';

import type { EntryPoint as ScannerEntryPoint } from '../scanner/types';
import type { ArchitectureEntryPoint, EntryPointKind, Evidence, LayerFinding } from './types';

const posix = path.posix;

export interface EntryCandidateInput {
  scannerEntryPoints: readonly ScannerEntryPoint[];
  analyzedFiles: ReadonlySet<string>;
  layers: ReadonlyMap<string, LayerFinding[]>;
  /** Package scripts per subproject directory. */
  scripts: ReadonlyMap<string, Record<string, string>>;
  /** `<script type="module" src>` targets from index.html per subproject. */
  htmlEntries: ReadonlyArray<{ subproject: string; html: string; src: string; line: number }>;
  /** Subprojects where Next.js was detected. */
  nextjsSubprojects: ReadonlySet<string>;
  subprojectOf: (file: string) => string;
}

type Candidate = Pick<ArchitectureEntryPoint, 'file' | 'subproject' | 'kinds' | 'evidence'> & { declared: boolean };

function normalize(p: string): string | null {
  const n = posix.normalize(p);
  return n === '..' || n.startsWith('../') || posix.isAbsolute(n) ? null : n.replace(/^\.\//, '');
}

/** Resolve a path to an analysed source, preferring TS sources for emitted .js names. */
function toSource(candidate: string, analyzed: ReadonlySet<string>): string | null {
  if (analyzed.has(candidate)) {
    return candidate;
  }
  const stem = candidate.replace(/\.(c|m)?jsx?$/, '');
  for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
    if (analyzed.has(stem + ext)) {
      return stem + ext;
    }
  }
  return null;
}

/** Extract `<script type="module" src="...">` targets from an HTML page (no content kept). */
export function htmlModuleScripts(html: string): Array<{ src: string; line: number }> {
  const results: Array<{ src: string; line: number }> = [];
  const tag = /<script\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(html)) !== null && results.length < 10) {
    const attrs = match[1];
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (src && /\btype\s*=\s*["']module["']/i.test(attrs) && !/^[a-z]+:\/\//i.test(src)) {
      results.push({ src, line: html.slice(0, match.index).split('\n').length });
    }
  }
  return results;
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e)\//;

const SCANNER_KIND: Readonly<Record<string, EntryPointKind>> = {
  'package.json#scripts': 'script',
  convention: 'framework-convention',
};

export function collectEntryPoints(input: EntryCandidateInput): Candidate[] {
  const candidates = new Map<string, Candidate>();
  const add = (file: string, kind: EntryPointKind, evidence: Evidence, declared: boolean) => {
    const existing = candidates.get(file);
    if (existing) {
      if (!existing.kinds.includes(kind)) {
        existing.kinds.push(kind);
      }
      existing.evidence.push(evidence);
      existing.declared ||= declared;
      return;
    }
    candidates.set(file, { file, subproject: input.subprojectOf(file), kinds: [kind], evidence: [evidence], declared });
  };

  // 1. Scanner results (package.json main/bin/exports/scripts, tsconfig files, conventions).
  for (const entry of input.scannerEntryPoints) {
    if (entry.source === 'package.json#types') {
      continue;
    }
    const file = toSource(entry.sourcePath ?? entry.path, input.analyzedFiles);
    if (!file) {
      continue;
    }
    const kind = SCANNER_KIND[entry.source] ?? 'declared';
    add(
      file,
      kind,
      {
        kind: entry.confidence === 'declared' ? 'manifest' : 'scanner',
        file: entry.declaredIn || file,
        detail: `${entry.source}${entry.sourcePath && entry.sourcePath !== entry.path ? ` (${entry.path} -> source)` : ''}`,
      },
      entry.confidence === 'declared',
    );
  }

  // 2. Every package script that runs a project source file (script text is not stored).
  for (const [subproject, scripts] of input.scripts) {
    for (const [name, command] of Object.entries(scripts)) {
      for (const token of command.split(/[\s;&|()'"=]+/)) {
        if (!/^[\w@./-]+\.(c|m)?[jt]sx?$/.test(token)) {
          continue;
        }
        const resolved = normalize(posix.join(subproject || '.', token));
        const file = resolved ? toSource(resolved, input.analyzedFiles) : null;
        if (file) {
          add(file, 'script', { kind: 'manifest', file: posix.join(subproject, 'package.json'), detail: `script "${name}" runs ${token}` }, true);
        }
      }
    }
  }

  // 3. index.html module scripts (Vite and similar).
  for (const entry of input.htmlEntries) {
    const base = entry.src.startsWith('/') ? posix.join(entry.subproject || '.', entry.src.slice(1)) : posix.join(posix.dirname(entry.html), entry.src);
    const resolved = normalize(base);
    const file = resolved ? toSource(resolved, input.analyzedFiles) : null;
    if (file) {
      add(file, 'html-entry', { kind: 'content', file: entry.html, line: entry.line, detail: `<script type="module"> loads ${entry.src}` }, true);
    }
  }

  // 4. Files whose content bootstraps an application (test harnesses excluded).
  for (const [file, findings] of input.layers) {
    if (TEST_PATH.test(file) || findings.some((f) => f.layer === 'test')) {
      continue;
    }
    const bootstrap = findings.find((f) => f.layer === 'bootstrap' && f.confidence === 'confirmed');
    if (bootstrap) {
      add(file, 'bootstrap', bootstrap.evidence[0], true);
    }
  }

  // 5. Next.js routing conventions (only where Next.js was detected).
  for (const file of input.analyzedFiles) {
    const subproject = input.subprojectOf(file);
    if (!input.nextjsSubprojects.has(subproject)) {
      continue;
    }
    const rel = subproject ? file.slice(subproject.length + 1) : file;
    if (/^(src\/)?(app\/(.+\/)?(page|layout|route)|pages\/(?!_document)[^.]+)\.[jt]sx?$/.test(rel)) {
      add(file, 'framework-convention', { kind: 'convention', file, detail: 'Next.js routing file (framework detected)' }, true);
    }
  }

  return [...candidates.values()].sort((a, b) => a.file.localeCompare(b.file));
}
