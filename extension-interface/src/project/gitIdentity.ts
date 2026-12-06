import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/**
 * Derives a stable, machine-independent project identity from the git
 * remote, without spawning git and without reading anything but a few small
 * files inside `.git`.
 *
 * Identity key format (validated again by the backend):
 *   git:<host>[:port]/<repo path>[#<sub/dir>]
 * e.g. both `git@github.com:Acme/Payments.git` and
 * `https://token@github.com/acme/payments` become `git:github.com/acme/payments`.
 */

const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_PARENT_LEVELS = 25;

export interface NormalizedRemote {
  /** Lower-case host, with a non-default port when present. */
  host: string;
  /** Lower-case repo path without leading slash or trailing ".git". */
  repoPath: string;
}

const SEGMENT_PATTERN = /^[A-Za-z0-9._~%-]+$/;

/**
 * Normalise a git remote URL. Credentials, protocol, default ports and a
 * trailing ".git" are dropped. Returns null for local-path remotes or
 * anything that cannot be safely represented.
 */
export function normalizeRemoteUrl(raw: string): NormalizedRemote | null {
  const url = raw.trim();
  if (!url) {
    return null;
  }

  let host: string;
  let port = '';
  let repoPath: string;

  // scp-like syntax: [user@]host:path  (no scheme, colon before any slash)
  const scpLike = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(url);

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:', 'ssh+git:'].includes(parsed.protocol)) {
      return null; // file:// and other local transports are not shareable identities
    }
    host = parsed.hostname;
    const defaultPorts = new Set(['', '22', '80', '443', '9418']);
    port = defaultPorts.has(parsed.port) ? '' : parsed.port;
    repoPath = decodeURIComponent(parsed.pathname);
  } else if (scpLike && !/^[a-z]:$/i.test(`${scpLike[1]}:`)) {
    host = scpLike[1];
    repoPath = scpLike[2];
  } else {
    return null;
  }

  host = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (!/^[a-z0-9.-]+$/.test(host)) {
    return null;
  }

  const segments = repoPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s.length > 0);

  if (segments.length > 0) {
    segments[segments.length - 1] = segments[segments.length - 1].replace(/\.git$/i, '');
  }

  const cleaned = segments
    .filter((s) => s.length > 0)
    .map((s) => s.toLowerCase());

  if (
    cleaned.length === 0 ||
    cleaned.some((s) => s === '.' || s === '..' || !SEGMENT_PATTERN.test(s))
  ) {
    return null;
  }

  return { host: port ? `${host}:${port}` : host, repoPath: cleaned.join('/') };
}

/** Build the identity key; `subPath` is the project folder relative to the repo root. */
export function buildGitIdentityKey(remote: NormalizedRemote, subPath: string): string | null {
  const sub = subPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s.length > 0 && s !== '.');

  if (sub.some((s) => s === '..' || !SEGMENT_PATTERN.test(s))) {
    return null;
  }

  const base = `git:${remote.host}/${remote.repoPath}`;
  const key = sub.length > 0 ? `${base}#${sub.join('/')}` : base;
  return key.length <= 512 ? key : null;
}

export function repositoryUrlFor(remote: NormalizedRemote): string {
  return `https://${remote.host}/${remote.repoPath}`;
}

/**
 * Parse `[remote "<name>"] url = ...` entries from a git config file.
 * Returns the `origin` URL when present, otherwise the first remote.
 */
export function parseRemoteFromGitConfig(config: string): string | null {
  const remotes: Array<{ name: string; url: string }> = [];
  let current: string | null = null;

  for (const rawLine of config.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    const section = /^\[\s*([^\s\]"]+)(?:\s+"([^"]*)")?\s*\]$/.exec(line);
    if (section) {
      current = section[1].toLowerCase() === 'remote' && section[2] !== undefined ? section[2] : null;
      continue;
    }
    if (current === null) {
      continue;
    }
    const kv = /^url\s*=\s*(.+)$/i.exec(line);
    if (kv && !remotes.some((r) => r.name === current)) {
      remotes.push({ name: current, url: kv[1].trim().replace(/^"(.*)"$/, '$1') });
    }
  }

  return (remotes.find((r) => r.name === 'origin') ?? remotes[0])?.url ?? null;
}

async function readSmallFile(filePath: string, maxBytes: number): Promise<string | null> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

export interface GitRepository {
  /** Working tree root (the directory containing `.git`). */
  root: string;
  /** Path to the shared git config file. */
  configPath: string;
}

/** Walk up from `startDir` to the nearest git working tree. */
export async function findGitRepository(startDir: string): Promise<GitRepository | null> {
  let dir = path.resolve(startDir);

  for (let level = 0; level <= MAX_PARENT_LEVELS; level++) {
    const dotGit = path.join(dir, '.git');
    try {
      const stat = await fs.stat(dotGit);
      if (stat.isDirectory()) {
        return { root: dir, configPath: path.join(dotGit, 'config') };
      }
      if (stat.isFile()) {
        // Worktree / submodule: ".git" is a file pointing at the real git dir.
        const pointer = await readSmallFile(dotGit, 4096);
        const gitDirMatch = pointer ? /^gitdir:\s*(.+)$/m.exec(pointer) : null;
        if (!gitDirMatch) {
          return null;
        }
        const gitDir = path.resolve(dir, gitDirMatch[1].trim());
        const commonDir = await readSmallFile(path.join(gitDir, 'commondir'), 4096);
        const configDir = commonDir ? path.resolve(gitDir, commonDir.trim()) : gitDir;
        return { root: dir, configPath: path.join(configDir, 'config') };
      }
    } catch {
      // Not here; keep walking up.
    }

    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }

  return null;
}

export interface GitIdentity {
  key: string;
  repositoryUrl: string;
}

/** Identity for `projectRoot`, or null when it has no usable git remote. */
export async function detectGitIdentity(projectRoot: string): Promise<GitIdentity | null> {
  const repo = await findGitRepository(projectRoot);
  if (!repo) {
    return null;
  }

  const config = await readSmallFile(repo.configPath, MAX_GIT_CONFIG_BYTES);
  const remoteUrl = config ? parseRemoteFromGitConfig(config) : null;
  const remote = remoteUrl ? normalizeRemoteUrl(remoteUrl) : null;
  if (!remote) {
    return null;
  }

  const subPath = path.relative(repo.root, path.resolve(projectRoot));
  if (subPath.startsWith('..') || path.isAbsolute(subPath)) {
    return null;
  }

  const key = buildGitIdentityKey(remote, subPath);
  return key ? { key, repositoryUrl: repositoryUrlFor(remote) } : null;
}
