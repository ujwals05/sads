import * as assert from 'assert';

import {
  analyzeArchitecture,
  formatArchitectureReport,
  type ArchitectureOptions,
  type ArchitectureReport,
} from '../context/architecture';
import { ScanCancelledError, scanProject, type ScanOptions } from '../context/scanner';
import { detectTechnologies } from '../context/technology';
import { makeTempProject, removeTemp } from './helpers';

function layersOf(report: ArchitectureReport, file: string) {
  return report.layers
    .filter((l) => l.file === file)
    .map((l) => `${l.layer}:${l.confidence}`)
    .sort();
}

function module(report: ArchitectureReport, id: string) {
  const found = report.modules.find((m) => m.id === id);
  assert.ok(found, `module ${id} missing; have ${report.modules.map((m) => m.id).join(', ')}`);
  return found;
}

function edge(report: ArchitectureReport, from: string, to: string) {
  return report.graph.fileEdges.find((e) => e.from === from && e.to === to);
}

const EXPRESS_BACKEND: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'api',
    scripts: { dev: 'tsx watch src/server.ts', start: 'node dist/server.js' },
    dependencies: { express: '^4.19.0', '@prisma/client': '^5.0.0', zod: '^3.0.0', jsonwebtoken: '^9.0.0' },
    devDependencies: { typescript: '^5.4.0', prisma: '^5.0.0' },
  }),
  'tsconfig.json': '{\n  // aliases\n  "compilerOptions": { "outDir": "dist", "rootDir": "src", "baseUrl": ".", "paths": { "@/*": ["src/*"] } }\n}',
  'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\nmodel User {\n  id Int @id\n}\n',
  'src/server.ts': "import { app } from './app.js';\nimport { env } from '@/config/env';\napp.listen(env.port, () => console.log('up'));\n",
  'src/config/env.ts': "export const env = { port: Number(process.env.PORT ?? 3000), secret: process.env.JWT_SECRET ?? '' };\n",
  'src/app.ts': [
    "import express from 'express';",
    "import { router } from './routes/index.js';",
    "import { errorHandler } from './middleware/errorHandler.js';",
    'export const app = express();',
    'app.use(express.json());',
    "app.use('/api', router);",
    'app.use(errorHandler);',
  ].join('\n'),
  'src/routes/index.ts': "import { Router } from 'express';\nimport { userRoutes } from '../modules/users/user.routes.js';\nexport const router = Router();\nrouter.use('/users', userRoutes);\n",
  'src/modules/users/user.routes.ts': [
    "import { Router } from 'express';",
    "import { authenticate } from '../../middleware/authenticate.js';",
    "import * as controller from './user.controller.js';",
    'export const userRoutes = Router();',
    "userRoutes.get('/', authenticate, controller.listUsers);",
    "userRoutes.post('/', authenticate, controller.createUser);",
  ].join('\n'),
  'src/modules/users/user.controller.ts': [
    "import type { Request, Response, NextFunction } from 'express';",
    "import { userService } from './user.service.js';",
    "import { createUserSchema } from './user.validation.js';",
    'export async function listUsers(req: Request, res: Response) {',
    '  res.json(await userService.list());',
    '}',
    'export async function createUser(req: Request, res: Response, next: NextFunction) {',
    '  try {',
    '    const input = createUserSchema.parse(req.body);',
    '    res.status(201).json(await userService.create(input));',
    '  } catch (error) {',
    '    next(error);',
    '  }',
    '}',
  ].join('\n'),
  'src/modules/users/user.service.ts': "import { userRepository } from './user.repository.js';\nexport const userService = {\n  list: () => userRepository.findAll(),\n  create: (input: { email: string }) => userRepository.insert(input.email),\n};\n",
  'src/modules/users/user.repository.ts': "import { prisma } from '../../db/prisma.js';\nexport const userRepository = {\n  findAll: () => prisma.user.findMany(),\n  insert: (email: string) => prisma.user.create({ data: { email } }),\n};\n",
  'src/modules/users/user.validation.ts': "import { z } from 'zod';\nexport const createUserSchema = z.object({ email: z.string().email() });\n",
  // Named like layers, but nothing in their content or relationships supports it.
  'src/modules/users/unused.service.ts': 'export function helper() {\n  return 1;\n}\n',
  'src/modules/users/fake.controller.ts': 'export const answer = 42;\n',
  'src/db/prisma.ts': "import { PrismaClient } from '@prisma/client';\nexport const prisma = new PrismaClient();\n",
  'src/middleware/authenticate.ts': [
    "import type { NextFunction, Request, Response } from 'express';",
    "import jwt from 'jsonwebtoken';",
    "import { env } from '@/config/env';",
    'export function authenticate(req: Request, res: Response, next: NextFunction) {',
    '  const token = req.headers.authorization?.slice(7);',
    '  try {',
    "    jwt.verify(token ?? '', env.secret);",
    '    next();',
    '  } catch {',
    "    res.status(401).json({ error: 'unauthorized' });",
    '  }',
    '}',
  ].join('\n'),
  'src/middleware/errorHandler.ts': "import type { ErrorRequestHandler } from 'express';\nexport const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {\n  res.status(500).json({ error: String(err) });\n};\n",
};

