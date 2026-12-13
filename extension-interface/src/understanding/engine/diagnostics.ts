import * as vscode from 'vscode';
import type { z } from 'zod';

import { AiError, aiErrorDiagnostics, toAiError } from '../../ai/errors';
import type { AiService, ResolvedAiTarget, StructuredGenerationRequest } from '../../ai/service';
import type { RegisteredProjectRoot } from '../../context/scanner';
import {
  aiClaimVerdicts,
  aiFeaturesOutput,
  aiModulesOutput,
  aiProjectOverview,
  aiTechnicalRelationships,
  aiWorkflowsOutput,
  normalizeScope,
  type ContextLimits,
  type ContextPack,
  type NormalizedScope,
  type SourceExcerpt,
  type StageId,
} from '../contracts';
import type { ProjectAnalysisService } from '../context/analysisService';
import { prepareContextPack, verifyContextPack } from '../context/prepare';
import { STAGE_LABELS } from './orchestrator';
import { SYSTEM_INSTRUCTIONS, buildStagePrompt } from './prompts';
import { syntheticSmokeTestRequest } from '../smokeTest';

export const DIAGNOSE_GEMINI_COMMAND = 'sads-agent.understanding.diagnoseGemini';
export const RUN_SYNTHETIC_CHOICE = 'Run Synthetic Tests';
export const SEND_EXCERPTS_CHOICE = 'Send Project Excerpts';

/**
 * Size of the failing real run (82 excerpts, 26 modules); used for the
 * synthetic schemas so their enums are as large as in a real request.
 */
export const REAL_SCALE = { excerpts: 82, modules: 26, features: 10, claims: 60 } as const;
export const SMALL_SCALE = { excerpts: 4, modules: 2, features: 2, claims: 4 } as const;
type Scale = { excerpts: number; modules: number; features: number; claims: number };

const SCHEMA_FACTORIES: Record<StageId, (scope: NormalizedScope) => z.ZodType> = {
  overview: aiProjectOverview,
  modules: aiModulesOutput,
  features: aiFeaturesOutput,
  workflows: aiWorkflowsOutput,
  relationships: aiTechnicalRelationships,
  validation: aiClaimVerdicts,
};
const STAGES = Object.keys(SCHEMA_FACTORIES) as StageId[];
const DIAGNOSTIC_OUTPUT_TOKENS = 8192;
const SPACING_MS = 1000;
/** Share of the normal overview context used by test C. */
const REDUCED_SHARE = 0.1;

export type DiagnosticOutcome =
  | 'accepted'
  | 'schema-rejected'
  | 'request-rejected'
  | 'authentication'
  | 'quota'
  | 'rate-limit'
  | 'model'
  | 'too-large'
  | 'server'
  | 'network'
  | 'timeout'
  | 'cancelled'
  | 'other';

export interface DiagnosticTest {
  id: string;
  label: string;
  schemaForm: 'standard' | 'compact';
  outcome: DiagnosticOutcome;
  /** One safe line: what happened (accepted + validity, or the provider error). */
  detail: string;
  /** Safe diagnostics (status, Google status, sizes, finish reason, provider message). */
  diagnostics: string;
}

export interface DiagnosticReport {
  model: string;
  tests: DiagnosticTest[];
  conclusion: string[];
}

/** Errors after which further requests are pointless. */
const STOP_OUTCOMES: ReadonlySet<DiagnosticOutcome> = new Set(['authentication', 'quota', 'model', 'cancelled']);

export function classifyDiagnostic(error: AiError | null): DiagnosticOutcome {
  if (!error) {
    return 'accepted';
  }
  switch (error.code) {
    case 'invalid-response':
      // Gemini accepted the request and answered; only the answer was unusable.
      return 'accepted';
    case 'invalid-request':
      return error.reason === 'schema-rejected' ? 'schema-rejected' : 'request-rejected';
    case 'authentication':
    case 'invalid-credential':
    case 'permission':
      return 'authentication';
    case 'quota':
      return 'quota';
    case 'rate-limit':
      return 'rate-limit';
    case 'model-unavailable':
      return 'model';
    case 'input-too-large':
      return 'too-large';
    case 'server':
      return 'server';
    case 'network':
      return 'network';
    case 'timeout':
      return 'timeout';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'other';
  }
}

function ids(prefix: string, count: number, make: (i: number) => string = (i) => `${prefix}${i + 1}`): string[] {
  return Array.from({ length: count }, (_, i) => make(i));
}

