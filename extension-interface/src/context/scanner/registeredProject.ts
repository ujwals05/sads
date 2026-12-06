import { ProjectScanError } from './errors';
import type { ProjectContext } from '../../project/projectTypes';

export interface RegisteredProjectRoot {
  /** Absolute path of the local folder connected to the project. */
  rootPath: string;
  folderName: string;
  folderUri: string;
  projectId: string;
  projectName: string;
  workspaceId: string;
}

/**
 * Pick the root directory to scan from the existing project-connection
 * context. Only a folder that is connected to a registered SADS project
 * qualifies; detection and registration themselves are left untouched.
 */
export function resolveRegisteredProjectRoot(context: ProjectContext): RegisteredProjectRoot {
  if (context.needsFolderChoice) {
    throw new ProjectScanError(
      'Several folders are open. Choose the project folder in the SADS panel first.',
      'FOLDER_CHOICE_REQUIRED',
    );
  }
  const folder = context.selectedFolder;
  if (!folder) {
    throw new ProjectScanError('Open a project folder in VS Code first.', 'NO_FOLDER');
  }
  if (context.status !== 'registered' || !context.project) {
    throw new ProjectScanError(
      `"${folder.name}" is not registered with a SADS project yet. Register it in the SADS panel first.`,
      'NOT_REGISTERED',
    );
  }
  return {
    rootPath: folder.fsPath,
    folderName: folder.name,
    folderUri: folder.uri,
    projectId: context.project.id,
    projectName: context.project.name,
    workspaceId: context.workspaceId,
  };
}
