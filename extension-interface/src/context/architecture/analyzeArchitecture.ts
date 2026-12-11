import * as path from 'node:path';

import { ScanCancelledError } from '../scanner/errors';
import { readSmallTextFile } from '../scanner/safeRead';
import type { FileEntry, ProjectScanResult } from '../scanner/types';
import { findDeclaration, parsePackageManifest, type PackageManifest } from '../technology/manifest';
import type { TechnologyReport } from '../technology/types';
import { CONFIG_FILE_PATTERN, loadAliasConfigs, parsePackageImports } from './configLoader';
import { collectEntryPoints, htmlModuleScripts } from './entryPoints';
import { cyclicComponents, reachable, representativeCycle } from './graph';
import { classifyLayers, type LayerInput } from './layers';
import { discoverModules, moduleMetrics, moduleResponsibilities, type ModuleSkeleton } from './modules';
import { ImportResolver, type PackageImports, type WorkspacePackage } from './resolver';
import { analyzeSource, type SourceAnalysis } from './sourceAnalysis';
import type {
  AnalyzedFile,
  ArchitectureEntryPoint,
  ArchitectureLimits,
  ArchitectureModule,
  ArchitectureOptions,
  ArchitectureReport,
  ArchitectureSubproject,
  DependencyCycle,
  ExternalPackageUsage,
  FileEdge,
  HubFile,
  LayerFinding,
  ModuleEdge,
  SkipReason,
  UnresolvedImport,
} from './types';

const posix = path.posix;

export const DEFAULT_ARCHITECTURE_LIMITS: Readonly<ArchitectureLimits> = Object.freeze({
  maxSourceFiles: 2000,
  maxTotalBytes: 32 * 1024 * 1024,
  maxSchemaFiles: 50,
  maxReportedItems: 100,
});

const LIMIT_RANGES: Readonly<Record<keyof ArchitectureLimits, [number, number]>> = {
  maxSourceFiles: [1, 20_000],
  maxTotalBytes: [64 * 1024, 256 * 1024 * 1024],
  maxSchemaFiles: [0, 500],
  maxReportedItems: [1, 1000],
};

export function normalizeArchitectureLimits(partial?: Partial<ArchitectureLimits>): ArchitectureLimits {
  const limits = { ...DEFAULT_ARCHITECTURE_LIMITS };
  for (const key of Object.keys(LIMIT_RANGES) as Array<keyof ArchitectureLimits>) {
    const value = partial?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      const [min, max] = LIMIT_RANGES[key];
      limits[key] = Math.min(max, Math.max(min, Math.floor(value)));
    }
  }
  return limits;
}

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
/** Everything the analyzer may read; all must also be listed by the scanner. */
const ARCHITECTURE_READABLE = /(\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|prisma|sql)|^index\.html|^package\.json|^(ts|js)config(\..+)?\.json)$/;
const READ_CONCURRENCY = 16;
const MAX_REACHABLE = 10_000;
const MAX_EXAMPLES = 3;
const MAX_FILES_PER_PACKAGE = 5;

function dirOf(file: string): string {
  const dir = posix.dirname(file);
  return dir === '.' ? '' : dir;
}

/** Bundled/minified output: very long lines (checked without splitting the text). */
function looksMinified(text: string): boolean {
  let lines = 0;
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) {
      end = text.length;
    }
    if (end - start > 5000) {
      return true;
    }
    lines++;
    start = end + 1;
  }
  return text.length > 20_000 && text.length / Math.max(1, lines) > 250;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function languageOf(extension: string): AnalyzedFile['language'] {
  if (extension === '.prisma') {
    return 'Prisma';
  }
  if (extension === '.sql') {
    return 'SQL';
  }
  return TS_EXTENSIONS.includes(extension) ? 'TypeScript' : 'JavaScript';
}

