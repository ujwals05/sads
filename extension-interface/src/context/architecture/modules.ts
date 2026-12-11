import type { SourceAnalysis } from './sourceAnalysis';
import type {
  ArchitecturalLayer,
  ArchitectureModule,
  Evidence,
  FileEdge,
  LayerFinding,
  ModuleBoundary,
  ModuleResponsibility,
} from './types';

/** Directories whose children are feature modules by convention. */
const FEATURE_CONTAINERS = new Set(['modules', 'features', 'domains']);
/** A directory is split into sub-modules when it has this many sub-directories with >= 2 files each. */
const SPLIT_MIN_SUBDIRS = 2;
const SPLIT_MIN_FILES = 2;

export interface ModuleSkeleton {
  id: string;
  name: string;
  subproject: string;
  path: string;
  boundary: ModuleBoundary;
  boundaryEvidence: Evidence[];
  files: string[];
}

function relativeTo(parent: string, child: string): string {
  return parent === '' ? child : child.slice(parent.length + 1);
}

function joinPath(a: string, b: string): string {
  return a && b ? `${a}/${b}` : a || b;
}

interface Placement {
  /** Module directory relative to the subproject ("" = subproject root). */
  dir: string;
  boundary: ModuleBoundary;
  name: string;
  container?: string;
  /** Second-level directory, used to decide on splitting. */
  second: string | null;
}

function place(rel: string, sourceRoot: string): Placement {
  const insideSource = sourceRoot !== '' && rel.startsWith(`${sourceRoot}/`);
  const base = insideSource ? sourceRoot : '';
  const segments = (insideSource ? rel.slice(sourceRoot.length + 1) : rel).split('/');

  if (segments.length === 1) {
    return insideSource
      ? { dir: sourceRoot, boundary: 'source-root-files', name: `${sourceRoot} (top-level files)`, second: null }
      : { dir: '', boundary: 'subproject-root-files', name: '(package root files)', second: null };
  }
  if (FEATURE_CONTAINERS.has(segments[0]) && segments.length >= 3) {
    return {
      dir: joinPath(base, `${segments[0]}/${segments[1]}`),
      boundary: 'feature-container',
      name: segments[1],
      container: joinPath(base, segments[0]),
      second: null,
    };
  }
  return {
    dir: joinPath(base, segments[0]),
    boundary: 'directory',
    name: segments[0],
    second: segments.length >= 3 ? segments[1] : null,
  };
}

/**
 * Group files into logical modules for one subproject:
 *  - children of feature containers (src/modules/auth, src/features/x);
 *  - top-level directories of the source root (src/db, src/middleware);
 *  - a top-level directory is split into its sub-directories only when it
 *    contains several substantial sub-directories (src/context/scanner,
 *    src/context/technology), otherwise it stays one module;
 *  - loose files of the source root and package root form their own groups.
 */
