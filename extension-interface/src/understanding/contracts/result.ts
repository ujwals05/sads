import { z } from 'zod';

import { ProjectOverview } from './overview';
import { ModuleUnderstanding } from './modules';
import { FeatureUnderstanding } from './features';
import { WorkflowUnderstanding } from './workflows';
import { TechnicalRelationships } from './relationships';
import { ValidationReport } from './validation';
import { SourceExcerptMetadata } from './input';
import { CONTRACT_VERSION, Count, ExcerptId, IsoDateTime, StageId, line, text, type StageId as StageIdType } from './primitives';

export const StageStatus = z.enum(['succeeded', 'degraded', 'failed', 'cancelled', 'skipped', 'not-run']);
export type StageStatus = z.infer<typeof StageStatus>;

/** Safe error summary (normalized AiError fields only). */
export const StageError = z.strictObject({
  code: line(40),
  reason: line(40).nullable(),
  message: text(500),
  diagnostics: line(600),
});

const Usage = z.strictObject({ inputTokens: Count, outputTokens: Count, totalTokens: Count });

/** Safe record of one request attempt (no prompt, response or key content). */
export const StageAttempt = z.strictObject({
  attempt: z.number().int().min(1).max(20),
  /** Schema form sent: full contract or Gemini's compact form (both validated locally with the full Zod schema). */
  schemaForm: z.enum(['standard', 'compact']),
  /** "ok" or the normalized error code. */
  outcome: line(40),
  reason: line(40).nullable(),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  providerStatus: line(48).nullable(),
  /** Sanitized provider error text (secrets redacted, long quoted values elided). */
  providerMessage: text(300).nullable(),
  model: line(128).nullable(),
  finishReason: line(48).nullable(),
  /** Source excerpt characters in this request. */
  excerptCharacters: Count,
  /** Whole request: instructions + message + schema. */
  requestCharacters: Count,
  schemaCharacters: Count,
  estimatedInputTokens: Count,
  durationMs: Count,
});
export type StageAttempt = z.infer<typeof StageAttempt>;

/** Outcome of one stage; data is present exactly when the stage produced output. */
export function stageOutcome<S extends StageIdType, T extends z.ZodType>(stage: S, data: T) {
  return z
    .strictObject({
      stage: z.literal(stage),
      status: StageStatus,
      data: data.nullable(),
      error: StageError.nullable(),
      attempts: z.number().int().min(0).max(20),
      excerptIdsSent: z.array(ExcerptId).max(600),
      usage: Usage.nullable(),
      elapsedMs: Count,
      attemptLog: z.array(StageAttempt).max(20),
    })
    .refine((o) => (o.status === 'succeeded' || o.status === 'degraded') === ((o as unknown as { data: unknown }).data !== null), {
      message: 'only succeeded/degraded stages carry data',
      path: ['data'],
    })
    .refine((o) => (o.status === 'failed' || o.status === 'cancelled') === (o.error !== null), {
      message: 'failed/cancelled stages carry an error; others do not',
      path: ['error'],
    })
    .refine((o) => o.status !== 'not-run' || (o.attempts === 0 && o.excerptIdsSent.length === 0), {
      message: 'a stage that did not run sent nothing',
      path: ['attempts'],
    })
    .refine((o) => o.attemptLog.length === o.attempts, { message: 'one log entry per attempt', path: ['attemptLog'] });
}

const Stages = z.strictObject({
  overview: stageOutcome('overview', ProjectOverview),
  modules: stageOutcome('modules', z.array(ModuleUnderstanding).max(200)),
  features: stageOutcome('features', z.array(FeatureUnderstanding).max(60)),
  workflows: stageOutcome('workflows', z.array(WorkflowUnderstanding).max(24)),
  relationships: stageOutcome('relationships', TechnicalRelationships),
  validation: stageOutcome('validation', ValidationReport),
});

/** Digest of the deterministic analysis; always present, even when every AI stage failed. */
export const DeterministicDigest = z.strictObject({
  scan: z.strictObject({ filesListed: Count, truncated: z.boolean(), scannedAt: IsoDateTime }),
  technologies: z
    .array(z.strictObject({ id: line(80), name: line(120), category: line(40), confidence: z.enum(['confirmed', 'likely', 'possible']), subprojects: z.array(z.string().max(512)).max(50) }))
    .max(300),
  architecture: z.strictObject({ modules: Count, entryPoints: Count, moduleEdges: Count, truncated: z.boolean() }),
});

export const ProjectUnderstandingResult = z
  .strictObject({
    schemaVersion: z.literal(CONTRACT_VERSION),
    runId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
    generatedAt: IsoDateTime,
    generator: z.strictObject({ extensionVersion: line(40), promptVersion: line(40), contractVersion: z.literal(CONTRACT_VERSION) }),
    provider: z.strictObject({ id: line(40), model: line(128) }).nullable(),
    status: z.enum(['complete', 'partial', 'failed', 'cancelled']),
    project: z.strictObject({ rootName: line(255), identityKey: line(512).nullable() }),
    deterministic: DeterministicDigest,
    stages: Stages,
    context: z.strictObject({
      filesRead: Count,
      filesSent: Count,
      /** Source excerpt characters transmitted, summed over every request (repeats and retries included). */
      charactersSent: Count,
      /** Characters of the distinct excerpts that were sent at least once. */
      uniqueCharactersSent: Count,
      /** Every request character: instructions, project facts, findings, excerpts and schema. */
      requestCharactersSent: Count,
      /** "sads.understanding.maxTotalCharacters": cap on `charactersSent`. */
      characterBudget: Count,
      redactions: Count,
      /** Excerpt metadata only: source text is never stored. */
      excerpts: z.array(SourceExcerptMetadata).max(600),
    }),
    usage: z.strictObject({ requests: Count, inputTokens: Count, outputTokens: Count, elapsedMs: Count }),
    warnings: z.array(line(300)).max(60),
  })
  .superRefine((result, ctx) => {
    const statuses = (Object.keys(result.stages) as StageIdType[]).map((id) => result.stages[id].status);
    const produced = statuses.some((s) => s === 'succeeded' || s === 'degraded');
    const expected = statuses.includes('cancelled')
      ? 'cancelled'
      : !produced
        ? 'failed'
        : statuses.every((s) => s === 'succeeded' || s === 'skipped')
          ? 'complete'
          : 'partial';
    if (result.status !== expected) {
      ctx.addIssue({ code: 'custom', message: `status must be "${expected}" for these stage outcomes`, path: ['status'] });
    }
    if (result.context.charactersSent > result.context.characterBudget) {
      ctx.addIssue({ code: 'custom', message: 'transmitted characters exceed the character budget', path: ['context', 'charactersSent'] });
    }
    if (result.provider === null && statuses.some((s) => s !== 'not-run' && s !== 'skipped')) {
      ctx.addIssue({ code: 'custom', message: 'a run that called the AI must record the provider', path: ['provider'] });
    }
  });
export type ProjectUnderstandingResult = z.infer<typeof ProjectUnderstandingResult>;

export const STAGE_ORDER: readonly StageIdType[] = StageId.options;
