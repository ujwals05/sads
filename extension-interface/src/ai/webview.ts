import * as vscode from 'vscode';

import type { KeyValueStore } from '../project/localState';
import { modelIdProblem, type AiConfigResult } from './config';
import type { AiCredentialStore } from './credentials';
import { ensureDisclosureAccepted, hasAcceptedDisclosure, type DisclosureUi } from './disclosure';
import { AiError, aiErrorDiagnostics, describeAiError, toAiError } from './errors';
import type { AiProviderRegistry } from './registry';
import { CONNECTION_TEST_REQUEST, GEMINI_KEY_CONTEXT, readAiModelSetting, readAiSettings } from './commands';
import type { AiMessage, AiProviderId, AiResult, AiUsage } from './types';

/**
 * Bridge between the SADS webview (AI Settings + AI Playground) and the
 * provider-neutral AI layer. All AI requests run here in the extension host;
 * the webview only sends intents and receives safe results.
 *
 * Security: the webview may *send* a new API key (`ai.key.save`) but never
 * receives one: status messages only say whether a key is configured. Error
 * payloads contain only normalized, redacted messages and diagnostics.
 */

const PROVIDER: AiProviderId = 'gemini';

/** Upper bounds for webview input (the provider still enforces `maxInputCharacters`). */
export const PLAYGROUND_LIMITS = {
  maxMessages: 200,
  maxCopyCharacters: 2_000_000,
  maxKeyMessageCharacters: 4_096,
} as const;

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

/** Everything the webview may know about the AI setup. Never contains a credential. */
export interface AiStatusView {
  provider: AiProviderId;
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

export interface AiErrorView {
  code: string;
  reason?: string;
  message: string;
  /** e.g. "category=timeout, model=x, elapsed=120.0 s, cause=CLIENT_TIMEOUT". */
  diagnostics: string;
}

export interface AiResponseView {
  provider: AiProviderId;
  providerName: string;
  model: string;
  text: string;
  elapsedMs?: number;
  usage?: AiUsage;
  responseId?: string;
  finishReason?: string;
}

export interface AiWebviewDeps {
  credentials: AiCredentialStore;
  registry: AiProviderRegistry;
  readConfig: () => AiConfigResult;
  /** The saved model (`sads.ai.model`) plus an optional settings warning. */
  readModel: () => { model?: string; warning?: string };
  /** Persist (or clear with undefined) the model ID in user settings. */
  saveModel: (model: string | undefined) => Thenable<void> | Promise<void>;
  /** globalState: only the privacy-notice acknowledgement. */
  state: KeyValueStore;
  /** Shows the native privacy notice before the first request. */
  ui: DisclosureUi;
  copyText: (text: string) => Thenable<void> | Promise<void>;
  /** Safe diagnostic log (the "SADS AI" output channel). */
  log?: (line: string) => void;
  setKeyConfigured?: (configured: boolean) => Thenable<unknown> | void;
}

export type AiPost = (message: Record<string, unknown>) => Thenable<unknown> | Promise<unknown> | void;

/** Message types the bridge accepts from the webview. */
export const AI_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'ai.status',
  'ai.key.save',
  'ai.key.remove',
  'ai.model.save',
  'ai.test',
  'ai.prompt',
  'ai.cancel',
  'ai.copy',
]);

export function isAiMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    typeof (message as { type?: unknown }).type === 'string' &&
    AI_MESSAGE_TYPES.has((message as { type: string }).type)
  );
}

function errorView(error: unknown): AiErrorView {
  const normalized = toAiError(error, { provider: PROVIDER });
  return {
    code: normalized.code,
    reason: normalized.reason,
    message: describeAiError(normalized),
    diagnostics: aiErrorDiagnostics(normalized),
  };
}

function responseView(result: AiResult, providerName: string): AiResponseView {
  return {
    provider: result.provider,
    providerName,
    model: result.model,
    text: result.text,
    elapsedMs: result.elapsedMs,
    usage: result.usage,
    responseId: result.responseId,
    finishReason: result.finishReason,
  };
}

