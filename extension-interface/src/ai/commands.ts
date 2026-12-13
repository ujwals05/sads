import * as vscode from 'vscode';

import type { KeyValueStore } from '../project/localState';
import { readAiConfig, readAiModel, type AiConfigResult } from './config';
import { AiCredentialStore, apiKeyProblem } from './credentials';
import { ensureDisclosureAccepted, hasAcceptedDisclosure } from './disclosure';
import { AiError, aiErrorDiagnostics, describeAiError } from './errors';
import { isValidModelId } from './providers/gemini';
import { createDefaultProviderRegistry, type AiProviderRegistry } from './registry';

export const AI_COMMANDS = {
  setGeminiKey: 'sads-agent.ai.setGeminiKey',
  removeGeminiKey: 'sads-agent.ai.removeGeminiKey',
  showStatus: 'sads-agent.ai.showStatus',
  testGeminiConnection: 'sads-agent.ai.testGeminiConnection',
} as const;

/**
 * The only content the connection test sends: fixed text, no project files,
 * paths, workspace names or user data.
 */
export const CONNECTION_TEST_REQUEST = {
  instructions: 'You are a connectivity check. Reply with the single word OK.',
  prompt: 'Connection test from the SADS VS Code extension. Reply with OK.',
  maxOutputTokens: 256,
} as const;

/** Context key for `when` clauses (e.g. hiding "Remove" when no key is stored). */
export const GEMINI_KEY_CONTEXT = 'sads.ai.geminiKeyConfigured';

const REMOVE_LEGACY = 'Remove Old OpenAI Key';

/** The subset of `vscode.window` the commands use (replaced by fakes in tests). */
export interface AiCommandUi {
  showInputBox(options: vscode.InputBoxOptions): Thenable<string | undefined>;
  showInformationMessage(message: string, options?: vscode.MessageOptions, ...items: string[]): Thenable<string | undefined>;
  showWarningMessage(message: string, options: vscode.MessageOptions, ...items: string[]): Thenable<string | undefined>;
  showErrorMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  withProgress<R>(
    options: vscode.ProgressOptions,
    task: (progress: vscode.Progress<{ message?: string }>, token: vscode.CancellationToken) => Thenable<R>,
  ): Thenable<R>;
}

export interface AiCommandDeps {
  credentials: AiCredentialStore;
  ui: AiCommandUi;
  readConfig: () => AiConfigResult;
  registry: AiProviderRegistry;
  /** Machine-wide state (globalState): only the privacy-notice acknowledgement is stored. */
  state: KeyValueStore;
  /** Updates the `when`-clause context key; never receives the key itself. */
  setKeyConfigured: (configured: boolean) => Thenable<unknown> | void;
  /**
   * Receives one safe diagnostic line per connection test (the "SADS AI"
   * output channel). Never given the key, headers, prompts or responses.
   */
  log?: (line: string) => void;
  /** The model saved in AI Settings (`sads.ai.model`), used to pre-fill the model prompt. */
  readModel?: () => string | undefined;
}

export function readAiSettings(): AiConfigResult {
  const config = vscode.workspace.getConfiguration('sads.ai');
  return readAiConfig((key) => config.get(key));
}

/** The saved model ID (`sads.ai.model`), if any. */
export function readAiModelSetting(): { model?: string; warning?: string } {
  const config = vscode.workspace.getConfiguration('sads.ai');
  return readAiModel((key) => config.get(key));
}

export interface AiStatusInput {
  keyConfigured: boolean;
  config: AiConfigResult;
  adapterAvailable: boolean;
  providerName: string;
  disclosureAccepted: boolean;
  legacyKeyStored: boolean;
  /** Model saved in AI Settings, if any. */
  model?: string;
}

/** Safe, human-readable AI status. Contains no part of any credential. */
export function formatAiStatus(input: AiStatusInput): string {
  const { config, warnings } = input.config;
  const lines = [
    `Provider: ${input.providerName}`,
    `API key: ${input.keyConfigured ? 'configured (stored in VS Code secure storage)' : 'not configured'}`,
    `Provider adapter: ${input.adapterAvailable ? 'available' : 'not implemented yet'}`,
    input.model
      ? `Model: ${input.model} (saved in SADS AI Settings)`
      : 'Model: none saved (SADS has no default model; set one in SADS AI Settings or enter it when testing)',
    `Privacy notice: ${input.disclosureAccepted ? 'acknowledged on this machine' : 'shown before the first request'}`,
    `Request timeout: ${config.requestTimeoutMs / 1000} s`,
    `Max output tokens: ${config.maxOutputTokens}`,
    `Max input characters: ${config.maxInputCharacters}`,
    'AI requests: only sent when you run "SADS: Test Gemini Connection" (fixed test text, no project files).',
  ];
  if (input.legacyKeyStored) {
    lines.push('', 'An OpenAI API key from an earlier SADS version is still in secure storage. SADS no longer uses it.');
  }
  if (warnings.length > 0) {
    lines.push('', 'Settings warnings:', ...warnings.map((w) => `- ${w}`));
  }
  return lines.join('\n');
}

