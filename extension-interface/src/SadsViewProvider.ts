
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';

import { ApiClient, ApiClientError } from './backend/apiClient';
import { AuthService } from './backend/authService';
import type { ApiEnvelope, AuthUser } from './backend/authTypes';
import { TokenStorage } from './backend/tokenStorage';
import type {
  AssignableRole,
  Conversation,
  ConversationDetails,
  MessageExchange,
  Workspace,
  WorkspaceDetails,
  WorkspaceMember,
  UserSearchResponse,
} from './workspace/workspaceTypes';
import { ExtensionStateStore } from './project/localState';
import {
  ProjectConnectionError,
  ProjectConnectionService,
  type OpenFolders,
} from './project/projectConnectionService';
import { detectProject, ProjectDetectionError } from './project/projectDetector';
import type { Project, RegisterProjectBody } from './project/projectTypes';
import {
  resolveRegisteredProjectRoot,
  type RegisteredProjectRoot,
} from './context/scanner';
import { isAiMessage, type AiWebviewController } from './ai/webview';

interface PromptMessage {
  type: 'chat.prompt';
  requestId: string;
  conversationId: string;
  text: string;
}

interface CancelMessage {
  type: 'task.cancel';
  requestId: string;
}

interface BackendHealthMessage {
  type: 'backend.health';
  requestId: string;
}

interface AuthLoginMessage {
  type: 'auth.login';
  requestId: string;
  email: string;
  password: string;
}

interface AuthRegisterMessage {
  type: 'auth.register';
  requestId: string;
  email: string;
  password: string;
}

interface AuthRestoreMessage {
  type: 'auth.restore';
  requestId: string;
}

interface AuthLogoutMessage {
  type: 'auth.logout';
  requestId: string;
}

interface AuthMeMessage {
  type: 'auth.me';
  requestId: string;
}

type AuthMessage =
  | AuthLoginMessage
  | AuthRegisterMessage
  | AuthRestoreMessage
  | AuthLogoutMessage
  | AuthMeMessage;

type WorkspaceMessage =
  | { type: 'workspace.list'; requestId: string }
  | { type: 'workspace.get'; requestId: string; workspaceId: string }
  | {
      type: 'workspace.create';
      requestId: string;
      name: string;
      description?: string | null;
      rootPath?: string | null;
    }
  | {
      type: 'workspace.update';
      requestId: string;
      workspaceId: string;
      name?: string;
      description?: string | null;
      rootPath?: string | null;
    }
  | { type: 'workspace.delete'; requestId: string; workspaceId: string }
  | {
      type: 'workspace.member.add';
      requestId: string;
      workspaceId: string;
      userId: string;
      role: AssignableRole;
    }
  | {
      type: 'workspace.member.remove';
      requestId: string;
      workspaceId: string;
      userId: string;
    }
  | {
      type: 'workspace.member.updateRole';
      requestId: string;
      workspaceId: string;
      userId: string;
      role: AssignableRole;
    }
  | {
      type: 'workspace.transferOwnership';
      requestId: string;
      workspaceId: string;
      userId: string;
    }
  | { type: 'workspace.detectPath'; requestId: string }
  | { type: 'workspace.select'; requestId: string; workspaceId: string | null };

type ProjectMessage =
  | { type: 'project.context'; requestId: string; workspaceId: string }
  | { type: 'project.selectFolder'; requestId: string; workspaceId: string; folderUri: string }
  | { type: 'project.register'; requestId: string; workspaceId: string; folderUri: string }
  | {
      type: 'project.link';
      requestId: string;
      workspaceId: string;
      folderUri: string;
      projectId: string;
    }
  | { type: 'project.unlink'; requestId: string; workspaceId: string; folderUri: string }
  | { type: 'project.list'; requestId: string; workspaceId: string };

interface UserSearchMessage {
  type: 'user.search';
  requestId: string;
  query: string;
  workspaceId?: string;
  page?: number;
  limit?: number;
}

