import { ApiError, type GenerateContentParameters, type GenerateContentResponse } from '@google/genai';

import { AI_REASON_MESSAGES, AiError, MAX_RETRY_AFTER_MS, aiErrorFromStatus, safeProviderMessage, toAiError, type AiErrorReason } from '../../errors';
import type { AiCallOptions, AiRequest, AiResult, AiUsage } from '../../types';

const PROVIDER = 'gemini' as const;

/**
 * Model IDs such as "gemini-…", optionally prefixed with "models/" or
 * "tunedModels/". No other "/" and no ":" (the SDK builds
 * `<model>:generateContent` into the URL path).
 */
const MODEL_ID = /^(?:(?:models|tunedModels)\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SCHEMA_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Candidate finish reasons that mean the output was withheld by a safety/policy filter. */
const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'IMAGE_OTHER',
]);

function invalidResponse(reason: AiErrorReason, finishReason?: string): AiError {
  return new AiError('invalid-response', AI_REASON_MESSAGES[reason], { provider: PROVIDER, reason, finishReason });
}

export function isValidModelId(model: string): boolean {
  return MODEL_ID.test(model) && !model.includes('..');
}

/** Characters of the serialized output schema sent with the request. */
export function requestSchemaCharacters(request: AiRequest): number {
  return request.output ? JSON.stringify(request.output.schema).length : 0;
}

/** Characters counted against `maxInputCharacters`. */
export function requestInputCharacters(request: AiRequest): number {
  let total = request.instructions?.length ?? 0;
  for (const message of request.input) {
    total += message.content.length;
  }
  if (request.output) {
    total += JSON.stringify(request.output.schema).length + (request.output.description?.length ?? 0);
  }
  return total;
}

/**
 * Translate a SADS request into `models.generateContent` parameters.
 * Everything checkable locally is validated first, so invalid requests never
 * leave the machine. Only model-independent fields are set (no temperature,
 * thinking or safety settings).
 */
export function buildGenerateContentRequest(request: AiRequest, options: AiCallOptions): GenerateContentParameters {
  const model = request.model.trim();
  if (!isValidModelId(model)) {
    throw new AiError('invalid-request', 'Enter a valid model ID.', { provider: PROVIDER });
  }
  if (request.input.length === 0 || request.input.every((m) => m.content.trim() === '')) {
    throw new AiError('invalid-request', 'The AI request has no input.', { provider: PROVIDER });
  }
  if (requestInputCharacters(request) > options.maxInputCharacters) {
    throw new AiError('input-too-large', undefined, { provider: PROVIDER });
  }

  const params: GenerateContentParameters = {
    model,
    contents: request.input.map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }],
    })),
    config: {
      maxOutputTokens: Math.max(1, Math.floor(Math.min(request.maxOutputTokens ?? options.maxOutputTokens, options.maxOutputTokens))),
      abortSignal: options.signal,
      httpOptions: { timeout: options.timeoutMs },
    },
  };
  if (request.instructions) {
    params.config!.systemInstruction = request.instructions;
  }

  if (request.output) {
    const { name, schema } = request.output;
    if (!SCHEMA_NAME.test(name)) {
      throw new AiError('invalid-request', 'The output schema name must be 1-64 letters, digits, "_" or "-".', { provider: PROVIDER });
    }
    if (schema.type !== 'object') {
      throw new AiError('invalid-request', 'Structured output schemas must have a root "type": "object".', { provider: PROVIDER });
    }
    // Gemini has no schema-name field; the schema description is passed via the schema itself.
    params.config!.responseMimeType = 'application/json';
    params.config!.responseJsonSchema = request.output.description && schema.description === undefined
      ? { ...schema, description: request.output.description }
      : schema;
  }
  return params;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function mapUsage(usage: GenerateContentResponse['usageMetadata']): AiUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const inputTokens = count(usage.promptTokenCount);
  // Thinking tokens are billed as output.
  const outputTokens = count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount);
  return { inputTokens, outputTokens, totalTokens: count(usage.totalTokenCount) || inputTokens + outputTokens };
}

/**
 * Normalize a generateContent result. Text is assembled from the first
 * candidate's non-thought text parts (the SDK's `.text` getter is not used:
 * it logs warnings). Blocked prompts, safety-filtered or truncated
 * candidates, missing text and invalid structured output become
 * `invalid-response` errors with a specific reason; no response content is
 * copied into errors. Gemini returns no request ID, so none is reported.
 */
