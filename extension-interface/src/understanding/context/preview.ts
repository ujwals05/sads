import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { ProjectScanError, ScanCancelledError, type RegisteredProjectRoot } from '../../context/scanner';
import type { ContextLimits, ContextPack } from '../contracts';
import type { ProjectAnalysisService } from './analysisService';
import { ContextCancelledError, prepareContextPack } from './prepare';

export const PREVIEW_CONTEXT_COMMAND = 'sads-agent.understanding.previewContext';

/** "~/…" for paths under the home directory, otherwise just the folder name. */
export function displayRoot(rootPath: string, homeDir = os.homedir()): string {
  const relative = path.relative(homeDir, rootPath);
  if (homeDir && relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    return `~/${relative.split(path.sep).join('/')}`;
  }
  return path.basename(rootPath);
}

const n = (value: number) => value.toLocaleString('en-US');

/**
 * Human-readable preview of a context pack. Shows what would be used and
 * why, never the excerpt text itself.
 */
export function formatContextPreview(pack: ContextPack, rootDisplay: string): string {
  const out: string[] = [];
  const push = (line = '') => out.push(line);
  const { audit, budget } = pack;

  push('SADS Understanding Context — local preview. Nothing has been sent to any AI provider or server.');
  push('');
  push(`Project:   ${pack.project.projectName}`);
  push(`Root:      ${pack.project.rootName} (${rootDisplay})`);
  push(`Pack:      ${pack.packId}, created ${pack.createdAt}, contract v${pack.schemaVersion}, sha256 ${pack.integrity.digest.slice(0, 16)}…`);
  push(`Analysis:  scanned ${pack.scan.scannedAt}${pack.scan.reusedAnalysis ? ' (reused cached analysis)' : ''}; ${n(pack.scan.filesListed)} files listed; ${pack.architecture.modules.length} modules; ${pack.architecture.entryPoints.length} entry points`);
  if (pack.project.primaryLanguage) {
    push(`Language:  ${pack.project.primaryLanguage}`);
  }
  const techs = pack.technologies.filter((t) => t.confidence !== 'possible').slice(0, 12).map((t) => t.name);
  if (techs.length > 0) {
    push(`Stack:     ${techs.join(', ')}${pack.technologies.length > techs.length ? ', …' : ''}`);
  }
  push('');

  push('Files');
  push(`  Considered: ${n(audit.filesConsidered)}   Eligible: ${n(audit.filesEligible)}   Selected: ${n(audit.filesSelected)}   Excluded: ${n(audit.filesExcluded)}`);
  push('');

  push('Budget');
  push(`  Used: ${n(budget.usedCharacters)} of ${n(budget.limits.maxTotalCharacters)} characters (~${n(budget.estimatedTokens)} tokens, estimated as ${budget.tokenEstimate})`);
  push(`  Per file: at most ${n(budget.limits.maxCharactersPerFile)} characters. Tests included: ${budget.limits.includeTests ? 'yes' : 'no'}. AI requests reserved for later: ${budget.limits.maxAiRequests}.`);
  for (const stage of budget.perStage) {
    push(`  ${stage.stage.padEnd(14)} ${n(stage.characters).padStart(9)} / ${n(budget.limits.maxCharactersPerStage)} chars, ~${n(stage.estimatedTokens)} tokens, ${stage.excerpts} excerpt(s)`);
  }
  push('');

  push('Redaction and truncation');
  const kinds = audit.redactions.byKind.map((k) => `${k.kind} ${k.count}`).join(', ');
  push(`  Redactions: ${audit.redactions.total} in ${audit.redactions.files} file(s)${kinds ? ` (${kinds})` : ''}`);
  push(`  Files shortened to excerpts: ${audit.truncatedFiles}. Scan truncated: ${pack.scan.truncated ? 'yes' : 'no'}. Architecture truncated: ${pack.architecture.truncated ? 'yes' : 'no'}. Context limit reached: ${budget.limitReached ? 'yes' : 'no'}.`);
  push('');

  push('Selected files by module');
  const excerptsByPath = new Map<string, ContextPack['excerpts'][number][]>();
  for (const e of pack.excerpts) {
    excerptsByPath.set(e.path, [...(excerptsByPath.get(e.path) ?? []), e]);
  }
  const selected = pack.candidates.filter((c) => c.selected);
  const groups = new Map<string, typeof selected>();
  for (const c of selected) {
    const key = c.moduleId ?? '';
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const moduleOrder = [...pack.selectedModules.map((m) => m.moduleId), ...[...groups.keys()].filter((k) => k !== '' && !pack.selectedModules.some((m) => m.moduleId === k))];
  if (groups.has('')) {
    moduleOrder.unshift('');
  }
  for (const key of moduleOrder) {
    const files = groups.get(key);
    if (!files) {
      continue;
    }
    push(`  ${key === '' ? '[project-level files]' : `[${key}]`}`);
    for (const c of files) {
      push(`    ${c.path} — ${c.role}, score ${c.score}`);
      push(`      why: ${c.reasons.map((r) => r.detail === '-' ? r.code : `${r.code} (${r.detail}${r.evidence?.line ? `, line ${r.evidence.line}` : ''})`).join('; ')}`);
      for (const e of excerptsByPath.get(c.path) ?? []) {
        const extras = [
          `${n(e.content.length)} chars`,
          e.wholeFile ? 'whole file' : `of ${e.totalLines} lines`,
          e.redactions > 0 ? `${e.redactions} redaction(s)` : '',
          e.truncatedLines > 0 ? `${e.truncatedLines} long line(s) shortened` : '',
        ].filter(Boolean);
        push(`      ${e.id}: lines ${e.startLine}-${e.endLine} (${extras.join(', ')}) → ${e.stages.join(', ')}`);
      }
    }
  }
  if (selected.length === 0) {
    push('  (none)');
  }
  push('');

  push('Exclusions');
  for (const { reason, count } of audit.exclusionCounts) {
    const examples = audit.exclusionExamples.filter((x) => x.reason === reason).map((x) => x.path);
    push(`  ${reason}: ${count}${examples.length > 0 ? ` — e.g. ${examples.slice(0, 5).join(', ')}${count > Math.min(5, examples.length) ? ', …' : ''}` : ''}`);
  }
  if (audit.exclusionCounts.length === 0) {
    push('  (none)');
  }
  const skipped = pack.scan.skipped.map((s) => `${s.reason} ${s.count}`).join(', ');
  if (skipped) {
    push(`  Not listed by the scanner (counts only): ${skipped}`);
  }
  push('');

  push('Warnings');
  for (const warning of pack.warnings) {
    push(`  - ${warning}`);
  }
  if (pack.warnings.length === 0) {
    push('  (none)');
  }
  return out.join('\n');
}

export interface PreviewUi {
  showInformationMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  showWarningMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  showErrorMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  withProgress<R>(
    options: vscode.ProgressOptions,
    task: (progress: vscode.Progress<{ message?: string }>, token: vscode.CancellationToken) => Thenable<R>,
  ): Thenable<R>;
}

export interface PreviewOutput {
  clear(): void;
  appendLine(value: string): void;
  show(preserveFocus?: boolean): void;
}

export interface PreviewContextDeps {
  /** `vscode.workspace.isTrusted`. */
  isTrusted: () => boolean;
  resolveProject: () => Promise<RegisteredProjectRoot>;
  analysis: Pick<ProjectAnalysisService, 'analyze'>;
  readLimits: () => { limits: ContextLimits; warnings: string[] };
  ui: PreviewUi;
  output: PreviewOutput;
  homeDir?: string;
  now?: () => number;
}

/**
 * "SADS: Preview Understanding Context". Prepares the context pack locally
 * and shows it in an output channel. Never contacts an AI provider.
 */
export function createPreviewContextCommand(deps: PreviewContextDeps): () => Promise<ContextPack | undefined> {
  let running = false;
  return async () => {
    if (!deps.isTrusted()) {
      void deps.ui.showWarningMessage('SADS does not read project source in an untrusted workspace. Trust this workspace to preview the understanding context.');
      return undefined;
    }
    if (running) {
      void deps.ui.showInformationMessage('SADS is already preparing the understanding context.');
      return undefined;
    }
    running = true;
    try {
      const project = await deps.resolveProject();
      const { limits, warnings } = deps.readLimits();
      const pack = await deps.ui.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `SADS: Preparing understanding context for ${project.folderName}…`, cancellable: true },
        async (progress, token) => {
          const analysis = await deps.analysis.analyze(project.rootPath, { cancellation: token, onProgress: (message) => progress.report({ message }) });
          progress.report({ message: 'Selecting and reading files…' });
          return prepareContextPack({ project, analysis, limits, warnings, cancellation: token, now: deps.now });
        },
      );
      deps.output.clear();
      deps.output.appendLine(formatContextPreview(pack, displayRoot(project.rootPath, deps.homeDir)));
      deps.output.show(true);
      void deps.ui.showInformationMessage(
        `SADS prepared ${pack.excerpts.length} excerpt(s) from ${pack.audit.filesSelected} file(s) (${pack.budget.usedCharacters.toLocaleString('en-US')} characters, ~${pack.budget.estimatedTokens.toLocaleString('en-US')} tokens). Nothing was sent.`,
      );
      return pack;
    } catch (error) {
      if (error instanceof ContextCancelledError || error instanceof ScanCancelledError) {
        void deps.ui.showInformationMessage('SADS context preview cancelled.');
        return undefined;
      }
      const message = error instanceof ProjectScanError || error instanceof Error ? error.message : 'Context preparation failed.';
      void deps.ui.showErrorMessage(`SADS: ${message}`);
      return undefined;
    } finally {
      running = false;
    }
  };
}

/** Registers "SADS: Preview Understanding Context". */
export function registerContextPreviewCommand(
  context: Pick<vscode.ExtensionContext, 'subscriptions'>,
  deps: Pick<PreviewContextDeps, 'resolveProject' | 'analysis' | 'readLimits'>,
): void {
  const output = vscode.window.createOutputChannel('SADS Understanding Context');
  context.subscriptions.push(output);
  const command = createPreviewContextCommand({
    ...deps,
    isTrusted: () => vscode.workspace.isTrusted,
    ui: vscode.window,
    output,
  });
  context.subscriptions.push(vscode.commands.registerCommand(PREVIEW_CONTEXT_COMMAND, command));
}
