/**
 * Provider-independent AI types. Features talk to these types only; provider
 * adapters (currently Google Gemini) translate them to their own
 * APIs. Nothing here carries credentials.
 */

/** Providers SADS supports. Google Gemini (Gemini Developer API) is the only one. */
export const AI_PROVIDER_IDS = ['gemini'] as const;
export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];

export type AiMessageRole = 'user' | 'assistant';

export interface AiMessage {
  role: AiMessageRole;
  content: string;
}

/** JSON-schema based structured output request (validated again locally). */
export interface AiOutputSchema {
  /** a-z, A-Z, 0-9, "_" or "-"; at most 64 characters. */
  name: string;
  description?: string;
  /** JSON Schema with a root `type: "object"` (required for strict structured output). */
  schema: Readonly<Record<string, unknown>>;
  /**
   * Local validation of the parsed JSON (e.g. a Zod `safeParse` wrapper later).
   * The provider enforces the schema too, but valid JSON is not proof of
   * correctness: return false to reject the result as `invalid-response`.
   * Without it only "a JSON object" is checked.
   */
  validate?: (value: unknown) => boolean;
}

export interface AiRequest {
  /** Provider model ID. Always chosen by the caller; SADS has no default model. */
  model: string;
  /** System/developer instructions. */
  instructions?: string;
  input: readonly AiMessage[];
  /** Request structured JSON output matching this schema. */
  output?: AiOutputSchema;
  /** Overrides the configured maximum (never raises it). */
  maxOutputTokens?: number;
}

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AiResult {
  provider: AiProviderId;
  model: string;
  text: string;
  /** Parsed JSON when `output` was requested. */
  parsed?: unknown;
  usage?: AiUsage;
  /** Provider request ID, when the provider returns one (Gemini does not). */
  requestId?: string;
  /** Provider response ID (Gemini `responseId`), safe to show for support. */
  responseId?: string;
  /** Provider finish reason (e.g. Gemini `STOP`); only successful results are returned. */
  finishReason?: string;
  /** Time the provider request took, in milliseconds. */
  elapsedMs?: number;
  /** Characters sent (instructions + messages + schema) and of the schema alone. */
  requestCharacters?: number;
  schemaCharacters?: number;
}

/** Per-call limits, normally taken from `readAiConfig()`. */
export interface AiCallOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  /** Configured output cap; `AiRequest.maxOutputTokens` can only lower it. */
  maxOutputTokens: number;
  /** Requests whose instructions + messages + schema exceed this are refused before sending. */
  maxInputCharacters: number;
}

/** Implemented by provider adapters (Gemini: `providers/gemini`). */
export interface AiProvider {
  readonly id: AiProviderId;
  generate(request: AiRequest, options: AiCallOptions): Promise<AiResult>;
}
