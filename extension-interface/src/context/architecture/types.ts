/**
 * Output of the Architecture Analyzer. Built from an existing
 * ProjectScanResult and TechnologyReport plus bounded reads of JS/TS source
 * files the scanner already listed. Nothing here is uploaded, and no source
 * text is stored: only paths, names, line numbers and short descriptions.
 * Paths are POSIX, relative to the project root.
 */

import type { CancellationSignal } from '../scanner/types';

/** confirmed: backed by content/structure evidence. inferred: naming or partial evidence only. */
export type FindingConfidence = 'confirmed' | 'inferred';

export type EvidenceKind =
  | 'content'
  | 'import'
  | 'export'
  | 'relationship'
  | 'structure'
  | 'manifest'
  | 'scanner'
  | 'convention'
  | 'name-hint';

export interface Evidence {
  kind: EvidenceKind;
  /** File the evidence comes from (relative path). */
  file: string;
  /** 1-based line, when known. */
  line?: number;
  /** Short, content-free reason (never raw source text). */
  detail: string;
}

// ---------------------------------------------------------------- imports

export type ImportKind =
  | 'static'
  | 'type-only'
  | 'side-effect'
  | 're-export'
  | 'dynamic'
  | 'require'
  | 'import-equals';

/** How a specifier was resolved to a project file. */
export type ResolutionVia = 'relative' | 'alias' | 'base-url' | 'package-imports' | 'workspace-package';

export interface FileEdge {
  from: string;
  to: string;
  kind: ImportKind;
  via: ResolutionVia;
  specifier: string;
  line: number;
  /** The edge crosses subproject boundaries. */
  crossSubproject: boolean;
}

export type UnresolvedReason =
  | 'not-in-scan'
  | 'excluded-directory'
  | 'outside-project'
  | 'alias-target-not-in-scan'
  | 'dynamic-expression';

export interface UnresolvedImport {
  file: string;
  specifier: string | null;
  kind: ImportKind;
  line: number;
  reason: UnresolvedReason;
  detail: string;
}

export interface ExternalPackageUsage {
  subproject: string;
  packageName: string;
  importCount: number;
  /** Files importing it (bounded). */
  files: string[];
  /** Declared in the subproject's (or its workspace root's) package.json; null if no manifest. */
  declared: boolean | null;
  builtin: boolean;
}

// ----------------------------------------------------------------- layers

export type ArchitecturalLayer =
  | 'route'
  | 'controller'
  | 'service'
  | 'repository'
  | 'model'
  | 'validation'
  | 'middleware'
  | 'database'
  | 'schema'
  | 'page'
  | 'component'
  | 'hook'
  | 'api-client'
  | 'bootstrap'
  | 'config'
  | 'type-definitions'
  | 'test';

export interface LayerFinding {
  file: string;
  layer: ArchitecturalLayer;
  confidence: FindingConfidence;
  evidence: Evidence[];
}

// ---------------------------------------------------------------- modules

export type ModuleBoundary =
  | 'feature-container'
  | 'directory'
  | 'split-directory'
  | 'source-root-files'
  | 'subproject-root-files';

export interface ModuleResponsibility {
  id: string;
  label: string;
  confidence: FindingConfidence;
  evidence: Evidence[];
}

export interface ArchitectureModule {
  /** "<subproject>::<module path>", unique across the report. */
  id: string;
  name: string;
  subproject: string;
  /** Directory the module covers (relative to the root). */
  path: string;
  boundary: ModuleBoundary;
  confidence: FindingConfidence;
  boundaryEvidence: Evidence[];
  files: string[];
  responsibilities: ModuleResponsibility[];
  /** Number of files per layer (confirmed and inferred). */
  layers: Partial<Record<ArchitecturalLayer, number>>;
  /** Import edges between files inside the module. */
  internalEdges: number;
  dependsOn: string[];
  usedBy: string[];
  entryPoints: string[];
  generated: boolean;
}

// ------------------------------------------------------------ entry points

export type EntryPointKind = 'declared' | 'script' | 'html-entry' | 'bootstrap' | 'framework-convention';

