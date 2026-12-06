import { CATEGORY_ORDER } from './rules';
import type {
  DetectionConfidence,
  SubprojectTechnologies,
  TechnologyCategory,
  TechnologyConflict,
  TechnologyReport,
  TechnologySummary,
  TechnologySummaryEntry,
} from './types';

const CONFIDENCE_RANK: Readonly<Record<DetectionConfidence, number>> = { confirmed: 3, likely: 2, possible: 1 };

/** Merge per-subproject detections into an overall summary. */
export function buildSummary(subprojects: readonly SubprojectTechnologies[]): TechnologySummary {
  const entries = new Map<string, TechnologySummaryEntry>();
  const languageFiles = new Map<string, number>();

  for (const sub of subprojects) {
    for (const tech of sub.technologies) {
      let entry = entries.get(tech.id);
      if (!entry) {
        entry = { id: tech.id, name: tech.name, category: tech.category, confidence: tech.confidence, subprojects: [], versions: [] };
        entries.set(tech.id, entry);
      }
      if (CONFIDENCE_RANK[tech.confidence] > CONFIDENCE_RANK[entry.confidence]) {
        entry.confidence = tech.confidence;
      }
      entry.subprojects.push(sub.path);
      if (tech.version?.declared || tech.version?.resolved) {
        entry.versions.push({ subproject: sub.path, declared: tech.version.declared, resolved: tech.version.resolved });
      }
      if (tech.category === 'language') {
        const fileEvidence = tech.evidence.find((e) => e.type === 'file-extension');
        const count = fileEvidence ? Number.parseInt(fileEvidence.detail, 10) : 0;
        languageFiles.set(tech.name, (languageFiles.get(tech.name) ?? 0) + (Number.isFinite(count) ? count : 0));
      }
    }
  }

  const technologies = [...entries.values()].sort(
    (a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.name.localeCompare(b.name),
  );
  const byCategory: Partial<Record<TechnologyCategory, string[]>> = {};
  for (const entry of technologies) {
    if (entry.confidence !== 'possible') {
      (byCategory[entry.category] ??= []).push(entry.id);
    }
  }

  const languages = [...languageFiles.entries()]
    .map(([name, files]) => ({ name, files }))
    .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));
  // Markup/styling languages are not considered "primary".
  const programming = languages.filter((l) => !['HTML', 'CSS', 'SCSS', 'Sass', 'Less'].includes(l.name) && l.files > 0);

  return {
    primaryLanguage: programming[0]?.name ?? null,
    languages,
    technologies,
    byCategory,
  };
}

/** Same technology locked (or declared) at different versions in different subprojects. */
export function findCrossSubprojectConflicts(subprojects: readonly SubprojectTechnologies[]): TechnologyConflict[] {
  const versions = new Map<string, { name: string; bySub: Map<string, string> }>();
  for (const sub of subprojects) {
    for (const tech of sub.technologies) {
      if (!tech.version || tech.category === 'runtime' || tech.category === 'package-manager') {
        continue;
      }
      const value = tech.version.resolved ?? tech.version.declared;
      if (!value || tech.evidence.some((e) => e.type === 'workspace-root-dependency')) {
        continue;
      }
      const entry = versions.get(tech.id) ?? { name: tech.name, bySub: new Map<string, string>() };
      entry.bySub.set(sub.path || '.', value);
      versions.set(tech.id, entry);
    }
  }
  const conflicts: TechnologyConflict[] = [];
  for (const [id, { name, bySub }] of versions) {
    if (new Set(bySub.values()).size > 1) {
      conflicts.push({
        kind: 'cross-subproject-versions',
        subproject: null,
        technology: id,
        message: `${name} versions differ between subprojects: ${[...bySub].map(([sub, v]) => `${sub} ${v}`).join(', ')}.`,
      });
    }
  }
  return conflicts;
}

function formatVersion(declared: string | null, resolved: string | null): string {
  if (resolved && declared) {
    return ` ${declared} (locked ${resolved})`;
  }
  return resolved ? ` locked ${resolved}` : declared ? ` ${declared}` : '';
}

/** Human-readable, local-only report for the SADS output channel. */
export function formatTechnologyReport(report: TechnologyReport): string {
  const lines: string[] = ['Technologies', `Primary language: ${report.summary.primaryLanguage ?? 'unknown'}`];

  for (const sub of report.subprojects) {
    lines.push(
      '',
      `[${sub.path || '.'}] ${sub.name} — ${sub.role}${sub.roleEvidence.length ? ` (${sub.roleEvidence.join('; ')})` : ''}`,
    );
    if (sub.workspaceRoot !== null) {
      lines.push(`  workspace member of ${sub.workspaceRoot || '.'}`);
    }
    for (const tech of sub.technologies) {
      const version = tech.version ? formatVersion(tech.version.declared, tech.version.resolved) : '';
      const marker = tech.confidence === 'confirmed' ? '' : ` [${tech.confidence}]`;
      const sources = [...new Set(tech.evidence.map((e) => e.type))].join(', ');
      lines.push(`  ${tech.category}: ${tech.name}${version}${marker} — ${sources}`);
    }
  }

  if (report.conflicts.length > 0) {
    lines.push('', 'Conflicts:', ...report.conflicts.map((c) => `  ${c.message}`));
  }
  if (report.warnings.length > 0) {
    lines.push('', 'Technology warnings:', ...report.warnings.map((w) => `  ${w}`));
  }
  lines.push('', 'Note: versions are declared ranges or lockfile pins; installation is not verified.');
  return lines.join('\n');
}
