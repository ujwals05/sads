import type { AiProviderId } from './types';

/**
 * Normalized AI error codes. Every failure a feature can see maps to one of
 * these, with a fixed, safe user-facing message: provider messages, prompts,
 * source code and credentials are never copied into AiError messages.
 */
export type AiErrorCode =
  | 'not-configured'
  | 'invalid-credential'
  | 'credential-storage'
  | 'invalid-configuration'
  | 'provider-unavailable'
  | 'authentication'
  | 'permission'
  | 'model-unavailable'
  | 'rate-limit'
  | 'quota'
  | 'invalid-request'
  | 'input-too-large'
  | 'timeout'
  | 'cancelled'
  | 'network'
  | 'server'
  | 'invalid-response'
  | 'unknown';

const SAFE_MESSAGES: Readonly<Record<AiErrorCode, string>> = {
  'not-configured': 'AI is not configured. Run "SADS: Set Gemini API Key" first.',
  'invalid-credential': 'The API key is not valid.',
  'credential-storage': 'The API key could not be accessed in VS Code secure storage.',
  'invalid-configuration': 'The SADS AI settings are invalid.',
  'provider-unavailable': 'This AI provider is not available yet.',
  authentication: 'The AI provider rejected the API key. Check or replace it with "SADS: Set Gemini API Key".',
  permission: 'The API key does not have permission for this request.',
  'model-unavailable': 'The selected model is not available for this API key.',
  'rate-limit': 'The AI provider is rate limiting requests. Please wait and try again.',
  quota: 'The AI provider quota for this API key is used up (for example the daily free-tier limit). Try again after it resets or check your plan.',
  'invalid-request': 'The AI provider rejected the request.',
  'input-too-large': 'The request is larger than the configured AI input limit.',
  timeout: 'The AI request timed out.',
  cancelled: 'The AI request was cancelled.',
  network: 'The AI provider could not be reached. Check your network connection.',
  server: 'The AI provider had an internal error. Please try again later.',
  'invalid-response': 'The AI provider returned a response SADS could not use.',
  unknown: 'The AI request failed.',
};

const RETRYABLE: ReadonlySet<AiErrorCode> = new Set(['rate-limit', 'timeout', 'network', 'server']);

/**
 * Finer-grained, safe reason for `invalid-response` (and a few other codes),
 * so callers can react without new top-level codes.
 */
export type AiErrorReason =
  | 'prompt-blocked'
  | 'safety-blocked'
  | 'incomplete-max-output-tokens'
  | 'incomplete-other'
  | 'missing-output'
  | 'malformed-json'
  | 'schema-validation'
  /** HTTP 400: the provider refused the structured-output schema (e.g. too complex). */
  | 'schema-rejected';

/** Safe messages for each reason (used with code `invalid-response`). */
export const AI_REASON_MESSAGES: Readonly<Record<AiErrorReason, string>> = {
  'prompt-blocked': 'The AI provider blocked the request for safety or policy reasons.',
  'safety-blocked': 'The AI provider blocked the response for safety, policy or recitation reasons.',
  'incomplete-max-output-tokens': 'The AI response was cut off at the output-token limit.',
  'incomplete-other': 'The AI response was incomplete.',
  'missing-output': 'The AI response contained no output.',
  'malformed-json': 'The AI response was not valid JSON for the requested format.',
  'schema-validation': 'The AI response did not match the expected structure.',
  'schema-rejected': 'The AI provider rejected the structured-output schema.',
};

