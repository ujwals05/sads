
import { ArrowUp, Square } from 'lucide-react';
import { useState } from 'react';

interface PromptComposerProps {
  busy: boolean;
  onSend: (text: string) => void;
  onCancel: () => void;
  /** Optional overrides (defaults keep the SADS chat wording). */
  placeholder?: string;
  ariaLabel?: string;
  disclaimer?: string;
  /** Prevents sending (e.g. AI not configured); typing is still allowed. */
  sendDisabled?: boolean;
}

export default function PromptComposer({
  busy,
  onSend,
  onCancel,
  placeholder = 'Describe what you want to build...',
  ariaLabel = 'Message SADS',
  disclaimer = 'Review proposed changes and dependency decisions before execution.',
  sendDisabled = false,
}: PromptComposerProps) {
  const [text, setText] = useState('');

  function submit() {
    const prompt = text.trim();

    if (!prompt || busy || sendDisabled) {
      return;
    }

    onSend(prompt);
    setText('');
  }

  return (
    <footer className="composer-area">
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder={placeholder}
          aria-label={ariaLabel}
          rows={3}
        />

        <div className="composer-footer">
          <span className="composer-hint">
            Enter to send · Shift+Enter for newline
          </span>

          {busy ? (
            <button
              type="button"
              className="send-button"
              onClick={onCancel}
              title="Cancel request"
              aria-label="Cancel request"
            >
              <Square size={15} />
            </button>
          ) : (
            <button
              type="submit"
              className="send-button"
              disabled={!text.trim() || sendDisabled}
              title="Send message"
              aria-label="Send message"
            >
              <ArrowUp size={18} />
            </button>
          )}
        </div>
      </form>

      <p className="composer-disclaimer">
        {disclaimer}
      </p>
    </footer>
  );
}
