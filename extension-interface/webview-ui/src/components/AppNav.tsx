import { MessageSquare, Settings2, Sparkles } from 'lucide-react';
import type { KeyboardEvent } from 'react';

export type AppView = 'chat' | 'playground' | 'ai-settings';

interface AppNavProps {
  view: AppView;
  onChange: (view: AppView) => void;
  /** Small status dot on "AI Settings": connected / failed / not configured. */
  aiIndicator?: 'ok' | 'error' | 'idle';
  playgroundBusy?: boolean;
}

const TABS: Array<{ id: AppView; label: string; icon: typeof MessageSquare }> = [
  { id: 'chat', label: 'Chat', icon: MessageSquare },
  { id: 'playground', label: 'Playground', icon: Sparkles },
  { id: 'ai-settings', label: 'AI Settings', icon: Settings2 },
];

/** Top-level navigation of the SADS panel. */
export default function AppNav({ view, onChange, aiIndicator = 'idle', playgroundBusy = false }: AppNavProps) {
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const index = TABS.findIndex((tab) => tab.id === view);
    const next = TABS[(index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
    onChange(next.id);
    (event.currentTarget.querySelector(`[data-view="${next.id}"]`) as HTMLButtonElement | null)?.focus();
    event.preventDefault();
  }

  return (
    <nav className="app-nav" role="tablist" aria-label="SADS sections" onKeyDown={onKeyDown}>
      {TABS.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          role="tab"
          data-view={id}
          id={`app-tab-${id}`}
          aria-controls={`app-panel-${id}`}
          aria-selected={view === id}
          tabIndex={view === id ? 0 : -1}
          className={`ws-tab-btn app-nav-tab ${view === id ? 'active' : ''}`}
          onClick={() => onChange(id)}
        >
          <Icon size={13} aria-hidden="true" />
          {label}
          {id === 'playground' && playgroundBusy && <span className="loading-dot app-nav-dot" aria-label="Request running" />}
          {id === 'ai-settings' && aiIndicator !== 'idle' && (
            <span className={`status-dot ${aiIndicator === 'ok' ? 'online' : 'offline'} app-nav-dot`} aria-label={aiIndicator === 'ok' ? 'Connected' : 'Connection failed'} />
          )}
        </button>
      ))}
    </nav>
  );
}
