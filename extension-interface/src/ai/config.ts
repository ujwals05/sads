import { redactSecrets } from './errors';
import { AI_PROVIDER_IDS, type AiProviderId } from './types';

/**
 * AI settings (`sads.ai.*`). Credentials are never settings: API keys live in
 * SecretStorage only. The model ID (`sads.ai.model`) is read separately by
 * `readAiModel`; SADS has no default model.
 */
export interface AiConfig {
  provider: AiProviderId;
  requestTimeoutMs: number;
  maxOutputTokens: number;
  maxInputCharacters: number;
}

interface IntegerBounds {
  key: string;
  min: number;
  max: number;
  default: number;
}

export const AI_CONFIG_BOUNDS = {
  requestTimeoutSeconds: { key: 'requestTimeoutSeconds', min: 10, max: 600, default: 120 },
  maxOutputTokens: { key: 'maxOutputTokens', min: 256, max: 32_768, default: 4_096 },
  maxInputCharacters: { key: 'maxInputCharacters', min: 1_000, max: 2_000_000, default: 200_000 },
} as const satisfies Record<string, IntegerBounds>;

export const DEFAULT_AI_PROVIDER: AiProviderId = 'gemini';

export interface AiConfigResult {
  config: AiConfig;
  /** Human-readable notes about values that were replaced or clamped. */
  warnings: string[];
}

/** Reads a raw setting value (e.g. `vscode.workspace.getConfiguration('sads.ai').get`). */
export type SettingReader = (key: string) => unknown;

function readInteger(read: SettingReader, bounds: IntegerBounds, warnings: string[]): number {
  const raw = read(bounds.key);
  if (raw === undefined || raw === null) {
    return bounds.default;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    warnings.push(`sads.ai.${bounds.key} must be a number; using ${bounds.default}.`);
    return bounds.default;
  }
  const value = Math.round(raw);
  if (value < bounds.min || value > bounds.max) {
    const clamped = Math.min(bounds.max, Math.max(bounds.min, value));
    warnings.push(`sads.ai.${bounds.key} must be between ${bounds.min} and ${bounds.max}; using ${clamped}.`);
    return clamped;
  }
  return value;
}

export function isAiProviderId(value: unknown): value is AiProviderId {
  return typeof value === 'string' && (AI_PROVIDER_IDS as readonly string[]).includes(value);
}

/** Validate and clamp AI settings. Never throws; invalid values fall back to safe defaults. */
export function readAiConfig(read: SettingReader): AiConfigResult {
  const warnings: string[] = [];
  const rawProvider = read('provider');
  let provider = DEFAULT_AI_PROVIDER;
  if (rawProvider !== undefined && rawProvider !== null) {
    if (isAiProviderId(rawProvider)) {
      provider = rawProvider;
    } else {
      // Do not echo the raw value: it could be a key pasted into the wrong place.
      warnings.push(`sads.ai.provider is not a supported provider; using "${DEFAULT_AI_PROVIDER}".`);
    }
  }
  return {
    config: {
      provider,
      requestTimeoutMs: readInteger(read, AI_CONFIG_BOUNDS.requestTimeoutSeconds, warnings) * 1000,
      maxOutputTokens: readInteger(read, AI_CONFIG_BOUNDS.maxOutputTokens, warnings),
      maxInputCharacters: readInteger(read, AI_CONFIG_BOUNDS.maxInputCharacters, warnings),
    },
    warnings,
  };
}

/** Generic shape check for a saved model ID; providers validate their own format again. */
const MODEL_SETTING = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;

/**
 * Problem with a model ID entered by the user, or null. Values that look like
 * credentials are refused so a key pasted into the wrong field never reaches
 * plain-text settings. The value itself is never echoed.
 */
export function modelIdProblem(value: string): string | null {
  const model = value.trim();
  if (model === '') {
    return 'Enter a model ID.';
  }
  if (redactSecrets(model) !== model || /^AIza/.test(model)) {
    return 'This looks like an API key, not a model ID. Enter the key in the API key field instead.';
  }
  if (!MODEL_SETTING.test(model) || model.includes('..')) {
    return 'Model IDs contain only letters, digits, ".", "_", "-" and "/".';
  }
  return null;
}

/** The saved model ID (`sads.ai.model`), or undefined when none (or an invalid one) is saved. */
export function readAiModel(read: SettingReader): { model?: string; warning?: string } {
  const raw = read('model');
  if (typeof raw !== 'string' || raw.trim() === '') {
    return {};
  }
  if (modelIdProblem(raw) !== null) {
    return { warning: 'sads.ai.model is not a valid model ID; it is ignored.' };
  }
  return { model: raw.trim() };
}
