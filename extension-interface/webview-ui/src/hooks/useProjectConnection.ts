import { useCallback, useEffect, useRef, useState } from 'react';
import { createId, vscode } from '../lib/vscode.ts';
import { isWorkspaceLost, projectErrorMessage } from '../lib/projects.ts';
import type { Notice } from '../types/workspace.ts';
import type { Project, ProjectContext, ProjectError } from '../types/project.ts';

type ProjectAction = 'register' | 'link' | 'unlink' | 'selectFolder';

interface ProjectResultMessage {
  type: 'project.result';
  operation: string;
  requestId: string;
  ok: boolean;
  context?: { workspaceId?: string };
  data?: unknown;
  error?: ProjectError;
}

interface Options {
  /** Selected SADS workspace (null = personal chats: nothing to connect). */
  workspaceId: string | null;
  workspaceName?: string;
  /** Only talk to the host once signed in and the workspace list is ready. */
  enabled: boolean;
  /** Called when the backend says the workspace is gone / inaccessible. */
  onWorkspaceLost: () => void;
}

/**
 * State and actions for the "local project ↔ workspace" connection. All
 * detection and backend calls happen in the extension host; this hook only
 * sends requests and tracks the latest response for the current workspace.
 */
export function useProjectConnection({ workspaceId, workspaceName, enabled, onWorkspaceLost }: Options) {
  const [context, setContext] = useState<ProjectContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [action, setAction] = useState<ProjectAction | null>(null);
  const [error, setError] = useState<ProjectError | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsLoading, setProjectsLoading] = useState(false);

  const workspaceRef = useRef(workspaceId);
  const workspaceNameRef = useRef(workspaceName);
  const latestRequest = useRef<string | null>(null);
  const onLostRef = useRef(onWorkspaceLost);

  // Keep the once-registered message listener reading the latest values.
  useEffect(() => {
    workspaceNameRef.current = workspaceName;
    onLostRef.current = onWorkspaceLost;
  });

  const send = useCallback((type: string, payload: Record<string, unknown> = {}) => {
    const wsId = workspaceRef.current;
    if (!wsId) return null;
    const requestId = createId();
    vscode.postMessage({ type, requestId, workspaceId: wsId, ...payload });
    return requestId;
  }, []);

  const refresh = useCallback(() => {
    const requestId = send('project.context');
    if (!requestId) return;
    latestRequest.current = requestId;
    setLoading(true);
    setError(null);
  }, [send]);

  const runAction = useCallback(
    (kind: ProjectAction, payload: Record<string, unknown>) => {
      const requestId = send(`project.${kind}`, payload);
      if (!requestId) return;
      latestRequest.current = requestId;
      setAction(kind);
      setError(null);
      setNotice(null);
    },
    [send],
  );

  const folderUri = context?.selectedFolder?.uri;

  const actions = {
    refresh,
    selectFolder: (uri: string) => runAction('selectFolder', { folderUri: uri }),
    register: () => folderUri && runAction('register', { folderUri }),
    link: (projectId: string) => folderUri && runAction('link', { folderUri, projectId }),
    unlink: () => folderUri && runAction('unlink', { folderUri }),
    loadProjects: () => {
      if (send('project.list')) setProjectsLoading(true);
    },
    clearNotice: () => setNotice(null),
  };

  // Reset and reload whenever the workspace changes.
  useEffect(() => {
    workspaceRef.current = workspaceId;
    setContext(null);
    setProjects(null);
    setNotice(null);
    setError(null);
    setAction(null);
    latestRequest.current = null;
    if (enabled && workspaceId) refresh();
  }, [workspaceId, enabled, refresh]);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const message = event.data as ProjectResultMessage | { type: 'project.foldersChanged' };
      if (!message || typeof message.type !== 'string') return;

      if (message.type === 'project.foldersChanged') {
        if (workspaceRef.current) refresh();
        return;
      }
      if (message.type !== 'project.result') return;

      // Drop responses for a workspace the user has switched away from.
      if (message.context?.workspaceId !== workspaceRef.current) return;

      if (message.operation === 'project.list') {
        setProjectsLoading(false);
        if (message.ok) setProjects(Array.isArray(message.data) ? (message.data as Project[]) : []);
        else setNotice({ kind: 'error', text: projectErrorMessage(message.error) });
        return;
      }

      // Context-producing operations: only the latest request counts.
      if (message.requestId !== latestRequest.current) return;
      latestRequest.current = null;
      setLoading(false);
      setAction(null);

      if (!message.ok) {
        if (isWorkspaceLost(message.error)) {
          onLostRef.current();
          return;
        }
        // Keep the last good context visible for failed actions; only a
        // failed refresh replaces the panel with the error state.
        if (message.operation === 'project.context') setError(message.error ?? {});
        else setNotice({ kind: 'error', text: projectErrorMessage(message.error) });
        return;
      }

      const wsName = workspaceNameRef.current ?? 'the workspace';

      if (message.operation === 'project.register') {
        const result = message.data as { context: ProjectContext; alreadyRegistered: boolean };
        setContext(result.context);
        const name = result.context.project?.name ?? 'Project';
        setNotice({
          kind: 'success',
          text: result.alreadyRegistered
            ? `${name} was already registered in ${wsName}. Connected to it.`
            : `Registered ${name} in ${wsName}.`,
        });
        setProjects(null);
        return;
      }

      const next = message.data as ProjectContext;
      setContext(next);
      if (message.operation === 'project.link' && next.project) {
        setNotice({ kind: 'success', text: `Connected to ${next.project.name}.` });
      } else if (next.staleLinkRemoved) {
        setNotice({
          kind: 'error',
          text: 'The project previously linked to this folder no longer exists or is not accessible.',
        });
      }
    }

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [refresh]);

  return { context, loading, action, error, notice, projects, projectsLoading, actions };
}
