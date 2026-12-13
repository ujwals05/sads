import * as vscode from 'vscode';

import { AiError, describeAiError } from '../../ai/errors';
import type { AiService, ResolvedAiTarget } from '../../ai/service';
import { ProjectScanError, ScanCancelledError, type RegisteredProjectRoot } from '../../context/scanner';
import { STAGE_ORDER, type ContextLimits, type ContextPack, type ProjectUnderstandingResult } from '../contracts';
import type { ProjectAnalysisService } from '../context/analysisService';
import { ContextCancelledError, prepareContextPack } from '../context/prepare';
import { displayRoot, formatContextPreview } from '../context/preview';
import { formatUnderstanding } from './format';
import { UnderstandingError, runProjectUnderstanding, type UnderstandingDeps } from './orchestrator';

export const RUN_UNDERSTANDING_COMMAND = 'sads-agent.understanding.run';
export const SEND_CHOICE = 'Send to Gemini';
export const PREVIEW_CHOICE = 'Show Context Preview';

export interface UnderstandingUi {
  showInformationMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  showWarningMessage(message: string, options: vscode.MessageOptions, ...items: string[]): Thenable<string | undefined>;
  showErrorMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  withProgress<R>(
    options: vscode.ProgressOptions,
    task: (progress: vscode.Progress<{ message?: string; increment?: number }>, token: vscode.CancellationToken) => Thenable<R>,
  ): Thenable<R>;
}

export interface UnderstandingOutput {
  clear(): void;
  appendLine(value: string): void;
  show(preserveFocus?: boolean): void;
}

export interface RunUnderstandingDeps {
  isTrusted: () => boolean;
  resolveProject: () => Promise<RegisteredProjectRoot>;
  analysis: Pick<ProjectAnalysisService, 'analyze'>;
  readLimits: () => { limits: ContextLimits; warnings: string[] };
  ai: Pick<AiService, 'generateStructured' | 'resolveTarget'>;
  hasApiKey: (providerId: ResolvedAiTarget['providerId']) => Promise<boolean>;
  ui: UnderstandingUi;
  output: UnderstandingOutput;
  extensionVersion: string;
  log?: (line: string) => void;
  homeDir?: string;
  now?: () => number;
  sleep?: UnderstandingDeps['sleep'];
}

export interface UnderstandingSession {
  run: () => Promise<ProjectUnderstandingResult | undefined>;
  /** The latest result of this window (memory only; never persisted). */
  lastResult: () => ProjectUnderstandingResult | null;
}

function confirmationDetail(pack: ContextPack, providerName: string): string {
  const files = [...new Set(pack.excerpts.map((e) => e.path))];
  return [
    `SADS will send ${pack.excerpts.length} redacted excerpt(s) from ${files.length} selected file(s) (${pack.budget.usedCharacters.toLocaleString('en-US')} characters, ~${pack.budget.estimatedTokens.toLocaleString('en-US')} tokens) to ${providerName} in up to ${pack.budget.limits.maxAiRequests} requests, together with SADS's own analysis summary (module names, technologies, entry points).`,
    'No other files are sent. Results are shown in VS Code and kept in memory only; nothing is saved to the SADS backend.',
    '',
    `Files: ${files.slice(0, 12).join(', ')}${files.length > 12 ? `, and ${files.length - 12} more` : ''}`,
    `Redactions: ${pack.audit.redactions.total}. Use "${PREVIEW_CHOICE}" to see every file, reason and line range first.`,
  ].join('\n');
}

/**
 * "SADS: Run Project Understanding". Prepares the context locally, asks
 * before sending anything, runs the six stages with progress and shows the
 * result in an output channel.
 */
