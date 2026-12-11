import { describe, expect, it } from 'vitest';
import { conversationFor, initialPlayground, playgroundReducer, type PlaygroundState } from './aiPlayground.ts';
import type { AiErrorView, AiResponseView } from '../types/ai.ts';

const response = (text: string): AiResponseView => ({
  provider: 'gemini',
  providerName: 'Google Gemini',
  model: 'test-model-001',
  text,
  elapsedMs: 1234,
  usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
  responseId: 'resp_1',
  finishReason: 'STOP',
});

const failure = (code: string): AiErrorView => ({ code, message: `failed: ${code}`, diagnostics: `category=${code}` });

function run(...actions: Parameters<typeof playgroundReducer>[1][]): PlaygroundState {
  return actions.reduce(playgroundReducer, initialPlayground);
}

describe('playground reducer', () => {
  it('shows the prompt immediately and tracks the pending (loading) request', () => {
    const state = run({ type: 'send', requestId: 'r1', text: 'Hello', startedAt: 100 });
    expect(state.pending).toEqual({ requestId: 'r1', startedAt: 100 });
    expect(state.entries).toEqual([{ id: 'r1', kind: 'user', text: 'Hello', status: 'pending' }]);
  });

  it('adds the response and clears the loading state', () => {
    const state = run({ type: 'send', requestId: 'r1', text: 'Hello', startedAt: 0 }, { type: 'response', requestId: 'r1', response: response('Hi!') });
    expect(state.pending).toBeNull();
    expect(state.entries[0]).toMatchObject({ kind: 'user', status: 'answered' });
    expect(state.entries[1]).toMatchObject({ kind: 'assistant', text: 'Hi!', response: { responseId: 'resp_1' } });
  });

  it('shows errors inline and keeps the prompt for retrying', () => {
    const state = run({ type: 'send', requestId: 'r1', text: 'Hello', startedAt: 0 }, { type: 'failure', requestId: 'r1', error: failure('rate-limit') });
    expect(state.pending).toBeNull();
    expect(state.entries[0]).toMatchObject({ status: 'failed' });
    expect(state.entries[1]).toEqual({ id: 'r1-error', kind: 'error', error: failure('rate-limit'), prompt: 'Hello' });
  });

  it('cancels locally and ignores the late result', () => {
    const cancelled = run({ type: 'send', requestId: 'r1', text: 'Hello', startedAt: 0 }, { type: 'cancel', requestId: 'r1' });
    expect(cancelled.pending).toBeNull();
    expect(cancelled.entries.map((e) => e.kind)).toEqual(['user', 'cancelled']);
    expect(cancelled.entries[0]).toMatchObject({ status: 'cancelled' });
    // Both a late reply and the host's "cancelled" error are ignored.
    expect(playgroundReducer(cancelled, { type: 'response', requestId: 'r1', response: response('late') })).toBe(cancelled);
    expect(playgroundReducer(cancelled, { type: 'failure', requestId: 'r1', error: failure('cancelled') })).toBe(cancelled);
  });

  it('a cancellation reported by the host is shown as cancelled, not as an error', () => {
    const state = run({ type: 'send', requestId: 'r1', text: 'Hello', startedAt: 0 }, { type: 'failure', requestId: 'r1', error: failure('cancelled') });
    expect(state.entries.map((e) => e.kind)).toEqual(['user', 'cancelled']);
  });

  it('allows one request at a time and ignores blank prompts', () => {
    const busy = run({ type: 'send', requestId: 'r1', text: 'one', startedAt: 0 });
    expect(playgroundReducer(busy, { type: 'send', requestId: 'r2', text: 'two', startedAt: 0 })).toBe(busy);
    expect(playgroundReducer(initialPlayground, { type: 'send', requestId: 'r3', text: '   ', startedAt: 0 })).toBe(initialPlayground);
  });

  it('clear resets the session', () => {
    const state = run({ type: 'send', requestId: 'r1', text: 'Hello', startedAt: 0 }, { type: 'clear' });
    expect(state).toEqual(initialPlayground);
  });
});

describe('conversation sent with follow-up prompts', () => {
  it('includes answered exchanges and skips failed or cancelled prompts', () => {
    const state = run(
      { type: 'send', requestId: 'a', text: 'First', startedAt: 0 },
      { type: 'response', requestId: 'a', response: response('Answer 1') },
      { type: 'send', requestId: 'b', text: 'Broken', startedAt: 0 },
      { type: 'failure', requestId: 'b', error: failure('server') },
      { type: 'send', requestId: 'c', text: 'Stopped', startedAt: 0 },
      { type: 'cancel', requestId: 'c' },
      { type: 'send', requestId: 'd', text: 'Second', startedAt: 0 },
      { type: 'response', requestId: 'd', response: response('Answer 2') },
    );
    expect(conversationFor(state.entries, 'Third')).toEqual([
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'Answer 1' },
      { role: 'user', content: 'Second' },
      { role: 'assistant', content: 'Answer 2' },
      { role: 'user', content: 'Third' },
    ]);
  });

  it('a first prompt is sent alone', () => {
    expect(conversationFor([], 'Hi')).toEqual([{ role: 'user', content: 'Hi' }]);
  });
});