export function mapGeminiResponse(response: GenerateContentResponse, request: AiRequest): AiResult {
  if (response.promptFeedback?.blockReason) {
    throw invalidResponse('prompt-blocked', typeof response.promptFeedback.blockReason === 'string' ? response.promptFeedback.blockReason : undefined);
  }
  const candidate = response.candidates?.[0];
  if (!candidate) {
    throw invalidResponse('missing-output');
  }
  const finishReason = typeof candidate.finishReason === 'string' ? candidate.finishReason : undefined;
  if (finishReason && BLOCKED_FINISH_REASONS.has(finishReason)) {
    throw invalidResponse('safety-blocked', finishReason);
  }
  if (finishReason === 'MAX_TOKENS') {
    throw invalidResponse('incomplete-max-output-tokens', finishReason);
  }
  if (finishReason && finishReason !== 'STOP') {
    throw invalidResponse('incomplete-other', finishReason);
  }

  const text = (candidate.content?.parts ?? [])
    .filter((part) => typeof part.text === 'string' && part.thought !== true)
    .map((part) => part.text)
    .join('');
  if (text.trim() === '') {
    throw invalidResponse('missing-output', finishReason);
  }

  const result: AiResult = {
    provider: PROVIDER,
    model: typeof response.modelVersion === 'string' && response.modelVersion ? response.modelVersion : request.model.trim(),
    text,
    usage: mapUsage(response.usageMetadata),
    ...(typeof response.responseId === 'string' && response.responseId ? { responseId: response.responseId.slice(0, 128) } : {}),
    ...(finishReason ? { finishReason } : {}),
  };

  if (request.output) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw invalidResponse('malformed-json', finishReason);
    }
    let valid = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    if (valid && request.output.validate) {
      try {
        valid = request.output.validate(parsed) === true;
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      throw invalidResponse('schema-validation', finishReason);
    }
    result.parsed = parsed;
  }
  return result;
}

interface GoogleErrorBody {
  status?: string;
  message?: string;
  code?: unknown;
  details: Array<Record<string, unknown>>;
}

/**
 * Parse the JSON error body the SDK puts in `ApiError.message`
 * (`JSON.stringify` of Google's error body). Only the status, code, details
 * and the message (after `safeProviderMessage`) are used.
 */
function parseErrorBody(message: string): GoogleErrorBody {
  try {
    const body = JSON.parse(message) as { error?: { status?: unknown; code?: unknown; details?: unknown; message?: unknown } };
    const error = body?.error ?? {};
    return {
      status: typeof error.status === 'string' ? error.status : undefined,
      message: typeof error.message === 'string' ? error.message : undefined,
      code: error.code,
      details: Array.isArray(error.details) ? (error.details.filter((d) => d && typeof d === 'object') as Array<Record<string, unknown>>) : [],
    };
  } catch {
    return { details: [] };
  }
}

/**
 * A 400 about the response schema: a field violation on the schema fields,
 * or Google's schema-complexity message ("...schema produces a constraint
 * that has too many states...").
 */
function isSchemaRejection(body: GoogleErrorBody): boolean {
  if (fieldViolations(body).some((f) => /response_?json_?schema|response_?schema|responseMimeType|response_mime_type/i.test(f))) {
    return true;
  }
  return typeof body.message === 'string' && /response_?json_?schema|response_?schema|too many states|schema .*(nest|complex|constraint|state)|constraint that has/i.test(body.message);
}

function detailReasons(body: GoogleErrorBody): string[] {
  return body.details.map((d) => d.reason).filter((r): r is string => typeof r === 'string');
}

/** True when a 429 reports an exhausted daily/free-tier quota rather than a per-minute limit. */
function isQuotaExhausted(body: GoogleErrorBody): boolean {
  if (body.code === 'quota_exceeded') {
    return true;
  }
  const quotaIds: string[] = [];
  for (const detail of body.details) {
    const violations = Array.isArray(detail.violations) ? detail.violations : [];
    for (const violation of violations) {
      const id = (violation as { quotaId?: unknown })?.quotaId;
      if (typeof id === 'string') {
        quotaIds.push(id);
      }
    }
  }
  return quotaIds.length > 0 && quotaIds.every((id) => /PerDay|per_day|Daily/i.test(id));
}

/** protobuf Duration JSON: "30s", "1.5s", "0.250s". */
const DURATION = /^(\d{1,9})(?:\.(\d{1,9}))?s$/;