export function discoverModules(
  subproject: string,
  files: readonly string[],
): { sourceRoot: string; modules: ModuleSkeleton[] } {
  const rels = files.map((file) => relativeTo(subproject, file));
  const sourceRoot = rels.some((rel) => rel.startsWith('src/')) ? 'src' : '';

  const groups = new Map<string, { placement: Placement; files: Array<{ file: string; second: string | null }> }>();
  rels.forEach((rel, i) => {
    const placement = place(rel, sourceRoot);
    const key = `${placement.boundary}:${placement.dir}`;
    const group = groups.get(key) ?? { placement, files: [] };
    group.files.push({ file: files[i], second: placement.second });
    groups.set(key, group);
  });

  const modules: ModuleSkeleton[] = [];
  const make = (dir: string, name: string, boundary: ModuleBoundary, evidence: Evidence[], members: string[]) => {
    const modulePath = joinPath(subproject, dir);
    modules.push({
      id: `${subproject || '.'}::${dir || '.'}`,
      name,
      subproject,
      path: modulePath,
      boundary,
      boundaryEvidence: evidence,
      files: [...members].sort(),
    });
  };

  for (const { placement, files: members } of groups.values()) {
    const modulePath = joinPath(subproject, placement.dir);
    if (placement.boundary === 'directory') {
      const bySecond = new Map<string, string[]>();
      for (const { file, second } of members) {
        if (second) {
          bySecond.set(second, [...(bySecond.get(second) ?? []), file]);
        }
      }
      const substantial = [...bySecond.entries()].filter(([, list]) => list.length >= SPLIT_MIN_FILES);
      if (substantial.length >= SPLIT_MIN_SUBDIRS) {
        const splitFiles = new Set<string>();
        for (const [second, list] of substantial) {
          list.forEach((f) => splitFiles.add(f));
          make(joinPath(placement.dir, second), `${placement.name}/${second}`, 'split-directory', [
            {
              kind: 'structure',
              file: joinPath(modulePath, second),
              detail: `"${placement.name}" has ${substantial.length} sub-directories with ${SPLIT_MIN_FILES}+ files; treated as separate modules`,
            },
          ], list);
        }
        const rest = members.map((m) => m.file).filter((f) => !splitFiles.has(f));
        if (rest.length > 0) {
          make(placement.dir, placement.name, 'directory', [
            { kind: 'structure', file: modulePath, detail: `remaining files of "${placement.name}" after splitting its sub-directories` },
          ], rest);
        }
        continue;
      }
      make(placement.dir, placement.name, 'directory', [
        {
          kind: 'structure',
          file: modulePath,
          detail: `top-level directory of ${sourceRoot && placement.dir.startsWith(sourceRoot) ? `"${joinPath(subproject, sourceRoot)}"` : 'the package'}`,
        },
      ], members.map((m) => m.file));
      continue;
    }
    const detail =
      placement.boundary === 'feature-container'
        ? `child of feature container "${joinPath(subproject, placement.container ?? '')}"`
        : placement.boundary === 'source-root-files'
          ? `files directly in "${modulePath}"`
          : `files directly in the package root "${subproject || '.'}"`;
    make(placement.dir, placement.name, placement.boundary, [{ kind: 'structure', file: modulePath || '.', detail }], members.map((m) => m.file));
  }

  modules.sort((a, b) => a.id.localeCompare(b.id));
  return { sourceRoot: joinPath(subproject, sourceRoot), modules };
}

// --------------------------------------------------------- responsibilities

const LAYER_RESPONSIBILITIES: ReadonlyArray<[ArchitecturalLayer[], string, string]> = [
  [['route', 'controller'], 'http-api', 'HTTP API (routes/controllers)'],
  [['service'], 'business-logic', 'Business logic (services)'],
  [['repository'], 'data-access', 'Data access (repositories)'],
  [['database', 'schema'], 'database', 'Database connection/schema'],
  [['model'], 'data-models', 'Data models'],
  [['validation'], 'validation', 'Input validation'],
  [['middleware'], 'request-middleware', 'Request middleware'],
  [['page', 'component'], 'user-interface', 'User interface (pages/components)'],
  [['hook'], 'ui-state', 'UI state and hooks'],
  [['api-client'], 'api-client', 'API client (outgoing HTTP)'],
  [['bootstrap'], 'application-bootstrap', 'Application bootstrap'],
  [['config'], 'configuration', 'Configuration'],
  [['test'], 'testing', 'Tests'],
];

/** Domain vocabulary for feature names. Confirmed only when the module is a layered feature. */
const DOMAIN_NAMES: ReadonlyArray<[RegExp, string, string]> = [
  [/^(auth|authentication|login|session|sessions|security)$/i, 'authentication', 'Authentication'],
  [/^(users?|accounts?|members?|profiles?)$/i, 'user-management', 'User management'],
  [/^(workspaces?|organi[sz]ations?|teams?|tenants?)$/i, 'workspace-management', 'Workspace management'],
  [/^(projects?)$/i, 'project-management', 'Project management'],
  [/^(conversations?|chats?|messages?|messaging)$/i, 'conversations', 'Conversations and messaging'],
  [/^(payments?|billing|subscriptions?|checkout)$/i, 'billing', 'Billing and payments'],
  [/^(notifications?|emails?|mail)$/i, 'notifications', 'Notifications'],
  [/^(admin)$/i, 'administration', 'Administration'],
  [/^(utils?|helpers?|lib|shared|common)$/i, 'shared-utilities', 'Shared utilities'],
];

