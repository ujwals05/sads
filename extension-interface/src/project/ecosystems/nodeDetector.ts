import type { EcosystemDetection, EcosystemDetector, ProjectFiles } from './types';

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

/** Lockfile -> package manager, in precedence order. */
export const LOCKFILES: ReadonlyArray<[file: string, manager: string]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
];

const KNOWN_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

interface PackageJson {
  name?: unknown;
  packageManager?: unknown;
  dependencies?: unknown;
  devDependencies?: unknown;
}

function hasDependency(pkg: PackageJson, name: string): boolean {
  for (const deps of [pkg.dependencies, pkg.devDependencies]) {
    if (deps && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, name)) {
      return true;
    }
  }
  return false;
}

/** Detects Node.js projects (JavaScript and TypeScript) from package.json and lockfiles. */
export const nodeDetector: EcosystemDetector = {
  id: 'node',

  async detect(files: ProjectFiles): Promise<EcosystemDetection | null> {
    if (!(await files.exists('package.json'))) {
      return null;
    }

    const warnings: string[] = [];
    let pkg: PackageJson = {};
    const raw = await files.readText('package.json', MAX_PACKAGE_JSON_BYTES);

    if (raw === null) {
      warnings.push('package.json could not be read.');
    } else {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          pkg = parsed as PackageJson;
        } else {
          warnings.push('package.json does not contain a JSON object.');
        }
      } catch {
        warnings.push('package.json is not valid JSON.');
      }
    }

    const lockfiles: string[] = [];
    for (const [file] of LOCKFILES) {
      if (await files.exists(file)) {
        lockfiles.push(file);
      }
    }

    // The "packageManager" field (Corepack) is the most explicit signal.
    let packageManager: string | null = null;
    if (typeof pkg.packageManager === 'string') {
      const declared = pkg.packageManager.split('@')[0].trim().toLowerCase();
      if (KNOWN_MANAGERS.has(declared)) {
        packageManager = declared;
      }
    }
    if (!packageManager) {
      packageManager = LOCKFILES.find(([file]) => lockfiles.includes(file))?.[1] ?? null;
    }
    if (lockfiles.length > 1) {
      warnings.push(`Multiple lockfiles found (${lockfiles.join(', ')}).`);
    }

    const manifestFiles = ['package.json'];
    const isTypeScript = await files.exists('tsconfig.json');
    if (isTypeScript) {
      manifestFiles.push('tsconfig.json');
    }

    const language =
      isTypeScript || hasDependency(pkg, 'typescript') ? 'TypeScript' : 'JavaScript';

    const declaredName =
      typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : null;

    return {
      ecosystem: 'node',
      projectType: 'Node.js',
      declaredName,
      language,
      packageManager,
      manifestFiles,
      lockfiles,
      warnings,
    };
  },
};
