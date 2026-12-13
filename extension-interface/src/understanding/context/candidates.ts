import type { ArchitecturalLayer, ArchitectureReport, Evidence, LayerFinding } from '../../context/architecture';
import { isSensitiveFileName, type FileEntry, type ImportantFileKind, type ProjectScanResult } from '../../context/scanner';
import type { CandidateRole, ContextLimits, ExcerptKind, ExcerptStage, ExclusionReason, SelectionReason } from '../contracts';
import { SADS_OUTPUT_DIRECTORY, SADS_PROJECT_FILE } from './analysisService';

/**
 * Deterministic candidate selection: which scanned files may be excerpted,
 * how relevant each one is, and in which order they are taken.
 *
 * Scores come from the deterministic analysis (entry points, architecture
 * layers with their confidence, import fan-in, scanner classification).
 * A name alone never makes a file important: layer findings backed only by
 * naming conventions count for less than half of content-backed ones.
 */

/** File names the context engine may read (also checked by the safe reader). */
export const EXCERPT_READABLE =
  /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro|py|go|java|kt|rb|rs|cs|php|swift|md|mdx|rst|txt|adoc|prisma|sql|graphql|gql|proto|json|ya?ml|toml)$|^(dockerfile|containerfile)(\..+)?$/i;

const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro|py|go|java|kt|rb|rs|cs|php|swift)$/i;
const DOC_EXT = /\.(md|mdx|rst|txt|adoc)$/i;
const SCHEMA_FILE = /\.(prisma|sql|graphql|gql|proto)$|^(openapi|swagger)\.(ya?ml|json)$/i;
const TEST_PATH = /(^|\/)(__tests__|__mocks__|tests?|specs?|e2e|cypress|fixtures?|__snapshots__)\//i;
const TEST_NAME = /\.(test|spec|e2e|cy)\.[^.]+$/i;
const STORY_NAME = /\.stories\.[^.]+$/i;
const GENERATED_PATH = /(^|\/)(__generated__|generated)\/|\.(generated|gen)\.[^./]+$|(_pb|\.pb)\.[^./]+$/i;
const TS_EXT = ['.ts', '.tsx', '.mts', '.cts'];
const MIGRATION_PATH = /(^|\/)migrations?\//i;

export const MAX_FILES_PER_MODULE = 5;
const MIN_SCORE = 8;
const MIN_COVERAGE_SCORE = 12;

export interface Candidate {
  path: string;
  file: FileEntry;
  moduleId: string | null;
  role: CandidateRole;
  kind: ExcerptKind;
  score: number;
  reasons: SelectionReason[];
  stages: ExcerptStage[];
  /** Lines the analysis points at (route registration, handlers, DB calls, ...). */
  anchorLines: number[];
  /** Picked as its module's representative in the first coverage round. */
  moduleRepresentative: boolean;
}

export interface Exclusion {
  path: string;
  moduleId: string | null;
  reason: ExclusionReason;
  /** The excluded file was scored (for preview). */
  candidate?: Candidate;
}

const LAYER_WEIGHT: Partial<Record<ArchitecturalLayer, number>> = {
  route: 60,
  controller: 55,
  schema: 60,
  bootstrap: 50,
  service: 50,
  database: 45,
  repository: 45,
  'api-client': 45,
  page: 45,
  model: 35,
  middleware: 35,
  hook: 35,
  validation: 25,
  component: 25,
  config: 15,
  'type-definitions': 8,
};

const LAYER_ROLE: Partial<Record<ArchitecturalLayer, CandidateRole>> = {
  route: 'route',
  controller: 'controller',
  schema: 'schema',
  bootstrap: 'bootstrap',
  service: 'service',
  database: 'database',
  repository: 'repository',
  'api-client': 'api-client',
  page: 'page',
  model: 'model',
  middleware: 'middleware',
  hook: 'hook',
  validation: 'validation',
  component: 'component',
};

