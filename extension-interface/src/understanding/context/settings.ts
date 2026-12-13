import type { ContextLimits } from '../contracts';

/** Reads a raw `sads.understanding.*` setting value. */
export type SettingReader = (key: string) => unknown;

interface IntegerBounds {
  key: keyof Omit<ContextLimits, 'includeTests'>;
  min: number;
  max: number;
  default: number;
}

export const CONTEXT_SETTING_BOUNDS = {
  maxCharactersPerStage: { key: 'maxCharactersPerStage', min: 5_000, max: 1_000_000, default: 80_000 },
  maxTotalCharacters: { key: 'maxTotalCharacters', min: 10_000, max: 2_000_000, default: 400_000 },
  maxCharactersPerFile: { key: 'maxCharactersPerFile', min: 1_000, max: 40_000, default: 8_000 },
  maxAiRequests: { key: 'maxAiRequests', min: 1, max: 50, default: 12 },
} as const satisfies Record<string, IntegerBounds>;

export const DEFAULT_CONTEXT_LIMITS: Readonly<ContextLimits> = Object.freeze({
  maxCharactersPerStage: CONTEXT_SETTING_BOUNDS.maxCharactersPerStage.default,
  maxTotalCharacters: CONTEXT_SETTING_BOUNDS.maxTotalCharacters.default,
  maxCharactersPerFile: CONTEXT_SETTING_BOUNDS.maxCharactersPerFile.default,
  includeTests: false,
  maxAiRequests: CONTEXT_SETTING_BOUNDS.maxAiRequests.default,
});

function readInteger(read: SettingReader, bounds: IntegerBounds, warnings: string[]): number {
  const raw = read(bounds.key);
  if (raw === undefined || raw === null) {
    return bounds.default;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    warnings.push(`sads.understanding.${bounds.key} must be a number; using ${bounds.default}.`);
    return bounds.default;
  }
  const value = Math.round(raw);
  if (value < bounds.min || value > bounds.max) {
    const clamped = Math.min(bounds.max, Math.max(bounds.min, value));
    warnings.push(`sads.understanding.${bounds.key} must be between ${bounds.min} and ${bounds.max}; using ${clamped}.`);
    return clamped;
  }
  return value;
}

/** Validate and clamp the context limits. Never throws. */
export function readContextLimits(read: SettingReader): { limits: ContextLimits; warnings: string[] } {
  const warnings: string[] = [];
  const includeTestsRaw = read('includeTests');
  if (includeTestsRaw !== undefined && includeTestsRaw !== null && typeof includeTestsRaw !== 'boolean') {
    warnings.push('sads.understanding.includeTests must be true or false; using false.');
  }
  const limits: ContextLimits = {
    maxCharactersPerStage: readInteger(read, CONTEXT_SETTING_BOUNDS.maxCharactersPerStage, warnings),
    maxTotalCharacters: readInteger(read, CONTEXT_SETTING_BOUNDS.maxTotalCharacters, warnings),
    maxCharactersPerFile: readInteger(read, CONTEXT_SETTING_BOUNDS.maxCharactersPerFile, warnings),
    includeTests: includeTestsRaw === true,
    maxAiRequests: readInteger(read, CONTEXT_SETTING_BOUNDS.maxAiRequests, warnings),
  };
  if (limits.maxCharactersPerFile > limits.maxCharactersPerStage) {
    warnings.push('sads.understanding.maxCharactersPerFile is larger than the per-stage limit; files are capped at the per-stage limit.');
    limits.maxCharactersPerFile = limits.maxCharactersPerStage;
  }
  if (limits.maxCharactersPerStage > limits.maxTotalCharacters) {
    warnings.push('sads.understanding.maxCharactersPerStage is larger than the total limit; stages are capped at the total limit.');
    limits.maxCharactersPerStage = limits.maxTotalCharacters;
  }
  return { limits, warnings };
}
