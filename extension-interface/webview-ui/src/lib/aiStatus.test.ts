import { describe, expect, it } from 'vitest';
import {
  apiKeyInputProblem,
  connectionState,
  formatDuration,
  formatUsage,
  modelInputProblem,
} from './aiStatus.ts';
import type { AiStatusView } from '../types/ai.ts';

const base: AiStatusView = {
  provider: 'gemini',
  providerName: 'Google Gemini',
  keyConfigured: true,
  model: 'test-model',
  disclosureAccepted: true,
  timeoutSeconds: 120,
  maxOutputTokens: 4096,
  maxInputCharacters: 200000,
  connection: { state: 'untested' },
  warnings: [],
};

describe('connection state', () => {
  it('covers loading, not configured, model missing, untested, testing, connected and failed', () => {
    expect(connectionState(null, false)).toBe('loading');
    expect(connectionState({ ...base, keyConfigured: false }, false)).toBe('not-configured');
    expect(connectionState({ ...base, keyConfigured: false }, true)).toBe('not-configured');
    expect(connectionState({ ...base, model: null }, false)).toBe('needs-model');
    expect(connectionState(base, false)).toBe('untested');
    expect(connectionState(base, true)).toBe('testing');
    expect(connectionState({ ...base, connection: { state: 'connected', model: 'm', testedAt: '' } }, false)).toBe('connected');
    expect(
      connectionState({ ...base, connection: { state: 'failed', testedAt: '', error: { code: 'timeout', message: 'x', diagnostics: '' } } }, false),
    ).toBe('failed');
  });
});

describe('formatting', () => {
  it('formats durations and token usage', () => {
    expect(formatDuration(850)).toBe('850 ms');
    expect(formatDuration(45_900)).toBe('45.9 s');
    expect(formatDuration(65_000)).toBe('1 min 5 s');
    expect(formatDuration(undefined)).toBe('—');
    expect(formatUsage({ inputTokens: 1200, outputTokens: 4, totalTokens: 1204 })).toBe('1,200 in · 4 out · 1,204 total');
    expect(formatUsage(undefined)).toBe('Not reported');
  });
});

describe('input checks', () => {
  it('validates API keys before sending them to the extension host', () => {
    expect(apiKeyInputProblem('')).toMatch(/Enter an API key/);
    expect(apiKeyInputProblem('short')).toMatch(/between 20 and 512/);
    expect(apiKeyInputProblem('AIza fake key with spaces 000000')).toMatch(/spaces/);
    expect(apiKeyInputProblem('"AIzaFAKE-0000000000000000000000"')).toMatch(/quotes/);
    expect(apiKeyInputProblem('AIzaFAKE-0000000000000000000000')).toBeNull();
  });

  it('refuses API keys typed into the model field', () => {
    expect(modelInputProblem('AIzaFAKE-0000000000000000000000')).toMatch(/API key/);
    expect(modelInputProblem('gemini model')).toMatch(/Model IDs/);
    expect(modelInputProblem('models/test-model-1.5')).toBeNull();
    expect(modelInputProblem('')).toBeNull();
  });
});