const ROLE_STAGES: Record<CandidateRole, ExcerptStage[]> = {
  readme: ['overview', 'features'],
  documentation: ['overview', 'features'],
  manifest: ['overview', 'relationships'],
  'framework-config': ['overview'],
  'build-config': ['overview'],
  container: ['overview', 'relationships'],
  ci: ['overview'],
  'entry-point': ['overview', 'modules', 'workflows'],
  bootstrap: ['overview', 'modules', 'workflows'],
  route: ['features', 'workflows', 'relationships'],
  controller: ['features', 'workflows', 'relationships'],
  service: ['modules', 'workflows', 'relationships'],
  repository: ['modules', 'workflows', 'relationships'],
  database: ['modules', 'relationships'],
  schema: ['modules', 'relationships'],
  model: ['modules', 'relationships'],
  middleware: ['workflows'],
  validation: ['workflows'],
  page: ['features', 'workflows'],
  component: ['features'],
  hook: ['features', 'workflows'],
  'api-client': ['features', 'workflows', 'relationships'],
  source: ['modules'],
};

const KIND_ROLE: Partial<Record<ImportantFileKind, CandidateRole | 'low-value'>> = {
  readme: 'readme',
  contributing: 'documentation',
  license: 'low-value',
  changelog: 'low-value',
  'package-manifest': 'manifest',
  'framework-config': 'framework-config',
  'build-config': 'build-config',
  'typescript-config': 'build-config',
  'javascript-config': 'build-config',
  container: 'container',
  ci: 'ci',
  'lint-format-config': 'low-value',
  'test-config': 'low-value',
  'runtime-version': 'low-value',
  'vcs-config': 'low-value',
  'editor-config': 'low-value',
};

