import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import {
  AiCredentialStore,
  AiProviderRegistry,
  AiWebviewController,
  CONNECTION_TEST_REQUEST,
  GEMINI_DISCLOSURE,
  createGeminiProviderDescriptor,
  hasAcceptedDisclosure,
  isAiMessage,
  modelIdProblem,
  parsePlaygroundMessages,
  readAiConfig,
  readAiModel,
  type AiStatusView,
} from '../ai';
import { FakeSecretStorage, MemoryStore } from './helpers';

// Clearly fake values: no real key or real model ID is ever used.
const KEY = 'AIzaWEBVIEW-0123456789abcdefghijklmno';
const KEY2 = 'AIzaWEBVIEW-zyxwvutsrqponmlkjihgfedcba';
const MODEL = 'test-model';

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}
type Reply = (call: Captured, init: RequestInit) => Response | Promise<Response>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function okBody(text = 'Hello **world**') {
  return {
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
    modelVersion: 'test-model-001',
    responseId: 'resp_web123',
  };
}

const hang: Reply = (_call, init) =>
  new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(new DOMException('aborted', 'AbortError'));
    if (init.signal?.aborted) {
      abort();
    }
    init.signal?.addEventListener('abort', abort);
  });

function setup(options: { reply?: Reply; key?: string; model?: string; acceptNotice?: boolean } = {}) {
  const secrets = new FakeSecretStorage();
  const credentials = new AiCredentialStore(secrets);
  const state = new MemoryStore();
  const calls: Captured[] = [];
  let reply: Reply = options.reply ?? (() => json(200, okBody()));
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({
      url: String(input),
      headers: new Headers(init.headers as ConstructorParameters<typeof Headers>[0]),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : {},
    });
    return reply({ ...calls[calls.length - 1] }, init);
  }) as typeof fetch;

  let model: string | undefined = options.model;
  const notices: string[] = [];
  const copied: string[] = [];
  const logs: string[] = [];
  const keyContext: boolean[] = [];
  const controller = new AiWebviewController({
    credentials,
    registry: new AiProviderRegistry([createGeminiProviderDescriptor({ fetch: fetchImpl })]),
    readConfig: () => readAiConfig(() => undefined),
    readModel: () => (model ? { model } : {}),
    saveModel: async (value) => {
      model = value;
    },
    state,
    ui: {
      showWarningMessage: async (message) => {
        notices.push(message);
        return options.acceptNotice === false ? undefined : GEMINI_DISCLOSURE.accept;
      },
    },
    copyText: async (text) => {
      copied.push(text);
    },
    log: (line) => logs.push(line),
    setKeyConfigured: (configured) => {
      keyContext.push(configured);
    },
  });

  const posted: Array<Record<string, any>> = [];
  const session = controller.createSession((message) => {
    posted.push(message);
  });
  let next = 0;
  /** Sends a message and returns its `ai.result`. */
  const send = async (type: string, payload: Record<string, unknown> = {}, requestId = `req-${++next}`) => {
    await session.handle({ type, requestId, ...payload });
    return posted.filter((m) => m.type === 'ai.result' && m.requestId === requestId).at(-1)!;
  };
  const ready = options.key === undefined ? credentials.setApiKey('gemini', KEY) : options.key ? credentials.setApiKey('gemini', options.key) : Promise.resolve();

  return {
    secrets,
    credentials,
    state,
    calls,
    notices,
    copied,
    logs,
    keyContext,
    posted,
    session,
    controller,
    send,
    ready,
    model: () => model,
    setReply: (r: Reply) => {
      reply = r;
    },
    /** Everything the webview ever received or the log ever recorded. */
    everything: () => JSON.stringify(posted) + logs.join('\n'),
  };
}

