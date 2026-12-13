import { z } from 'zod';

import {
  CONTRACT_VERSION,
  Count,
  ExcerptId,
  IsoDateTime,
  LineNumber,
  ModuleId,
  RelativePath,
  Sha256,
  StageId,
  line,
  unique,
} from './primitives';

/**
 * The context pack: deterministic input for Project Understanding, prepared
 * locally (Phase 5.3) from the scanner, technology and architecture reports
 * plus bounded, redacted excerpts. Every path in it comes from SADS's own
 * scan, never from a model. The absolute project root is never part of it.
 */

export const ExcerptKind = z.enum(['source', 'documentation', 'schema', 'manifest', 'config']);
export type ExcerptKind = z.infer<typeof ExcerptKind>;

/** Stages that receive excerpts (validation re-uses excerpts cited by earlier stages). */
export const ExcerptStage = StageId.exclude(['validation']);
export type ExcerptStage = z.infer<typeof ExcerptStage>;

const SourceExcerptShape = z.strictObject({
  id: ExcerptId,
  path: RelativePath,
  /** Architecture module the file belongs to (null for project-level files). */
  moduleId: ModuleId.nullable(),
  kind: ExcerptKind,
  language: line(40).nullable(),
  startLine: LineNumber,
  endLine: LineNumber,
  totalLines: LineNumber,
  wholeFile: z.boolean(),
  /** Why the file was selected, e.g. "entry-point", "layer:route", "imported-by:12". */
  reasons: z.array(line(80)).min(1).max(12),
  /** Redacted text exactly as it would be sent. */
  content: z.string().max(40_000),
  redactions: Count,
  /** Lines shortened because they were extremely long. */
  truncatedLines: Count,
  /** SHA-256 of `content`. */
  contentSha256: Sha256,
  /** SHA-256 of the whole file as read (for later evidence checks). */
  fileSha256: Sha256,
  stages: z.array(ExcerptStage).min(1).max(5).refine(unique, { message: 'stages must not repeat' }),
});

function lineRangeChecks<T extends z.ZodType<{ startLine: number; endLine: number; totalLines: number; wholeFile: boolean }>>(schema: T) {
  return schema
    .refine((e) => e.startLine <= e.endLine && e.endLine <= e.totalLines, { message: 'line range must lie within the file', path: ['endLine'] })
    .refine((e) => !e.wholeFile || (e.startLine === 1 && e.endLine === e.totalLines), { message: 'a whole-file excerpt must cover every line', path: ['wholeFile'] });
}

export const SourceExcerpt = lineRangeChecks(SourceExcerptShape);
export type SourceExcerpt = z.infer<typeof SourceExcerpt>;

/** Excerpt metadata without the source text (what results store). */
export const SourceExcerptMetadata = lineRangeChecks(SourceExcerptShape.omit({ content: true }));
export type SourceExcerptMetadata = z.infer<typeof SourceExcerptMetadata>;

export const ModuleFacts = z.strictObject({
  id: ModuleId,
  name: line(120),
  path: z.union([RelativePath, z.literal('')]),
  subproject: z.string().max(512),
  fileCount: Count,
  layers: z.array(z.strictObject({ layer: line(40), files: Count })).max(20),
  responsibilities: z.array(line(120)).max(20),
  dependsOn: z.array(ModuleId).max(200),
  usedBy: z.array(ModuleId).max(200),
  entryPoints: z.array(RelativePath).max(50),
  generated: z.boolean(),
});
export type ModuleFacts = z.infer<typeof ModuleFacts>;

export const CandidateRole = z.enum([
  'readme',
  'documentation',
  'entry-point',
  'bootstrap',
  'route',
  'controller',
  'service',
  'repository',
  'database',
  'schema',
  'model',
  'middleware',
  'validation',
  'page',
  'component',
  'hook',
  'api-client',
  'manifest',
  'framework-config',
  'build-config',
  'container',
  'ci',
  'source',
]);
export type CandidateRole = z.infer<typeof CandidateRole>;

