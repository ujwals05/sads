import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import {
  DEFAULT_SCAN_LIMITS,
  normalizeLimits,
  ProjectScanError,
  ScanCancelledError,
  scanProject,
  type DirectoryNode,
  type ProjectScanResult,
  type ScanOptions,
} from '../context/scanner';
import { makeTempProject, removeTemp } from './helpers';

const canTestPermissions = process.platform !== 'win32' && process.getuid?.() !== 0;

function findDir(root: DirectoryNode, relativePath: string): DirectoryNode | undefined {
  if (root.path === relativePath) {
    return root;
  }
  for (const child of root.directories) {
    const found = findDir(child, relativePath);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function filePaths(result: ProjectScanResult): string[] {
  return result.files.map((file) => file.path).sort();
}

/** Snapshot of names, sizes and mtimes, to prove the scan changed nothing. */
async function snapshot(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const stat = await fs.lstat(full);
    out.push(`${prefix}${entry.name}:${stat.size}:${stat.mtimeMs}`);
    if (entry.isDirectory()) {
      out.push(...(await snapshot(full, `${prefix}${entry.name}/`)));
    }
  }
  return out.sort();
}

suite('Project scanner', () => {
  const temps: string[] = [];
  const restorePermissions: string[] = [];

  async function project(files: Record<string, string>): Promise<string> {
    const root = await makeTempProject(files);
    temps.push(root);
    return root;
  }

  async function scan(files: Record<string, string>, options?: ScanOptions) {
    return scanProject(await project(files), options);
  }

  teardown(async () => {
    await Promise.all(restorePermissions.splice(0).map((p) => fs.chmod(p, 0o755).catch(() => undefined)));
    await Promise.all(temps.splice(0).map(removeTemp));
  });

  suite('normal project scanning', () => {
    test('collects structure, important files and entry points of a TypeScript project', async () => {
      const result = await scan({
        'package.json': JSON.stringify({
          name: '@acme/api',
          main: 'dist/index.js',
          types: 'dist/index.d.ts',
          bin: { acme: './dist/cli.js' },
          exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' }, './package.json': './package.json' },
          scripts: { start: 'node dist/server.js --port=3000', test: 'mocha' },
        }),
        'tsconfig.json': '{\n  // comment\n  "compilerOptions": { "outDir": "./dist", "rootDir": "./src", },\n}',
        'pnpm-lock.yaml': 'lockfileVersion: 9',
        'README.md': '# API',
        LICENSE: 'MIT',
        '.eslintrc.json': '{}',
        '.github/workflows/ci.yml': 'on: push',
        'Dockerfile': 'FROM node',
        'src/index.ts': 'export {}',
        'src/cli.ts': 'export {}',
        'src/server.ts': 'export {}',
      });

      assert.strictEqual(result.summary.ecosystem, 'node');
      assert.strictEqual(result.summary.language, 'TypeScript');
      assert.strictEqual(result.summary.extensions['.ts'], 3);
      assert.deepStrictEqual(filePaths(result), [
        '.eslintrc.json',
        '.github/workflows/ci.yml',
        'Dockerfile',
        'LICENSE',
        'README.md',
        'package.json',
        'pnpm-lock.yaml',
        'src/cli.ts',
        'src/index.ts',
        'src/server.ts',
        'tsconfig.json',
      ]);

      const kinds = Object.fromEntries(result.importantFiles.map((f) => [f.path, f.kind]));
      assert.deepStrictEqual(kinds, {
        '.eslintrc.json': 'lint-format-config',
        '.github/workflows/ci.yml': 'ci',
        Dockerfile: 'container',
        LICENSE: 'license',
        'README.md': 'readme',
        'package.json': 'package-manifest',
        'pnpm-lock.yaml': 'lockfile',
        'tsconfig.json': 'typescript-config',
      });

      const main = result.entryPoints.find((e) => e.source === 'package.json#main');
      assert.deepStrictEqual(main, {
        path: 'dist/index.js',
        source: 'package.json#main',
        declaredIn: 'package.json',
        exists: false,
        sourcePath: 'src/index.ts',
        confidence: 'declared',
      });
      const bin = result.entryPoints.find((e) => e.source === 'package.json#bin');
      assert.strictEqual(bin?.sourcePath, 'src/cli.ts');
      const script = result.entryPoints.find((e) => e.source === 'package.json#scripts');
      assert.strictEqual(script?.path, 'dist/server.js');
      assert.strictEqual(script?.sourcePath, 'src/server.ts');
      assert.ok(result.entryPoints.some((e) => e.source === 'package.json#exports' && e.path === 'dist/index.js'));
      // Conventions are only used when nothing is declared.
      assert.ok(!result.entryPoints.some((e) => e.source === 'convention'));

      assert.deepStrictEqual(result.truncated, {
        depthLimitReached: false,
        fileLimitReached: false,
        directoryLimitReached: false,
      });
      assert.deepStrictEqual(result.warnings, []);
      assert.deepStrictEqual(result.limits, DEFAULT_SCAN_LIMITS);
    });

    test('infers conventional entry points for a JavaScript project without declarations', async () => {
      const result = await scan({ 'package.json': '{"name":"web"}', 'index.js': '', 'lib/util.js': '' });
      assert.strictEqual(result.summary.language, 'JavaScript');
      assert.deepStrictEqual(
        result.entryPoints.map((e) => [e.path, e.source, e.confidence, e.exists]),
        [['index.js', 'convention', 'inferred', true]],
      );
    });

    test('handles a folder that is not a Node.js project', async () => {
      const result = await scan({ 'notes.txt': 'hi' });
      assert.strictEqual(result.summary.ecosystem, 'unknown');
      assert.strictEqual(result.summary.language, null);
      assert.deepStrictEqual(result.entryPoints, []);
    });

    test('does not modify, create or delete anything in the project', async () => {
      const root = await project({
        'package.json': '{"name":"x","main":"src/index.js"}',
        'src/index.js': '',
        '.gitignore': 'tmp/',
        'node_modules/a/index.js': '',
      });
      const before = await snapshot(root);
      await scanProject(root);
      assert.deepStrictEqual(await snapshot(root), before);
    });

    test('warns about an invalid package.json and keeps scanning', async () => {
      const result = await scan({ 'package.json': '{ nope', 'src/index.ts': '' });
      assert.ok(result.warnings.some((w) => /package\.json" is not valid JSON/.test(w)));
      assert.ok(result.entryPoints.some((e) => e.path === 'src/index.ts'));
    });
  });

  suite('nested directories', () => {
    test('builds a nested tree with POSIX relative paths', async () => {
      const result = await scan({
        'src/a/b/c/deep.ts': '',
        'src/a/sibling.ts': '',
        'src/top.ts': '',
        'docs/guide.md': '',
      });
      assert.deepStrictEqual(filePaths(result), [
        'docs/guide.md',
        'src/a/b/c/deep.ts',
        'src/a/sibling.ts',
        'src/top.ts',
      ]);
      assert.deepStrictEqual(result.tree.directories.map((d) => d.name), ['docs', 'src']);
      const c = findDir(result.tree, 'src/a/b/c');
      assert.ok(c);
      assert.strictEqual(c.depth, 4);
      assert.deepStrictEqual(c.files, ['deep.ts']);
      assert.deepStrictEqual(findDir(result.tree, 'src/a')?.files, ['sibling.ts']);
      assert.strictEqual(result.stats.directoriesVisited, 6);
    });

    test('detects entry points of nested workspace packages', async () => {
      const result = await scan({
        'package.json': '{"private":true,"workspaces":["packages/*"]}',
        'packages/core/package.json': '{"main":"lib/index.js"}',
        'packages/core/src/index.ts': '',
      });
      const core = result.entryPoints.find((e) => e.declaredIn === 'packages/core/package.json');
      assert.strictEqual(core?.path, 'packages/core/lib/index.js');
      assert.strictEqual(core?.sourcePath, 'packages/core/src/index.ts');
    });
  });

  suite('ignored directories', () => {
    test('excludes node_modules, .git and generated build output', async () => {
      const result = await scan({
        'src/index.ts': '',
        'node_modules/lib/index.js': '',
        'packages/x/node_modules/y/index.js': '',
        '.git/config': '',
        'dist/index.js': '',
        'build/out.js': '',
        'coverage/lcov.info': '',
        '.next/cache.json': '',
        '.turbo/log': '',
        '.DS_Store': '',
        'tsconfig.tsbuildinfo': '',
        'npm-debug.log': '',
      });
      assert.deepStrictEqual(filePaths(result), ['src/index.ts']);
      assert.deepStrictEqual(result.tree.directories.map((d) => d.name).sort(), ['packages', 'src']);
      assert.strictEqual(result.stats.skipped['excluded-directory'], 8);
      assert.strictEqual(result.stats.skipped['generated-file'], 3);
    });

    test('supports extra excluded directories', async () => {
      const result = await scan({ 'src/a.ts': '', 'fixtures/big.json': '' }, { extraExcludedDirectories: ['fixtures'] });
      assert.deepStrictEqual(filePaths(result), ['src/a.ts']);
    });

    test('respects root and nested .gitignore files, including negation', async () => {
      const files = {
        '.gitignore': '# comment\n*.local.ts\n!keep.local.ts\n/generated/\nlogs\n',
        'src/a.ts': '',
        'src/b.local.ts': '',
        'src/keep.local.ts': '',
        'generated/types.ts': '',
        'src/generated/kept.ts': '',
        'logs/x.txt': '',
        'packages/p/.gitignore': 'tmp-*\n',
        'packages/p/tmp-cache.json': '',
        'packages/p/index.ts': '',
        'tmp-root.json': '',
      };
      const result = await scan(files);
      assert.deepStrictEqual(filePaths(result), [
        '.gitignore',
        'packages/p/.gitignore',
        'packages/p/index.ts',
        'src/a.ts',
        'src/generated/kept.ts',
        'src/keep.local.ts',
        'tmp-root.json',
      ]);
      assert.strictEqual(result.stats.skipped.gitignored, 4);

      const unfiltered = await scan(files, { respectGitignore: false });
      assert.strictEqual(unfiltered.files.length, Object.keys(files).length);
    });
  });

  suite('secret-file exclusion', () => {
    test('never lists or reads .env files, keys or credentials', async () => {
      const SECRET = 'SUPER_SECRET_VALUE_123';
      const result = await scan({
        'package.json': JSON.stringify({ name: 'x', main: '.env', bin: { a: 'secrets/run.js' } }),
        '.env': `TOKEN=${SECRET}`,
        '.env.local': SECRET,
        '.env.production': SECRET,
        'config/prod.env': SECRET,
        'config/.env.development': SECRET,
        '.env.example': 'TOKEN=',
        '.envrc': SECRET,
        '.npmrc': `//registry.npmjs.org/:_authToken=${SECRET}`,
        'id_rsa': SECRET,
        'id_ed25519.pub': SECRET,
        'certs/server.key': SECRET,
        'certs/server.pem': SECRET,
        'certs/store.p12': SECRET,
        'credentials.json': SECRET,
        'service-account-prod.json': SECRET,
        'secrets.yaml': SECRET,
        'secrets/run.js': SECRET,
        '.aws/credentials': SECRET,
        '.ssh/config': SECRET,
        'terraform.tfstate': SECRET,
        'src/secretsManager.ts': 'export {}',
      });

      assert.deepStrictEqual(filePaths(result), ['.env.example', 'package.json', 'src/secretsManager.ts']);
      assert.ok(result.importantFiles.some((f) => f.path === '.env.example' && f.kind === 'env-example'));
      assert.deepStrictEqual(result.entryPoints, []);
      assert.strictEqual(result.stats.skipped.sensitive, 19);

      const serialized = JSON.stringify(result);
      assert.ok(!serialized.includes(SECRET));
      for (const name of ['".env"', 'id_rsa', 'server.key', 'credentials.json', '.npmrc', '.aws', '.ssh', 'secrets/']) {
        assert.ok(!serialized.includes(name), `output must not mention ${name}`);
      }
    });

    test('does not report symlinks that look like secrets', async () => {
      const root = await project({ 'src/a.ts': '' });
      const outside = await project({ '.env': 'X=1' });
      await fs.symlink(path.join(outside, '.env'), path.join(root, '.env'));
      const result = await scanProject(root);
      assert.deepStrictEqual(result.symlinks, []);
      assert.strictEqual(result.stats.skipped.sensitive, 1);
    });
  });

  suite('missing folders and filesystem errors', () => {
    test('rejects a root that no longer exists', async () => {
      const root = await project({});
      await removeTemp(root);
      await assert.rejects(
        scanProject(root),
        (error: unknown) => error instanceof ProjectScanError && error.code === 'ROOT_NOT_FOUND',
      );
    });

    test('rejects a root that is a file', async () => {
      const root = await project({ 'file.txt': '' });
      await assert.rejects(
        scanProject(path.join(root, 'file.txt')),
        (error: unknown) => error instanceof ProjectScanError && error.code === 'ROOT_NOT_DIRECTORY',
      );
    });

    test('records but never follows symbolic links (including loops)', async function () {
      const root = await project({ 'src/a.ts': '' });
      const outside = await project({ 'outside-secret.ts': '' });
      try {
        await fs.symlink(outside, path.join(root, 'linked-dir'), 'dir');
        await fs.symlink(root, path.join(root, 'src', 'loop'), 'dir');
        await fs.symlink(path.join(root, 'src', 'a.ts'), path.join(root, 'alias.ts'));
      } catch {
        this.skip();
      }
      const result = await scanProject(root);
      assert.deepStrictEqual(filePaths(result), ['src/a.ts']);
      assert.deepStrictEqual(result.symlinks.map((s) => s.path).sort(), ['alias.ts', 'linked-dir', 'src/loop']);
      assert.ok(result.symlinks.every((s) => s.followed === false));
      assert.strictEqual(result.stats.symlinksSkipped, 3);
    });

    test('continues past unreadable directories and files', async function () {
      if (!canTestPermissions) {
        this.skip();
      }
      const root = await project({
        'package.json': '{"main":"src/index.js"}',
        'src/index.js': '',
        'private/hidden.ts': '',
        'packages/p/package.json': '{"main":"x.js"}',
      });
      const lockedDir = path.join(root, 'private');
      const lockedFile = path.join(root, 'packages', 'p', 'package.json');
      await fs.chmod(lockedDir, 0o000);
      await fs.chmod(lockedFile, 0o000);
      restorePermissions.push(lockedDir, lockedFile);

      const result = await scanProject(root);
      assert.deepStrictEqual(filePaths(result), ['package.json', 'packages/p/package.json', 'src/index.js']);
      assert.strictEqual(findDir(result.tree, 'private')?.unreadable, true);
      assert.strictEqual(result.stats.skipped.unreadable, 1);
      assert.ok(result.warnings.some((w) => /Could not read directory "private"/.test(w)));
      assert.ok(result.warnings.some((w) => /Could not read "packages\/p\/package\.json"/.test(w)));
      assert.ok(result.entryPoints.some((e) => e.path === 'src/index.js'));
    });

    test('fails clearly when the root itself is unreadable', async function () {
      if (!canTestPermissions) {
        this.skip();
      }
      const root = await project({ 'a.ts': '' });
      await fs.chmod(root, 0o000);
      restorePermissions.push(root);
      await assert.rejects(
        scanProject(root),
        (error: unknown) => error instanceof ProjectScanError && error.code === 'ROOT_UNREADABLE',
      );
    });
  });

  suite('scan limits', () => {
    test('stops descending at maxDepth', async () => {
      const result = await scan({ 'a.ts': '', 'l1/b.ts': '', 'l1/l2/c.ts': '', 'l1/l2/l3/d.ts': '' }, { limits: { maxDepth: 1 } });
      assert.deepStrictEqual(filePaths(result), ['a.ts', 'l1/b.ts']);
      assert.strictEqual(findDir(result.tree, 'l1/l2')?.truncatedBy, 'depth');
      assert.strictEqual(result.truncated.depthLimitReached, true);
    });

    test('stops at maxFiles and reports truncation', async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 10; i++) {
        files[`src/f${i}.ts`] = '';
      }
      const result = await scan(files, { limits: { maxFiles: 3 } });
      assert.strictEqual(result.files.length, 3);
      assert.strictEqual(result.stats.filesListed, 3);
      assert.strictEqual(result.truncated.fileLimitReached, true);
      assert.strictEqual(findDir(result.tree, 'src')?.truncatedBy, 'file-limit');
    });

    test('stops at maxDirectories', async () => {
      const result = await scan({ 'a/1.ts': '', 'b/2.ts': '', 'c/3.ts': '' }, { limits: { maxDirectories: 2 } });
      assert.strictEqual(result.stats.directoriesVisited, 2);
      assert.strictEqual(result.truncated.directoryLimitReached, true);
      assert.deepStrictEqual(filePaths(result), ['a/1.ts']);
      assert.strictEqual(findDir(result.tree, 'b')?.truncatedBy, 'directory-limit');
    });

    test('lists but never reads files over maxFileSizeBytes', async () => {
      const big = 'x'.repeat(4096);
      const result = await scan(
        { 'package.json': JSON.stringify({ main: 'index.js', padding: big }), 'index.js': '', 'data.bin': big },
        { limits: { maxFileSizeBytes: 2048 } },
      );
      assert.strictEqual(result.files.find((f) => f.path === 'data.bin')?.oversized, true);
      assert.strictEqual(result.files.find((f) => f.path === 'index.js')?.oversized, false);
      // package.json was too large to parse, so "main" is unknown; conventions apply.
      assert.ok(result.warnings.some((w) => /Could not read "package\.json"/.test(w)));
      assert.deepStrictEqual(result.entryPoints.map((e) => e.source), ['convention']);
    });

    test('normalizes and clamps configured limits', () => {
      assert.deepStrictEqual(normalizeLimits(undefined), DEFAULT_SCAN_LIMITS);
      assert.deepStrictEqual(
        normalizeLimits({ maxDepth: -5, maxFiles: 1e9, maxDirectories: Number.NaN, maxFileSizeBytes: 2048.7 }),
        { maxDepth: 0, maxFiles: 100_000, maxDirectories: DEFAULT_SCAN_LIMITS.maxDirectories, maxFileSizeBytes: 2048 },
      );
    });
  });

  suite('cancellation', () => {
    test('rejects immediately when already cancelled', async () => {
      const root = await project({ 'a.ts': '' });
      await assert.rejects(scanProject(root, { cancellation: { isCancellationRequested: true } }), ScanCancelledError);
    });

    test('stops a running scan when cancellation is requested', async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 30; i++) {
        files[`d${i}/f.ts`] = '';
      }
      const root = await project(files);
      let checks = 0;
      const token = {
        get isCancellationRequested() {
          checks++;
          return checks > 5;
        },
      };
      await assert.rejects(scanProject(root, { cancellation: token }), ScanCancelledError);
      assert.ok(checks < 30, 'scan should stop soon after cancellation');
    });

    test('completes when a token is supplied but never cancelled', async () => {
      const root = await project({ 'a.ts': '' });
      const result = await scanProject(root, { cancellation: { isCancellationRequested: false } });
      assert.deepStrictEqual(filePaths(result), ['a.ts']);
    });
  });
});
