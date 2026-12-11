import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { createId, vscode } from '../lib/vscode.ts';
import { conversationFor, initialPlayground, playgroundReducer } from '../lib/aiPlayground.ts';
import type { AiErrorView, AiResponseView, AiResultMessage, AiStatusChangedMessage, AiStatusView } from '../types/ai.ts';
import type { Notice } from '../types/workspace.ts';

export type AiSettingsAction = 'key.save' | 'key.remove' | 'model.save';

/**
 * AI Settings + Playground state. All AI work happens in the extension host:
 * this hook only sends `ai.*` requests and tracks their results. It never
 * receives the API key, and nothing here is persisted (no webview state,
 * no localStorage).
 */
export function useAiAssistant() {
  const [status, setStatus] = useState<AiStatusView | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [action, setAction] = useState<AiSettingsAction | null>(null);
  const [testRequest, setTestRequest] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [playground, dispatch] = useReducer(playgroundReducer, initialPlayground);

  /** requestId → what it was for, so results can be routed. */
  const requests = useRef(new Map<string, string>());
  const playgroundRef = useRef(playground);
  useEffect(() => {
    playgroundRef.current = playground;
  });

  const send = useCallback((type: string, payload: Record<string, unknown> = {}, tag: string = type) => {
    const requestId = createId();
    requests.current.set(requestId, tag);
    vscode.postMessage({ type, requestId, ...payload });
    return requestId;
  }, []);

  const refresh = useCallback(() => {
    setStatusError(null);
    send('ai.status');
  }, [send]);

  const actions = {
    refresh,
    /** The key is posted once to the extension host and not kept anywhere in the webview. */
    saveKey: (apiKey: string) => {
      setAction('key.save');
      setNotice(null);
      send('ai.key.save', { apiKey });
    },
    removeKey: () => {
      setAction('key.remove');
      setNotice(null);
      send('ai.key.remove');
    },
    saveModel: (model: string) => {
      setAction('model.save');
      setNotice(null);
      send('ai.model.save', { model });
    },
    testConnection: () => {
      setNotice(null);
      setTestRequest(send('ai.test'));
    },
    cancelTest: () => {
      if (testRequest) vscode.postMessage({ type: 'ai.cancel', requestId: testRequest });
    },
    sendPrompt: (text: string) => {
      const prompt = text.trim();
      if (!prompt || playgroundRef.current.pending) return;
      const messages = conversationFor(playgroundRef.current.entries, prompt);
      const requestId = send('ai.prompt', { messages }, 'ai.prompt');
      dispatch({ type: 'send', requestId, text: prompt, startedAt: Date.now() });
    },
    cancelPrompt: () => {
      const pending = playgroundRef.current.pending;
      if (!pending) return;
      vscode.postMessage({ type: 'ai.cancel', requestId: pending.requestId });
      dispatch({ type: 'cancel', requestId: pending.requestId });
    },
    clearPlayground: () => {
      const pending = playgroundRef.current.pending;
      if (pending) vscode.postMessage({ type: 'ai.cancel', requestId: pending.requestId });
      dispatch({ type: 'clear' });
    },
    copy: (id: string, text: string) => {
      send('ai.copy', { text }, `copy:${id}`);
    },
    clearNotice: () => setNotice(null),
  };

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const message = event.data as AiResultMessage | AiStatusChangedMessage;
      if (!message || typeof message.type !== 'string') return;

      if (message.type === 'ai.status.changed') {
        setStatus(message.data);
        return;
      }
      if (message.type !== 'ai.result') return;

      const tag = requests.current.get(message.requestId);
      if (!tag) return;
      requests.current.delete(message.requestId);
      const error: AiErrorView | undefined = message.ok ? undefined : message.error;
      const data = (message.ok ? message.data : undefined) as Record<string, unknown> | undefined;

      if (tag === 'ai.prompt') {
        if (message.ok) dispatch({ type: 'response', requestId: message.requestId, response: data as unknown as AiResponseView });
        else dispatch({ type: 'failure', requestId: message.requestId, error: error! });
        return;
      }

      if (tag.startsWith('copy:')) {
        if (message.ok) {
          const id = tag.slice('copy:'.length);
          setCopiedId(id);
          setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1500);
        } else {
          setNotice({ kind: 'error', text: error!.message });
        }
        return;
      }

      if (tag === 'ai.status') {
        if (message.ok) setStatus(data as unknown as AiStatusView);
        else setStatusError(error!.message);
        return;
      }

      if (tag === 'ai.test') {
        setTestRequest((current) => (current === message.requestId ? null : current));
        if (message.ok) setStatus(data as unknown as AiStatusView);
        else if (error!.code === 'cancelled') setNotice({ kind: 'error', text: error!.message === 'The AI request was cancelled.' ? 'Connection test cancelled.' : error!.message });
        else setNotice({ kind: 'error', text: error!.message });
        return;
      }

      // Settings mutations.
      setAction(null);
      if (!message.ok) {
        setNotice({ kind: 'error', text: error!.message });
        return;
      }
      const next = (data?.status as AiStatusView | undefined) ?? null;
      if (next) setStatus(next);
      if (tag === 'ai.key.save') {
        setNotice({
          kind: 'success',
          text: data?.replaced ? 'API key updated in VS Code secure storage.' : 'API key saved to VS Code secure storage.',
        });
      } else if (tag === 'ai.key.remove') {
        setNotice({ kind: 'success', text: 'API key removed from VS Code secure storage.' });
      } else if (tag === 'ai.model.save') {
        setNotice({ kind: 'success', text: next?.model ? `Model set to ${next.model}.` : 'Model cleared.' });
      }
    }

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Load the status once when the webview starts (independent of SADS sign-in).
  useEffect(() => {
    send('ai.status');
  }, [send]);

  return {
    status,
    statusError,
    action,
    testing: testRequest !== null,
    notice,
    copiedId,
    playground,
    actions,
  };
}

export type AiAssistant = ReturnType<typeof useAiAssistant>;
