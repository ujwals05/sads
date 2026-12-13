import { GoogleGenAI } from '@google/genai';

/** Gemini Developer API endpoint. Set explicitly so GOOGLE_GEMINI_BASE_URL cannot redirect the key. */
export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/';
export const GEMINI_API_VERSION = 'v1beta';

export interface GeminiClientOptions {
  apiKey: string;
  /** Test seam: replaces the HTTP layer (the SDK itself still runs). */
  fetch?: typeof fetch;
}

/**
 * Create an SDK client for the Gemini Developer API with every
 * environment-driven default overridden: GOOGLE_API_KEY / GEMINI_API_KEY,
 * GOOGLE_GENAI_USE_VERTEXAI / _ENTERPRISE, GOOGLE_CLOUD_PROJECT / _LOCATION,
 * GOOGLE_GEMINI_BASE_URL and GOOGLE_GENAI_API_VERSION cannot change which
 * key is used, switch to Vertex AI, or change where requests go.
 * No `retryOptions` are set, so the SDK makes exactly one attempt.
 */
export function createGeminiClient(options: GeminiClientOptions): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: options.apiKey,
    vertexai: false,
    apiVersion: GEMINI_API_VERSION,
    httpOptions: {
      baseUrl: GEMINI_API_BASE_URL,
      apiVersion: GEMINI_API_VERSION,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    },
  });
}
