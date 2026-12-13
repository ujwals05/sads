import type {
  AiFeaturesOutput,
  AiModulesOutput,
  AiProjectOverview,
  AiTechnicalRelationships,
  AiWorkflowsOutput,
  Claim,
  ContextPack,
  FeatureUnderstanding,
  ModuleUnderstanding,
  ProjectOverview,
  SourceExcerpt,
  TechnicalRelationships,
  WorkflowUnderstanding,
} from '../contracts';
import type { ClaimLedger } from './claims';

/**
 * Converts validated model output of stages 1-5 into stored results. All
 * claims go through the ledger (evidence and confidence checks); module and
 * feature IDs were already restricted to supplied IDs by the Zod contracts.
 */

export function storeOverview(ai: AiProjectOverview, ledger: ClaimLedger, sent: ReadonlySet<string>): ProjectOverview {
  const claim = (id: string, c: AiProjectOverview['purpose']) => ledger.resolve('overview', id, c, sent);
  return {
    name: ai.name,
    summary: ai.summary,
    purpose: claim('overview.purpose', ai.purpose),
    problemSolved: claim('overview.problem-solved', ai.problemSolved),
    targetUsers: ai.targetUsers.map((c, i) => claim(`overview.target-users.${i}`, c)),
    projectType: { category: ai.projectType.category, claim: claim('overview.project-type', ai.projectType.claim) },
    goals: ai.goals.map((c, i) => claim(`overview.goals.${i}`, c)),
    keyCapabilities: ai.keyCapabilities.map((c, i) => claim(`overview.capabilities.${i}`, c)),
    openQuestions: ai.openQuestions,
  };
}

export function storeModules(ai: AiModulesOutput, ledger: ClaimLedger, sent: ReadonlySet<string>, pack: ContextPack): ModuleUnderstanding[] {
  const edges = new Set(pack.architecture.moduleEdges.map((e) => `${e.from}\u0000${e.to}`));
  return ai.modules.map((m, i) => ({
    moduleId: m.moduleId,
    responsibility: ledger.resolve('modules', `modules.${i}.responsibility`, m.responsibility, sent),
    keyExcerpts: m.keyExcerpts,
    publicInterface: m.publicInterface.map((c, j) => ledger.resolve('modules', `modules.${i}.interface.${j}`, c, sent)),
    relationships: m.relationships.map((r, j) => {
      const matches = r.kind === 'imports' ? edges.has(`${m.moduleId}\u0000${r.targetModuleId}`) : null;
      return {
        targetModuleId: r.targetModuleId,
        kind: r.kind,
        description: r.description,
        matchesImportGraph: matches,
        claim: ledger.resolve(
          'modules',
          `modules.${i}.relationships.${j}`,
          r.claim,
          sent,
          matches === false ? { max: 'inferred', note: 'the import graph shows no such import' } : undefined,
        ),
      };
    }),
  }));
}

export function storeFeatures(ai: AiFeaturesOutput, ledger: ClaimLedger, sent: ReadonlySet<string>): FeatureUnderstanding[] {
  return ai.features.map((f) => ({
    id: f.id,
    name: f.name,
    description: f.description,
    userFacing: f.userFacing,
    status: f.status,
    behaviour: f.behaviour.map((c, j) => ledger.resolve('features', `features.${f.id}.behaviour.${j}`, c, sent)),
    moduleIds: f.moduleIds,
    entryPoints: f.entryPoints.map((e, j) => ({ kind: e.kind, identifier: e.identifier, claim: ledger.resolve('features', `features.${f.id}.entry.${j}`, e.claim, sent) })),
  }));
}

