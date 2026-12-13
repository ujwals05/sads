import { z } from 'zod';

import { ClaimId, ExcerptId, LineNumber, RelativePath, Sha256, idOf, line, text, type NormalizedScope } from './primitives';

/**
 * confirmed: a cited excerpt directly shows it.
 * inferred: a reasonable deduction from cited evidence (structure, naming, several excerpts).
 * uncertain: weak or no evidence.
 */
export const ConfidenceLevel = z.enum(['confirmed', 'inferred', 'uncertain']);
export type ConfidenceLevel = z.infer<typeof ConfidenceLevel>;

/** Ordering used when combining or downgrading confidence (never upgraded). */
export const CONFIDENCE_RANK: Readonly<Record<ConfidenceLevel, number>> = { uncertain: 0, inferred: 1, confirmed: 2 };

export const MAX_EVIDENCE_PER_CLAIM = 6;

// ------------------------------------------------------- model output (Ai*)

/** Evidence as the model may cite it: a supplied excerpt ID, never a path. */
export function aiEvidenceRef(scope: NormalizedScope) {
  return z
    .strictObject({
      excerptId: idOf(scope.excerptIds, 'excerpt IDs'),
      startLine: LineNumber.nullable(),
      endLine: LineNumber.nullable(),
      /** Short verbatim text from the excerpt, used for verification. */
      quote: text(160).nullable(),
      why: text(240),
    })
    .refine((ref) => ref.startLine === null || ref.endLine === null || ref.startLine <= ref.endLine, {
      message: 'startLine must not be after endLine',
      path: ['endLine'],
    });
}
export type AiEvidenceRef = z.infer<ReturnType<typeof aiEvidenceRef>>;

export function aiClaim(scope: NormalizedScope) {
  return z.strictObject({
    statement: text(600),
    confidence: ConfidenceLevel,
    evidence: z.array(aiEvidenceRef(scope)).max(MAX_EVIDENCE_PER_CLAIM),
  });
}
export type AiClaim = z.infer<ReturnType<typeof aiClaim>>;

// ------------------------------------------------------------- stored

export const EvidenceSource = z.enum(['source-excerpt', 'documentation', 'deterministic-analysis', 'manifest']);

export const EvidenceVerification = z.enum(['verified', 'partial', 'unverified', 'invalid']);
export type EvidenceVerification = z.infer<typeof EvidenceVerification>;

/** Stored evidence. `path` is resolved by SADS from its excerpt table. */
export const EvidenceReference = z
  .strictObject({
    path: RelativePath,
    startLine: LineNumber.nullable(),
    endLine: LineNumber.nullable(),
    source: EvidenceSource,
    /** Excerpt the reference was resolved from (null for deterministic evidence). */
    excerptId: ExcerptId.nullable(),
    /** Hash of the excerpt text that was sent (null for deterministic evidence). */
    contentSha256: Sha256.nullable(),
    why: text(300),
    verification: EvidenceVerification,
  })
  .refine((ref) => ref.startLine === null || ref.endLine === null || ref.startLine <= ref.endLine, {
    message: 'startLine must not be after endLine',
    path: ['endLine'],
  })
  .refine((ref) => (ref.source === 'source-excerpt' || ref.source === 'documentation') === (ref.excerptId !== null && ref.contentSha256 !== null), {
    message: 'excerpt evidence needs an excerpt ID and hash; other evidence must not have one',
    path: ['excerptId'],
  });
export type EvidenceReference = z.infer<typeof EvidenceReference>;

export const AiVerdict = z.enum(['supported', 'partially-supported', 'unsupported', 'contradicted']);
export type AiVerdict = z.infer<typeof AiVerdict>;

export const ClaimValidation = z.strictObject({
  deterministic: EvidenceVerification,
  ai: z.union([AiVerdict, z.literal('not-checked')]),
  /** What the model claimed. */
  modelConfidence: ConfidenceLevel,
  /** After SADS's checks; never higher than `modelConfidence`. */
  finalConfidence: ConfidenceLevel,
  notes: z.array(line(300)).max(5),
});
export type ClaimValidation = z.infer<typeof ClaimValidation>;

export const Claim = z
  .strictObject({
    id: ClaimId,
    statement: text(600),
    /** "fact" only when the final confidence is "confirmed". */
    kind: z.enum(['fact', 'inference']),
    evidence: z.array(EvidenceReference).max(MAX_EVIDENCE_PER_CLAIM),
    validation: ClaimValidation,
  })
  .refine((claim) => CONFIDENCE_RANK[claim.validation.finalConfidence] <= CONFIDENCE_RANK[claim.validation.modelConfidence], {
    message: 'final confidence must not exceed the model confidence',
    path: ['validation', 'finalConfidence'],
  })
  .refine((claim) => (claim.kind === 'fact') === (claim.validation.finalConfidence === 'confirmed'), {
    message: 'only confirmed claims are facts',
    path: ['kind'],
  })
  .refine((claim) => claim.validation.finalConfidence !== 'confirmed' || claim.evidence.some((e) => e.verification === 'verified'), {
    message: 'a confirmed claim needs verified evidence',
    path: ['validation', 'finalConfidence'],
  });
export type Claim = z.infer<typeof Claim>;