const AUTH_PACKAGES = ['jsonwebtoken', 'jose', 'bcrypt', 'bcryptjs', 'argon2', 'passport', 'next-auth', '@auth/core'];

export interface ResponsibilityInput {
  module: ModuleSkeleton;
  layers: ReadonlyMap<string, LayerFinding[]>;
  analyses: ReadonlyMap<string, SourceAnalysis>;
  packagesByFile: ReadonlyMap<string, ReadonlySet<string>>;
}

export function moduleResponsibilities({ module, layers, analyses, packagesByFile }: ResponsibilityInput): ModuleResponsibility[] {
  const result: ModuleResponsibility[] = [];
  const findings = module.files.flatMap((file) => layers.get(file) ?? []);

  for (const [layerSet, id, label] of LAYER_RESPONSIBILITIES) {
    const matching = findings.filter((f) => layerSet.includes(f.layer));
    if (matching.length === 0) {
      continue;
    }
    const confirmed = matching.filter((f) => f.confidence === 'confirmed');
    // Tests and type files only define a module's purpose when they dominate it.
    if (id === 'testing' && confirmed.length * 2 < module.files.length) {
      continue;
    }
    result.push({
      id,
      label,
      confidence: confirmed.length > 0 ? 'confirmed' : 'inferred',
      evidence: matching.slice(0, 5).map((f) => ({
        kind: 'relationship' as const,
        file: f.file,
        detail: `${f.confidence} ${f.layer}: ${f.evidence[0]?.detail ?? ''}`.trim(),
      })),
    });
  }

  const typeFiles = findings.filter((f) => f.layer === 'type-definitions');
  if (typeFiles.length > 0 && typeFiles.length * 2 >= module.files.length) {
    result.push({
      id: 'type-definitions',
      label: 'Shared type definitions',
      confidence: 'confirmed',
      evidence: typeFiles.slice(0, 3).map((f) => ({ kind: 'export' as const, file: f.file, detail: 'exports only types' })),
    });
  }

  const generated = module.files.filter((file) => analyses.get(file)?.generated);
  if (generated.length > 0 && generated.length * 2 >= module.files.length) {
    result.push({
      id: 'generated-code',
      label: 'Generated code',
      confidence: 'confirmed',
      evidence: [{ kind: 'content', file: generated[0], detail: `${generated.length} file(s) carry a "generated" header` }],
    });
  }

  const vscodeFiles = module.files.filter((file) => packagesByFile.get(file)?.has('vscode'));
  if (vscodeFiles.length > 0) {
    result.push({
      id: 'vscode-integration',
      label: 'VS Code integration',
      confidence: 'confirmed',
      evidence: vscodeFiles.slice(0, 3).map((file) => ({ kind: 'import' as const, file, detail: 'imports the vscode API' })),
    });
  }

  // Authentication: auth libraries or auth vocabulary in the code, with or without a matching name.
  const authImports = module.files.flatMap((file) =>
    AUTH_PACKAGES.filter((p) => packagesByFile.get(file)?.has(p)).map((p) => ({ file, p })),
  );
  const authTermFiles = module.files.filter((file) => (analyses.get(file)?.signals.authTerms ?? 0) >= 2);
  const authName = /auth|login|session|security|token/i.test(module.name);
  if (authImports.length > 0 || (authName && authTermFiles.length > 0)) {
    result.push({
      id: 'authentication',
      label: 'Authentication',
      confidence: 'confirmed',
      evidence: [
        ...authImports.slice(0, 3).map(({ file, p }) => ({ kind: 'import' as const, file, detail: `imports ${p}` })),
        ...authTermFiles.slice(0, 2).map((file) => ({ kind: 'content' as const, file, detail: 'uses password/token/authentication identifiers' })),
      ],
    });
  }

  // Domain from the module name: confirmed when the module is a layered feature.
  const featureLayers = new Set(
    findings
      .filter((f) => f.confidence === 'confirmed' && ['route', 'controller', 'service', 'repository', 'validation', 'page', 'component'].includes(f.layer))
      .map((f) => f.layer),
  );
  const leaf = module.name.split('/').pop() ?? module.name;
  for (const [pattern, id, label] of DOMAIN_NAMES) {
    if (!pattern.test(leaf) || result.some((r) => r.id === id)) {
      continue;
    }
    const layered = featureLayers.size >= 2;
    result.push({
      id,
      label,
      confidence: layered ? 'confirmed' : 'inferred',
      evidence: [
        { kind: 'name-hint', file: module.path || '.', detail: `module name "${leaf}"` },
        ...(layered
          ? [{ kind: 'structure' as const, file: module.path || '.', detail: `feature with ${[...featureLayers].join(', ')} layers` }]
          : []),
      ],
    });
  }
  return result;
}

