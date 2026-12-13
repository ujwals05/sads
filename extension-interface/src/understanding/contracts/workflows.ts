import { z } from 'zod';

import { Claim, aiClaim } from './common';
import { FeatureId, ModuleId, SLUG, idList, line, optionalIdOf, text, unique, type NormalizedScope } from './primitives';

export const WorkflowStepKind = z.enum([
  'ui',
  'client-request',
  'message',
  'http-handler',
  'validation',
  'business-logic',
  'data-access',
  'external-call',
  'response',
  'other',
]);

const MAX_STEPS = 15;

function stepsInOrder(steps: ReadonlyArray<{ order: number }>): boolean {
  return steps.every((step, index) => step.order === index + 1);
}

/** Stage 4 model output. */
export function aiWorkflowsOutput(scope: NormalizedScope) {
  const claim = aiClaim(scope);
  const workflow = z.strictObject({
    id: z.string().regex(SLUG),
    name: line(80),
    featureIds: idList(scope.featureIds, 5),
    trigger: claim,
    steps: z
      .array(z.strictObject({ order: z.number().int().min(1).max(MAX_STEPS), kind: WorkflowStepKind, moduleId: optionalIdOf(scope.moduleIds), claim }))
      .min(1)
      .max(MAX_STEPS)
      .refine(stepsInOrder, { message: 'steps must be numbered 1, 2, 3, ... in order' }),
    outcome: claim,
    /** Links the evidence could not show (instead of invented steps). */
    gaps: z.array(text(300)).max(5),
  });
  return z
    .strictObject({ workflows: z.array(workflow).max(12) })
    .refine((out) => unique(out.workflows.map((w) => w.id)), { message: 'workflow IDs must be unique', path: ['workflows'] });
}
export type AiWorkflowsOutput = z.infer<ReturnType<typeof aiWorkflowsOutput>>;

export const WorkflowUnderstanding = z.strictObject({
  id: FeatureId,
  name: line(80),
  featureIds: z.array(FeatureId).max(5),
  trigger: Claim,
  steps: z
    .array(z.strictObject({ order: z.number().int().min(1).max(MAX_STEPS), kind: WorkflowStepKind, moduleId: ModuleId.nullable(), claim: Claim }))
    .min(1)
    .max(MAX_STEPS)
    .refine(stepsInOrder, { message: 'steps must be numbered 1, 2, 3, ... in order' }),
  outcome: Claim,
  gaps: z.array(text(300)).max(5),
});
export type WorkflowUnderstanding = z.infer<typeof WorkflowUnderstanding>;