export interface ArchitectureEntryPoint {
  file: string;
  subproject: string;
  kinds: EntryPointKind[];
  confidence: FindingConfidence;
  evidence: Evidence[];
  /** Modules imported directly by the entry file. */
  directModules: string[];
  /** Modules reachable through runtime imports (bounded traversal). */
  reachableModules: string[];
  reachableFiles: number;
}

// ------------------------------------------------------------------ graph

export interface ModuleEdge {
  from: string;
  to: string;
  /** Number of file-level import edges. */
  weight: number;
  kinds: ImportKind[];
  /** Example file pairs (bounded). */
  examples: Array<{ from: string; to: string; line: number }>;
  crossSubproject: boolean;
}

export interface DependencyCycle {
  /** Ordered nodes of one representative cycle (first node repeated implicitly). */
  nodes: string[];
  /** Size of the strongly connected component containing it. */
  componentSize: number;
  /** Every file in the cycle is generated code. */
  generatedOnly: boolean;
  /** Example import lines closing the cycle (file-level cycles only). */
  edges: Array<{ from: string; to: string; line: number }>;
}

export interface HubFile {
  file: string;
  importedBy: number;
  imports: number;
  module: string;
}

export interface AnalyzedFile {
  path: string;
  subproject: string;
  module: string;
  language: 'TypeScript' | 'JavaScript' | 'Prisma' | 'SQL';
  sizeBytes: number;
  imports: number;
  importedBy: number;
  layers: ArchitecturalLayer[];
  generated: boolean;
  /** Tokenizer problems (e.g. unterminated template); analysis continued. */
  problems: string[];
}

export interface ArchitectureGraph {
  files: AnalyzedFile[];
  fileEdges: FileEdge[];
  moduleEdges: ModuleEdge[];
  /** Entry point -> module links. */
  entryEdges: Array<{ entry: string; module: string; direct: boolean }>;
}

// ----------------------------------------------------------------- report

export interface ArchitectureSubproject {
  path: string;
  name: string;
  /** Role from technology detection. */
  role: string;
  /** Main source directory ("src" when present), relative to the root. */
  sourceRoot: string;
  modules: string[];
  entryPoints: string[];
  files: number;
  aliases: Array<{ pattern: string; targets: string[]; config: string }>;
}

export type SkipReason =
  | 'oversized'
  | 'compiled-duplicate'
  | 'declaration-file'
  | 'minified'
  | 'binary'
  | 'unreadable'
  | 'file-limit'
  | 'byte-limit';

export interface ArchitectureLimits {
  /** Maximum JS/TS source files read and analysed. */
  maxSourceFiles: number;
  /** Maximum total bytes read across all files. */
  maxTotalBytes: number;
  /** Maximum schema files (.prisma/.sql) inspected. */
  maxSchemaFiles: number;
  /** Maximum cycles, unresolved imports and examples reported. */
  maxReportedItems: number;
}

export interface ArchitectureAnalysisStats {
  filesAnalyzed: number;
  schemaFilesAnalyzed: number;
  bytesRead: number;
  filesSkipped: Partial<Record<SkipReason, number>>;
  skippedExamples: Array<{ path: string; reason: SkipReason }>;
  fileEdges: number;
  externalImports: number;
  unresolvedImports: number;
  /** Analysis stopped early because of a limit. */
  truncated: boolean;
}

export interface ArchitectureReport {
  rootName: string;
  generatedAt: string;
  durationMs: number;
  limits: ArchitectureLimits;
  subprojects: ArchitectureSubproject[];
  modules: ArchitectureModule[];
  layers: LayerFinding[];
  entryPoints: ArchitectureEntryPoint[];
  graph: ArchitectureGraph;
  hubs: HubFile[];
  cycles: { files: DependencyCycle[]; modules: DependencyCycle[] };
  unresolvedImports: UnresolvedImport[];
  externalPackages: ExternalPackageUsage[];
  stats: ArchitectureAnalysisStats;
  warnings: string[];
}

export interface ArchitectureOptions {
  limits?: Partial<ArchitectureLimits>;
  cancellation?: CancellationSignal;
  now?: () => number;
}
