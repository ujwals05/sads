import { z } from 'zod';

import { AiVerdict } from './common';
import { ClaimId, Count, ModuleId, idList, idOf, line, text, unique, type NormalizedScope } from './primitives';

/** Stage 6 model output: one verdict per supplied claim ID (and only those). */
export function aiClaimVerdicts(scope: NormalizedScope) {
  const claimId = idOf(scope.claimIds, 'claim IDs');
  return z
    .strictObject({
      verdicts: z
        .array(
          z.strictObject({
            claimId,
            verdict: AiVerdict,
            reason: text(300),
            suggestedCorrection: text(400).nullable(),
          }),
        )
        .min(1)
        .max(Math.min(60, scope.claimIds.length)),
      /** What the evidence could not show (instead of guesses). Linked to supplied module IDs, never to paths. */
      knowledgeGaps: z
        .array(z.strictObject({ topic: line(120), description: text(400), relatedModuleIds: idList(scope.moduleIds, 5) }))
        .max(10),
    })
    .refine((out) => unique(out.verdicts.map((v) => v.claimId)), { message: 'each claim may be judged once', path: ['verdicts'] });
}
export type AiClaimVerdicts = z.infer<ReturnType<typeof aiClaimVerdicts>>;

/** Combined deterministic + AI validation summary (stored). */
export const ValidationReport = z.strictObject({
  claimsTotal: Count,
  claimsCheckedByAi: Count,
  evidence: z.strictObject({ verified: Count, partial: Count, unverified: Count, invalid: Count }),
  /** Evidence dropped because it cited unknown or unsent excerpts. */
  invalidReferences: Count,
  downgradedClaims: z.array(z.strictObject({ claimId: ClaimId, from: z.enum(['confirmed', 'inferred']), to: z.enum(['inferred', 'uncertain']), reason: line(200) })).max(500),
  rejectedClaims: z.array(z.strictObject({ claimId: ClaimId, reason: line(300) })).max(500),
  /** Path-like text in findings that does not match any scanned file. */
  possibleFabrications: z.array(z.strictObject({ claimId: ClaimId, mention: line(200) })).max(200),
  aiVerdicts: z.array(z.strictObject({ claimId: ClaimId, verdict: AiVerdict, reason: text(300), suggestedCorrection: text(400).nullable() })).max(200),
  knowledgeGaps: z
    .array(z.strictObject({ topic: line(120), description: text(400), relatedModuleIds: z.array(ModuleId).max(5), source: z.enum(['ai', 'deterministic']) }))
    .max(40),
});
export type ValidationReport = z.infer<typeof ValidationReport>;
