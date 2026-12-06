import * as assert from 'assert';
import * as path from 'node:path';

import {
  buildGitIdentityKey,
  detectGitIdentity,
  normalizeRemoteUrl,
  parseRemoteFromGitConfig,
} from '../project/gitIdentity';
import { gitConfigWithRemote, makeTempProject, removeTemp } from './helpers';

// No `vscode` dependency: runs under plain mocha as well as vscode-test.
suite('Project identity (git remote)', () => {
  const temps: string[] = [];
  const temp = async (files: Record<string, string>) => {
    const dir = await makeTempProject(files);
    temps.push(dir);
    return dir;
  };

  teardown(async () => {
    await Promise.all(temps.splice(0).map(removeTemp));
  });

  test('maps every common remote form of a repo to the same identity', () => {
    const forms = [
      'git@github.com:Acme/Payments.git',
      'https://github.com/acme/payments',
      'https://github.com/acme/payments.git/',
      'https://x-access-token:ghp_secret@github.com/acme/payments.git',
      'ssh://git@github.com:22/acme/payments.git',
      'git://github.com/acme/payments',
    ];
    for (const form of forms) {
      assert.deepStrictEqual(
        normalizeRemoteUrl(form),
        { host: 'github.com', repoPath: 'acme/payments' },
        form,
      );
    }
  });

  test('never keeps credentials in the identity', () => {
    const remote = normalizeRemoteUrl('https://user:hunter2@gitlab.example.com/team/app.git');
    assert.ok(remote);
    const key = buildGitIdentityKey(remote, '');
    assert.strictEqual(key, 'git:gitlab.example.com/team/app');
    assert.ok(!key?.includes('hunter2'));
  });

  test('keeps non-default ports and nested group paths', () => {
    assert.deepStrictEqual(normalizeRemoteUrl('ssh://git@git.corp.local:2222/platform/web/api.git'), {
      host: 'git.corp.local:2222',
      repoPath: 'platform/web/api',
    });
    assert.deepStrictEqual(normalizeRemoteUrl('https://dev.azure.com/org/proj/_git/repo'), {
      host: 'dev.azure.com',
      repoPath: 'org/proj/_git/repo',
    });
  });

  test('rejects local-path and unsupported remotes', () => {
    for (const url of ['/srv/git/app.git', 'file:///srv/git/app.git', 'C:\\repos\\app', '', '../app']) {
      assert.strictEqual(normalizeRemoteUrl(url), null, url);
    }
  });

  test('distinguishes sub-projects of a monorepo', () => {
    const remote = { host: 'github.com', repoPath: 'acme/mono' };
    assert.strictEqual(buildGitIdentityKey(remote, ''), 'git:github.com/acme/mono');
    assert.strictEqual(
      buildGitIdentityKey(remote, path.join('packages', 'api')),
      'git:github.com/acme/mono#packages/api',
    );
    assert.strictEqual(buildGitIdentityKey(remote, '../outside'), null);
  });

  test('prefers origin, otherwise the first remote', () => {
    const both = `${gitConfigWithRemote('git@github.com:a/upstream.git', 'upstream')}${gitConfigWithRemote(
      'git@github.com:a/fork.git',
    )}`;
    assert.strictEqual(parseRemoteFromGitConfig(both), 'git@github.com:a/fork.git');
    assert.strictEqual(
      parseRemoteFromGitConfig(gitConfigWithRemote('https://x.dev/a/b', 'mirror')),
      'https://x.dev/a/b',
    );
    assert.strictEqual(parseRemoteFromGitConfig('[core]\n\tbare = false\n'), null);
  });

  test('detects identity from .git/config at the repo root and in sub-folders', async () => {
    const root = await temp({
      '.git/config': gitConfigWithRemote('git@github.com:Acme/Mono.git'),
      'packages/api/package.json': '{}',
    });
    assert.deepStrictEqual(await detectGitIdentity(root), {
      key: 'git:github.com/acme/mono',
      repositoryUrl: 'https://github.com/acme/mono',
    });
    assert.strictEqual(
      (await detectGitIdentity(path.join(root, 'packages', 'api')))?.key,
      'git:github.com/acme/mono#packages/api',
    );
  });

  test('follows a worktree ".git" file to the shared config', async () => {
    const main = await temp({ '.git/config': gitConfigWithRemote('https://github.com/acme/app') });
    const gitDir = path.join(main, '.git', 'worktrees', 'feature');
    const worktree = await temp({
      '.git': `gitdir: ${gitDir}\n`,
    });
    await makeTempProjectAt(gitDir, { commondir: '../..\n' });
    assert.strictEqual((await detectGitIdentity(worktree))?.key, 'git:github.com/acme/app');
  });

  test('returns null without a usable remote', async () => {
    const noRemote = await temp({ '.git/config': '[core]\n\tbare = false\n', 'package.json': '{}' });
    assert.strictEqual(await detectGitIdentity(noRemote), null);
  });
});

async function makeTempProjectAt(dir: string, files: Record<string, string>) {
  const fs = await import('node:fs/promises');
  await fs.mkdir(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), contents);
  }
}
