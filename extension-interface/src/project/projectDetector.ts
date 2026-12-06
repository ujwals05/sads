import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { ECOSYSTEM_DETECTORS, type EcosystemDetector, type ProjectFiles } from './ecosystems';
import { detectGitIdentity } from './gitIdentity';
import type { DetectedProject, ProjectIdentity } from './projectTypes';

const DEFAULT_MAX_BYTES = 256 * 1024;

/** Read-only access to files directly in the project root. */
export function rootFiles(root: string): ProjectFiles {
  const resolve = (relativePath: string) => {
    const full = path.resolve(root, relativePath);
    const rel = path.relative(root, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Path escapes the project root.');
    }
    return full;
  };

  return {
    async exists(relativePath) {
      try {
        return (await fs.stat(resolve(relativePath))).isFile();
      } catch {
        return false;
      }
    },
    async readText(relativePath, maxBytes = DEFAULT_MAX_BYTES) {
      try {
        const full = resolve(relativePath);
        const stat = await fs.stat(full);
        if (!stat.isFile() || stat.size > maxBytes) {
          return null;
        }
        return await fs.readFile(full, 'utf8');
      } catch {
        return null;
      }
    },
  };
}

export interface DetectOptions {
  /** Identity used when the folder has no git remote ("local:<uuid>"). */
  getLocalIdentityKey: (rootPath: string) => Promise<string>;
  detectors?: readonly EcosystemDetector[];
  gitIdentity?: typeof detectGitIdentity;
}

/**
 * Inspect a project folder. Reads only manifests, lockfile presence and the
 * git config; never scans the tree, uploads source or touches dependencies.
 */
export async function detectProject(
  folder: { name: string; fsPath: string },
  options: DetectOptions,
): Promise<DetectedProject> {
  const rootPath = folder.fsPath;
  const stat = await fs.stat(rootPath).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new ProjectDetectionError(`The folder "${folder.name}" no longer exists.`);
  }

  const files = rootFiles(rootPath);
  let detection = null;
  for (const detector of options.detectors ?? ECOSYSTEM_DETECTORS) {
    detection = await detector.detect(files);
    if (detection) {
      break;
    }
  }

  const git = await (options.gitIdentity ?? detectGitIdentity)(rootPath);
  const identity: ProjectIdentity = git
    ? { key: git.key, source: 'GIT_REMOTE', repositoryUrl: git.repositoryUrl }
    : {
        key: await options.getLocalIdentityKey(rootPath),
        source: 'LOCAL',
        repositoryUrl: null,
      };

  const name = (detection?.declaredName ?? folder.name).slice(0, 100);

  return {
    name,
    rootPath,
    ecosystem: detection?.ecosystem ?? 'unknown',
    projectType: detection?.projectType ?? 'Unknown',
    language: detection?.language ?? null,
    packageManager: detection?.packageManager ?? null,
    manifestFiles: detection?.manifestFiles ?? [],
    lockfiles: detection?.lockfiles ?? [],
    identity,
    warnings: detection?.warnings ?? [],
  };
}

export class ProjectDetectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectDetectionError';
  }
}
