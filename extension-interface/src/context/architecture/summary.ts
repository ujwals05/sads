import type { ArchitectureReport } from './types';

const MAX_LIST = 15;

function marker(confidence: 'confirmed' | 'inferred'): string {
  return confidence === 'confirmed' ? '' : ' [inferred]';
}

function shortModule(id: string): string {
  return id.replace(/^\.::/, '').replace('::', ': ');
}

/** Human-readable, local-only architecture report for the SADS output channel. */
export function formatArchitectureReport(report: ArchitectureReport): string {
  const { stats } = report;
  const skipped = Object.entries(stats.filesSkipped)
    .map(([reason, count]) => `${reason}=${count}`)
    .join(', ');
  const lines: string[] = [
    'Architecture',
    `Analysed ${stats.filesAnalyzed} source + ${stats.schemaFilesAnalyzed} schema files (${stats.bytesRead} bytes) in ${report.durationMs} ms; ` +
      `${stats.fileEdges} internal imports, ${stats.externalImports} external, ${stats.unresolvedImports} unresolved.`,
  ];
  if (skipped) {
    lines.push(`Skipped: ${skipped}`);
  }
  if (stats.truncated) {
    lines.push('Analysis limits were reached; results are partial.');
  }

  for (const sub of report.subprojects) {
    lines.push('', `[${sub.path || '.'}] ${sub.name} — ${sub.role}; source root ${sub.sourceRoot || '.'}; ${sub.files} files`);
    for (const alias of sub.aliases.slice(0, 5)) {
      lines.push(`  alias ${alias.pattern} -> ${alias.targets.join(', ')} (${alias.config})`);
    }
    for (const id of sub.modules) {
      const module = report.modules.find((m) => m.id === id);
      if (!module) {
        continue;
      }
      const responsibilities = module.responsibilities
        .map((r) => `${r.label}${r.confidence === 'inferred' ? '?' : ''}`)
        .join(', ');
      const layers = Object.entries(module.layers)
        .map(([layer, count]) => `${layer}:${count}`)
        .join(' ');
      lines.push(
        `  module ${module.name} (${module.files.length} files)${marker(module.confidence)}${module.generated ? ' [generated]' : ''}` +
          (responsibilities ? ` — ${responsibilities}` : ''),
      );
      if (layers) {
        lines.push(`    layers: ${layers}`);
      }
      if (module.dependsOn.length > 0) {
        lines.push(`    depends on: ${module.dependsOn.map(shortModule).slice(0, 8).join(', ')}`);
      }
    }
  }

  lines.push('', 'Entry points:');
  if (report.entryPoints.length === 0) {
    lines.push('  (none identified)');
  }
  for (const entry of report.entryPoints.slice(0, MAX_LIST)) {
    lines.push(
      `  ${entry.file} (${entry.kinds.join(', ')})${marker(entry.confidence)} -> ${entry.reachableModules.length} module(s), ${entry.reachableFiles} file(s)`,
    );
    if (entry.directModules.length > 0) {
      lines.push(`    imports: ${entry.directModules.map(shortModule).slice(0, 6).join(', ')}`);
    }
  }

  if (report.graph.moduleEdges.length > 0) {
    lines.push('', 'Strongest module relationships:');
    for (const edge of report.graph.moduleEdges.slice(0, 10)) {
      lines.push(`  ${shortModule(edge.from)} -> ${shortModule(edge.to)} (${edge.weight} import(s))${edge.crossSubproject ? ' [cross-subproject]' : ''}`);
    }
  }
  if (report.hubs.length > 0) {
    lines.push('', 'Most imported files:');
    for (const hub of report.hubs.slice(0, 8)) {
      lines.push(`  ${hub.file} (imported by ${hub.importedBy})`);
    }
  }

  const cycles = [...report.cycles.modules.map((c) => ({ c, level: 'module' })), ...report.cycles.files.map((c) => ({ c, level: 'file' }))];
  lines.push('', `Circular dependencies: ${report.cycles.modules.length} module-level, ${report.cycles.files.length} file-level`);
  for (const { c, level } of cycles.slice(0, MAX_LIST)) {
    const nodes = level === 'module' ? c.nodes.map(shortModule) : c.nodes;
    lines.push(`  ${level}: ${[...nodes, nodes[0]].join(' -> ')}${c.generatedOnly ? ' [generated code]' : ''}`);
  }

  if (report.unresolvedImports.length > 0) {
    lines.push('', 'Unresolved imports:');
    for (const u of report.unresolvedImports.slice(0, MAX_LIST)) {
      lines.push(`  ${u.file}:${u.line} ${u.specifier ?? '(dynamic expression)'} — ${u.reason}`);
    }
    if (stats.unresolvedImports > MAX_LIST) {
      lines.push(`  … ${stats.unresolvedImports - MAX_LIST} more`);
    }
  }

  const undeclared = report.externalPackages.filter((p) => p.declared === false);
  if (undeclared.length > 0) {
    lines.push('', 'Imported but not declared in package.json:');
    for (const p of undeclared.slice(0, MAX_LIST)) {
      lines.push(`  [${p.subproject || '.'}] ${p.packageName} (${p.files[0]})`);
    }
  }

  if (report.warnings.length > 0) {
    lines.push('', 'Architecture warnings:', ...report.warnings.slice(0, MAX_LIST).map((w) => `  ${w}`));
  }
  lines.push('', 'Note: [inferred] findings rest on naming or partial evidence; others are backed by code content or structure.');
  return lines.join('\n');
}
