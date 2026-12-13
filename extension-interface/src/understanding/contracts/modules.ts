import { z } from 'zod';

import { Claim, aiClaim } from './common';
import { ExcerptId, ModuleId, idList, idOf, text, unique, type NormalizedScope } from './primitives';

export const ModuleRelationshipKind = z.enum(['imports', 'calls-api', 'renders', 'shares-data', 'configures', 'other']);

/** Stage 2 model output: one entry per supplied module ID (and only those). */
export function aiModulesOutput(scope: NormalizedScope) {
  const claim = aiClaim(scope);
  const moduleId = idOf(scope.moduleIds, 'module IDs');
  const entry = z
    .strictObject({
      moduleId,
      responsibility: claim,
      keyExcerpts: idList(scope.excerptIds, 8),
      publicInterface: z.array(claim).max(8),
      relationships: z
        .array(z.strictObject({ targetModuleId: moduleId, kind: ModuleRelationshipKind, description: text(300), claim }))
        .max(12),
    })
    .refine((m) => m.relationships.every((r) => r.targetModuleId !== m.moduleId), {
      message: 'a module cannot relate to itself',
      path: ['relationships'],
    });
  return z
    .strictObject({ modules: z.array(entry).min(1).max(Math.min(40, scope.moduleIds.length)) })
    .refine((out) => unique(out.modules.map((m) => m.moduleId)), { message: 'each module may appear once', path: ['modules'] });
}
export type AiModulesOutput = z.infer<ReturnType<typeof aiModulesOutput>>;

export const ModuleUnderstanding = z.strictObject({
  moduleId: ModuleId,
  responsibility: Claim,
  keyExcerpts: z.array(ExcerptId).max(8),
  publicInterface: z.array(Claim).max(8),
  relationships: z
    .array(
      z.strictObject({
        targetModuleId: ModuleId,
        kind: ModuleRelationshipKind,
        description: text(300),
        /** Deterministic import graph agrees (for kind "imports"). */
        matchesImportGraph: z.boolean().nullable(),
        claim: Claim,
      }),
    )
    .max(12),
});
export type ModuleUnderstanding = z.infer<typeof ModuleUnderstanding>;
