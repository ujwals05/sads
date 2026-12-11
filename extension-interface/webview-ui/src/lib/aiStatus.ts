import type { AiConnectionState, AiStatusView, AiUsage } from '../types/ai.ts';

/** Overall connection state for the AI Settings screen. */
export function connectionState(status: AiStatusView | null, testing: boolean): AiConnectionState {
  if (!status) return 'loading';
  if (!status.keyConfigured) return 'not-configured';
  if (testing) return 'testing';
  if (!status.model) return 'needs-model';
  return status.connection.state;
}

export const CONNECTION_LABELS: Record<AiConnectionState, string> = {
  loading: 'Loading…',
  'not-configured': 'Not configured',
  'needs-model': 'Choose a model',
  untested: 'Not tested',
  testing: 'Testing connection…',
  connected: 'Connected',
  failed: 'Connection failed',
};

/** "850 ms", "4.2 s", "1 min 5 s". */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${Math.round(seconds - minutes * 60)} s`;
}

export function formatNumber(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? '—' : value.toLocaleString('en-US');
}

/** "10 in · 4 out · 14 total". */
export function formatUsage(usage: AiUsage | undefined): string {
  if (!usage) return 'Not reported';
  return `${formatNumber(usage.inputTokens)} in · ${formatNumber(usage.outputTokens)} out · ${formatNumber(usage.totalTokens)} total`;
}

/** Same shape checks as the host (which validates again): never sends obviously wrong input. */
export function apiKeyInputProblem(value: string): string | null {
  const key = value.trim();
  if (key === '') return 'Enter an API key.';
  if (/\s/.test(key)) return 'API keys cannot contain spaces or line breaks.';
  if (key.length < 20 || key.length > 512) return 'API keys are between 20 and 512 characters long.';
  if (/^["'`]|["'`]$/.test(key)) return 'Paste only the key itself, without quotes.';
  return null;
}

export function modelInputProblem(value: string): string | null {
  const model = value.trim();
  if (model === '') return null; // Empty clears the saved model.
  if (/^AIza/.test(model)) return 'This looks like an API key, not a model ID.';
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(model) || model.includes('..')) {
    return 'Model IDs contain only letters, digits, ".", "_", "-" and "/".';
  }
  return null;
}
