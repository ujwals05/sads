import type { z } from 'zod';

import { AI_CONFIG_BOUNDS, modelIdProblem, type AiConfig, type AiConfigResult } from './config';
import type { AiCredentialStore } from './credentials';
import { AiError, aiErrorDiagnostics, toAiError } from './errors';
import type { AiProviderRegistry } from './registry';
import type { AiMessage, AiProvider, AiProviderId, AiUsage } from './types';

/**
 * Shared structured-generation boundary for SADS features (Project
 * Understanding stages and later features). It reuses the existing pieces:
 * provider selection from `sads.ai.provider`, the model from `sads.ai.model`,
 * the key from SecretStorage, the privacy notice, and the provider adapter
 * (with its timeout, cancellation and error normalization). It adds typed
 * output: the provider's JSON-Schema dialect is generated from a Zod schema
 * and every response is validated with that Zod schema.
 *
 * Features never touch provider SDKs, keys or JSON Schema directly. The key
 * never leaves this class; logs contain only safe metadata and diagnostics.
 */

export interface StructuredOutputSpec<T> {
  /** 1-64 letters, digits, "_" or "-" (also used in logs). */
  name: string;
  description?: string;
  /** Root must be an object schema. The response is parsed with it. */
  schema: z.ZodType<T>;
}

export interface StructuredGenerationRequest<T> {
  output: StructuredOutputSpec<T>;
  instructions?: string;
  input: readonly AiMessage[];
  /** Overrides the model saved in AI Settings (validated). */
  model?: string;
  /**
   * "compact": send the provider's simplified schema form (fewer decoder
   * states; see `GeminiSchemaOptions.compact`). The response is validated
   * with the full Zod schema either way.
   */
  schemaForm?: 'standard' | 'compact';
}

export interface StructuredCallOptions {
  signal?: AbortSignal;
  /** Defaults to `sads.ai.requestTimeoutSeconds`. 1 ms .. 600 s. */
  timeoutMs?: number;
  /** Defaults to `sads.ai.maxOutputTokens`. 1 .. 32768 (may exceed the setting, e.g. for long structured outputs). */
  maxOutputTokens?: number;
}

export interface StructuredGenerationResult<T> {
  data: T;
  provider: AiProviderId;
  /** Model reported by the provider (may be more specific than the requested one). */
  model: string;
  usage?: AiUsage;
  responseId?: string;
  finishReason?: string;
  elapsedMs?: number;
  /** Characters sent (instructions + messages + schema) and of the schema alone. */
  requestCharacters?: number;
  schemaCharacters?: number;
}

export interface AiServiceDeps {
  credentials: Pick<AiCredentialStore, 'requireApiKey'>;
  registry: AiProviderRegistry;
  readConfig: () => AiConfigResult;
  /** The model saved in AI Settings (`sads.ai.model`). */
  readModel: () => { model?: string };
  /**
   * Shows the provider privacy notice if needed; false = declined (nothing
   * is sent). Omit only in contexts that already handled consent.
   */
  ensureDisclosure?: (provider: AiProviderId) => Promise<boolean>;
  /** Safe one-line log (no prompts, responses or keys). */
  log?: (line: string) => void;
}

/** What the service resolved for a request. Never contains the key. */
export interface ResolvedAiTarget {
  providerId: AiProviderId;
  providerName: string;
  model: string;
  config: AiConfig;
}

const OUTPUT_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TIMEOUT_MS = AI_CONFIG_BOUNDS.requestTimeoutSeconds.max * 1000;
const MAX_OUTPUT_TOKENS = AI_CONFIG_BOUNDS.maxOutputTokens.max;
const ISSUE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;
const ISSUE_CODE = /^[a-z_]{1,40}$/;

/**
 * Zod issues as safe "path:code" strings. Keys that are not plain
 * identifiers (they may come from the model) become "?"; messages and
 * received values are never included.
 */
export function summarizeIssues(issues: readonly z.core.$ZodIssue[], max = 10): string[] {
  return issues.slice(0, max).map((issue) => {
    let path = '';
    for (const segment of issue.path) {
      if (typeof segment === 'number') {
        path += `[${segment}]`;
      } else {
        const key = typeof segment === 'string' && ISSUE_KEY.test(segment) ? segment : '?';
        path += path ? `.${key}` : key;
      }
    }
    const code = ISSUE_CODE.test(issue.code) ? issue.code : 'invalid';
    return `${path.slice(0, 160)}:${code}`;
  });
}

function checkOptions(options: StructuredCallOptions, config: AiConfig): { timeoutMs: number; maxOutputTokens: number } {
  const timeoutMs = options.timeoutMs ?? config.requestTimeoutMs;
  const maxOutputTokens = options.maxOutputTokens ?? config.maxOutputTokens;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new AiError('invalid-request', `The AI timeout must be between 1 ms and ${MAX_TIMEOUT_MS / 1000} s.`);
  }
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MAX_OUTPUT_TOKENS) {
    throw new AiError('invalid-request', `The output-token limit must be between 1 and ${MAX_OUTPUT_TOKENS}.`);
  }
  return { timeoutMs, maxOutputTokens };
}

export class AiService {
  /** JSON Schema per (provider, Zod schema), so contracts are converted once. */
  private readonly schemaCache = new Map<string, WeakMap<z.ZodType, Readonly<Record<string, unknown>>>>();

  constructor(private readonly deps: AiServiceDeps) {}

