import { aiProjectOverview } from './overview';
import { aiModulesOutput } from './modules';
import { aiFeaturesOutput } from './features';
import { aiWorkflowsOutput } from './workflows';
import { aiTechnicalRelationships } from './relationships';
import { aiClaimVerdicts } from './validation';
import { normalizeScope, type ContractScope } from './primitives';

export * from './primitives';
export * from './common';
export * from './input';
export * from './overview';
export * from './modules';
export * from './features';
export * from './workflows';
export * from './relationships';
export * from './validation';
export * from './result';

/**
 * Model-output contracts for one request. Every identifier field accepts only
 * the IDs in `scope`. Stage-specific contracts that need IDs which were not
 * supplied (e.g. module understanding without modules) are built lazily and
 * throw `ContractScopeError` when requested.
 */
export function createModelContracts(scope: ContractScope) {
  const normalized = normalizeScope(scope);
  return {
    scope: normalized,
    overview: () => aiProjectOverview(normalized),
    modules: () => aiModulesOutput(normalized),
    features: () => aiFeaturesOutput(normalized),
    workflows: () => aiWorkflowsOutput(normalized),
    relationships: () => aiTechnicalRelationships(normalized),
    validation: () => aiClaimVerdicts(normalized),
  };
}
export type ModelContracts = ReturnType<typeof createModelContracts>;