function requestIdOf(message: Record<string, unknown>): string | null {
  const id = message.requestId;
  return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : null;
}

/** Validates the playground history sent by the webview. */
export function parsePlaygroundMessages(value: unknown, maxCharacters: number): AiMessage[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PLAYGROUND_LIMITS.maxMessages) {
    throw new AiError('invalid-request', 'The playground conversation is empty or too long. Start a new session.');
  }
  const messages = value.map((item): AiMessage => {
    const role = (item as { role?: unknown })?.role;
    const content = (item as { content?: unknown })?.content;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || content.trim() === '') {
      throw new AiError('invalid-request', 'The playground conversation contains an invalid message.');
    }
    if (content.length > maxCharacters) {
      throw new AiError('input-too-large');
    }
    return { role, content };
  });
  if (messages[messages.length - 1].role !== 'user') {
    throw new AiError('invalid-request', 'The last playground message must be your prompt.');
  }
  return messages;
}

export class AiWebviewController {
  private connection: AiConnectionView = { state: 'untested' };
  private readonly sessions = new Set<AiWebviewSession>();

  constructor(readonly deps: AiWebviewDeps) {}

  get providerName(): string {
    return this.deps.registry.get(PROVIDER)?.displayName ?? 'Google Gemini';
  }

  /** One session per webview; dispose it when the webview goes away (aborts its requests). */
  createSession(post: AiPost): AiWebviewSession {
    const session = new AiWebviewSession(this, post, () => this.sessions.delete(session));
    this.sessions.add(session);
    return session;
  }

  async status(): Promise<AiStatusView> {
    const { config, warnings } = this.deps.readConfig();
    const { model, warning } = this.deps.readModel();
    return {
      provider: PROVIDER,
      providerName: this.providerName,
      keyConfigured: await this.deps.credentials.hasApiKey(PROVIDER),
      model: model ?? null,
      disclosureAccepted: hasAcceptedDisclosure(this.deps.state, PROVIDER),
      timeoutSeconds: Math.round(config.requestTimeoutMs / 1000),
      maxOutputTokens: config.maxOutputTokens,
      maxInputCharacters: config.maxInputCharacters,
      connection: this.connection,
      warnings: warning ? [...warnings, warning] : warnings,
    };
  }

  setConnection(connection: AiConnectionView): void {
    this.connection = connection;
  }

  /**
   * The key or the model changed (from the webview, a command or another
   * window): forget the last test result and push the new status.
   */
  async refresh(resetConnection: boolean): Promise<void> {
    if (resetConnection) {
      this.connection = { state: 'untested' };
    }
    const status = await this.status().catch(() => undefined);
    if (!status) {
      return;
    }
    for (const session of this.sessions) {
      session.notify({ type: 'ai.status.changed', data: status });
    }
  }

  log(line: string): void {
    this.deps.log?.(line);
  }
}

export class AiWebviewSession {
  private readonly inFlight = new Map<string, AbortController>();
  private disposed = false;

  constructor(
    private readonly controller: AiWebviewController,
    private readonly post: AiPost,
    private readonly onDispose: () => void,
  ) {}

  notify(message: Record<string, unknown>): void {
    if (!this.disposed) {
      void Promise.resolve(this.post(message)).catch(() => undefined);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.inFlight.values()) {
      controller.abort();
    }
    this.inFlight.clear();
    this.onDispose();
  }

  /** Handle one `ai.*` message from the webview. Never throws. */
  async handle(raw: unknown): Promise<void> {
    if (!isAiMessage(raw)) {
      return;
    }
    const message = raw as Record<string, unknown> & { type: string };
    const requestId = requestIdOf(message);
    if (!requestId) {
      return;
    }
    const operation = message.type;
    const reply = (payload: { ok: true; data?: unknown } | { ok: false; error: AiErrorView }) =>
      this.notify({ type: 'ai.result', operation, requestId, ...payload });

    if (operation === 'ai.cancel') {
      // `requestId` names the request to cancel. Its own result reports "cancelled".
      this.inFlight.get(requestId)?.abort();
      return;
    }

    try {
      const data = await this.run(operation, requestId, message);
      reply({ ok: true, data });
    } catch (error) {
      reply({ ok: false, error: errorView(error) });
    }
  }

