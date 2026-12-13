
import * as vscode from 'vscode';
import { SadsViewProvider } from './SadsViewProvider';
import { readArchitectureSettings, readScanSettings, registerScanProjectCommand } from './context/scanCommand';
import { AiService, ensureDisclosureAccepted, registerAiCommands, registerAiWebview } from './ai';
import { readAiModelSetting, readAiSettings } from './ai/commands';
import { ProjectAnalysisService, readContextLimits, registerContextPreviewCommand, registerDiagnoseGeminiCommand, registerRunUnderstandingCommand, registerUnderstandingCommands } from './understanding';

export function activate(
  context: vscode.ExtensionContext,
): void {
  // AI credentials (BYOK) live in SecretStorage, independent of SADS sign-in.
  const ai = registerAiCommands(context);
  const aiWebview = registerAiWebview(context, ai);

  // Shared structured-output boundary for Project Understanding (Phase 5.2).
  const aiService = new AiService({
    credentials: ai.credentials,
    registry: ai.registry,
    readConfig: readAiSettings,
    readModel: readAiModelSetting,
    ensureDisclosure: (providerId) => ensureDisclosureAccepted(context.globalState, vscode.window, providerId),
    log: ai.log,
  });
  registerUnderstandingCommands(context, { service: aiService, ui: vscode.window, log: ai.log });

  const provider = new SadsViewProvider(
  context.extensionUri,
  context,
  aiWebview,
);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      SadsViewProvider.viewType,
      provider,
      {
        webviewOptions: {
          retainContextWhenHidden: true,
        },
      },
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sads-agent.helloWorld',
      () => {
        void vscode.window.showInformationMessage(
          'SADS extension is ready.',
        );
      },
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sads-agent.openChat',
      async () => {
        await vscode.commands.executeCommand(
          'workbench.view.extension.sads',
        );
      },
    ),
  );

  registerScanProjectCommand(context, () =>
    provider.resolveRegisteredProject(),
  );

  // Project Understanding context preparation (Phase 5.3): local only.
  const analysisService = new ProjectAnalysisService({ readScanSettings, readArchitectureSettings });
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  const invalidate = () => analysisService.invalidate();
  context.subscriptions.push(watcher, watcher.onDidCreate(invalidate), watcher.onDidChange(invalidate), watcher.onDidDelete(invalidate));
  const readLimits = () => {
    const config = vscode.workspace.getConfiguration('sads.understanding');
    return readContextLimits((key) => config.get(key));
  };
  registerContextPreviewCommand(context, {
    resolveProject: () => provider.resolveRegisteredProject(),
    analysis: analysisService,
    readLimits,
  });

  // Project Understanding (Phase 5.4): six Gemini stages over the verified
  // context pack. Results stay in memory; nothing is sent to the backend.
  registerRunUnderstandingCommand(context, {
    resolveProject: () => provider.resolveRegisteredProject(),
    analysis: analysisService,
    readLimits,
    ai: aiService,
    hasApiKey: (providerId) => ai.credentials.hasApiKey(providerId),
    extensionVersion: String((context.extension.packageJSON as { version?: unknown }).version ?? '0.0.0'),
    log: ai.log,
  });

  // Manual Gemini diagnostics: asks before every phase that sends anything.
  registerDiagnoseGeminiCommand(context, {
    ai: aiService,
    hasApiKey: (providerId) => ai.credentials.hasApiKey(providerId),
    resolveProject: () => provider.resolveRegisteredProject(),
    analysis: analysisService,
    readLimits,
    log: ai.log,
  });

  console.log('SADS extension activated');
}

export function deactivate(): void {}
