import type { z } from 'zod';

import { AiError } from './errors';
import { createGeminiProviderDescriptor } from './providers/gemini';
import type { AiProvider, AiProviderId } from './types';

/** How a provider expresses structured-output schemas (each provider accepts a different JSON Schema subset). */
export interface StructuredOutputSupport {
  /**
   * Convert a Zod schema to the provider's JSON Schema dialect. Must throw
   * for schemas it cannot represent faithfully. The response is always
   * validated with the original Zod schema as well.
   */
  toJsonSchema(schema: z.ZodType, options?: { compact?: boolean }): Readonly<Record<string, unknown>>;
}

/** Static facts about a provider, plus its adapter factory once one exists. */
export interface AiProviderDescriptor {
  id: AiProviderId;
  displayName: string;
  /** Whether the provider needs a user-supplied API key (Ollama, later, will not). */
  requiresApiKey: boolean;
  /** Adapter factory. Providers without an implemented adapter omit it. */
  create?: (apiKey: string) => AiProvider;
  /** Present when the adapter supports schema-constrained (JSON) output. */
  structuredOutput?: StructuredOutputSupport;
}

export class AiProviderRegistry {
  private readonly providers = new Map<AiProviderId, AiProviderDescriptor>();

  constructor(descriptors: readonly AiProviderDescriptor[] = []) {
    for (const descriptor of descriptors) {
      this.register(descriptor);
    }
  }

  register(descriptor: AiProviderDescriptor): void {
    if (this.providers.has(descriptor.id)) {
      throw new Error(`AI provider "${descriptor.id}" is already registered.`);
    }
    this.providers.set(descriptor.id, descriptor);
  }

  get(id: AiProviderId): AiProviderDescriptor | undefined {
    return this.providers.get(id);
  }

  list(): AiProviderDescriptor[] {
    return [...this.providers.values()];
  }

  /** Create an adapter, or fail with `provider-unavailable` if none is implemented. */
  createProvider(id: AiProviderId, apiKey: string): AiProvider {
    const descriptor = this.providers.get(id);
    if (!descriptor?.create) {
      throw new AiError('provider-unavailable', undefined, { provider: id });
    }
    return descriptor.create(apiKey);
  }
}

export const GEMINI_PROVIDER: AiProviderDescriptor = createGeminiProviderDescriptor();

export function createDefaultProviderRegistry(): AiProviderRegistry {
  return new AiProviderRegistry([GEMINI_PROVIDER]);
}
