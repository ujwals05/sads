import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { detectProject, ProjectDetectionError } from '../project/projectDetector';
import { gitConfigWithRemote, makeTempProject, removeTemp } from './helpers';

suite('Local project detection', () => {
  const temps: string[] = [];
  const LOCAL_KEY = 'local:2f1c0f9e-8a4b-4c1d-9e2f-0a1b2c3d4e5f';
  const options = { getLocalIdentityKey: async () => LOCAL_KEY };

  async function detect(files: Record<string, string>, name = 'my-folder') {
    const root = await makeTempProject(files);
    temps.push(root);
    return detectProject({ name, fsPath: root }, options);
  }

  teardown(async () => {
    await Promise.all(temps.splice(0).map(removeTemp));
  });

  test('detects a TypeScript project using pnpm', async () => {
    const project = await detect({
      'package.json': JSON.stringify({ name: '@acme/api', devDependencies: { typescript: '5' } }),
      'tsconfig.json': '{}',
      'pnpm-lock.yaml': 'lockfileVersion: 9',
      '.git/config': gitConfigWithRemote('git@github.com:acme/api.git'),
    });
    assert.strictEqual(project.name, '@acme/api');
    assert.strictEqual(project.ecosystem, 'node');
    assert.strictEqual(project.projectType, 'Node.js');
    assert.strictEqual(project.language, 'TypeScript');
    assert.strictEqual(project.packageManager, 'pnpm');
    assert.deepStrictEqual(project.manifestFiles, ['package.json', 'tsconfig.json']);
    assert.deepStrictEqual(project.lockfiles, ['pnpm-lock.yaml']);
    assert.deepStrictEqual(project.identity, {
      key: 'git:github.com/acme/api',
      source: 'GIT_REMOTE',
      repositoryUrl: 'https://github.com/acme/api',
    });
    assert.deepStrictEqual(project.warnings, []);
  });

  test('detects a JavaScript project with npm and yarn lockfiles', async () => {
    const npm = await detect({ 'package.json': '{"name":"web"}', 'package-lock.json': '{}' });
    assert.strictEqual(npm.language, 'JavaScript');
    assert.strictEqual(npm.packageManager, 'npm');

    const yarn = await detect({ 'package.json': '{"name":"web"}', 'yarn.lock': '' });
    assert.strictEqual(yarn.packageManager, 'yarn');
  });

  test('prefers the package.json "packageManager" field and warns about mixed lockfiles', async () => {
    const project = await detect({
      'package.json': JSON.stringify({ name: 'x', packageManager: 'yarn@4.1.0' }),
      'package-lock.json': '{}',
      'yarn.lock': '',
    });
    assert.strictEqual(project.packageManager, 'yarn');
    assert.deepStrictEqual(project.lockfiles, ['yarn.lock', 'package-lock.json']);
    assert.strictEqual(project.warnings.length, 1);
  });

  test('tolerates an invalid package.json and falls back to the folder name', async () => {
    const project = await detect({ 'package.json': '{ nope' }, 'checkout');
    assert.strictEqual(project.ecosystem, 'node');
    assert.strictEqual(project.name, 'checkout');
    assert.strictEqual(project.packageManager, null);
    assert.match(project.warnings[0], /not valid JSON/);
  });

  test('reports unknown ecosystems and uses a local identity without a git remote', async () => {
    const project = await detect({ 'README.md': '# hi' }, 'notes');
    assert.strictEqual(project.ecosystem, 'unknown');
    assert.strictEqual(project.language, null);
    assert.deepStrictEqual(project.manifestFiles, []);
    assert.deepStrictEqual(project.identity, { key: LOCAL_KEY, source: 'LOCAL', repositoryUrl: null });
  });

  test('does not modify the project folder', async () => {
    const root = await makeTempProject({ 'package.json': '{"name":"x"}', 'yarn.lock': '' });
    temps.push(root);
    const before = (await fs.readdir(root)).sort();
    await detectProject({ name: 'x', fsPath: root }, options);
    assert.deepStrictEqual((await fs.readdir(root)).sort(), before);
  });

  test('fails clearly when the folder was deleted', async () => {
    const root = await makeTempProject({});
    await removeTemp(root);
    await assert.rejects(
      detectProject({ name: 'gone', fsPath: path.join(root) }, options),
      (error: unknown) => error instanceof ProjectDetectionError && /no longer exists/.test(error.message),
    );
  });
});
