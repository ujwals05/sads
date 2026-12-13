import type { GoogleGenAI } from '@google/genai';

import { AiError } from '../../errors';
import type { AiCallOptions, AiProvider, AiRequest, AiResult } from '../../types';
import { buildGenerateContentRequest, mapGeminiError, mapGeminiResponse, requestInputCharacters, requestSchemaCharacters } from './mapping';

/** Subset of the SDK client the provider uses. */
export type GeminiModelsClient = Pick<GoogleGenAI, 'models'>;

/**
 * Gemini Developer API adapter (`models.generateContent`). One
 * non-streaming request per call, no automatic retries, a per-request
 * timeout and caller cancellation.
 */
export class GeminiProvider implements AiProvider {
  readonly id = 'gemini' as const;

  constructor(private readonly client: GeminiModelsClient) {}

  async generate(request: AiRequest, options: AiCallOptions): Promise<AiResult> {
    if (options.signal?.aborted) {
      throw new AiError('cancelled', undefined, { provider: this.id });
    }
    const sizes = { requestCharacters: requestInputCharacters(request), schemaCharacters: requestSchemaCharacters(request) };
    let params;
    try {
      params = buildGenerateContentRequest(request, options);
    } catch (error) {
      throw error instanceof AiError ? error.withDiagnostics(sizes) : error;
    }
    const model = params.model;

    const started = Date.now();
    let response;
    try {
      response = await this.client.models.generateContent(params);
    } catch (error) {
      throw mapGeminiError(error, { signal: options.signal, elapsedMs: Date.now() - started, timeoutMs: options.timeoutMs, model }).withDiagnostics(sizes);
    }
    const elapsedMs = Date.now() - started;
    // Cancelled while the response was arriving: discard it.
    if (options.signal?.aborted) {
      throw new AiError('cancelled', undefined, { provider: this.id, model, elapsedMs, ...sizes });
    }
    try {
      return { ...mapGeminiResponse(response, request), elapsedMs, ...sizes };
    } catch (error) {
      throw error instanceof AiError ? error.withDiagnostics({ model, elapsedMs, ...sizes }) : error;
    }
  }
}
