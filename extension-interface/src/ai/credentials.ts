import type * as vscode from 'vscode';

import { isAiProviderId } from './config';
import { AiError } from './errors';
import type { AiProviderId } from './types';

/**
 * AI provider API keys (bring your own key), stored only in VS Code
 * SecretStorage (the OS keychain). Independent of the SADS account session:
 * TokenStorage owns `sads.auth.refreshToken` and SADS sign-out never touches
 * these entries.
 *
 * Keys are never returned to the webview, written to settings or
 * global/workspace state, logged, or included in error messages.
 */
export type AiSecretStorage = Pick<vscode.SecretStorage, 'get' | 'store' | 'delete' | 'onDidChange'>;

const KEY_PREFIX = 'sads.ai.';
const KEY_SUFFIX = '.apiKey';

export function apiKeySecretName(provider: AiProviderId): string {
  return `${KEY_PREFIX}${provider}${KEY_SUFFIX}`;
}

/**
 * Keys written by earlier SADS versions for providers that are no longer
 * supported (OpenAI before the Gemini migration). They are never read or
 * used for requests; they are only detected so the user can remove them
 * explicitly (SADS does not delete credentials on its own).
 */
export const LEGACY_API_KEY_SECRET_NAMES: readonly string[] = ['sads.ai.openai.apiKey'];

const MIN_KEY_LENGTH = 20;
const MAX_KEY_LENGTH = 512;

/**
 * Check the shape of a key without contacting the provider. Returns a safe
 * problem description (never containing the key) or null when it looks valid.
 */
export function apiKeyProblem(value: string): string | null {
  const key = value.trim();
  if (key.length === 0) {
    return 'Enter an API key.';
  }
  if (/\s/.test(key)) {
    return 'API keys cannot contain spaces or line breaks.';
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    return 'API keys contain only printable ASCII characters.';
  }
  if (key.length < MIN_KEY_LENGTH || key.length > MAX_KEY_LENGTH) {
    return `API keys are between ${MIN_KEY_LENGTH} and ${MAX_KEY_LENGTH} characters long.`;
  }
  if (/^["'`]|["'`]$/.test(key)) {
    return 'Paste only the key itself, without quotes.';
  }
  return null;
}

export class AiCredentialStore {
  constructor(private readonly secrets: AiSecretStorage) {}

  async getApiKey(provider: AiProviderId): Promise<string | undefined> {
    let value: string | undefined;
    try {
      value = await this.secrets.get(apiKeySecretName(provider));
    } catch {
      throw new AiError('credential-storage', undefined, { provider });
    }
    // Treat a blank or corrupted entry as missing rather than using it.
    return value && apiKeyProblem(value) === null ? value.trim() : undefined;
  }

  /** The key, or a `not-configured` error. */
  async requireApiKey(provider: AiProviderId): Promise<string> {
    const key = await this.getApiKey(provider);
    if (!key) {
      throw new AiError('not-configured', undefined, { provider });
    }
    return key;
  }

  async hasApiKey(provider: AiProviderId): Promise<boolean> {
    return (await this.getApiKey(provider)) !== undefined;
  }

  async setApiKey(provider: AiProviderId, value: string): Promise<void> {
    const problem = apiKeyProblem(value);
    if (problem) {
      throw new AiError('invalid-credential', problem, { provider });
    }
    try {
      await this.secrets.store(apiKeySecretName(provider), value.trim());
    } catch {
      throw new AiError('credential-storage', undefined, { provider });
    }
  }

  async deleteApiKey(provider: AiProviderId): Promise<void> {
    try {
      await this.secrets.delete(apiKeySecretName(provider));
    } catch {
      throw new AiError('credential-storage', undefined, { provider });
    }
  }

  /** Whether a key from an unsupported earlier provider is still stored (its value is not read out). */
  async hasLegacyApiKeys(): Promise<boolean> {
    try {
      for (const name of LEGACY_API_KEY_SECRET_NAMES) {
        if ((await this.secrets.get(name)) !== undefined) {
          return true;
        }
      }
      return false;
    } catch {
      throw new AiError('credential-storage');
    }
  }

  /** Delete keys left by unsupported earlier providers. Only call after the user confirms. */
  async deleteLegacyApiKeys(): Promise<void> {
    try {
      for (const name of LEGACY_API_KEY_SECRET_NAMES) {
        await this.secrets.delete(name);
      }
    } catch {
      throw new AiError('credential-storage');
    }
  }

  /**
   * Fires when a supported provider's key changes in any VS Code window (set,
   * replaced or removed). Only the provider is reported, never the value.
   */
  onDidChange(listener: (provider: AiProviderId) => void): vscode.Disposable {
    return this.secrets.onDidChange((event) => {
      const name = event.key;
      if (name.startsWith(KEY_PREFIX) && name.endsWith(KEY_SUFFIX)) {
        const provider = name.slice(KEY_PREFIX.length, -KEY_SUFFIX.length);
        if (isAiProviderId(provider)) {
          listener(provider);
        }
      }
    });
  }
}