function durationMs(value: unknown): number | undefined {
  let ms: number | undefined;
  if (typeof value === 'string') {
    const match = DURATION.exec(value.trim());
    if (match) {
      ms = Number(match[1]) * 1000 + (match[2] ? Number(`0.${match[2]}`) * 1000 : 0);
    }
  } else if (value && typeof value === 'object') {
    // Some clients decode Duration as { seconds, nanos }.
    const { seconds, nanos } = value as { seconds?: unknown; nanos?: unknown };
    const s = typeof seconds === 'string' && /^\d{1,9}$/.test(seconds) ? Number(seconds) : seconds;
    if (typeof s === 'number' && Number.isInteger(s) && s >= 0 && (nanos === undefined || (typeof nanos === 'number' && Number.isInteger(nanos) && nanos >= 0 && nanos < 1e9))) {
      ms = s * 1000 + (typeof nanos === 'number' ? nanos / 1e6 : 0);
    }
  }
  return ms !== undefined && Number.isFinite(ms) && ms >= 0 && ms <= MAX_RETRY_AFTER_MS ? Math.round(ms) : undefined;
}

/**
 * Google's `RetryInfo.retryDelay` (sent with 429 and some 503 responses), in
 * milliseconds. Missing, malformed, negative or absurdly large values yield
 * undefined.
 */
export function retryDelayFromErrorBody(message: string): number | undefined {
  for (const detail of parseErrorBody(message).details) {
    const type = detail['@type'];
    if (typeof type === 'string' && type.endsWith('google.rpc.RetryInfo')) {
      return durationMs(detail.retryDelay);
    }
  }
  return undefined;
}

function fieldViolations(body: GoogleErrorBody): string[] {
  const fields: string[] = [];
  for (const detail of body.details) {
    const violations = Array.isArray(detail.fieldViolations) ? detail.fieldViolations : [];
    for (const violation of violations) {
      const field = (violation as { field?: unknown })?.field;
      if (typeof field === 'string') {
        fields.push(field);
      }
    }
  }
  return fields;
}

/** What the provider knows about the failed attempt (used for classification and diagnostics). */
export interface GeminiErrorContext {
  signal?: AbortSignal;
  /** Time from sending the request to the failure. */
  elapsedMs?: number;
  /** The configured client timeout for this request. */
  timeoutMs?: number;
  model?: string;
}

/** Aborts this close to the configured timeout are treated as the client timeout firing. */
const TIMEOUT_TOLERANCE_MS = 250;

const NETWORK_MESSAGES: ReadonlyArray<[RegExp, string]> = [
  [/^(ENOTFOUND|EAI_AGAIN)$/, 'The Gemini API host could not be resolved (DNS). Check your internet connection, VPN or DNS settings.'],
  [/^(UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)$/, 'Could not connect to the Gemini API: the connection attempt timed out or the network is unreachable. Check your network, VPN, firewall or proxy settings.'],
  [/^ECONNREFUSED$/, 'The connection to the Gemini API was refused. Check your proxy or firewall settings.'],
  [/^(ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_CLOSED)$/, 'The connection to the Gemini API was interrupted. Check your network, VPN or proxy and try again.'],
  [/^(CERT_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|ERR_TLS|ERR_SSL)/, 'A secure (TLS) connection to the Gemini API could not be established. A proxy, VPN or security software may be intercepting HTTPS traffic.'],
  [/^ABORTED_BEFORE_DEADLINE$/, 'The connection to the Gemini API was aborted before the request finished (not by SADS\'s timeout). Check your network, VPN or proxy and try again.'],
];

