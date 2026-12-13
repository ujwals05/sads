import { z } from 'zod';

import { Claim, aiClaim } from './common';
import { line, text, type NormalizedScope } from './primitives';

export const ProjectCategory = z.enum([
  'web-application',
  'api-service',
  'fullstack-application',
  'library',
  'cli-tool',
  'vscode-extension',
  'mobile-app',
  'desktop-app',
  'monorepo',
  'other',
]);

/** Stage 1 model output. */
export function aiProjectOverview(scope: NormalizedScope) {
  const claim = aiClaim(scope);
  return z.strictObject({
    name: line(120),
    summary: text(800),
    purpose: claim,
    problemSolved: claim,
    targetUsers: z.array(claim).max(5),
    projectType: z.strictObject({ category: ProjectCategory, claim }),
    goals: z.array(claim).max(8),
    keyCapabilities: z.array(claim).max(12),
    openQuestions: z.array(text(300)).max(10),
  });
}
export type AiProjectOverview = z.infer<ReturnType<typeof aiProjectOverview>>;

/** Stage 1 validated output. */
export const ProjectOverview = z.strictObject({
  name: line(120),
  summary: text(800),
  purpose: Claim,
  problemSolved: Claim,
  targetUsers: z.array(Claim).max(5),
  projectType: z.strictObject({ category: ProjectCategory, claim: Claim }),
  goals: z.array(Claim).max(8),
  keyCapabilities: z.array(Claim).max(12),
  openQuestions: z.array(text(300)).max(10),
});
export type ProjectOverview = z.infer<typeof ProjectOverview>;
