import { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  CircleDashed,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  PlugZap,
  RefreshCw,
  Save,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import NoticeBanner from '../workspace/NoticeBanner.tsx';
import {
  CONNECTION_LABELS,
  apiKeyInputProblem,
  connectionState,
  formatDuration,
  formatNumber,
  modelInputProblem,
} from '../../lib/aiStatus.ts';
import type { AiAssistant } from '../../hooks/useAiAssistant.ts';
import type { AiConnectionState } from '../../types/ai.ts';

interface AiSettingsPanelProps {
  ai: AiAssistant;
  onOpenPlayground: () => void;
}

const STATE_CLASS: Record<AiConnectionState, string> = {
  loading: 'ai-pill-neutral',
  'not-configured': 'ai-pill-neutral',
  'needs-model': 'ai-pill-warning',
  untested: 'ai-pill-neutral',
  testing: 'ai-pill-info',
  connected: 'ai-pill-success',
  failed: 'ai-pill-error',
};

function StateIcon({ state }: { state: AiConnectionState }) {
  if (state === 'testing' || state === 'loading') return <Loader2 size={12} className="spin" aria-hidden="true" />;
  if (state === 'connected') return <CheckCircle2 size={12} aria-hidden="true" />;
  if (state === 'failed') return <AlertCircle size={12} aria-hidden="true" />;
  return <CircleDashed size={12} aria-hidden="true" />;
}

function Detail({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="meta-item">
      <span className="meta-label">{label}</span>
      <span className="meta-value" title={title ?? value}>{value}</span>
    </div>
  );
}

/**
 * AI provider configuration: API key (sent once to the extension host, never
 * shown again), model ID, connection test and current limits.
 */
export default function AiSettingsPanel({ ai, onOpenPlayground }: AiSettingsPanelProps) {
  const { status, statusError, action, testing, notice, actions } = ai;
  const state = connectionState(status, testing);
  const busy = action !== null;

  // The key draft lives only in this form until it is submitted.
  const [keyDraft, setKeyDraft] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [editingKey, setEditingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  // null = not edited: the field shows the saved model (kept in sync with the host).
  const [modelEdit, setModelEdit] = useState<string | null>(null);
  const [showModelError, setShowModelError] = useState(false);
  const savedModel = status?.model ?? '';
  const modelDraft = modelEdit ?? savedModel;
  const modelError = showModelError ? modelInputProblem(modelDraft) : null;

  function submitKey() {
    const problem = apiKeyInputProblem(keyDraft);
    if (problem) {
      setKeyError(problem);
      return;
    }
    actions.saveKey(keyDraft.trim());
    // Drop the key from the webview immediately; the result appears as a notice.
    setKeyDraft('');
    setShowKey(false);
    setKeyError(null);
    setEditingKey(false);
  }

  function submitModel() {
    if (modelInputProblem(modelDraft)) {
      setShowModelError(true);
      return;
    }
    actions.saveModel(modelDraft.trim());
    setModelEdit(null);
    setShowModelError(false);
  }

  if (!status) {
    return (
      <section className="ai-page" aria-label="AI Settings">
        {statusError ? (
          <div className="project-error" role="alert">
            <AlertCircle size={13} />
            <span>{statusError}</span>
            <button type="button" className="secondary-btn compact-btn" onClick={actions.refresh}>
              Retry
            </button>
          </div>
        ) : (
          <div className="project-hint" role="status">
            <Loader2 size={12} className="spin" /> Loading AI settings…
          </div>
        )}
      </section>
    );
  }

  const connection = status.connection;
  const showKeyForm = !status.keyConfigured || editingKey;
  const canTest = status.keyConfigured && Boolean(status.model) && !busy;

  return (
    <section className="ai-page" aria-label="AI Settings">
      <header className="ai-page-header">
        <div>
          <h2 className="ai-page-title">AI Settings</h2>
          <p className="ai-page-subtitle">
            Bring your own {status.providerName} API key. Requests run in the VS Code extension host, never in this panel.
          </p>
        </div>
        <button type="button" className="icon-button" onClick={actions.refresh} title="Refresh status" aria-label="Refresh AI status">
          <RefreshCw size={14} />
        </button>
      </header>

      <NoticeBanner notice={notice} onDismiss={actions.clearNotice} />

      {/* Overview */}
      <div className="ai-card ai-status-card">
        <div className="ai-card-row">
          <div className="ai-provider">
            <span className="ai-provider-icon"><Sparkles size={15} /></span>
            <div>
              <strong>{status.providerName}</strong>
              <span className="ai-muted">{status.model ?? 'No model selected'}</span>
            </div>
          </div>
          <span className={`ai-pill ${STATE_CLASS[state]}`} role="status" aria-live="polite">
            <StateIcon state={state} /> {CONNECTION_LABELS[state]}
          </span>
        </div>
      </div>

      {/* API key */}
      <div className="ai-card">
        <div className="ai-card-title">
          <KeyRound size={13} /> API key
        </div>

        {status.keyConfigured && !editingKey && (
          <div className="ai-key-row">
            <div className="ai-key-display" aria-label="API key configured">
              <span className="ai-key-mask" aria-hidden="true">••••••••••••</span>
              <span className="ai-muted">Stored in VS Code secure storage</span>
            </div>
            <div className="project-actions">
              <button type="button" className="secondary-btn compact-btn" onClick={() => { setEditingKey(true); setConfirmRemove(false); }} disabled={busy}>
                Replace
              </button>
              {!confirmRemove ? (
                <button type="button" className="danger-btn compact-btn" onClick={() => setConfirmRemove(true)} disabled={busy}>
                  <Trash2 size={12} /> Remove
                </button>
              ) : null}
            </div>
          </div>
        )}

        {confirmRemove && (
          <div className="confirm-delete-box" role="alertdialog" aria-label="Confirm API key removal">
            <p className="confirm-prompt">Remove the Gemini API key from this computer? AI features stop working until you add a key again.</p>
            <div className="confirm-actions left">
              <button
                type="button"
                className="danger-btn compact-btn"
                onClick={() => {
                  actions.removeKey();
                  setConfirmRemove(false);
                }}
                disabled={busy}
              >
                <Trash2 size={12} /> Remove key
              </button>
              <button type="button" className="secondary-btn compact-btn" onClick={() => setConfirmRemove(false)} disabled={busy}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {showKeyForm && (
          <form
            className="ai-form"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              submitKey();
            }}
          >
            <label className="form-group">
              <span className="form-label">{status.keyConfigured ? 'New API key' : 'Gemini API key'}</span>
              <span className="input-wrapper">
                <input
                  className={`auth-input has-trailing ${keyError ? 'has-error' : ''}`}
                  type={showKey ? 'text' : 'password'}
                  value={keyDraft}
                  onChange={(e) => {
                    setKeyDraft(e.target.value);
                    setKeyError(null);
                  }}
                  placeholder="Paste your key from Google AI Studio"
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={keyError ? true : undefined}
                  disabled={busy}
                />
                <button
                  type="button"
                  className="password-toggle-btn"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={showKey ? 'Hide API key' : 'Show API key'}
                  title={showKey ? 'Hide' : 'Show'}
                  disabled={busy}
                >
                  {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </span>
              {keyError ? (
                <span className="form-error" role="alert"><AlertCircle size={12} className="error-icon" /> {keyError}</span>
              ) : (
                <span className="form-hint">
                  Get a key at <a href="https://aistudio.google.com/apikey">aistudio.google.com/apikey</a>. It is saved in VS Code secure storage
                  (your OS keychain), never in settings or the SADS backend, and is never shown again.
                </span>
              )}
            </label>
            <div className="project-actions">
              <button type="submit" className="primary-action-btn" disabled={busy || keyDraft.trim() === ''}>
                {action === 'key.save' ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
                {status.keyConfigured ? 'Update key' : 'Save key'}
              </button>
              {editingKey && (
                <button
                  type="button"
                  className="secondary-btn compact-btn"
                  onClick={() => {
                    setEditingKey(false);
                    setKeyDraft('');
                    setKeyError(null);
                  }}
                  disabled={busy}
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        )}
      </div>

      {/* Model */}
      <div className="ai-card">
        <div className="ai-card-title">
          <Sparkles size={13} /> Model
        </div>
        <form
          className="ai-form"
          onSubmit={(event) => {
            event.preventDefault();
            submitModel();
          }}
        >
          <label className="form-group">
            <span className="form-label">Gemini model ID</span>
            <input
              className={`auth-input ${modelError ? 'has-error' : ''}`}
              value={modelDraft}
              onChange={(e) => {
                setModelEdit(e.target.value);
                setShowModelError(true);
              }}
              placeholder="Model ID from Google AI Studio"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={modelError ? true : undefined}
              disabled={busy}
            />
            {modelError ? (
              <span className="form-error" role="alert"><AlertCircle size={12} className="error-icon" /> {modelError}</span>
            ) : (
              <span className="form-hint">SADS has no default model. Used by the connection test and the AI Playground; saved in your user settings.</span>
            )}
          </label>
          <div className="project-actions">
            <button type="submit" className="primary-action-btn" disabled={busy || modelDraft.trim() === savedModel}>
              {action === 'model.save' ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
              {modelDraft.trim() === '' && savedModel ? 'Clear model' : 'Save model'}
            </button>
          </div>
        </form>
      </div>

      {/* Connection */}
      <div className="ai-card">
        <div className="ai-card-title">
          <PlugZap size={13} /> Connection
        </div>
        <p className="ai-muted ai-card-text">
          Sends a fixed test message (no project data) to check the key and model.
          {status.disclosureAccepted ? '' : ' You will be asked to accept the Gemini privacy notice first.'}
        </p>
        <div className="project-actions">
          {testing ? (
            <button type="button" className="secondary-btn compact-btn" onClick={actions.cancelTest}>
              <Square size={11} /> Cancel test
            </button>
          ) : (
            <button type="button" className="primary-action-btn" onClick={actions.testConnection} disabled={!canTest}>
              <PlugZap size={12} /> Test connection
            </button>
          )}
          {state === 'connected' && (
            <button type="button" className="secondary-btn compact-btn" onClick={onOpenPlayground}>
              <Sparkles size={12} /> Open Playground
            </button>
          )}
        </div>
        {!status.keyConfigured && <p className="project-hint ai-inline-hint">Save an API key to test the connection.</p>}
        {status.keyConfigured && !status.model && <p className="project-hint ai-inline-hint">Save a model ID to test the connection.</p>}
        {testing && (
          <div className="project-hint ai-inline-hint" role="status">
            <Loader2 size={12} className="spin" /> Waiting for {status.providerName}… (up to {status.timeoutSeconds} s)
          </div>
        )}

        {!testing && connection.state === 'connected' && (
          <div className="metadata-grid" aria-label="Last successful connection test">
            <Detail label="Provider" value={status.providerName} />
            <Detail label="Model" value={connection.model} />
            <Detail label="Response time" value={formatDuration(connection.elapsedMs)} />
            <Detail
              label="Tokens"
              value={connection.usage ? `${formatNumber(connection.usage.inputTokens)} in · ${formatNumber(connection.usage.outputTokens)} out · ${formatNumber(connection.usage.totalTokens)} total` : 'Not reported'}
            />
            <Detail label="Response ID" value={connection.responseId ?? '—'} />
            <Detail label="Tested" value={new Date(connection.testedAt).toLocaleTimeString()} />
          </div>
        )}

        {!testing && connection.state === 'failed' && (
          <div className="auth-alert ai-error" role="alert">
            <AlertCircle size={15} className="auth-alert-icon" aria-hidden="true" />
            <div className="auth-alert-content">
              <span className="auth-alert-message">{connection.error.message}</span>
              <code className="ai-diagnostics">{connection.error.diagnostics}</code>
            </div>
          </div>
        )}
      </div>

      {/* Limits */}
      <div className="ai-card">
        <div className="ai-card-title">Request limits</div>
        <div className="metadata-grid ai-limits">
          <Detail label="Timeout" value={`${status.timeoutSeconds} s`} />
          <Detail label="Max output tokens" value={formatNumber(status.maxOutputTokens)} />
          <Detail label="Max input characters" value={formatNumber(status.maxInputCharacters)} />
          <Detail label="Privacy notice" value={status.disclosureAccepted ? 'Accepted on this machine' : 'Shown before first request'} />
        </div>
        <p className="form-hint">Change limits in VS Code Settings under “SADS Agent” (sads.ai.*).</p>
        {status.warnings.map((warning) => (
          <p key={warning} className="project-warning"><AlertCircle size={11} /> {warning}</p>
        ))}
      </div>

      <p className="composer-disclaimer ai-footnote">
        With a free-tier key, Google may use prompts and responses to improve its products and human reviewers may read them. Do not
        send secrets or confidential code.
      </p>
    </section>
  );
}