export interface AiErrorDetails {
  provider?: AiProviderId;
  reason?: AiErrorReason;
  status?: number;
  /** Provider request ID (safe to show; helps support). */
  requestId?: string;
  /** Model ID the request used (validated, safe to show). */
  model?: string;
  /** Milliseconds from sending the request to the failure. */
  elapsedMs?: number;
  /**
   * Machine-readable cause, e.g. a Node/undici network code (ENOTFOUND,
   * UND_ERR_CONNECT_TIMEOUT), a Google status (DEADLINE_EXCEEDED) or
   * CLIENT_TIMEOUT. Only short upper-case codes are kept.
   */
  cause?: string;
  /**
   * How long the provider asked the caller to wait before retrying (Google
   * `RetryInfo.retryDelay`), in milliseconds. Informational: SADS does not
   * retry automatically.
   */
  retryAfterMs?: number;
  /**
   * Structured-output validation problems as "path:code" entries (e.g.
   * "modules[0].moduleId:invalid_value"). Never contains response values.
   */
  validationIssues?: readonly string[];
  /** Provider status name, e.g. Google's "INVALID_ARGUMENT". */
  providerStatus?: string;
  /** Provider error text, already passed through `safeProviderMessage`. */
  providerMessage?: string;
  /** Response finish reason (e.g. "MAX_TOKENS"), when a response arrived. */
  finishReason?: string;
  /** Characters in the request (instructions + messages + schema). */
  requestCharacters?: number;
  /** Characters in the serialized output schema sent with the request. */
  schemaCharacters?: number;
}

const SAFE_MODEL = /^[A-Za-z0-9._/-]{1,128}$/;
const SAFE_CAUSE = /^[A-Z0-9_]{2,48}$/;
/** "path:code" with a path of identifiers, indices and "?" placeholders only. */
const SAFE_ISSUE = /^[A-Za-z0-9_.?[\]]{0,160}:[a-z_]{1,40}$/;
const MAX_ISSUES = 10;
const SAFE_STATUS = /^[A-Z][A-Z0-9_]{1,47}$/;
const MAX_PROVIDER_MESSAGE = 300;

/**
 * A provider error message made safe to show and log: first 2,000
 * characters only, control characters and newlines collapsed, secrets
 * redacted, quoted values (which could echo request content) elided except
 * field paths, very long tokens elided, capped at 300 characters.
 */
