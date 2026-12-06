import * as assert from 'assert';

import { stripJsonComments } from '../context/scanner/entryPoints';
import { isGitignored, parseGitignore } from '../context/scanner/ignoreRules';
import { classifyImportantFile } from '../context/scanner/importantFiles';
import { ProjectScanError, resolveRegisteredProjectRoot } from '../context/scanner';
import { isSensitiveDirectoryName, isSensitiveFileName } from '../context/scanner/sensitiveFiles';
import type { ProjectContext } from '../project/projectTypes';

suite('Project scanner rules', () => {
  suite('.gitignore matcher', () => {
    const ignored = (rules: string, relativePath: string, isDirectory = false, baseDir = '') =>
      isGitignored([parseGitignore(rules, baseDir)], relativePath, isDirectory);

    test('matches unanchored names at any depth', () => {
      assert.ok(ignored('*.log', 'a/b/c.log'));
      assert.ok(ignored('temp', 'a/temp', true));
      assert.ok(!ignored('*.log', 'a/b/c.txt'));
    });

    test('anchors patterns with a leading or middle slash', () => {
      assert.ok(ignored('/out', 'out', true));
      assert.ok(!ignored('/out', 'src/out', true));
      assert.ok(ignored('docs/*.md', 'docs/a.md'));
      assert.ok(!ignored('docs/*.md', 'x/docs/a.md'));
    });

    test('supports **, ?, character classes, dir-only and negation', () => {
      assert.ok(ignored('**/fixtures', 'a/b/fixtures', true));
      assert.ok(ignored('a/**/z.ts', 'a/z.ts'));
      assert.ok(ignored('a/**/z.ts', 'a/b/c/z.ts'));
      assert.ok(ignored('logs/**', 'logs/x/y.txt'));
      assert.ok(ignored('file?.ts', 'file1.ts'));
      assert.ok(ignored('file[0-9].ts', 'file7.ts'));
      assert.ok(!ignored('file[!0-9].ts', 'file7.ts'));
      assert.ok(ignored('cache/', 'cache', true));
      assert.ok(!ignored('cache/', 'cache', false));
      assert.ok(!ignored('*.ts\n!keep.ts', 'keep.ts'));
      assert.ok(ignored('\\#hash', '#hash'));
      assert.ok(!ignored('# comment\n\n', 'comment'));
    });

    test('scopes nested .gitignore rules to their directory', () => {
      assert.ok(ignored('*.tmp', 'pkg/a.tmp', false, 'pkg'));
      assert.ok(!ignored('*.tmp', 'other/a.tmp', false, 'pkg'));
    });
  });

  suite('sensitive files', () => {
    test('flags env files, keys and credentials but not templates or source', () => {
      for (const name of ['.env', '.env.local', 'prod.env', 'id_rsa', 'key.pem', 'a.p12', '.npmrc', 'credentials.json', 'secrets.yml', 'terraform.tfstate.backup', 'vars.tfvars']) {
        assert.ok(isSensitiveFileName(name), name);
      }
      for (const name of ['.env.example', 'env.ts', 'secretsManager.ts', 'keys.ts', 'credentials.ts', 'README.md']) {
        assert.ok(!isSensitiveFileName(name), name);
      }
      assert.ok(isSensitiveDirectoryName('.ssh'));
      assert.ok(isSensitiveDirectoryName('.aws'));
      assert.ok(!isSensitiveDirectoryName('src'));
    });
  });

  suite('important files', () => {
    test('classifies common Node.js/TypeScript project files', () => {
      const cases: Array<[string, string | null]> = [
        ['README.md', 'readme'],
        ['package.json', 'package-manifest'],
        ['yarn.lock', 'lockfile'],
        ['tsconfig.build.json', 'typescript-config'],
        ['vite.config.ts', 'build-config'],
        ['next.config.mjs', 'framework-config'],
        ['eslint.config.mjs', 'lint-format-config'],
        ['vitest.config.ts', 'test-config'],
        ['.nvmrc', 'runtime-version'],
        ['docker-compose.yml', 'container'],
        ['.gitignore', 'vcs-config'],
        ['index.ts', null],
        ['vue.js', null],
      ];
      for (const [name, kind] of cases) {
        assert.strictEqual(classifyImportantFile(name, name), kind, name);
      }
      assert.strictEqual(classifyImportantFile('.vscode/launch.json', 'launch.json'), 'editor-config');
    });
  });

  test('stripJsonComments keeps strings intact', () => {
    const parsed = JSON.parse(stripJsonComments('{ /* a */ "url": "http://x//y", // b\n "list": [1, 2,], }'));
    assert.deepStrictEqual(parsed, { url: 'http://x//y', list: [1, 2] });
  });

  suite('registered project root', () => {
    const folder = { uri: 'file:///work/api', name: 'api', fsPath: '/work/api' };
    const base: ProjectContext = {
      workspaceId: 'ws-1',
      folders: [folder],
      unsupportedFolders: [],
      selectedFolder: folder,
      needsFolderChoice: false,
      detected: null,
      status: 'registered',
      project: {
        id: 'p-1',
        workspaceId: 'ws-1',
        name: 'API',
        identityKey: 'git:github.com/acme/api',
        identitySource: 'GIT_REMOTE',
        repositoryUrl: null,
        ecosystem: 'node',
        language: 'TypeScript',
        packageManager: 'npm',
        manifestFiles: ['package.json'],
        lockfiles: [],
        createdById: 'u-1',
        createdAt: '',
        updatedAt: '',
      },
      connection: 'identity',
      staleLinkRemoved: false,
    };

    const rejectsWith = (context: ProjectContext, code: string) =>
      assert.throws(
        () => resolveRegisteredProjectRoot(context),
        (error: unknown) => error instanceof ProjectScanError && error.code === code,
      );

    test('returns the connected folder of a registered project', () => {
      assert.deepStrictEqual(resolveRegisteredProjectRoot(base), {
        rootPath: '/work/api',
        folderName: 'api',
        folderUri: 'file:///work/api',
        projectId: 'p-1',
        projectName: 'API',
        workspaceId: 'ws-1',
      });
    });

    test('refuses unregistered, unselected or ambiguous folders', () => {
      rejectsWith({ ...base, status: 'unregistered', project: null }, 'NOT_REGISTERED');
      rejectsWith({ ...base, selectedFolder: null, status: null, project: null }, 'NO_FOLDER');
      rejectsWith({ ...base, selectedFolder: null, needsFolderChoice: true }, 'FOLDER_CHOICE_REQUIRED');
    });
  });
});
