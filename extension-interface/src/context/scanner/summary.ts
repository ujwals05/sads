import type { DirectoryNode, ProjectScanResult } from './types';

const MAX_TREE_LINES = 80;

function renderTree(node: DirectoryNode, maxDepth: number, lines: string[], indent = ''): void {
  for (const dir of node.directories) {
    if (lines.length >= MAX_TREE_LINES) {
      return;
    }
    const note = dir.truncatedBy ? ` (${dir.truncatedBy})` : dir.unreadable ? ' (unreadable)' : '';
    lines.push(`${indent}${dir.name}/${note}`);
    if (dir.depth < maxDepth) {
      renderTree(dir, maxDepth, lines, `${indent}  `);
    }
  }
  for (const file of node.files) {
    if (lines.length >= MAX_TREE_LINES) {
      return;
    }
    lines.push(`${indent}${file}`);
  }
}

/** Human-readable, local-only summary of a scan (for the SADS output channel). */
export function formatScanSummary(result: ProjectScanResult): string {
  const { stats, truncated, summary } = result;
  const lines: string[] = [
    `Project scan: ${result.rootName}`,
    `Root: ${result.rootPath}`,
    `Scanned at ${result.scannedAt} in ${result.durationMs} ms`,
    `Ecosystem: ${summary.ecosystem}; language: ${summary.language ?? 'unknown'}`,
    `Files: ${stats.filesListed}; directories: ${stats.directoriesVisited}; symlinks (not followed): ${stats.symlinksSkipped}`,
    `Skipped: ${Object.entries(stats.skipped)
      .map(([reason, count]) => `${reason}=${count}`)
      .join(', ')}`,
    `Limits: depth ${result.limits.maxDepth}, files ${result.limits.maxFiles}, directories ${result.limits.maxDirectories}, file size ${result.limits.maxFileSizeBytes} bytes`,
  ];

  const hit = Object.entries(truncated)
    .filter(([, value]) => value)
    .map(([key]) => key);
  if (hit.length > 0) {
    lines.push(`Truncated: ${hit.join(', ')}`);
  }

  lines.push('', 'Important files:');
  lines.push(...(result.importantFiles.length ? result.importantFiles.map((f) => `  [${f.kind}] ${f.path}`) : ['  (none)']));

  lines.push('', 'Entry points:');
  lines.push(
    ...(result.entryPoints.length
      ? result.entryPoints.map(
          (e) =>
            `  ${e.path} (${e.source}${e.exists ? '' : ', not in scan'}${e.sourcePath ? `, source: ${e.sourcePath}` : ''})`,
        )
      : ['  (none detected)']),
  );

  const tree: string[] = [];
  renderTree(result.tree, 2, tree, '  ');
  lines.push('', 'Structure (top levels):', ...tree);
  if (tree.length >= MAX_TREE_LINES) {
    lines.push('  …');
  }

  if (result.warnings.length > 0) {
    lines.push('', 'Warnings:', ...result.warnings.map((w) => `  ${w}`));
  }
  return lines.join('\n');
}
