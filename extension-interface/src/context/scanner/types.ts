/**
 * Structured output of the Project Scanner. Everything here stays on this
 * machine: the scanner never uploads file contents or metadata anywhere.
 * Paths are POSIX-style and relative to the project root.
 */

/** Minimal cancellation contract; `vscode.CancellationToken` satisfies it. */
export interface CancellationSignal {
  readonly isCancellationRequested: boolean;
}

export interface ScanLimits {
  /** Deepest directory level descended into (root = 0). */
  maxDepth: number;
  /** Maximum number of files recorded; the scan stops (truncated) beyond it. */
  maxFiles: number;
  /** Maximum number of directories visited. */
  maxDirectories: number;
  /**
   * Files larger than this are still listed but never read. Also caps the
   * size of manifests/config files the scanner parses (package.json, ...).
   */
  maxFileSizeBytes: number;
}

export interface ScanOptions {
  limits?: Partial<ScanLimits>;
  /** Respect .gitignore files inside the project (default true). */
  respectGitignore?: boolean;
  /** Extra directory names to exclude, in addition to the defaults. */
  extraExcludedDirectories?: string[];
  cancellation?: CancellationSignal;
  /** Injected for tests; defaults to Date.now. */
  now?: () => number;
}

export type EntryKind = 'file' | 'directory' | 'symlink';

export interface FileEntry {
  path: string;
  name: string;
  /** Lower-case extension including the dot ("" if none). */
  extension: string;
  sizeBytes: number;
  /** Larger than `maxFileSizeBytes`; never read. */
  oversized: boolean;
}

export interface SymlinkEntry {
  path: string;
  /** Symlinks are recorded but never followed. */
  followed: false;
}

export interface DirectoryNode {
  /** "" for the project root. */
  path: string;
  name: string;
  depth: number;
  directories: DirectoryNode[];
  /** File names directly in this directory. */
  files: string[];
  symlinks: string[];
  /**
   * Why this directory's contents are incomplete: not descended into
   * (`depth`, `directory-limit`) or listing stopped (`file-limit`).
   */
  truncatedBy: 'depth' | 'file-limit' | 'directory-limit' | null;
  /** The directory could not be read (permission or I/O error). */
  unreadable: boolean;
}

export type ImportantFileKind =
  | 'readme'
  | 'license'
  | 'changelog'
  | 'contributing'
  | 'package-manifest'
  | 'lockfile'
  | 'typescript-config'
  | 'javascript-config'
  | 'build-config'
  | 'framework-config'
  | 'lint-format-config'
  | 'test-config'
  | 'runtime-version'
  | 'container'
  | 'ci'
  | 'vcs-config'
  | 'editor-config'
  | 'env-example';

export interface ImportantFile {
  path: string;
  kind: ImportantFileKind;
}

export type EntryPointSource =
  | 'package.json#main'
  | 'package.json#module'
  | 'package.json#types'
  | 'package.json#bin'
  | 'package.json#exports'
  | 'package.json#scripts'
  | 'tsconfig.json#files'
  | 'convention';

export interface EntryPoint {
  /** Path of the entry point as declared (may point at build output). */
  path: string;
  source: EntryPointSource;
  /** Which package.json/tsconfig declared it ("" for conventions). */
  declaredIn: string;
  /** Whether `path` was found among the scanned files. */
  exists: boolean;
  /** Likely TypeScript/JS source for a build-output path (e.g. dist/index.js -> src/index.ts). */
  sourcePath: string | null;
  /** "declared" from a manifest, or "inferred" from naming conventions. */
  confidence: 'declared' | 'inferred';
}

export type SkipReason =
  | 'excluded-directory'
  | 'generated-file'
  | 'gitignored'
  | 'sensitive'
  | 'unreadable'
  | 'unsupported-type';

export interface ScanStats {
  filesListed: number;
  directoriesVisited: number;
  symlinksSkipped: number;
  totalSizeBytes: number;
  /** Counts only; names of skipped sensitive files are never reported. */
  skipped: Record<SkipReason, number>;
}

export interface ScanTruncation {
  depthLimitReached: boolean;
  fileLimitReached: boolean;
  directoryLimitReached: boolean;
}

export interface ProjectLanguageSummary {
  ecosystem: 'node' | 'unknown';
  language: 'TypeScript' | 'JavaScript' | null;
  /** Counts of scanned files per extension, e.g. { ".ts": 40 }. */
  extensions: Record<string, number>;
}

export interface ProjectScanResult {
  /** Absolute local root path (never sent to the backend). */
  rootPath: string;
  rootName: string;
  scannedAt: string;
  durationMs: number;
  limits: ScanLimits;
  respectGitignore: boolean;
  summary: ProjectLanguageSummary;
  tree: DirectoryNode;
  files: FileEntry[];
  symlinks: SymlinkEntry[];
  importantFiles: ImportantFile[];
  entryPoints: EntryPoint[];
  stats: ScanStats;
  truncated: ScanTruncation;
  /** Non-fatal problems, with relative paths only. */
  warnings: string[];
}
