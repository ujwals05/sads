import * as assert from 'assert';

import { ExtensionStateStore } from '../project/localState';
import { MemoryStore } from './helpers';

suite('Extension state persistence', () => {
  test('stores the selected workspace per user and restores it after a restart', async () => {
    const globalData = new Map<string, unknown>();
    const windowData = new Map<string, unknown>();

    const first = new ExtensionStateStore(new MemoryStore(globalData), new MemoryStore(windowData));
    assert.strictEqual(first.getSelectedWorkspace('alice'), undefined);
    await first.setSelectedWorkspace('alice', 'ws-1');
    await first.setSelectedWorkspace('bob', null);

    // New store over the same backing data = VS Code reopened.
    const reopened = new ExtensionStateStore(new MemoryStore(globalData), new MemoryStore(windowData));
    assert.strictEqual(reopened.getSelectedWorkspace('alice'), 'ws-1');
    assert.strictEqual(reopened.getSelectedWorkspace('bob'), null);
    assert.strictEqual(reopened.getSelectedWorkspace('carol'), undefined);
  });

  test('switching workspaces overwrites the selection', async () => {
    const store = new ExtensionStateStore(new MemoryStore(), new MemoryStore());
    await store.setSelectedWorkspace('alice', 'ws-1');
    await store.setSelectedWorkspace('alice', 'ws-2');
    assert.strictEqual(store.getSelectedWorkspace('alice'), 'ws-2');
  });

  test('a new window falls back to the last workspace used on this machine', async () => {
    const globalData = new Map<string, unknown>();
    const windowA = new ExtensionStateStore(new MemoryStore(globalData), new MemoryStore());
    await windowA.setSelectedWorkspace('alice', 'ws-a');

    const windowB = new ExtensionStateStore(new MemoryStore(globalData), new MemoryStore());
    assert.strictEqual(windowB.getSelectedWorkspace('alice'), 'ws-a');
    await windowB.setSelectedWorkspace('alice', 'ws-b');

    // Window A keeps its own choice.
    assert.strictEqual(windowA.getSelectedWorkspace('alice'), 'ws-a');
  });

  test('keeps project links per user, workspace and folder', async () => {
    const store = new ExtensionStateStore(new MemoryStore(), new MemoryStore());
    await store.setLink('alice', 'ws-1', 'file:///a', { projectId: 'p1', identityKey: 'git:x/a' });

    assert.strictEqual(store.getLink('alice', 'ws-1', 'file:///a')?.projectId, 'p1');
    assert.strictEqual(store.getLink('bob', 'ws-1', 'file:///a'), undefined);
    assert.strictEqual(store.getLink('alice', 'ws-2', 'file:///a'), undefined);
    assert.strictEqual(store.getLink('alice', 'ws-1', 'file:///b'), undefined);

    await store.removeLink('alice', 'ws-1', 'file:///a');
    assert.strictEqual(store.getLink('alice', 'ws-1', 'file:///a'), undefined);
  });

  test('generates a stable local identity per folder', async () => {
    const store = new ExtensionStateStore(new MemoryStore(), new MemoryStore());
    const a1 = await store.getOrCreateLocalIdentityKey('/work/a');
    const a2 = await store.getOrCreateLocalIdentityKey('/work/a');
    const b = await store.getOrCreateLocalIdentityKey('/work/b');
    assert.match(a1, /^local:[0-9a-f-]{36}$/);
    assert.strictEqual(a1, a2);
    assert.notStrictEqual(a1, b);
  });
});
