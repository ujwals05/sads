/** Mirrors the backend Project model (backend/prisma/schema.prisma). */
export type ProjectIdentitySource = 'GIT_REMOTE' | 'LOCAL';

export interface Project {
  id: string;
  workspaceId: string;
  name: string;
  identityKey: string;
  identitySource: ProjectIdentitySource;
  repositoryUrl: string | null;
  ecosystem: string;
  language: string | null;
  packageManager: string | null;
  manifestFiles: string[];
  lockfiles: string[];
  createdById: string;
  createdAt: string;
  updatedAt: string;
  createdBy?: { id: string; email: string };
}

/** Body of POST /workspaces/:workspaceId/projects. */
export interface RegisterProjectBody {
  name: string;
  identityKey: string;
  identitySource: ProjectIdentitySource;
  ecosystem: string;
  language: string | null;
  packageManager: string | null;
  manifestFiles: string[];
  lockfiles: string[];
}

/** A folder open in the VS Code window. */
export interface LocalFolder {
  /** Stable key for storage: the folder URI as a string. */
  uri: string;
  name: string;
  fsPath: string;
}

export interface ProjectIdentity {
  key: string;
  source: ProjectIdentitySource;
  /** Credential-free https URL of the git remote, for display. */
  repositoryUrl: string | null;
}

/** Result of inspecting a local folder. Nothing here is uploaded except via RegisterProjectBody. */
export interface DetectedProject {
  name: string;
  rootPath: string;
  /** Ecosystem id, e.g. "node"; "unknown" when no detector matched. */
  ecosystem: string;
  /** Human label, e.g. "Node.js". */
  projectType: string;
  language: string | null;
  packageManager: string | null;
  manifestFiles: string[];
  lockfiles: string[];
  identity: ProjectIdentity;
  /** Non-fatal detection problems (e.g. unreadable package.json). */
  warnings: string[];
}

export type RegistrationStatus = 'registered' | 'unregistered';

/** Everything the webview needs to render the project panel. */
export interface ProjectContext {
  workspaceId: string;
  folders: LocalFolder[];
  /** Folders that are open but cannot be inspected (e.g. virtual file systems). */
  unsupportedFolders: string[];
  selectedFolder: LocalFolder | null;
  /** True when several folders are open and the user has not picked one. */
  needsFolderChoice: boolean;
  detected: DetectedProject | null;
  status: RegistrationStatus | null;
  project: Project | null;
  /**
   * How the folder is connected: "identity" when the project's identity key
   * matches the folder; "manual" when the user linked it to a project with a
   * different identity (e.g. a folder without a git remote).
   */
  connection: 'identity' | 'manual' | null;
  /** A stored link was dropped because the project is no longer accessible. */
  staleLinkRemoved: boolean;
}
