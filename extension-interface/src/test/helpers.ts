import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import * as vscode from 'vscode';

import type { AiSecretStorage } from '../ai/credentials';
import type { KeyValueStore } from '../project/localState';

/** In-memory `vscode.Memento` stand-in. Share `data` between instances to simulate a restart. */
export class MemoryStore implements KeyValueStore {
  constructor(public readonly data = new Map<string, unknown>()) {}

  get<T>(key: string): T | undefined {
    // Round-trip through JSON like VS Code does, so stored objects are copies.
    const value = this.data.get(key);
    return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as T);
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.data.delete(key);
    } else {
      this.data.set(key, JSON.parse(JSON.stringify(value)));
    }
  }
}

/** Create a temp directory populated with `files` (relative path -> contents). */
export async function makeTempProject(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sads-project-'));
  for (const [relative, contents] of Object.entries(files)) {
    const full = path.join(root, relative);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, contents);
  }
  return root;
}

export async function removeTemp(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

export function gitConfigWithRemote(url: string, name = 'origin'): string {
  return [
    '[core]',
    '\trepositoryformatversion = 0',
    `[remote "${name}"]`,
    `\turl = ${url}`,
    `\tfetch = +refs/heads/*:refs/remotes/${name}/*`,
    '',
  ].join('\n');
}

/** In-memory SecretStorage with real change events. */
export class FakeSecretStorage implements AiSecretStorage {
  readonly data = new Map<string, string>();
  readonly changes = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
  readonly onDidChange = this.changes.event;
  failWith: Error | null = null;

  async get(key: string) {
    this.throwIfFailing();
    return this.data.get(key);
  }
  async store(key: string, value: string) {
    this.throwIfFailing();
    this.data.set(key, value);
    this.changes.fire({ key });
  }
  async delete(key: string) {
    this.throwIfFailing();
    this.data.delete(key);
    this.changes.fire({ key });
  }
  private throwIfFailing() {
    if (this.failWith) {
      throw this.failWith;
    }
  }
}
