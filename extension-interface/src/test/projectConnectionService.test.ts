import * as assert from 'assert';

import { ApiClientError } from '../backend/apiClient';
import { ExtensionStateStore } from '../project/localState';
import {
  ProjectConnectionError,
  ProjectConnectionService,
  type ProjectApi,
} from '../project/projectConnectionService';
import type {
  DetectedProject,
  LocalFolder,
  Project,
  RegisterProjectBody,
} from '../project/projectTypes';
import { MemoryStore } from './helpers';

const USER = 'user-1';
const WS = '11111111-1111-4111-8111-111111111111';

const folderA: LocalFolder = { uri: 'file:///work/api', name: 'api', fsPath: '/work/api' };
const folderB: LocalFolder = { uri: 'file:///work/web', name: 'web', fsPath: '/work/web' };

function detected(folder: LocalFolder): DetectedProject {
  return {
    name: folder.name,
    rootPath: folder.fsPath,
    ecosystem: 'node',
    projectType: 'Node.js',
    language: 'TypeScript',
    packageManager: 'npm',
    manifestFiles: ['package.json'],
    lockfiles: ['package-lock.json'],
    identity: {
      key: `git:github.com/acme/${folder.name}`,
      source: 'GIT_REMOTE',
      repositoryUrl: `https://github.com/acme/${folder.name}`,
    },
    warnings: [],
  };
}

/** In-memory backend: workspace-scoped projects plus switchable failure modes. */
class FakeApi implements ProjectApi {
  projects: Project[] = [];
  registered: RegisterProjectBody[] = [];
  failWith: ApiClientError | null = null;
  /** Simulates a teammate registering the same project between our lookup and POST. */
  raceOnRegister = false;
  private seq = 0;