export function safeProviderMessage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  let text = raw.slice(0, 2000).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  // Quoted values may echo request content: keep only field paths such as 'generation_config.response_json_schema'.
  text = redactSecrets(text)
    .replace(/"[^"]*"/g, '"…"')
    .replace(/`[^`]*`/g, '`…`')
    .replace(/'([^']*)'/g, (match, inner: string) => (/^[A-Za-z0-9_.[\]-]{1,120}$/.test(inner) ? match : "'…'"))
    .replace(/\S{120,}/g, '…')
    .trim();
  if (text === '') {
    return undefined;
  }
  return text.length > MAX_PROVIDER_MESSAGE ? `${text.slice(0, MAX_PROVIDER_MESSAGE - 1)}…` : text;
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);
/** Longest retry delay kept (anything larger is treated as malformed). */
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export class AiError extends Error {
  readonly retryable: boolean;
  readonly provider?: AiProviderId;
  readonly status?: number;
  readonly requestId?: string;
  readonly reason?: AiErrorReason;
  readonly model?: string;
  readonly elapsedMs?: number;
  readonly diagnosticCause?: string;
  readonly retryAfterMs?: number;
  readonly validationIssues?: readonly string[];
  readonly providerStatus?: string;
  readonly providerMessage?: string;
  readonly finishReason?: string;
  readonly requestCharacters?: number;
  readonly schemaCharacters?: number;

  /**
   * @param message Optional extra safe text (already free of secrets); it is
   * redacted again defensively. Defaults to the code's fixed message.
   */
  constructor(
    readonly code: AiErrorCode,
    message?: string,
    details: AiErrorDetails = {},
  ) {
    super(redactSecrets(message ?? SAFE_MESSAGES[code]));
    this.name = 'AiError';
    this.retryable = RETRYABLE.has(code);
    this.provider = details.provider;
    this.status = details.status;
    this.reason = details.reason;
    this.requestId = details.requestId ? redactSecrets(details.requestId).slice(0, 128) : undefined;
    this.model = details.model && SAFE_MODEL.test(details.model) ? details.model : undefined;
    this.elapsedMs = typeof details.elapsedMs === 'number' && Number.isFinite(details.elapsedMs) && details.elapsedMs >= 0 ? Math.round(details.elapsedMs) : undefined;
    this.diagnosticCause = details.cause && SAFE_CAUSE.test(details.cause) ? details.cause : undefined;
    const retry = details.retryAfterMs;
    this.retryAfterMs =
      typeof retry === 'number' && Number.isFinite(retry) && retry >= 0 && retry <= MAX_RETRY_AFTER_MS ? Math.round(retry) : undefined;
    const issues = (details.validationIssues ?? []).filter((issue) => typeof issue === 'string' && SAFE_ISSUE.test(issue)).slice(0, MAX_ISSUES);
    this.validationIssues = issues.length > 0 ? Object.freeze(issues) : undefined;
    this.providerStatus = details.providerStatus && SAFE_STATUS.test(details.providerStatus) ? details.providerStatus : undefined;
    this.providerMessage = details.providerMessage !== undefined ? safeProviderMessage(details.providerMessage) : undefined;
    this.finishReason = details.finishReason && SAFE_STATUS.test(details.finishReason) ? details.finishReason : undefined;
    this.requestCharacters = count(details.requestCharacters);
    this.schemaCharacters = count(details.schemaCharacters);
  }

  /** All details (for copying an error with additions). */
  details(): AiErrorDetails {
    return {
      provider: this.provider,
      reason: this.reason,
      status: this.status,
      requestId: this.requestId,
      model: this.model,
      elapsedMs: this.elapsedMs,
      cause: this.diagnosticCause,
      retryAfterMs: this.retryAfterMs,
      validationIssues: this.validationIssues,
      providerStatus: this.providerStatus,
      providerMessage: this.providerMessage,
      finishReason: this.finishReason,
      requestCharacters: this.requestCharacters,
      schemaCharacters: this.schemaCharacters,
    };
  }

  /** The same error with extra diagnostic details (existing values win). */
  withDiagnostics(
    extra: Pick<AiErrorDetails, 'model' | 'elapsedMs' | 'cause' | 'retryAfterMs' | 'validationIssues' | 'finishReason' | 'requestCharacters' | 'schemaCharacters'>,
  ): AiError {
    const own = this.details();
    const merged: AiErrorDetails = { ...own };
    for (const [key, value] of Object.entries(extra) as Array<[keyof AiErrorDetails, unknown]>) {
      if (merged[key] === undefined && value !== undefined) {
        (merged as Record<string, unknown>)[key] = value;
      }
    }
    return new AiError(this.code, this.message, merged);
  }
}

export function safeAiErrorMessage(code: AiErrorCode): string {
  return SAFE_MESSAGES[code];
}

const REDACTED = '[REDACTED]';

const SECRET_PATTERNS: readonly RegExp[] = [
  // Authorization headers and bearer tokens.
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // Google API keys (AIza…), including in "?key=" query strings.
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  // sk-style keys (OpenAI/Anthropic), including partially masked ones.
  /\bsk-[A-Za-z0-9_*-]{8,}(?:\.[A-Za-z0-9_*-]+)*/g,
  // JWTs.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // key=value / "apiKey": "value" pairs.
  /\b(api[_-]?key|x-api-key|x-goog-api-key|authorization|access[_-]?token|refresh[_-]?token|secret)(["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic)\b)[^\s"',;}&]{6,}/gi,
];

/** Remove API-key-like values and bearer tokens from text before showing or logging it. */
export function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (match, ...groups: unknown[]) => {
      if (/^(Bearer|Basic)\s/i.test(match)) {
        return `${match.split(/\s+/)[0]} ${REDACTED}`;
      }
      const [name, separator] = groups;
      if (typeof name === 'string' && typeof separator === 'string') {
        return `${name}${separator}${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return result;
}

/**
 * Map an HTTP status (plus the provider's error code, if any) to a normalized
 * error. Shared by future adapters so every provider reports the same codes.
 */
