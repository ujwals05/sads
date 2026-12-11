/** Mirrors extension-interface/src/project/projectTypes.ts (host side). */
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

export interface LocalFolder {
  uri: string;
  name: string;
  fsPath: string;
}

export interface DetectedProject {
  name: string;
  rootPath: string;
  ecosystem: string;
  projectType: string;
  language: string | null;
  packageManager: string | null;
  manifestFiles: string[];
  lockfiles: string[];
  identity: {
    key: string;
    source: ProjectIdentitySource;
    repositoryUrl: string | null;
  };
  warnings: string[];
}

export interface ProjectContext {
  workspaceId: string;
  folders: LocalFolder[];
  unsupportedFolders: string[];
  selectedFolder: LocalFolder | null;
  needsFolderChoice: boolean;
  detected: DetectedProject | null;
  status: 'registered' | 'unregistered' | null;
  project: Project | null;
  connection: 'identity' | 'manual' | null;
  staleLinkRemoved: boolean;
}

export interface ProjectError {
  code?: string;
  status?: number;
  message?: string;
}
