import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';

import { scanProject as realScanProject, type RegisteredProjectRoot } from '../context/scanner';
import {
  CONTEXT_SETTING_BOUNDS,
  ContextCancelledError,
  ContextPack,
  DEFAULT_CONTEXT_LIMITS,
  ProjectAnalysisService,
  SADS_OUTPUT_DIRECTORY,
  createPreviewContextCommand,
  displayRoot,
  excerptsFromPack,
  extractWindows,
  formatContextPreview,
  prepareContextPack,
  readContextLimits,
  readScannedFile,
  redactSource,
  splitLines,
  verifyContextPack,
  type ContextLimits,
  type PreviewUi,
  type ProjectAnalysis,
} from '../understanding';
import { makeTempProject, removeTemp } from './helpers';

// The real CommonJS objects (ES namespace imports are read-only).
const nodeRequire = createRequire(__filename);
const http = nodeRequire('node:http') as { request: unknown };
const https = nodeRequire('node:https') as { request: unknown };

// ------------------------------------------------------------------ fixtures

// Built at runtime so the fixture text itself does not look like a credential.
const FAKE_GOOGLE_KEY = 'AIza' + 'Q'.repeat(35);
const FAKE_DB_PASSWORD = 'pw' + 'Zx9'.repeat(4);
const PRIVATE_KEY_BLOCK = ['-----BEGIN ' + 'PRIVATE KEY-----', 'MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAUEwggE9AgEAAkEAfake', '-----END ' + 'PRIVATE KEY-----'].join('\n');
const UNIQUE_SOURCE_MARKER = 'UNIQUE_SOURCE_MARKER_7731';

function routes(name: string, body = ''): string {
  return [
    "import { Router } from 'express';",
    `import * as controller from './${name}.controller.js';`,
    `export const ${name}Routes = Router();`,
    `${name}Routes.get('/', controller.list);`,
    `${name}Routes.post('/', controller.create);`,
    body,
  ].join('\n');
}
function controller(name: string): string {
  return [
    "import type { Request, Response } from 'express';",
    `import { ${name}Service } from './${name}.service.js';`,
    'export async function list(req: Request, res: Response) {',
    `  res.json(await ${name}Service.list());`,
    '}',
    'export async function create(req: Request, res: Response) {',
    `  res.status(201).json(await ${name}Service.create(req.body));`,
    '}',
  ].join('\n');
}
function service(name: string, padding = 0): string {
  return [
    `import { ${name}Repository } from './${name}.repository.js';`,
    `export const ${name}Service = {`,
    `  list: () => ${name}Repository.findAll(),`,
    `  create: (input: { id: string }) => ${name}Repository.insert(input.id),`,
    '};',
    ...Array.from({ length: padding }, (_, i) => `// ${name} service note ${i}: keeps business rules for ${name} records in one place.`),
  ].join('\n');
}
function repository(name: string): string {
  return [
    "import { prisma } from '../../db/prisma.js';",
    `export const ${name}Repository = {`,
    `  findAll: () => prisma.${name}.findMany(),`,
    `  insert: (id: string) => prisma.${name}.create({ data: { id } }),`,
    '};',
  ].join('\n');
}

function backend(features: string[], padding = 0): Record<string, string> {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'api',
      scripts: { dev: 'tsx watch src/server.ts' },
      dependencies: { express: '^4.19.0', '@prisma/client': '^5.0.0', jsonwebtoken: '^9.0.0' },
      devDependencies: { typescript: '^5.4.0', prisma: '^5.0.0', mocha: '^10.0.0' },
    }, null, 2),
    'tsconfig.json': '{ "compilerOptions": { "outDir": "dist", "rootDir": "src" } }',
    'src/server.ts': "import { app } from './app.js';\napp.listen(3000, () => console.log('up'));\n",
    'src/app.ts': [
      "import express from 'express';",
      ...features.map((f) => `import { ${f}Routes } from './modules/${f}/${f}.routes.js';`),
      'export const app = express();',
      'app.use(express.json());',
      ...features.map((f) => `app.use('/api/${f}', ${f}Routes);`),
    ].join('\n'),
    'src/db/prisma.ts': "import { PrismaClient } from '@prisma/client';\nexport const prisma = new PrismaClient();\n",
    'prisma/schema.prisma': ['datasource db {', '  provider = "postgresql"', '  url = env("DATABASE_URL")', '}', ...features.map((f) => `model ${f} {\n  id String @id\n}`)].join('\n'),
  };
  for (const f of features) {
    files[`src/modules/${f}/${f}.routes.ts`] = routes(f);
    files[`src/modules/${f}/${f}.controller.ts`] = controller(f);
    files[`src/modules/${f}/${f}.service.ts`] = service(f, padding);
    files[`src/modules/${f}/${f}.repository.ts`] = repository(f);
  }
  return files;
}

