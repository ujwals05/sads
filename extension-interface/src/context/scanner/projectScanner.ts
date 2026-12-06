import type { Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { detectEntryPoints, stripJsonComments } from './entryPoints';
import { ProjectScanError, ScanCancelledError } from './errors';
import {
  DEFAULT_EXCLUDED_DIRECTORIES,
  type GitignoreRuleSet,
  isGeneratedFileName,
  isGitignored,
  parseGitignore,
} from './ignoreRules';
import { classifyImportantFile } from './importantFiles';
import { normalizeLimits } from './limits';
import { readSmallTextFile } from './safeRead';
import { isSensitiveDirectoryName, isSensitiveFileName } from './sensitiveFiles';
import type {
  DirectoryNode,
  FileEntry,
  ImportantFile,
  ProjectLanguageSummary,
  ProjectScanResult,
  ScanLimits,
  ScanOptions,
  ScanStats,
  ScanTruncation,
  SymlinkEntry,
} from './types';

/** Files stat'ed concurrently per directory. */
const STAT_CONCURRENCY = 32;

interface QueueItem {
  absolutePath: string;
  node: DirectoryNode;
  ruleSets: readonly GitignoreRuleSet[];
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown error';
}

function joinRelative(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function newDirectoryNode(relativePath: string, name: string, depth: number): DirectoryNode {
  return {
    path: relativePath,
    name,
    depth,
    directories: [],
    files: [],
    symlinks: [],
    truncatedBy: null,
    unreadable: false,
  };
}

function summarize(files: readonly FileEntry[], fileSet: ReadonlySet<string>): ProjectLanguageSummary {
  const extensions: Record<string, number> = {};
  for (const file of files) {
    if (file.extension) {
      extensions[file.extension] = (extensions[file.extension] ?? 0) + 1;
    }
  }
  const hasTsConfig = files.some((file) => /^tsconfig(\..+)?\.json$/.test(file.name));
  const tsCount = (extensions['.ts'] ?? 0) + (extensions['.tsx'] ?? 0) + (extensions['.mts'] ?? 0) + (extensions['.cts'] ?? 0);
  const jsCount = (extensions['.js'] ?? 0) + (extensions['.jsx'] ?? 0) + (extensions['.mjs'] ?? 0) + (extensions['.cjs'] ?? 0);
  const isNode = fileSet.has('package.json');

  let language: ProjectLanguageSummary['language'] = null;
  if (hasTsConfig || tsCount > 0) {
    language = 'TypeScript';
  } else if (isNode || jsCount > 0) {
    language = 'JavaScript';
  }
  return { ecosystem: isNode ? 'node' : 'unknown', language, extensions };
}

/**
 * Scan a local project's structure. Read-only: it lists directories, stats
 * files and reads only package.json, tsconfig*.json and .gitignore files
 * (size-limited, never following symlinks). It never modifies, executes or
 * uploads anything, and skips generated, ignored and secret-bearing paths.
 *
 * Throws `ProjectScanError` if the root is unusable and `ScanCancelledError`
 * if cancelled.
 */
export async function scanProject(rootPath: string, options: ScanOptions = {}): Promise<ProjectScanResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const limits: ScanLimits = normalizeLimits(options.limits);
  const respectGitignore = options.respectGitignore ?? true;
  const excludedDirectories = new Set([...DEFAULT_EXCLUDED_DIRECTORIES, ...(options.extraExcludedDirectories ?? [])]);

  const isCancelled = () => options.cancellation?.isCancellationRequested === true;
  const throwIfCancelled = () => {
    if (isCancelled()) {
      throw new ScanCancelledError();
    }
  };

  throwIfCancelled();

  // The workspace folder itself may be a symlink the user opened; resolve it
  // once. Nothing below the root is ever followed.
  let realRoot: string;
  try {
    realRoot = await fs.realpath(rootPath);
    const stat = await fs.stat(realRoot);
    if (!stat.isDirectory()) {
      throw new ProjectScanError('The project root is not a directory.', 'ROOT_NOT_DIRECTORY');
    }
  } catch (error) {
    if (error instanceof ProjectScanError) {
      throw error;
    }
    const code = errorCode(error);
    throw code === 'ENOENT' || code === 'ENOTDIR'
      ? new ProjectScanError('The project folder no longer exists.', 'ROOT_NOT_FOUND')
      : new ProjectScanError(`The project folder could not be read (${code}).`, 'ROOT_UNREADABLE');
  }

  const stats: ScanStats = {
    filesListed: 0,
    directoriesVisited: 0,
    symlinksSkipped: 0,
    totalSizeBytes: 0,
    skipped: {
      'excluded-directory': 0,
      'generated-file': 0,
      gitignored: 0,
      sensitive: 0,
      unreadable: 0,
      'unsupported-type': 0,
    },
  };
  const truncated: ScanTruncation = {
    depthLimitReached: false,
    fileLimitReached: false,
    directoryLimitReached: false,
  };
  const warnings: string[] = [];
  const files: FileEntry[] = [];
  const symlinks: SymlinkEntry[] = [];

  const tree = newDirectoryNode('', path.basename(rootPath), 0);
  const queue: QueueItem[] = [{ absolutePath: realRoot, node: tree, ruleSets: [] }];
  let rootUnreadable = false;

  walk: while (queue.length > 0) {
    throwIfCancelled();
    const item = queue.shift()!;
    const { node } = item;

    if (stats.directoriesVisited >= limits.maxDirectories) {
      truncated.directoryLimitReached = true;
      node.truncatedBy = 'directory-limit';
      for (const rest of queue) {
        rest.node.truncatedBy = 'directory-limit';
      }
      break;
    }

    let entries: Dirent[];
    try {
      entries = await fs.readdir(item.absolutePath, { withFileTypes: true });
    } catch (error) {
      node.unreadable = true;
      stats.skipped.unreadable++;
      if (node.path === '') {
        rootUnreadable = true;
      }
      warnings.push(`Could not read directory "${node.path || '.'}" (${errorCode(error)}).`);
      continue;
    }
    stats.directoriesVisited++;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    let ruleSets = item.ruleSets;
    if (respectGitignore && entries.some((entry) => entry.name === '.gitignore' && entry.isFile())) {
      const content = await readSmallTextFile(path.join(item.absolutePath, '.gitignore'), limits.maxFileSizeBytes);
      if (content === null) {
        warnings.push(`Could not read "${joinRelative(node.path, '.gitignore')}"; its rules were not applied.`);
      } else {
        ruleSets = [...ruleSets, parseGitignore(content, node.path)];
      }
    }

    const filesToStat: Array<{ name: string; relativePath: string }> = [];

    for (const entry of entries) {
      const relativePath = joinRelative(node.path, entry.name);

      if (entry.isSymbolicLink()) {
        if (isSensitiveFileName(entry.name) || isSensitiveDirectoryName(entry.name)) {
          stats.skipped.sensitive++;
          continue;
        }
        if (respectGitignore && isGitignored(ruleSets, relativePath, false)) {
          stats.skipped.gitignored++;
          continue;
        }
        stats.symlinksSkipped++;
        node.symlinks.push(entry.name);
        symlinks.push({ path: relativePath, followed: false });
        continue;
      }

      if (entry.isDirectory()) {
        if (excludedDirectories.has(entry.name)) {
          stats.skipped['excluded-directory']++;
          continue;
        }
        if (isSensitiveDirectoryName(entry.name)) {
          stats.skipped.sensitive++;
          continue;
        }
        if (respectGitignore && isGitignored(ruleSets, relativePath, true)) {
          stats.skipped.gitignored++;
          continue;
        }
        const child = newDirectoryNode(relativePath, entry.name, node.depth + 1);
        node.directories.push(child);
        if (child.depth > limits.maxDepth) {
          child.truncatedBy = 'depth';
          truncated.depthLimitReached = true;
          continue;
        }
        queue.push({ absolutePath: path.join(item.absolutePath, entry.name), node: child, ruleSets });
        continue;
      }

      if (!entry.isFile()) {
        stats.skipped['unsupported-type']++;
        continue;
      }
      if (isSensitiveFileName(entry.name)) {
        stats.skipped.sensitive++;
        continue;
      }
      if (isGeneratedFileName(entry.name)) {
        stats.skipped['generated-file']++;
        continue;
      }
      if (respectGitignore && isGitignored(ruleSets, relativePath, false)) {
        stats.skipped.gitignored++;
        continue;
      }
      filesToStat.push({ name: entry.name, relativePath });
    }

    for (let i = 0; i < filesToStat.length; i += STAT_CONCURRENCY) {
      throwIfCancelled();
      const batch = filesToStat.slice(i, i + STAT_CONCURRENCY);
      const results = await Promise.all(
        batch.map(({ name }) =>
          fs.lstat(path.join(item.absolutePath, name)).then(
            (stat) => ({ stat, error: null }),
            (error: unknown) => ({ stat: null, error }),
          ),
        ),
      );
      for (let j = 0; j < batch.length; j++) {
        const { name, relativePath } = batch[j];
        const { stat: result, error } = results[j];
        if (!result) {
          stats.skipped.unreadable++;
          warnings.push(`Could not read file metadata for "${relativePath}" (${errorCode(error)}).`);
          continue;
        }
        if (!result.isFile()) {
          // Replaced between readdir and lstat; ignore rather than follow.
          stats.skipped['unsupported-type']++;
          continue;
        }
        if (stats.filesListed >= limits.maxFiles) {
          truncated.fileLimitReached = true;
          node.truncatedBy = 'file-limit';
          for (const rest of queue) {
            rest.node.truncatedBy = 'file-limit';
          }
          break walk;
        }
        stats.filesListed++;
        stats.totalSizeBytes += result.size;
        node.files.push(name);
        files.push({
          path: relativePath,
          name,
          extension: path.extname(name).toLowerCase(),
          sizeBytes: result.size,
          oversized: result.size > limits.maxFileSizeBytes,
        });
      }
    }

    // Keep the extension host responsive on very large trees.
    await yieldToEventLoop();
  }

  if (rootUnreadable) {
    throw new ProjectScanError('The project folder could not be read.', 'ROOT_UNREADABLE');
  }

  throwIfCancelled();

  const fileSet = new Set(files.map((file) => file.path));
  const importantFiles: ImportantFile[] = [];
  for (const file of files) {
    const kind = classifyImportantFile(file.path, file.name);
    if (kind) {
      importantFiles.push({ path: file.path, kind });
    }
  }

  const entryPoints = await detectEntryPoints({
    files: fileSet,
    isCancelled,
    readJson: async (relativePath) => {
      const content = await readSmallTextFile(path.join(realRoot, ...relativePath.split('/')), limits.maxFileSizeBytes);
      if (content === null) {
        warnings.push(`Could not read "${relativePath}" (unreadable or larger than ${limits.maxFileSizeBytes} bytes).`);
        return null;
      }
      try {
        return JSON.parse(stripJsonComments(content)) as unknown;
      } catch {
        warnings.push(`"${relativePath}" is not valid JSON.`);
        return null;
      }
    },
  });

  throwIfCancelled();

  return {
    rootPath: realRoot,
    rootName: path.basename(rootPath),
    scannedAt: new Date(startedAt).toISOString(),
    durationMs: Math.max(0, now() - startedAt),
    limits,
    respectGitignore,
    summary: summarize(files, fileSet),
    tree,
    files,
    symlinks,
    importantFiles,
    entryPoints,
    stats,
    truncated,
    warnings,
  };
}