export function storeWorkflows(ai: AiWorkflowsOutput, ledger: ClaimLedger, sent: ReadonlySet<string>): WorkflowUnderstanding[] {
  return ai.workflows.map((w) => ({
    id: w.id,
    name: w.name,
    featureIds: w.featureIds,
    trigger: ledger.resolve('workflows', `workflows.${w.id}.trigger`, w.trigger, sent),
    steps: w.steps.map((s) => ({ order: s.order, kind: s.kind, moduleId: s.moduleId, claim: ledger.resolve('workflows', `workflows.${w.id}.step.${s.order}`, s.claim, sent) })),
    outcome: ledger.resolve('workflows', `workflows.${w.id}.outcome`, w.outcome, sent),
    gaps: w.gaps,
  }));
}

/** Whether a route path (or all of its static segments) appears in one of the excerpts. */
export function routeSeen(routePath: string, excerpts: readonly SourceExcerpt[]): boolean {
  const segments = routePath.split('/').filter((s) => s && !/^[:{[*<]/.test(s));
  return excerpts.some((e) => {
    if (e.content.includes(routePath)) {
      return true;
    }
    return segments.length > 0 && segments.every((s) => e.content.includes(`/${s}`) || e.content.includes(`'${s}`) || e.content.includes(`"${s}`));
  });
}

export function storeRelationships(
  ai: AiTechnicalRelationships,
  ledger: ClaimLedger,
  sent: ReadonlySet<string>,
  excerptsSent: readonly SourceExcerpt[],
): TechnicalRelationships {
  const links = ai.clientServerLinks as Array<{ clientModuleId?: string; serverModuleId?: string; mechanism: TechnicalRelationships['clientServerLinks'][number]['mechanism']; claim?: AiProjectOverview['purpose'] }>;
  return {
    apiEndpoints: ai.apiEndpoints.map((e, i) => {
      const seen = routeSeen(e.path, excerptsSent);
      return {
        method: e.method,
        path: e.path,
        handlerModuleId: e.handlerModuleId,
        consumerModuleIds: e.consumerModuleIds,
        matchesRouteEvidence: seen,
        claim: ledger.resolve('relationships', `relationships.endpoints.${i}`, e.claim, sent, seen ? undefined : { max: 'inferred', note: 'the route path does not appear in the excerpts' }),
      };
    }),
    clientServerLinks: links
      .filter((l): l is Required<typeof l> => Boolean(l.clientModuleId && l.serverModuleId && l.claim))
      .map((l, i) => ({ clientModuleId: l.clientModuleId, serverModuleId: l.serverModuleId, mechanism: l.mechanism, claim: ledger.resolve('relationships', `relationships.links.${i}`, l.claim, sent) })),
    dataEntities: ai.dataEntities.map((d, i) => ({
      name: d.name,
      storage: d.storage,
      accessedByModuleIds: d.accessedByModuleIds,
      relations: d.relations,
      claim: ledger.resolve('relationships', `relationships.entities.${i}`, d.claim, sent),
    })),
    externalServices: ai.externalServices.map((s, i) => ({ name: s.name, purpose: ledger.resolve('relationships', `relationships.services.${i}`, s.purpose, sent), moduleIds: s.moduleIds })),
  };
}

// -------------------------------------------- findings passed to later stages

const brief = (c: Claim) => ({ statement: c.statement, confidence: c.validation.finalConfidence });

export function overviewFindings(o: ProjectOverview) {
  return {
    name: o.name,
    summary: o.summary,
    purpose: brief(o.purpose),
    projectType: o.projectType.category,
    keyCapabilities: o.keyCapabilities.map(brief),
  };
}

export function moduleFindings(modules: readonly ModuleUnderstanding[]) {
  return modules.map((m) => ({ moduleId: m.moduleId, responsibility: brief(m.responsibility) }));
}

export function featureFindings(features: readonly FeatureUnderstanding[]) {
  return features.map((f) => ({ id: f.id, name: f.name, description: f.description, moduleIds: f.moduleIds, behaviour: f.behaviour.map(brief) }));
}

export function workflowFindings(workflows: readonly WorkflowUnderstanding[]) {
  return workflows.map((w) => ({ id: w.id, name: w.name, trigger: brief(w.trigger), steps: w.steps.length }));
}
