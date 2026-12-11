import { describe, expect, it } from 'vitest';
import {
  describeIdentity,
  describeStack,
  isWorkspaceLost,
  panelState,
  projectErrorMessage,
} from './projects.ts';
import type { DetectedProject, ProjectContext } from '../types/project.ts';

const folder = { uri: 'file:///w/api', name: 'api', fsPath: '/w/api' };

const detected: DetectedProject = {
  name: 'api',
  rootPath: '/w/api',
  ecosystem: 'node',
  projectType: 'Node.js',
  language: 'TypeScript',
  packageManager: 'pnpm',
  manifestFiles: ['package.json'],
  lockfiles: ['pnpm-lock.yaml'],
  identity: { key: 'git:github.com/acme/mono#packages/api', source: 'GIT_REMOTE', repositoryUrl: null },
  warnings: [],
};

function ctx(over: Partial<ProjectContext> = {}): ProjectContext {
  return {
    workspaceId: 'ws-1',
    folders: [folder],
    unsupportedFolders: [],
    selectedFolder: folder,
    needsFolderChoice: false,
    detected,
    status: 'unregistered',
    project: null,
    connection: null,
    staleLinkRemoved: false,
    ...over,
  };
}

const base = { workspaceId: 'ws-1', loading: false, error: null };

describe('project panel state', () => {
  it('asks for a workspace in personal mode', () => {
    expect(panelState({ ...base, workspaceId: null, context: null })).toBe('no-workspace');
  });

  it('shows loading until a context for the current workspace arrives', () => {
    expect(panelState({ ...base, context: null })).toBe('loading');
    // A context for a previously selected workspace is never shown.
    expect(panelState({ ...base, context: ctx({ workspaceId: 'ws-old' }) })).toBe('loading');
  });

  it('covers folder states', () => {
    expect(panelState({ ...base, context: ctx({ folders: [], selectedFolder: null }) })).toBe('no-folder');
    expect(
      panelState({
        ...base,
        context: ctx({ folders: [folder, { ...folder, uri: 'file:///w/web' }], selectedFolder: null, needsFolderChoice: true }),
      }),
    ).toBe('choose-folder');
  });

  it('reflects registration status', () => {
    expect(panelState({ ...base, context: ctx() })).toBe('unregistered');
    expect(panelState({ ...base, context: ctx({ status: 'registered' }) })).toBe('registered');
  });

  it('shows errors such as backend outages or expired sessions', () => {
    expect(panelState({ ...base, context: ctx(), error: { code: 'NETWORK_ERROR' } })).toBe('error');
  });
});

describe('project formatting and errors', () => {
  it('describes the detected stack and identity', () => {
    expect(describeStack(detected)).toBe('Node.js · TypeScript · pnpm');
    expect(describeStack({ projectType: 'Unknown', language: null, packageManager: null })).toBe(
      'Unknown project type',
    );
    expect(describeIdentity(detected)).toBe('github.com/acme/mono › packages/api');
    expect(
      describeIdentity({ identity: { key: 'local:x', source: 'LOCAL', repositoryUrl: null } }),
    ).toBe('Local folder (no git remote)');
  });

  it('detects lost workspace access and maps error codes to friendly messages', () => {
    expect(isWorkspaceLost({ code: 'WORKSPACE_NOT_FOUND', status: 404 })).toBe(true);
    expect(isWorkspaceLost({ code: 'PROJECT_NOT_FOUND', status: 404 })).toBe(false);
    expect(projectErrorMessage({ code: 'NETWORK_ERROR' })).toMatch(/reach the SADS backend/);
    expect(projectErrorMessage({ code: 'INVALID_TOKEN' })).toMatch(/session has expired/);
    expect(projectErrorMessage({ code: 'INTERNAL_SERVER_ERROR', message: 'Boom' })).toBe('Boom');
  });
});