/** Synthetic scope (IDs only, no project data) at a given scale. */
export function syntheticScope(scale: Scale): NormalizedScope {
  return normalizeScope({
    excerptIds: ids('E', scale.excerpts),
    moduleIds: ids('', scale.modules, (i) => `.::synthetic/module-${i + 1}`),
    featureIds: ids('', scale.features, (i) => `feature-${i + 1}`),
    claimIds: ids('', scale.claims, (i) => (i === 0 ? 'overview.purpose' : `overview.goals.${i}`)),
  });
}

/** A request with synthetic text only: the real SADS instructions and schema, no project content. */
export function syntheticStageRequest(stage: StageId, scale: Scale): StructuredGenerationRequest<unknown> {
  const scope = syntheticScope(scale);
  const message = [
    'TASK: SADS Gemini diagnostic using synthetic data (no project content).',
    'Return the smallest JSON object that matches the response schema: empty arrays wherever allowed, one item where at least one is required, short strings, null for line numbers and quotes, confidence "uncertain".',
    `When an ID is required use: excerpt ${scope.excerptIds[0]}, module ${scope.moduleIds[0] ?? '(none)'}, feature ${scope.featureIds[0] ?? '(none)'}, claim ${scope.claimIds[0] ?? '(none)'}.`,
    `Describe these module IDs: ${scope.moduleIds.slice(0, 1).join(', ')}`,
    '',
    `<excerpt id="${scope.excerptIds[0]}" path="README.md" lines="1-2" of="2" kind="documentation">`,
    '# Synthetic diagnostic project',
    'This text is synthetic test data from the SADS extension.',
    '</excerpt>',
  ].join('\n');
  return {
    output: { name: `sads_diagnostic_${stage}`, description: STAGE_LABELS[stage], schema: SCHEMA_FACTORIES[stage](scope) },
    instructions: SYSTEM_INSTRUCTIONS,
    input: [{ role: 'user', content: message }],
  };
}

/** Test C/D requests: the real overview prompt from the verified pack (excerpts as Project Understanding would send them). */
export function contextOverviewRequest(pack: ContextPack, share: number, maxInputCharacters: number): { request: StructuredGenerationRequest<unknown>; excerptCharacters: number } {
  const overview = pack.excerpts.filter((e) => (e.stages as readonly string[]).includes('overview'));
  const take = (from: readonly SourceExcerpt[], limit: number) => {
    const chosen: SourceExcerpt[] = [];
    let used = 0;
    for (const e of from) {
      if (used + e.content.length <= limit || chosen.length === 0) {
        chosen.push(e);
        used += e.content.length;
      }
    }
    return { chosen, used };
  };
  // Normal size: what a stage may send; reduced: a share of that (at least one excerpt).
  const normal = take(overview, pack.budget.limits.maxCharactersPerStage);
  const smallestFirst = share < 1 ? [...normal.chosen].sort((a, b) => a.content.length - b.content.length) : normal.chosen;
  const { chosen } = share < 1 ? take(smallestFirst, Math.max(1, Math.floor(normal.used * share))) : normal;
  const moduleIds = [...new Set(pack.architecture.modules.map((m) => m.id))].slice(0, 40);
  const prompt = buildStagePrompt({ stage: 'overview', pack, moduleIds, excerpts: chosen, findings: null, maxInputCharacters });
  const scope = normalizeScope({ excerptIds: prompt.excerpts.map((e) => e.id), moduleIds });
  return {
    request: {
      output: { name: 'sads_diagnostic_context', description: STAGE_LABELS.overview, schema: aiProjectOverview(scope) },
      instructions: prompt.instructions,
      input: [{ role: 'user', content: prompt.message }],
    },
    excerptCharacters: prompt.excerpts.reduce((sum, e) => sum + e.content.length, 0),
  };
}

