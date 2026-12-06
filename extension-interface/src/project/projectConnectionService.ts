import { ApiClientError } from '../backend/apiClient';
import type { ExtensionStateStore } from './localState';
import type {
  DetectedProject,
  LocalFolder,
  Project,
  ProjectContext,
  RegisterProjectBody,
} from './projectTypes';

/** Authenticated backend calls (wrapped by the caller with session refresh). */
export interface ProjectApi {
  list(workspaceId: string, identityKey?: string): Promise<Project[]>;
  get(workspaceId: string, projectId: string): Promise<Project>;
  register(workspaceId: string, body: RegisterProjectBody): Promise<Project>;
}

export interface OpenFolders {
  supported: LocalFolder[];
  /** Names of open folders that cannot be inspected (non-file schemes). */
  unsupported: string[];
}

export interface ProjectConnectionDeps {
  api: ProjectApi;
  store: ExtensionStateStore;
  getFolders: () => OpenFolders;
  detect: (folder: LocalFolder) => Promise<DetectedProject>;
}

export class ProjectConnectionError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'ProjectConnectionError';
  }
}

function isApiError(error: unknown, status: number, code?: string): boolean {
  return (
    error instanceof ApiClientError &&
    error.status === status &&
    (code === undefined || error.code === code)
  );
}

export function toRegisterBody(detected: DetectedProject): RegisterProjectBody {
  return {
    name: detected.name,
    identityKey: detected.identity.key,
    identitySource: detected.identity.source,
    ecosystem: detected.ecosystem,
    language: detected.language,
    packageManager: detected.packageManager,
    manifestFiles: detected.manifestFiles,
    lockfiles: detected.lockfiles,
  };
}

/**
 * Connects the folder open in VS Code to a project in the selected SADS
 * workspace. The backend only ever sees the identity key and manifest
 * metadata; the local path → project mapping stays in extension storage.
 */
export class ProjectConnectionService {
  constructor(private readonly deps: ProjectConnectionDeps) {}

  /**
   * Resolve which folder is "the project". One folder: that one. Several:
   * only the folder the user explicitly picked (never an arbitrary one).
   */
  private resolveFolder(): {
    folders: OpenFolders;
    selected: LocalFolder | null;
    needsChoice: boolean;
  } {
    const folders = this.deps.getFolders();
    const { supported } = folders;

    if (supported.length === 0) {
      return { folders, selected: null, needsChoice: false };
    }
    if (supported.length === 1) {
      return { folders, selected: supported[0], needsChoice: false };
    }

    const chosen = this.deps.store.getSelectedFolder();
    const selected = supported.find((f) => f.uri === chosen) ?? null;
    return { folders, selected, needsChoice: selected === null };
  }

  private requireOpenFolder(folderUri: string): LocalFolder {
    const folder = this.deps.getFolders().supported.find((f) => f.uri === folderUri);
    if (!folder) {
      throw new ProjectConnectionError(
        'That folder is no longer open in VS Code.',
        'FOLDER_NOT_OPEN',
      );
    }
    return folder;
  }

  async getContext(userId: string, workspaceId: string): Promise<ProjectContext> {
    const { folders, selected, needsChoice } = this.resolveFolder();

    const context: ProjectContext = {
      workspaceId,
      folders: folders.supported,
      unsupportedFolders: folders.unsupported,
      selectedFolder: selected,
      needsFolderChoice: needsChoice,
      detected: null,
      status: null,
      project: null,
      connection: null,
      staleLinkRemoved: false,
    };

    if (!selected) {
      return context;
    }

    context.detected = await this.deps.detect(selected);
    const identityKey = context.detected.identity.key;

    // 1. An explicit local link made earlier on this machine.
    const link = this.deps.store.getLink(userId, workspaceId, selected.uri);
    if (link) {
      try {
        context.project = await this.deps.api.get(workspaceId, link.projectId);
        context.status = 'registered';
        context.connection =
          context.project.identityKey === identityKey ? 'identity' : 'manual';
        return context;
      } catch (error) {
        // Project gone (or moved out of reach): forget the stale link and
        // fall back to identity matching. Anything else (workspace access
        // lost, network, auth) propagates to the caller.
        if (!isApiError(error, 404, 'PROJECT_NOT_FOUND')) {
          throw error;
        }
        await this.deps.store.removeLink(userId, workspaceId, selected.uri);
        context.staleLinkRemoved = true;
      }
    }

    // 2. Same identity already registered (e.g. by a teammate).
    const [match] = await this.deps.api.list(workspaceId, identityKey);
    if (match) {
      await this.deps.store.setLink(userId, workspaceId, selected.uri, {
        projectId: match.id,
        identityKey,
      });
      context.project = match;
      context.status = 'registered';
      context.connection = 'identity';
      return context;
    }

    context.status = 'unregistered';
    return context;
  }

  async selectFolder(userId: string, workspaceId: string, folderUri: string) {
    this.requireOpenFolder(folderUri);
    await this.deps.store.setSelectedFolder(folderUri);
    return this.getContext(userId, workspaceId);
  }

  /**
   * Register the folder's project. Metadata is re-detected here rather than
   * taken from the webview. Returns `alreadyRegistered` when an existing
   * project with the same identity was connected instead.
   */
  async register(
    userId: string,
    workspaceId: string,
    folderUri: string,
  ): Promise<{ context: ProjectContext; alreadyRegistered: boolean }> {
    const folder = this.requireOpenFolder(folderUri);
    const detected = await this.deps.detect(folder);
    const identityKey = detected.identity.key;

    let alreadyRegistered = false;
    let project: Project | undefined;

    try {
      project = await this.deps.api.register(workspaceId, toRegisterBody(detected));
    } catch (error) {
      if (!isApiError(error, 409, 'PROJECT_ALREADY_REGISTERED')) {
        throw error;
      }
      alreadyRegistered = true;
      [project] = await this.deps.api.list(workspaceId, identityKey);
      if (!project) {
        throw error;
      }
    }

    await this.deps.store.setLink(userId, workspaceId, folder.uri, {
      projectId: project.id,
      identityKey,
    });

    return { context: await this.getContext(userId, workspaceId), alreadyRegistered };
  }

  /** Connect the folder to an existing project chosen by the user. */
  async link(userId: string, workspaceId: string, folderUri: string, projectId: string) {
    const folder = this.requireOpenFolder(folderUri);
    // Verifies the project exists in this workspace and the user can see it.
    const project = await this.deps.api.get(workspaceId, projectId);
    await this.deps.store.setLink(userId, workspaceId, folder.uri, {
      projectId: project.id,
      identityKey: project.identityKey,
    });
    return this.getContext(userId, workspaceId);
  }

  /**
   * Forget the local link only (the backend project is untouched). The
   * folder then falls back to automatic identity matching.
   */
  async unlink(userId: string, workspaceId: string, folderUri: string) {
    await this.deps.store.removeLink(userId, workspaceId, folderUri);
    return this.getContext(userId, workspaceId);
  }

  listProjects(workspaceId: string): Promise<Project[]> {
    return this.deps.api.list(workspaceId);
  }
}