/** Command handlers, independent of registration so they can be tested directly. */
export function createAiCommandHandlers(deps: AiCommandDeps): Record<(typeof AI_COMMANDS)[keyof typeof AI_COMMANDS], () => Promise<void>> {
  const { credentials, ui } = deps;

  const setGeminiKey = async () => {
    try {
      const replacing = await credentials.hasApiKey('gemini');
      const value = await ui.showInputBox({
        title: 'SADS: Set Gemini API Key',
        prompt: replacing
          ? 'Enter a new Gemini API key. It replaces the stored key and is kept only in VS Code secure storage.'
          : 'Enter your Gemini API key (from Google AI Studio). It is kept only in VS Code secure storage and is never sent to the SADS backend.',
        password: true,
        ignoreFocusOut: true,
        placeHolder: 'Gemini API key',
        // Only the shape is checked here; whether Google accepts the key is known only after a request.
        validateInput: (text) => (text.length === 0 ? null : apiKeyProblem(text)),
      });
      if (value === undefined || value.trim() === '') {
        return; // Cancelled: nothing changes.
      }
      await credentials.setApiKey('gemini', value);
      await deps.setKeyConfigured(true);
      void ui.showInformationMessage(
        replacing ? 'SADS: Gemini API key replaced.' : 'SADS: Gemini API key saved to secure storage. Run "SADS: Test Gemini Connection" to check it.',
      );
    } catch (error) {
      void ui.showErrorMessage(`SADS: ${describeAiError(error)}`);
    }
  };

  const removeGeminiKey = async () => {
    try {
      if (!(await credentials.hasApiKey('gemini'))) {
        await credentials.deleteApiKey('gemini'); // Clears any blank/corrupted entry.
        await deps.setKeyConfigured(false);
        void ui.showInformationMessage('SADS: No Gemini API key is stored.');
        return;
      }
      const choice = await ui.showWarningMessage(
        'Remove the stored Gemini API key?',
        { modal: true, detail: 'SADS AI features will stop working until a key is set again. Your SADS sign-in is not affected.' },
        'Remove',
      );
      if (choice !== 'Remove') {
        return;
      }
      await credentials.deleteApiKey('gemini');
      await deps.setKeyConfigured(false);
      void ui.showInformationMessage('SADS: Gemini API key removed.');
    } catch (error) {
      void ui.showErrorMessage(`SADS: ${describeAiError(error)}`);
    }
  };

  const showStatus = async () => {
    try {
      const config = deps.readConfig();
      const provider = config.config.provider;
      const descriptor = deps.registry.get(provider);
      const keyConfigured = await credentials.hasApiKey(provider);
      const legacyKeyStored = await credentials.hasLegacyApiKeys();
      await deps.setKeyConfigured(keyConfigured);
      const choice = await ui.showInformationMessage(
        'SADS AI status',
        {
          modal: true,
          detail: formatAiStatus({
            keyConfigured,
            config,
            adapterAvailable: Boolean(descriptor?.create),
            providerName: descriptor?.displayName ?? provider,
            disclosureAccepted: hasAcceptedDisclosure(deps.state, provider),
            legacyKeyStored,
            model: deps.readModel?.(),
          }),
        },
        ...(legacyKeyStored ? [REMOVE_LEGACY] : []),
      );
      if (choice === REMOVE_LEGACY) {
        await credentials.deleteLegacyApiKeys();
        void ui.showInformationMessage('SADS: Old OpenAI API key removed from secure storage.');
      }
    } catch (error) {
      void ui.showErrorMessage(`SADS: ${describeAiError(error)}`);
    }
  };

  const testGeminiConnection = async () => {
    try {
      if (!(await credentials.hasApiKey('gemini'))) {
        const choice = await ui.showWarningMessage('SADS: No Gemini API key is configured.', { modal: false }, 'Set Gemini API Key');
        if (choice === 'Set Gemini API Key') {
          await setGeminiKey();
        }
        return;
      }
      const model = (
        await ui.showInputBox({
          title: 'SADS: Test Gemini Connection',
          prompt: 'Enter the Gemini model ID to test. It is used for this test only and is not saved.',
          placeHolder: 'Model ID from Google AI Studio',
          value: deps.readModel?.(),
          ignoreFocusOut: true,
          validateInput: (text) => (text.trim() === '' || isValidModelId(text.trim()) ? null : 'Enter a valid model ID.'),
        })
      )?.trim();
      if (!model) {
        return; // Cancelled.
      }
      if (!(await ensureDisclosureAccepted(deps.state, ui, 'gemini'))) {
        void ui.showInformationMessage('SADS: Gemini connection test cancelled. Nothing was sent.');
        return;
      }

      const { config } = deps.readConfig();
      deps.log?.(`Gemini connection test: model=${model}, timeout=${Math.round(config.requestTimeoutMs / 1000)} s`);
      const apiKey = await credentials.requireApiKey('gemini');
      const provider = deps.registry.createProvider('gemini', apiKey);
      const result = await ui.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `SADS: Testing Gemini connection (${model})…`, cancellable: true },
        async (_progress, token) => {
          const controller = new AbortController();
          const subscription = token.onCancellationRequested(() => controller.abort());
          try {
            return await provider.generate(
              {
                model,
                instructions: CONNECTION_TEST_REQUEST.instructions,
                input: [{ role: 'user', content: CONNECTION_TEST_REQUEST.prompt }],
                maxOutputTokens: CONNECTION_TEST_REQUEST.maxOutputTokens,
              },
              {
                signal: controller.signal,
                timeoutMs: config.requestTimeoutMs,
                maxOutputTokens: config.maxOutputTokens,
                maxInputCharacters: config.maxInputCharacters,
              },
            );
          } finally {
            subscription.dispose();
          }
        },
      );
      const usage = result.usage ? `, ${result.usage.totalTokens} tokens` : '';
      const elapsed = result.elapsedMs !== undefined ? `, ${(result.elapsedMs / 1000).toFixed(1)} s` : '';
      const responseId = result.responseId ? `, response ID ${result.responseId}` : '';
      deps.log?.(`Gemini connection test succeeded: model=${result.model}${elapsed ? `, elapsed=${elapsed.slice(2)}` : ''}`);
      void ui.showInformationMessage(`SADS: Gemini connection works (model ${result.model}${usage}${elapsed}${responseId}).`);
    } catch (error) {
      const diagnostics = aiErrorDiagnostics(error);
      deps.log?.(`Gemini connection test ended: ${diagnostics}`);
      if (error instanceof AiError && error.code === 'cancelled') {
        void ui.showInformationMessage('SADS: Gemini connection test cancelled.');
      } else if (error instanceof AiError && error.reason === 'incomplete-max-output-tokens') {
        // Gemini answered: key and model work, the reply (or the model's thinking) just hit the small test limit.
        void ui.showInformationMessage(`SADS: Connected to Gemini, but the test reply hit the output limit. ${describeAiError(error)}`);
      } else {
        void ui.showErrorMessage(`SADS: Gemini connection test failed. ${describeAiError(error)} [${diagnostics}]`);
      }
    }
  };

  return {
    [AI_COMMANDS.setGeminiKey]: setGeminiKey,
    [AI_COMMANDS.removeGeminiKey]: removeGeminiKey,
    [AI_COMMANDS.showStatus]: showStatus,
    [AI_COMMANDS.testGeminiConnection]: testGeminiConnection,
  };
}

