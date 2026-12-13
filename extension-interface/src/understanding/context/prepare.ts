import { randomUUID } from 'node:crypto';

import type { CancellationSignal } from '../../context/scanner';
import {
  CONTRACT_VERSION,
  ContextPack,
  ExcerptStage,
  MAX_EXCERPTS_PER_REQUEST,
  estimateTokens,
  type ContextCandidate,
  type ContextLimits,
  type ExclusionReason,
  type ModuleFacts,
  type SourceExcerpt,
} from '../contracts';
import type { ProjectAnalysis } from './analysisService';
import { classifyCandidates, planSelection, type Candidate, type Exclusion } from './candidates';
import { extractWindows, readScannedFile, sha256, type ReadOutcome } from './excerpts';
import { redactSource, type RedactionKind } from './redaction';
import type { FileEntry } from '../../context/scanner';

/**
 * Builds the frozen context pack. Local only: it reads files the scanner
 * listed (through the safe reader), redacts them and records what was
 * selected and why. Nothing here sends anything anywhere.
 */

export class ContextCancelledError extends Error {
  constructor() {
    super('Context preparation was cancelled.');
    this.name = 'ContextCancelledError';
  }
}

export class ContextPreparationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextPreparationError';
  }
}

export interface PrepareContextInput {
  project: { projectId: string; projectName: string };
  analysis: ProjectAnalysis;
  limits: ContextLimits;
  /** Settings warnings to carry into the pack. */
  warnings?: readonly string[];
  cancellation?: CancellationSignal;
  now?: () => number;
  newPackId?: () => string;
  /** Test seam; default reads through the safe reader. */
  readFile?: (rootPath: string, file: FileEntry, maxBytes: number) => Promise<ReadOutcome>;
}

export const STAGES = ExcerptStage.options;
/** Upper bound on files opened per run, independent of the character budget. */
export const MAX_FILES_READ = 400;
/** Below this many characters of room, a file is not started. */
export const MIN_EXCERPT_CHARS = 400;
const MAX_EXCERPTS = 600;
const MAX_CANDIDATES = 3000;
const MAX_EXAMPLES_PER_REASON = 15;
/** Reasons whose paths are never listed (the scanner reports these as counts only). */
const UNLISTED_REASONS: ReadonlySet<ExclusionReason> = new Set(['sensitive']);

function clip(text: string, max: number): string {
  const single = text.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single || '-';
}