/** A short network/system error code from the error or its `cause` chain (never a message). */
function networkCause(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(code)) {
      return code;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function networkError(cause: string | undefined): AiError {
  const message = cause ? NETWORK_MESSAGES.find(([pattern]) => pattern.test(cause))?.[1] : undefined;
  return new AiError('network', message, { provider: PROVIDER, cause });
}

/**
 * Map SDK errors to normalized AI errors. Raw SDK/provider messages are never
 * copied: only the HTTP status, Google's structured status/reason fields and
 * network error codes are inspected. Every error carries safe diagnostics
 * (model, elapsed time, cause code).
 */
export function mapGeminiError(error: unknown, context: GeminiErrorContext = {}): AiError {
  const retryAfterMs = error instanceof ApiError && typeof error.message === 'string' ? retryDelayFromErrorBody(error.message) : undefined;
  return classifyGeminiError(error, context).withDiagnostics({ model: context.model, elapsedMs: context.elapsedMs, retryAfterMs });
}

function classifyGeminiError(error: unknown, context: GeminiErrorContext): AiError {
  if (error instanceof AiError) {
    return error;
  }
  // The caller's cancellation is checked first so it is never reported as a timeout.
  if (context.signal?.aborted) {
    return new AiError('cancelled', undefined, { provider: PROVIDER });
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') {
    // The SDK aborts its own request when `httpOptions.timeout` elapses. Any
    // other abort (for example from VS Code's network layer) is a connection
    // problem, not a timeout, and must not be reported as one.
    const timedOut =
      context.timeoutMs === undefined ||
      context.elapsedMs === undefined ||
      context.elapsedMs >= context.timeoutMs - TIMEOUT_TOLERANCE_MS;
    if (timedOut) {
      const seconds = context.timeoutMs !== undefined ? Math.round(context.timeoutMs / 1000) : undefined;
      return new AiError(
        'timeout',
        seconds !== undefined
          ? `The Gemini API did not respond within ${seconds} s (setting "sads.ai.requestTimeoutSeconds"). The model may be slow or overloaded; try again, try a faster model, or raise the timeout.`
          : undefined,
        { provider: PROVIDER, cause: 'CLIENT_TIMEOUT' },
      );
    }
    return networkError(networkCause(error) ?? 'ABORTED_BEFORE_DEADLINE');
  }
  if (error instanceof ApiError && typeof error.status === 'number') {
    const status = error.status;
    const body = parseErrorBody(error.message);
    const reasons = detailReasons(body);
    const googleStatus = body.status && /^[A-Z_]{2,40}$/.test(body.status) ? body.status : undefined;
    // Google's own text is kept (sanitized) where it explains the failure:
    // bad requests, unknown models, size and server errors. Never for
    // authentication, permission or rate limits, where it adds nothing and
    // may echo key or account details.
    const keyRelated = status === 401 || status === 403 || status === 429 || body.status === 'UNAUTHENTICATED' || reasons.some((r) => r.startsWith('API_KEY_'));
    const providerMessage = keyRelated ? undefined : safeProviderMessage(body.message);
    const details = { provider: PROVIDER, status, cause: googleStatus, providerStatus: googleStatus, providerMessage } as const;
    const label = `HTTP ${status}${googleStatus ? ` ${googleStatus}` : ''}`;
    const withProvider = (text: string) => (providerMessage ? `${text} (${label}: ${providerMessage})` : `${text} (${label})`);

    if (status === 401 || body.status === 'UNAUTHENTICATED' || reasons.some((r) => r === 'API_KEY_INVALID' || r === 'API_KEY_EXPIRED')) {
      return new AiError('authentication', undefined, { ...details, cause: reasons.find((r) => r.startsWith('API_KEY_')) ?? googleStatus });
    }
    if (body.status === 'FAILED_PRECONDITION') {
      return new AiError(
        'permission',
        withProvider('The Gemini API is not available for this key\'s project or your location (for example, billing or regional requirements).'),
        details,
      );
    }
    if (status === 403) {
      return new AiError(
        'permission',
        withProvider('Google denied this API key access to the Gemini API (permission denied). Check the key\'s API restrictions and project in Google AI Studio.'),
        { ...details, cause: reasons.find((r) => /^[A-Z_]{2,48}$/.test(r)) ?? googleStatus },
      );
    }
    if (status === 404 || body.status === 'NOT_FOUND') {
      const model = context.model && isValidModelId(context.model) ? context.model : undefined;
      return new AiError(
        'model-unavailable',
        withProvider(model ? `The model "${model}" was not found or is not available for this API key. Check the model ID in Google AI Studio.` : 'The selected model was not found.'),
        details,
      );
    }
    if (status === 400 && isSchemaRejection(body)) {
      return new AiError('invalid-request', withProvider('Gemini rejected the structured-output schema for this request.'), { ...details, reason: 'schema-rejected' });
    }
    if (status === 413) {
      return new AiError('input-too-large', withProvider('The Gemini API rejected the request as too large.'), details);
    }
    if (status === 429) {
      const quota = isQuotaExhausted(body);
      return new AiError(
        quota ? 'quota' : 'rate-limit',
        quota
          ? withProvider('The Gemini quota for this API key is used up (for example the daily free-tier limit). Try again after it resets or check your plan.')
          : withProvider('Gemini is rate limiting requests for this API key (per-minute request or token limit). Wait a minute and try again.'),
        details,
      );
    }
    if (status === 499) {
      return new AiError('cancelled', undefined, details);
    }
    if (status === 504 || body.status === 'DEADLINE_EXCEEDED') {
      return new AiError('timeout', withProvider('The Gemini API reported that the request exceeded its deadline. Try again or try a faster model.'), {
        ...details,
        cause: googleStatus ?? 'SERVER_DEADLINE_EXCEEDED',
      });
    }
    const mapped = aiErrorFromStatus(status, null, { provider: PROVIDER });
    return new AiError(mapped.code, withProvider(mapped.message), details);
  }
  const cause = networkCause(error);
  if (error instanceof TypeError || cause) {
    // Node's fetch reports DNS, TLS and connection failures as TypeError("fetch failed") with a coded cause.
    return networkError(cause);
  }
  return toAiError(error, { provider: PROVIDER });
}
