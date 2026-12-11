import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import AiPlayground from './AiPlayground.tsx';
import AiSettingsPanel from './AiSettingsPanel.tsx';
import Markdown from './Markdown.tsx';
import { initialPlayground, playgroundReducer, type PlaygroundState } from '../../lib/aiPlayground.ts';
import type { AiAssistant } from '../../hooks/useAiAssistant.ts';
import type { AiStatusView } from '../../types/ai.ts';

const noop = () => undefined;

const STATUS: AiStatusView = {
  provider: 'gemini',
  providerName: 'Google Gemini',
  keyConfigured: true,
  model: 'test-model',
  disclosureAccepted: true,
  timeoutSeconds: 120,
  maxOutputTokens: 4096,
  maxInputCharacters: 200000,
  connection: { state: 'untested' },
  warnings: [],
};

function fakeAi(overrides: Partial<AiAssistant> = {}): AiAssistant {
  return {
    status: STATUS,
    statusError: null,
    action: null,
    testing: false,
    notice: null,
    copiedId: null,
    playground: initialPlayground,
    actions: {
      refresh: noop,
      saveKey: noop,
      removeKey: noop,
      saveModel: noop,
      testConnection: noop,
      cancelTest: noop,
      sendPrompt: noop,
      cancelPrompt: noop,
      clearPlayground: noop,
      copy: noop,
      clearNotice: noop,
    },
    ...overrides,
  };
}

const settings = (ai: AiAssistant) => renderToStaticMarkup(<AiSettingsPanel ai={ai} onOpenPlayground={noop} />);
const playground = (ai: AiAssistant) => renderToStaticMarkup(<AiPlayground ai={ai} onOpenSettings={noop} />);

describe('AI Settings view', () => {
  it('loading and not-configured states', () => {
    expect(settings(fakeAi({ status: null }))).toContain('Loading AI settings');
    const html = settings(fakeAi({ status: { ...STATUS, keyConfigured: false, model: null } }));
    expect(html).toContain('Not configured');
    expect(html).toContain('type="password"');
    expect(html).toContain('Save key');
    expect(html).toMatch(/Test connection<\/button>/);
    expect(html).toMatch(/<button type="button" class="primary-action-btn" disabled="">.*Test connection/);
  });

  it('a configured key is shown only as a masked status', () => {
    const html = settings(fakeAi());
    expect(html).toContain('Stored in VS Code secure storage');
    expect(html).toContain('••••');
    expect(html).not.toContain('type="password"');
    expect(html).toContain('Replace');
    expect(html).toContain('Remove');
    expect(html).toContain('value="test-model"');
  });

  it('testing, connected and failed states', () => {
    expect(settings(fakeAi({ testing: true }))).toContain('Testing connection…');
    expect(settings(fakeAi({ testing: true }))).toContain('Cancel test');

    const connected = settings(
      fakeAi({
        status: {
          ...STATUS,
          connection: {
            state: 'connected',
            model: 'gemini-test-001',
            elapsedMs: 45_900,
            usage: { inputTokens: 20, outputTokens: 107, totalTokens: 127 },
            responseId: 'DdIaa_test',
            testedAt: new Date(0).toISOString(),
          },
        },
      }),
    );
    for (const text of ['Connected', 'Google Gemini', 'gemini-test-001', '45.9 s', '20 in · 107 out · 127 total', 'DdIaa_test', 'Open Playground']) {
      expect(connected).toContain(text);
    }

    const failed = settings(
      fakeAi({
        status: {
          ...STATUS,
          connection: {
            state: 'failed',
            testedAt: new Date(0).toISOString(),
            error: { code: 'timeout', message: 'The Gemini API did not respond within 120 s.', diagnostics: 'category=timeout, model=test-model, elapsed=120.0 s, cause=CLIENT_TIMEOUT' },
          },
        },
      }),
    );
    expect(failed).toContain('Connection failed');
    expect(failed).toContain('did not respond within 120 s');
    expect(failed).toContain('cause=CLIENT_TIMEOUT');
  });
});

describe('AI Playground view', () => {
  function withConversation(...actions: Parameters<typeof playgroundReducer>[1][]): PlaygroundState {
    return actions.reduce(playgroundReducer, initialPlayground);
  }

  it('guides the user to AI Settings when not configured', () => {
    const html = playground(fakeAi({ status: { ...STATUS, keyConfigured: false } }));
    expect(html).toContain('Add your Gemini API key in AI Settings');
    expect(html).toMatch(/<button type="submit" class="send-button" disabled=""/);
  });

  it('shows prompts, Markdown responses with metadata, errors and the loading state', () => {
    const state = withConversation(
      { type: 'send', requestId: 'r1', text: 'Explain <script>', startedAt: Date.now() },
      {
        type: 'response',
        requestId: 'r1',
        response: {
          provider: 'gemini',
          providerName: 'Google Gemini',
          model: 'test-model-001',
          text: 'Use **npm** and:\n\n```js\nconst a = 1;\n```',
          elapsedMs: 3200,
          usage: { inputTokens: 12, outputTokens: 30, totalTokens: 42 },
          responseId: 'resp_9',
        },
      },
      { type: 'send', requestId: 'r2', text: 'Again', startedAt: Date.now() },
      { type: 'failure', requestId: 'r2', error: { code: 'rate-limit', message: 'Gemini is rate limiting requests.', diagnostics: 'category=rate-limit, http=429' } },
      { type: 'send', requestId: 'r3', text: 'Third', startedAt: Date.now() },
    );
    const html = playground(fakeAi({ playground: state }));
    // User vs model messages are distinguished.
    expect(html).toContain('ai-message-user');
    expect(html).toContain('ai-message-assistant');
    expect(html).toContain('Explain &lt;script&gt;');
    expect(html).toContain('<strong>npm</strong>');
    expect(html).toContain('<span class="tok-keyword">const</span>');
    for (const text of ['test-model-001', '3.2 s', '42', 'resp_9', 'Copy response', 'Copy code']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('Gemini is rate limiting requests.');
    expect(html).toContain('category=rate-limit, http=429');
    expect(html).toContain('Retry');
    expect(html).toContain('not answered');
    expect(html).toContain('Google Gemini is responding');
    expect(html).toContain('Cancel request');
  });

  it('shows cancelled requests', () => {
    const state = withConversation({ type: 'send', requestId: 'r1', text: 'Stop', startedAt: 0 }, { type: 'cancel', requestId: 'r1' });
    expect(playground(fakeAi({ playground: state }))).toContain('Request cancelled');
  });
});

describe('Markdown rendering', () => {
  it('never renders model output as HTML', () => {
    const html = renderToStaticMarkup(<Markdown idPrefix="m" text={'<img src=x onerror=alert(1)> [x](javascript:alert(1)) [ok](https://example.com)'} />);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('href="javascript');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('href="https://example.com"');
  });
});