  private async run(operation: string, requestId: string, message: Record<string, unknown>): Promise<unknown> {
    const { deps } = this.controller;
    switch (operation) {
      case 'ai.status':
        return this.controller.status();

      case 'ai.key.save': {
        const apiKey = message.apiKey;
        if (typeof apiKey !== 'string' || apiKey.length > PLAYGROUND_LIMITS.maxKeyMessageCharacters) {
          throw new AiError('invalid-credential', 'Enter an API key.', { provider: PROVIDER });
        }
        const replaced = await deps.credentials.hasApiKey(PROVIDER);
        await deps.credentials.setApiKey(PROVIDER, apiKey);
        await deps.setKeyConfigured?.(true);
        this.controller.log(`Gemini API key ${replaced ? 'updated' : 'saved'} from AI Settings.`);
        await this.controller.refresh(true);
        return { replaced, status: await this.controller.status() };
      }

      case 'ai.key.remove': {
        await deps.credentials.deleteApiKey(PROVIDER);
        await deps.setKeyConfigured?.(false);
        this.controller.log('Gemini API key removed from AI Settings.');
        await this.controller.refresh(true);
        return { status: await this.controller.status() };
      }

      case 'ai.model.save': {
        const raw = message.model;
        if (typeof raw !== 'string') {
          throw new AiError('invalid-request', 'Enter a model ID.');
        }
        const model = raw.trim();
        if (model !== '') {
          const problem = modelIdProblem(model);
          if (problem) {
            throw new AiError('invalid-request', problem);
          }
        }
        await deps.saveModel(model === '' ? undefined : model);
        this.controller.log(model === '' ? 'AI model cleared from AI Settings.' : `AI model set to ${model} from AI Settings.`);
        await this.controller.refresh(true);
        return { status: await this.controller.status() };
      }

      case 'ai.test':
        return this.testConnection(requestId);

      case 'ai.prompt':
        return this.prompt(requestId, message.messages);

      case 'ai.copy': {
        const text = message.text;
        if (typeof text !== 'string' || text.length > PLAYGROUND_LIMITS.maxCopyCharacters) {
          throw new AiError('invalid-request', 'Nothing to copy.');
        }
        await deps.copyText(text);
        return { copied: true };
      }
    }
    throw new AiError('invalid-request');
  }

  /** Common checks before anything is sent: key, model, privacy notice. */
  private async prepare() {
    const { deps } = this.controller;
    const apiKey = await deps.credentials.requireApiKey(PROVIDER);
    const { model } = deps.readModel();
    if (!model) {
      throw new AiError('invalid-request', 'Choose a Gemini model in AI Settings first.', { provider: PROVIDER });
    }
    if (!(await ensureDisclosureAccepted(deps.state, deps.ui, PROVIDER))) {
      throw new AiError('cancelled', 'Request cancelled: the privacy notice was not accepted. Nothing was sent.', { provider: PROVIDER });
    }
    const { config } = deps.readConfig();
    const provider = deps.registry.createProvider(PROVIDER, apiKey);
    return { model, config, provider };
  }