type ConversationMessage =
  | { type: 'conversation.list'; requestId: string; workspaceId: string | null }
  | { type: 'conversation.create'; requestId: string; workspaceId: string | null }
  | { type: 'conversation.get'; requestId: string; conversationId: string }
  | {
      type: 'conversation.rename';
      requestId: string;
      conversationId: string;
      title: string;
    }
  | { type: 'conversation.delete'; requestId: string; conversationId: string };

type WebviewMessage =
  | PromptMessage
  | CancelMessage
  | BackendHealthMessage
  | AuthMessage
  | WorkspaceMessage
  | ConversationMessage
  | ProjectMessage
  | UserSearchMessage;

const WORKSPACE_TYPES = new Set<string>([
  'workspace.list',
  'workspace.get',
  'workspace.create',
  'workspace.update',
  'workspace.delete',
  'workspace.member.add',
  'workspace.member.remove',
  'workspace.member.updateRole',
  'workspace.transferOwnership',
  'workspace.detectPath',
  'workspace.select',
]);

const PROJECT_TYPES = new Set<string>([
  'project.context',
  'project.selectFolder',
  'project.register',
  'project.link',
  'project.unlink',
  'project.list',
]);

const CONVERSATION_TYPES = new Set<string>([
  'conversation.list',
  'conversation.create',
  'conversation.get',
  'conversation.rename',
  'conversation.delete',
]);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * IDs from the webview are interpolated into URL paths, so only well-formed
 * UUIDs are accepted. The backend still performs the real authorization.
 */
function requireId(value: unknown, label: string): string {
  if (typeof value === 'string' && UUID_PATTERN.test(value)) {
    return value;
  }
  throw new ApiClientError(`Invalid ${label}.`, 0, 'INVALID_ID');
}

function optionalId(value: unknown, label: string): string | null {
  return value === null || value === undefined || value === ''
    ? null
    : requireId(value, label);
}

function requireString(value: unknown, label: string): string {
  if (typeof value === 'string' && value.length > 0 && value.length <= 4096) {
    return value;
  }
  throw new ApiClientError(`Invalid ${label}.`, 0, 'INVALID_INPUT');
}

/** Open folders the extension can read; virtual file systems are reported separately. */
function openFolders(): OpenFolders {
  const supported: OpenFolders['supported'] = [];
  const unsupported: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme === 'file') {
      supported.push({ uri: folder.uri.toString(), name: folder.name, fsPath: folder.uri.fsPath });
    } else {
      unsupported.push(folder.name);
    }
  }
  return { supported, unsupported };
}

function toErrorPayload(error: unknown, fallbackCode: string, fallbackMessage: string) {
  const isApiError = error instanceof ApiClientError;
  return {
    code: isApiError
      ? error.code ?? fallbackCode
      : error instanceof ProjectConnectionError
        ? error.code
        : error instanceof ProjectDetectionError
          ? 'FOLDER_UNAVAILABLE'
          : fallbackCode,
    status: isApiError ? error.status : 0,
    message: error instanceof Error ? error.message : fallbackMessage,
  };
}