export interface DiagnosticRunDeps {
  ai: Pick<AiService, 'generateStructured'>;
  target: ResolvedAiTarget;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (message: string) => void;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

async function runTest(deps: DiagnosticRunDeps, id: string, label: string, request: StructuredGenerationRequest<unknown>, schemaForm: 'standard' | 'compact'): Promise<DiagnosticTest> {
  deps.onProgress?.(`${id}: ${label}…`);
  let error: AiError | null = null;
  let detail = '';
  let diagnostics = '';
  try {
    const result = await deps.ai.generateStructured(
      { ...request, ...(schemaForm === 'compact' ? { schemaForm } : {}) },
      { signal: deps.signal, timeoutMs: deps.target.config.requestTimeoutMs, maxOutputTokens: Math.max(deps.target.config.maxOutputTokens, DIAGNOSTIC_OUTPUT_TOKENS) },
    );
    detail = 'accepted; valid response';
    diagnostics = `model=${result.model}, finish=${result.finishReason ?? 'n/a'}, requestChars=${result.requestCharacters ?? 'n/a'}, schemaChars=${result.schemaCharacters ?? 'n/a'}, elapsed=${((result.elapsedMs ?? 0) / 1000).toFixed(1)} s, tokens=${result.usage?.totalTokens ?? 'n/a'}`;
    // The response itself is discarded: diagnostics never store or show model output.
  } catch (thrown) {
    error = toAiError(thrown);
    diagnostics = aiErrorDiagnostics(error);
    detail = error.code === 'invalid-response' ? `accepted; the response was not usable (${error.reason ?? 'invalid'})` : error.message;
  }
  const test: DiagnosticTest = { id, label, schemaForm, outcome: classifyDiagnostic(error), detail, diagnostics };
  deps.log?.(`Gemini diagnostic ${id} (${schemaForm} schema): ${test.outcome}; ${diagnostics}`);
  return test;
}

/** Tests A and B: synthetic data only. Stops early on authentication, quota, model or cancellation problems. */
export async function runSyntheticDiagnostics(deps: DiagnosticRunDeps): Promise<DiagnosticTest[]> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tests: DiagnosticTest[] = [];
  const add = async (t: Promise<DiagnosticTest>) => {
    if (tests.length > 0) {
      await sleep(SPACING_MS);
    }
    const test = await t;
    tests.push(test);
    return test;
  };
  const stop = () => tests.some((t) => STOP_OUTCOMES.has(t.outcome)) || deps.signal?.aborted === true;

  await add(runTest(deps, 'A', 'Minimal synthetic structured output', syntheticSmokeTestRequest() as StructuredGenerationRequest<unknown>, 'standard'));
  if (stop()) {
    return tests;
  }
  for (const stage of STAGES) {
    const standard = await add(runTest(deps, `B-${stage}`, `${STAGE_LABELS[stage]} schema, real-run size (${REAL_SCALE.excerpts} excerpt IDs, ${REAL_SCALE.modules} modules)`, syntheticStageRequest(stage, REAL_SCALE), 'standard'));
    if (stop()) {
      return tests;
    }
    if (standard.outcome === 'schema-rejected' || standard.outcome === 'request-rejected') {
      await add(runTest(deps, `B-${stage}-compact`, `${STAGE_LABELS[stage]} schema, real-run size, compact form`, syntheticStageRequest(stage, REAL_SCALE), 'compact'));
      if (stop()) {
        return tests;
      }
      await add(runTest(deps, `B-${stage}-small`, `${STAGE_LABELS[stage]} schema, small size (${SMALL_SCALE.excerpts} excerpt IDs, ${SMALL_SCALE.modules} modules)`, syntheticStageRequest(stage, SMALL_SCALE), 'standard'));
      if (stop()) {
        return tests;
      }
    }
  }
  return tests;
}