suite('Architecture analyzer', () => {
  const temps: string[] = [];

  async function analyze(files: Record<string, string>, scanOptions?: ScanOptions, options?: ArchitectureOptions) {
    const root = await makeTempProject(files);
    temps.push(root);
    const scan = await scanProject(root, scanOptions);
    const technologies = await detectTechnologies(scan);
    return analyzeArchitecture(scan, technologies, { now: () => 0, ...options });
  }

  teardown(async () => {
    await Promise.all(temps.splice(0).map(removeTemp));
  });

  suite('Express + Prisma backend', () => {
    let report: ArchitectureReport;
    suiteSetup(async () => {
      const root = await makeTempProject(EXPRESS_BACKEND);
      temps.push(root);
      const scan = await scanProject(root);
      report = await analyzeArchitecture(scan, await detectTechnologies(scan), { now: () => 0 });
    });

    test('discovers feature modules and does not treat every folder as confirmed', () => {
      const users = module(report, '.::src/modules/users');
      assert.strictEqual(users.boundary, 'feature-container');
      assert.strictEqual(users.confidence, 'confirmed');
      assert.strictEqual(users.name, 'users');
      const ids = report.modules.map((m) => m.id).sort();
      assert.deepStrictEqual(ids, [
        '.::prisma',
        '.::src',
        '.::src/config',
        '.::src/db',
        '.::src/middleware',
        '.::src/modules/users',
        '.::src/routes',
      ]);
      // A one-file folder with no internal structure stays an inferred grouping.
      assert.strictEqual(module(report, '.::src/routes').boundary, 'directory');
      assert.strictEqual(module(report, '.::src/config').confidence, 'inferred');
      // A single schema file is a confirmed schema layer, but one file alone is not a confirmed module boundary.
      assert.strictEqual(module(report, '.::prisma').confidence, 'inferred');
      assert.deepStrictEqual(module(report, '.::prisma').layers, { schema: 1 });
    });

    test('derives module responsibilities from evidence', () => {
      const users = module(report, '.::src/modules/users');
      const byId = Object.fromEntries(users.responsibilities.map((r) => [r.id, r.confidence]));
      assert.strictEqual(byId['user-management'], 'confirmed');
      assert.strictEqual(byId['http-api'], 'confirmed');
      assert.strictEqual(byId['business-logic'], 'confirmed');
      assert.strictEqual(byId['data-access'], 'confirmed');
      assert.strictEqual(byId.validation, 'confirmed');
      const middleware = Object.fromEntries(module(report, '.::src/middleware').responsibilities.map((r) => [r.id, r.confidence]));
      assert.strictEqual(middleware['request-middleware'], 'confirmed');
      assert.strictEqual(middleware.authentication, 'confirmed');
      const db = module(report, '.::src/db').responsibilities.map((r) => r.id);
      assert.ok(db.includes('database'));
    });

    test('classifies architectural layers from content and relationships', () => {
      assert.deepStrictEqual(layersOf(report, 'src/modules/users/user.routes.ts'), ['route:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/modules/users/user.controller.ts'), ['controller:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/modules/users/user.service.ts'), ['service:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/modules/users/user.repository.ts'), ['repository:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/modules/users/user.validation.ts'), ['validation:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/middleware/authenticate.ts'), ['middleware:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/middleware/errorHandler.ts'), ['middleware:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/db/prisma.ts'), ['database:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/config/env.ts'), ['config:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'prisma/schema.prisma'), ['schema:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'src/server.ts'), ['bootstrap:confirmed']);

      const service = report.layers.find((l) => l.file === 'src/modules/users/user.service.ts');
      assert.ok(service?.evidence.some((e) => e.kind === 'relationship' && /imported by handler/.test(e.detail)));
      assert.ok(service?.evidence.some((e) => e.kind === 'relationship' && /imports data access/.test(e.detail)));
    });

    test('never classifies a file by its name alone', () => {
      assert.deepStrictEqual(layersOf(report, 'src/modules/users/unused.service.ts'), []);
      assert.deepStrictEqual(layersOf(report, 'src/modules/users/fake.controller.ts'), []);
    });

    test('resolves relative .js-to-.ts imports and tsconfig path aliases', () => {
      assert.strictEqual(edge(report, 'src/server.ts', 'src/app.ts')?.via, 'relative');
      const alias = edge(report, 'src/server.ts', 'src/config/env.ts');
      assert.strictEqual(alias?.via, 'alias');
      assert.strictEqual(alias?.specifier, '@/config/env');
      assert.strictEqual(edge(report, 'src/modules/users/user.controller.ts', 'src/modules/users/user.service.ts')?.kind, 'static');
      assert.deepStrictEqual(report.subprojects[0].aliases.map((a) => a.pattern), ['@/*']);
      assert.deepStrictEqual(report.unresolvedImports, []);
    });

    test('connects the entry point to the modules it reaches', () => {
      const server = report.entryPoints.find((e) => e.file === 'src/server.ts');
      assert.ok(server);
      assert.strictEqual(server.confidence, 'confirmed');
      assert.deepStrictEqual([...server.kinds].sort(), ['bootstrap', 'declared', 'script'].filter((k) => server.kinds.includes(k as never)).sort());
      assert.ok(server.kinds.includes('script'));
      assert.ok(server.kinds.includes('bootstrap'));
      assert.ok(server.evidence.some((e) => e.detail === 'script "dev" runs src/server.ts'));
      assert.deepStrictEqual(server.directModules, ['.::src/config']);
      for (const reached of ['.::src/modules/users', '.::src/routes', '.::src/middleware', '.::src/db', '.::src/config']) {
        assert.ok(server.reachableModules.includes(reached), reached);
      }
      assert.ok(report.graph.entryEdges.some((e) => e.entry === 'src/server.ts' && e.module === '.::src/modules/users' && !e.direct));
    });

    test('reports module dependencies, external packages and no false cycles', () => {
      const users = module(report, '.::src/modules/users');
      assert.deepStrictEqual(users.dependsOn, ['.::src/db', '.::src/middleware']);
      assert.ok(users.internalEdges >= 4);
      assert.deepStrictEqual(report.cycles, { files: [], modules: [] });
      const express = report.externalPackages.find((p) => p.packageName === 'express');
      assert.strictEqual(express?.declared, true);
      assert.ok(report.externalPackages.every((p) => p.declared !== false));
    });

    test('formats a readable report', () => {
      const text = formatArchitectureReport(report);
      assert.match(text, /module users \(7 files\)/);
      assert.match(text, /src\/server\.ts \(.*script.*\)/);
      assert.match(text, /Circular dependencies: 0 module-level, 0 file-level/);
    });
  });

  suite('imports and graph', () => {
    test('tracks re-exports, type-only and dynamic imports', async () => {
      const report = await analyze({
        'src/index.ts': [
          "import { a, b } from './lib';",
          "export * as extra from './lib/c';",
          "import type { T } from './types';",
          "const lazy = await import('./lazy.js');",
          "const plugin = await import(`./plugins/${a}.js`);",
          'export const all = [a, b, lazy, plugin];',
        ].join('\n'),
        'src/lib/index.ts': "export * from './a';\nexport { b } from './b';\nexport type { T2 } from './types2';\n",
        'src/lib/a.ts': 'export const a = 1;\n',
        'src/lib/b.ts': 'export const b = 2;\n',
        'src/lib/c.ts': 'export const c = 3;\n',
        'src/lib/types2.ts': 'export type T2 = string;\n',
        'src/lazy.ts': 'export default 1;\n',
        'src/types.ts': 'export interface T { x: number }\n',
      });
      assert.strictEqual(edge(report, 'src/index.ts', 'src/lib/index.ts')?.kind, 'static');
      assert.strictEqual(edge(report, 'src/lib/index.ts', 'src/lib/a.ts')?.kind, 're-export');
      assert.strictEqual(edge(report, 'src/lib/index.ts', 'src/lib/b.ts')?.kind, 're-export');
      assert.strictEqual(edge(report, 'src/lib/index.ts', 'src/lib/types2.ts')?.kind, 'type-only');
      assert.strictEqual(edge(report, 'src/index.ts', 'src/lib/c.ts')?.kind, 're-export');
      assert.strictEqual(edge(report, 'src/index.ts', 'src/types.ts')?.kind, 'type-only');
      assert.strictEqual(edge(report, 'src/index.ts', 'src/lazy.ts')?.kind, 'dynamic');
      assert.deepStrictEqual(
        report.unresolvedImports.map((u) => [u.file, u.reason, u.specifier]),
        [['src/index.ts', 'dynamic-expression', null]],
      );
      assert.deepStrictEqual(layersOf(report, 'src/types.ts'), ['type-definitions:confirmed']);
    });

    test('detects file- and module-level cycles but ignores type-only cycles', async () => {
      const report = await analyze({
        'src/a.ts': "import { b } from './b';\nexport const a = () => b;\n",
        'src/b.ts': "import { a } from './a';\nexport const b = () => a;\n",
        'src/t1.ts': "import type { T2 } from './t2';\nexport interface T1 { x?: T2 }\n",
        'src/t2.ts': "import type { T1 } from './t1';\nexport interface T2 { y?: T1 }\n",
        'src/alpha/x.ts': "import { y } from '../beta/y';\nexport const x = () => y;\n",
        'src/alpha/x2.ts': "import { x } from './x';\nexport const x2 = x;\n",
        'src/beta/y.ts': "import { x } from '../alpha/x';\nexport const y = () => x;\n",
        'src/beta/y2.ts': "import { y } from './y';\nexport const y2 = y;\n",
      });
      const fileCycles = report.cycles.files.map((c) => c.nodes);
      assert.deepStrictEqual(fileCycles, [['src/a.ts', 'src/b.ts'], ['src/alpha/x.ts', 'src/beta/y.ts']]);
      assert.deepStrictEqual(report.cycles.files[0].edges, [
        { from: 'src/a.ts', to: 'src/b.ts', line: 1 },
        { from: 'src/b.ts', to: 'src/a.ts', line: 1 },
      ]);
      assert.deepStrictEqual(report.cycles.modules.map((c) => c.nodes), [['.::src/alpha', '.::src/beta']]);
    });

    test('reports unresolved imports with reasons instead of inventing edges', async () => {
      const report = await analyze({
        'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
        'src/index.ts': [
          "import './missing';",
          "import '../../../../outside';",
          "import '@/nope';",
          "import '@/present';",
          "import './dist/generated';",
          "import 'left-pad';",
          "import 'node:path';",
          "import './styles.css';",
        ].join('\n'),
        'src/present.ts': 'export {};\n',
        'src/styles.css': 'body {}',
        'src/dist/generated.ts': 'export {};\n',
      });
      assert.deepStrictEqual(
        report.unresolvedImports.map((u) => [u.specifier, u.reason]),
        [
          ['./missing', 'not-in-scan'],
          ['../../../../outside', 'outside-project'],
          ['@/nope', 'alias-target-not-in-scan'],
          ['./dist/generated', 'excluded-directory'],
        ],
      );
      assert.strictEqual(edge(report, 'src/index.ts', 'src/present.ts')?.via, 'alias');
      assert.strictEqual(report.graph.fileEdges.length, 1, 'only real project edges');
      const external = report.externalPackages.map((p) => [p.packageName, p.builtin, p.declared]);
      assert.deepStrictEqual(external.sort(), [['left-pad', false, null], ['node:path', true, true]]);
    });
  });

  suite('monorepos', () => {
    test('separates subprojects, resolves workspace packages and frontend entry points', async () => {
      const report = await analyze({
        'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }),
        'packages/web/package.json': JSON.stringify({
          name: '@mono/web',
          dependencies: { react: '^18.0.0', 'react-dom': '^18.0.0', 'react-router-dom': '^6.0.0', '@mono/shared': '*' },
          devDependencies: { vite: '^5.0.0' },
        }),
        'packages/web/vite.config.ts': 'export default {};\n',
        'packages/web/index.html': '<div id="root"></div>\n<script type="module" src="/src/main.tsx"></script>\n',
        'packages/web/src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport { App } from './App';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
        'packages/web/src/App.tsx': [
          "import { BrowserRouter, Routes, Route } from 'react-router-dom';",
          "import { Home } from './pages/Home';",
          "import { formatName } from '@mono/shared';",
          'export function App() {',
          '  return (<BrowserRouter><Routes><Route path="/" element={<Home title={formatName(\'x\')} />} /></Routes></BrowserRouter>);',
          '}',
        ].join('\n'),
        'packages/web/src/pages/Home.tsx': "import { Button } from '../components/Button';\nimport { useCounter } from '../hooks/useCounter';\nexport function Home({ title }: { title: string }) {\n  const { count } = useCounter();\n  return <div>{title}<Button label={String(count)} /></div>;\n}\n",
        'packages/web/src/components/Button.tsx': 'export function Button({ label }: { label: string }) {\n  return <button>{label}</button>;\n}\n',
        'packages/web/src/hooks/useCounter.ts': "import { useState } from 'react';\nexport function useCounter() {\n  const [count] = useState(0);\n  return { count };\n}\n",
        'packages/shared/package.json': JSON.stringify({ name: '@mono/shared', main: 'dist/index.js' }),
        'packages/shared/src/index.ts': 'export function formatName(name: string) {\n  return name.trim();\n}\n',
        'packages/api/package.json': JSON.stringify({ name: '@mono/api', dependencies: { express: '^4.0.0' } }),
        'packages/api/src/server.ts': "import express from 'express';\nconst app = express();\napp.get('/health', (req, res) => res.json({ ok: true }));\napp.listen(3000);\n",
      });

      assert.deepStrictEqual(report.subprojects.map((s) => [s.path, s.role]), [
        ['packages/api', 'backend'],
        ['packages/shared', 'library'],
        ['packages/web', 'frontend'],
      ]);
      for (const m of report.modules) {
        assert.ok(m.files.every((f) => f.startsWith(`${m.subproject}/`)), `module ${m.id} crosses its subproject`);
        assert.ok(m.id.startsWith(`${m.subproject}::`));
      }

      const workspaceEdge = edge(report, 'packages/web/src/App.tsx', 'packages/shared/src/index.ts');
      assert.strictEqual(workspaceEdge?.via, 'workspace-package');
      assert.strictEqual(workspaceEdge?.crossSubproject, true);
      assert.ok(report.graph.moduleEdges.some((e) => e.crossSubproject && e.to.startsWith('packages/shared::')));

      const main = report.entryPoints.find((e) => e.file === 'packages/web/src/main.tsx');
      assert.ok(main?.kinds.includes('html-entry'));
      assert.ok(main?.kinds.includes('bootstrap'));
      assert.ok(main?.reachableModules.includes('packages/shared::src'));

      assert.deepStrictEqual(layersOf(report, 'packages/web/src/pages/Home.tsx'), ['component:confirmed', 'page:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'packages/web/src/components/Button.tsx'), ['component:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'packages/web/src/hooks/useCounter.ts'), ['hook:confirmed']);
      assert.deepStrictEqual(layersOf(report, 'packages/api/src/server.ts'), ['bootstrap:confirmed', 'route:confirmed']);
      assert.ok(report.entryPoints.some((e) => e.file === 'packages/api/src/server.ts'));
    });
  });

  suite('robustness and safety', () => {
    test('handles malformed, binary, minified, compiled and declaration files', async () => {
      const report = await analyze({
        'src/a.ts': 'export const a = 1;\n',
        'src/broken.ts': "import { a } from './a';\nexport const t = `never closed ${a}",
        'src/garbage.js': '<<<>>> ))) ((( `${ { " \' /\n',
        'src/bin.js': 'abc\u0000\u0001def',
        'src/vendor.js': `var x=${'1+'.repeat(3000)}1;`,
        'src/App.tsx': 'export const App = () => null;\n',
        'src/App.js': 'export const App = () => null;\n',
        'src/types.d.ts': 'declare const x: number;\n',
      });
      assert.deepStrictEqual(
        report.graph.files.map((f) => f.path),
        ['src/App.tsx', 'src/a.ts', 'src/broken.ts', 'src/garbage.js'],
      );
      assert.deepStrictEqual(report.stats.filesSkipped, {
        binary: 1,
        minified: 1,
        'compiled-duplicate': 1,
        'declaration-file': 1,
      });
      assert.ok(edge(report, 'src/broken.ts', 'src/a.ts'));
      assert.ok(report.warnings.some((w) => /src\/broken\.ts.*unterminated template/.test(w)));
      assert.ok(report.graph.files.find((f) => f.path === 'src/broken.ts')?.problems.length);
    });

    test('never reads secret, ignored or excluded files', async () => {
      const report = await analyze({
        '.gitignore': 'ignored/\n',
        '.env': 'SECRET=top-secret-env-value',
        'src/.env.ts': "export const key = 'top-secret-ts-value';\n",
        'src/server.key': 'PRIVATE KEY',
        'ignored/thing.ts': "export const hidden = 'ignored-secret-value';\nimport './x';\n",
        'node_modules/pkg/index.js': "export const vendored = 'vendored-value';\n",
        'dist/out.js': "export const built = 'built-value';\n",
        'src/index.ts': "import { hidden } from '../ignored/thing';\nimport { key } from './.env';\nexport const all = [hidden, key];\n",
      });
      assert.deepStrictEqual(report.graph.files.map((f) => f.path), ['src/index.ts']);
      assert.deepStrictEqual(
        report.unresolvedImports.map((u) => [u.specifier, u.reason]),
        [['../ignored/thing', 'not-in-scan'], ['./.env', 'not-in-scan']],
      );
      const serialized = JSON.stringify(report);
      for (const secret of ['top-secret-env-value', 'top-secret-ts-value', 'ignored-secret-value', 'vendored-value', 'built-value', 'PRIVATE KEY']) {
        assert.ok(!serialized.includes(secret), secret);
      }
    });

    test('applies file-count, byte and per-file size limits', async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 5; i++) {
        files[`src/f${i}.ts`] = `export const v${i} = ${i};\n`;
      }
      const limited = await analyze(files, undefined, { limits: { maxSourceFiles: 2 } });
      assert.strictEqual(limited.stats.filesAnalyzed, 2);
      assert.strictEqual(limited.stats.filesSkipped['file-limit'], 3);
      assert.strictEqual(limited.stats.truncated, true);
      assert.ok(limited.warnings.some((w) => /Only 2 source files/.test(w)));

      const line = 'export const value = 1234567890;\n';
      const big = line.repeat(Math.ceil(40_000 / line.length));
      const bytes = await analyze({ 'src/a.ts': big, 'src/b.ts': big, 'src/c.ts': big }, undefined, { limits: { maxTotalBytes: 64 * 1024 } });
      assert.strictEqual(bytes.stats.filesAnalyzed, 1);
      assert.strictEqual(bytes.stats.filesSkipped['byte-limit'], 2);
      assert.ok(bytes.stats.bytesRead <= 64 * 1024);

      const oversized = await analyze({ 'src/a.ts': big, 'src/b.ts': 'export {};\n' }, { limits: { maxFileSizeBytes: 4096 } });
      assert.deepStrictEqual(oversized.graph.files.map((f) => f.path), ['src/b.ts']);
      assert.strictEqual(oversized.stats.filesSkipped.oversized, 1);
    });

    test('supports cancellation before and during analysis', async () => {
      const root = await makeTempProject({ 'src/a.ts': 'export {};\n', 'src/b.ts': "import './a';\n" });
      temps.push(root);
      const scan = await scanProject(root);
      const technologies = await detectTechnologies(scan);
      await assert.rejects(
        analyzeArchitecture(scan, technologies, { cancellation: { isCancellationRequested: true } }),
        ScanCancelledError,
      );
      let checks = 0;
      const token = {
        get isCancellationRequested() {
          return ++checks > 2;
        },
      };
      await assert.rejects(analyzeArchitecture(scan, technologies, { cancellation: token }), ScanCancelledError);
    });

    test('handles a project without source files', async () => {
      const report = await analyze({ 'README.md': '# docs' });
      assert.deepStrictEqual(report.modules, []);
      assert.deepStrictEqual(report.entryPoints, []);
      assert.strictEqual(report.stats.filesAnalyzed, 0);
      assert.match(formatArchitectureReport(report), /\(none identified\)/);
    });
  });
});