export class SadsViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'sads.chatView';

  private readonly apiClient: ApiClient;
  private readonly authService: AuthService;
  private readonly stateStore: ExtensionStateStore;
  /** Webview of the resolved view, used to post folder-change events. */
  private webview: vscode.Webview | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    context: vscode.ExtensionContext,
    /** AI Settings + Playground bridge (all AI requests run in the extension host). */
    private readonly ai?: AiWebviewController,
  ) {
    this.apiClient = new ApiClient(() =>
      vscode.workspace
        .getConfiguration('sads')
        .get<string>('backendUrl', 'http://localhost:5001'),
    );

    this.authService = new AuthService(
      this.apiClient,
      new TokenStorage(context.secrets),
    );

    this.stateStore = new ExtensionStateStore(
      context.globalState,
      context.workspaceState,
    );

    // Tell the webview when folders are added/removed so it re-detects.
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.webview?.postMessage({ type: 'project.foldersChanged' });
      }),
    );
  }

  /**
   * Project service bound to a webview so 401s trigger the shared session
   * refresh. `null` (e.g. from a command) still refreshes but notifies no view.
   */
  private projectService(webview: vscode.Webview | null): ProjectConnectionService {
    const authed = <T>(call: () => Promise<T>) => this.withAuth(webview, call);
    return new ProjectConnectionService({
      store: this.stateStore,
      getFolders: openFolders,
      detect: (folder) =>
        detectProject(folder, {
          getLocalIdentityKey: (root) => this.stateStore.getOrCreateLocalIdentityKey(root),
        }),
      api: {
        list: async (workspaceId, identityKey) => {
          const query = identityKey
            ? `?${new URLSearchParams({ identityKey }).toString()}`
            : '';
          const res = await authed(() =>
            this.apiClient.get<ApiEnvelope<Project[]>>(
              `/workspaces/${workspaceId}/projects${query}`,
            ),
          );
          return res.data;
        },
        get: async (workspaceId, projectId) => {
          const res = await authed(() =>
            this.apiClient.get<ApiEnvelope<Project>>(
              `/workspaces/${workspaceId}/projects/${projectId}`,
            ),
          );
          return res.data;
        },
        register: async (workspaceId, body: RegisterProjectBody) => {
          const res = await authed(() =>
            this.apiClient.post<ApiEnvelope<Project>>(
              `/workspaces/${workspaceId}/projects`,
              body,
            ),
          );
          return res.data;
        },
      },
    });
  }

  /**
   * The local folder connected to a registered project in the workspace
   * selected in the SADS panel. Used by the project scanner; reuses the
   * existing connection logic without changing it.
   */
  public async resolveRegisteredProject(): Promise<RegisteredProjectRoot> {
    const userId = this.requireUserId();
    const workspaceId = this.stateStore.getSelectedWorkspace(userId);
    if (typeof workspaceId !== 'string') {
      throw new ApiClientError(
        'Select a SADS workspace in the SADS panel first.',
        0,
        'NO_WORKSPACE_SELECTED',
      );
    }
    const context = await this.projectService(this.webview).getContext(
      userId,
      requireId(workspaceId, 'workspace ID'),
    );
    return resolveRegisteredProjectRoot(context);
  }

  private requireUserId(): string {
    const userId = this.authService.getState().user?.id;
    if (!userId) {
      throw new ApiClientError('Please sign in to SADS.', 401, 'UNAUTHENTICATED');
    }
    return userId;
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
  ): void {
    const webview = webviewView.webview;

    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(
          this.extensionUri,
          'media',
          'webview-ui',
        ),
      ],
    };

    this.webview = webview;

    // Per-view AI session: aborts in-flight AI requests when the view goes away.
    const aiSession = this.ai?.createSession((message) => webview.postMessage(message));

    webviewView.onDidDispose(() => {
      aiSession?.dispose();
      if (this.webview === webview) {
        this.webview = null;
      }
    });

    void this.loadHtml(webview).then(
      (html) => {
        webview.html = html;
      },
      (error: unknown) => {
        console.error('SADS webview failed to load:', error);

        webview.html = `
          <!doctype html>
          <html>
            <body>
              <h3>SADS UI could not be loaded</h3>
              <p>Build the React frontend and reload the extension.</p>
            </body>
          </html>
        `;
      },
    );

    const cancelled = new Set<string>();

    webview.onDidReceiveMessage(
      async (message: WebviewMessage) => {
        if (!message || typeof message.type !== 'string') {
          return;
        }

        // 0. AI Settings and Playground (keys are only ever received, never sent back).
        if (isAiMessage(message)) {
          await aiSession?.handle(message);
          return;
        }

        // 1. Backend health check
        if (
          message.type === 'backend.health' &&
          typeof message.requestId === 'string'
        ) {
          const requestId = message.requestId;

          try {
            const configuredUrl = vscode.workspace
              .getConfiguration('sads')
              .get<string>(
                'backendUrl',
                'http://localhost:5001',
              );

            const baseUrl = configuredUrl.replace(/\/+$/, '');

            const response = await fetch(
              `${baseUrl}/api/v1/health`,
              { signal: AbortSignal.timeout(5001) },
            );

            const responseText = await response.text();

            await webview.postMessage({
              type: 'backend.health.result',
              requestId,
              ok: response.ok,
              status: response.status,
              text: responseText.slice(0, 2000),
            });
          } catch (error: unknown) {
            await webview.postMessage({
              type: 'backend.health.result',
              requestId,
              ok: false,
              text:
                error instanceof Error
                  ? error.message
                  : 'Unable to connect to the backend.',
            });
          }

          return;
        }

        // 2. Authentication operations
        if (
          message.type === 'auth.login' ||
          message.type === 'auth.register' ||
          message.type === 'auth.restore' ||
          message.type === 'auth.logout' ||
          message.type === 'auth.me'
        ) {
          await this.handleAuthMessage(webview, message);
          return;
        }

        // 3. Workspace operations
        if (WORKSPACE_TYPES.has(message.type)) {
          await this.handleWorkspaceMessage(webview, message as WorkspaceMessage);
          return;
        }

        // 3b. Local project detection and registration
        if (PROJECT_TYPES.has(message.type)) {
          await this.handleProjectMessage(webview, message as ProjectMessage);
          return;
        }

        // 4. Conversation (chat session) operations
        if (CONVERSATION_TYPES.has(message.type)) {
          await this.handleConversationMessage(
            webview,
            message as ConversationMessage,
          );
          return;
        }

        // 5. User search operations
        if (message.type === 'user.search') {
          await this.handleUserSearchMessage(webview, message);
          return;
        }

        // 6. Cancel a chat task
        if (
          message.type === 'task.cancel' &&
          typeof message.requestId === 'string'
        ) {
          cancelled.add(message.requestId);

          await webview.postMessage({
            type: 'task.cancelled',
            requestId: message.requestId,
          });

          return;
        }

        // 7. Chat prompts: persisted through the backend.
        if (
          message.type !== 'chat.prompt' ||
          typeof message.text !== 'string' ||
          typeof message.requestId !== 'string'
        ) {
          return;
        }

        const { requestId, text } = message;

        try {
          const conversationId = requireId(message.conversationId, 'conversation ID');

          const res = await this.withAuth(webview, () =>
            this.apiClient.post<ApiEnvelope<MessageExchange>>(
              `/conversations/${conversationId}/messages`,
              { content: text, clientRequestId: requestId },
              { signal: AbortSignal.timeout(60_000) },
            ),
          );

          // A cancelled request is still saved server-side; the UI simply
          // ignores the reply and will see it when the chat is reloaded.
          if (cancelled.delete(requestId)) {
            return;
          }

          await webview.postMessage({
            type: 'assistant.reply',
            requestId,
            text: res.data.assistantMessage?.content ?? '',
            data: res.data,
          });
        } catch (error: unknown) {
          if (cancelled.delete(requestId)) {
            return;
          }

          await webview.postMessage({
            type: 'task.error',
            requestId,
            text:
              error instanceof Error
                ? error.message
                : 'The message could not be sent.',
          });
        }
      },
    );
  }

  /**
   * Run an authenticated API call. If the short-lived access token has
   * expired, refresh the session once and retry; if the refresh token is no
   * longer valid either, tell the webview the session ended.
   */
  private async withAuth<T>(
    webview: vscode.Webview | null,
    call: () => Promise<T>,
  ): Promise<T> {
    try {
      return await call();
    } catch (error: unknown) {
      if (
        !(error instanceof ApiClientError) ||
        error.status !== 401 ||
        this.authService.getState().status !== 'authenticated'
      ) {
        throw error;
      }

      const user = await this.authService.restoreSession();

      if (!user) {
        await webview?.postMessage({
          type: 'auth.result',
          operation: 'auth.expired',
          requestId: '',
          ok: true,
          user: null,
        });
        throw error;
      }

      return call();
    }
  }

  private async handleAuthMessage(
    webview: vscode.Webview,
    message: AuthMessage,
  ): Promise<void> {
    try {
      let user: AuthUser | null = null;

      switch (message.type) {
        case 'auth.login': {
          user = await this.authService.login(
            message.email,
            message.password,
          );
          break;
        }

        case 'auth.register': {
          user = await this.authService.register(
            message.email,
            message.password,
          );
          break;
        }

        case 'auth.restore': {
          user = await this.authService.restoreSession();
          break;
        }

        case 'auth.logout': {
          await this.authService.logout();
          user = null;
          break;
        }

        case 'auth.me': {
          user = await this.authService.getCurrentUser();
          break;
        }
      }

      await webview.postMessage({
        type: 'auth.result',
        operation: message.type,
        requestId: message.requestId,
        ok: true,
        user,
      });
    } catch (error: unknown) {
      const isApiError = error instanceof ApiClientError;

      await webview.postMessage({
        type: 'auth.result',
        operation: message.type,
        requestId: message.requestId,
        ok: false,
        error: {
          code: isApiError ? error.code : 'AUTH_ERROR',
          status: isApiError ? error.status : 0,
          message:
            error instanceof Error
              ? error.message
              : 'Authentication failed. Please try again.',
        },
      });
    }
  }


  private async handleWorkspaceMessage(
    webview: vscode.Webview,
    message: WorkspaceMessage,
  ): Promise<void> {
    try {
      let data: unknown = null;

      switch (message.type) {
        case 'workspace.detectPath': {
          // Only a suggestion for the "root path" field: prefer the folder
          // chosen for the project panel, then a single open folder.
          const { supported } = openFolders();
          const chosen = this.stateStore.getSelectedFolder();
          const folder =
            supported.find((f) => f.uri === chosen) ??
            (supported.length === 1 ? supported[0] : undefined);
          data = { path: folder?.fsPath ?? '' };
          break;
        }

        case 'workspace.list': {
          const res = await this.withAuth(webview, () =>
            this.apiClient.get<ApiEnvelope<Workspace[]>>('/workspaces'),
          );
          data = res.data;
          // Restored selection (per user; survives VS Code restarts). The
          // webview validates it against the list it just received.
          const userId = this.authService.getState().user?.id;
          await webview.postMessage({
            type: 'workspace.result',
            operation: message.type,
            requestId: message.requestId,
            ok: true,
            data,
            selectedWorkspaceId: userId
              ? this.stateStore.getSelectedWorkspace(userId)
              : undefined,
          });
          return;
        }

        case 'workspace.select': {
          const workspaceId = optionalId(message.workspaceId, 'workspace ID');
          await this.stateStore.setSelectedWorkspace(this.requireUserId(), workspaceId);
          data = { workspaceId };
          break;
        }

        case 'workspace.get': {
          const workspaceId = requireId(message.workspaceId, 'workspace ID');
          const res = await this.withAuth(webview, () =>
            this.apiClient.get<ApiEnvelope<WorkspaceDetails>>(
              `/workspaces/${workspaceId}`,
            ),
          );
          data = res.data;
          break;
        }

        case 'workspace.create': {
          const res = await this.withAuth(webview, () =>
            this.apiClient.post<ApiEnvelope<Workspace>>('/workspaces', {
              name: message.name,
              description: message.description ?? null,
              rootPath: message.rootPath ?? null,
            }),
          );
          data = res.data;
          break;
        }

        case 'workspace.update': {
          const workspaceId = requireId(message.workspaceId, 'workspace ID');
          const res = await this.withAuth(webview, () =>
            this.apiClient.patch<ApiEnvelope<Workspace>>(
              `/workspaces/${workspaceId}`,
              {
                name: message.name,
                description: message.description,
                rootPath: message.rootPath,
              },
            ),
          );
          data = res.data;
          break;
        }

        case 'workspace.delete': {
          const workspaceId = requireId(message.workspaceId, 'workspace ID');
          await this.withAuth(webview, () =>
            this.apiClient.delete(`/workspaces/${workspaceId}`),
          );
          data = { workspaceId };
          break;
        }

        case 'workspace.member.add': {
          const workspaceId = requireId(message.workspaceId, 'workspace ID');
          const userId = requireId(message.userId, 'user ID');
          const res = await this.withAuth(webview, () =>
            this.apiClient.post<ApiEnvelope<WorkspaceMember>>(
              `/workspaces/${workspaceId}/members`,
              { userId, role: message.role },
            ),
          );
          data = res.data;
          break;
        }

        case 'workspace.member.remove': {
          const workspaceId = requireId(message.workspaceId, 'workspace ID');
          const userId = requireId(message.userId, 'user ID');
          await this.withAuth(webview, () =>
            this.apiClient.delete(`/workspaces/${workspaceId}/members/${userId}`),
          );
          data = { workspaceId, userId };
          break;
        }

        case 'workspace.member.updateRole': {
          const workspaceId = requireId(message.workspaceId, 'workspace ID');
          const userId = requireId(message.userId, 'user ID');
          const res = await this.withAuth(webview, () =>
            this.apiClient.patch<ApiEnvelope<WorkspaceMember>>(
              `/workspaces/${workspaceId}/members/${userId}`,
              { role: message.role },
            ),
          );
          data = res.data;
          break;
        }

        case 'workspace.transferOwnership': {
          const workspaceId = requireId(message.workspaceId, 'workspace ID');
          const userId = requireId(message.userId, 'user ID');
          const res = await this.withAuth(webview, () =>
            this.apiClient.post<ApiEnvelope<WorkspaceMember[]>>(
              `/workspaces/${workspaceId}/transfer-ownership`,
              { userId },
            ),
          );
          data = res.data;
          break;
        }
      }

      await webview.postMessage({
        type: 'workspace.result',
        operation: message.type,
        requestId: message.requestId,
        ok: true,
        data,
      });
    } catch (error: unknown) {
      await webview.postMessage({
        type: 'workspace.result',
        operation: message.type,
        requestId: message.requestId,
        ok: false,
        error: toErrorPayload(error, 'WORKSPACE_ERROR', 'Workspace operation failed.'),
      });
    }
  }

  private async handleProjectMessage(
    webview: vscode.Webview,
    message: ProjectMessage,
  ): Promise<void> {
    // Echo the workspace so the webview can drop responses for a workspace
    // the user has since switched away from.
    const context = { workspaceId: message.workspaceId };

    try {
      const userId = this.requireUserId();
      // The backend re-checks membership for every call; this only guards
      // the URL path.
      const workspaceId = requireId(message.workspaceId, 'workspace ID');
      const service = this.projectService(webview);
      let data: unknown = null;

      switch (message.type) {
        case 'project.context':
          data = await service.getContext(userId, workspaceId);
          break;

        case 'project.selectFolder':
          data = await service.selectFolder(
            userId,
            workspaceId,
            requireString(message.folderUri, 'folder'),
          );
          break;

        case 'project.register':
          data = await service.register(
            userId,
            workspaceId,
            requireString(message.folderUri, 'folder'),
          );
          break;

        case 'project.link':
          data = await service.link(
            userId,
            workspaceId,
            requireString(message.folderUri, 'folder'),
            requireId(message.projectId, 'project ID'),
          );
          break;

        case 'project.unlink':
          data = await service.unlink(
            userId,
            workspaceId,
            requireString(message.folderUri, 'folder'),
          );
          break;

        case 'project.list':
          data = await service.listProjects(workspaceId);
          break;
      }

      await webview.postMessage({
        type: 'project.result',
        operation: message.type,
        requestId: message.requestId,
        ok: true,
        context,
        data,
      });
    } catch (error: unknown) {
      await webview.postMessage({
        type: 'project.result',
        operation: message.type,
        requestId: message.requestId,
        ok: false,
        context,
        error: toErrorPayload(error, 'PROJECT_ERROR', 'Project operation failed.'),
      });
    }
  }

  private async handleConversationMessage(
    webview: vscode.Webview,
    message: ConversationMessage,
  ): Promise<void> {
    // Echo the scope back so the webview can ignore stale responses (e.g. a
    // conversation list that arrives after the user switched workspace).
    const context = {
      workspaceId: 'workspaceId' in message ? message.workspaceId ?? null : undefined,
      conversationId: 'conversationId' in message ? message.conversationId : undefined,
    };

    try {
      let data: unknown = null;

      switch (message.type) {
        case 'conversation.list': {
          const workspaceId = optionalId(message.workspaceId, 'workspace ID');
          const query = workspaceId ? `?workspaceId=${workspaceId}` : '';
          const res = await this.withAuth(webview, () =>
            this.apiClient.get<ApiEnvelope<Conversation[]>>(`/conversations${query}`),
          );
          data = res.data;
          break;
        }

        case 'conversation.create': {
          const workspaceId = optionalId(message.workspaceId, 'workspace ID');
          const res = await this.withAuth(webview, () =>
            this.apiClient.post<ApiEnvelope<Conversation>>('/conversations', {
              workspaceId,
            }),
          );
          data = res.data;
          break;
        }

        case 'conversation.get': {
          const conversationId = requireId(message.conversationId, 'conversation ID');
          const res = await this.withAuth(webview, () =>
            this.apiClient.get<ApiEnvelope<ConversationDetails>>(
              `/conversations/${conversationId}`,
            ),
          );
          data = res.data;
          break;
        }

        case 'conversation.rename': {
          const conversationId = requireId(message.conversationId, 'conversation ID');
          const res = await this.withAuth(webview, () =>
            this.apiClient.patch<ApiEnvelope<Conversation>>(
              `/conversations/${conversationId}`,
              { title: message.title },
            ),
          );
          data = res.data;
          break;
        }

        case 'conversation.delete': {
          const conversationId = requireId(message.conversationId, 'conversation ID');
          await this.withAuth(webview, () =>
            this.apiClient.delete(`/conversations/${conversationId}`),
          );
          data = { conversationId };
          break;
        }
      }

      await webview.postMessage({
        type: 'conversation.result',
        operation: message.type,
        requestId: message.requestId,
        ok: true,
        context,
        data,
      });
    } catch (error: unknown) {
      await webview.postMessage({
        type: 'conversation.result',
        operation: message.type,
        requestId: message.requestId,
        ok: false,
        context,
        error: toErrorPayload(error, 'CONVERSATION_ERROR', 'Conversation operation failed.'),
      });
    }
  }

  private async handleUserSearchMessage(
    webview: vscode.Webview,
    message: UserSearchMessage,
  ): Promise<void> {
    try {
      const queryParams = new URLSearchParams({
        q: String(message.query ?? ''),
        page: String(message.page ?? 1),
        limit: String(message.limit ?? 10),
      });

      if (message.workspaceId) {
        queryParams.set('workspaceId', requireId(message.workspaceId, 'workspace ID'));
      }

      const res = await this.withAuth(webview, () =>
        this.apiClient.get<UserSearchResponse>(
          `/users/search?${queryParams.toString()}`,
        ),
      );

      await webview.postMessage({
        type: 'user.search.result',
        requestId: message.requestId,
        ok: true,
        data: res.data,
        pagination: res.pagination,
      });
    } catch (error: unknown) {
      await webview.postMessage({
        type: 'user.search.result',
        requestId: message.requestId,
        ok: false,
        error: toErrorPayload(error, 'SEARCH_ERROR', 'Failed to search users.'),
      });
    }
  }

  private async loadHtml(
    webview: vscode.Webview,
  ): Promise<string> {
    const outputDir = vscode.Uri.joinPath(
      this.extensionUri,
      'media',
      'webview-ui',
    );

    const indexUri = vscode.Uri.joinPath(
      outputDir,
      'index.html',
    );

    let html = await fs.readFile(indexUri.fsPath, 'utf8');

    const assetPattern =
      /((?:src|href)=["'])\.\/(assets\/[^"']+)(["'])/g;

    html = html.replace(
      assetPattern,
      (
        _match,
        prefix: string,
        assetPath: string,
        suffix: string,
      ) => {
        const assetUri = vscode.Uri.joinPath(
          outputDir,
          ...assetPath.split('/'),
        );

        return `${prefix}${webview.asWebviewUri(assetUri)}${suffix}`;
      },
    );

    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src ${webview.cspSource}`,
      `font-src ${webview.cspSource}`,
    ].join('; ');

    html = html.replace(
      '<head>',
      `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`,
    );

    return html;
  }
}