/** Tests C and D: the project's real overview context, reduced and at normal size. */
export async function runContextDiagnostics(deps: DiagnosticRunDeps, pack: ContextPack, schemaForm: 'standard' | 'compact'): Promise<DiagnosticTest[]> {
  if (!verifyContextPack(pack).ok) {
    throw new AiError('invalid-request', 'The prepared context failed verification and was not used.');
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const reduced = contextOverviewRequest(pack, REDUCED_SHARE, deps.target.config.maxInputCharacters);
  const full = contextOverviewRequest(pack, 1, deps.target.config.maxInputCharacters);
  const tests = [await runTest(deps, 'C', `Project overview with real context reduced to ${reduced.excerptCharacters.toLocaleString('en-US')} source characters`, reduced.request, schemaForm)];
  if (STOP_OUTCOMES.has(tests[0].outcome) || deps.signal?.aborted) {
    return tests;
  }
  await sleep(SPACING_MS);
  tests.push(await runTest(deps, 'D', `Project overview with real context at normal size (${full.excerptCharacters.toLocaleString('en-US')} source characters)`, full.request, schemaForm));
  return tests;
}

/** Which schema form the context tests should use, from the synthetic results. */
export function preferredSchemaForm(tests: readonly DiagnosticTest[]): 'standard' | 'compact' {
  const overview = tests.find((t) => t.id === 'B-overview');
  const compact = tests.find((t) => t.id === 'B-overview-compact');
  return overview && overview.outcome !== 'accepted' && compact?.outcome === 'accepted' ? 'compact' : 'standard';
}

/** Plain-language conclusion from the test outcomes. */
export function concludeDiagnostics(tests: readonly DiagnosticTest[]): string[] {
  const by = (id: string) => tests.find((t) => t.id === id);
  const a = by('A');
  const out: string[] = [];
  const fatal = tests.find((t) => STOP_OUTCOMES.has(t.outcome) || t.outcome === 'rate-limit');
  if (fatal && fatal.outcome !== 'cancelled') {
    const what: Record<string, string> = {
      authentication: 'Authentication or permission: Google refused this API key for the request.',
      quota: 'Quota: the API key has no quota left for this model.',
      model: 'Model: the selected model ID is not available for this API key.',
      'rate-limit': 'Rate limit: Google throttled the requests; wait a minute and run the diagnostic again.',
    };
    out.push(`${what[fatal.outcome] ?? fatal.outcome} (test ${fatal.id}: ${fatal.detail})`);
    return out;
  }
  if (!a || a.outcome !== 'accepted') {
    out.push(`The minimal structured-output request already fails (${a?.outcome ?? 'not run'}): the problem is the model, API or request configuration, not SADS's schemas or project context. ${a?.detail ?? ''}`.trim());
    return out;
  }
  const rejected = STAGES.filter((s) => {
    const t = by(`B-${s}`);
    return t && (t.outcome === 'schema-rejected' || t.outcome === 'request-rejected');
  });
  if (rejected.length > 0) {
    const compactOk = rejected.filter((s) => by(`B-${s}-compact`)?.outcome === 'accepted');
    const smallOk = rejected.filter((s) => by(`B-${s}-small`)?.outcome === 'accepted');
    out.push(`Schema complexity: Gemini rejected the full output schema for ${rejected.map((s) => STAGE_LABELS[s]).join(', ')} with synthetic data (no project content involved).`);
    out.push(`Compact schema form accepted for ${compactOk.length}/${rejected.length}; the same schema with small ID lists accepted for ${smallOk.length}/${rejected.length}.`);
    if (compactOk.length === rejected.length) {
      out.push('Project Understanding retries a rejected stage once with the compact form (still validated locally with the full schema) and uses it for the rest of the run.');
    } else {
      out.push('Some schemas are rejected even in compact form; they need further simplification.');
    }
  } else if (STAGES.every((s) => by(`B-${s}`)?.outcome === 'accepted')) {
    out.push('All six output schemas were accepted at real-run size with synthetic data: the schemas are compatible with this model.');
  } else {
    out.push('Some schema tests did not complete; see the individual results.');
  }
  const c = by('C');
  const d = by('D');
  if (c && d) {
    if (c.outcome === 'accepted' && d.outcome === 'accepted') {
      out.push('The real project context was accepted both reduced and at normal size: context size is not the problem.');
    } else if (c.outcome === 'accepted') {
      out.push(`Context size: the reduced project context was accepted but the normal-size one was not (${d.outcome}: ${d.detail}).`);
    } else {
      out.push(`The real project context was rejected even when reduced (${c.outcome}: ${c.detail}).`);
    }
  } else if (c) {
    out.push(`Project context test C: ${c.outcome} (${c.detail}).`);
  }
  return out;
}

export function formatDiagnosticReport(report: DiagnosticReport): string {
  const lines = [`SADS Gemini diagnostics — model ${report.model}`, 'Synthetic tests send no project content. Model responses are discarded; only these safe details are kept.', ''];
  for (const t of report.tests) {
    lines.push(`[${t.outcome === 'accepted' ? 'OK' : 'FAIL'}] ${t.id} ${t.label} (${t.schemaForm} schema): ${t.detail}`, `      ${t.diagnostics}`);
  }
  lines.push('', 'Conclusion:', ...report.conclusion.map((c) => `  - ${c}`));
  return lines.join('\n');
}

// ------------------------------------------------------------------ command

export interface DiagnoseUi {
  showInformationMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  showWarningMessage(message: string, options: vscode.MessageOptions, ...items: string[]): Thenable<string | undefined>;
  showErrorMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  withProgress<R>(
    options: vscode.ProgressOptions,
    task: (progress: vscode.Progress<{ message?: string; increment?: number }>, token: vscode.CancellationToken) => Thenable<R>,
  ): Thenable<R>;
}

export interface DiagnoseDeps {
  ai: Pick<AiService, 'generateStructured' | 'resolveTarget'>;
  hasApiKey: (providerId: ResolvedAiTarget['providerId']) => Promise<boolean>;
  isTrusted: () => boolean;
  resolveProject: () => Promise<RegisteredProjectRoot>;
  analysis: Pick<ProjectAnalysisService, 'analyze'>;
  readLimits: () => { limits: ContextLimits; warnings: string[] };
  ui: DiagnoseUi;
  output: { clear(): void; appendLine(value: string): void; show(preserveFocus?: boolean): void };
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * "SADS: Diagnose Gemini Project Understanding". Manual only: every phase
 * that sends anything asks first. Phase 1 sends synthetic data only; phase 2
 * (optional, trusted workspaces only) sends the redacted overview excerpts.
 */
export function createDiagnoseGeminiCommand(deps: DiagnoseDeps): () => Promise<DiagnosticReport | undefined> {
  return async () => {
    let target: ResolvedAiTarget;
    try {
      target = deps.ai.resolveTarget();
    } catch (error) {
      void deps.ui.showErrorMessage(`SADS: ${toAiError(error).message}`);
      return undefined;
    }
    if (!(await deps.hasApiKey(target.providerId))) {
      void deps.ui.showWarningMessage(`SADS: No ${target.providerName} API key is configured. Run "SADS: Set Gemini API Key" first.`, { modal: false });
      return undefined;
    }
    const maxRequests = 1 + STAGES.length * 3;
    const go = await deps.ui.showWarningMessage(
      `Run Gemini diagnostics against ${target.model}?`,
      {
        modal: true,
        detail: `Sends up to ${maxRequests} small requests with synthetic text and SADS's six output schemas to ${target.providerName}. No project files are read or sent. Requests count toward your API quota.`,
      },
      RUN_SYNTHETIC_CHOICE,
    );
    if (go !== RUN_SYNTHETIC_CHOICE) {
      return undefined;
    }
    const run = (title: string, task: (d: DiagnosticRunDeps) => Promise<DiagnosticTest[]>) =>
      deps.ui.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
        const controller = new AbortController();
        const sub = token.onCancellationRequested(() => controller.abort());
        try {
          return await task({ ai: deps.ai, target, sleep: deps.sleep, log: deps.log, signal: controller.signal, onProgress: (message) => progress.report({ message }) });
        } finally {
          sub.dispose();
        }
      });

    const tests = await run('SADS: Gemini diagnostics (synthetic data)', (d) => runSyntheticDiagnostics(d));
    const show = () => {
      const report: DiagnosticReport = { model: target.model, tests, conclusion: concludeDiagnostics(tests) };
      deps.output.clear();
      deps.output.appendLine(formatDiagnosticReport(report));
      deps.output.show(true);
      return report;
    };
    let report = show();

    const blocked = tests.some((t) => STOP_OUTCOMES.has(t.outcome));
    if (!blocked && deps.isTrusted()) {
      const more = await deps.ui.showWarningMessage(
        'Also test with this project\'s context?',
        {
          modal: true,
          detail:
            'Sends 2 more requests with the project-overview excerpts SADS prepares for Project Understanding (redacted, from selected files only): one reduced to about 10% and one at normal size. Responses are discarded.',
        },
        SEND_EXCERPTS_CHOICE,
      );
      if (more === SEND_EXCERPTS_CHOICE) {
        try {
          const project = await deps.resolveProject();
          const { limits, warnings } = deps.readLimits();
          const pack = await deps.ui.withProgress({ location: vscode.ProgressLocation.Notification, title: 'SADS: Preparing context…', cancellable: true }, async (progress, token) => {
            const analysis = await deps.analysis.analyze(project.rootPath, { cancellation: token, onProgress: (message) => progress.report({ message }) });
            return prepareContextPack({ project, analysis, limits, warnings, cancellation: token });
          });
          if (pack.excerpts.some((e) => (e.stages as readonly string[]).includes('overview'))) {
            tests.push(...(await run('SADS: Gemini diagnostics (project context)', (d) => runContextDiagnostics(d, pack, preferredSchemaForm(tests)))));
          }
        } catch (error) {
          void deps.ui.showErrorMessage(`SADS: ${error instanceof AiError ? error.message : error instanceof Error ? error.message : 'The context test failed.'}`);
        }
        report = show();
      }
    }
    void deps.ui.showInformationMessage(`SADS Gemini diagnostics finished: ${report.conclusion[0] ?? 'see the output.'}`);
    return report;
  };
}

export function registerDiagnoseGeminiCommand(context: Pick<vscode.ExtensionContext, 'subscriptions'>, deps: Omit<DiagnoseDeps, 'isTrusted' | 'ui' | 'output'>): void {
  const output = vscode.window.createOutputChannel('SADS Gemini Diagnostics');
  context.subscriptions.push(output);
  const command = createDiagnoseGeminiCommand({ ...deps, isTrusted: () => vscode.workspace.isTrusted, ui: vscode.window, output });
  context.subscriptions.push(vscode.commands.registerCommand(DIAGNOSE_GEMINI_COMMAND, command));
}
