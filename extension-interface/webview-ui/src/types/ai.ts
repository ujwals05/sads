/**
 * AI Settings / Playground types, mirroring the extension host
 * (`src/ai/webview.ts`). None of these ever carry an API key: the webview can
 * send a new key to the host, but the host only reports whether one exists.
 */

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AiErrorView {
  code: string;
  reason?: string;
  message: string;
  /** Safe diagnostics, e.g. "category=timeout, model=x, elapsed=120.0 s, cause=CLIENT_TIMEOUT". */
  diagnostics: string;
}

export type AiConnectionView =
  | { state: 'untested' }
  | {
      state: 'connected';
      model: string;
      elapsedMs?: number;
      usage?: AiUsage;
      responseId?: string;
      testedAt: string;
    }
  | { state: 'failed'; error: AiErrorView; testedAt: string };

export interface AiStatusView {
  provider: string;
  providerName: string;
  keyConfigured: boolean;
  model: string | null;
  disclosureAccepted: boolean;
  timeoutSeconds: number;
  maxOutputTokens: number;
  maxInputCharacters: number;
  connection: AiConnectionView;
  warnings: string[];
}

export interface AiResponseView {
  provider: string;
  providerName: string;
  model: string;
  text: string;
  elapsedMs?: number;
  usage?: AiUsage;
  responseId?: string;
  finishReason?: string;
}

export type AiResultMessage =
  | { type: 'ai.result'; operation: string; requestId: string; ok: true; data?: unknown }
  | { type: 'ai.result'; operation: string; requestId: string; ok: false; error: AiErrorView };

export interface AiStatusChangedMessage {
  type: 'ai.status.changed';
  data: AiStatusView;
}

/** What the settings screen shows as the overall connection state. */
export type AiConnectionState = 'loading' | 'not-configured' | 'needs-model' | 'untested' | 'testing' | 'connected' | 'failed';
