import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import { AiError, aiErrorDiagnostics, toAiError, type AiErrorCode } from '../../ai/errors';
import type { AiService, ResolvedAiTarget } from '../../ai/service';
import {
  CONTRACT_VERSION,
  CONFIDENCE_RANK,
  ProjectUnderstandingResult,
  STAGE_ORDER,
  aiClaimVerdicts,
  aiFeaturesOutput,
  aiModulesOutput,
  aiProjectOverview,
  aiTechnicalRelationships,
  aiWorkflowsOutput,
  normalizeScope,
  type ContextPack,
  type FeatureUnderstanding,
  type ModuleUnderstanding,
  type NormalizedScope,
  type ProjectOverview,
  type SourceExcerpt,
  type StageAttempt,
  type StageId,
  type StageStatus,
  type TechnicalRelationships,
  type ValidationReport,
  type WorkflowUnderstanding,
} from '../contracts';
import { verifyContextPack } from '../context/prepare';
import { redactSource } from '../context/redaction';
import { ClaimLedger, clip } from './claims';
import { PROMPT_VERSION, buildStagePrompt, type StagePrompt } from './prompts';
import {
  featureFindings,
  moduleFindings,
  overviewFindings,
  storeFeatures,
  storeModules,
  storeOverview,
  storeRelationships,
  storeWorkflows,
  workflowFindings,
} from './stages';

export const STAGE_LABELS: Record<StageId, string> = {
  overview: 'Project overview',
  modules: 'Module understanding',
  features: 'Feature understanding',
  workflows: 'Workflow understanding',
  relationships: 'Module and component relationships',
  validation: 'Validation and knowledge gaps',
};

/** Attempts per stage (one retry for transient or invalid responses). */
export const MAX_ATTEMPTS_PER_STAGE = 2;
/** Module IDs supplied to one request (keeps schemas and prompts bounded). */
export const MAX_MODULES_PER_REQUEST = 40;
/** Claims reviewed by the validation stage. */
export const MAX_CLAIMS_TO_VALIDATE = 60;
/** Longest provider-requested wait that is honoured before a retry. */
export const MAX_RETRY_WAIT_MS = 30_000;
/** Minimum output tokens per stage (thinking models spend tokens before answering). */
const STAGE_MIN_OUTPUT_TOKENS: Record<StageId, number> = {
  overview: 8_192,
  modules: 16_384,
  features: 16_384,
  workflows: 16_384,
  relationships: 16_384,
  validation: 8_192,
};
const MAX_OUTPUT_TOKENS = 32_768;

/** Errors that would fail every later stage the same way: stop the run. */
const FATAL_CODES: ReadonlySet<AiErrorCode> = new Set([
  'not-configured',
  'invalid-credential',
  'credential-storage',
  'authentication',
  'permission',
  'model-unavailable',
  'quota',
  'provider-unavailable',
  'invalid-configuration',
]);

export type UnderstandingErrorCode = 'invalid-context' | 'empty-context' | 'internal';

export class UnderstandingError extends Error {
  constructor(
    readonly code: UnderstandingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'UnderstandingError';
  }
}

export interface StageProgress {
  stage: StageId;
  /** 1-based. */
  index: number;
  total: number;
  label: string;
  attempt: number;
}

export interface UnderstandingDeps {
  ai: Pick<AiService, 'generateStructured' | 'resolveTarget'>;
  extensionVersion: string;
  now?: () => number;
  newRunId?: () => string;
  /** Cancellable wait before a retry. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onProgress?: (progress: StageProgress) => void;
  /** Safe one-line log (no prompts, responses or keys). */
  log?: (line: string) => void;
}

