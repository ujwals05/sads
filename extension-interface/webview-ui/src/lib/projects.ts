import type { DetectedProject, ProjectContext, ProjectError } from '../types/project.ts';

export type ProjectPanelState =
  | 'no-workspace'
  | 'loading'
  | 'error'
  | 'no-folder'
  | 'choose-folder'
  | 'unregistered'
  | 'registered';

/** Single source of truth for which panel variant to render. */
export function panelState(input: {
  workspaceId: string | null;
  context: ProjectContext | null;
  loading: boolean;
  error: ProjectError | null;
}): ProjectPanelState {
  const { workspaceId, context, loading, error } = input;
  if (!workspaceId) return 'no-workspace';
  if (error && !loading) return 'error';
  if (!context || context.workspaceId !== workspaceId) return 'loading';
  if (context.folders.length === 0) return 'no-folder';
  if (context.needsFolderChoice || !context.selectedFolder) return 'choose-folder';
  if (loading && !context.status) return 'loading';
  return context.status === 'registered' ? 'registered' : 'unregistered';
}

/** "Node.js · TypeScript · pnpm" */
export function describeStack(detected: Pick<DetectedProject, 'projectType' | 'language' | 'packageManager'>): string {
  return [
    detected.projectType === 'Unknown' ? 'Unknown project type' : detected.projectType,
    detected.language,
    detected.packageManager,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "github.com/acme/payments" (+ "#packages/api") or a local-only label. */
export function describeIdentity(detected: Pick<DetectedProject, 'identity'>): string {
  const { identity } = detected;
  if (identity.source === 'LOCAL') return 'Local folder (no git remote)';
  return identity.key.replace(/^git:/, '').replace('#', ' › ');
}

/** Errors that mean the selected workspace is gone or no longer accessible. */
export function isWorkspaceLost(error: ProjectError | null | undefined): boolean {
  return error?.code === 'WORKSPACE_NOT_FOUND';
}

/** Friendly copy for host/backend error codes. */
export function projectErrorMessage(error: ProjectError | null | undefined): string {
  switch (error?.code) {
    case 'NETWORK_ERROR':
    case 'REQUEST_TIMEOUT':
      return 'Could not reach the SADS backend. Check your connection and try again.';
    case 'FOLDER_NOT_OPEN':
      return 'That folder is no longer open in VS Code.';
    case 'FOLDER_UNAVAILABLE':
      return error.message || 'The project folder could not be read.';
    case 'WORKSPACE_NOT_FOUND':
      return 'You no longer have access to this workspace.';
    case 'INVALID_TOKEN':
    case 'UNAUTHENTICATED':
      return 'Your session has expired. Please sign in again.';
    default:
      return error?.message || 'Something went wrong while checking the project.';
  }
}