function depthOf(path: string): number {
  return path.split('/').length - 1;
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

export function isSadsOutput(path: string): boolean {
  const segments = path.split('/');
  return segments.includes(SADS_OUTPUT_DIRECTORY) || segments[segments.length - 1].toLowerCase() === SADS_PROJECT_FILE.toLowerCase();
}

export function isTestFile(path: string): boolean {
  return TEST_PATH.test(path) || TEST_NAME.test(path);
}

function firstEvidence(evidence: readonly Evidence[], file: string): Evidence | undefined {
  return evidence.find((e) => e.file === file && e.line !== undefined) ?? evidence.find((e) => e.file === file);
}

function evidenceRef(e: Evidence | undefined): SelectionReason['evidence'] {
  return e ? { file: e.file, line: e.line && e.line > 0 ? e.line : null } : null;
}

function clip(text: string, max: number): string {
  const single = text.replace(/[\r\n\t]+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single || '-';
}

/** Content-backed findings count fully; inferred ones less; name-only ones least. */
function layerFactor(finding: LayerFinding): number {
  if (finding.confidence === 'confirmed') {
    return 1;
  }
  return finding.evidence.every((e) => e.kind === 'name-hint' || e.kind === 'convention') ? 0.4 : 0.7;
}

export interface Classification {
  candidates: Candidate[];
  exclusions: Exclusion[];
}

/** Decide which scanned files are eligible and score them. Deterministic. */
export function classifyCandidates(scan: ProjectScanResult, architecture: ArchitectureReport, limits: Pick<ContextLimits, 'includeTests'>): Classification {
  const important = new Map(scan.importantFiles.map((f) => [f.path, f.kind]));
  const analyzed = new Map(architecture.graph.files.map((f) => [f.path, f]));
  const layersByFile = new Map<string, LayerFinding[]>();
  for (const finding of architecture.layers) {
    const list = layersByFile.get(finding.file) ?? [];
    list.push(finding);
    layersByFile.set(finding.file, list);
  }
  const entries = new Map(architecture.entryPoints.map((e) => [e.file, e]));
  const hubs = new Set(architecture.hubs.map((h) => h.file));
  const generatedModules = new Set(architecture.modules.filter((m) => m.generated).map((m) => m.id));
  const scanned = new Set(scan.files.map((f) => f.path));
  const subprojects = architecture.subprojects.map((s) => s.path);

  const candidates: Candidate[] = [];
  const exclusions: Exclusion[] = [];

  for (const file of scan.files) {
    const path = file.path;
    const name = file.name;
    const meta = analyzed.get(path);
    const moduleId = meta?.module ?? null;
    const exclude = (reason: ExclusionReason) => exclusions.push({ path, moduleId, reason });

    if (path.length > 512) {
      exclude('unsupported-type');
      continue;
    }
    if (isSadsOutput(path)) {
      exclude('sads-output');
      continue;
    }
    if (isSensitiveFileName(name)) {
      exclude('sensitive');
      continue;
    }
    const kind = important.get(path);
    if (kind === 'lockfile') {
      exclude('lockfile');
      continue;
    }
    if (kind === 'env-example' || /^\.env/i.test(name)) {
      exclude('environment-file');
      continue;
    }
    if (/\.d\.[cm]?ts$/i.test(name)) {
      exclude('declaration-file');
      continue;
    }
    if (/\.min\.[cm]?(js|css)$/i.test(name) || /\.map$/i.test(name)) {
      exclude('minified');
      continue;
    }
    if (/\.[cm]?jsx?$/i.test(name)) {
      const stem = path.slice(0, -file.extension.length);
      if (TS_EXT.some((ext) => scanned.has(stem + ext))) {
        exclude('compiled-duplicate');
        continue;
      }
    }
    const fileLayers = layersByFile.get(path) ?? [];
    if (meta?.generated || GENERATED_PATH.test(path) || (moduleId !== null && generatedModules.has(moduleId))) {
      exclude('generated');
      continue;
    }
    if (!limits.includeTests && (isTestFile(path) || fileLayers.some((l) => l.layer === 'test'))) {
      exclude('test');
      continue;
    }
    if (STORY_NAME.test(name)) {
      exclude('low-value');
      continue;
    }
    if (!EXCERPT_READABLE.test(name)) {
      exclude('unsupported-type');
      continue;
    }
    if (file.oversized) {
      exclude('oversized');
      continue;
    }

    const reasons: SelectionReason[] = [];
    const anchorLines: number[] = [];
    let role: CandidateRole | 'low-value' | null = kind ? (KIND_ROLE[kind] ?? null) : null;
    let excerptKind: ExcerptKind = 'source';
    let score = 0;
    const subproject = [...subprojects].sort((a, b) => b.length - a.length).find((sp) => sp === '' || path.startsWith(`${sp}/`)) ?? '';
    const isSubprojectRoot = dirOf(path) === subproject;

    if (role === 'low-value') {
      exclude('low-value');
      continue;
    }

    if (role === 'readme') {
      excerptKind = 'documentation';
      score = depthOf(path) === 0 ? 100 : isSubprojectRoot ? 70 : 30;
      reasons.push({ code: 'readme', detail: depthOf(path) === 0 ? 'project README' : isSubprojectRoot ? 'subproject README' : 'README in a subdirectory', evidence: null });
    } else if (role === 'documentation' || (!role && DOC_EXT.test(name))) {
      role = 'documentation';
      excerptKind = 'documentation';
      const inDocs = /(^|\/)docs?\//i.test(path);
      score = depthOf(path) === 0 ? 35 : inDocs && depthOf(path) <= 2 ? 30 : 12;
      reasons.push({ code: 'documentation', detail: depthOf(path) === 0 ? 'top-level documentation' : inDocs ? 'documentation directory' : 'documentation file', evidence: null });
    } else if (role === 'manifest') {
      excerptKind = 'manifest';
      score = depthOf(path) === 0 ? 50 : isSubprojectRoot ? 35 : 15;
      reasons.push({ code: 'manifest', detail: isSubprojectRoot ? 'package manifest of a (sub)project' : 'package manifest', evidence: null });
    } else if (role === 'framework-config' || role === 'build-config' || role === 'container' || role === 'ci') {
      excerptKind = 'config';
      score = { 'framework-config': 25, 'build-config': kind === 'typescript-config' || kind === 'javascript-config' ? 8 : 12, container: 18, ci: 8 }[role];
      reasons.push({ code: `config:${kind}`, detail: `scanner classified it as ${kind}`, evidence: null });
    } else if (SCHEMA_FILE.test(name)) {
      role = 'schema';
      excerptKind = 'schema';
      const schemaFinding = fileLayers.find((l) => l.layer === 'schema' || l.layer === 'database');
      score = schemaFinding ? 60 : 30;
      if (MIGRATION_PATH.test(path)) {
        // Migration history: the current schema file describes the model better.
        score = 20;
        reasons.push({ code: 'migration', detail: 'database migration (history, not the current schema)', evidence: null });
      }
      reasons.push({
        code: 'schema',
        detail: schemaFinding ? 'defines data models or tables (content evidence)' : 'schema/API definition file',
        evidence: evidenceRef(schemaFinding && firstEvidence(schemaFinding.evidence, path)),
      });
    } else if (SOURCE_EXT.test(name)) {
      excerptKind = 'source';
      const entry = entries.get(path);
      let best: { role: CandidateRole; weight: number } | null = null;
      let extra = 0;
      for (const finding of fileLayers) {
        const weight = (LAYER_WEIGHT[finding.layer] ?? 0) * layerFactor(finding);
        if (weight <= 0) {
          continue;
        }
        const ev = firstEvidence(finding.evidence, path);
        if (ev?.line) {
          anchorLines.push(ev.line);
        }
        const nameOnly = layerFactor(finding) === 0.4;
        reasons.push({
          code: `layer:${finding.layer}`,
          detail: clip(`${finding.confidence}${nameOnly ? ' (naming only)' : ''}: ${ev?.detail ?? finding.layer}`, 200),
          evidence: evidenceRef(ev),
        });
        const mapped = LAYER_ROLE[finding.layer];
        if (mapped && (!best || weight > best.weight)) {
          if (best) {
            extra += 5;
          }
          best = { role: mapped, weight };
        } else {
          extra += 5;
        }
      }
      score = 10 + (best?.weight ?? 0) + Math.min(extra, 15);
      role = best?.role ?? 'source';
      if (entry) {
        role = 'entry-point';
        score += entry.confidence === 'confirmed' ? 70 : 45;
        const ev = firstEvidence(entry.evidence, path) ?? entry.evidence[0];
        if (ev?.line && ev.file === path) {
          anchorLines.push(ev.line);
        }
        reasons.unshift({ code: 'entry-point', detail: clip(`${entry.confidence} ${entry.kinds.join('/')} entry point${ev ? `: ${ev.detail}` : ''}`, 200), evidence: evidenceRef(ev) });
      }
      const importedBy = meta?.importedBy ?? 0;
      if (importedBy > 0) {
        score += Math.min(30, importedBy * 3);
        reasons.push({ code: `imported-by:${importedBy}`, detail: `imported by ${importedBy} project file(s)`, evidence: null });
      }
      if (hubs.has(path)) {
        reasons.push({ code: 'hub', detail: 'one of the most-imported files', evidence: null });
      }
      if (!meta) {
        score -= 5;
        reasons.push({ code: 'not-analyzed', detail: 'not covered by the architecture analysis', evidence: null });
      }
    } else {
      exclude('low-value');
      continue;
    }

    if (file.sizeBytes < 60) {
      score -= 25;
    }
    score -= Math.max(0, depthOf(path) - 4) * 2;
    score = Math.max(-1000, Math.min(1000, Math.round(score)));

    const candidate: Candidate = {
      path,
      file,
      moduleId,
      role: role as CandidateRole,
      kind: excerptKind,
      score,
      reasons: reasons.slice(0, 12),
      stages: [...ROLE_STAGES[role as CandidateRole]],
      anchorLines: [...new Set(anchorLines)].sort((a, b) => a - b),
      moduleRepresentative: false,
    };
    if (score < MIN_SCORE) {
      exclusions.push({ path, moduleId, reason: 'low-value', candidate });
      continue;
    }
    candidates.push(candidate);
  }
  return { candidates, exclusions };
}

export interface ModulePriority {
  moduleId: string;
  priority: number;
}

export interface SelectionPlan {
  /** Candidates in the order they are read and budgeted. */
  ordered: Candidate[];
  /** Over the per-module limit. */
  overModuleLimit: Candidate[];
  modules: ModulePriority[];
}

const byScore = (a: Candidate, b: Candidate) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * Coverage before depth: project anchors first (READMEs, manifests, entry
 * points, schemas), then the best file of every module (most important
 * modules first), then a few project-level documents/configs, then further
 * rounds through the modules, at most `MAX_FILES_PER_MODULE` per module.
 */
export function planSelection(candidates: readonly Candidate[], architecture: ArchitectureReport): SelectionPlan {
  const sorted = [...candidates].sort(byScore);
  const taken = new Set<string>();
  const ordered: Candidate[] = [];
  const perModule = new Map<string, number>();
  const overModuleLimit: Candidate[] = [];

  const take = (candidate: Candidate) => {
    if (taken.has(candidate.path)) {
      return;
    }
    if (candidate.moduleId) {
      const count = perModule.get(candidate.moduleId) ?? 0;
      if (count >= MAX_FILES_PER_MODULE) {
        return;
      }
      perModule.set(candidate.moduleId, count + 1);
    }
    taken.add(candidate.path);
    ordered.push(candidate);
  };

  // 1. Anchors.
  const anchorGroups: Array<[CandidateRole, number]> = [
    ['readme', 6],
    ['manifest', 6],
    ['entry-point', 8],
    ['schema', 4],
  ];
  for (const [role, cap] of anchorGroups) {
    sorted.filter((c) => c.role === role && (role !== 'readme' || c.score >= 70)).slice(0, cap).forEach(take);
  }

  // 2. Module priority from the analysis.
  const moduleInfo = new Map(architecture.modules.map((m) => [m.id, m]));
  const groups = new Map<string, Candidate[]>();
  for (const candidate of sorted) {
    if (candidate.moduleId) {
      const list = groups.get(candidate.moduleId) ?? [];
      list.push(candidate);
      groups.set(candidate.moduleId, list);
    }
  }
  const modules: ModulePriority[] = [...groups.entries()]
    .map(([moduleId, list]) => {
      const info = moduleInfo.get(moduleId);
      const priority = list[0].score + 3 * (info?.usedBy.length ?? 0) + (info?.entryPoints.length ? 15 : 0) + Math.min(20, Math.floor((info?.files.length ?? list.length) / 5));
      return { moduleId, priority };
    })
    .sort((a, b) => b.priority - a.priority || (a.moduleId < b.moduleId ? -1 : 1));

  // 3. First coverage round: each module's best file.
  for (const { moduleId } of modules) {
    const best = groups.get(moduleId)!.find((c) => !taken.has(c.path));
    if (best && best.score >= MIN_COVERAGE_SCORE) {
      best.moduleRepresentative = true;
      take(best);
    }
  }
  // Every module that already has a file through an anchor also counts as covered.
  for (const c of ordered) {
    if (c.moduleId && !c.stages.includes('modules')) {
      c.stages.push('modules');
    }
  }

  // 4. Project-level files (docs, configs) that are not module files.
  const projectLevel = sorted.filter((c) => !c.moduleId && !taken.has(c.path));
  projectLevel.slice(0, 6).forEach(take);

  // 5. Further rounds through the modules.
  for (let round = 1; round < MAX_FILES_PER_MODULE; round++) {
    for (const { moduleId } of modules) {
      const next = groups.get(moduleId)!.find((c) => !taken.has(c.path));
      if (next) {
        take(next);
      }
    }
  }
  projectLevel.slice(6).forEach(take);

  for (const candidate of sorted) {
    if (!taken.has(candidate.path)) {
      if (candidate.moduleId && (perModule.get(candidate.moduleId) ?? 0) >= MAX_FILES_PER_MODULE) {
        overModuleLimit.push(candidate);
      } else {
        // Defensive: anything not planned is still offered at the end.
        taken.add(candidate.path);
        ordered.push(candidate);
      }
    }
  }
  for (const c of ordered) {
    if (c.moduleRepresentative && !c.reasons.some((r) => r.code === 'module-coverage')) {
      c.reasons = [...c.reasons.slice(0, 11), { code: 'module-coverage', detail: 'most relevant file of its module (coverage before depth)', evidence: null }];
    }
  }
  return { ordered, overModuleLimit, modules };
}