export interface ModuleMetricsInput {
  skeletons: readonly ModuleSkeleton[];
  moduleOf: ReadonlyMap<string, string>;
  edges: readonly FileEdge[];
  entryFiles: ReadonlySet<string>;
}

export type ModuleMetrics = Pick<ArchitectureModule, 'internalEdges' | 'dependsOn' | 'usedBy' | 'confidence' | 'entryPoints'> & {
  extraEvidence: Evidence[];
};

/** Internal edges, dependencies and boundary confidence for each module. */
export function moduleMetrics({ skeletons, moduleOf, edges, entryFiles }: ModuleMetricsInput): Map<string, ModuleMetrics> {
  const internal = new Map<string, number>();
  const dependsOn = new Map<string, Set<string>>();
  const usedBy = new Map<string, Set<string>>();
  for (const edge of edges) {
    const from = moduleOf.get(edge.from);
    const to = moduleOf.get(edge.to);
    if (!from || !to) {
      continue;
    }
    if (from === to) {
      internal.set(from, (internal.get(from) ?? 0) + 1);
    } else {
      (dependsOn.get(from) ?? dependsOn.set(from, new Set()).get(from)!).add(to);
      (usedBy.get(to) ?? usedBy.set(to, new Set()).get(to)!).add(from);
    }
  }

  const result = new Map<string, ModuleMetrics>();
  for (const module of skeletons) {
    const internalEdges = internal.get(module.id) ?? 0;
    const users = [...(usedBy.get(module.id) ?? [])].sort();
    const entries = module.files.filter((f) => entryFiles.has(f));
    const extraEvidence: Evidence[] = [];
    let confirmed = module.boundary === 'feature-container';
    if (internalEdges > 0 && module.files.length >= 2) {
      confirmed = true;
      extraEvidence.push({ kind: 'relationship', file: module.path || '.', detail: `${internalEdges} import(s) between its own files` });
    }
    if (module.files.length >= 2 && users.length >= 2 && module.boundary !== 'source-root-files' && module.boundary !== 'subproject-root-files') {
      confirmed = true;
      extraEvidence.push({ kind: 'relationship', file: module.path || '.', detail: `used as a unit by ${users.length} other modules` });
    }
    if (entries.length > 0) {
      confirmed = true;
      extraEvidence.push({ kind: 'relationship', file: entries[0], detail: 'contains an application entry point' });
    }
    result.set(module.id, {
      internalEdges,
      dependsOn: [...(dependsOn.get(module.id) ?? [])].sort(),
      usedBy: users,
      confidence: confirmed ? 'confirmed' : 'inferred',
      entryPoints: entries,
      extraEvidence,
    });
  }
  return result;
}