  private async execute<T>(requestId: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.inFlight.has(requestId)) {
      throw new AiError('invalid-request', 'This request is already running.');
    }
    const abort = new AbortController();
    this.inFlight.set(requestId, abort);
    try {
      return await work(abort.signal);
    } finally {
      this.inFlight.delete(requestId);
    }
  }

  private async testConnection(requestId: string): Promise<AiStatusView> {
    const { model, config, provider } = await this.prepare();
    this.controller.log(`Gemini connection test (AI Settings): model=${model}, timeout=${Math.round(config.requestTimeoutMs / 1000)} s`);
    try {
      const result = await this.execute(requestId, (signal) =>
        provider.generate(
          {
            model,
            instructions: CONNECTION_TEST_REQUEST.instructions,
            input: [{ role: 'user', content: CONNECTION_TEST_REQUEST.prompt }],
            maxOutputTokens: CONNECTION_TEST_REQUEST.maxOutputTokens,
          },
          { signal, timeoutMs: config.requestTimeoutMs, maxOutputTokens: config.maxOutputTokens, maxInputCharacters: config.maxInputCharacters },
        ),
      );
      this.controller.setConnection({
        state: 'connected',
        model: result.model,
        elapsedMs: result.elapsedMs,
        usage: result.usage,
        responseId: result.responseId,
        testedAt: new Date().toISOString(),
      });
      this.controller.log(`Gemini connection test succeeded: model=${result.model}, elapsed=${((result.elapsedMs ?? 0) / 1000).toFixed(1)} s`);
    } catch (error) {
      const view = errorView(error);
      this.controller.log(`Gemini connection test ended: ${view.diagnostics}`);
      if (view.code === 'cancelled') {
        throw error;
      }
      if (view.reason === 'incomplete-max-output-tokens') {
        // Gemini answered: key and model work; the short test reply hit its limit.
        this.controller.setConnection({ state: 'connected', model, testedAt: new Date().toISOString() });
      } else {
        this.controller.setConnection({ state: 'failed', error: view, testedAt: new Date().toISOString() });
      }
    }
    await this.controller.refresh(false);
    return this.controller.status();
  }

  private async prompt(requestId: string, rawMessages: unknown): Promise<AiResponseView> {
    const { config } = this.controller.deps.readConfig();
    // Validate before showing any notice or touching the key.
    const input = parsePlaygroundMessages(rawMessages, config.maxInputCharacters);
    const { model, provider } = await this.prepare();
    try {
      const result = await this.execute(requestId, (signal) =>
        provider.generate(
          { model, input },
          { signal, timeoutMs: config.requestTimeoutMs, maxOutputTokens: config.maxOutputTokens, maxInputCharacters: config.maxInputCharacters },
        ),
      );
      this.controller.log(
        `Playground request: model=${result.model}, messages=${input.length}, elapsed=${((result.elapsedMs ?? 0) / 1000).toFixed(1)} s, tokens=${result.usage?.totalTokens ?? 'n/a'}`,
      );
      return responseView(result, this.controller.providerName);
    } catch (error) {
      this.controller.log(`Playground request ended: messages=${input.length}, ${aiErrorDiagnostics(error)}`);
      throw error;
    }
  }
}

/**
 * Creates the controller used by the SADS webview, bound to VS Code: the
 * shared credential store and registry, user settings for the model, the
 * native privacy notice, and the clipboard. Keeps open webviews in sync when
 * the key or AI settings change elsewhere (commands, other windows).
 */
export function registerAiWebview(
  context: Pick<vscode.ExtensionContext, 'subscriptions' | 'globalState'>,
  shared: { credentials: AiCredentialStore; registry: AiProviderRegistry; log?: (line: string) => void },
): AiWebviewController {
  const controller = new AiWebviewController({
    credentials: shared.credentials,
    registry: shared.registry,
    readConfig: readAiSettings,
    readModel: readAiModelSetting,
    // Application-scoped setting: always written to user settings, never to a workspace.
    saveModel: (model) => vscode.workspace.getConfiguration('sads.ai').update('model', model, vscode.ConfigurationTarget.Global),
    state: context.globalState,
    ui: vscode.window,
    copyText: (text) => vscode.env.clipboard.writeText(text),
    log: shared.log,
    setKeyConfigured: (configured) => vscode.commands.executeCommand('setContext', GEMINI_KEY_CONTEXT, configured),
  });
  context.subscriptions.push(
    shared.credentials.onDidChange((provider) => {
      if (provider === PROVIDER) {
        void controller.refresh(true);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('sads.ai')) {
        void controller.refresh(event.affectsConfiguration('sads.ai.model'));
      }
    }),
  );
  return controller;
}