export function aiErrorFromStatus(status: number, providerCode?: string | null, details: Omit<AiErrorDetails, 'status'> = {}): AiError {
  const withStatus = { ...details, status };
  if (status === 401) {
    return new AiError('authentication', undefined, withStatus);
  }
  if (status === 403) {
    return new AiError('permission', undefined, withStatus);
  }
  if (status === 404) {
    return new AiError('model-unavailable', undefined, withStatus);
  }
  if (status === 408) {
    return new AiError('timeout', undefined, withStatus);
  }
  if (status === 413) {
    return new AiError('input-too-large', undefined, withStatus);
  }
  if (status === 402) {
    return new AiError('quota', undefined, withStatus);
  }
  if (status === 429) {
    // Providers distinguish exhausted quotas (e.g. a daily limit) from short-term rate limits.
    return new AiError(providerCode === 'quota_exceeded' ? 'quota' : 'rate-limit', undefined, withStatus);
  }
  if (status >= 500) {
    return new AiError('server', undefined, withStatus);
  }
  if (status >= 400) {
    return new AiError('invalid-request', undefined, withStatus);
  }
  return new AiError('invalid-response', undefined, withStatus);
}

/**
 * Normalize anything thrown into an AiError. Unknown errors keep only their
 * code; their raw message is discarded because it may contain provider
 * responses, prompts or credentials.
 */
export function toAiError(error: unknown, details: AiErrorDetails = {}): AiError {
  if (error instanceof AiError) {
    return error;
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError') {
    return new AiError('cancelled', undefined, details);
  }
  if (name === 'TimeoutError') {
    return new AiError('timeout', undefined, details);
  }
  return new AiError('unknown', undefined, details);
}

/** One-line description for notifications (safe message + request ID). */
export function describeAiError(error: unknown): string {
  const normalized = toAiError(error);
  return normalized.requestId ? `${normalized.message} (request ID ${normalized.requestId})` : normalized.message;
}

/**
 * Safe diagnostic summary, e.g. "category=timeout, model=x, elapsed=120.0 s,
 * cause=CLIENT_TIMEOUT". Contains only the error code, HTTP status, reason,
 * validated model ID, elapsed time, cause code and request ID: never keys,
 * headers, prompts, response content or raw provider messages.
 */
export function aiErrorDiagnostics(error: unknown): string {
  const e = toAiError(error);
  const parts = [`category=${e.code}`];
  if (e.status !== undefined) {
    parts.push(`http=${e.status}`);
  }
  if (e.reason) {
    parts.push(`reason=${e.reason}`);
  }
  if (e.model) {
    parts.push(`model=${e.model}`);
  }
  if (e.elapsedMs !== undefined) {
    parts.push(`elapsed=${(e.elapsedMs / 1000).toFixed(1)} s`);
  }
  if (e.diagnosticCause) {
    parts.push(`cause=${e.diagnosticCause}`);
  }
  if (e.retryAfterMs !== undefined) {
    parts.push(`retryAfter=${(e.retryAfterMs / 1000).toFixed(1)} s`);
  }
  if (e.validationIssues) {
    parts.push(`issues=${e.validationIssues.join(';')}`);
  }
  if (e.requestId) {
    parts.push(`requestId=${e.requestId}`);
  }
  if (e.providerStatus && e.providerStatus !== e.diagnosticCause) {
    parts.push(`google=${e.providerStatus}`);
  }
  if (e.finishReason) {
    parts.push(`finish=${e.finishReason}`);
  }
  if (e.requestCharacters !== undefined) {
    parts.push(`requestChars=${e.requestCharacters}`, `estInputTokens=${Math.ceil(e.requestCharacters / 4)}`);
  }
  if (e.schemaCharacters !== undefined) {
    parts.push(`schemaChars=${e.schemaCharacters}`);
  }
  if (e.providerMessage) {
    parts.push(`providerMessage="${e.providerMessage.replace(/"/g, "'")}"`);
  }
  return parts.join(', ');
}