  /**
   * The provider and model a request would use, without touching the key.
   * Throws `provider-unavailable` / `invalid-request` when not usable.
   */
  resolveTarget(modelOverride?: string): ResolvedAiTarget {
    const { config } = this.deps.readConfig();
    const descriptor = this.deps.registry.get(config.provider);
    if (!descriptor?.create) {
      throw new AiError('provider-unavailable', undefined, { provider: config.provider });
    }
    const override = modelOverride?.trim();
    if (override !== undefined && override !== '' && modelIdProblem(override) !== null) {
      throw new AiError('invalid-request', 'Enter a valid model ID.', { provider: config.provider });
    }
    const model = override || this.deps.readModel().model;
    if (!model) {
      throw new AiError('invalid-request', `Choose a ${descriptor.displayName} model in AI Settings first.`, { provider: config.provider });
    }
    return { providerId: config.provider, providerName: descriptor.displayName, model, config };
  }

  private jsonSchemaFor(providerId: AiProviderId, schema: z.ZodType, compact = false): Readonly<Record<string, unknown>> {
    const descriptor = this.deps.registry.get(providerId);
    if (!descriptor?.structuredOutput) {
      throw new AiError('provider-unavailable', 'This AI provider does not support structured output.', { provider: providerId });
    }
    const cacheKey = `${providerId}:${compact ? 'compact' : 'standard'}`;
    let cache = this.schemaCache.get(cacheKey);
    if (!cache) {
      cache = new WeakMap();
      this.schemaCache.set(cacheKey, cache);
    }
    let converted = cache.get(schema);
    if (!converted) {
      try {
        converted = compact ? descriptor.structuredOutput.toJsonSchema(schema, { compact: true }) : descriptor.structuredOutput.toJsonSchema(schema);
      } catch {
        // A SADS programming error (unsupported contract), never caused by user data.
        throw new AiError('invalid-request', 'SADS built an output schema this AI provider cannot use.', { provider: providerId });
      }
      cache.set(schema, converted);
    }
    return converted;
  }

  /**
   * Generate output matching `request.output.schema`. Order of checks: cancellation,
   * options, provider/model, schema conversion (all local), then the key and the
   * privacy notice, and only then the provider call.
   */
  async generateStructured<T>(request: StructuredGenerationRequest<T>, options: StructuredCallOptions = {}): Promise<StructuredGenerationResult<T>> {
    const name = request.output.name;
    if (!OUTPUT_NAME.test(name)) {
      throw new AiError('invalid-request', 'The output schema name must be 1-64 letters, digits, "_" or "-".');
    }
    let target: ResolvedAiTarget | undefined;
    try {
      if (options.signal?.aborted) {
        throw new AiError('cancelled');
      }
      target = this.resolveTarget(request.model);
      const { timeoutMs, maxOutputTokens } = checkOptions(options, target.config);
      const jsonSchema = this.jsonSchemaFor(target.providerId, request.output.schema, request.schemaForm === 'compact');

      const apiKey = await this.deps.credentials.requireApiKey(target.providerId);
      if (this.deps.ensureDisclosure && !(await this.deps.ensureDisclosure(target.providerId))) {
        throw new AiError('cancelled', 'Request cancelled: the privacy notice was not accepted. Nothing was sent.', { provider: target.providerId });
      }
      if (options.signal?.aborted) {
        throw new AiError('cancelled', undefined, { provider: target.providerId });
      }
      const provider: AiProvider = this.deps.registry.createProvider(target.providerId, apiKey);

      // The provider calls `validate` on the parsed JSON; keep Zod's typed
      // output (and the issues of the last failure) from that same parse.
      let parsed: { value: T } | undefined;
      let issues: string[] | undefined;
      const result = await provider.generate(
        {
          model: target.model,
          instructions: request.instructions,
          input: request.input,
          output: {
            name,
            description: request.output.description,
            schema: jsonSchema,
            validate: (value) => {
              const outcome = request.output.schema.safeParse(value);
              if (outcome.success) {
                parsed = { value: outcome.data };
                return true;
              }
              issues = summarizeIssues(outcome.error.issues);
              return false;
            },
          },
        },
        { signal: options.signal, timeoutMs, maxOutputTokens, maxInputCharacters: target.config.maxInputCharacters },
      ).catch((error: unknown) => {
        const normalized = toAiError(error, { provider: target!.providerId });
        throw normalized.reason === 'schema-validation' && issues ? normalized.withDiagnostics({ validationIssues: issues }) : normalized;
      });

      if (!parsed) {
        // Defensive: a provider that did not run `validate`.
        const outcome = request.output.schema.safeParse(result.parsed);
        if (!outcome.success) {
          throw new AiError('invalid-response', undefined, {
            provider: target.providerId,
            reason: 'schema-validation',
            model: target.model,
            validationIssues: summarizeIssues(outcome.error.issues),
          });
        }
        parsed = { value: outcome.data };
      }
      this.deps.log?.(
        `Structured output "${name}": provider=${target.providerId}, model=${result.model}, elapsed=${((result.elapsedMs ?? 0) / 1000).toFixed(1)} s, tokens=${result.usage?.totalTokens ?? 'n/a'}, finish=${result.finishReason ?? 'n/a'}, requestChars=${result.requestCharacters ?? 'n/a'}, schemaChars=${result.schemaCharacters ?? 'n/a'}${request.schemaForm === 'compact' ? ', schema=compact' : ''}`,
      );
      return {
        data: parsed.value,
        provider: result.provider,
        model: result.model,
        usage: result.usage,
        responseId: result.responseId,
        finishReason: result.finishReason,
        elapsedMs: result.elapsedMs,
        requestCharacters: result.requestCharacters,
        schemaCharacters: result.schemaCharacters,
      };
    } catch (error) {
      const normalized = toAiError(error, target ? { provider: target.providerId } : {});
      this.deps.log?.(`Structured output "${name}"${request.schemaForm === 'compact' ? ' (compact schema)' : ''} failed: ${aiErrorDiagnostics(normalized)}`);
      throw normalized;
    }
  }
}
