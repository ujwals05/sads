/**
 * Workspace selection rules, kept pure so they can be unit tested.
 *
 * Selection values: undefined = never chosen, null = personal chats,
 * string = workspace ID.
 */

/**
 * Starting point after sign-in. The extension host's stored choice (per user,
 * survives restarts) wins over the webview's own state.
 */
export function initialSelection(
  hostSelection: string | null | undefined,
  webviewSelection: string | null | undefined,
): { current: string | null; chosen: boolean } {
  if (hostSelection !== undefined) return { current: hostSelection, chosen: true };
  if (webviewSelection !== undefined) return { current: webviewSelection, chosen: true };
  return { current: null, chosen: false };
}

/**
 * Pick the workspace to show once the list is loaded. A stored workspace that
 * is missing from the list (deleted, or the user was removed) is reported as
 * `lost` and replaced by the first available workspace.
 */
export function resolveSelection(
  workspaces: ReadonlyArray<{ id: string }>,
  current: string | null,
  chosen: boolean,
): { workspaceId: string | null; lost: boolean } {
  if (current && workspaces.some((w) => w.id === current)) {
    return { workspaceId: current, lost: false };
  }
  if (current === null && chosen) {
    return { workspaceId: null, lost: false };
  }
  return { workspaceId: workspaces[0]?.id ?? null, lost: current !== null };
}
