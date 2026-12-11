import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Ban, Bot, Check, Copy, RotateCcw, Settings2, Sparkles, Trash2, User } from 'lucide-react';
import PromptComposer from '../PromptComposer.tsx';
import NoticeBanner from '../workspace/NoticeBanner.tsx';
import Markdown from './Markdown.tsx';
import { formatDuration, formatNumber } from '../../lib/aiStatus.ts';
import type { AiAssistant } from '../../hooks/useAiAssistant.ts';
import type { AiResponseView } from '../../types/ai.ts';

interface AiPlaygroundProps {
  ai: AiAssistant;
  onOpenSettings: () => void;
}

/** Live "12.3 s" counter while a request is running. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, []);
  return <>{formatDuration(Math.max(0, now - since))}</>;
}

function ResponseMeta({ response }: { response: AiResponseView }) {
  const usage = response.usage;
  const items: Array<[string, string, string?]> = [
    ['Model', response.model],
    ['Time', formatDuration(response.elapsedMs)],
    ['In', usage ? formatNumber(usage.inputTokens) : '—', 'Input tokens'],
    ['Out', usage ? formatNumber(usage.outputTokens) : '—', 'Output tokens (including thinking)'],
    ['Total', usage ? formatNumber(usage.totalTokens) : '—', 'Total tokens'],
  ];
  return (
    <div className="ai-response-meta" aria-label="Response details">
      {items.map(([label, value, title]) => (
        <span key={label} title={title ?? label}>
          <span className="ai-meta-label">{label}</span> {value}
        </span>
      ))}
      {response.responseId && (
        <span title="Response ID">
          <span className="ai-meta-label">ID</span> <span className="ai-meta-mono">{response.responseId}</span>
        </span>
      )}
    </div>
  );
}

/**
 * Interactive prompt playground for the configured model. Conversation
 * history lives only in memory for the current session.
 */
export default function AiPlayground({ ai, onOpenSettings }: AiPlaygroundProps) {
  const { status, playground, copiedId, notice, actions } = ai;
  const bottomRef = useRef<HTMLDivElement>(null);
  const ready = Boolean(status?.keyConfigured && status.model);
  const busy = playground.pending !== null;
  const providerName = status?.providerName ?? 'Gemini';

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [playground.entries.length, busy]);

  return (
    <div className="chat-panel ai-playground" aria-label="AI Playground">
      <div className="ai-playground-bar">
        <div className="ai-provider">
          <span className="ai-provider-icon small"><Sparkles size={13} /></span>
          <div>
            <strong>Playground</strong>
            <span className="ai-muted" title={status?.model ?? undefined}>
              {status ? `${providerName} · ${status.model ?? 'no model selected'}` : 'Loading…'}
            </span>
          </div>
        </div>
        <div className="header-actions">
          <button type="button" className="icon-button" onClick={onOpenSettings} title="AI Settings" aria-label="Open AI Settings">
            <Settings2 size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={actions.clearPlayground}
            disabled={playground.entries.length === 0}
            title="Clear session"
            aria-label="Clear playground session"
          >
            <Trash2 size={15} />
          </button>
        </div>
      </div>

      <NoticeBanner notice={notice?.kind === 'error' ? notice : null} onDismiss={actions.clearNotice} />

      {playground.entries.length === 0 && !busy ? (
        <main className="conversation empty-conversation">
          <div className="welcome-mark">
            <Sparkles size={28} />
          </div>
          <h2>AI Playground</h2>
          {ready ? (
            <p>
              Send prompts to <strong>{status!.model}</strong> and see the raw response, timing and token usage. Follow-up prompts
              include the earlier messages of this session. Nothing is saved when you leave.
            </p>
          ) : (
            <>
              <p>
                {status && !status.keyConfigured
                  ? 'Add your Gemini API key in AI Settings to start.'
                  : 'Choose a Gemini model in AI Settings to start.'}
              </p>
              <button type="button" className="primary-action-btn ai-empty-action" onClick={onOpenSettings}>
                <Settings2 size={12} /> Open AI Settings
              </button>
            </>
          )}
        </main>
      ) : (
        <main className="conversation" aria-live="polite">
          {playground.entries.map((entry) => {
            if (entry.kind === 'user') {
              return (
                <article key={entry.id} className="message user ai-message-user">
                  <div className="message-avatar"><User size={15} /></div>
                  <div className="message-content">
                    <div className="message-author">
                      You
                      {entry.status === 'failed' && <span className="ai-tag ai-tag-error">not answered</span>}
                      {entry.status === 'cancelled' && <span className="ai-tag">cancelled</span>}
                    </div>
                    <div className="message-text">{entry.text}</div>
                  </div>
                </article>
              );
            }
            if (entry.kind === 'assistant') {
              const copied = copiedId === entry.id;
              return (
                <article key={entry.id} className="message assistant ai-message-assistant">
                  <div className="message-avatar ai-avatar"><Bot size={15} /></div>
                  <div className="message-content">
                    <div className="message-author ai-author-row">
                      <span>{entry.response.providerName}</span>
                      <button
                        type="button"
                        className="text-icon-button"
                        onClick={() => actions.copy(entry.id, entry.text)}
                        title={copied ? 'Copied' : 'Copy response'}
                        aria-label={copied ? 'Response copied' : 'Copy response'}
                      >
                        {copied ? <Check size={13} /> : <Copy size={13} />}
                      </button>
                    </div>
                    <Markdown text={entry.text} idPrefix={entry.id} onCopy={actions.copy} copiedId={copiedId} />
                    <ResponseMeta response={entry.response} />
                  </div>
                </article>
              );
            }
            if (entry.kind === 'error') {
              return (
                <div key={entry.id} className="auth-alert ai-error ai-message-error" role="alert">
                  <AlertCircle size={15} className="auth-alert-icon" aria-hidden="true" />
                  <div className="auth-alert-content">
                    <span className="auth-alert-message">{entry.error.message}</span>
                    <code className="ai-diagnostics">{entry.error.diagnostics}</code>
                    <div className="ai-error-actions">
                      {entry.prompt && (
                        <button type="button" className="secondary-btn compact-btn" onClick={() => actions.sendPrompt(entry.prompt)} disabled={busy || !ready}>
                          <RotateCcw size={11} /> Retry
                        </button>
                      )}
                      {['not-configured', 'authentication', 'model-unavailable', 'permission'].includes(entry.error.code) && (
                        <button type="button" className="secondary-btn compact-btn" onClick={onOpenSettings}>
                          <Settings2 size={11} /> AI Settings
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            }
            return (
              <div key={entry.id} className="ai-cancelled-note" role="status">
                <Ban size={12} /> Request cancelled. The response, if any, was discarded.
              </div>
            );
          })}

          {playground.pending && (
            <div className="working-indicator" role="status">
              <span className="loading-dot" />
              {providerName} is responding… <Elapsed since={playground.pending.startedAt} />
              <button type="button" className="secondary-btn compact-btn ai-cancel-inline" onClick={actions.cancelPrompt}>
                Cancel
              </button>
            </div>
          )}
          <div ref={bottomRef} />
        </main>
      )}

      <PromptComposer
        busy={busy}
        onSend={actions.sendPrompt}
        onCancel={actions.cancelPrompt}
        placeholder={ready ? `Ask ${status!.model}…` : 'Configure AI Settings to send prompts'}
        ariaLabel="Prompt for the AI Playground"
        disclaimer={`Prompts are sent to ${providerName} by the extension host. Do not include secrets or confidential code.`}
        sendDisabled={!ready}
      />
    </div>
  );
}
