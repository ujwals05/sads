import * as assert from 'assert';

import { ScanCancelledError, scanProject, type ScanOptions } from '../context/scanner';
import {
  detectTechnologies,
  formatTechnologyReport,
  type SubprojectTechnologies,
  type TechnologyReport,
} from '../context/technology';
import { makeTempProject, removeTemp } from './helpers';

function sub(report: TechnologyReport, path: string): SubprojectTechnologies {
  const found = report.subprojects.find((s) => s.path === path);
  assert.ok(found, `subproject "${path}" missing; have ${report.subprojects.map((s) => s.path).join(', ')}`);
  return found;
}

function tech(report: TechnologyReport, path: string, id: string) {
  return sub(report, path).technologies.find((t) => t.id === id);
}

function npmLock(packages: Record<string, unknown>): string {
  return JSON.stringify({ name: 'x', lockfileVersion: 3, requires: true, packages });
}

suite('Technology detection', () => {
  const temps: string[] = [];

  async function detect(files: Record<string, string>, scanOptions?: ScanOptions) {
    const root = await makeTempProject(files);
    temps.push(root);
    const scan = await scanProject(root, scanOptions);
    return detectTechnologies(scan, { now: () => 0 });
  }

  teardown(async () => {
    await Promise.all(temps.splice(0).map(removeTemp));
  });

  suite('single projects', () => {
    test('detects a React + Vite + TypeScript frontend with npm lockfile versions', async () => {
      const report = await detect({
        'package.json': JSON.stringify({
          name: 'web',
          scripts: { dev: 'vite', build: 'tsc -b && vite build', test: 'vitest run' },
          dependencies: { react: '^18.2.0', 'react-dom': '^18.2.0' },
          devDependencies: { vite: '^5.0.0', vitest: '^1.0.0', typescript: '~5.4.0', '@vitejs/plugin-react': '^4.0.0' },
        }),
        'package-lock.json': npmLock({
          '': { name: 'web' },
          'node_modules/react': { version: '18.2.0' },
          'node_modules/react-dom': { version: '18.2.0' },
          'node_modules/vite': { version: '5.2.8' },
          'node_modules/typescript': { version: '5.4.5' },
        }),
        'tsconfig.json': '{}',
        'vite.config.ts': 'export default {}',
        'index.html': '<div id="root"></div>',
        'src/main.tsx': '',
        'src/App.tsx': '',
      });

      const root = sub(report, '');
      assert.strictEqual(root.role, 'frontend');
      assert.strictEqual(root.name, 'web');

      const react = tech(report, '', 'react');
      assert.strictEqual(react?.confidence, 'confirmed');
      assert.strictEqual(react?.category, 'frontend-framework');
      assert.deepStrictEqual(react?.version, {
        declared: '^18.2.0',
        declaredIn: 'package.json',
        resolved: '18.2.0',
        resolvedFrom: 'package-lock.json',
      });
      assert.deepStrictEqual(
        react?.dependencies.map((d) => [d.packageName, d.dependencyType]),
        [['react', 'dependencies'], ['react-dom', 'dependencies']],
      );

      const vite = tech(report, '', 'vite');
      assert.strictEqual(vite?.confidence, 'confirmed');
      assert.deepStrictEqual(
        [...new Set(vite?.evidence.map((e) => e.type))].sort(),
        ['config-file', 'dev-dependency', 'lockfile', 'script'],
      );
      assert.strictEqual(vite?.version?.resolved, '5.2.8');

      const typescript = tech(report, '', 'lang-typescript');
      assert.strictEqual(typescript?.version?.declared, '~5.4.0');
      assert.strictEqual(typescript?.version?.resolved, '5.4.5');
      assert.ok(typescript?.evidence.some((e) => e.type === 'file-extension' && e.detail === '3 .ts/.tsx files'));

      assert.strictEqual(tech(report, '', 'vitest')?.confidence, 'confirmed');
      assert.strictEqual(tech(report, '', 'vitest')?.version?.resolved, null, 'not in lockfile -> no resolved version');
      assert.strictEqual(tech(report, '', 'pm-npm')?.confidence, 'confirmed');
      assert.strictEqual(tech(report, '', 'runtime-node')?.confidence, 'likely');
      assert.strictEqual(report.summary.primaryLanguage, 'TypeScript');
      assert.deepStrictEqual(report.conflicts, []);
      assert.deepStrictEqual(report.warnings, []);
    });

    test('detects an Express + Prisma backend and the database from the schema without exposing it', async () => {
      const report = await detect({
        'package.json': JSON.stringify({
          name: 'api',
          engines: { node: '>=20' },
          scripts: { dev: 'nodemon src/index.ts', migrate: 'prisma migrate dev' },
          dependencies: { express: '^4.19.0', '@prisma/client': '^5.10.0', pg: '^8.11.0' },
          devDependencies: { prisma: '^5.10.0', jest: '^29.0.0', supertest: '^7.0.0' },
        }),
        'prisma/schema.prisma':
          'generator client {\n  provider = "prisma-client-js"\n}\n\ndatasource db {\n  provider = "postgresql"\n  url      = "postgresql://admin:hunter2@db.internal:5432/app"\n}\n',
        'src/index.ts': '',
        'jest.config.js': 'module.exports = {}',
      });

      assert.strictEqual(sub(report, '').role, 'backend');
      assert.strictEqual(tech(report, '', 'express')?.confidence, 'confirmed');
      const prisma = tech(report, '', 'prisma');
      assert.strictEqual(prisma?.category, 'orm');
      assert.deepStrictEqual(prisma?.dependencies.map((d) => d.packageName), ['prisma', '@prisma/client']);
      assert.ok(prisma?.evidence.some((e) => e.type === 'config-file' && e.file === 'prisma/schema.prisma'));
      assert.ok(prisma?.evidence.some((e) => e.type === 'script'));

      const postgres = tech(report, '', 'db-postgresql');
      assert.strictEqual(postgres?.confidence, 'confirmed');
      assert.deepStrictEqual(postgres?.evidence.map((e) => e.type).sort(), ['dependency', 'schema']);

      const node = tech(report, '', 'runtime-node');
      assert.strictEqual(node?.confidence, 'confirmed');
      assert.strictEqual(node?.version?.declared, '>=20');

      assert.strictEqual(tech(report, '', 'jest')?.confidence, 'confirmed');
      assert.strictEqual(tech(report, '', 'supertest')?.category, 'testing');
      assert.strictEqual(tech(report, '', 'nodemon')?.confidence, 'likely', 'script only, not declared');

      const serialized = JSON.stringify(report);
      assert.ok(!serialized.includes('hunter2'));
      assert.ok(!serialized.includes('db.internal'));
    });

    test('detects a VS Code extension', async () => {
      const report = await detect({
        'package.json': JSON.stringify({
          name: 'my-ext',
          main: './out/extension.js',
          engines: { vscode: '^1.90.0' },
          contributes: { commands: [] },
          scripts: { test: 'vscode-test', lint: 'eslint src' },
          devDependencies: { '@types/vscode': '^1.90.0', '@vscode/test-cli': '^0.0.9', eslint: '^9.0.0', mocha: '^10.0.0' },
        }),
        '.vscode-test.mjs': '',
        'eslint.config.mjs': '',
        'src/extension.ts': '',
      });
      const root = sub(report, '');
      assert.strictEqual(root.role, 'vscode-extension');
      const platform = tech(report, '', 'vscode-extension');
      assert.strictEqual(platform?.confidence, 'confirmed');
      assert.strictEqual(platform?.version?.declared, '^1.90.0');
      assert.strictEqual(tech(report, '', 'vscode-test')?.confidence, 'confirmed');
      assert.strictEqual(tech(report, '', 'eslint')?.confidence, 'confirmed');
      assert.strictEqual(tech(report, '', 'mocha')?.confidence, 'confirmed');
    });
  });

  suite('monorepos', () => {
    test('detects technologies per workspace package and summarises them', async () => {
      const pnpmLock = [
        "lockfileVersion: '9.0'",
        '',
        'importers:',
        '',
        '  .:',
        '    devDependencies:',
        '      vite:',
        '        specifier: ^5.0.0',
        '        version: 5.2.8(@types/node@20.0.0)',
        '      typescript:',
        '        specifier: ^5.4.0',
        '        version: 5.4.5',
        '',
        '  packages/web:',
        '    dependencies:',
        '      react:',
        '        specifier: ^18.2.0',
        '        version: 18.2.0',
        '',
        '  packages/api:',
        '    dependencies:',
        "      '@prisma/client':",
        '        specifier: ^5.0.0',
        '        version: 5.10.2(prisma@5.10.2)',
        '      express:',
        '        specifier: ^4.19.0',
        '        version: 4.19.2',
        '',
        'packages:',
        '',
        '  react@18.2.0:',
        '    resolution: {integrity: sha512-x}',
        '',
      ].join('\n');

      const report = await detect({
        'package.json': JSON.stringify({
          name: 'mono',
          private: true,
          packageManager: 'pnpm@9.1.0',
          devDependencies: { vite: '^5.0.0', typescript: '^5.4.0' },
        }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'pnpm-lock.yaml': pnpmLock,
        'packages/web/package.json': JSON.stringify({ name: '@mono/web', dependencies: { react: '^18.2.0' } }),
        'packages/web/vite.config.ts': '',
        'packages/web/src/App.tsx': '',
        'packages/api/package.json': JSON.stringify({
          name: '@mono/api',
          dependencies: { express: '^4.19.0', '@prisma/client': '^5.0.0' },
        }),
        'packages/api/prisma/schema.prisma': 'datasource db {\n  provider = "sqlite"\n  url = "file:./dev.db"\n}\n',
        'packages/api/src/server.ts': '',
        'tools/scripts/package.json': JSON.stringify({ name: 'scripts' }),
      });

      assert.deepStrictEqual(
        report.subprojects.map((s) => [s.path, s.role, s.workspaceRoot]),
        [
          ['', 'workspace-root', null],
          ['packages/api', 'backend', ''],
          ['packages/web', 'frontend', ''],
          ['tools/scripts', 'unknown', null],
        ],
      );

      // React resolved from the shared pnpm lockfile's importer.
      assert.strictEqual(tech(report, 'packages/web', 'react')?.version?.resolved, '18.2.0');
      assert.strictEqual(tech(report, 'packages/web', 'react')?.version?.resolvedFrom, 'pnpm-lock.yaml');

      // Vite config in the member, dependency declared by the workspace root.
      const vite = tech(report, 'packages/web', 'vite');
      assert.strictEqual(vite?.confidence, 'confirmed');
      assert.ok(vite?.evidence.some((e) => e.type === 'workspace-root-dependency' && e.file === 'package.json'));
      assert.strictEqual(vite?.version?.resolved, '5.2.8');

      const api = sub(report, 'packages/api');
      assert.strictEqual(tech(report, 'packages/api', 'express')?.version?.resolved, '4.19.2');
      assert.strictEqual(tech(report, 'packages/api', 'prisma')?.version?.resolved, '5.10.2');
      assert.strictEqual(tech(report, 'packages/api', 'db-sqlite')?.confidence, 'confirmed');
      assert.ok(!api.technologies.some((t) => t.id === 'react'));

      // Package manager: declared at the root, inherited by members, not by outsiders.
      assert.strictEqual(tech(report, '', 'pm-pnpm')?.version?.declared, '9.1.0');
      assert.ok(tech(report, 'packages/web', 'pm-pnpm')?.evidence.some((e) => e.detail === 'workspace lockfile'));
      assert.strictEqual(tech(report, 'tools/scripts', 'pm-pnpm'), undefined);

      const summaryReact = report.summary.technologies.find((t) => t.id === 'react');
      assert.deepStrictEqual(summaryReact?.subprojects, ['packages/web']);
      assert.ok(report.summary.byCategory['backend-framework']?.includes('express'));
      assert.ok(report.summary.byCategory['build-tool']?.includes('vite'));
      assert.deepStrictEqual(report.conflicts, []);
    });

    test('resolves yarn workspace versions by declared range', async () => {
      const report = await detect({
        'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }),
        'yarn.lock': '# yarn lockfile v1\n\n"react@^18.0.0":\n  version "18.3.1"\n  resolved "https://x"\n',
        'apps/site/package.json': JSON.stringify({ dependencies: { react: '^18.0.0' } }),
      });
      assert.strictEqual(tech(report, 'apps/site', 'react')?.version?.resolved, '18.3.1');
      assert.strictEqual(sub(report, 'apps/site').name, 'site');
    });
  });

  suite('missing and malformed manifests', () => {
    test('handles a folder without package.json', async () => {
      const report = await detect({ 'src/a.ts': '', 'src/b.ts': '', 'tsconfig.json': '{}', 'scripts/run.py': '' });
      const root = sub(report, '');
      assert.strictEqual(root.manifest, null);
      assert.strictEqual(root.role, 'unknown');
      assert.deepStrictEqual(
        root.technologies.map((t) => t.id),
        ['lang-python', 'lang-typescript'],
      );
      assert.strictEqual(tech(report, '', 'runtime-node'), undefined, 'no Node.js claim without a manifest');
      assert.strictEqual(report.summary.primaryLanguage, 'TypeScript');
      assert.deepStrictEqual(report.filesRead, []);
    });

    test('reports malformed manifests and still uses file evidence', async () => {
      const report = await detect({
        'package.json': '{ "name": "broken", ',
        'vite.config.ts': '',
        'src/main.ts': '',
        'pkg/package.json': '[1, 2]',
      });
      assert.ok(report.warnings.some((w) => /"package\.json" is not valid JSON/.test(w)));
      assert.ok(report.warnings.some((w) => /"pkg\/package\.json" does not contain a JSON object/.test(w)));
      const vite = tech(report, '', 'vite');
      assert.strictEqual(vite?.confidence, 'likely');
      assert.deepStrictEqual(vite?.dependencies, []);
      assert.strictEqual(tech(report, '', 'runtime-node'), undefined);
      assert.ok(sub(report, 'pkg'));
    });

    test('tolerates wrongly typed manifest fields and unparsable lockfiles', async () => {
      const report = await detect({
        'package.json': JSON.stringify({ name: 42, dependencies: ['react'], devDependencies: { vite: 5 }, scripts: 'x' }),
        'package-lock.json': 'not json',
      });
      assert.strictEqual(sub(report, '').name, report.rootName);
      assert.strictEqual(tech(report, '', 'react'), undefined);
      assert.strictEqual(tech(report, '', 'vite'), undefined);
      assert.ok(report.warnings.some((w) => /package-lock\.json" could not be parsed/.test(w)));
      assert.strictEqual(tech(report, '', 'pm-npm')?.confidence, 'confirmed', 'lockfile presence still counts');
    });
  });

  suite('conflicting and weak evidence', () => {
    test('prefers the packageManager field over a conflicting lockfile', async () => {
      const report = await detect({
        'package.json': JSON.stringify({ name: 'x', packageManager: 'yarn@4.1.0+sha256.abc' }),
        'package-lock.json': npmLock({ '': {} }),
      });
      assert.strictEqual(tech(report, '', 'pm-yarn')?.confidence, 'confirmed');
      assert.strictEqual(tech(report, '', 'pm-yarn')?.version?.declared, '4.1.0');
      assert.strictEqual(tech(report, '', 'pm-npm')?.confidence, 'likely');
      assert.deepStrictEqual(report.conflicts.map((c) => c.kind), ['package-manager-mismatch']);
    });

    test('flags multiple lockfiles without a packageManager field', async () => {
      const report = await detect({ 'package.json': '{}', 'yarn.lock': '', 'package-lock.json': npmLock({ '': {} }) });
      assert.strictEqual(tech(report, '', 'pm-npm')?.confidence, 'likely');
      assert.strictEqual(tech(report, '', 'pm-yarn')?.confidence, 'likely');
      assert.ok(report.conflicts.some((c) => c.kind === 'multiple-lockfiles'));
    });

    test('flags duplicate declarations, stale lockfiles and diverging versions', async () => {
      const report = await detect({
        'package.json': JSON.stringify({
          dependencies: { react: '^17.0.0', lodash: '^4.0.0' },
          devDependencies: { lodash: '^4.17.0' },
        }),
        'package-lock.json': npmLock({ '': {}, 'node_modules/react': { version: '18.2.0' } }),
        'other/package.json': JSON.stringify({ dependencies: { react: '^16.0.0' } }),
      });
      const kinds = report.conflicts.map((c) => c.kind).sort();
      assert.deepStrictEqual(kinds, ['cross-subproject-versions', 'duplicate-declaration', 'version-mismatch']);
      assert.ok(report.conflicts.find((c) => c.kind === 'version-mismatch')?.message.includes('"^17.0.0"'));
    });

    test('keeps config-only and file-only indicators weaker than declarations', async () => {
      const report = await detect({
        'package.json': JSON.stringify({ name: 'x' }),
        'jest.config.js': '',
        'src/view.tsx': '',
        Dockerfile: 'FROM node:20',
        '.github/workflows/ci.yml': '',
      });
      assert.strictEqual(tech(report, '', 'jest')?.confidence, 'likely');
      const react = tech(report, '', 'react');
      assert.strictEqual(react?.confidence, 'possible');
      assert.strictEqual(react?.version, null);
      assert.strictEqual(tech(report, '', 'docker')?.confidence, 'confirmed');
      assert.strictEqual(tech(report, '', 'github-actions')?.confidence, 'confirmed');
      assert.strictEqual(sub(report, '').role, 'unknown', 'a weak React hint does not make it a frontend');
      assert.ok(!report.summary.byCategory['frontend-framework']?.includes('react'));
      assert.ok(report.summary.byCategory.testing?.includes('jest'));
    });
  });

  suite('safety', () => {
    test('reads only allow-listed manifests, never secrets or ignored files', async () => {
      const report = await detect({
        '.gitignore': 'ignored/\n',
        'package.json': JSON.stringify({ name: 'x', dependencies: { express: '^4.0.0' } }),
        '.env': 'DATABASE_URL=postgres://secret',
        '.npmrc': '//registry.npmjs.org/:_authToken=abc',
        'secrets.json': '{}',
        'ignored/package.json': JSON.stringify({ dependencies: { react: '^18.0.0' } }),
        'node_modules/express/package.json': JSON.stringify({ version: '4.19.2' }),
        'src/index.js': 'const key = "abc";',
        'tsconfig.json': '{}',
      });
      assert.deepStrictEqual(report.filesRead, ['package.json']);
      assert.deepStrictEqual(report.subprojects.map((s) => s.path), ['']);
      // Not installed-checked: no version is read from node_modules.
      assert.strictEqual(tech(report, '', 'express')?.version?.resolved, null);
      const serialized = JSON.stringify(report);
      for (const secret of ['postgres://secret', '_authToken', 'abc"']) {
        assert.ok(!serialized.includes(secret), secret);
      }
    });

    test('respects the scanner file size limit for lockfiles', async () => {
      const big = npmLock({
        '': {},
        'node_modules/react': { version: '18.2.0', padding: 'x'.repeat(3000) },
      });
      const report = await detect(
        { 'package.json': JSON.stringify({ dependencies: { react: '^18.0.0' } }), 'package-lock.json': big },
        { limits: { maxFileSizeBytes: 2048 } },
      );
      assert.strictEqual(tech(report, '', 'react')?.version?.resolved, null);
      assert.ok(report.warnings.some((w) => /package-lock\.json" .* exceeds the 2048-byte file size limit/.test(w)));
      assert.ok(!report.filesRead.includes('package-lock.json'));
    });

    test('supports cancellation', async () => {
      const root = await makeTempProject({ 'package.json': '{}' });
      temps.push(root);
      const scan = await scanProject(root);
      await assert.rejects(
        detectTechnologies(scan, { cancellation: { isCancellationRequested: true } }),
        ScanCancelledError,
      );
    });

    test('formats a readable report', async () => {
      const report = await detect({ 'package.json': JSON.stringify({ dependencies: { express: '^4.0.0' } }) });
      const text = formatTechnologyReport(report);
      assert.match(text, /backend-framework: Express \^4\.0\.0/);
      assert.match(text, /installation is not verified/);
    });
  });
});
