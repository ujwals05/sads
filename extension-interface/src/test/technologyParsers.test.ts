import * as assert from 'assert';

import { parseNpmLockfile, parsePnpmLockfile, parseYarnLockfile } from '../context/technology/lockfiles';
import {
  parseNodeVersionFile,
  parsePackageManagerField,
  parsePackageManifest,
} from '../context/technology/manifest';
import { matchesWorkspace, parsePnpmWorkspace } from '../context/technology/workspaces';

suite('Technology detection parsers', () => {
  suite('npm lockfiles', () => {
    test('reads v3 nested and hoisted entries for workspace members only', () => {
      const index = parseNpmLockfile(
        'package-lock.json',
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': {},
            'packages/a': { name: 'a' },
            'packages/a/node_modules/react': { version: '17.0.2' },
            'node_modules/react': { version: '18.2.0' },
            'node_modules/a': { resolved: 'packages/a', link: true },
            'node_modules/weird': { version: 'github:x/y' },
          },
        }),
      );
      assert.ok(index);
      assert.strictEqual(index.resolve('', 'react', '^18'), '18.2.0');
      assert.strictEqual(index.resolve('packages/a', 'react', '^17'), '17.0.2');
      assert.strictEqual(index.resolve('packages/b', 'react', '^18'), null, 'not part of the lockfile');
      assert.strictEqual(index.resolve('', 'a', '*'), null, 'workspace links have no version');
      assert.strictEqual(index.resolve('', 'weird', '*'), null, 'non-semver versions are ignored');
      assert.ok(index.covers('packages/a'));
      assert.ok(!index.covers('packages/b'));
    });

    test('reads v1 root dependencies and rejects junk', () => {
      const index = parseNpmLockfile('package-lock.json', JSON.stringify({ lockfileVersion: 1, dependencies: { vite: { version: '4.5.0' } } }));
      assert.strictEqual(index?.resolve('', 'vite', '^4'), '4.5.0');
      assert.strictEqual(parseNpmLockfile('x', '{'), null);
      assert.strictEqual(parseNpmLockfile('x', '[]'), null);
      assert.strictEqual(parseNpmLockfile('x', '{"lockfileVersion":3}'), null);
    });
  });

  suite('yarn lockfiles', () => {
    test('reads classic and Berry formats', () => {
      const classic = parseYarnLockfile(
        'yarn.lock',
        '# yarn lockfile v1\n\n"@babel/core@^7.0.0", "@babel/core@^7.12.3":\n  version "7.24.0"\n  resolved "https://r"\n\nreact@^18.2.0:\n  version "18.2.0"\n',
      );
      assert.strictEqual(classic?.resolve('', '@babel/core', '^7.12.3'), '7.24.0');
      assert.strictEqual(classic?.resolve('', 'react', '^18.2.0'), '18.2.0');
      assert.strictEqual(classic?.resolve('', 'react', '^17.0.0'), null);

      const berry = parseYarnLockfile(
        'yarn.lock',
        '__metadata:\n  version: 8\n\n"react@npm:^18.2.0":\n  version: 18.3.1\n  resolution: "react@npm:18.3.1"\n',
      );
      assert.strictEqual(berry?.resolve('', 'react', '^18.2.0'), '18.3.1');
      assert.strictEqual(parseYarnLockfile('yarn.lock', ''), null);
    });
  });

  suite('pnpm lockfiles', () => {
    test('reads v6 single-project layout with peer suffixes', () => {
      const index = parsePnpmLockfile(
        'pnpm-lock.yaml',
        "lockfileVersion: '6.0'\n\ndependencies:\n  react-dom:\n    specifier: ^18.2.0\n    version: 18.2.0(react@18.2.0)\n\ndevDependencies:\n  '@types/node':\n    specifier: ^20.0.0\n    version: 20.11.5\n  local:\n    specifier: workspace:*\n    version: link:../local\n\npackages:\n\n  /react@18.2.0:\n    resolution: {integrity: sha512-x}\n",
      );
      assert.strictEqual(index?.resolve('', 'react-dom', '^18.2.0'), '18.2.0');
      assert.strictEqual(index?.resolve('', '@types/node', '^20.0.0'), '20.11.5');
      assert.strictEqual(index?.resolve('', 'local', 'workspace:*'), null);
      assert.strictEqual(index?.resolve('', 'react', '^18.2.0'), null, 'transitive packages are not direct deps');
      assert.ok(!index?.covers('packages/x'));
    });

    test('reads v5 importers with underscore peer suffixes', () => {
      const index = parsePnpmLockfile(
        'pnpm-lock.yaml',
        'lockfileVersion: 5.4\n\nimporters:\n\n  .:\n    specifiers:\n      typescript: ^4.9.0\n    devDependencies:\n      typescript: 4.9.5\n\n  apps/web:\n    specifiers:\n      react: ^18.0.0\n    dependencies:\n      react: 18.2.0_xyz\n',
      );
      assert.strictEqual(index?.resolve('', 'typescript', '^4.9.0'), '4.9.5');
      assert.strictEqual(index?.resolve('apps/web', 'react', '^18.0.0'), '18.2.0');
      assert.ok(index?.covers('apps/web'));
      assert.strictEqual(parsePnpmLockfile('pnpm-lock.yaml', 'lockfileVersion: 9\n'), null);
    });
  });

  suite('manifests', () => {
    test('validates fields individually', () => {
      const result = parsePackageManifest(
        JSON.stringify({
          name: ' app ',
          dependencies: { react: '^18', bad: 1 },
          workspaces: { packages: ['packages/*', 3] },
          engines: { node: '>=18' },
          bin: 'cli.js',
        }),
      );
      assert.ok(result.ok);
      assert.strictEqual(result.manifest.name, 'app');
      assert.deepStrictEqual(result.manifest.dependencies, { dependencies: { react: '^18' } });
      assert.deepStrictEqual(result.manifest.workspaces, ['packages/*']);
      assert.strictEqual(result.manifest.hasBin, true);
      assert.deepStrictEqual(parsePackageManifest('nope'), { ok: false, error: 'is not valid JSON' });
    });

    test('parses packageManager and Node version files strictly', () => {
      assert.deepStrictEqual(parsePackageManagerField('pnpm@9.1.0+sha512.abc'), { manager: 'pnpm', version: '9.1.0' });
      assert.deepStrictEqual(parsePackageManagerField('yarn@4.1.0'), { manager: 'yarn', version: '4.1.0' });
      assert.strictEqual(parsePackageManagerField('cargo@1.0.0'), null);
      assert.strictEqual(parseNodeVersionFile('v20.11.1\n'), 'v20.11.1');
      assert.strictEqual(parseNodeVersionFile('lts/iron'), 'lts/iron');
      assert.strictEqual(parseNodeVersionFile('export TOKEN=abc'), null);
    });
  });

  suite('workspaces', () => {
    test('matches workspace globs and pnpm-workspace.yaml', () => {
      assert.ok(matchesWorkspace(['packages/*'], 'packages/web'));
      assert.ok(!matchesWorkspace(['packages/*'], 'packages/web/nested'));
      assert.ok(matchesWorkspace(['apps/**'], 'apps/a/b'));
      assert.ok(matchesWorkspace(['./tools/cli'], 'tools/cli'));
      assert.ok(!matchesWorkspace(['packages/*', '!packages/legacy'], 'packages/legacy'));
      assert.deepStrictEqual(
        parsePnpmWorkspace("packages:\n  - 'packages/*'\n  - \"apps/*\" # apps\n  - '!**/test/**'\ncatalog:\n  react: ^18\n"),
        ['packages/*', 'apps/*', '!**/test/**'],
      );
    });
  });
});
