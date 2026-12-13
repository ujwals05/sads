import * as vscode from 'vscode';

import { AiError, aiErrorDiagnostics, describeAiError } from '../ai/errors';
import type { AiService, StructuredGenerationRequest } from '../ai/service';
import { AI_CONFIG_BOUNDS } from '../ai/config';
import { createModelContracts, type AiProjectOverview } from './contracts';

export const STRUCTURED_OUTPUT_SMOKE_TEST_COMMAND = 'sads-agent.understanding.testStructuredOutput';

/**
 * Everything the structured-output smoke test sends: fixed synthetic text.
 * No workspace files, paths, project names or user data are read or sent.
 */
export const SYNTHETIC_SMOKE_TEST = {
  excerptId: 'E1',
  excerpt: [
    '# Synthetic Test Project',
    '',
    'Purpose: Demonstrate structured JSON generation.',
    'This text is synthetic test data from the SADS extension. It contains no real project data.',
  ].join('\n'),
  instructions: [
    'You describe a software project using only the supplied excerpts.',
    'Return JSON that matches the response schema exactly.',
    'Cite evidence only with the excerpt IDs supplied. Use null for unknown line numbers or quotes.',
    'Keep every text short.',
  ].join(' '),
} as const;

/** Synthetic runs use a larger budget than the defaults (thinking models spend tokens before answering). */
const SMOKE_MIN_OUTPUT_TOKENS = 8192;
const SMOKE_MIN_TIMEOUT_MS = 180_000;

export function syntheticSmokeTestRequest(): StructuredGenerationRequest<AiProjectOverview> {
  const contracts = createModelContracts({ excerptIds: [SYNTHETIC_SMOKE_TEST.excerptId], moduleIds: [] });
  return {
    output: {
      name: 'sads_synthetic_overview',
      description: 'Project overview for a synthetic test project.',
      schema: contracts.overview(),
    },
    instructions: SYNTHETIC_SMOKE_TEST.instructions,
    input: [
      {
        role: 'user',
        content: `Excerpt ${SYNTHETIC_SMOKE_TEST.excerptId} (README.md, lines 1-4):\n${SYNTHETIC_SMOKE_TEST.excerpt}\n\nDescribe this project.`,
      },
    ],
  };
}

export interface SmokeTestUi {
  showInformationMessage(message: string, options?: vscode.MessageOptions, ...items: string[]): Thenable<string | undefined>;
  showErrorMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  withProgress<R>(
    options: vscode.ProgressOptions,
    task: (progress: vscode.Progress<{ message?: string }>, token: vscode.CancellationToken) => Thenable<R>,
  ): Thenable<R>;
}

export interface SmokeTestDeps {
  service: Pick<AiService, 'resolveTarget' | 'generateStructured'>;
  ui: SmokeTestUi;
  log?: (line: string) => void;
}

const SEND = 'Send Synthetic Test';

/**
 * Manually triggered check that the provider accepts a SADS contract schema
 * and that its reply passes Zod validation. Never runs automatically.
 */
export function createStructuredOutputSmokeTest(deps: SmokeTestDeps): () => Promise<void> {
  return async () => {
    const { service, ui, log } = deps;
    try {
      const target = service.resolveTarget();
      const request = syntheticSmokeTestRequest();
      const choice = await ui.showInformationMessage(
        `Send a synthetic structured-output test to ${target.providerName} (${target.model})?`,
        {
          modal: true,
          detail: [
            'Only this fixed synthetic text is sent. No project files are read or sent.',
            '',
            SYNTHETIC_SMOKE_TEST.excerpt,
            '',
            'SADS checks that the provider accepts the output schema and that the reply passes validation.',
          ].join('\n'),
        },
        SEND,
      );
      if (choice !== SEND) {
        void ui.showInformationMessage('SADS: Structured-output test cancelled. Nothing was sent.');
        return;
      }

      const timeoutMs = Math.min(Math.max(target.config.requestTimeoutMs, SMOKE_MIN_TIMEOUT_MS), AI_CONFIG_BOUNDS.requestTimeoutSeconds.max * 1000);
      const maxOutputTokens = Math.min(Math.max(target.config.maxOutputTokens, SMOKE_MIN_OUTPUT_TOKENS), AI_CONFIG_BOUNDS.maxOutputTokens.max);
      log?.(`Structured-output smoke test: model=${target.model}, timeout=${Math.round(timeoutMs / 1000)} s, maxOutputTokens=${maxOutputTokens}`);

      const result = await ui.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `SADS: Testing structured output (${target.model})…`, cancellable: true },
        async (_progress, token) => {
          const controller = new AbortController();
          const subscription = token.onCancellationRequested(() => controller.abort());
          try {
            return await service.generateStructured(request, { signal: controller.signal, timeoutMs, maxOutputTokens });
          } finally {
            subscription.dispose();
          }
        },
      );

      const claims = [result.data.purpose, result.data.problemSolved, result.data.projectType.claim, ...result.data.targetUsers, ...result.data.goals, ...result.data.keyCapabilities];
      const refs = claims.reduce((sum, claim) => sum + claim.evidence.length, 0);
      const elapsed = result.elapsedMs !== undefined ? `, ${(result.elapsedMs / 1000).toFixed(1)} s` : '';
      const tokens = result.usage ? `, ${result.usage.totalTokens} tokens` : '';
      log?.(`Structured-output smoke test passed: model=${result.model}, claims=${claims.length}, evidenceRefs=${refs}${elapsed ? `, elapsed=${elapsed.slice(2)}` : ''}`);
      void ui.showInformationMessage(
        `SADS: ${target.providerName} accepted the output schema and the reply passed validation (model ${result.model}${tokens}${elapsed}; ${claims.length} claims, ${refs} evidence references).`,
      );
    } catch (error) {
      const diagnostics = aiErrorDiagnostics(error);
      log?.(`Structured-output smoke test ended: ${diagnostics}`);
      if (error instanceof AiError && error.code === 'cancelled') {
        void ui.showInformationMessage(`SADS: Structured-output test cancelled. ${describeAiError(error)}`);
      } else {
        void ui.showErrorMessage(`SADS: Structured-output test failed. ${describeAiError(error)} [${diagnostics}]`);
      }
    }
  };
}

export function registerUnderstandingCommands(context: Pick<vscode.ExtensionContext, 'subscriptions'>, deps: SmokeTestDeps): void {
  context.subscriptions.push(vscode.commands.registerCommand(STRUCTURED_OUTPUT_SMOKE_TEST_COMMAND, createStructuredOutputSmokeTest(deps)));
}
