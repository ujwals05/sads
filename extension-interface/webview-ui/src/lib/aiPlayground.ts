import type { AiErrorView, AiResponseView } from '../types/ai.ts';

/**
 * AI Playground session state (in memory only: never persisted to webview
 * state, localStorage or the backend). Pure reducer so it can be unit tested.
 */

export type PlaygroundEntry =
  | {
      id: string;
      kind: 'user';
      text: string;
      /** answered = part of the conversation sent with follow-up prompts. */
      status: 'pending' | 'answered' | 'failed' | 'cancelled';
    }
  | { id: string; kind: 'assistant'; text: string; response: AiResponseView }
  | { id: string; kind: 'error'; error: AiErrorView; prompt: string }
  | { id: string; kind: 'cancelled' };

export interface PlaygroundState {
  entries: PlaygroundEntry[];
  /** The request currently waiting for Gemini, if any (one at a time). */
  pending: { requestId: string; startedAt: number } | null;
}

export type PlaygroundAction =
  | { type: 'send'; requestId: string; text: string; startedAt: number }
  | { type: 'response'; requestId: string; response: AiResponseView }
  | { type: 'failure'; requestId: string; error: AiErrorView }
  | { type: 'cancel'; requestId: string }
  | { type: 'clear' };

export const initialPlayground: PlaygroundState = { entries: [], pending: null };

function settle(state: PlaygroundState, requestId: string, status: 'answered' | 'failed' | 'cancelled', extra: PlaygroundEntry | null): PlaygroundState {
  // Results for anything but the current request (e.g. after cancel or clear) are ignored.
  if (state.pending?.requestId !== requestId) return state;
  const entries = state.entries.map((entry) =>
    entry.kind === 'user' && entry.id === requestId ? { ...entry, status } : entry,
  );
  return { entries: extra ? [...entries, extra] : entries, pending: null };
}

export function playgroundReducer(state: PlaygroundState, action: PlaygroundAction): PlaygroundState {
  switch (action.type) {
    case 'send':
      if (state.pending || action.text.trim() === '') return state;
      return {
        entries: [...state.entries, { id: action.requestId, kind: 'user', text: action.text, status: 'pending' }],
        pending: { requestId: action.requestId, startedAt: action.startedAt },
      };
    case 'response':
      return settle(state, action.requestId, 'answered', {
        id: `${action.requestId}-reply`,
        kind: 'assistant',
        text: action.response.text,
        response: action.response,
      });
    case 'failure': {
      if (action.error.code === 'cancelled') {
        return settle(state, action.requestId, 'cancelled', { id: `${action.requestId}-cancelled`, kind: 'cancelled' });
      }
      const prompt = state.entries.find((e) => e.kind === 'user' && e.id === action.requestId);
      return settle(state, action.requestId, 'failed', {
        id: `${action.requestId}-error`,
        kind: 'error',
        error: action.error,
        prompt: prompt?.kind === 'user' ? prompt.text : '',
      });
    }
    case 'cancel':
      return settle(state, action.requestId, 'cancelled', { id: `${action.requestId}-cancelled`, kind: 'cancelled' });
    case 'clear':
      return initialPlayground;
  }
}

/**
 * The conversation sent to Gemini for a new prompt: earlier answered prompts
 * and their replies, then the new prompt. Failed or cancelled prompts are left
 * out so the model only sees exchanges that actually happened.
 */
export function conversationFor(entries: PlaygroundEntry[], prompt: string): Array<{ role: 'user' | 'assistant'; content: string }> {
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const entry of entries) {
    if (entry.kind === 'user' && entry.status === 'answered') history.push({ role: 'user', content: entry.text });
    else if (entry.kind === 'assistant') history.push({ role: 'assistant', content: entry.text });
  }
  history.push({ role: 'user', content: prompt });
  return history;
}
