import * as path from 'node:path';

import { LOCKFILES } from '../../project/ecosystems/nodeDetector';
import { ScanCancelledError } from '../scanner/errors';
import { readSmallTextFile } from '../scanner/safeRead';
import type { FileEntry, ProjectScanResult } from '../scanner/types';
import { LOCKFILE_PARSERS, type LockfileIndex } from './lockfiles';
import {
  findDeclaration,
  parseNodeVersionFile,
  parsePackageManagerField,
  parsePackageManifest,
  type PackageManifest,
} from './manifest';
import {
  CATEGORY_ORDER,
  DATABASE_CLIENTS,
  LANGUAGE_EXTENSIONS,
  PRISMA_PROVIDERS,
  TECHNOLOGY_READABLE_FILES,
  TECHNOLOGY_RULES,
  type TechnologyRule,
} from './rules';
import { buildSummary, findCrossSubprojectConflicts } from './summary';
import type {
  DeclaredDependency,
  DependencyType,
  DetectionConfidence,
  EvidenceStrength,
  EvidenceType,
  SubprojectRole,
  SubprojectTechnologies,
  TechnologyCategory,
  TechnologyConflict,
  TechnologyDetection,
  TechnologyDetectionOptions,
  TechnologyEvidence,
  TechnologyReport,
  TechnologyVersion,
} from './types';
import { matchesWorkspace, parsePnpmWorkspace, relativeTo } from './workspaces';

const posix = path.posix;

const DEFAULT_MAX_SUBPROJECTS = 50;
const MAX_CONFIG_EVIDENCE_PER_RULE = 5;
const MAX_PRISMA_SCHEMAS = 5;

const PACKAGE_MANAGER_NAMES: Readonly<Record<string, string>> = {
  npm: 'npm',
  pnpm: 'pnpm',
  yarn: 'Yarn',
  bun: 'Bun',
};

const DEPENDENCY_EVIDENCE: Readonly<Record<DependencyType, EvidenceType>> = {
  dependencies: 'dependency',
  devDependencies: 'dev-dependency',
  peerDependencies: 'peer-dependency',
  optionalDependencies: 'optional-dependency',
};

const STRENGTH_TO_CONFIDENCE: Readonly<Record<EvidenceStrength, DetectionConfidence>> = {
  strong: 'confirmed',
  moderate: 'likely',
  weak: 'possible',
};

const STRENGTH_RANK: Readonly<Record<EvidenceStrength, number>> = { strong: 3, moderate: 2, weak: 1 };

interface Subproject {
  path: string;
  manifestPath: string | null;
  manifest: PackageManifest | null;
  workspacePatterns: string[];
  workspaceRoot: Subproject | null;
  /** Files owned by this subproject, keyed by path relative to the subproject. */
  files: Map<string, FileEntry>;
  lockfiles: Array<{ file: string; manager: string; index: LockfileIndex | null }>;
}

interface Draft {
  id: string;
  name: string;
  category: TechnologyCategory;
  evidence: TechnologyEvidence[];
  dependencies: DeclaredDependency[];
  version: TechnologyVersion | null;
  /** Package whose lockfile entry provides the resolved version. */
  versionPackage: { name: string; range: string; owner: Subproject } | null;
}

class DraftSet {
  readonly drafts = new Map<string, Draft>();

  get(id: string, name: string, category: TechnologyCategory): Draft {
    let draft = this.drafts.get(id);
    if (!draft) {
      draft = { id, name, category, evidence: [], dependencies: [], version: null, versionPackage: null };
      this.drafts.set(id, draft);
    }
    return draft;
  }

  add(id: string, name: string, category: TechnologyCategory, evidence: TechnologyEvidence): Draft {
    const draft = this.get(id, name, category);
    const duplicate = draft.evidence.some(
      (e) => e.type === evidence.type && e.file === evidence.file && e.detail === evidence.detail,
    );
    if (!duplicate) {
      draft.evidence.push(evidence);
    }
    return draft;
  }