const FULL_PROJECT: Record<string, string> = {
  ...backend(['users', 'orders']),
  'README.md': `# Shop API\n\nAn API for orders and users.\n\n## Setup\n\nSet DATABASE_URL and run the server.\n`,
  'docs/architecture.md': '# Architecture\n\nRoutes call controllers, which call services and repositories.\n',
  'CHANGELOG.md': '# Changelog\n\n- 1.0.0\n',
  '.gitignore': 'notes-private.md\n',
  'notes-private.md': 'private notes',
  '.env': 'DATABASE_URL=postgres://real:secret@db/app\n',
  '.env.example': 'DATABASE_URL=\n',
  'package-lock.json': '{"lockfileVersion":3}',
  'src/types.d.ts': 'declare const x: number;\n',
  'public/app.min.js': 'var a=1;',
  'src/__generated__/client.ts': '// generated\nexport const generated = true;\n',
  'src/modules/users/users.service.test.ts': "import { usersService } from './users.service.js';\ndescribe('users', () => { it('lists', () => usersService.list()); });\n",
  'src/config/database.ts': [
    `export const databaseUrl = "postgres://admin:${FAKE_DB_PASSWORD}@db.internal:5432/app";`,
    `export const mapsKey = "${FAKE_GOOGLE_KEY}";`,
    "export const password = 'hunter2hunter2';",
    'export const fromEnv = process.env.DATABASE_URL;',
    `export const marker = '${UNIQUE_SOURCE_MARKER}';`,
  ].join('\n'),
  'src/certs/embedded.ts': `export const key = \`${PRIVATE_KEY_BLOCK}\`;\n`,
  'dist/server.js': 'compiled',
  '.sads/project-context.json': '{"cached": true}',
  'SADS_PROJECT.md': '# Generated by SADS\n',
  'src/modules/users/SADS_PROJECT.md': '# nested copy\n',
};

const PROJECT = { projectId: 'proj-1', projectName: 'Shop API' };
const FIXED = { now: () => Date.UTC(2026, 0, 2), newPackId: () => 'pack-00000001' };

function analysisService(overrides: Partial<ConstructorParameters<typeof ProjectAnalysisService>[0]> = {}) {
  return new ProjectAnalysisService({ readScanSettings: () => ({}), readArchitectureSettings: () => undefined, ...overrides });
}

async function prepare(root: string, limits: Partial<ContextLimits> = {}, extra: Partial<Parameters<typeof prepareContextPack>[0]> = {}) {
  const analysis = await analysisService().analyze(root);
  return prepareContextPack({ project: PROJECT, analysis, limits: { ...DEFAULT_CONTEXT_LIMITS, ...limits }, ...FIXED, ...extra });
}

const reasonOf = (pack: ContextPack, file: string) => pack.candidates.find((c) => c.path === file);
const excludedAs = (pack: ContextPack, reason: string) => pack.audit.exclusionExamples.filter((x) => x.reason === reason).map((x) => x.path);
const selectedPaths = (pack: ContextPack) => pack.candidates.filter((c) => c.selected).map((c) => c.path);

function assertWithinLimits(pack: ContextPack) {
  const { limits } = pack.budget;
  assert.ok(pack.budget.usedCharacters <= limits.maxTotalCharacters, 'total');
  for (const stage of pack.budget.perStage) {
    assert.ok(stage.characters <= limits.maxCharactersPerStage, `stage ${stage.stage}`);
  }
  const perFile = new Map<string, number>();
  for (const e of pack.excerpts) {
    perFile.set(e.path, (perFile.get(e.path) ?? 0) + e.content.length);
  }
  for (const [file, chars] of perFile) {
    assert.ok(chars <= limits.maxCharactersPerFile, `${file}: ${chars}`);
  }
  assert.ok(verifyContextPack(pack).ok, verifyContextPack(pack).problems.join('; '));
}

