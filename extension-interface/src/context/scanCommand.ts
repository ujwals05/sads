import * as vscode from 'vscode';

import {
  formatScanSummary,
  ProjectScanError,
  ScanCancelledError,
  scanProject,
  type ProjectScanResult,
  type RegisteredProjectRoot,
  type ScanOptions,
} from './scanner';
import { analyzeArchitecture, formatArchitectureReport, type ArchitectureReport } from './architecture';
import { detectTechnologies, formatTechnologyReport, type TechnologyReport } from './technology';

export const SCAN_PROJECT_COMMAND = 'sads-agent.scanProject';

/** Scan limits and options from the `sads.scanner.*` settings. */
export function readScanSettings(): Omit<ScanOptions, 'cancellation'> {
  const config = vscode.workspace.getConfiguration('sads.scanner');
  return {
    limits: {
      maxDepth: config.get<number>('maxDepth'),
      maxFiles: config.get<number>('maxFiles'),
      maxDirectories: config.get<number>('maxDirectories'),
      maxFileSizeBytes: (config.get<number>('maxFileSizeKB') ?? 1024) * 1024,
    },
    respectGitignore: config.get<boolean>('respectGitignore', true),
    extraExcludedDirectories: config
      .get<string[]>('excludeDirectories', [])
      .filter((name) => typeof name === 'string' && name.length > 0 && !name.includes('/')),
  };
}

/** Architecture analysis limits from the `sads.architecture.*` settings. */
export function readArchitectureSettings(): { maxSourceFiles?: number; maxTotalBytes?: number } {
  const config = vscode.workspace.getConfiguration('sads.architecture');
  const totalMB = config.get<number>('maxTotalMB');
  return {
    maxSourceFiles: config.get<number>('maxSourceFiles'),
    maxTotalBytes: typeof totalMB === 'number' ? totalMB * 1024 * 1024 : undefined,
  };
}

/**
 * Registers "SADS: Scan Project Structure". The scan runs locally with a
 * cancellable progress notification; the summary goes to the SADS output
 * channel. Nothing is uploaded. The latest result is kept in memory for
 * the (future) context engine.
 */
export function registerScanProjectCommand(
  context: vscode.ExtensionContext,
  resolveProject: () => Promise<RegisteredProjectRoot>,
): {
  getLastResult: () => ProjectScanResult | null;
  getLastTechnologyReport: () => TechnologyReport | null;
  getLastArchitectureReport: () => ArchitectureReport | null;
} {
  const output = vscode.window.createOutputChannel('SADS Project Scanner');
  context.subscriptions.push(output);

  let lastResult: ProjectScanResult | null = null;
  let lastTechnologies: TechnologyReport | null = null;
  let lastArchitecture: ArchitectureReport | null = null;
  let running = false;

  context.subscriptions.push(
    vscode.commands.registerCommand(SCAN_PROJECT_COMMAND, async () => {
      if (running) {
        void vscode.window.showInformationMessage('A SADS project scan is already running.');
        return;
      }
      running = true;
      try {
        const project = await resolveProject();
        const { result, technologies, architecture } = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `SADS: Scanning ${project.folderName}…`,
            cancellable: true,
          },
          async (progress, token) => {
            const scan = await scanProject(project.rootPath, { ...readScanSettings(), cancellation: token });
            progress.report({ message: 'Detecting technologies…' });
            // Reuses the scan: only allow-listed manifests/lockfiles it listed are read.
            const report = await detectTechnologies(scan, { cancellation: token });
            progress.report({ message: 'Analysing architecture…' });
            // Reuses the scan and technology report; reads only listed JS/TS sources within limits.
            const arch = await analyzeArchitecture(scan, report, {
              cancellation: token,
              limits: readArchitectureSettings(),
            });
            return { result: scan, technologies: report, architecture: arch };
          },
        );
        lastResult = result;
        lastTechnologies = technologies;
        lastArchitecture = architecture;
        output.clear();
        output.appendLine(`SADS project: ${project.projectName}`);
        output.appendLine(formatScanSummary(result));
        output.appendLine('');
        output.appendLine(formatTechnologyReport(technologies));
        output.appendLine('');
        output.appendLine(formatArchitectureReport(architecture));
        output.show(true);
        const truncated = Object.values(result.truncated).some(Boolean);
        void vscode.window.showInformationMessage(
          `SADS scanned ${result.stats.filesListed} files in ${project.folderName}` +
            (truncated ? ' (limits reached; see output).' : '.'),
        );
      } catch (error) {
        if (error instanceof ScanCancelledError) {
          void vscode.window.showInformationMessage('SADS project scan cancelled.');
          return;
        }
        const message =
          error instanceof ProjectScanError || error instanceof Error
            ? error.message
            : 'Project scan failed.';
        void vscode.window.showErrorMessage(`SADS: ${message}`);
      } finally {
        running = false;
      }
    }),
  );

  return {
    getLastResult: () => lastResult,
    getLastTechnologyReport: () => lastTechnologies,
    getLastArchitectureReport: () => lastArchitecture,
  };
}