suite('AI webview bridge (AI Settings + Playground)', () => {
  suite('messages', () => {
    test('only ai.* messages with a request ID are handled', async () => {
      assert.strictEqual(isAiMessage({ type: 'ai.prompt' }), true);
      assert.strictEqual(isAiMessage({ type: 'chat.prompt' }), false);
      assert.strictEqual(isAiMessage({ type: 'ai.unknown' }), false);
      assert.strictEqual(isAiMessage(null), false);
      const h = setup();
      await h.ready;
      await h.session.handle({ type: 'ai.status' });
      await h.session.handle({ type: 'ai.status', requestId: 42 });
      await h.session.handle({ type: 'workspace.list', requestId: 'x' });
      assert.deepStrictEqual(h.posted, []);
    });
  });

  suite('status and credentials', () => {
    test('status reports configuration without any credential', async () => {
      const h = setup({ key: '' });
      const empty = await h.send('ai.status');
      assert.strictEqual(empty.ok, true);
      const status = empty.data as AiStatusView;
      assert.deepStrictEqual(
        { ...status, warnings: undefined },
        {
          provider: 'gemini',
          providerName: 'Google Gemini',
          keyConfigured: false,
          model: null,
          disclosureAccepted: false,
          timeoutSeconds: 120,
          maxOutputTokens: 4096,
          maxInputCharacters: 200_000,
          connection: { state: 'untested' },
          warnings: undefined,
        },
      );

      await h.credentials.setApiKey('gemini', KEY);
      const configured = await h.send('ai.status');
      assert.strictEqual(configured.data.keyConfigured, true);
      assert.ok(!h.everything().includes(KEY) && !h.everything().includes('AIza'), 'the key is never sent to the webview');
    });

    test('saves a new key to SecretStorage and never echoes it', async () => {
      const h = setup({ key: '' });
      const result = await h.send('ai.key.save', { apiKey: `  ${KEY}  ` });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.data.replaced, false);
      assert.strictEqual(result.data.status.keyConfigured, true);
      assert.deepStrictEqual([...h.secrets.data.entries()], [['sads.ai.gemini.apiKey', KEY]]);
      assert.deepStrictEqual(h.keyContext, [true]);
      assert.ok(h.posted.some((m) => m.type === 'ai.status.changed' && m.data.keyConfigured === true), 'open views are refreshed');
      assert.ok(!h.everything().includes(KEY) && !h.everything().includes('AIza'));
    });

    test('updates an existing key and resets the previous connection result', async () => {
      const h = setup({ model: MODEL });
      await h.ready;
      await h.send('ai.test');
      assert.strictEqual((await h.controller.status()).connection.state, 'connected');

      const result = await h.send('ai.key.save', { apiKey: KEY2 });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.data.replaced, true);
      assert.strictEqual(h.secrets.data.get('sads.ai.gemini.apiKey'), KEY2);
      assert.deepStrictEqual(result.data.status.connection, { state: 'untested' });
      assert.ok(!h.everything().includes(KEY2) && !h.everything().includes(KEY));
    });

    test('rejects malformed keys with a safe message and keeps the old key', async () => {
      const h = setup();
      await h.ready;
      for (const bad of ['', 'short', `${KEY} extra`, `"${KEY}"`, 42, 'x'.repeat(5000)]) {
        const result = await h.send('ai.key.save', { apiKey: bad });
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.error.code, 'invalid-credential');
        assert.ok(!JSON.stringify(result).includes('AIza'));
      }
      assert.strictEqual(h.secrets.data.get('sads.ai.gemini.apiKey'), KEY);
    });

    test('removes the key', async () => {
      const h = setup();
      await h.ready;
      const result = await h.send('ai.key.remove');
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.data.status.keyConfigured, false);
      assert.strictEqual(h.secrets.data.size, 0);
      assert.deepStrictEqual(h.keyContext, [false]);
    });
  });

  suite('model', () => {
    test('saves, validates and clears the model ID', async () => {
      const h = setup();
      await h.ready;
      const saved = await h.send('ai.model.save', { model: '  gemini-test-1.5  ' });
      assert.strictEqual(saved.ok, true);
      assert.strictEqual(h.model(), 'gemini-test-1.5');
      assert.strictEqual(saved.data.status.model, 'gemini-test-1.5');

      for (const bad of [KEY, 'bad model', '../x', 'Bearer abc.def.ghi']) {
        const result = await h.send('ai.model.save', { model: bad });
        assert.strictEqual(result.ok, false, bad);
        assert.ok(!JSON.stringify(result).includes('AIza'));
      }
      assert.match((await h.send('ai.model.save', { model: KEY })).error.message, /looks like an API key/);
      assert.strictEqual(h.model(), 'gemini-test-1.5', 'invalid values are not saved');

      await h.send('ai.model.save', { model: '' });
      assert.strictEqual(h.model(), undefined);
    });

    test('model helpers reject key-like values and ignore invalid settings', () => {
      assert.strictEqual(modelIdProblem('models/gemini-x'), null);
      assert.match(modelIdProblem(KEY)!, /API key/);
      assert.deepStrictEqual(readAiModel(() => ' m-1 '), { model: 'm-1' });
      assert.deepStrictEqual(readAiModel(() => undefined), {});
      const invalid = readAiModel(() => KEY);
      assert.strictEqual(invalid.model, undefined);
      assert.ok(invalid.warning && !invalid.warning.includes('AIza'));
    });
  });

  suite('connection test', () => {
    test('shows the privacy notice, sends the fixed test prompt and reports the result', async () => {
      const h = setup({ model: MODEL });
      await h.ready;
      const result = await h.send('ai.test');
      assert.strictEqual(result.ok, true);
      assert.deepStrictEqual(h.notices, [GEMINI_DISCLOSURE.title]);
      assert.ok(hasAcceptedDisclosure(h.state, 'gemini'));
      assert.strictEqual(h.calls.length, 1);
      assert.strictEqual(h.calls[0].headers.get('x-goog-api-key'), KEY);
      assert.match(h.calls[0].url, /models\/test-model:generateContent$/);
      assert.deepStrictEqual(h.calls[0].body.contents, [{ parts: [{ text: CONNECTION_TEST_REQUEST.prompt }], role: 'user' }]);

      const connection = result.data.connection;
      assert.strictEqual(connection.state, 'connected');
      assert.strictEqual(connection.model, 'test-model-001');
      assert.strictEqual(connection.responseId, 'resp_web123');
      assert.deepStrictEqual(connection.usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 });
      assert.ok(typeof connection.elapsedMs === 'number');
      assert.ok(h.posted.some((m) => m.type === 'ai.status.changed' && m.data.connection.state === 'connected'));
      assert.ok(!h.everything().includes(KEY));

      await h.send('ai.test');
      assert.strictEqual(h.notices.length, 1, 'notice shown only once');
    });

    test('a failed test is reported as a connection state with safe diagnostics', async () => {
      const h = setup({
        model: MODEL,
        reply: () =>
          json(400, {
            error: { code: 400, status: 'INVALID_ARGUMENT', message: `API key not valid ${KEY}`, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] },
          }),
      });
      await h.ready;
      const result = await h.send('ai.test');
      assert.strictEqual(result.ok, true);
      const connection = result.data.connection;
      assert.strictEqual(connection.state, 'failed');
      assert.strictEqual(connection.error.code, 'authentication');
      assert.match(connection.error.message, /rejected the API key/);
      assert.match(connection.error.diagnostics, /^category=authentication, http=400, model=test-model, elapsed=\d+\.\d s, cause=API_KEY_INVALID(, .*)?$/);
      assert.ok(!h.everything().includes(KEY) && !h.everything().includes('AIza'));
    });

    test('nothing is sent without a key, without a model, or when the notice is declined', async () => {
      const noKey = setup({ key: '', model: MODEL });
      assert.strictEqual((await noKey.send('ai.test')).error.code, 'not-configured');

      const noModel = setup();
      await noModel.ready;
      const result = await noModel.send('ai.test');
      assert.strictEqual(result.error.code, 'invalid-request');
      assert.match(result.error.message, /Choose a Gemini model in AI Settings/);

      const declined = setup({ model: MODEL, acceptNotice: false });
      await declined.ready;
      const refused = await declined.send('ai.test');
      assert.strictEqual(refused.error.code, 'cancelled');
      assert.match(refused.error.message, /Nothing was sent/);

      for (const h of [noKey, noModel, declined]) {
        assert.strictEqual(h.calls.length, 0);
      }
    });
  });

  suite('playground', () => {
    test('sends the conversation (multi-turn) and returns the response with metadata', async () => {
      const h = setup({ model: MODEL });
      await h.ready;
      const messages = [
        { role: 'user', content: 'What is SADS?' },
        { role: 'assistant', content: 'A dependency assistant.' },
        { role: 'user', content: 'Explain in **one** line.' },
      ];
      const result = await h.send('ai.prompt', { messages });
      assert.strictEqual(result.ok, true);
      assert.deepStrictEqual(h.calls[0].body.contents, [
        { parts: [{ text: 'What is SADS?' }], role: 'user' },
        { parts: [{ text: 'A dependency assistant.' }], role: 'model' },
        { parts: [{ text: 'Explain in **one** line.' }], role: 'user' },
      ]);
      assert.strictEqual(h.calls[0].body.systemInstruction, undefined, 'the playground sends only what the user typed');
      const data = result.data;
      assert.strictEqual(data.text, 'Hello **world**');
      assert.strictEqual(data.model, 'test-model-001');
      assert.strictEqual(data.providerName, 'Google Gemini');
      assert.strictEqual(data.responseId, 'resp_web123');
      assert.deepStrictEqual(data.usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 });
      assert.ok(typeof data.elapsedMs === 'number');
      assert.ok(!h.logs.join('\n').includes('What is SADS'), 'prompts are not logged');
      assert.ok(!h.everything().includes(KEY));
    });

    test('rejects malformed conversations before contacting Gemini', async () => {
      const h = setup({ model: MODEL });
      await h.ready;
      const cases: unknown[] = [
        undefined,
        [],
        [{ role: 'assistant', content: 'last message is not a prompt' }],
        [{ role: 'system', content: 'x' }],
        [{ role: 'user', content: '   ' }],
        [{ role: 'user', content: 7 }],
        Array.from({ length: 201 }, () => ({ role: 'user', content: 'x' })),
      ];
      for (const messages of cases) {
        assert.strictEqual((await h.send('ai.prompt', { messages })).ok, false);
      }
      const tooLarge = await h.send('ai.prompt', { messages: [{ role: 'user', content: 'x'.repeat(200_001) }] });
      assert.strictEqual(tooLarge.error.code, 'input-too-large');
      assert.strictEqual(h.calls.length, 0);
      assert.deepStrictEqual(h.notices, [], 'no notice for an invalid request');
      assert.throws(() => parsePlaygroundMessages([{ role: 'user', content: 'ok' }, { role: 'assistant', content: 'x' }], 100));
    });

    test('provider errors are returned as safe error views', async () => {
      const h = setup({
        model: MODEL,
        reply: () => json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `slow down ${KEY}`, details: [] } }),
      });
      await h.ready;
      const result = await h.send('ai.prompt', { messages: [{ role: 'user', content: 'hi' }] });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error.code, 'rate-limit');
      assert.match(result.error.diagnostics, /category=rate-limit, http=429, model=test-model/);
      assert.ok(!h.everything().includes(KEY) && !h.everything().includes('slow down'));
    });

    test('a request can be cancelled from the webview', async () => {
      const h = setup({ model: MODEL, reply: hang });
      await h.ready;
      const started = Date.now();
      const pending = h.send('ai.prompt', { messages: [{ role: 'user', content: 'hi' }] }, 'long-1');
      while (h.calls.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await h.session.handle({ type: 'ai.cancel', requestId: 'long-1' });
      const result = await pending;
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error.code, 'cancelled');
      assert.ok(Date.now() - started < 2_000, 'cancelled promptly despite the 120 s timeout');

      // The session keeps working after a cancellation.
      h.setReply(() => json(200, okBody('again')));
      assert.strictEqual((await h.send('ai.prompt', { messages: [{ role: 'user', content: 'hi' }] })).data.text, 'again');
    });

    test('closing the view aborts in-flight requests', async () => {
      const h = setup({ model: MODEL, reply: hang });
      await h.ready;
      const pending = h.session.handle({ type: 'ai.prompt', requestId: 'p', messages: [{ role: 'user', content: 'hi' }] });
      while (h.calls.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      h.session.dispose();
      await pending;
      assert.ok(!h.posted.some((m) => m.requestId === 'p'), 'nothing is posted to a disposed view');
    });

    test('copies a response through the extension host', async () => {
      const h = setup();
      const result = await h.send('ai.copy', { text: 'copy me' });
      assert.strictEqual(result.ok, true);
      assert.deepStrictEqual(h.copied, ['copy me']);
      assert.strictEqual((await h.send('ai.copy', { text: 5 })).ok, false);
    });
  });

  test('changes made elsewhere refresh every open view', async () => {
    const h = setup({ model: MODEL });
    await h.ready;
    await h.send('ai.test');
    const other: Array<Record<string, any>> = [];
    h.controller.createSession((m) => {
      other.push(m);
    });
    await h.credentials.deleteApiKey('gemini');
    await h.controller.refresh(true);
    const update = other.find((m) => m.type === 'ai.status.changed')!;
    assert.strictEqual(update.data.keyConfigured, false);
    assert.deepStrictEqual(update.data.connection, { state: 'untested' });
  });

  test('webview AI code never persists data, renders raw HTML or calls the provider directly', () => {
    const src = path.join(__dirname, '..', '..', 'webview-ui', 'src');
    const files = [
      path.join(src, 'hooks', 'useAiAssistant.ts'),
      path.join(src, 'lib', 'aiPlayground.ts'),
      path.join(src, 'lib', 'aiStatus.ts'),
      path.join(src, 'lib', 'markdown.ts'),
      path.join(src, 'lib', 'highlight.ts'),
      ...fs.readdirSync(path.join(src, 'components', 'ai')).map((f) => path.join(src, 'components', 'ai', f)),
    ];
    assert.ok(files.length >= 8);
    for (const file of files) {
      // Code only: comments may mention these APIs to document that they are not used.
      const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB|document\.cookie/, file);
      assert.doesNotMatch(code, /\bsetState\(|persistState/, file);
      assert.doesNotMatch(code, /\bfetch\(|XMLHttpRequest|WebSocket|googleapis\.com|@google\/genai/, file);
      assert.doesNotMatch(code, /dangerouslySetInnerHTML|innerHTML/, file);
    }
  });
});
