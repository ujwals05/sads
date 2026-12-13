import type { AiProviderDescriptor } from '../../registry';
import { createGeminiClient, type GeminiClientOptions } from './client';
import { toGeminiJsonSchema } from './geminiSchema';
import { GeminiProvider } from './provider';

export { GEMINI_API_BASE_URL, GEMINI_API_VERSION, createGeminiClient, type GeminiClientOptions } from './client';
export { buildGenerateContentRequest, isValidModelId, mapGeminiError, mapGeminiResponse, requestInputCharacters, retryDelayFromErrorBody } from './mapping';
export {
  DEFAULT_GEMINI_SCHEMA_LIMITS,
  GeminiSchemaError,
  toGeminiJsonSchema,
  type GeminiSchemaConversion,
  type GeminiSchemaLimits,
  type JsonSchema,
  type RemovedKeyword,
} from './geminiSchema';
export { GeminiProvider, type GeminiModelsClient } from './provider';

/** Registry entry for Google Gemini. `fetch` is a test seam only. */
export function createGeminiProviderDescriptor(options: Pick<GeminiClientOptions, 'fetch'> = {}): AiProviderDescriptor {
  return {
    id: 'gemini',
    displayName: 'Google Gemini',
    requiresApiKey: true,
    create: (apiKey) => new GeminiProvider(createGeminiClient({ apiKey, fetch: options.fetch })),
    structuredOutput: { toJsonSchema: (schema, opts) => toGeminiJsonSchema(schema, {}, { compact: opts?.compact }).schema },
  };
}
