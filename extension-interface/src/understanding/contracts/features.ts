import { z } from 'zod';

import { Claim, aiClaim } from './common';
import { FeatureId, ModuleId, SLUG, idList, line, text, unique, type NormalizedScope } from './primitives';

export const FeatureStatus = z.enum(['implemented', 'partial', 'stub-or-planned', 'unclear']);
export const FeatureEntryKind = z.enum([
  'ui-page',
  'http-route',
  'cli-command',
  'vscode-command',
  'webview-message',
  'background-job',
  'library-export',
  'other',
]);

/** Stage 3 model output. */
export function aiFeaturesOutput(scope: NormalizedScope) {
  const claim = aiClaim(scope);
  const feature = z.strictObject({
    id: z.string().regex(SLUG),
    name: line(80),
    description: text(600),
    userFacing: z.boolean(),
    status: FeatureStatus,
    behaviour: z.array(claim).min(1).max(8),
    moduleIds: idList(scope.moduleIds, 8),
    entryPoints: z.array(z.strictObject({ kind: FeatureEntryKind, identifier: line(160), claim })).max(8),
  });
  return z
    .strictObject({ features: z.array(feature).max(30) })
    .refine((out) => unique(out.features.map((f) => f.id)), { message: 'feature IDs must be unique', path: ['features'] });
}
export type AiFeaturesOutput = z.infer<ReturnType<typeof aiFeaturesOutput>>;

export const FeatureUnderstanding = z.strictObject({
  id: FeatureId,
  name: line(80),
  description: text(600),
  userFacing: z.boolean(),
  status: FeatureStatus,
  behaviour: z.array(Claim).min(1).max(8),
  moduleIds: z.array(ModuleId).max(8),
  entryPoints: z.array(z.strictObject({ kind: FeatureEntryKind, identifier: line(160), claim: Claim })).max(8),
});
export type FeatureUnderstanding = z.infer<typeof FeatureUnderstanding>;