/**
 * Registers the AI credential, status and connection-test commands. Returns
 * the shared credential store and provider registry for future AI features.
 */
export function registerAiCommands(
  context: Pick<vscode.ExtensionContext, 'secrets' | 'subscriptions' | 'globalState'>,
  overrides: Partial<AiCommandDeps> = {},
): { credentials: AiCredentialStore; registry: AiProviderRegistry; log: (line: string) => void } {
  const credentials = overrides.credentials ?? new AiCredentialStore(context.secrets);
  const registry = overrides.registry ?? createDefaultProviderRegistry();
  const setKeyConfigured =
    overrides.setKeyConfigured ?? ((configured: boolean) => vscode.commands.executeCommand('setContext', GEMINI_KEY_CONTEXT, configured));
  let log = overrides.log;
  if (!log) {
    const channel = vscode.window.createOutputChannel('SADS AI');
    context.subscriptions.push(channel);
    log = (line: string) => channel.appendLine(`[${new Date().toISOString()}] ${line}`);
  }
  const handlers = createAiCommandHandlers({
    credentials,
    registry,
    ui: overrides.ui ?? vscode.window,
    readConfig: overrides.readConfig ?? readAiSettings,
    state: overrides.state ?? context.globalState,
    setKeyConfigured,
    log,
    readModel: overrides.readModel ?? (() => readAiModelSetting().model),
  });

  for (const [id, handler] of Object.entries(handlers)) {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  }

  // Keep the context key in sync when the key changes in another window.
  const refresh = () => {
    credentials.hasApiKey('gemini').then(
      (configured) => setKeyConfigured(configured),
      () => setKeyConfigured(false),
    );
  };
  context.subscriptions.push(credentials.onDidChange((provider) => provider === 'gemini' && refresh()));
  refresh();

  return { credentials, registry, log };
}