export function createRunUnderstandingCommand(deps: RunUnderstandingDeps): UnderstandingSession {
  let running = false;
  let last: ProjectUnderstandingResult | null = null;

  const run = async (): Promise<ProjectUnderstandingResult | undefined> => {
    if (!deps.isTrusted()) {
      void deps.ui.showWarningMessage('SADS does not read or send project source in an untrusted workspace. Trust this workspace to run Project Understanding.', { modal: false });
      return undefined;
    }
    if (running) {
      void deps.ui.showInformationMessage('SADS Project Understanding is already running.');
      return undefined;
    }
    running = true;
    try {
      const project = await deps.resolveProject();
      const target = deps.ai.resolveTarget();
      if (!(await deps.hasApiKey(target.providerId))) {
        void deps.ui.showWarningMessage(`SADS: No ${target.providerName} API key is configured. Run "SADS: Set Gemini API Key" first.`, { modal: false });
        return undefined;
      }

      const { limits, warnings } = deps.readLimits();
      const pack = await deps.ui.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `SADS: Preparing context for ${project.folderName}…`, cancellable: true },
        async (progress, token) => {
          const analysis = await deps.analysis.analyze(project.rootPath, { cancellation: token, onProgress: (message) => progress.report({ message }) });
          progress.report({ message: 'Selecting and reading files…' });
          return prepareContextPack({ project, analysis, limits, warnings, cancellation: token, now: deps.now });
        },
      );
      if (pack.excerpts.length === 0) {
        void deps.ui.showWarningMessage('SADS found no files it could use as context for this project. Nothing was sent.', { modal: false });
        return undefined;
      }

      const choice = await deps.ui.showWarningMessage(
        `Send project excerpts to ${target.providerName} (${target.model})?`,
        { modal: true, detail: confirmationDetail(pack, target.providerName) },
        SEND_CHOICE,
        PREVIEW_CHOICE,
      );
      if (choice === PREVIEW_CHOICE) {
        deps.output.clear();
        deps.output.appendLine(formatContextPreview(pack, displayRoot(project.rootPath, deps.homeDir)));
        deps.output.show(true);
        void deps.ui.showInformationMessage('SADS: Context preview shown. Nothing was sent; run the command again to send it.');
        return undefined;
      }
      if (choice !== SEND_CHOICE) {
        void deps.ui.showInformationMessage('SADS Project Understanding cancelled. Nothing was sent.');
        return undefined;
      }

      const result = await deps.ui.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `SADS: Understanding ${project.folderName}`, cancellable: true },
        async (progress, token) => {
          const controller = new AbortController();
          const subscription = token.onCancellationRequested(() => controller.abort());
          let reported = 0;
          try {
            return await runProjectUnderstanding(
              pack,
              {
                ai: deps.ai,
                extensionVersion: deps.extensionVersion,
                now: deps.now,
                sleep: deps.sleep,
                log: deps.log,
                onProgress: (p) => {
                  const increment = Math.max(0, ((p.index - 1) / STAGE_ORDER.length) * 100 - reported);
                  reported += increment;
                  progress.report({ message: `Stage ${p.index}/${p.total}: ${p.label}${p.attempt > 1 ? ` (retry ${p.attempt - 1})` : ''}…`, increment });
                },
              },
              { signal: controller.signal },
            );
          } finally {
            subscription.dispose();
          }
        },
      );
      last = result;
      deps.output.clear();
      deps.output.appendLine(formatUnderstanding(result, project.projectName));
      deps.output.show(true);
      const claims = result.stages.validation.data?.claimsTotal;
      const summary = `${result.usage.requests} request(s), ${(result.usage.inputTokens + result.usage.outputTokens).toLocaleString('en-US')} tokens${claims !== undefined ? `, ${claims} claims` : ''}`;
      if (result.status === 'complete') {
        void deps.ui.showInformationMessage(`SADS Project Understanding complete (${summary}). See the output for details.`);
      } else if (result.status === 'cancelled') {
        void deps.ui.showInformationMessage(`SADS Project Understanding cancelled (${summary}). Partial results are shown in the output.`);
      } else {
        void deps.ui.showWarningMessage(`SADS Project Understanding ${result.status === 'partial' ? 'finished with gaps' : 'failed'} (${summary}). See the output for details.`, { modal: false });
      }
      return result;
    } catch (error) {
      if (error instanceof ContextCancelledError || error instanceof ScanCancelledError || (error instanceof AiError && error.code === 'cancelled')) {
        void deps.ui.showInformationMessage(`SADS Project Understanding cancelled.${error instanceof AiError ? ` ${describeAiError(error)}` : ''}`);
        return undefined;
      }
      const message =
        error instanceof AiError ? describeAiError(error) : error instanceof UnderstandingError || error instanceof ProjectScanError || error instanceof Error ? error.message : 'Project Understanding failed.';
      void deps.ui.showErrorMessage(`SADS: ${message}`);
      return undefined;
    } finally {
      running = false;
    }
  };
  return { run, lastResult: () => last };
}

export function registerRunUnderstandingCommand(
  context: Pick<vscode.ExtensionContext, 'subscriptions'>,
  deps: Omit<RunUnderstandingDeps, 'isTrusted' | 'ui' | 'output'>,
): UnderstandingSession {
  const output = vscode.window.createOutputChannel('SADS Project Understanding');
  context.subscriptions.push(output);
  const session = createRunUnderstandingCommand({ ...deps, isTrusted: () => vscode.workspace.isTrusted, ui: vscode.window, output });
  context.subscriptions.push(vscode.commands.registerCommand(RUN_UNDERSTANDING_COMMAND, session.run));
  return session;
}