export const ExclusionReason = z.enum([
  // SADS's own output.
  'sads-output',
  // Never excerpted.
  'lockfile',
  'declaration-file',
  'minified',
  'generated',
  'compiled-duplicate',
  'environment-file',
  'sensitive',
  'test',
  'oversized',
  'unsupported-type',
  'low-value',
  // Found while reading.
  'binary',
  'unreadable',
  'changed-since-scan',
  'outside-project',
  'private-key',
  'extensive-secrets',
  // Budget and coverage.
  'per-module-limit',
  'stage-budget',
  'total-budget',
  'file-read-limit',
]);
export type ExclusionReason = z.infer<typeof ExclusionReason>;

export const SelectionReason = z.strictObject({
  /** Short code, e.g. "entry-point", "layer:route", "imported-by". */
  code: line(60),
  /** Human-readable detail, content-free. */
  detail: line(200),
  /** Evidence file and line from the deterministic analysis, if any. */
  evidence: z.strictObject({ file: RelativePath, line: LineNumber.nullable() }).nullable(),
});
export type SelectionReason = z.infer<typeof SelectionReason>;

export const ContextCandidate = z.strictObject({
  path: RelativePath,
  moduleId: ModuleId.nullable(),
  role: CandidateRole,
  score: z.number().min(-1000).max(1000),
  selected: z.boolean(),
  /** Null when selected. */
  excludedReason: ExclusionReason.nullable(),
  reasons: z.array(SelectionReason).max(12),
  excerptIds: z.array(ExcerptId).max(12),
});
export type ContextCandidate = z.infer<typeof ContextCandidate>;

export const ContextLimits = z.strictObject({
  maxCharactersPerStage: z.number().int().min(1_000).max(2_000_000),
  maxTotalCharacters: z.number().int().min(1_000).max(4_000_000),
  maxCharactersPerFile: z.number().int().min(500).max(40_000),
  includeTests: z.boolean(),
  /** Reserved for later orchestration (not enforced in Phase 5.3). */
  maxAiRequests: z.number().int().min(1).max(100),
});
export type ContextLimits = z.infer<typeof ContextLimits>;

/** Documented approximation: about 4 characters per token for English text and code. */
export const CHARACTERS_PER_TOKEN = 4;
export function estimateTokens(characters: number): number {
  return Math.ceil(characters / CHARACTERS_PER_TOKEN);
}

const StageBudget = z.strictObject({ stage: ExcerptStage, characters: Count, estimatedTokens: Count, excerpts: Count });