  add(workspaceId: string, body: Pick<Project, 'name' | 'identityKey'>): Project {
    const project: Project = {
      id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`,
      workspaceId,
      identitySource: 'GIT_REMOTE',
      repositoryUrl: null,
      ecosystem: 'node',
      language: null,
      packageManager: null,
      manifestFiles: [],
      lockfiles: [],
      createdById: 'someone',
      createdAt: '',
      updatedAt: '',
      ...body,
    };
    this.projects.push(project);
    return project;
  }

  private check() {
    if (this.failWith) {
      throw this.failWith;
    }
  }

  async list(workspaceId: string, identityKey?: string) {
    this.check();
    return this.projects.filter(
      (p) => p.workspaceId === workspaceId && (!identityKey || p.identityKey === identityKey),
    );
  }

  async get(workspaceId: string, projectId: string) {
    this.check();
    const project = this.projects.find((p) => p.id === projectId && p.workspaceId === workspaceId);
    if (!project) {
      throw new ApiClientError('Project not found.', 404, 'PROJECT_NOT_FOUND');
    }
    return project;
  }

  async register(workspaceId: string, body: RegisterProjectBody) {
    this.check();
    if (this.raceOnRegister) {
      this.add(workspaceId, { name: body.name, identityKey: body.identityKey });
    }
    if (this.projects.some((p) => p.workspaceId === workspaceId && p.identityKey === body.identityKey)) {
      throw new ApiClientError('Already registered.', 409, 'PROJECT_ALREADY_REGISTERED');
    }
    this.registered.push(body);
    return this.add(workspaceId, body);
  }
}

suite('Project connection service', () => {
  let api: FakeApi;
  let store: ExtensionStateStore;
  let folders: LocalFolder[];
  let unsupported: string[];

  const service = () =>
    new ProjectConnectionService({
      api,
      store,
      getFolders: () => ({ supported: folders, unsupported }),
      detect: async (folder) => detected(folder),
    });

  setup(() => {
    api = new FakeApi();
    store = new ExtensionStateStore(new MemoryStore(), new MemoryStore());
    folders = [folderA];
    unsupported = [];
  });

  suite('folder detection', () => {
    test('uses the only open folder automatically', async () => {
      const ctx = await service().getContext(USER, WS);
      assert.strictEqual(ctx.selectedFolder?.uri, folderA.uri);
      assert.strictEqual(ctx.needsFolderChoice, false);
      assert.strictEqual(ctx.detected?.name, 'api');
    });

    test('reports when no folder is open', async () => {
      folders = [];
      unsupported = ['remote-fs'];
      const ctx = await service().getContext(USER, WS);
      assert.strictEqual(ctx.selectedFolder, null);
      assert.strictEqual(ctx.detected, null);
      assert.deepStrictEqual(ctx.unsupportedFolders, ['remote-fs']);
    });

    test('never picks an arbitrary folder when several are open', async () => {
      folders = [folderA, folderB];
      const ctx = await service().getContext(USER, WS);
      assert.strictEqual(ctx.needsFolderChoice, true);
      assert.strictEqual(ctx.selectedFolder, null);
      assert.strictEqual(ctx.detected, null);
      assert.strictEqual(ctx.folders.length, 2);
    });

    test('remembers the chosen folder and asks again once it is closed', async () => {
      folders = [folderA, folderB];
      const chosen = await service().selectFolder(USER, WS, folderB.uri);
      assert.strictEqual(chosen.selectedFolder?.uri, folderB.uri);
      assert.strictEqual((await service().getContext(USER, WS)).detected?.name, 'web');

      folders = [folderA, { ...folderB, uri: 'file:///elsewhere' }];
      assert.strictEqual((await service().getContext(USER, WS)).needsFolderChoice, true);
    });

    test('rejects folders that are not open', async () => {
      await assert.rejects(
        service().selectFolder(USER, WS, 'file:///etc'),
        (e: unknown) => e instanceof ProjectConnectionError && e.code === 'FOLDER_NOT_OPEN',
      );
      await assert.rejects(service().register(USER, WS, 'file:///etc'), ProjectConnectionError);
    });
  });

  suite('registration', () => {
    test('shows an unregistered project and registers it', async () => {
      const before = await service().getContext(USER, WS);
      assert.strictEqual(before.status, 'unregistered');

      const { context, alreadyRegistered } = await service().register(USER, WS, folderA.uri);
      assert.strictEqual(alreadyRegistered, false);
      assert.strictEqual(context.status, 'registered');
      assert.strictEqual(context.connection, 'identity');
      assert.strictEqual(api.registered.length, 1);
      assert.strictEqual(api.registered[0].identityKey, 'git:github.com/acme/api');
      // Only metadata is sent: no local path, no file contents.
      assert.ok(!JSON.stringify(api.registered[0]).includes('/work/api'));
      assert.strictEqual(store.getLink(USER, WS, folderA.uri)?.projectId, context.project?.id);
    });

    test('detects a project a teammate already registered and connects to it', async () => {
      const existing = api.add(WS, { name: 'api', identityKey: 'git:github.com/acme/api' });
      const ctx = await service().getContext(USER, WS);
      assert.strictEqual(ctx.status, 'registered');
      assert.strictEqual(ctx.project?.id, existing.id);
      assert.strictEqual(store.getLink(USER, WS, folderA.uri)?.projectId, existing.id);
    });

    test('does not treat a same-named project with another identity as registered', async () => {
      api.add(WS, { name: 'api', identityKey: 'git:gitlab.com/other/api' });
      assert.strictEqual((await service().getContext(USER, WS)).status, 'unregistered');
    });

    test('connects to the existing project instead of duplicating it on a 409', async () => {
      api.raceOnRegister = true;
      const { context, alreadyRegistered } = await service().register(USER, WS, folderA.uri);
      assert.strictEqual(alreadyRegistered, true);
      assert.strictEqual(context.status, 'registered');
      assert.strictEqual(api.projects.length, 1);
      assert.strictEqual(api.registered.length, 0);
    });

    test('links manually to an existing project and can reset to automatic matching', async () => {
      const other = api.add(WS, { name: 'legacy', identityKey: 'git:github.com/acme/legacy' });
      const linked = await service().link(USER, WS, folderA.uri, other.id);
      assert.strictEqual(linked.status, 'registered');
      assert.strictEqual(linked.connection, 'manual');
      assert.strictEqual(linked.project?.id, other.id);

      const reset = await service().unlink(USER, WS, folderA.uri);
      assert.strictEqual(reset.status, 'unregistered');
      assert.strictEqual(reset.connection, null);
    });

    test('forgets a stale link when the project no longer exists', async () => {
      await store.setLink(USER, WS, folderA.uri, {
        projectId: '99999999-9999-4999-8999-999999999999',
        identityKey: 'git:github.com/acme/api',
      });
      const ctx = await service().getContext(USER, WS);
      assert.strictEqual(ctx.staleLinkRemoved, true);
      assert.strictEqual(ctx.status, 'unregistered');
      assert.strictEqual(store.getLink(USER, WS, folderA.uri), undefined);
    });

    test('restores the connection after a restart', async () => {
      const globalData = new Map<string, unknown>();
      const windowData = new Map<string, unknown>();
      store = new ExtensionStateStore(new MemoryStore(globalData), new MemoryStore(windowData));
      const other = api.add(WS, { name: 'legacy', identityKey: 'git:github.com/acme/legacy' });
      await service().link(USER, WS, folderA.uri, other.id);

      store = new ExtensionStateStore(new MemoryStore(globalData), new MemoryStore(windowData));
      const ctx = await service().getContext(USER, WS);
      assert.strictEqual(ctx.project?.id, other.id);
      assert.strictEqual(ctx.connection, 'manual');
    });
  });

  suite('errors', () => {
    test('propagates loss of workspace access without dropping the local link', async () => {
      const project = api.add(WS, { name: 'api', identityKey: 'git:github.com/acme/api' });
      await store.setLink(USER, WS, folderA.uri, { projectId: project.id, identityKey: project.identityKey });
      api.failWith = new ApiClientError('Workspace not found.', 404, 'WORKSPACE_NOT_FOUND');

      await assert.rejects(
        service().getContext(USER, WS),
        (e: unknown) => e instanceof ApiClientError && e.code === 'WORKSPACE_NOT_FOUND',
      );
      assert.strictEqual(store.getLink(USER, WS, folderA.uri)?.projectId, project.id);
    });

    test('propagates an expired session', async () => {
      api.failWith = new ApiClientError('The access token is invalid or expired.', 401, 'INVALID_TOKEN');
      await assert.rejects(
        service().register(USER, WS, folderA.uri),
        (e: unknown) => e instanceof ApiClientError && e.status === 401,
      );
      assert.strictEqual(store.getLink(USER, WS, folderA.uri), undefined);
    });

    test('propagates backend and network failures without storing a link', async () => {
      for (const error of [
        new ApiClientError('An unexpected server error occurred.', 500, 'INTERNAL_SERVER_ERROR'),
        new ApiClientError('Unable to reach the backend.', 0, 'NETWORK_ERROR'),
      ]) {
        api.failWith = error;
        await assert.rejects(service().register(USER, WS, folderA.uri), ApiClientError);
      }
      assert.strictEqual(store.getLink(USER, WS, folderA.uri), undefined);
    });
  });
});