  has(id: string): boolean {
    return this.drafts.has(id);
  }
}

function dirOf(filePath: string): string {
  const dir = posix.dirname(filePath);
  return dir === '.' ? '' : dir;
}

function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

function emptyVersion(): TechnologyVersion {
  return { declared: null, declaredIn: null, resolved: null, resolvedFrom: null };
}

/** Command names invoked by a script, e.g. "npx vite build && tsc -p ." -> [vite, tsc]. */
function scriptCommands(command: string): string[] {
  return command
    .split(/[\s;&|()]+/)
    .map((token) => token.replace(/^(\.\/)?node_modules\/\.bin\//, ''))
    .filter((token) => /^[@\w][\w./-]*$/.test(token));
}

/**
 * Compare a declared range with a lockfile version for the simple forms
 * ("1.2.3", "^1.2.3", "~1.2.3"). Returns false when they clearly disagree,
 * null when the range form is not checked.
 */
function rangeAgrees(range: string, resolved: string): boolean | null {
  const match = /^([\^~]?)(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
  const version = /^(\d+)\.(\d+)\.(\d+)/.exec(resolved);
  if (!match || !version) {
    return null;
  }
  const [, op, major, minor] = match;
  if (op === '') {
    return resolved === `${match[2]}.${match[3]}.${match[4]}`;
  }
  if (op === '~') {
    return version[1] === major && version[2] === minor;
  }
  return major === '0' ? version[1] === '0' && version[2] === minor : version[1] === major;
}

function confidenceOf(evidence: readonly TechnologyEvidence[]): DetectionConfidence {
  let best: EvidenceStrength = 'weak';
  for (const e of evidence) {
    if (STRENGTH_RANK[e.strength] > STRENGTH_RANK[best]) {
      best = e.strength;
    }
  }
  return STRENGTH_TO_CONFIDENCE[best];
}

/**
 * Detect languages, runtimes, frameworks, libraries, databases, build and
 * test tools, package managers and dev tools from an existing scan.
 *
 * Reads only allow-listed files that the scanner already listed (so
 * excluded, ignored and secret paths are never touched) and that are within
 * the scanner's size limit. Nothing is installed, executed or uploaded.
 */
export async function detectTechnologies(
  scan: ProjectScanResult,
  options: TechnologyDetectionOptions = {},
): Promise<TechnologyReport> {
  const now = options.now ?? Date.now;
  const isCancelled = () => options.cancellation?.isCancellationRequested === true;
  const throwIfCancelled = () => {
    if (isCancelled()) {
      throw new ScanCancelledError();
    }
  };
  throwIfCancelled();

  const warnings: string[] = [];
  const filesRead: string[] = [];
  const conflicts: TechnologyConflict[] = [];
  const fileMap = new Map(scan.files.map((file) => [file.path, file]));
  const maxBytes = scan.limits.maxFileSizeBytes;

  const readText = async (relativePath: string): Promise<string | null> => {
    const entry = fileMap.get(relativePath);
    if (!entry) {
      return null;
    }
    if (entry.oversized) {
      warnings.push(
        `"${relativePath}" (${entry.sizeBytes} bytes) exceeds the ${maxBytes}-byte file size limit and was not read.`,
      );
      return null;
    }
    const text = await readSmallTextFile(
      path.join(scan.rootPath, ...relativePath.split('/')),
      maxBytes,
      TECHNOLOGY_READABLE_FILES,
    );
    if (text === null) {
      warnings.push(`Could not read "${relativePath}".`);
      return null;
    }
    filesRead.push(relativePath);
    return text;
  };

  // 1. Subprojects: every directory with a package.json (plus the root).
  const maxSubprojects = Math.max(1, Math.floor(options.maxSubprojects ?? DEFAULT_MAX_SUBPROJECTS));
  let manifestDirs = scan.files
    .filter((file) => file.name === 'package.json')
    .map((file) => dirOf(file.path))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  if (manifestDirs.length > maxSubprojects) {
    warnings.push(`Only the first ${maxSubprojects} of ${manifestDirs.length} package.json files were analysed.`);
    manifestDirs = manifestDirs.slice(0, maxSubprojects);
  }
  const dirs = new Set(['', ...manifestDirs]);

  const subprojects: Subproject[] = [];
  for (const dir of [...dirs].sort()) {
    throwIfCancelled();
    const manifestPath = manifestDirs.includes(dir) ? joinPath(dir, 'package.json') : null;
    let manifest: PackageManifest | null = null;
    if (manifestPath) {
      const text = await readText(manifestPath);
      if (text !== null) {
        const parsed = parsePackageManifest(text);
        if (parsed.ok) {
          manifest = parsed.manifest;
        } else {
          warnings.push(`"${manifestPath}" ${parsed.error}; its dependencies were not analysed.`);
        }
      }
    }
    const workspacePatterns = [...(manifest?.workspaces ?? [])];
    const pnpmWorkspace = joinPath(dir, 'pnpm-workspace.yaml');
    if (fileMap.has(pnpmWorkspace)) {
      const text = await readText(pnpmWorkspace);
      if (text !== null) {
        workspacePatterns.push(...parsePnpmWorkspace(text));
      }
    }
    subprojects.push({
      path: dir,
      manifestPath,
      manifest,
      workspacePatterns,
      workspaceRoot: null,
      files: new Map(),
      lockfiles: [],
    });
  }

  // 2. Workspace membership (nearest declaring ancestor wins).
  for (const sub of subprojects) {
    for (const candidate of subprojects) {
      if (candidate === sub || candidate.workspacePatterns.length === 0) {
        continue;
      }
      const rel = relativeTo(candidate.path, sub.path);
      if (rel && matchesWorkspace(candidate.workspacePatterns, rel)) {
        if (!sub.workspaceRoot || candidate.path.length > sub.workspaceRoot.path.length) {
          sub.workspaceRoot = candidate;
        }
      }
    }
  }

  // 3. Attribute every scanned file to its nearest subproject.
  const byDepth = [...subprojects].sort((a, b) => b.path.length - a.path.length);
  for (const file of scan.files) {
    const owner = byDepth.find((sub) => relativeTo(sub.path, file.path) !== null)!;
    owner.files.set(relativeTo(owner.path, file.path)!, file);
  }

  // 4. Lockfiles directly inside each subproject directory.
  for (const sub of subprojects) {
    for (const [name, manager] of LOCKFILES) {
      const file = joinPath(sub.path, name);
      if (!fileMap.has(file)) {
        continue;
      }
      const parser = LOCKFILE_PARSERS[name];
      let index: LockfileIndex | null = null;
      if (parser) {
        const text = await readText(file);
        if (text !== null) {
          index = parser.parse(file, text);
          if (!index) {
            warnings.push(`"${file}" could not be parsed; resolved versions are unavailable from it.`);
          }
        }
      }
      sub.lockfiles.push({ file, manager, index });
    }
  }

  // 5. Per-subproject detection.
  const results: SubprojectTechnologies[] = [];
  for (const sub of subprojects) {
    throwIfCancelled();
    const drafts = new DraftSet();
    const manifestFile = sub.manifestPath ?? '';
    const manifest = sub.manifest;

    detectLanguages(sub, drafts);

    if (manifest) {
      detectDeclaredDependencies(sub, manifest, drafts, conflicts);
      detectScripts(manifest, manifestFile, drafts);
      detectRuntimeAndPlatform(sub, manifest, drafts);
      await detectNodeVersionFiles(sub, drafts, readText);
    }

    detectConfigFiles(sub, drafts);
    await detectPrismaDatabases(sub, drafts, readText);
    inheritWorkspaceRootDependencies(sub, drafts);
    detectWeakIndicators(sub, drafts);
    detectPackageManagers(sub, drafts, conflicts);
    resolveVersions(sub, drafts, conflicts);

    const technologies = [...drafts.drafts.values()]
      .map<TechnologyDetection>((draft) => ({
        id: draft.id,
        name: draft.name,
        category: draft.category,
        confidence: confidenceOf(draft.evidence),
        subproject: sub.path,
        version: draft.version,
        dependencies: draft.dependencies,
        evidence: draft.evidence,
      }))
      .sort(
        (a, b) =>
          CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.name.localeCompare(b.name),
      );

    if (!sub.manifestPath && sub.files.size === 0 && technologies.length === 0) {
      continue;
    }

    const { role, roleEvidence } = classifyRole(sub, technologies, subprojects);
    results.push({
      path: sub.path,
      name: manifest?.name ?? (sub.path ? posix.basename(sub.path) : scan.rootName),
      manifest: sub.manifestPath,
      role,
      roleEvidence,
      workspaceRoot: sub.workspaceRoot?.path ?? null,
      fileCount: sub.files.size,
      technologies,
    });
  }

  throwIfCancelled();
  conflicts.push(...findCrossSubprojectConflicts(results));

  return {
    rootName: scan.rootName,
    generatedAt: new Date(now()).toISOString(),
    subprojects: results,
    summary: buildSummary(results),
    conflicts,
    filesRead,
    warnings,
  };
}

function detectLanguages(sub: Subproject, drafts: DraftSet): void {
  const counts = new Map<string, { files: number; extensions: Set<string>; example: string }>();
  for (const file of sub.files.values()) {
    if (file.name.endsWith('.d.ts')) {
      continue;
    }
    const language = LANGUAGE_EXTENSIONS[file.extension];
    if (!language) {
      continue;
    }
    const entry = counts.get(language) ?? { files: 0, extensions: new Set<string>(), example: file.path };
    entry.files++;
    entry.extensions.add(file.extension);
    counts.set(language, entry);
  }
  for (const [language, { files, extensions, example }] of counts) {
    drafts.add(languageId(language), language, 'language', {
      type: 'file-extension',
      file: example,
      detail: `${files} ${[...extensions].sort().join('/')} file${files === 1 ? '' : 's'}`,
      strength: 'strong',
    });
  }
  for (const [relative, file] of sub.files) {
    if (/^tsconfig(\..+)?\.json$/.test(file.name) && !relative.includes('/')) {
      drafts.add('lang-typescript', 'TypeScript', 'language', {
        type: 'config-file',
        file: file.path,
        detail: 'TypeScript configuration',
        strength: 'strong',
      });
    }
  }
}

function languageId(language: string): string {
  return `lang-${language.toLowerCase().replace(/[^a-z0-9+#]+/g, '-')}`;
}

function recordDependency(
  draft: Draft,
  sub: Subproject,
  packageName: string,
  declaration: { type: DependencyType; range: string },
  manifestFile: string,
  evidenceType: EvidenceType,
  strength: EvidenceStrength,
  detail: string,
): void {
  draft.dependencies.push({
    packageName,
    dependencyType: declaration.type,
    range: declaration.range,
    manifest: manifestFile,
  });
  draft.evidence.push({ type: evidenceType, file: manifestFile, detail, strength });
  if (!draft.versionPackage) {
    draft.versionPackage = { name: packageName, range: declaration.range, owner: sub };
    draft.version = { ...emptyVersion(), declared: declaration.range, declaredIn: manifestFile };
  }
}

function detectDeclaredDependencies(
  sub: Subproject,
  manifest: PackageManifest,
  drafts: DraftSet,
  conflicts: TechnologyConflict[],
): void {
  const manifestFile = sub.manifestPath!;

  for (const rule of TECHNOLOGY_RULES) {
    for (const packageName of rule.packages ?? []) {
      const declaration = findDeclaration(manifest, packageName);
      if (declaration) {
        const draft = drafts.get(rule.id, rule.name, rule.category);
        recordDependency(
          draft,
          sub,
          packageName,
          declaration,
          manifestFile,
          DEPENDENCY_EVIDENCE[declaration.type],
          'strong',
          `${packageName}@${declaration.range} in ${declaration.type}`,
        );
      }
    }
  }

  // TypeScript compiler declared -> TypeScript language (also the version source).
  const typescript = findDeclaration(manifest, 'typescript');
  if (typescript) {
    recordDependency(
      drafts.get('lang-typescript', 'TypeScript', 'language'),
      sub,
      'typescript',
      typescript,
      manifestFile,
      DEPENDENCY_EVIDENCE[typescript.type],
      'strong',
      `typescript@${typescript.range} in ${typescript.type}`,
    );
  }

  // Database client packages imply (but do not prove) the database.
  for (const [packageName, database] of Object.entries(DATABASE_CLIENTS)) {
    const declaration = findDeclaration(manifest, packageName);
    if (declaration) {
      const draft = drafts.get(`db-${database.id}`, database.name, 'database');
      draft.dependencies.push({
        packageName,
        dependencyType: declaration.type,
        range: declaration.range,
        manifest: manifestFile,
      });
      draft.evidence.push({
        type: DEPENDENCY_EVIDENCE[declaration.type],
        file: manifestFile,
        detail: `client package ${packageName} declared in ${declaration.type}`,
        strength: 'moderate',
      });
    }
  }

  // The same package declared under several dependency types.
  const seen = new Map<string, Array<{ type: DependencyType; range: string }>>();
  for (const [type, deps] of Object.entries(manifest.dependencies) as Array<[DependencyType, Record<string, string>]>) {
    if (type === 'peerDependencies') {
      continue; // Peer + dev is the normal pattern for libraries.
    }
    for (const [name, range] of Object.entries(deps)) {
      seen.set(name, [...(seen.get(name) ?? []), { type, range }]);
    }
  }
  for (const [name, declarations] of seen) {
    if (declarations.length > 1) {
      const ranges = new Set(declarations.map((d) => d.range));
      conflicts.push({
        kind: 'duplicate-declaration',
        subproject: sub.path,
        technology: name,
        message:
          `${name} is declared in ${declarations.map((d) => `${d.type} (${d.range})`).join(' and ')} of ${manifestFile}` +
          (ranges.size > 1 ? ' with different ranges.' : '.'),
      });
    }
  }
}

function detectScripts(manifest: PackageManifest, manifestFile: string, drafts: DraftSet): void {
  const byBinary = new Map<string, TechnologyRule>();
  for (const rule of TECHNOLOGY_RULES) {
    for (const binary of rule.binaries ?? []) {
      byBinary.set(binary, rule);
    }
  }
  for (const [scriptName, command] of Object.entries(manifest.scripts)) {
    for (const token of scriptCommands(command)) {
      const rule = byBinary.get(token);
      // Only the script name and command name are recorded, never the script text.
      if (rule) {
        drafts.add(rule.id, rule.name, rule.category, {
          type: 'script',
          file: manifestFile,
          detail: `script "${scriptName}" runs ${token}`,
          strength: 'moderate',
        });
      } else if (token === 'tsc') {
        drafts.add('lang-typescript', 'TypeScript', 'language', {
          type: 'script',
          file: manifestFile,
          detail: `script "${scriptName}" runs tsc`,
          strength: 'moderate',
        });
      }
    }
  }
}

function detectRuntimeAndPlatform(sub: Subproject, manifest: PackageManifest, drafts: DraftSet): void {
  const manifestFile = sub.manifestPath!;
  const node = drafts.add('runtime-node', 'Node.js', 'runtime', {
    type: 'manifest-field',
    file: manifestFile,
    detail: 'package.json present (Node.js toolchain)',
    strength: 'moderate',
  });
  if (manifest.engines.node) {
    node.evidence.push({
      type: 'manifest-field',
      file: manifestFile,
      detail: `engines.node = ${manifest.engines.node}`,
      strength: 'strong',
    });
    node.version = { ...emptyVersion(), declared: manifest.engines.node, declaredIn: manifestFile };
  }
  const typesNode = findDeclaration(manifest, '@types/node');
  if (typesNode) {
    node.evidence.push({
      type: DEPENDENCY_EVIDENCE[typesNode.type],
      file: manifestFile,
      detail: `@types/node@${typesNode.range} in ${typesNode.type}`,
      strength: 'moderate',
    });
  }

  if (manifest.engines.vscode || manifest.hasVscodeContributes) {
    const vscode = drafts.add('vscode-extension', 'VS Code Extension', 'platform', {
      type: 'manifest-field',
      file: manifestFile,
      detail: manifest.engines.vscode ? `engines.vscode = ${manifest.engines.vscode}` : 'contributes field',
      strength: 'strong',
    });
    if (manifest.engines.vscode) {
      vscode.version = { ...emptyVersion(), declared: manifest.engines.vscode, declaredIn: manifestFile };
    }
  }
  const typesVscode = findDeclaration(manifest, '@types/vscode');
  if (typesVscode) {
    drafts.add('vscode-extension', 'VS Code Extension', 'platform', {
      type: DEPENDENCY_EVIDENCE[typesVscode.type],
      file: manifestFile,
      detail: `@types/vscode@${typesVscode.range} in ${typesVscode.type}`,
      strength: 'moderate',
    });
  }
}

async function detectNodeVersionFiles(
  sub: Subproject,
  drafts: DraftSet,
  readText: (relativePath: string) => Promise<string | null>,
): Promise<void> {
  for (const name of ['.nvmrc', '.node-version']) {
    const file = sub.files.get(name);
    if (!file) {
      continue;
    }
    const text = await readText(file.path);
    const version = text === null ? null : parseNodeVersionFile(text);
    const node = drafts.add('runtime-node', 'Node.js', 'runtime', {
      type: 'config-file',
      file: file.path,
      detail: version ? `${name} pins ${version}` : `${name} present`,
      strength: version ? 'strong' : 'moderate',
    });
    if (version && !node.version?.declared) {
      node.version = { ...emptyVersion(), declared: version, declaredIn: file.path };
    }
  }
}

function detectConfigFiles(sub: Subproject, drafts: DraftSet): void {
  for (const rule of TECHNOLOGY_RULES) {
    if (!rule.configNames && !rule.configPaths) {
      continue;
    }
    let matched = 0;
    for (const [relative, file] of sub.files) {
      if (matched >= MAX_CONFIG_EVIDENCE_PER_RULE) {
        break;
      }
      // Config names apply at the subproject's top level (and .github/.husky paths).
      const nameMatch = rule.configNames?.test(file.name) && !relative.includes('/');
      const pathMatch = rule.configPaths?.test(relative);
      if (nameMatch || pathMatch) {
        matched++;
        drafts.add(rule.id, rule.name, rule.category, {
          type: 'config-file',
          file: file.path,
          detail: `${rule.name} configuration`,
          // Tools without an npm package can only be evidenced by config.
          strength: rule.packages?.length ? 'moderate' : 'strong',
        });
      }
    }
  }
}

async function detectPrismaDatabases(
  sub: Subproject,
  drafts: DraftSet,
  readText: (relativePath: string) => Promise<string | null>,
): Promise<void> {
  const schemas = [...sub.files.values()].filter((file) => file.extension === '.prisma').slice(0, MAX_PRISMA_SCHEMAS);
  for (const schema of schemas) {
    const text = await readText(schema.path);
    if (text === null) {
      continue;
    }
    // Only the provider name is extracted; connection URLs are never stored.
    const block = /datasource\s+\w+\s*\{([\s\S]*?)\}/.exec(text);
    const provider = block ? /^\s*provider\s*=\s*"([\w-]+)"/m.exec(block[1])?.[1] : undefined;
    const database = provider ? PRISMA_PROVIDERS[provider.toLowerCase()] : undefined;
    if (database) {
      drafts.add(`db-${database.id}`, database.name, 'database', {
        type: 'schema',
        file: schema.path,
        detail: `Prisma datasource provider "${provider}"`,
        strength: 'strong',
      });
    }
  }
}

/**
 * In a workspace, tools are often declared only in the root package.json.
 * When a member shows config/script evidence for a tool declared by its
 * workspace root, link that declaration (and its version) to the member.
 */
function inheritWorkspaceRootDependencies(sub: Subproject, drafts: DraftSet): void {
  const root = sub.workspaceRoot;
  if (!root?.manifest || !root.manifestPath) {
    return;
  }
  for (const rule of TECHNOLOGY_RULES) {
    const draft = drafts.drafts.get(rule.id);
    if (!draft || draft.dependencies.length > 0) {
      continue;
    }
    for (const packageName of rule.packages ?? []) {
      const declaration = findDeclaration(root.manifest, packageName);
      if (declaration) {
        recordDependency(
          draft,
          root,
          packageName,
          declaration,
          root.manifestPath,
          'workspace-root-dependency',
          'strong',
          `${packageName}@${declaration.range} declared by workspace root`,
        );
        break;
      }
    }
  }
}

function detectWeakIndicators(sub: Subproject, drafts: DraftSet): void {
  if (drafts.has('react') || drafts.has('preact') || drafts.has('solid')) {
    return;
  }
  const jsx = [...sub.files.values()].filter((file) => file.extension === '.jsx' || file.extension === '.tsx');
  if (jsx.length > 0) {
    drafts.add('react', 'React', 'frontend-framework', {
      type: 'file-extension',
      file: jsx[0].path,
      detail: `${jsx.length} JSX/TSX file(s) but no React package declared`,
      strength: 'weak',
    });
  }
}

function detectPackageManagers(sub: Subproject, drafts: DraftSet, conflicts: TechnologyConflict[]): void {
  const manifest = sub.manifest;
  const field = manifest?.packageManager ? parsePackageManagerField(manifest.packageManager) : null;
  if (field) {
    const draft = drafts.add(`pm-${field.manager}`, PACKAGE_MANAGER_NAMES[field.manager], 'package-manager', {
      type: 'manifest-field',
      file: sub.manifestPath!,
      detail: `packageManager = ${field.manager}${field.version ? `@${field.version}` : ''}`,
      strength: 'strong',
    });
    if (field.version) {
      draft.version = { ...emptyVersion(), declared: field.version, declaredIn: sub.manifestPath };
    }
  }

  let lockfiles = sub.lockfiles;
  let inherited = false;
  if (lockfiles.length === 0 && sub.workspaceRoot) {
    lockfiles = sub.workspaceRoot.lockfiles;
    inherited = true;
  }
  const managers = new Set(lockfiles.map((l) => l.manager));
  const ambiguous = managers.size > 1 && !field;

  for (const lockfile of lockfiles) {
    const disagrees = field !== null && field.manager !== lockfile.manager;
    drafts.add(`pm-${lockfile.manager}`, PACKAGE_MANAGER_NAMES[lockfile.manager], 'package-manager', {
      type: 'lockfile',
      file: lockfile.file,
      detail:
        (inherited ? 'workspace lockfile' : 'lockfile present') +
        (disagrees ? ` (conflicts with packageManager field)` : ambiguous ? ' (other lockfiles also present)' : ''),
      strength: disagrees || ambiguous ? 'moderate' : 'strong',
    });
    if (disagrees && !inherited) {
      conflicts.push({
        kind: 'package-manager-mismatch',
        subproject: sub.path,
        technology: lockfile.manager,
        message: `${sub.manifestPath} declares packageManager "${field?.manager}" but ${lockfile.file} belongs to ${lockfile.manager}.`,
      });
    }
  }
  if (managers.size > 1 && !inherited) {
    conflicts.push({
      kind: 'multiple-lockfiles',
      subproject: sub.path,
      technology: null,
      message: `Lockfiles for several package managers found: ${sub.lockfiles.map((l) => l.file).join(', ')}.`,
    });
  }
}

/** Lockfile that governs `owner` (its own, or its workspace root's if it covers it). */
function lockfileFor(owner: Subproject): { index: LockfileIndex; subPath: string } | null {
  const preferred = owner.manifest?.packageManager ? parsePackageManagerField(owner.manifest.packageManager)?.manager : null;
  const pick = (candidates: Subproject['lockfiles']) =>
    (candidates.find((l) => l.index && l.manager === preferred) ?? candidates.find((l) => l.index))?.index ?? null;

  const own = pick(owner.lockfiles);
  if (own) {
    return { index: own, subPath: '' };
  }
  const root = owner.workspaceRoot;
  if (root) {
    const index = pick(root.lockfiles);
    const subPath = relativeTo(root.path, owner.path);
    if (index && subPath !== null && index.covers(subPath)) {
      return { index, subPath };
    }
  }
  return null;
}

function resolveVersions(sub: Subproject, drafts: DraftSet, conflicts: TechnologyConflict[]): void {
  for (const draft of drafts.drafts.values()) {
    const pkg = draft.versionPackage;
    if (!pkg || !draft.version) {
      continue;
    }
    const lock = lockfileFor(pkg.owner);
    if (!lock) {
      continue;
    }
    const resolved = lock.index.resolve(lock.subPath, pkg.name, pkg.range);
    if (!resolved) {
      continue;
    }
    draft.version = { ...draft.version, resolved, resolvedFrom: lock.index.file };
    draft.evidence.push({
      type: 'lockfile',
      file: lock.index.file,
      detail: `${pkg.name} locked at ${resolved}`,
      strength: 'strong',
    });
    if (rangeAgrees(pkg.range, resolved) === false) {
      conflicts.push({
        kind: 'version-mismatch',
        subproject: sub.path,
        technology: draft.id,
        message: `${pkg.name} is declared as "${pkg.range}" but ${lock.index.file} locks ${resolved}; the lockfile may be out of date.`,
      });
    }
  }
}

function classifyRole(
  sub: Subproject,
  technologies: readonly TechnologyDetection[],
  all: readonly Subproject[],
): { role: SubprojectRole; roleEvidence: string[] } {
  const firm = technologies.filter((t) => t.confidence !== 'possible');
  const names = (category: TechnologyCategory) => firm.filter((t) => t.category === category).map((t) => t.name);

  if (firm.some((t) => t.id === 'vscode-extension')) {
    return { role: 'vscode-extension', roleEvidence: ['VS Code extension manifest (engines.vscode / contributes)'] };
  }
  const members = all.filter((other) => other.workspaceRoot === sub);
  if (sub.workspacePatterns.length > 0 && members.length > 0) {
    return {
      role: 'workspace-root',
      roleEvidence: [`declares workspaces containing ${members.length} package(s)`],
    };
  }
  const fullstack = names('fullstack-framework');
  if (fullstack.length > 0) {
    return { role: 'fullstack', roleEvidence: [`full-stack framework: ${fullstack.join(', ')}`] };
  }
  const frontend = names('frontend-framework');
  const backend = names('backend-framework');
  if (frontend.length > 0 && backend.length > 0) {
    return {
      role: 'fullstack',
      roleEvidence: [`frontend framework: ${frontend.join(', ')}`, `backend framework: ${backend.join(', ')}`],
    };
  }
  if (frontend.length > 0) {
    return { role: 'frontend', roleEvidence: [`frontend framework: ${frontend.join(', ')}`] };
  }
  if (backend.length > 0) {
    return { role: 'backend', roleEvidence: [`backend framework: ${backend.join(', ')}`] };
  }
  const data = [...names('orm'), ...names('database')];
  if (data.length > 0) {
    return { role: 'backend', roleEvidence: [`data access without a frontend: ${data.join(', ')}`] };
  }
  if (sub.manifest?.hasBin) {
    return { role: 'cli', roleEvidence: ['package.json declares "bin"'] };
  }
  if (sub.manifest?.hasLibraryEntry) {
    return { role: 'library', roleEvidence: ['package.json declares main/module/exports'] };
  }
  return { role: 'unknown', roleEvidence: [] };
}