/** Why a listed JS/TS file is not analysed, or null to analyse it. */
function skipReason(file: FileEntry, scanned: ReadonlySet<string>): SkipReason | null {
  if (/\.d\.[cm]?ts$/.test(file.name)) {
    return 'declaration-file';
  }
  if (/\.min\.[cm]?js$/.test(file.name)) {
    return 'minified';
  }
  if (['.js', '.jsx', '.mjs', '.cjs'].includes(file.extension)) {
    // Emitted JS next to its TypeScript source (e.g. App.js beside App.tsx).
    const stem = file.path.slice(0, -file.extension.length);
    if (TS_EXTENSIONS.some((ext) => scanned.has(stem + ext))) {
      return 'compiled-duplicate';
    }
  }
  if (file.oversized) {
    return 'oversized';
  }
  return null;
}

/**
 * Analyse how a project's internal components are organised and connected,
 * using an existing scan and technology report.
 *
 * Reads only JS/TS sources, schema files, tsconfig/jsconfig, package.json and
 * index.html files that the scanner already listed (so ignored, excluded and
 * secret paths are never touched), within the scanner's per-file size limit
 * and the analyzer's own file and byte budgets. Never executes, installs or
 * uploads anything, and stores no source text.
 */
export async function analyzeArchitecture(
  scan: ProjectScanResult,
  technologies: TechnologyReport,
  options: ArchitectureOptions = {},
): Promise<ArchitectureReport> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const limits = normalizeArchitectureLimits(options.limits);
  const isCancelled = () => options.cancellation?.isCancellationRequested === true;
  const throwIfCancelled = () => {
    if (isCancelled()) {
      throw new ScanCancelledError();
    }
  };
  throwIfCancelled();

  const warnings: string[] = [];
  const skipped: Array<{ path: string; reason: SkipReason }> = [];
  let bytesRead = 0;
  let truncated = false;

  const scanned = new Set(scan.files.map((f) => f.path));
  const fileEntries = new Map(scan.files.map((f) => [f.path, f]));

  if (Object.values(scan.truncated).some(Boolean)) {
    warnings.push('The project scan reached a limit; the architecture analysis covers only the scanned part of the project.');
  }

  const read = async (relativePath: string): Promise<string | null> => {
    const entry = fileEntries.get(relativePath);
    if (!entry || entry.oversized) {
      return null;
    }
    const text = await readSmallTextFile(
      path.join(scan.rootPath, ...relativePath.split('/')),
      scan.limits.maxFileSizeBytes,
      ARCHITECTURE_READABLE,
    );
    if (text !== null) {
      bytesRead += Buffer.byteLength(text);
    }
    return text;
  };

  // ------------------------------------------------------------ subprojects
  const subprojectPaths = technologies.subprojects.map((s) => s.path);
  if (!subprojectPaths.includes('')) {
    subprojectPaths.push('');
  }
  const bySpecificity = [...subprojectPaths].sort((a, b) => b.length - a.length);
  const subprojectOf = (file: string) =>
    bySpecificity.find((sp) => sp === '' || file === sp || file.startsWith(`${sp}/`)) ?? '';

  // Manifests (read once): scripts, declared dependencies, names, "imports".
  const manifests = new Map<string, PackageManifest>();
  const packageImports: PackageImports[] = [];
  for (const sp of subprojectPaths) {
    const manifestPath = posix.join(sp, 'package.json');
    if (!scanned.has(manifestPath)) {
      continue;
    }
    const text = await read(manifestPath);
    if (text === null) {
      continue;
    }
    const parsed = parsePackageManifest(text);
    if (parsed.ok) {
      manifests.set(sp, parsed.manifest);
    }
    const imports = parsePackageImports(manifestPath, text);
    if (imports) {
      packageImports.push(imports);
    }
  }

  // ------------------------------------------------------- source selection
  const candidates: FileEntry[] = [];
  const schemaCandidates: FileEntry[] = [];
  for (const file of scan.files) {
    if (file.extension === '.prisma' || file.extension === '.sql') {
      schemaCandidates.push(file);
      continue;
    }
    if (!SOURCE_EXTENSIONS.has(file.extension)) {
      continue;
    }
    const reason = skipReason(file, scanned);
    if (reason) {
      skipped.push({ path: file.path, reason });
    } else {
      candidates.push(file);
    }
  }
  // Shallow files first, so limits keep the application core rather than deep fixtures.
  candidates.sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
  if (candidates.length > limits.maxSourceFiles) {
    truncated = true;
    for (const file of candidates.splice(limits.maxSourceFiles)) {
      skipped.push({ path: file.path, reason: 'file-limit' });
    }
    warnings.push(`Only ${limits.maxSourceFiles} source files were analysed (limit reached).`);
  }

  // -------------------------------------------------------- read + analyse
  const analyses = new Map<string, SourceAnalysis>();
  let plannedBytes = bytesRead;
  for (let i = 0; i < candidates.length; i += READ_CONCURRENCY) {
    throwIfCancelled();
    const batch: FileEntry[] = [];
    for (const file of candidates.slice(i, i + READ_CONCURRENCY)) {
      // Budget by listed size, including files already planned in this batch.
      if (plannedBytes + file.sizeBytes > limits.maxTotalBytes) {
        truncated = true;
        skipped.push({ path: file.path, reason: 'byte-limit' });
      } else {
        plannedBytes += file.sizeBytes;
        batch.push(file);
      }
    }
    const texts = await Promise.all(batch.map((file) => read(file.path)));
    batch.forEach((file, j) => {
      const text = texts[j];
      if (text === null) {
        skipped.push({ path: file.path, reason: 'unreadable' });
        return;
      }
      if (text.slice(0, 8192).includes('\u0000')) {
        skipped.push({ path: file.path, reason: 'binary' });
        return;
      }
      if (looksMinified(text)) {
        skipped.push({ path: file.path, reason: 'minified' });
        return;
      }
      const analysis = analyzeSource(text, file.extension);
      analyses.set(file.path, analysis);
      if (analysis.problems.length > 0) {
        warnings.push(`"${file.path}": ${analysis.problems.join('; ')} (analysis continued).`);
      }
    });
    await yieldToEventLoop();
  }
  if (skipped.some((s) => s.reason === 'byte-limit')) {
    warnings.push(`Stopped reading after ${limits.maxTotalBytes} bytes (limit reached).`);
  }

  // Schema files: only "does this define tables/models" is kept.
  const schemaKinds = new Map<string, 'prisma-schema' | 'sql-schema'>();
  for (const file of schemaCandidates.slice(0, limits.maxSchemaFiles)) {
    throwIfCancelled();
    if (file.oversized) {
      skipped.push({ path: file.path, reason: 'oversized' });
      continue;
    }
    const text = await read(file.path);
    if (text === null) {
      skipped.push({ path: file.path, reason: 'unreadable' });
      continue;
    }
    if (file.extension === '.prisma' && /\b(model|datasource)\s+\w+\s*\{/.test(text)) {
      schemaKinds.set(file.path, 'prisma-schema');
    } else if (file.extension === '.sql' && /\b(create|alter)\s+table\b/i.test(text)) {
      schemaKinds.set(file.path, 'sql-schema');
    }
  }

  const analyzedSet = new Set([...analyses.keys(), ...schemaKinds.keys()]);

  // ------------------------------------------------------------- resolution
  const configFiles = scan.files.filter((f) => CONFIG_FILE_PATTERN.test(f.name)).map((f) => f.path);
  const aliasConfigs = await loadAliasConfigs(configFiles, read, warnings);
  throwIfCancelled();

  const workspacePackages: WorkspacePackage[] = [];
  for (const [sp, manifest] of manifests) {
    if (!manifest.name || sp === '') {
      continue;
    }
    const entries = scan.entryPoints
      .filter((e) => e.declaredIn === posix.join(sp, 'package.json') && ['package.json#main', 'package.json#module', 'package.json#exports'].includes(e.source))
      .map((e) => e.sourcePath ?? e.path);
    entries.push(posix.join(sp, 'src/index'), posix.join(sp, 'index'));
    workspacePackages.push({ name: manifest.name, dir: sp, entries });
  }

  const resolver = new ImportResolver({
    scannedFiles: scanned,
    analyzedFiles: analyzedSet,
    aliasConfigs,
    packageImports,
    workspacePackages,
    subprojectOf,
  });

  const edges: FileEdge[] = [];
  const unresolved: UnresolvedImport[] = [];
  const externals = new Map<string, ExternalPackageUsage>();
  const packagesByFile = new Map<string, Set<string>>();
  let externalImports = 0;

  for (const [file, analysis] of analyses) {
    const packages = new Set<string>();
    packagesByFile.set(file, packages);
    const fromSub = subprojectOf(file);
    const seen = new Set<string>();
    for (const imp of analysis.imports) {
      if (imp.specifier === null) {
        unresolved.push({ file, specifier: null, kind: imp.kind, line: imp.line, reason: 'dynamic-expression', detail: 'import() with a computed argument cannot be resolved statically' });
        continue;
      }
      const resolution = resolver.resolve(file, imp.specifier);
      switch (resolution.kind) {
        case 'file': {
          const key = `${resolution.path}\u0000${imp.kind}`;
          if (seen.has(key)) {
            break;
          }
          seen.add(key);
          edges.push({
            from: file,
            to: resolution.path,
            kind: imp.kind,
            via: resolution.via,
            specifier: imp.specifier,
            line: imp.line,
            crossSubproject: subprojectOf(resolution.path) !== fromSub,
          });
          break;
        }
        case 'external': {
          externalImports++;
          packages.add(resolution.packageName.replace(/^node:/, ''));
          const key = `${fromSub}\u0000${resolution.packageName}`;
          const usage = externals.get(key) ?? {
            subproject: fromSub,
            packageName: resolution.packageName,
            importCount: 0,
            files: [],
            declared: null,
            builtin: resolution.builtin,
          };
          usage.importCount++;
          if (!usage.files.includes(file) && usage.files.length < MAX_FILES_PER_PACKAGE) {
            usage.files.push(file);
          }
          externals.set(key, usage);
          break;
        }
        case 'unresolved':
          unresolved.push({ file, specifier: imp.specifier, kind: imp.kind, line: imp.line, reason: resolution.reason, detail: resolution.detail });
          break;
        case 'existing-non-source':
          break; // CSS, JSON, images, or skipped sources: exists, not a graph node.
      }
    }
  }

  // Declared-ness of external packages (subproject manifest, then workspace root).
  const workspaceRootOf = new Map(technologies.subprojects.map((s) => [s.path, s.workspaceRoot]));
  for (const usage of externals.values()) {
    if (usage.builtin || usage.packageName === 'vscode') {
      usage.declared = usage.packageName === 'vscode' ? null : true;
      continue;
    }
    const manifest = manifests.get(usage.subproject);
    if (!manifest) {
      continue;
    }
    const rootPath = workspaceRootOf.get(usage.subproject);
    const root = rootPath !== null && rootPath !== undefined ? manifests.get(rootPath) : undefined;
    usage.declared =
      findDeclaration(manifest, usage.packageName) !== null ||
      findDeclaration(manifest, `@types/${usage.packageName.replace(/^@/, '').replace('/', '__')}`) !== null ||
      (root ? findDeclaration(root, usage.packageName) !== null : false);
  }

  // ------------------------------------------------------------------ graph
  const runtimeAdjacency = new Map<string, string[]>();
  const importers = new Map<string, Set<string>>();
  const importsOf = new Map<string, Set<string>>();
  for (const edge of edges) {
    (importsOf.get(edge.from) ?? importsOf.set(edge.from, new Set()).get(edge.from)!).add(edge.to);
    (importers.get(edge.to) ?? importers.set(edge.to, new Set()).get(edge.to)!).add(edge.from);
    if (edge.kind !== 'type-only') {
      const list = runtimeAdjacency.get(edge.from) ?? [];
      if (!list.includes(edge.to)) {
        list.push(edge.to);
      }
      runtimeAdjacency.set(edge.from, list);
    }
  }

  // ----------------------------------------------------------------- layers
  const nextjsSubprojects = new Set(
    technologies.subprojects.filter((s) => s.technologies.some((t) => t.id === 'nextjs' && t.confidence === 'confirmed')).map((s) => s.path),
  );
  const serverAppFiles = new Set([...analyses].filter(([, a]) => a.signals.appCreations > 0).map(([f]) => f));
  const databaseClientFiles = new Set([...analyses].filter(([, a]) => a.signals.dbClientConstructions.length > 0).map(([f]) => f));
  const layerInputs: LayerInput[] = [...analyzedSet].map((file) => ({
    path: file,
    extension: posix.extname(file),
    analysis: analyses.get(file) ?? null,
    schemaKind: schemaKinds.get(file) ?? null,
    packages: packagesByFile.get(file) ?? new Set(),
    imports: [...(importsOf.get(file) ?? [])],
    importedBy: [...(importers.get(file) ?? [])],
    nextjs: nextjsSubprojects.has(subprojectOf(file)),
    importsDatabaseClient: [...(importsOf.get(file) ?? [])].some((f) => databaseClientFiles.has(f)),
    importsServerApp: [...(importsOf.get(file) ?? [])].some((f) => serverAppFiles.has(f)),
  }));
  const layers = classifyLayers(layerInputs);
  throwIfCancelled();

  // ----------------------------------------------------------- entry points
  const scripts = new Map<string, Record<string, string>>();
  for (const [sp, manifest] of manifests) {
    scripts.set(sp, manifest.scripts);
  }
  const htmlEntries: Array<{ subproject: string; html: string; src: string; line: number }> = [];
  for (const sp of subprojectPaths) {
    const html = posix.join(sp, 'index.html');
    if (!scanned.has(html)) {
      continue;
    }
    const text = await read(html);
    for (const script of text ? htmlModuleScripts(text) : []) {
      htmlEntries.push({ subproject: sp, html, ...script });
    }
  }
  const entryCandidates = collectEntryPoints({
    scannerEntryPoints: scan.entryPoints,
    analyzedFiles: analyzedSet,
    layers,
    scripts,
    htmlEntries,
    nextjsSubprojects,
    subprojectOf,
  });
  const entryFiles = new Set(entryCandidates.map((c) => c.file));

  // ---------------------------------------------------------------- modules
  const filesBySubproject = new Map<string, string[]>();
  for (const file of analyzedSet) {
    const sp = subprojectOf(file);
    filesBySubproject.set(sp, [...(filesBySubproject.get(sp) ?? []), file]);
  }
  const skeletons: ModuleSkeleton[] = [];
  const sourceRoots = new Map<string, string>();
  for (const [sp, files] of filesBySubproject) {
    const { sourceRoot, modules } = discoverModules(sp, files.sort());
    sourceRoots.set(sp, sourceRoot);
    skeletons.push(...modules);
  }
  const moduleOf = new Map<string, string>();
  for (const skeleton of skeletons) {
    for (const file of skeleton.files) {
      moduleOf.set(file, skeleton.id);
    }
  }
  const metrics = moduleMetrics({ skeletons, moduleOf, edges, entryFiles });

  const modules: ArchitectureModule[] = skeletons.map((skeleton) => {
    const m = metrics.get(skeleton.id)!;
    const layerCounts: ArchitectureModule['layers'] = {};
    for (const file of skeleton.files) {
      for (const finding of layers.get(file) ?? []) {
        layerCounts[finding.layer] = (layerCounts[finding.layer] ?? 0) + 1;
      }
    }
    const generatedFiles = skeleton.files.filter((f) => analyses.get(f)?.generated).length;
    let confidence = m.confidence;
    const boundaryEvidence = [...skeleton.boundaryEvidence, ...m.extraEvidence];
    // A folder whose files all share one confirmed layer is a coherent unit.
    if (confidence === 'inferred' && skeleton.files.length >= 2) {
      const shared = Object.entries(layerCounts).find(
        ([layer]) => skeleton.files.every((f) => (layers.get(f) ?? []).some((x) => x.layer === layer && x.confidence === 'confirmed')),
      );
      if (shared) {
        confidence = 'confirmed';
        boundaryEvidence.push({ kind: 'content', file: skeleton.path || '.', detail: `all ${skeleton.files.length} files are confirmed ${shared[0]} files` });
      }
    }
    return {
      id: skeleton.id,
      name: skeleton.name,
      subproject: skeleton.subproject,
      path: skeleton.path,
      boundary: skeleton.boundary,
      confidence,
      boundaryEvidence,
      files: skeleton.files,
      responsibilities: moduleResponsibilities({ module: skeleton, layers, analyses, packagesByFile }),
      layers: layerCounts,
      internalEdges: m.internalEdges,
      dependsOn: m.dependsOn,
      usedBy: m.usedBy,
      entryPoints: m.entryPoints,
      generated: generatedFiles > 0 && generatedFiles * 2 >= skeleton.files.length,
    };
  });
  throwIfCancelled();

  // Module edges
  const moduleEdgeMap = new Map<string, ModuleEdge>();
  for (const edge of edges) {
    const from = moduleOf.get(edge.from);
    const to = moduleOf.get(edge.to);
    if (!from || !to || from === to) {
      continue;
    }
    const key = `${from}\u0000${to}`;
    const moduleEdge = moduleEdgeMap.get(key) ?? { from, to, weight: 0, kinds: [], examples: [], crossSubproject: edge.crossSubproject };
    moduleEdge.weight++;
    if (!moduleEdge.kinds.includes(edge.kind)) {
      moduleEdge.kinds.push(edge.kind);
    }
    if (moduleEdge.examples.length < MAX_EXAMPLES) {
      moduleEdge.examples.push({ from: edge.from, to: edge.to, line: edge.line });
    }
    moduleEdgeMap.set(key, moduleEdge);
  }
  const moduleEdges = [...moduleEdgeMap.values()].sort((a, b) => b.weight - a.weight || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  // Entry points -> modules
  const entryEdges: ArchitectureReport['graph']['entryEdges'] = [];
  const entryPoints: ArchitectureEntryPoint[] = entryCandidates.map((candidate) => {
    const own = moduleOf.get(candidate.file);
    const direct = [...new Set((runtimeAdjacency.get(candidate.file) ?? []).map((f) => moduleOf.get(f)).filter((m): m is string => !!m && m !== own))].sort();
    const reachableFiles = reachable(candidate.file, runtimeAdjacency, MAX_REACHABLE);
    const reachableModules = [...new Set([...reachableFiles].map((f) => moduleOf.get(f)).filter((m): m is string => !!m && m !== own))].sort();
    for (const module of reachableModules) {
      entryEdges.push({ entry: candidate.file, module, direct: direct.includes(module) });
    }
    return {
      file: candidate.file,
      subproject: candidate.subproject,
      kinds: candidate.kinds,
      confidence: candidate.declared ? 'confirmed' : 'inferred',
      evidence: candidate.evidence,
      directModules: direct,
      reachableModules,
      reachableFiles: reachableFiles.size,
    };
  });

  // ----------------------------------------------------------------- cycles
  const generatedFile = (f: string) => analyses.get(f)?.generated === true;
  const edgeLine = new Map(edges.filter((e) => e.kind !== 'type-only').map((e) => [`${e.from}\u0000${e.to}`, e.line]));
  const fileCycles: DependencyCycle[] = cyclicComponents([...analyses.keys()].sort(), runtimeAdjacency).map((component) => {
    const nodes = representativeCycle(component, runtimeAdjacency);
    return {
      nodes,
      componentSize: component.length,
      generatedOnly: component.every(generatedFile),
      edges: nodes.map((node, i) => {
        const to = nodes[(i + 1) % nodes.length];
        return { from: node, to, line: edgeLine.get(`${node}\u0000${to}`) ?? 0 };
      }),
    };
  });
  const generatedModules = new Set(modules.filter((m) => m.generated).map((m) => m.id));
  const moduleAdjacency = new Map<string, string[]>();
  for (const edge of moduleEdges) {
    if (edge.kinds.some((k) => k !== 'type-only')) {
      moduleAdjacency.set(edge.from, [...(moduleAdjacency.get(edge.from) ?? []), edge.to]);
    }
  }
  const moduleCycles: DependencyCycle[] = cyclicComponents(modules.map((m) => m.id), moduleAdjacency).map((component) => ({
    nodes: representativeCycle(component, moduleAdjacency),
    componentSize: component.length,
    generatedOnly: component.every((id) => generatedModules.has(id)),
    edges: [],
  }));
  const rankCycles = (cycles: DependencyCycle[]) =>
    cycles.sort((a, b) => Number(a.generatedOnly) - Number(b.generatedOnly) || a.nodes.length - b.nodes.length || a.nodes[0].localeCompare(b.nodes[0]));
  rankCycles(fileCycles);
  rankCycles(moduleCycles);
  if (fileCycles.length > limits.maxReportedItems) {
    warnings.push(`${fileCycles.length} file-level cycles found; only ${limits.maxReportedItems} are reported.`);
  }

  // ------------------------------------------------------------------- hubs
  const files: AnalyzedFile[] = [...analyzedSet].sort().map((file) => ({
    path: file,
    subproject: subprojectOf(file),
    module: moduleOf.get(file) ?? '',
    language: languageOf(posix.extname(file)),
    sizeBytes: fileEntries.get(file)?.sizeBytes ?? 0,
    imports: importsOf.get(file)?.size ?? 0,
    importedBy: importers.get(file)?.size ?? 0,
    layers: (layers.get(file) ?? []).map((f) => f.layer),
    generated: generatedFile(file),
    problems: analyses.get(file)?.problems ?? [],
  }));
  const hubs: HubFile[] = files
    .filter((f) => f.importedBy >= 2 && !f.generated)
    .sort((a, b) => b.importedBy - a.importedBy || a.path.localeCompare(b.path))
    .slice(0, 15)
    .map((f) => ({ file: f.path, importedBy: f.importedBy, imports: f.imports, module: f.module }));

  // ------------------------------------------------------------- subprojects
  const subprojects: ArchitectureSubproject[] = [...filesBySubproject.keys()].sort().map((sp) => {
    const info = technologies.subprojects.find((s) => s.path === sp);
    return {
      path: sp,
      name: info?.name ?? (sp ? posix.basename(sp) : scan.rootName),
      role: info?.role ?? 'unknown',
      sourceRoot: sourceRoots.get(sp) ?? sp,
      modules: modules.filter((m) => m.subproject === sp).map((m) => m.id),
      entryPoints: entryPoints.filter((e) => e.subproject === sp).map((e) => e.file),
      files: filesBySubproject.get(sp)?.length ?? 0,
      aliases: aliasConfigs
        .filter((c) => subprojectOf(c.scopeDir === '' ? 'x' : `${c.scopeDir}/x`) === sp)
        .flatMap((c) => c.aliases.map((a) => ({ pattern: a.pattern, targets: a.targets, config: c.config }))),
    };
  });

  const layerFindings: LayerFinding[] = [...layers.values()].flat().sort((a, b) => a.file.localeCompare(b.file) || a.layer.localeCompare(b.layer));
  const skippedCounts: Partial<Record<SkipReason, number>> = {};
  for (const s of skipped) {
    skippedCounts[s.reason] = (skippedCounts[s.reason] ?? 0) + 1;
  }
  const sortedUnresolved = unresolved.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  if (sortedUnresolved.length > limits.maxReportedItems) {
    warnings.push(`${sortedUnresolved.length} unresolved imports; only ${limits.maxReportedItems} are listed.`);
  }

  return {
    rootName: scan.rootName,
    generatedAt: new Date(startedAt).toISOString(),
    durationMs: Math.max(0, now() - startedAt),
    limits,
    subprojects,
    modules,
    layers: layerFindings,
    entryPoints,
    graph: { files, fileEdges: edges, moduleEdges, entryEdges },
    hubs,
    cycles: { files: fileCycles.slice(0, limits.maxReportedItems), modules: moduleCycles.slice(0, limits.maxReportedItems) },
    unresolvedImports: sortedUnresolved.slice(0, limits.maxReportedItems),
    externalPackages: [...externals.values()].sort((a, b) => a.subproject.localeCompare(b.subproject) || b.importCount - a.importCount || a.packageName.localeCompare(b.packageName)),
    stats: {
      filesAnalyzed: analyses.size,
      schemaFilesAnalyzed: schemaKinds.size,
      bytesRead,
      filesSkipped: skippedCounts,
      skippedExamples: skipped.slice(0, limits.maxReportedItems),
      fileEdges: edges.length,
      externalImports,
      unresolvedImports: unresolved.length,
      truncated,
    },
    warnings: warnings.slice(0, limits.maxReportedItems),
  };
}