suite('Context preparation engine', () => {
  const temps: string[] = [];
  const temp = async (files: Record<string, string>) => {
    const root = await makeTempProject(files);
    temps.push(root);
    return fs.realpath(root);
  };
  teardown(async () => {
    await Promise.all(temps.splice(0).map(removeTemp));
  });

  suite('selection and exclusions', () => {
    let pack: ContextPack;
    let root: string;
    suiteSetup(async () => {
      root = await makeTempProject(FULL_PROJECT);
      pack = await prepare(root);
    });
    suiteTeardown(() => removeTemp(root));

    test('the pack is valid, verified and within every limit', () => {
      assertWithinLimits(pack);
      assert.strictEqual(pack.project.rootName, path.basename(root));
      assert.ok(!JSON.stringify(pack).includes(root), 'no absolute root path in the pack');
    });

    test('README and entry points come first, with recorded reasons', () => {
      const ordered = pack.candidates.filter((c) => c.selected);
      assert.ok(selectedPaths(pack).includes('README.md'));
      const server = reasonOf(pack, 'src/server.ts')!;
      assert.ok(server.selected);
      assert.strictEqual(server.role, 'entry-point');
      assert.ok(server.reasons.some((r) => r.code === 'entry-point'));
      assert.strictEqual(reasonOf(pack, 'README.md')!.reasons[0].code, 'readme');
      // The top-scored selected files are the entry point and README.
      assert.deepStrictEqual(ordered.slice(0, 2).map((c) => c.path).sort(), ['README.md', 'src/server.ts']);
      const route = reasonOf(pack, 'src/modules/users/users.routes.ts')!;
      assert.ok(route.reasons.some((r) => r.code === 'layer:route' && r.evidence?.file === 'src/modules/users/users.routes.ts'));
      assert.strictEqual(reasonOf(pack, 'prisma/schema.prisma')!.role, 'schema');
    });

    test('excludes lockfiles, declarations, minified, generated, tests, env and SADS output', () => {
      assert.deepStrictEqual(excludedAs(pack, 'lockfile'), ['package-lock.json']);
      assert.deepStrictEqual(excludedAs(pack, 'declaration-file'), ['src/types.d.ts']);
      assert.deepStrictEqual(excludedAs(pack, 'minified'), ['public/app.min.js']);
      assert.ok(excludedAs(pack, 'generated').includes('src/__generated__/client.ts'));
      assert.deepStrictEqual(excludedAs(pack, 'test'), ['src/modules/users/users.service.test.ts']);
      assert.deepStrictEqual(excludedAs(pack, 'environment-file'), ['.env.example']);
      assert.deepStrictEqual(excludedAs(pack, 'sads-output').sort(), ['SADS_PROJECT.md', 'src/modules/users/SADS_PROJECT.md']);
      assert.ok(excludedAs(pack, 'low-value').includes('CHANGELOG.md'));
      for (const p of selectedPaths(pack)) {
        assert.ok(!p.startsWith('.sads/') && !/SADS_PROJECT\.md$/i.test(p) && !p.startsWith('dist/'), p);
      }
    });

    test('ignored and sensitive files are never listed, only counted by the scanner', () => {
      const all = JSON.stringify(pack);
      assert.ok(!all.includes('notes-private.md'));
      assert.ok(!/"\.env"/.test(all) && !all.includes('real:secret'));
      assert.ok(!all.includes(SADS_OUTPUT_DIRECTORY + '/'), '.sads is excluded by the scanner');
      const skipped = Object.fromEntries(pack.scan.skipped.map((s) => [s.reason, s.count]));
      assert.ok(skipped.gitignored >= 1 && skipped.sensitive >= 1 && skipped['excluded-directory'] >= 2, JSON.stringify(skipped));
    });

    test('redacts secrets and connection strings but keeps names and references', () => {
      const excerpt = pack.excerpts.find((e) => e.path === 'src/config/database.ts');
      assert.ok(excerpt, 'config file selected');
      assert.ok(excerpt.content.includes('[REDACTED:connection-string]'));
      assert.ok(excerpt.content.includes('[REDACTED:google-api-key]'));
      assert.ok(excerpt.content.includes("password = '[REDACTED:secret-assignment]'"));
      assert.ok(excerpt.content.includes('process.env.DATABASE_URL'), 'references stay');
      assert.strictEqual(excerpt.redactions, 3);
      const all = JSON.stringify(pack);
      for (const secret of [FAKE_DB_PASSWORD, FAKE_GOOGLE_KEY, 'hunter2hunter2', 'db.internal']) {
        assert.ok(!all.includes(secret), secret);
      }
      assert.ok(pack.audit.redactions.total >= 3);
    });

    test('a file containing a private key is excluded entirely', () => {
      assert.deepStrictEqual(excludedAs(pack, 'private-key'), ['src/certs/embedded.ts']);
      assert.ok(!pack.excerpts.some((e) => e.path === 'src/certs/embedded.ts'));
      assert.ok(!JSON.stringify(pack).includes('MIIBVwIBADAN'));
    });

    test('excerpt line ranges match the file and hashes match the content', async () => {
      for (const e of pack.excerpts.filter((x) => x.redactions === 0)) {
        const text = await fs.readFile(path.join(root, e.path), 'utf8');
        assert.strictEqual(e.content, splitLines(text).slice(e.startLine - 1, e.endLine).join('\n'), e.id);
        assert.strictEqual(pack.audit.filesRead.find((f) => f.path === e.path)!.bytesRead, Buffer.byteLength(text));
      }
      const ids = pack.excerpts.map((e) => e.id);
      assert.deepStrictEqual(ids, ids.map((_, i) => `E${i + 1}`));
      for (const c of pack.candidates.filter((x) => x.selected)) {
        assert.ok(c.excerptIds.length > 0 && c.excludedReason === null, c.path);
      }
    });

    test('preparation is deterministic: same input, same IDs and digest', async () => {
      const analysis = await analysisService().analyze(root);
      const once = await prepareContextPack({ project: PROJECT, analysis, limits: { ...DEFAULT_CONTEXT_LIMITS }, ...FIXED });
      const twice = await prepareContextPack({ project: PROJECT, analysis, limits: { ...DEFAULT_CONTEXT_LIMITS }, ...FIXED });
      assert.strictEqual(twice.integrity.digest, once.integrity.digest);
      const again = await prepare(root);
      assert.deepStrictEqual(again.excerpts.map((e) => [e.id, e.path, e.startLine, e.endLine]), pack.excerpts.map((e) => [e.id, e.path, e.startLine, e.endLine]));
    });

    test('tests can be included by setting', async () => {
      const withTests = await prepare(root, { includeTests: true });
      assert.ok(!excludedAs(withTests, 'test').length);
      assert.ok(withTests.candidates.some((c) => c.path === 'src/modules/users/users.service.test.ts'));
    });
  });

  suite('frozen context pack', () => {
    test('is deeply immutable, verifiable and only serves its own excerpts', async () => {
      const pack = await prepare(await temp(FULL_PROJECT));
      assert.ok(Object.isFrozen(pack) && Object.isFrozen(pack.excerpts) && Object.isFrozen(pack.excerpts[0]) && Object.isFrozen(pack.budget.limits));
      assert.throws(() => {
        (pack.excerpts as unknown as unknown[]).push({});
      }, TypeError);
      assert.throws(() => {
        (pack.excerpts[0] as { content: string }).content = 'changed';
      }, TypeError);

      const tampered = JSON.parse(JSON.stringify(pack)) as ContextPack;
      tampered.excerpts[0].content += '\nextra';
      const result = verifyContextPack(tampered);
      assert.ok(!result.ok);
      assert.ok(result.problems.some((p) => /hash|digest|usedCharacters/.test(p)), result.problems.join('; '));

      const added = JSON.parse(JSON.stringify(pack)) as ContextPack;
      added.excerpts.push({ ...added.excerpts[0], id: 'E999', path: 'src/unlisted.ts' });
      assert.ok(!verifyContextPack(added).ok, 'a file outside the pack cannot be added');

      assert.strictEqual(excerptsFromPack(pack, ['E1'])[0].id, 'E1');
      assert.throws(() => excerptsFromPack(pack, ['E999']), /not part of the prepared context/);
    });
  });

  suite('coverage and limits', () => {
    test('covers every module before taking second files', async () => {
      const features = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
      const pack = await prepare(await temp(backend(features, 25)), { maxTotalCharacters: 4_000, maxCharactersPerStage: 4_000, maxCharactersPerFile: 700 });
      assertWithinLimits(pack);
      const featureModules = features.map((f) => `.::src/modules/${f}`);
      const counts = new Map(featureModules.map((m) => [m, pack.candidates.filter((c) => c.selected && c.moduleId === m).length]));
      for (const [m, count] of counts) {
        assert.ok(count >= 1, `${m} is represented`);
      }
      assert.ok(Math.max(...counts.values()) <= 2, JSON.stringify([...counts]));
      assert.ok(pack.budget.limitReached);
      assert.ok(pack.audit.exclusionCounts.some((x) => x.reason === 'total-budget' || x.reason === 'stage-budget'));
    });

    test('takes at most five files per module', async () => {
      const files: Record<string, string> = { ...backend(['big']) };
      for (let i = 0; i < 8; i++) {
        files[`src/modules/big/helper${i}.service.ts`] = `import { prisma } from '../../db/prisma.js';\nexport const helper${i} = () => prisma.big.findMany();\n`;
      }
      const pack = await prepare(await temp(files));
      assert.ok(pack.candidates.filter((c) => c.selected && c.moduleId === '.::src/modules/big').length <= 5);
      assert.ok(pack.audit.exclusionCounts.some((x) => x.reason === 'per-module-limit'));
    });

    test('large files contribute bounded windows around analysed lines', async () => {
      const filler = Array.from({ length: 300 }, (_, i) => `// filler line ${i} with some explanatory text to take up room in the file`);
      const long = 'x'.repeat(900);
      const routesFile = [
        "import { Router } from 'express';",
        "import * as controller from './users.controller.js';",
        'export const usersRoutes = Router();',
        ...filler,
        `const banner = '${long}';`,
        "usersRoutes.get('/', controller.list);",
        "usersRoutes.post('/', controller.create);",
      ].join('\n');
      const files = { ...backend(['users']), 'src/modules/users/users.routes.ts': routesFile };
      const pack = await prepare(await temp(files), { maxCharactersPerFile: 3_000 });
      assertWithinLimits(pack);
      const excerpts = pack.excerpts.filter((e) => e.path === 'src/modules/users/users.routes.ts');
      assert.ok(excerpts.length >= 2, 'head and anchor windows');
      assert.ok(excerpts.every((e) => !e.wholeFile && e.totalLines === 306));
      assert.strictEqual(excerpts[0].startLine, 1);
      const routeLine = 305;
      assert.ok(excerpts.some((e) => e.startLine <= routeLine && e.endLine >= routeLine), 'window around the route registration');
      assert.ok(excerpts.some((e) => e.truncatedLines === 1 && e.content.includes('…[line shortened]')));
      assert.ok(pack.audit.truncatedFiles >= 1);
    });

    test('per-stage and total limits are never exceeded on a larger project', async () => {
      const features = Array.from({ length: 12 }, (_, i) => `feature${i}`);
      const pack = await prepare(await temp(backend(features, 40)), { maxCharactersPerStage: 9_000, maxTotalCharacters: 20_000, maxCharactersPerFile: 1_500 });
      assertWithinLimits(pack);
      assert.ok(pack.budget.usedCharacters > 10_000, 'budget is used');
      assert.strictEqual(pack.budget.estimatedTokens, Math.ceil(pack.budget.usedCharacters / 4));
    });
  });

  suite('reading safety', () => {
    test('files changed, deleted or swapped for a symlink after the scan are left out', async () => {
      const root = await temp(FULL_PROJECT);
      const outside = await temp({ 'secret.ts': `export const s = '${UNIQUE_SOURCE_MARKER}';` });
      const analysis = await analysisService().analyze(root);
      await fs.appendFile(path.join(root, 'src/app.ts'), '\n// edited after scan\n');
      await fs.rm(path.join(root, 'docs/architecture.md'));
      await fs.rm(path.join(root, 'src/db'), { recursive: true });
      await fs.mkdir(path.join(outside, 'db'));
      await fs.writeFile(path.join(outside, 'db/prisma.ts'), "import { PrismaClient } from '@prisma/client';\nexport const prisma = new PrismaClient();\n");
      await fs.symlink(path.join(outside, 'db'), path.join(root, 'src/db'));
      const pack = await prepareContextPack({ project: PROJECT, analysis, limits: { ...DEFAULT_CONTEXT_LIMITS }, ...FIXED });
      assert.deepStrictEqual(excludedAs(pack, 'changed-since-scan'), ['src/app.ts']);
      assert.deepStrictEqual(excludedAs(pack, 'unreadable'), ['docs/architecture.md']);
      assert.deepStrictEqual(excludedAs(pack, 'outside-project'), ['src/db/prisma.ts']);
      assertWithinLimits(pack);
    });

    test('the safe reader refuses binary, oversized-on-disk and non-allow-listed files', async () => {
      const root = await temp({ 'a.ts': 'ok\u0000binary', 'b.ts': 'fine\n', 'c.bin': 'data' });
      const entry = (name: string, size: number) => ({ path: name, name, extension: path.extname(name), sizeBytes: size, oversized: false });
      assert.deepStrictEqual(await readScannedFile(root, entry('a.ts', 10), 1024), { ok: false, reason: 'binary' });
      assert.strictEqual((await readScannedFile(root, entry('b.ts', 5), 1024)).ok, true);
      assert.deepStrictEqual(await readScannedFile(root, entry('b.ts', 4), 1024), { ok: false, reason: 'changed-since-scan' });
      assert.deepStrictEqual(await readScannedFile(root, entry('b.ts', 5), 2), { ok: false, reason: 'unreadable' }, 'larger than the read cap');
      assert.deepStrictEqual(await readScannedFile(root, entry('c.bin', 4), 1024), { ok: false, reason: 'unreadable' });
      assert.deepStrictEqual(await readScannedFile(root, entry('missing.ts', 4), 1024), { ok: false, reason: 'unreadable' });
    });

    test('cancellation stops preparation', async () => {
      const root = await temp(FULL_PROJECT);
      const analysis = await analysisService().analyze(root);
      const token = { isCancellationRequested: true };
      await assert.rejects(prepareContextPack({ project: PROJECT, analysis, limits: { ...DEFAULT_CONTEXT_LIMITS }, cancellation: token }), ContextCancelledError);
      const later = { isCancellationRequested: false };
      let reads = 0;
      await assert.rejects(
        prepareContextPack({
          project: PROJECT,
          analysis,
          limits: { ...DEFAULT_CONTEXT_LIMITS },
          cancellation: later,
          readFile: async (r, f, m) => {
            reads++;
            later.isCancellationRequested = true;
            return readScannedFile(r, f, m);
          },
        }),
        ContextCancelledError,
      );
      assert.strictEqual(reads, 1, 'no further files are read after cancellation');
    });
  });

  suite('project shapes', () => {
    test('a project without documentation or architecture modules still gets a pack', async () => {
      const pack = await prepare(await temp({ 'index.js': "console.log('hello');\nmodule.exports = { greet: () => 'hi' };\n", 'lib/util.js': 'module.exports.add = (a, b) => a + b;\n' }));
      assertWithinLimits(pack);
      assert.ok(pack.warnings.some((w) => /No README/.test(w)));
      assert.ok(pack.excerpts.length >= 1);
    });

    test('an incomplete architecture report falls back to scanner information', async () => {
      const root = await temp(FULL_PROJECT);
      const full = await analysisService().analyze(root);
      const architecture = { ...full.architecture, modules: [], layers: [], entryPoints: [], hubs: [], graph: { ...full.architecture.graph, files: [], moduleEdges: [] } };
      const pack = await prepareContextPack({ project: PROJECT, analysis: { ...full, architecture } as ProjectAnalysis, limits: { ...DEFAULT_CONTEXT_LIMITS }, ...FIXED });
      assertWithinLimits(pack);
      assert.ok(pack.warnings.some((w) => /found no modules/.test(w)));
      assert.ok(selectedPaths(pack).includes('README.md') && selectedPaths(pack).includes('package.json'));
      assert.ok(pack.excerpts.every((e) => e.moduleId === null));
    });

    test('a monorepo gets anchors and modules from every package', async () => {
      const api = backend(['users']);
      const files: Record<string, string> = {
        'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }),
        'README.md': '# Monorepo\n\nWeb app and API.\n',
        'packages/web/package.json': JSON.stringify({ name: 'web', dependencies: { react: '^18.0.0', 'react-dom': '^18.0.0' }, devDependencies: { vite: '^5.0.0' } }),
        'packages/web/README.md': '# Web\n',
        'packages/web/index.html': '<div id="root"></div><script type="module" src="/src/main.tsx"></script>',
        'packages/web/src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport { App } from './App';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
        'packages/web/src/App.tsx': "import { Home } from './pages/Home';\nexport function App() {\n  return <Home />;\n}\n",
        'packages/web/src/pages/Home.tsx': "import { useUsers } from '../hooks/useUsers';\nexport function Home() {\n  const users = useUsers();\n  return <ul>{users.map((u) => <li key={u}>{u}</li>)}</ul>;\n}\n",
        'packages/web/src/hooks/useUsers.ts': "import { useEffect, useState } from 'react';\nimport { fetchUsers } from '../api/client';\nexport function useUsers() {\n  const [users, setUsers] = useState<string[]>([]);\n  useEffect(() => { void fetchUsers().then(setUsers); }, []);\n  return users;\n}\n",
        'packages/web/src/api/client.ts': "export async function fetchUsers(): Promise<string[]> {\n  const res = await fetch('/api/users');\n  return res.json();\n}\n",
      };
      for (const [file, content] of Object.entries(api)) {
        files[`packages/api/${file}`] = content;
      }
      const pack = await prepare(await temp(files));
      assertWithinLimits(pack);
      const selected = selectedPaths(pack);
      for (const p of ['README.md', 'packages/web/README.md', 'packages/web/package.json', 'packages/api/package.json', 'packages/web/src/main.tsx', 'packages/api/src/server.ts']) {
        assert.ok(selected.includes(p), `${p} in ${selected.join(', ')}`);
      }
      const modules = new Set(pack.excerpts.map((e) => e.moduleId).filter(Boolean));
      assert.ok([...modules].some((m) => m!.startsWith('packages/web::')) && [...modules].some((m) => m!.startsWith('packages/api::')), [...modules].join(', '));
      assert.ok(pack.project.subprojects.length >= 3);
    });
  });

  suite('analysis service', () => {
    test('reuses cached results only when safe', async () => {
      const root = await temp(FULL_PROJECT);
      let scans = 0;
      let clock = 0;
      let settings: { extraExcludedDirectories?: string[] } = {};
      const seen: Array<string[] | undefined> = [];
      const service = new ProjectAnalysisService({
        readScanSettings: () => settings,
        readArchitectureSettings: () => undefined,
        now: () => clock,
        maxAgeMs: 1_000,
        engines: {
          scanProject: async (r, o) => {
            scans++;
            seen.push(o?.extraExcludedDirectories);
            return realScanProject(r, o);
          },
        },
      });
      assert.strictEqual((await service.analyze(root)).reused, false);
      assert.strictEqual((await service.analyze(root)).reused, true);
      assert.strictEqual(scans, 1);
      assert.deepStrictEqual(seen[0], ['.sads'], '.sads is excluded through the scanner option');
      await service.analyze(root, { refresh: true });
      assert.strictEqual(scans, 2);
      service.invalidate();
      await service.analyze(root);
      assert.strictEqual(scans, 3);
      clock = 2_000;
      await service.analyze(root);
      assert.strictEqual(scans, 4, 'expired');
      settings = { extraExcludedDirectories: ['tmp'] };
      await service.analyze(root);
      assert.strictEqual(scans, 5, 'settings changed');
      assert.deepStrictEqual(seen[4], ['tmp', '.sads']);
    });
  });

  suite('settings', () => {
    test('defaults, clamping and consistency', () => {
      assert.deepStrictEqual(readContextLimits(() => undefined), {
        limits: { maxCharactersPerStage: 80_000, maxTotalCharacters: 400_000, maxCharactersPerFile: 8_000, includeTests: false, maxAiRequests: 12 },
        warnings: [],
      });
      const values: Record<string, unknown> = { maxCharactersPerStage: 50, maxTotalCharacters: 'lots', includeTests: 'yes', maxCharactersPerFile: 30_000, maxAiRequests: 99 };
      const { limits, warnings } = readContextLimits((k) => values[k]);
      assert.strictEqual(limits.maxCharactersPerStage, 5_000);
      assert.strictEqual(limits.maxTotalCharacters, 400_000);
      assert.strictEqual(limits.includeTests, false);
      assert.strictEqual(limits.maxCharactersPerFile, 5_000, 'never above the stage limit');
      assert.strictEqual(limits.maxAiRequests, 50);
      assert.strictEqual(warnings.length, 5);
    });

    test('package.json declares the settings with the same defaults', async () => {
      const pkg = JSON.parse(await fs.readFile(path.join(__dirname, '../../package.json'), 'utf8'));
      const props = pkg.contributes.configuration.properties;
      for (const bounds of Object.values(CONTEXT_SETTING_BOUNDS)) {
        const p = props[`sads.understanding.${bounds.key}`];
        assert.deepStrictEqual([p.default, p.minimum, p.maximum], [bounds.default, bounds.min, bounds.max], bounds.key);
      }
      assert.strictEqual(props['sads.understanding.includeTests'].default, false);
      assert.ok(pkg.contributes.commands.some((c: { command: string; title: string }) => c.command === 'sads-agent.understanding.previewContext' && c.title === 'SADS: Preview Understanding Context'));
    });
  });

  suite('redaction', () => {
    const redact = (text: string, file = 'src/x.ts') => redactSource(text, file);

    test('redacts each supported secret format and keeps line count', () => {
      const cases: Array<[string, string]> = [
        ['const db = "mongodb+srv://user:pw@cluster0.example.net/app";', 'connection-string'],
        ['redis://localhost:6379', 'connection-string'],
        ['fetch("https://bob:hunter22@api.example.com/x")', 'url-credentials'],
        [`key: ${FAKE_GOOGLE_KEY}`, 'google-api-key'],
        ['const k = "sk-' + 'a'.repeat(30) + '"', 'openai-style-key'],
        ['AKIA' + 'B'.repeat(16), 'aws-access-key'],
        ['ghp_' + 'c'.repeat(36), 'github-token'],
        ['xoxb-' + '1'.repeat(12), 'slack-token'],
        ['sk_live_' + 'd'.repeat(24), 'stripe-key'],
        ['eyJ' + 'a'.repeat(10) + '.eyJ' + 'b'.repeat(10) + '.' + 'c'.repeat(10), 'jwt'],
        ['Authorization: Bearer ' + 'e'.repeat(24), 'bearer-token'],
        ["const clientSecret = 'abcd1234efgh';", 'secret-assignment'],
      ];
      for (const [input, kind] of cases) {
        const result = redact(`line one\n${input}\nline three`);
        assert.strictEqual(result.byKind[kind as keyof typeof result.byKind], 1, `${kind}: ${result.text}`);
        assert.ok(result.text.includes(`[REDACTED:${kind}]`), kind);
        assert.strictEqual(result.text.split('\n').length, 3, kind);
        assert.strictEqual(result.excluded, null);
      }
    });

    test('config-style files also redact unquoted values', () => {
      const yaml = redact('services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: s3cr3tValue\n      API_TOKEN=abc123xyz\n', 'docker-compose.yml');
      assert.ok(!yaml.text.includes('s3cr3tValue') && !yaml.text.includes('abc123xyz'), yaml.text);
      const code = redact('const password = getPassword();\n', 'src/a.ts');
      assert.strictEqual(code.total, 0, 'code references are not values');
    });

    test('does not redact references, placeholders, prose or versions', () => {
      const text = [
        'const secret = process.env.JWT_SECRET;',
        "const token = '${TOKEN}';",
        "apiKey: 'your-api-key',",
        '"jsonwebtoken": "^9.0.0",',
        "label: isVisible ? 'Hide password' : 'Show password',",
        "const passwordField = 'password';",
        'model User { password String }',
      ].join('\n');
      const result = redact(text);
      assert.strictEqual(result.total, 0, result.text);
      assert.strictEqual(result.text, text);
    });

    test('private keys and extensive secrets exclude the whole file', () => {
      assert.strictEqual(redact(`const a = 1;\n${PRIVATE_KEY_BLOCK}\n`).excluded, 'private-key');
      assert.strictEqual(redact('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n').excluded, 'private-key');
      assert.strictEqual(redact('-----BEGIN RSA PRIVATE KEY-----\nabc\n').excluded, 'private-key');
      assert.strictEqual(redact('-----BEGIN PUBLIC KEY-----\nabc\n').excluded, null);
      const many = Array.from({ length: 30 }, (_, i) => `const token${i} = "tok${i}abcdefgh";`).join('\n');
      assert.strictEqual(redact(many).excluded, 'extensive-secrets');
      const dense = ['Z', 'Y', 'X', 'W', 'V'].map((c) => `"${'AKIA' + c.repeat(16)}"`).join(' ');
      assert.strictEqual(redact(dense).excluded, 'extensive-secrets');
      assert.strictEqual(redact(dense.split(' ').slice(0, 4).join(' ')).excluded, null, 'a few secrets are redacted, not dropped');
    });
  });

  suite('excerpt windows', () => {
    test('small files are whole; documentation keeps its beginning', () => {
      assert.deepStrictEqual(extractWindows('a\nb\n', 'source', [], 100), { windows: [{ startLine: 1, endLine: 2, content: 'a\nb', truncatedLines: 0 }], totalLines: 2, wholeFile: true });
      const doc = Array.from({ length: 100 }, (_, i) => `Paragraph ${i} of the documentation.`).join('\n');
      const result = extractWindows(doc, 'documentation', [], 500);
      assert.strictEqual(result.windows.length, 1);
      assert.strictEqual(result.windows[0].startLine, 1);
      assert.ok(result.windows[0].content.length <= 500);
      assert.strictEqual(result.wholeFile, false);
    });

    test('code windows respect the budget and include anchors', () => {
      const lines = Array.from({ length: 200 }, (_, i) => (i === 149 ? "router.get('/x', handler);" : `const v${i} = ${i};`));
      const result = extractWindows(lines.join('\n'), 'source', [150], 1_200);
      const total = result.windows.reduce((s, w) => s + w.content.length, 0);
      assert.ok(total <= 1_200, String(total));
      assert.ok(result.windows.some((w) => w.startLine <= 150 && w.endLine >= 150));
      assert.ok(result.windows.length <= 6);
      for (const w of result.windows) {
        assert.strictEqual(w.content, lines.slice(w.startLine - 1, w.endLine).join('\n'));
      }
    });
  });

  suite('preview command', () => {
    function fakeUi() {
      const messages: Array<{ kind: string; message: string }> = [];
      const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
      const ui: PreviewUi = {
        showInformationMessage: async (message: string) => (messages.push({ kind: 'info', message }), undefined),
        showWarningMessage: async (message: string) => (messages.push({ kind: 'warning', message }), undefined),
        showErrorMessage: async (message: string) => (messages.push({ kind: 'error', message }), undefined),
        withProgress: (_o, task) => task({ report() {} }, token as never),
      };
      const lines: string[] = [];
      const output = { clear: () => (lines.length = 0), appendLine: (l: string) => lines.push(l), show() {} };
      return { ui, messages, output, text: () => lines.join('\n') };
    }
    const project = (rootPath: string): RegisteredProjectRoot => ({ rootPath, folderName: path.basename(rootPath), folderUri: 'file:///x', projectId: 'proj-1', projectName: 'Shop API', workspaceId: 'ws-1' });

    test('refuses to read anything in an untrusted workspace', async () => {
      const f = fakeUi();
      let resolved = 0;
      let analysed = 0;
      const command = createPreviewContextCommand({
        isTrusted: () => false,
        resolveProject: async () => (resolved++, project('/nowhere')),
        analysis: { analyze: async () => (analysed++, assert.fail('no analysis in an untrusted workspace')) },
        readLimits: () => ({ limits: { ...DEFAULT_CONTEXT_LIMITS }, warnings: [] }),
        ui: f.ui,
        output: f.output,
      });
      assert.strictEqual(await command(), undefined);
      assert.strictEqual(resolved + analysed, 0);
      assert.match(f.messages[0].message, /untrusted workspace/);
    });

    test('shows a local preview without source text, secrets or absolute paths, and makes no network request', async () => {
      const root = await temp(FULL_PROJECT);
      const f = fakeUi();
      const network: string[] = [];
      const originalFetch = globalThis.fetch;
      const originalHttp = http.request;
      const originalHttps = https.request;
      globalThis.fetch = (async (input: unknown) => {
        network.push(`fetch ${String(input)}`);
        throw new Error('network disabled in this test');
      }) as typeof fetch;
      http.request = (...args: unknown[]) => {
        network.push(`http ${String(args[0])}`);
        throw new Error('network disabled in this test');
      };
      https.request = (...args: unknown[]) => {
        network.push(`https ${String(args[0])}`);
        throw new Error('network disabled in this test');
      };
      let pack: ContextPack | undefined;
      try {
        const command = createPreviewContextCommand({
          isTrusted: () => true,
          resolveProject: async () => project(root),
          analysis: analysisService(),
          readLimits: () => ({ limits: { ...DEFAULT_CONTEXT_LIMITS }, warnings: ['sample settings warning'] }),
          ui: f.ui,
          output: f.output,
          homeDir: path.dirname(root),
          now: FIXED.now,
        });
        pack = await command();
      } finally {
        globalThis.fetch = originalFetch;
        http.request = originalHttp;
        https.request = originalHttps;
      }
      assert.deepStrictEqual(network, []);
      assert.ok(pack);
      const text = f.text();
      for (const section of ['Nothing has been sent', 'Files', 'Budget', 'Redaction and truncation', 'Selected files by module', 'Exclusions', 'Warnings', 'sample settings warning']) {
        assert.ok(text.includes(section), section);
      }
      assert.ok(text.includes(`Root:      ${path.basename(root)} (~/${path.basename(root)})`));
      assert.ok(text.includes('[.::src/modules/users]') && text.includes('[project-level files]'));
      assert.match(text, /E\d+: lines \d+-\d+ \(/);
      assert.match(text, /README\.md — readme, score 100/);
      assert.match(text, /private-key: 1 — e\.g\. src\/certs\/embedded\.ts/);
      assert.match(text, /overview\s+[\d,]+ \/ 80,000 chars/);
      assert.ok(!text.includes(UNIQUE_SOURCE_MARKER), 'no source text');
      assert.ok(!text.includes(FAKE_GOOGLE_KEY) && !text.includes(FAKE_DB_PASSWORD));
      assert.ok(!text.includes(root), 'no absolute root path');
      assert.match(f.messages.at(-1)!.message, /Nothing was sent/);
    });

    test('formats an empty selection and reports failures safely', async () => {
      const f = fakeUi();
      const command = createPreviewContextCommand({
        isTrusted: () => true,
        resolveProject: async () => {
          throw new Error('"demo" is not registered with a SADS project yet.');
        },
        analysis: analysisService(),
        readLimits: () => ({ limits: { ...DEFAULT_CONTEXT_LIMITS }, warnings: [] }),
        ui: f.ui,
        output: f.output,
      });
      await command();
      assert.match(f.messages[0].message, /not registered/);
      assert.strictEqual(displayRoot('/opt/projects/demo', '/home/u'), 'demo');
      assert.strictEqual(displayRoot('/home/u/code/demo', '/home/u'), '~/code/demo');
      const pack = await prepare(await temp({ 'notes.bin': 'x' }));
      assert.match(formatContextPreview(pack, 'x'), /Selected files by module\n {2}\(none\)/);
    });
  });

  test('the context engine has no path to an AI provider or the network', async () => {
    const dir = path.join(__dirname, '../../src/understanding/context');
    for (const file of await fs.readdir(dir)) {
      const source = await fs.readFile(path.join(dir, file), 'utf8');
      assert.ok(!/from '\.\.\/\.\.\/ai|from '\.\.\/\.\.\/backend|@google\/genai|from 'node:(http|https|net|tls|dgram)'|\bfetch\(/.test(source), file);
    }
  });
});
