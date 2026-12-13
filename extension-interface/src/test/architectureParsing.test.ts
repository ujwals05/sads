import * as assert from 'assert';

import { htmlModuleScripts } from '../context/architecture/entryPoints';
import { cyclicComponents, reachable, representativeCycle } from '../context/architecture/graph';
import { analyzeSource } from '../context/architecture/sourceAnalysis';
import { tokenize } from '../context/architecture/tokenizer';

const imports = (code: string, ext = '.ts') =>
  analyzeSource(code, ext).imports.map((i) => [i.kind, i.specifier]);

suite('Architecture source parsing', () => {
  suite('imports', () => {
    test('recognises static, type-only, side-effect, require and import-equals forms', () => {
      const code = [
        "import fs from 'node:fs';",
        "import { a, type B } from './a';",
        "import type { C } from './c';",
        "import * as ns from \"./ns\";",
        "import './polyfill';",
        "import def, { x as y } from '../x.js';",
        "import\n  {\n    multi,\n    line,\n  }\n  from './multi';",
        "const cjs = require('./legacy');",
        "import eq = require('./eq');",
        "import type from './typeNamedDefault';",
      ].join('\n');
      assert.deepStrictEqual(imports(code), [
        ['static', 'node:fs'],
        ['static', './a'],
        ['type-only', './c'],
        ['static', './ns'],
        ['side-effect', './polyfill'],
        ['static', '../x.js'],
        ['static', './multi'],
        ['require', './legacy'],
        ['import-equals', './eq'],
        ['static', './typeNamedDefault'],
      ]);
    });

    test('records re-exports and their exported names', () => {
      const result = analyzeSource(
        "export * from './all';\nexport * as utils from './utils';\nexport { a, b as c } from './ab';\nexport type { T } from './types';\nexport { local };",
        '.ts',
      );
      assert.deepStrictEqual(
        result.imports.map((i) => [i.kind, i.specifier]),
        [['re-export', './all'], ['re-export', './utils'], ['re-export', './ab'], ['type-only', './types']],
      );
      assert.deepStrictEqual(
        result.exports.map((e) => [e.name, e.kind, e.typeOnly]),
        [['*', 'reexport', false], ['utils', 'reexport', false], ['a', 'reexport', false], ['c', 'reexport', false], ['T', 'reexport', true], ['local', 'named', false]],
      );
    });

    test('recognises literal dynamic imports and flags computed ones', () => {
      assert.deepStrictEqual(
        imports("const a = await import('./lazy');\nconst b = import(`./static-template`);\nconst c = import(`./plugins/${name}`);\nconst d = import(path);\nconsole.log(import.meta.url);"),
        [['dynamic', './lazy'], ['dynamic', './static-template'], ['dynamic', null], ['dynamic', null]],
      );
    });

    test('ignores import-like text in comments, strings, templates and regexes', () => {
      const code = [
        "// import nope from './commented';",
        "/* import nope2 from './block'; */",
        "const s = \"import x from './in-string'\";",
        'const t = `require("./in-template")`;',
        "const r = /import x from '.\\/in-regex'/;",
        "foo.import('./member');",
        "obj.require('./member2');",
        "import real from './real';",
      ].join('\n');
      assert.deepStrictEqual(imports(code), [['static', './real']]);
    });
  });

  suite('exports', () => {
    test('collects declaration exports with kinds', () => {
      const result = analyzeSource(
        [
          'export function f() {}',
          'export async function g() {}',
          'export class K {}',
          'export abstract class A {}',
          'export const c = 1, d = 2;',
          'export interface I {}',
          'export type T = string;',
          'export enum E { X }',
          'export default function Main() {}',
          'module.exports = {};',
          'exports.legacy = 1;',
        ].join('\n'),
        '.ts',
      );
      assert.deepStrictEqual(
        result.exports.map((e) => [e.name, e.kind]),
        [
          ['f', 'function'], ['g', 'function'], ['K', 'class'], ['A', 'class'], ['c', 'const'], ['I', 'interface'],
          ['T', 'type'], ['E', 'enum'], ['Main', 'default'], ['module.exports', 'commonjs'], ['legacy', 'commonjs'],
        ],
      );
    });
  });

  suite('tokenizer robustness', () => {
    test('handles regexes and nested templates inside template expressions', () => {
      // Regression: "//" inside a regex in ${...} must not start a comment.
      const code = "const label = `${url ? ` (${url.replace(/^https:\\/\\//, '')})` : ''}`;\nimport after from './after';";
      const result = analyzeSource(code, '.tsx');
      assert.deepStrictEqual(result.problems, []);
      assert.deepStrictEqual(result.imports.map((i) => i.specifier), ['./after']);
    });

    test('survives JSX text with apostrophes and closing tags', () => {
      const code = [
        "import React from 'react';",
        'export function Note() {',
        "  return <p>Don't panic, it's fine</p>;",
        '}',
        "import { later } from './later';",
      ].join('\n');
      const result = analyzeSource(code, '.tsx');
      assert.deepStrictEqual(result.imports.map((i) => i.specifier), ['react', './later']);
      assert.ok(result.signals.jsxElements >= 1);
    });

    test('reports unterminated constructs without throwing and keeps earlier imports', () => {
      const result = analyzeSource("import { a } from './a';\nexport const t = `never closed ${a}", '.ts');
      assert.deepStrictEqual(result.imports.map((i) => i.specifier), ['./a']);
      assert.ok(result.problems.some((p) => /unterminated template/.test(p)));

      const comment = analyzeSource("import b from './b';\n/* open comment", '.ts');
      assert.ok(comment.problems.some((p) => /unterminated block comment/.test(p)));

      assert.doesNotThrow(() => analyzeSource('<<<>>> ))) ((( `${ { ` " \' /', '.js'));
    });

    test('tracks line numbers across multi-line constructs', () => {
      const { tokens } = tokenize('const a = `x\ny`;\n/* a\nb */\nfoo');
      assert.strictEqual(tokens.find((t) => t.value === 'foo')?.line, 5);
    });

    test('enforces a token limit', () => {
      const result = tokenize('a '.repeat(100), 10);
      assert.strictEqual(result.tokens.length, 10);
      assert.ok(result.problems.some((p) => /token limit/.test(p)));
    });
  });

  suite('content signals', () => {
    test('distinguishes route registrations from HTTP client calls', () => {
      const server = analyzeSource(
        "import { Router } from 'express';\nconst router = Router();\nrouter.get('/users', auth, list);\nrouter.post('/users', async (req, res) => res.json({}));",
        '.ts',
      ).signals;
      assert.strictEqual(server.routeRegistrations, 2);
      assert.strictEqual(server.routerCreations, 1);

      const client = analyzeSource(
        "await apiClient.get('/users');\nawait api.post('/users', { name });\nawait http.get('/x', handler);\nawait router.get('/no-handler');",
        '.ts',
      ).signals;
      assert.strictEqual(client.routeRegistrations, 0);
    });

    test('classifies handler signatures, including underscore-prefixed params', () => {
      const s = analyzeSource(
        [
          'export function list(req, res) { res.json([]); }',
          'export function guard(req: Request, res: Response, next: NextFunction) { next(); }',
          'export const onError = (err, _req, res, _next) => { res.status(500).end(); };',
          'if (req, res) { }',
        ].join('\n'),
        '.ts',
      ).signals;
      assert.strictEqual(s.plainHandlers, 1);
      assert.strictEqual(s.middlewareHandlers, 1);
      assert.strictEqual(s.errorHandlers, 1);
      assert.strictEqual(s.nextPassCalls, 1);
      assert.strictEqual(s.responseCalls, 2);
    });

    test('detects data access, database clients, bootstrap and generated headers', () => {
      const s = analyzeSource(
        "// Code generated by a tool. DO NOT EDIT.\nconst prisma = new PrismaClient();\nawait prisma.user.findMany();\nawait this.prisma.project.create({});\nawait prisma.$transaction([]);\ncontext.globalState.get('x');\napp.listen(3000);",
        '.ts',
      );
      assert.strictEqual(s.signals.dataAccessCalls, 3);
      assert.deepStrictEqual(s.signals.dbClientConstructions, ['PrismaClient']);
      assert.strictEqual(s.signals.serverListenLine, 7);
      assert.strictEqual(s.generated, true);
    });
  });

  test('extracts module scripts from index.html', () => {
    const html = '<html>\n<head><script src="https://cdn.example/x.js"></script></head>\n<body>\n<script type="module" src="/src/main.tsx"></script>\n</body></html>';
    assert.deepStrictEqual(htmlModuleScripts(html), [{ src: '/src/main.tsx', line: 4 }]);
  });

  suite('graph algorithms', () => {
    const adjacency = new Map<string, string[]>([
      ['a', ['b']],
      ['b', ['c']],
      ['c', ['a', 'd']],
      ['d', []],
      ['e', ['e']],
      ['f', ['d']],
    ]);

    test('finds strongly connected components with cycles (including self-loops)', () => {
      const components = cyclicComponents(['a', 'b', 'c', 'd', 'e', 'f'], adjacency).sort((x, y) => x[0].localeCompare(y[0]));
      assert.deepStrictEqual(components, [['a', 'b', 'c'], ['e']]);
    });

    test('extracts a concrete representative cycle', () => {
      assert.deepStrictEqual(representativeCycle(['a', 'b', 'c'], adjacency), ['a', 'b', 'c']);
    });

    test('computes bounded reachability', () => {
      assert.deepStrictEqual([...reachable('a', adjacency, 100)].sort(), ['b', 'c', 'd']);
      assert.strictEqual(reachable('a', adjacency, 2).size, 2);
    });

    test('handles deep chains iteratively without stack overflow', () => {
      const chain = new Map<string, string[]>();
      const nodes: string[] = [];
      for (let i = 0; i < 50_000; i++) {
        nodes.push(`n${i}`);
        chain.set(`n${i}`, [`n${i + 1}`]);
      }
      chain.set('n49999', ['n0']);
      const components = cyclicComponents(nodes, chain);
      assert.strictEqual(components.length, 1);
      assert.strictEqual(components[0].length, 50_000);
    });
  });
});
