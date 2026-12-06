/**
 * Output of Technology and Framework Detection. Built only from an existing
 * ProjectScanResult plus a few allow-listed manifests, lockfiles and config
 * files. Nothing here is uploaded. Paths are POSIX, relative to the project root.
 */

import type { CancellationSignal } from '../scanner/types';

export type TechnologyCategory =
  | 'language'
  | 'runtime'
  | 'platform'
  | 'frontend-framework'
  | 'backend-framework'
  | 'fullstack-framework'
  | 'library'
  | 'styling'
  | 'database'
  | 'orm'
  | 'build-tool'
  | 'testing'
  | 'package-manager'
  | 'dev-tool'
  | 'infrastructure';

/**
 * - confirmed: explicitly declared (manifest dependency, manifest field,
 *   lockfile, tool-specific config backed by a declaration, source files).
 * - likely: a specific indicator without a declaration (config file or
 *   script invocation only, driver implying a database).
 * - possible: weak, indirect indicator (e.g. .tsx files without React).
 */
export type DetectionConfidence = 'confirmed' | 'likely' | 'possible';

/** strong -> confirmed, moderate -> likely, weak -> possible. */
export type EvidenceStrength = 'strong' | 'moderate' | 'weak';

export type EvidenceType =
  | 'dependency'
  | 'dev-dependency'
  | 'peer-dependency'
  | 'optional-dependency'
  | 'workspace-root-dependency'
  | 'manifest-field'
  | 'lockfile'
  | 'config-file'
  | 'schema'
  | 'script'
  | 'file-extension';

export interface TechnologyEvidence {
  type: EvidenceType;
  /** File the evidence came from (relative path). */
  file: string;
  /** Short, content-free description (never raw file contents). */
  detail: string;
  strength: EvidenceStrength;
}

export type DependencyType = 'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies';

export interface DeclaredDependency {
  packageName: string;
  dependencyType: DependencyType;
  /** Range as written in package.json, e.g. "^18.2.0". */
  range: string;
  manifest: string;
}

/**
 * Version information. `declared` is what the manifest asks for; `resolved`
 * is the exact version pinned by a lockfile. Neither means the package is
 * installed: node_modules is never inspected.
 */
export interface TechnologyVersion {
  declared: string | null;
  declaredIn: string | null;
  resolved: string | null;
  resolvedFrom: string | null;
}

export interface TechnologyDetection {
  /** Stable id, e.g. "react". */
  id: string;
  name: string;
  category: TechnologyCategory;
  confidence: DetectionConfidence;
  /** Subproject path ("" = project root). */
  subproject: string;
  version: TechnologyVersion | null;
  dependencies: DeclaredDependency[];
  evidence: TechnologyEvidence[];
}

export type SubprojectRole =
  | 'workspace-root'
  | 'vscode-extension'
  | 'fullstack'
  | 'frontend'
  | 'backend'
  | 'cli'
  | 'library'
  | 'unknown';

export interface SubprojectTechnologies {
  /** Directory relative to the root ("" = root). */
  path: string;
  /** package.json "name", else the directory name. */
  name: string;
  /** package.json path, or null for a root without one. */
  manifest: string | null;
  role: SubprojectRole;
  /** Why the role was chosen (deterministic rule descriptions). */
  roleEvidence: string[];
  /** Workspace root this package belongs to, if any. */
  workspaceRoot: string | null;
  /** Number of scanned files attributed to this subproject. */
  fileCount: number;
  technologies: TechnologyDetection[];
}

export type ConflictKind =
  | 'multiple-lockfiles'
  | 'package-manager-mismatch'
  | 'duplicate-declaration'
  | 'version-mismatch'
  | 'cross-subproject-versions';

export interface TechnologyConflict {
  kind: ConflictKind;
  subproject: string | null;
  technology: string | null;
  message: string;
}

export interface SummaryVersion {
  subproject: string;
  declared: string | null;
  resolved: string | null;
}

export interface TechnologySummaryEntry {
  id: string;
  name: string;
  category: TechnologyCategory;
  /** Strongest confidence across subprojects. */
  confidence: DetectionConfidence;
  subprojects: string[];
  versions: SummaryVersion[];
}

export interface LanguageShare {
  name: string;
  files: number;
}

export interface TechnologySummary {
  /** Language with the most source files, if any. */
  primaryLanguage: string | null;
  languages: LanguageShare[];
  technologies: TechnologySummaryEntry[];
  /** Technology ids grouped by category (confirmed and likely only). */
  byCategory: Partial<Record<TechnologyCategory, string[]>>;
}

export interface TechnologyReport {
  rootName: string;
  generatedAt: string;
  subprojects: SubprojectTechnologies[];
  summary: TechnologySummary;
  conflicts: TechnologyConflict[];
  /** Relative paths whose contents were read (audit trail). */
  filesRead: string[];
  /** Non-fatal problems (malformed manifests, oversized lockfiles, ...). */
  warnings: string[];
}

export interface TechnologyDetectionOptions {
  cancellation?: CancellationSignal;
  /** Maximum number of package.json subprojects analysed (default 50). */
  maxSubprojects?: number;
  now?: () => number;
}