export interface UnderstandingOptions {
  signal?: AbortSignal;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiError('cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AiError('cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type StageError = NonNullable<ProjectUnderstandingResult['stages']['overview']['error']>;
type Usage = { inputTokens: number; outputTokens: number; totalTokens: number };

interface StageRecord {
  stage: StageId;
  status: StageStatus;
  error: StageError | null;
  attempts: number;
  excerptIdsSent: string[];
  usage: Usage | null;
  elapsedMs: number;
  attemptLog: StageAttempt[];
}

function stageError(error: AiError): StageError {
  return {
    code: clip(error.code, 40),
    reason: error.reason ? clip(error.reason, 40) : null,
    message: clip(error.message, 500),
    diagnostics: clip(aiErrorDiagnostics(error), 600),
  };
}

function localError(code: string, message: string, diagnostics: string): StageError {
  return { code, reason: null, message: clip(message, 500), diagnostics: clip(diagnostics, 600) };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

/** Fields holding IDs or enum values (validated by Zod; never redacted). */
const STRUCTURAL_KEY = /(^id$|Id$|Ids$|^order$|^kind$|^method$|^status$|^category$|^storage$|^mechanism$|^verdict$|^confidence$|^to$)/;

/**
 * Model text is untrusted: redact secret-like values in every free-text
 * field before it is stored, shown or passed to a later stage.
 */
export function redactModelOutput<T>(value: T): { value: T; redactions: number } {
  let redactions = 0;
  const walk = (node: unknown, key: string): unknown => {
    if (typeof node === 'string') {
      if (STRUCTURAL_KEY.test(key)) {
        return node;
      }
      const r = redactSource(node, '');
      redactions += r.excluded ? Math.max(1, r.total) : r.total;
      return r.excluded ? '[REDACTED]' : r.text;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, key));
    }
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, k)]));
    }
    return node;
  };
  const out = walk(value, '') as T;
  return { value: out, redactions };
}

/**
 * Run the six Project Understanding stages on a verified context pack.
 *
 * Only excerpts from the pack are sent (never other files), each request
 * goes through the shared AiService (key, privacy notice, timeout,
 * cancellation, Zod validation), and every response is checked again by
 * SADS before it is stored or passed to the next stage. Results stay in
 * memory. Throws `UnderstandingError` before any request when the pack is
 * invalid or empty, and `AiError` when no provider/model is configured.
 */
