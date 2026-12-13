import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { readSmallTextFile, type FileEntry } from '../../context/scanner';
import type { ExcerptKind } from '../contracts';
import { EXCERPT_READABLE } from './candidates';

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export type ReadFailure = 'unreadable' | 'changed-since-scan' | 'outside-project' | 'binary' | 'minified';

export type ReadOutcome = { ok: true; text: string; sha256: string; bytes: number } | { ok: false; reason: ReadFailure };

/** Bundled/minified output: very long lines or a very high average line length. */
export function looksMinified(text: string): boolean {
  let lines = 0;
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) {
      end = text.length;
    }
    if (end - start > 5000) {
      return true;
    }
    lines++;
    start = end + 1;
  }
  return text.length > 20_000 && text.length / Math.max(1, lines) > 250;
}

/**
 * Read one scanned file for excerpting, with the existing safe reader
 * (allow-listed names, sensitive-name check, no symlink at the final
 * component, size cap). Additionally:
 *  - every path component must be a real directory/file inside the root
 *    (a directory swapped for a symlink after the scan is refused);
 *  - the size must still match the scan (otherwise "changed-since-scan");
 *  - binary, non-UTF-8 and minified content is refused.
 */
export async function readScannedFile(rootPath: string, file: FileEntry, maxBytes: number): Promise<ReadOutcome> {
  const absolute = path.join(rootPath, ...file.path.split('/'));
  let real: string;
  try {
    real = await fs.realpath(absolute);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (real !== absolute) {
    return { ok: false, reason: 'outside-project' };
  }
  const text = await readSmallTextFile(absolute, maxBytes, EXCERPT_READABLE);
  if (text === null) {
    try {
      const stat = await fs.lstat(absolute);
      return { ok: false, reason: stat.isFile() && stat.size !== file.sizeBytes ? 'changed-since-scan' : 'unreadable' };
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
  }
  if (text.includes('\u0000') || text.includes('�')) {
    return { ok: false, reason: 'binary' };
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes !== file.sizeBytes) {
    return { ok: false, reason: 'changed-since-scan' };
  }
  if (looksMinified(text)) {
    return { ok: false, reason: 'minified' };
  }
  return { ok: true, text, sha256: sha256(text), bytes };
}

export interface ExcerptWindow {
  startLine: number;
  endLine: number;
  content: string;
  truncatedLines: number;
}

export interface WindowResult {
  windows: ExcerptWindow[];
  totalLines: number;
  wholeFile: boolean;
}

/** Lines longer than this are shortened (with a marker) so one line cannot use the budget. */
export const MAX_LINE_CHARS = 500;
const LINE_MARKER = ' …[line shortened]';
const MAX_WINDOWS = 6;
const WINDOW_LINES = 40;
const WINDOW_CHARS = 1_500;

/** Declarations and registrations worth showing when a file must be cut. */
const DECLARATION =
  /^\s*(export\s|(async\s+)?function[\s*]|class\s|interface\s|type\s+\w+\s*=|(const|let)\s+\w+\s*=\s*(async\s*)?(\(|function)|@(Controller|Get|Post|Put|Patch|Delete|Injectable|Module|Entity|Component)\b|(app|router|server|api|\w+Router|\w+Routes)\.(get|post|put|patch|delete|use|route|all)\s*\(|model\s+\w+\s*\{|enum\s+\w+\s*\{|create\s+table\b|def\s|func\s|(public|private|protected)\s)/i;

export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Choose line windows of `text` within `maxChars`. Small files are kept
 * whole. Documentation and configuration keep their beginning. Code keeps
 * its head (imports, first declarations) plus windows around lines the
 * analysis pointed at, then around other declarations.
 */
export function extractWindows(text: string, kind: ExcerptKind, anchorLines: readonly number[], maxChars: number): WindowResult {
  const raw = splitLines(text);
  let shortened = 0;
  const lines = raw.map((l) => {
    if (l.length <= MAX_LINE_CHARS) {
      return l;
    }
    shortened++;
    return l.slice(0, MAX_LINE_CHARS) + LINE_MARKER;
  });
  const totalLines = lines.length;
  const joined = lines.join('\n');
  if (joined.length <= maxChars) {
    return { windows: [{ startLine: 1, endLine: totalLines, content: joined, truncatedLines: shortened }], totalLines, wholeFile: true };
  }

  const chosen = new Set<number>(); // 0-based line indices
  let used = 0;
  const cost = (i: number) => lines[i].length + 1;
  const addRange = (from: number, maxLines: number, budget: number): boolean => {
    let added = 0;
    let spent = 0;
    for (let i = from; i < totalLines && added < maxLines; i++) {
      if (chosen.has(i)) {
        added++;
        continue;
      }
      const c = cost(i);
      if (used + c > maxChars || spent + c > budget) {
        break;
      }
      chosen.add(i);
      used += c;
      spent += c;
      added++;
    }
    return added > 0;
  };
  const windowCount = () => {
    let count = 0;
    for (const i of chosen) {
      if (!chosen.has(i - 1)) {
        count++;
      }
    }
    return count;
  };

  if (kind === 'documentation' || kind === 'manifest' || kind === 'config') {
    addRange(0, totalLines, maxChars);
  } else {
    addRange(0, totalLines, Math.min(maxChars, Math.max(800, Math.floor(maxChars * 0.3))));
    const declarations: number[] = [];
    for (let i = 0; i < totalLines && declarations.length < 200; i++) {
      if (DECLARATION.test(raw[i])) {
        declarations.push(i + 1);
      }
    }
    const anchors = [...anchorLines.filter((n) => n >= 1 && n <= totalLines), ...declarations];
    for (const anchor of anchors) {
      const index = anchor - 1;
      if (chosen.has(index)) {
        continue;
      }
      const start = Math.max(0, index - 2);
      const opensWindow = !chosen.has(start - 1);
      if (opensWindow && windowCount() >= MAX_WINDOWS) {
        continue;
      }
      if (used + cost(index) > maxChars) {
        break;
      }
      addRange(start, WINDOW_LINES, WINDOW_CHARS);
    }
  }

  const sorted = [...chosen].sort((a, b) => a - b);
  const windows: ExcerptWindow[] = [];
  let groupStart = -1;
  for (let k = 0; k < sorted.length; k++) {
    if (groupStart === -1) {
      groupStart = sorted[k];
    }
    if (k === sorted.length - 1 || sorted[k + 1] !== sorted[k] + 1) {
      const slice = lines.slice(groupStart, sorted[k] + 1);
      windows.push({
        startLine: groupStart + 1,
        endLine: sorted[k] + 1,
        content: slice.join('\n'),
        truncatedLines: raw.slice(groupStart, sorted[k] + 1).filter((l) => l.length > MAX_LINE_CHARS).length,
      });
      groupStart = -1;
    }
  }
  return { windows, totalLines, wholeFile: false };
}