export const ContextPack = z
  .strictObject({
    schemaVersion: z.literal(CONTRACT_VERSION),
    packId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
    createdAt: IsoDateTime,
    project: z.strictObject({
      projectId: line(128),
      projectName: line(255),
      /** Folder name only; never the absolute path. */
      rootName: line(255),
      primaryLanguage: line(40).nullable(),
      subprojects: z
        .array(z.strictObject({ path: z.union([RelativePath, z.literal('')]), name: line(214), role: line(40), technologies: z.array(line(80)).max(100) }))
        .max(50),
    }),
    scan: z.strictObject({
      scannedAt: IsoDateTime,
      /** The deterministic analysis came from the in-memory cache. */
      reusedAnalysis: z.boolean(),
      filesListed: Count,
      directoriesVisited: Count,
      totalSizeBytes: Count,
      /** Paths the scanner skipped (counts only; sensitive names are never reported). */
      skipped: z.array(z.strictObject({ reason: line(40), count: Count })).max(20),
      truncated: z.boolean(),
    }),
    technologies: z
      .array(z.strictObject({ id: line(80), name: line(120), category: line(40), confidence: z.enum(['confirmed', 'likely', 'possible']), subprojects: z.array(z.string().max(512)).max(50) }))
      .max(300),
    architecture: z.strictObject({
      modules: z.array(ModuleFacts).max(200),
      entryPoints: z.array(z.strictObject({ file: RelativePath, kinds: z.array(line(40)).max(10), directModules: z.array(ModuleId).max(50) })).max(100),
      moduleEdges: z.array(z.strictObject({ from: ModuleId, to: ModuleId, weight: Count })).max(2000),
      filesAnalyzed: Count,
      truncated: z.boolean(),
    }),
    selectedModules: z.array(z.strictObject({ moduleId: ModuleId, priority: z.number().min(-1000).max(10_000), excerptIds: z.array(ExcerptId).max(100) })).max(200),
    candidates: z.array(ContextCandidate).max(3000),
    excerpts: z.array(SourceExcerpt).max(600),
    audit: z.strictObject({
      filesConsidered: Count,
      filesEligible: Count,
      filesSelected: Count,
      filesExcluded: Count,
      exclusionCounts: z.array(z.strictObject({ reason: ExclusionReason, count: Count })).max(30),
      /** A bounded sample of excluded paths per reason (never names the scanner treated as sensitive). */
      exclusionExamples: z.array(z.strictObject({ path: RelativePath, reason: ExclusionReason })).max(400),
      filesRead: z.array(z.strictObject({ path: RelativePath, bytesRead: Count, sha256: Sha256 })).max(1000),
      redactions: z.strictObject({ total: Count, files: Count, byKind: z.array(z.strictObject({ kind: line(40), count: Count })).max(30) }),
      truncatedFiles: Count,
    }),
    budget: z.strictObject({
      limits: ContextLimits,
      usedCharacters: Count,
      estimatedTokens: Count,
      tokenEstimate: z.literal('ceil(characters / 4)'),
      perStage: z.array(StageBudget).length(5),
      /** A limit stopped selection (files were left out). */
      limitReached: z.boolean(),
    }),
    warnings: z.array(line(300)).max(100),
    integrity: z.strictObject({ algorithm: z.literal('sha256'), digest: Sha256 }),
  })
  .superRefine((pack, ctx) => {
    const issue = (message: string, path: PropertyKey[]) => ctx.addIssue({ code: 'custom', message, path });
    const { excerpts, budget, audit } = pack;
    const limits = budget.limits;

    if (!unique(excerpts.map((e) => e.id))) {
      issue('excerpt IDs must be unique', ['excerpts']);
    }
    const read = new Map(audit.filesRead.map((f) => [f.path, f.sha256]));
    const selected = new Set(pack.candidates.filter((c) => c.selected).map((c) => c.path));
    const moduleIds = new Set(pack.architecture.modules.map((m) => m.id));
    const perFile = new Map<string, number>();
    const perStage = new Map<string, { characters: number; excerpts: number }>();
    let total = 0;
    excerpts.forEach((e, i) => {
      if (read.get(e.path) !== e.fileSha256) {
        issue('every excerpt must come from a file recorded as read, with the same hash', ['excerpts', i, 'fileSha256']);
      }
      if (!selected.has(e.path)) {
        issue('every excerpt must belong to a selected candidate', ['excerpts', i, 'path']);
      }
      if (e.moduleId !== null && !moduleIds.has(e.moduleId)) {
        issue('excerpt module must be an architecture module', ['excerpts', i, 'moduleId']);
      }
      total += e.content.length;
      perFile.set(e.path, (perFile.get(e.path) ?? 0) + e.content.length);
      for (const stage of e.stages) {
        const s = perStage.get(stage) ?? { characters: 0, excerpts: 0 };
        s.characters += e.content.length;
        s.excerpts++;
        perStage.set(stage, s);
      }
    });
    for (const [file, characters] of perFile) {
      if (characters > limits.maxCharactersPerFile) {
        issue(`"${file}" exceeds the per-file character limit`, ['excerpts']);
      }
    }
    if (total !== budget.usedCharacters) {
      issue('usedCharacters must equal the excerpt characters', ['budget', 'usedCharacters']);
    }
    if (total > limits.maxTotalCharacters) {
      issue('total character limit exceeded', ['budget', 'usedCharacters']);
    }
    if (budget.estimatedTokens !== estimateTokens(total)) {
      issue('estimatedTokens must follow the documented estimate', ['budget', 'estimatedTokens']);
    }
    if (!unique(budget.perStage.map((s) => s.stage))) {
      issue('each stage appears once', ['budget', 'perStage']);
    }
    budget.perStage.forEach((s, i) => {
      const actual = perStage.get(s.stage) ?? { characters: 0, excerpts: 0 };
      if (s.characters !== actual.characters || s.excerpts !== actual.excerpts || s.estimatedTokens !== estimateTokens(s.characters)) {
        issue('stage budget must match its excerpts', ['budget', 'perStage', i]);
      }
      if (s.characters > limits.maxCharactersPerStage) {
        issue('per-stage character limit exceeded', ['budget', 'perStage', i]);
      }
    });
  });
export type ContextPack = z.infer<typeof ContextPack>;
