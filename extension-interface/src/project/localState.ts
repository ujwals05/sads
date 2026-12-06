import { randomUUID } from 'node:crypto';

/** Structural subset of `vscode.Memento`, so this module needs no `vscode` import. */
export interface KeyValueStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** Machine-local link between a folder on this computer and a backend project. */
export interface ProjectLink {
  projectId: string;
  identityKey: string;
  linkedAt: string;
}

const SELECTED_WORKSPACE_KEY = 'sads.selectedWorkspace.v1';
const SELECTED_FOLDER_KEY = 'sads.project.selectedFolder.v1';
const PROJECT_LINKS_KEY = 'sads.projectLinks.v1';
const LOCAL_IDS_KEY = 'sads.localProjectIds.v1';

type SelectionMap = Record<string, string | null>;

/**
 * Persistent extension state. Nothing here is secret (tokens live in
 * SecretStorage) and nothing here is sent to the backend except project IDs.
 *
 *  - globalState (per machine, not synced): project links keyed by
 *    user + workspace + local folder, generated local identities, and the
 *    last selected workspace as a fallback for new windows.
 *  - workspaceState (per VS Code window/folder): the workspace selected for
 *    this window and, in multi-root windows, the chosen project folder.
 */
export class ExtensionStateStore {
  constructor(
    private readonly globalState: KeyValueStore,
    private readonly workspaceState: KeyValueStore,
  ) {}

  /** undefined = never chosen; null = personal chats; string = workspace ID. */
  getSelectedWorkspace(userId: string): string | null | undefined {
    const local = this.workspaceState.get<SelectionMap>(SELECTED_WORKSPACE_KEY) ?? {};
    if (Object.prototype.hasOwnProperty.call(local, userId)) {
      return local[userId];
    }
    const global = this.globalState.get<SelectionMap>(SELECTED_WORKSPACE_KEY) ?? {};
    return Object.prototype.hasOwnProperty.call(global, userId) ? global[userId] : undefined;
  }

  async setSelectedWorkspace(userId: string, workspaceId: string | null): Promise<void> {
    for (const store of [this.workspaceState, this.globalState]) {
      const map = { ...(store.get<SelectionMap>(SELECTED_WORKSPACE_KEY) ?? {}) };
      map[userId] = workspaceId;
      await store.update(SELECTED_WORKSPACE_KEY, map);
    }
  }

  getSelectedFolder(): string | undefined {
    return this.workspaceState.get<string>(SELECTED_FOLDER_KEY);
  }

  async setSelectedFolder(folderUri: string | undefined): Promise<void> {
    await this.workspaceState.update(SELECTED_FOLDER_KEY, folderUri);
  }

  getLink(userId: string, workspaceId: string, folderUri: string): ProjectLink | undefined {
    return this.links()[linkKey(userId, workspaceId, folderUri)];
  }

  async setLink(
    userId: string,
    workspaceId: string,
    folderUri: string,
    link: Omit<ProjectLink, 'linkedAt'>,
  ): Promise<void> {
    const links = { ...this.links() };
    links[linkKey(userId, workspaceId, folderUri)] = {
      ...link,
      linkedAt: new Date().toISOString(),
    };
    await this.globalState.update(PROJECT_LINKS_KEY, links);
  }

  async removeLink(userId: string, workspaceId: string, folderUri: string): Promise<void> {
    const links = { ...this.links() };
    delete links[linkKey(userId, workspaceId, folderUri)];
    await this.globalState.update(PROJECT_LINKS_KEY, links);
  }

  /** Stable "local:<uuid>" identity for a folder without a git remote. */
  async getOrCreateLocalIdentityKey(rootPath: string): Promise<string> {
    const ids = this.globalState.get<Record<string, string>>(LOCAL_IDS_KEY) ?? {};
    const existing = ids[rootPath];
    if (existing) {
      return existing;
    }
    const key = `local:${randomUUID()}`;
    await this.globalState.update(LOCAL_IDS_KEY, { ...ids, [rootPath]: key });
    return key;
  }

  private links(): Record<string, ProjectLink> {
    return this.globalState.get<Record<string, ProjectLink>>(PROJECT_LINKS_KEY) ?? {};
  }
}

function linkKey(userId: string, workspaceId: string, folderUri: string): string {
  return JSON.stringify([userId, workspaceId, folderUri]);
}
