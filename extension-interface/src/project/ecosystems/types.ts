/**
 * An ecosystem detector inspects only a handful of well-known files in the
 * project root. Detectors must never scan the tree, install anything or
 * modify files. Add new ecosystems (Python, Go, ...) by implementing this
 * interface and registering the detector in ./index.ts.
 */
export interface EcosystemDetection {
  ecosystem: string;
  projectType: string;
  /** Name declared by the manifest (e.g. package.json "name"), if any. */
  declaredName: string | null;
  language: string | null;
  packageManager: string | null;
  manifestFiles: string[];
  lockfiles: string[];
  warnings: string[];
}

export interface ProjectFiles {
  /** True if `relativePath` exists as a regular file in the project root. */
  exists(relativePath: string): Promise<boolean>;
  /** Read a small text file; null if missing, too large or unreadable. */
  readText(relativePath: string, maxBytes?: number): Promise<string | null>;
}

export interface EcosystemDetector {
  id: string;
  /** Returns null when the folder is not a project of this ecosystem. */
  detect(files: ProjectFiles): Promise<EcosystemDetection | null>;
}
