import { describe, expect, it } from 'vitest';
import { initialSelection, resolveSelection } from './workspaceSelection.ts';

const list = [{ id: 'ws-1' }, { id: 'ws-2' }];

describe('initial workspace selection after sign-in', () => {
  it('prefers the host-stored selection (survives VS Code restarts)', () => {
    expect(initialSelection('ws-2', 'ws-1')).toEqual({ current: 'ws-2', chosen: true });
    expect(initialSelection(null, 'ws-1')).toEqual({ current: null, chosen: true });
  });

  it('falls back to webview state, then to "not chosen"', () => {
    expect(initialSelection(undefined, 'ws-1')).toEqual({ current: 'ws-1', chosen: true });
    expect(initialSelection(undefined, undefined)).toEqual({ current: null, chosen: false });
  });
});

describe('resolving the selection against the loaded workspaces', () => {
  it('keeps a restored workspace that is still accessible', () => {
    expect(resolveSelection(list, 'ws-2', true)).toEqual({ workspaceId: 'ws-2', lost: false });
  });

  it('keeps an explicit choice of personal chats', () => {
    expect(resolveSelection(list, null, true)).toEqual({ workspaceId: null, lost: false });
  });

  it('defaults to the first workspace when nothing was chosen', () => {
    expect(resolveSelection(list, null, false)).toEqual({ workspaceId: 'ws-1', lost: false });
  });

  it('reports a deleted or inaccessible workspace and switches away from it', () => {
    expect(resolveSelection(list, 'deleted', true)).toEqual({ workspaceId: 'ws-1', lost: true });
  });

  it('handles an empty workspace list', () => {
    expect(resolveSelection([], null, false)).toEqual({ workspaceId: null, lost: false });
    expect(resolveSelection([], 'gone', true)).toEqual({ workspaceId: null, lost: true });
  });
});