/** JSON with sorted keys, so the integrity digest does not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function packDigest(pack: Omit<ContextPack, 'integrity'> | ContextPack): string {
  const { integrity: _ignored, ...rest } = pack as ContextPack;
  return sha256(canonicalJson(rest));
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

interface PendingExcerpt extends Omit<SourceExcerpt, 'id'> {
  candidate: Candidate;
}

export async function prepareContextPack(input: PrepareContextInput): Promise<ContextPack> {
  const { analysis, limits } = input;
  const { scan, technologies, architecture } = analysis;
  const now = input.now ?? Date.now;
  const readFile = input.readFile ?? readScannedFile;
  const throwIfCancelled = () => {
    if (input.cancellation?.isCancellationRequested) {
      throw new ContextCancelledError();
    }
  };
  throwIfCancelled();

  const warnings: string[] = [...(input.warnings ?? [])];
  const { candidates, exclusions } = classifyCandidates(scan, architecture, limits);
  const plan = planSelection(candidates, architecture);

  const stageUse = new Map<ExcerptStage, { characters: number; excerpts: number }>(STAGES.map((s) => [s, { characters: 0, excerpts: 0 }]));
  const pending: PendingExcerpt[] = [];
  const filesRead: Array<{ path: string; bytesRead: number; sha256: string }> = [];
  const selected = new Set<string>();
  const redactionsByKind: Partial<Record<RedactionKind, number>> = {};
  let redactionTotal = 0;
  let redactedFiles = 0;
  let truncatedFiles = 0;
  let used = 0;
  let limitReached = false;
  let filesOpened = 0;

  const exclude = (candidate: Candidate, reason: ExclusionReason) => exclusions.push({ path: candidate.path, moduleId: candidate.moduleId, reason, candidate });

  for (const candidate of plan.ordered) {
    throwIfCancelled();
    if (filesOpened >= MAX_FILES_READ) {
      limitReached = true;
      exclude(candidate, 'file-read-limit');
      continue;
    }
    const totalRemaining = limits.maxTotalCharacters - used;
    if (totalRemaining < MIN_EXCERPT_CHARS || pending.length >= MAX_EXCERPTS) {
      limitReached = true;
      exclude(candidate, 'total-budget');
      continue;
    }
    const roomFor = (stage: ExcerptStage) => {
      const use = stageUse.get(stage)!;
      return use.excerpts >= MAX_EXCERPTS_PER_REQUEST ? 0 : limits.maxCharactersPerStage - use.characters;
    };
    const openStages = candidate.stages.filter((s) => roomFor(s) >= MIN_EXCERPT_CHARS);
    if (openStages.length === 0) {
      limitReached = true;
      exclude(candidate, 'stage-budget');
      continue;
    }

    filesOpened++;
    const outcome = await readFile(scan.rootPath, candidate.file, scan.limits.maxFileSizeBytes);
    throwIfCancelled();
    if (!outcome.ok) {
      exclude(candidate, outcome.reason);
      continue;
    }
    const redacted = redactSource(outcome.text, candidate.path);
    if (redacted.excluded) {
      exclude(candidate, redacted.excluded);
      continue;
    }

    const allowed = Math.min(limits.maxCharactersPerFile, totalRemaining, Math.max(...openStages.map(roomFor)));
    const { windows, totalLines, wholeFile } = extractWindows(redacted.text, candidate.kind, candidate.anchorLines, allowed);
    const characters = windows.reduce((sum, w) => sum + w.content.length, 0);
    if (characters === 0 || windows.every((w) => w.content.trim() === '')) {
      exclude(candidate, 'low-value');
      continue;
    }
    const stages = openStages.filter((s) => roomFor(s) >= characters && stageUse.get(s)!.excerpts + windows.length <= MAX_EXCERPTS_PER_REQUEST);
    if (stages.length === 0 || pending.length + windows.length > MAX_EXCERPTS) {
      limitReached = true;
      exclude(candidate, 'stage-budget');
      continue;
    }
    if (stages.length < candidate.stages.length) {
      limitReached = true;
    }

    selected.add(candidate.path);
    filesRead.push({ path: candidate.path, bytesRead: outcome.bytes, sha256: outcome.sha256 });
    used += characters;
    for (const stage of stages) {
      const use = stageUse.get(stage)!;
      use.characters += characters;
      use.excerpts += windows.length;
    }
    if (!wholeFile) {
      truncatedFiles++;
    }
    if (redacted.total > 0) {
      redactedFiles++;
      redactionTotal += redacted.total;
      for (const [kind, count] of Object.entries(redacted.byKind)) {
        redactionsByKind[kind as RedactionKind] = (redactionsByKind[kind as RedactionKind] ?? 0) + (count ?? 0);
      }
    }
    const reasons = candidate.reasons.map((r) => clip(r.code, 80)).slice(0, 12);
    for (const window of windows) {
      pending.push({
        candidate,
        path: candidate.path,
        moduleId: candidate.moduleId,
        kind: candidate.kind,
        language: languageOf(candidate.path),
        startLine: window.startLine,
        endLine: window.endLine,
        totalLines,
        wholeFile,
        reasons: reasons.length > 0 ? reasons : [candidate.role],
        content: window.content,
        redactions: (window.content.match(/\[REDACTED:/g) ?? []).length,
        truncatedLines: window.truncatedLines,
        contentSha256: sha256(window.content),
        fileSha256: outcome.sha256,
        stages: STAGES.filter((s) => stages.includes(s)),
      });
    }
  }
  for (const candidate of plan.overModuleLimit) {
    exclude(candidate, 'per-module-limit');
  }
  throwIfCancelled();

  // Stable IDs: by path, then line.
  pending.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.startLine - b.startLine));
  const excerpts: SourceExcerpt[] = pending.map(({ candidate: _c, ...rest }, i) => ({ id: `E${i + 1}`, ...rest }));
  const excerptIdsByPath = new Map<string, string[]>();
  for (const e of excerpts) {
    excerptIdsByPath.set(e.path, [...(excerptIdsByPath.get(e.path) ?? []), e.id]);
  }

  // Modules: every module with excerpts, then the rest by priority (contract cap 200).
  const priority = new Map(plan.modules.map((m) => [m.moduleId, m.priority]));
  const validModule = (id: string) => id.length >= 4 && id.length <= 200 && id.includes('::');
  const withExcerpts = new Set(excerpts.map((e) => e.moduleId).filter((m): m is string => m !== null));
  const orderedModules = architecture.modules
    .filter((m) => validModule(m.id))
    .sort((a, b) => Number(withExcerpts.has(b.id)) - Number(withExcerpts.has(a.id)) || (priority.get(b.id) ?? -1) - (priority.get(a.id) ?? -1) || (a.id < b.id ? -1 : 1));
  if (orderedModules.length > 200) {
    warnings.push(`The architecture has ${orderedModules.length} modules; the pack describes the 200 most relevant.`);
  }
  const keptModules = orderedModules.slice(0, 200);
  const keptIds = new Set(keptModules.map((m) => m.id));
  for (const e of excerpts) {
    if (e.moduleId !== null && !keptIds.has(e.moduleId)) {
      e.moduleId = null;
    }
  }
  const moduleFacts: ModuleFacts[] = keptModules.map((m) => ({
    id: m.id,
    name: clip(m.name, 120),
    path: m.path,
    subproject: m.subproject,
    fileCount: m.files.length,
    layers: Object.entries(m.layers)
      .slice(0, 20)
      .map(([layer, files]) => ({ layer, files: files ?? 0 })),
    responsibilities: m.responsibilities.slice(0, 20).map((r) => clip(r.label, 120)),
    dependsOn: m.dependsOn.filter(validModule).slice(0, 200),
    usedBy: m.usedBy.filter(validModule).slice(0, 200),
    entryPoints: m.entryPoints.slice(0, 50),
    generated: m.generated,
  }));

  // Candidates: selected first, then excluded scored files by score.
  const exclusionByPath = new Map<string, Exclusion>();
  for (const x of exclusions) {
    exclusionByPath.set(x.path, x);
  }
  const scored = [...candidates, ...exclusions.filter((x) => x.candidate && !candidates.includes(x.candidate)).map((x) => x.candidate!)];
  const toCandidate = (c: Candidate): ContextCandidate => {
    const isSelected = selected.has(c.path);
    return {
      path: c.path,
      moduleId: c.moduleId !== null && keptIds.has(c.moduleId) ? c.moduleId : null,
      role: c.role,
      score: c.score,
      selected: isSelected,
      excludedReason: isSelected ? null : (exclusionByPath.get(c.path)?.reason ?? 'total-budget'),
      reasons: c.reasons.map((r) => ({ code: clip(r.code, 60), detail: clip(r.detail, 200), evidence: r.evidence })).slice(0, 12),
      excerptIds: (excerptIdsByPath.get(c.path) ?? []).slice(0, 12),
    };
  };
  const candidateList = scored
    .map(toCandidate)
    .sort((a, b) => Number(b.selected) - Number(a.selected) || b.score - a.score || (a.path < b.path ? -1 : 1));
  if (candidateList.length > MAX_CANDIDATES) {
    warnings.push(`${candidateList.length - MAX_CANDIDATES} low-scoring candidates are not listed in the pack.`);
  }

  // Exclusion audit.
  const exclusionCounts = new Map<ExclusionReason, number>();
  const examples: Array<{ path: string; reason: ExclusionReason }> = [];
  const perReason = new Map<ExclusionReason, number>();
  for (const x of exclusions) {
    exclusionCounts.set(x.reason, (exclusionCounts.get(x.reason) ?? 0) + 1);
    const n = perReason.get(x.reason) ?? 0;
    if (!UNLISTED_REASONS.has(x.reason) && n < MAX_EXAMPLES_PER_REASON) {
      examples.push({ path: x.path, reason: x.reason });
      perReason.set(x.reason, n + 1);
    }
  }

  // Warnings.
  const scanTruncated = Object.values(scan.truncated).some(Boolean);
  if (scanTruncated) {
    warnings.push('The project scan reached a limit; context covers only the scanned part of the project.');
  }
  if (architecture.stats.truncated) {
    warnings.push('The architecture analysis reached a limit; some files have no layer or module information.');
  }
  if (architecture.modules.length === 0) {
    warnings.push('The architecture analysis found no modules; selection relied on scanner information only.');
  }
  if (!scan.importantFiles.some((f) => f.kind === 'readme')) {
    warnings.push('No README was found; the overview will rely on manifests and source files.');
  }
  if (limitReached) {
    warnings.push('A context limit was reached; some relevant files were left out (see exclusions).');
  }
  if (scan.warnings.length > 0) {
    warnings.push(`The scanner reported ${scan.warnings.length} warning(s); see "SADS: Scan Project Structure" for details.`);
  }
  if (architecture.warnings.length > 0) {
    warnings.push(`The architecture analysis reported ${architecture.warnings.length} warning(s).`);
  }

  const createdAt = new Date(now()).toISOString();
  const draft: Omit<ContextPack, 'integrity'> = {
    schemaVersion: CONTRACT_VERSION,
    packId: (input.newPackId ?? randomUUID)(),
    createdAt,
    project: {
      projectId: clip(input.project.projectId, 128),
      projectName: clip(input.project.projectName, 255),
      rootName: clip(scan.rootName, 255),
      primaryLanguage: technologies.summary.primaryLanguage ? clip(technologies.summary.primaryLanguage, 40) : null,
      subprojects: technologies.subprojects.slice(0, 50).map((s) => ({
        path: s.path,
        name: clip(s.name, 214),
        role: s.role,
        technologies: s.technologies.slice(0, 100).map((t) => clip(t.id, 80)),
      })),
    },
    scan: {
      scannedAt: scan.scannedAt,
      reusedAnalysis: analysis.reused,
      filesListed: scan.stats.filesListed,
      directoriesVisited: scan.stats.directoriesVisited,
      totalSizeBytes: scan.stats.totalSizeBytes,
      skipped: Object.entries(scan.stats.skipped)
        .filter(([, count]) => count > 0)
        .map(([reason, count]) => ({ reason, count })),
      truncated: scanTruncated,
    },
    technologies: technologies.summary.technologies.slice(0, 300).map((t) => ({
      id: clip(t.id, 80),
      name: clip(t.name, 120),
      category: t.category,
      confidence: t.confidence,
      subprojects: t.subprojects.slice(0, 50),
    })),
    architecture: {
      modules: moduleFacts,
      entryPoints: architecture.entryPoints.slice(0, 100).map((e) => ({ file: e.file, kinds: e.kinds.slice(0, 10), directModules: e.directModules.filter(validModule).slice(0, 50) })),
      moduleEdges: [...architecture.graph.moduleEdges]
        .filter((e) => validModule(e.from) && validModule(e.to))
        .sort((a, b) => b.weight - a.weight || (a.from + a.to < b.from + b.to ? -1 : 1))
        .slice(0, 2000)
        .map((e) => ({ from: e.from, to: e.to, weight: e.weight })),
      filesAnalyzed: architecture.stats.filesAnalyzed,
      truncated: architecture.stats.truncated,
    },
    selectedModules: plan.modules
      .filter((m) => keptIds.has(m.moduleId) && excerpts.some((e) => e.moduleId === m.moduleId))
      .map((m) => ({ moduleId: m.moduleId, priority: m.priority, excerptIds: excerpts.filter((e) => e.moduleId === m.moduleId).map((e) => e.id).slice(0, 100) })),
    candidates: candidateList.slice(0, MAX_CANDIDATES),
    excerpts,
    audit: {
      filesConsidered: scan.files.length,
      filesEligible: candidates.length,
      filesSelected: selected.size,
      filesExcluded: exclusions.length,
      exclusionCounts: [...exclusionCounts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1)),
      exclusionExamples: examples.slice(0, 400),
      filesRead,
      redactions: {
        total: redactionTotal,
        files: redactedFiles,
        byKind: Object.entries(redactionsByKind).map(([kind, count]) => ({ kind, count: count ?? 0 })),
      },
      truncatedFiles,
    },
    budget: {
      limits: { ...limits },
      usedCharacters: used,
      estimatedTokens: estimateTokens(used),
      tokenEstimate: 'ceil(characters / 4)',
      perStage: STAGES.map((stage) => {
        const use = stageUse.get(stage)!;
        return { stage, characters: use.characters, estimatedTokens: estimateTokens(use.characters), excerpts: use.excerpts };
      }),
      limitReached,
    },
    warnings: warnings.slice(0, 100).map((w) => clip(w, 300)),
  };

  const pack = { ...draft, integrity: { algorithm: 'sha256' as const, digest: packDigest(draft) } };
  const parsed = ContextPack.safeParse(pack);
  if (!parsed.success) {
    const where = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ContextPreparationError(`The prepared context did not pass its own contract (${where}).`);
  }
  return deepFreeze(parsed.data);
}

const LANGUAGES: ReadonlyArray<[RegExp, string]> = [
  [/\.(ts|mts|cts)$/i, 'typescript'],
  [/\.tsx$/i, 'tsx'],
  [/\.(js|mjs|cjs)$/i, 'javascript'],
  [/\.jsx$/i, 'jsx'],
  [/\.vue$/i, 'vue'],
  [/\.svelte$/i, 'svelte'],
  [/\.astro$/i, 'astro'],
  [/\.py$/i, 'python'],
  [/\.go$/i, 'go'],
  [/\.java$/i, 'java'],
  [/\.kt$/i, 'kotlin'],
  [/\.rb$/i, 'ruby'],
  [/\.rs$/i, 'rust'],
  [/\.cs$/i, 'csharp'],
  [/\.php$/i, 'php'],
  [/\.swift$/i, 'swift'],
  [/\.(md|mdx)$/i, 'markdown'],
  [/\.prisma$/i, 'prisma'],
  [/\.sql$/i, 'sql'],
  [/\.(graphql|gql)$/i, 'graphql'],
  [/\.proto$/i, 'protobuf'],
  [/\.json$/i, 'json'],
  [/\.ya?ml$/i, 'yaml'],
  [/\.toml$/i, 'toml'],
  [/(^|\/)(dockerfile|containerfile)(\.[^/]*)?$/i, 'dockerfile'],
];

function languageOf(path: string): string | null {
  return LANGUAGES.find(([pattern]) => pattern.test(path))?.[1] ?? null;
}

export interface PackVerification {
  ok: boolean;
  problems: string[];
}

/**
 * Check that a pack is still exactly what was prepared: contract-valid,
 * unchanged digest and excerpt hashes. Later stages call this before use.
 */
export function verifyContextPack(pack: ContextPack): PackVerification {
  const problems: string[] = [];
  const parsed = ContextPack.safeParse(pack);
  if (!parsed.success) {
    problems.push(...parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  if (packDigest(pack) !== pack.integrity?.digest) {
    problems.push('integrity digest does not match the pack contents');
  }
  for (const e of pack.excerpts ?? []) {
    if (sha256(e.content) !== e.contentSha256) {
      problems.push(`excerpt ${e.id} content does not match its hash`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * The excerpts a stage may use, by ID. Unknown IDs throw: later stages can
 * only use what the pack already contains.
 */
export function excerptsFromPack(pack: ContextPack, ids: readonly string[]): SourceExcerpt[] {
  const byId = new Map(pack.excerpts.map((e) => [e.id, e]));
  return ids.map((id) => {
    const excerpt = byId.get(id);
    if (!excerpt) {
      throw new ContextPreparationError(`Excerpt ${id} is not part of the prepared context.`);
    }
    return excerpt;
  });
}