export async function runProjectUnderstanding(pack: ContextPack, deps: UnderstandingDeps, options: UnderstandingOptions = {}): Promise<ProjectUnderstandingResult> {
  const verification = verifyContextPack(pack);
  if (!verification.ok) {
    throw new UnderstandingError('invalid-context', `The prepared context failed verification and was not used (${verification.problems.slice(0, 2).join('; ')}).`);
  }
  if (pack.excerpts.length === 0) {
    throw new UnderstandingError('empty-context', 'The prepared context contains no excerpts, so there is nothing to analyse. Nothing was sent.');
  }
  const target: ResolvedAiTarget = deps.ai.resolveTarget();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const signal = options.signal;
  const startedAt = now();
  const maxRequests = pack.budget.limits.maxAiRequests;
  const ledger = new ClaimLedger(pack);
  const warnings: string[] = [];
  const records = new Map<StageId, StageRecord>();
  const sentExcerpts = new Map<string, SourceExcerpt>();
  let requests = 0;
  /** Source excerpt characters transmitted (every request, retries included). */
  let charactersSent = 0;
  let requestCharactersSent = 0;
  const characterBudget = pack.budget.limits.maxTotalCharacters;
  let responseModel: string | null = null;
  let halted: 'fatal' | 'cancelled' | null = null;
  /** Set once Gemini rejected a full schema in this run: later stages start with the compact form. */
  let preferCompact = false;

  // Excerpts in relevance order (candidate score), for prompts and the size guard.
  const score = new Map(pack.candidates.map((c) => [c.path, c.score]));
  const byRelevance = (a: SourceExcerpt, b: SourceExcerpt) => (score.get(b.path) ?? 0) - (score.get(a.path) ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const stageExcerpts = (stage: StageId) => pack.excerpts.filter((e) => (e.stages as readonly string[]).includes(stage)).sort(byRelevance);
  const relevantModules = [...new Set([...pack.selectedModules.map((m) => m.moduleId), ...pack.architecture.modules.map((m) => m.id)])].slice(0, MAX_MODULES_PER_REQUEST);

  interface AiStage<T, R> {
    stage: StageId;
    excerpts: SourceExcerpt[];
    moduleIds: readonly string[];
    featureIds?: readonly string[];
    claimIds?: readonly string[];
    findings: unknown;
    extra?: string;
    schema: (scope: NormalizedScope) => z.ZodType<T>;
    store: (value: T, sent: ReadonlySet<string>, prompt: StagePrompt) => R;
  }

  const notRun = (stage: StageId): StageRecord => ({ stage, status: 'not-run', error: null, attempts: 0, excerptIdsSent: [], usage: null, elapsedMs: 0, attemptLog: [] });

  /**
   * Source characters this stage may send: its per-stage limit, and an even
   * share of what is left of the run budget (one share is kept in reserve
   * for retries), so the run total never exceeds "maxTotalCharacters".
   */
  const stageAllowance = (stage: StageId) => {
    const stagesLeft = STAGE_ORDER.length - STAGE_ORDER.indexOf(stage);
    const remaining = Math.max(0, characterBudget - charactersSent);
    return Math.min(pack.budget.limits.maxCharactersPerStage, Math.floor(remaining / (stagesLeft + 1)));
  };
  const withinAllowance = (excerpts: readonly SourceExcerpt[], allowance: number) => {
    const kept: SourceExcerpt[] = [];
    let used = 0;
    for (const e of excerpts) {
      if (used + e.content.length <= allowance) {
        kept.push(e);
        used += e.content.length;
      }
    }
    return kept;
  };

  async function runAiStage<T, R>(spec: AiStage<T, R>): Promise<R | null> {
    const { stage } = spec;
    const index = STAGE_ORDER.indexOf(stage) + 1;
    const started = now();
    const record: StageRecord = { ...notRun(stage) };
    records.set(stage, record);
    const finish = () => {
      record.elapsedMs = Math.max(0, now() - started);
      deps.log?.(`Project understanding stage ${index}/6 ${stage}: ${record.status}, attempts=${record.attempts}${record.error ? `, ${record.error.diagnostics}` : ''}`);
    };
    if (halted) {
      return null;
    }
    if (spec.excerpts.length === 0) {
      record.status = 'skipped';
      warnings.push(`${STAGE_LABELS[stage]} was skipped: the context has no excerpts for it.`);
      finish();
      return null;
    }

    const allowance = stageAllowance(stage);
    const allowed = withinAllowance(spec.excerpts, allowance);
    if (allowed.length === 0) {
      record.status = 'failed';
      record.error = localError(
        'context-budget',
        `The run's source character budget (${characterBudget.toLocaleString('en-US')}, setting "sads.understanding.maxTotalCharacters") has no room left for this stage. Nothing was sent.`,
        `category=context-budget, origin=sads, sent=${charactersSent}, budget=${characterBudget}`,
      );
      finish();
      return null;
    }
    if (allowed.length < spec.excerpts.length) {
      warnings.push(`${STAGE_LABELS[stage]}: ${spec.excerpts.length - allowed.length} lower-ranked excerpt(s) were left out to keep the run within its character budget.`);
    }
    const prompt = buildStagePrompt({ stage, pack, moduleIds: spec.moduleIds, excerpts: allowed, findings: spec.findings, extra: spec.extra, maxInputCharacters: target.config.maxInputCharacters });
    if (prompt.extraRedactions > 0) {
      warnings.push(`${prompt.extraRedactions} secret-like value(s) were removed from the ${stage} request summary.`);
    }
    if (prompt.excerpts.length === 0) {
      record.status = 'failed';
      record.error = localError('input-too-large', 'The request would exceed the AI input limit (setting "sads.ai.maxInputCharacters"). Nothing was sent.', 'category=input-too-large, origin=sads');
      finish();
      return null;
    }
    if (prompt.dropped > 0) {
      warnings.push(`${STAGE_LABELS[stage]}: ${prompt.dropped} excerpt(s) were left out to stay within the AI input limit.`);
    }
    let scope: NormalizedScope;
    let schema: z.ZodType<T>;
    try {
      scope = normalizeScope({ excerptIds: prompt.excerpts.map((e) => e.id), moduleIds: spec.moduleIds, featureIds: spec.featureIds, claimIds: spec.claimIds });
      schema = spec.schema(scope);
    } catch {
      record.status = 'failed';
      record.error = localError('invalid-request', 'SADS could not build the output contract for this stage. Nothing was sent.', 'category=invalid-request, origin=contract');
      finish();
      return null;
    }
    const sent = new Set(scope.excerptIds);
    const excerptCharacters = prompt.excerpts.reduce((sum, e) => sum + e.content.length, 0);
    let tokens = Math.min(MAX_OUTPUT_TOKENS, Math.max(target.config.maxOutputTokens, STAGE_MIN_OUTPUT_TOKENS[stage]));
    let schemaForm: 'standard' | 'compact' = preferCompact ? 'compact' : 'standard';
    let attemptLimit = MAX_ATTEMPTS_PER_STAGE;
    const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    for (;;) {
      if (signal?.aborted) {
        record.status = 'cancelled';
        record.error = stageError(new AiError('cancelled'));
        halted = 'cancelled';
        break;
      }
      if (requests >= maxRequests) {
        record.status = 'failed';
        record.error = localError('request-limit', `The AI request limit for one run (${maxRequests}, setting "sads.understanding.maxAiRequests") was reached.`, `category=request-limit, limit=${maxRequests}`);
        break;
      }
      if (charactersSent + excerptCharacters > characterBudget) {
        record.status = 'failed';
        record.error = localError(
          'context-budget',
          `Sending this request again would exceed the run's source character budget (${characterBudget.toLocaleString('en-US')}, setting "sads.understanding.maxTotalCharacters").`,
          `category=context-budget, origin=sads, sent=${charactersSent}, request=${excerptCharacters}, budget=${characterBudget}`,
        );
        break;
      }
      record.attempts++;
      requests++;
      record.excerptIdsSent = [...scope.excerptIds];
      deps.onProgress?.({ stage, index, total: STAGE_ORDER.length, label: STAGE_LABELS[stage], attempt: record.attempts });
      const attemptStarted = now();
      const logAttempt = (entry: Omit<StageAttempt, 'attempt' | 'schemaForm' | 'excerptCharacters' | 'estimatedInputTokens' | 'durationMs'>, transmitted: boolean) => {
        const a: StageAttempt = {
          attempt: record.attempts,
          schemaForm,
          ...entry,
          excerptCharacters: transmitted ? excerptCharacters : 0,
          estimatedInputTokens: Math.ceil(entry.requestCharacters / 4),
          durationMs: Math.max(0, now() - attemptStarted),
        };
        record.attemptLog.push(a);
        if (transmitted) {
          charactersSent += excerptCharacters;
          requestCharactersSent += entry.requestCharacters;
          for (const e of prompt.excerpts) {
            sentExcerpts.set(e.id, e);
          }
        }
        deps.log?.(
          `Project understanding stage ${index}/6 ${stage} attempt ${a.attempt}: ${a.outcome}${a.httpStatus ? `, http=${a.httpStatus}` : ''}${a.providerStatus ? `, google=${a.providerStatus}` : ''}${a.reason ? `, reason=${a.reason}` : ''}, schema=${a.schemaForm}, requestChars=${a.requestCharacters}, schemaChars=${a.schemaCharacters}, estInputTokens=${a.estimatedInputTokens}, excerptChars=${a.excerptCharacters}, model=${a.model ?? 'n/a'}, finish=${a.finishReason ?? 'n/a'}, duration=${(a.durationMs / 1000).toFixed(1)} s${a.providerMessage ? `, providerMessage="${a.providerMessage.replace(/"/g, "'")}"` : ''}`,
        );
      };
      try {
        const result = await deps.ai.generateStructured(
          {
            output: { name: `sads_${stage}`, description: STAGE_LABELS[stage], schema },
            instructions: prompt.instructions,
            input: [{ role: 'user', content: prompt.message }],
            ...(schemaForm === 'compact' ? { schemaForm } : {}),
          },
          { signal, timeoutMs: target.config.requestTimeoutMs, maxOutputTokens: tokens },
        );
        logAttempt(
          {
            outcome: 'ok',
            reason: null,
            httpStatus: null,
            providerStatus: null,
            providerMessage: null,
            model: result.model ? clip(result.model, 128) : null,
            finishReason: result.finishReason ? clip(result.finishReason, 48) : null,
            requestCharacters: result.requestCharacters ?? prompt.instructions.length + prompt.message.length,
            schemaCharacters: result.schemaCharacters ?? 0,
          },
          true,
        );
        if (result.usage) {
          usage.inputTokens += result.usage.inputTokens;
          usage.outputTokens += result.usage.outputTokens;
          usage.totalTokens += result.usage.totalTokens;
        }
        record.usage = usage;
        responseModel = responseModel ?? result.model;
        // Zod already validated the shape; SADS's own checks run while storing.
        const clean = redactModelOutput(result.data);
        if (clean.redactions > 0) {
          warnings.push(`${STAGE_LABELS[stage]}: ${clean.redactions} secret-like value(s) in the AI response were redacted.`);
        }
        const stored = spec.store(clean.value, sent, prompt);
        if (schemaForm === 'compact' && !preferCompact) {
          // Evidence from this run: the full schema was rejected and the compact one works.
          preferCompact = true;
          warnings.push('Later stages use the compact output schema because Gemini rejected the full one.');
        }
        record.status = 'succeeded';
        record.error = null;
        finish();
        return stored;
      } catch (thrown) {
        if (thrown instanceof UnderstandingError) {
          throw thrown;
        }
        const error = toAiError(thrown);
        logAttempt(
          {
            outcome: clip(error.code, 40),
            reason: error.reason ? clip(error.reason, 40) : null,
            httpStatus: error.status !== undefined && error.status >= 100 && error.status <= 599 ? error.status : null,
            providerStatus: error.providerStatus ? clip(error.providerStatus, 48) : null,
            providerMessage: error.providerMessage ? clip(error.providerMessage, 300) : null,
            model: error.model ? clip(error.model, 128) : clip(target.model, 128),
            finishReason: error.finishReason ? clip(error.finishReason, 48) : null,
            requestCharacters: error.requestCharacters ?? prompt.instructions.length + prompt.message.length,
            schemaCharacters: error.schemaCharacters ?? 0,
          },
          wasTransmitted(error),
        );
        record.error = stageError(error);
        record.usage = usage.totalTokens > 0 ? usage : null;
        if (error.code === 'cancelled' || signal?.aborted) {
          record.status = 'cancelled';
          record.error = stageError(error.code === 'cancelled' ? error : new AiError('cancelled'));
          halted = 'cancelled';
          break;
        }
        if (FATAL_CODES.has(error.code)) {
          record.status = 'failed';
          halted = 'fatal';
          warnings.push(`The run stopped after ${STAGE_LABELS[stage]}: ${error.message}`);
          break;
        }
        if (error.code === 'invalid-request' && error.status !== undefined) {
          // The provider refused the request itself (HTTP 4xx). Never resend it unchanged.
          if (schemaForm === 'standard') {
            // Most often a schema Gemini cannot compile (too many states). Try
            // the compact schema once; responses are still validated with the full Zod schema.
            schemaForm = 'compact';
            attemptLimit = record.attempts + 1;
            warnings.push(`${STAGE_LABELS[stage]}: ${error.reason === 'schema-rejected' ? 'Gemini rejected the full output schema' : 'Gemini rejected the request'}; retrying once with the compact schema.`);
            continue;
          }
          record.status = 'failed';
          halted = 'fatal';
          warnings.push(`The run stopped after ${STAGE_LABELS[stage]}: Gemini rejected the request even with the compact schema, so later stages would fail the same way. ${error.message}`);
          break;
        }
        const wait = retryWait(error);
        if (record.attempts < attemptLimit && wait !== null && requests < maxRequests) {
          if (error.reason === 'incomplete-max-output-tokens') {
            tokens = Math.min(MAX_OUTPUT_TOKENS, tokens * 2);
          }
          try {
            await sleep(wait, signal);
          } catch {
            record.status = 'cancelled';
            record.error = stageError(new AiError('cancelled'));
            halted = 'cancelled';
            break;
          }
          continue;
        }
        record.status = 'failed';
        break;
      }
    }
    finish();
    return null;
  }

  /** False only for failures raised locally before anything left the machine. */
  function wasTransmitted(error: AiError): boolean {
    if (error.status !== undefined) {
      return true;
    }
    return !['input-too-large', 'invalid-request', 'not-configured', 'invalid-credential', 'credential-storage', 'invalid-configuration', 'provider-unavailable'].includes(error.code);
  }

  function retryWait(error: AiError): number | null {
    switch (error.code) {
      case 'rate-limit':
        if (error.retryAfterMs === undefined) {
          return 5_000;
        }
        return error.retryAfterMs <= MAX_RETRY_WAIT_MS ? error.retryAfterMs : null;
      case 'server':
      case 'network':
        return 2_000;
      case 'invalid-response':
        if (error.reason === 'prompt-blocked' || error.reason === 'safety-blocked') {
          return null;
        }
        if (error.reason === 'incomplete-max-output-tokens') {
          return 0;
        }
        return 0;
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------- stages
  const overview = await runAiStage<z.infer<ReturnType<typeof aiProjectOverview>>, ProjectOverview>({
    stage: 'overview',
    excerpts: stageExcerpts('overview'),
    moduleIds: relevantModules,
    findings: null,
    schema: aiProjectOverview,
    store: (value, sent) => storeOverview(value, ledger, sent),
  });

  const moduleStageExcerpts = stageExcerpts('modules');
  const modulesWithExcerpts = new Set(moduleStageExcerpts.map((e) => e.moduleId).filter((m): m is string => m !== null));
  const moduleStageIds = relevantModules.filter((m) => modulesWithExcerpts.has(m));
  const modules = await runAiStage<z.infer<ReturnType<typeof aiModulesOutput>>, ModuleUnderstanding[]>({
    stage: 'modules',
    excerpts: moduleStageIds.length > 0 ? moduleStageExcerpts : [],
    moduleIds: moduleStageIds,
    findings: overview ? { overview: overviewFindings(overview) } : null,
    extra: `Describe these module IDs: ${moduleStageIds.join(', ')}`,
    schema: aiModulesOutput,
    store: (value, sent) => storeModules(value, ledger, sent, pack),
  });

  const features = await runAiStage<z.infer<ReturnType<typeof aiFeaturesOutput>>, FeatureUnderstanding[]>({
    stage: 'features',
    excerpts: stageExcerpts('features'),
    moduleIds: relevantModules,
    findings: { overview: overview ? overviewFindings(overview) : null, modules: modules ? moduleFindings(modules) : [] },
    schema: aiFeaturesOutput,
    store: (value, sent) => storeFeatures(value, ledger, sent),
  });

  const featureIds = (features ?? []).map((f) => f.id);
  const workflows = await runAiStage<z.infer<ReturnType<typeof aiWorkflowsOutput>>, WorkflowUnderstanding[]>({
    stage: 'workflows',
    excerpts: stageExcerpts('workflows'),
    moduleIds: relevantModules,
    featureIds,
    findings: { overview: overview ? overviewFindings(overview) : null, features: features ? featureFindings(features) : [] },
    extra: featureIds.length > 0 ? `Feature IDs you may link: ${featureIds.join(', ')}` : 'No features were identified; leave featureIds empty.',
    schema: aiWorkflowsOutput,
    store: (value, sent) => storeWorkflows(value, ledger, sent),
  });

  const relationships = await runAiStage<z.infer<ReturnType<typeof aiTechnicalRelationships>>, TechnicalRelationships>({
    stage: 'relationships',
    excerpts: stageExcerpts('relationships'),
    moduleIds: relevantModules,
    findings: {
      modules: modules ? moduleFindings(modules) : [],
      features: (features ?? []).map((f) => ({ id: f.id, name: f.name })),
      workflows: workflows ? workflowFindings(workflows) : [],
    },
    schema: aiTechnicalRelationships,
    store: (value, sent, prompt) => storeRelationships(value, ledger, sent, prompt.excerpts),
  });

  // ------------------------------------------------ stage 6: validation
  const validation = await runValidation();

  async function runValidation(): Promise<ValidationReport | null> {
    if (halted === 'cancelled') {
      records.set('validation', notRun('validation'));
      return null;
    }
    const claims = ledger.entries.map((e) => e.claim);
    if (claims.length === 0) {
      records.set('validation', { ...notRun('validation'), status: 'skipped' });
      warnings.push('Validation was skipped: no claims were produced.');
      return null;
    }
    const chosen = [...ledger.entries]
      .map((e, i) => ({ e, i }))
      .sort((a, b) => CONFIDENCE_RANK[b.e.claim.validation.finalConfidence] - CONFIDENCE_RANK[a.e.claim.validation.finalConfidence] || a.i - b.i)
      .slice(0, MAX_CLAIMS_TO_VALIDATE)
      .map(({ e }) => e.claim);
    const byId = new Map(pack.excerpts.map((e) => [e.id, e]));
    const cited: SourceExcerpt[] = [];
    let characters = 0;
    for (const claim of chosen) {
      for (const ev of claim.evidence) {
        const excerpt = ev.excerptId ? byId.get(ev.excerptId) : undefined;
        if (excerpt && ev.verification !== 'invalid' && !cited.includes(excerpt) && characters + excerpt.content.length <= pack.budget.limits.maxCharactersPerStage) {
          cited.push(excerpt);
          characters += excerpt.content.length;
        }
      }
    }
    if (cited.length === 0) {
      cited.push(...stageExcerpts('overview').slice(0, 3));
    }

    let aiOutput: z.infer<ReturnType<typeof aiClaimVerdicts>> | null = null;
    if (!halted) {
      aiOutput = await runAiStage<z.infer<ReturnType<typeof aiClaimVerdicts>>, z.infer<ReturnType<typeof aiClaimVerdicts>>>({
        stage: 'validation',
        excerpts: cited,
        moduleIds: relevantModules,
        claimIds: chosen.map((c) => c.id),
        findings: {
          claims: chosen.map((c) => ({
            claimId: c.id,
            statement: c.statement,
            confidence: c.validation.finalConfidence,
            evidence: c.evidence.map((e) => ({ excerptId: e.excerptId, verification: e.verification })),
          })),
        },
        schema: aiClaimVerdicts,
        store: (value) => value,
      });
    } else {
      records.set('validation', notRun('validation'));
    }
    const record = records.get('validation')!;
    if (record.status === 'cancelled') {
      return null;
    }

    const aiVerdicts: ValidationReport['aiVerdicts'] = [];
    const rejectedClaims: ValidationReport['rejectedClaims'] = [];
    const knowledgeGaps: ValidationReport['knowledgeGaps'] = [];
    if (aiOutput) {
      for (const v of aiOutput.verdicts) {
        if (ledger.applyVerdict(v.claimId, v.verdict, v.reason)) {
          aiVerdicts.push({ claimId: v.claimId, verdict: v.verdict, reason: v.reason, suggestedCorrection: v.suggestedCorrection });
          if (v.verdict === 'contradicted') {
            rejectedClaims.push({ claimId: v.claimId, reason: clip(v.reason, 300) });
          }
        }
      }
      for (const gap of aiOutput.knowledgeGaps) {
        knowledgeGaps.push({ topic: gap.topic, description: gap.description, relatedModuleIds: gap.relatedModuleIds, source: 'ai' });
      }
    } else {
      // Deterministic validation still applies; only the AI review is missing.
      record.status = 'degraded';
      if (record.error) {
        warnings.push(`AI validation did not complete (${record.error.message}); claims were checked deterministically only.`);
      }
      record.error = null;
    }
    knowledgeGaps.push(...deterministicGaps(modules).slice(0, 40 - knowledgeGaps.length));

    const evidence = { verified: 0, partial: 0, unverified: 0, invalid: 0 };
    for (const claim of claims) {
      for (const e of claim.evidence) {
        evidence[e.verification]++;
      }
    }
    const downgraded: ValidationReport['downgradedClaims'] = [];
    for (const claim of claims) {
      const { modelConfidence: from, finalConfidence: to } = claim.validation;
      if (CONFIDENCE_RANK[to] < CONFIDENCE_RANK[from] && from !== 'uncertain' && to !== 'confirmed') {
        downgraded.push({ claimId: claim.id, from, to, reason: clip(claim.validation.notes.join('; ') || 'lowered by validation', 200) });
      }
    }
    return {
      claimsTotal: claims.length,
      claimsCheckedByAi: aiVerdicts.length,
      evidence,
      invalidReferences: ledger.invalidReferences,
      downgradedClaims: downgraded.slice(0, 500),
      rejectedClaims: rejectedClaims.slice(0, 500),
      possibleFabrications: ledger.fabrications.slice(0, 200),
      aiVerdicts: aiVerdicts.slice(0, 200),
      knowledgeGaps,
    };
  }

  function deterministicGaps(described: ModuleUnderstanding[] | null): ValidationReport['knowledgeGaps'] {
    const gaps: ValidationReport['knowledgeGaps'] = [];
    for (const stage of STAGE_ORDER.slice(0, 5)) {
      const r = records.get(stage);
      if (r && r.status !== 'succeeded') {
        gaps.push({
          topic: clip(`${STAGE_LABELS[stage]} incomplete`, 120),
          description: clip(r.status === 'skipped' ? 'The context had no excerpts for this stage.' : `This stage did not produce results (${r.error?.message ?? r.status}).`, 400),
          relatedModuleIds: [],
          source: 'deterministic',
        });
      }
    }
    if (described) {
      const covered = new Set(described.map((m) => m.moduleId));
      const missing = pack.selectedModules.map((m) => m.moduleId).filter((m) => !covered.has(m));
      if (missing.length > 0) {
        gaps.push({ topic: 'Modules without a description', description: clip(`${missing.length} module(s) with excerpts were not described.`, 400), relatedModuleIds: missing.slice(0, 5), source: 'deterministic' });
      }
    }
    if (pack.budget.limitReached) {
      gaps.push({ topic: 'Context limits', description: 'Context limits left some relevant files out; findings may be incomplete.', relatedModuleIds: [], source: 'deterministic' });
    }
    if (pack.scan.truncated || pack.architecture.truncated) {
      gaps.push({ topic: 'Partial analysis', description: 'The scan or architecture analysis reached a limit; parts of the project were not analysed.', relatedModuleIds: [], source: 'deterministic' });
    }
    return gaps;
  }

  // ---------------------------------------------------------------- result
  for (const stage of STAGE_ORDER) {
    if (!records.has(stage)) {
      records.set(stage, notRun(stage));
    }
  }
  const outcome = <S extends StageId, D>(stage: S, data: D | null) => {
    const r = records.get(stage)!;
    const produced = r.status === 'succeeded' || r.status === 'degraded';
    return { stage, status: r.status, data: produced ? data : null, error: r.error, attempts: r.attempts, excerptIdsSent: r.excerptIdsSent, usage: r.usage, elapsedMs: r.elapsedMs, attemptLog: r.attemptLog };
  };
  const stages = {
    overview: outcome('overview', overview),
    modules: outcome('modules', modules),
    features: outcome('features', features),
    workflows: outcome('workflows', workflows),
    relationships: outcome('relationships', relationships),
    validation: outcome('validation', validation),
  };
  const statuses = Object.values(stages).map((s) => s.status);
  const produced = statuses.some((s) => s === 'succeeded' || s === 'degraded');
  const status = statuses.includes('cancelled') ? 'cancelled' : !produced ? 'failed' : statuses.every((s) => s === 'succeeded' || s === 'skipped') ? 'complete' : 'partial';
  const usage = Object.values(stages).reduce(
    (sum, s) => ({ inputTokens: sum.inputTokens + (s.usage?.inputTokens ?? 0), outputTokens: sum.outputTokens + (s.usage?.outputTokens ?? 0) }),
    { inputTokens: 0, outputTokens: 0 },
  );
  const excerptsSent = [...sentExcerpts.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));

  const draft = {
    schemaVersion: CONTRACT_VERSION,
    runId: (deps.newRunId ?? randomUUID)(),
    generatedAt: new Date(now()).toISOString(),
    generator: { extensionVersion: clip(deps.extensionVersion, 40), promptVersion: PROMPT_VERSION, contractVersion: CONTRACT_VERSION },
    provider: { id: target.providerId, model: clip(responseModel ?? target.model, 128) },
    status,
    project: { rootName: pack.project.rootName, identityKey: null },
    deterministic: {
      scan: { filesListed: pack.scan.filesListed, truncated: pack.scan.truncated, scannedAt: pack.scan.scannedAt },
      technologies: pack.technologies,
      architecture: { modules: pack.architecture.modules.length, entryPoints: pack.architecture.entryPoints.length, moduleEdges: pack.architecture.moduleEdges.length, truncated: pack.architecture.truncated },
    },
    stages,
    context: {
      filesRead: pack.audit.filesRead.length,
      filesSent: new Set(excerptsSent.map((e) => e.path)).size,
      charactersSent,
      uniqueCharactersSent: excerptsSent.reduce((sum, e) => sum + e.content.length, 0),
      requestCharactersSent,
      characterBudget,
      redactions: excerptsSent.reduce((sum, e) => sum + e.redactions, 0),
      excerpts: excerptsSent.map(({ content: _content, ...meta }) => meta),
    },
    usage: { requests, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, elapsedMs: Math.max(0, now() - startedAt) },
    warnings: [...new Set(warnings)].slice(0, 60).map((w) => clip(w, 300)),
  };
  const parsed = ProjectUnderstandingResult.safeParse(draft);
  if (!parsed.success) {
    const where = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new UnderstandingError('internal', `The understanding result did not pass its contract (${where}).`);
  }
  deps.log?.(`Project understanding finished: status=${status}, requests=${requests}, claims=${ledger.entries.length}`);
  return deepFreeze(parsed.data);
}
