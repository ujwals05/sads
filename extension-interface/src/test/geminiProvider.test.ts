import * as assert from 'assert';
import * as vscode from 'vscode';

import {
  AI_COMMANDS,
  AiCredentialStore,
  AiError,
  AiProviderRegistry,
  CONNECTION_TEST_REQUEST,
  GEMINI_DISCLOSURE,
  GeminiProvider,
  createDefaultProviderRegistry,
  createGeminiClient,
  aiErrorDiagnostics,
  createGeminiProviderDescriptor,
  describeAiError,
  hasAcceptedDisclosure,
  readAiConfig,
  type AiCallOptions,
  type AiRequest,
} from '../ai';
import { createAiCommandHandlers, type AiCommandUi } from '../ai/commands';
import { FakeSecretStorage, MemoryStore } from './helpers';

// Clearly fake values: no real key or real model ID is ever used.
const KEY = 'AIzaTEST-0123456789abcdefghijklmnopqrs';
const MODEL = 'test-model';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const OPTIONS: AiCallOptions = { timeoutMs: 5_000, maxOutputTokens: 1_000, maxInputCharacters: 10_000 };

interface Captured {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

type Reply = (call: Captured, init: RequestInit) => Response | Promise<Response>;

/** A fetch replacement for the SDK: captures requests and returns scripted replies. */
function mockFetch(reply: Reply) {
  const calls: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call: Captured = {
      url: String(input),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers as ConstructorParameters<typeof Headers>[0]),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : {},
    };
    calls.push(call);
    return reply(call, init);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Google API error body (google.rpc.Status) as returned by the Gemini API. */
function apiError(code: number, status: string, details: unknown[] = [], message = 'raw provider message') {
  return () => json(code, { error: { code, message, status, details } });
}

function responseBody(overrides: Record<string, unknown> = {}, candidate: Record<string, unknown> = {}) {
  return {
    candidates: [
      {
        content: { role: 'model', parts: [{ text: 'thinking…', thought: true }, { text: 'Hello' }, { text: ' world' }] },
        finishReason: 'STOP',
        index: 0,
        ...candidate,
      },
    ],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, thoughtsTokenCount: 5, totalTokenCount: 20 },
    modelVersion: 'test-model-001',
    responseId: 'resp_abc123',
    ...overrides,
  };
}

function textParts(text: string) {
  return { content: { role: 'model', parts: [{ text }] } };
}

function provider(reply: Reply) {
  const mock = mockFetch(reply);
  return { ...mock, provider: new GeminiProvider(createGeminiClient({ apiKey: KEY, fetch: mock.fetchImpl })) };
}

const TEXT_REQUEST: AiRequest = {
  model: MODEL,
  instructions: 'Be brief.',
  input: [
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello!' },
    { role: 'user', content: 'Say hello again.' },
  ],
};

const SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' }, score: { type: 'number' } },
  required: ['answer', 'score'],
  additionalProperties: false,
};

async function expectAiError(promise: Promise<unknown>, code: string, reason?: string): Promise<AiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AiError, `expected AiError, got ${String(error)}`);
    assert.strictEqual(error.code, code, `code (message: ${error.message})`);
    if (reason) {
      assert.strictEqual(error.reason, reason);
    }
    return error;
  }
  assert.fail(`expected AiError ${code}`);
}

suite('Gemini provider', () => {
  suite('requests', () => {
    test('implements AiProvider and is created by the default registry', () => {
      const created = createDefaultProviderRegistry().createProvider('gemini', KEY);
      assert.ok(created instanceof GeminiProvider);
      assert.strictEqual(created.id, 'gemini');
      assert.strictEqual(typeof created.generate, 'function');
      assert.deepStrictEqual(createDefaultProviderRegistry().list().map((p) => p.id), ['gemini']);
    });

    test('builds a generateContent request with the key only in the header', async () => {
      const p = provider(() => json(200, responseBody()));
      await p.provider.generate(TEXT_REQUEST, OPTIONS);
      assert.strictEqual(p.calls.length, 1);
      const [call] = p.calls;
      assert.strictEqual(call.url, ENDPOINT);
      assert.ok(!call.url.includes(KEY), 'key not in the URL');
      assert.strictEqual(call.method, 'POST');
      assert.strictEqual(call.headers.get('x-goog-api-key'), KEY);
      assert.strictEqual(call.headers.get('authorization'), null);
      assert.deepStrictEqual(call.body, {
        contents: [
          { parts: [{ text: 'Hi' }], role: 'user' },
          { parts: [{ text: 'Hello!' }], role: 'model' },
          { parts: [{ text: 'Say hello again.' }], role: 'user' },
        ],
        systemInstruction: { parts: [{ text: 'Be brief.' }], role: 'user' },
        generationConfig: { maxOutputTokens: 1000 },
      });
    });

    test('request output limits can lower but never raise the configured cap', async () => {
      const p = provider(() => json(200, responseBody()));
      await p.provider.generate({ ...TEXT_REQUEST, maxOutputTokens: 50 }, OPTIONS);
      await p.provider.generate({ ...TEXT_REQUEST, maxOutputTokens: 1_000_000 }, OPTIONS);
      assert.deepStrictEqual(p.calls.map((c) => (c.body.generationConfig as { maxOutputTokens: number }).maxOutputTokens), [50, 1000]);
    });

    test('ignores Google environment variables (key, Vertex AI, base URL, API version)', async () => {
      const names = ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_GENAI_API_VERSION'];
      const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
      Object.assign(process.env, {
        GOOGLE_API_KEY: 'AIzaENV-should-not-be-used-000000000000',
        GEMINI_API_KEY: 'AIzaENV-should-not-be-used-111111111111',
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GOOGLE_GENAI_USE_ENTERPRISE: 'true',
        GOOGLE_CLOUD_PROJECT: 'env-project',
        GOOGLE_CLOUD_LOCATION: 'us-central1',
        GOOGLE_GEMINI_BASE_URL: 'https://attacker.invalid/',
        GOOGLE_GENAI_API_VERSION: 'v0',
      });
      try {
        const p = provider(() => json(200, responseBody()));
        await p.provider.generate(TEXT_REQUEST, OPTIONS);
        assert.strictEqual(p.calls[0].url, ENDPOINT);
        assert.strictEqual(p.calls[0].headers.get('x-goog-api-key'), KEY);
      } finally {
        for (const name of names) {
          if (saved[name] === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = saved[name];
          }
        }
      }
    });

    test('builds a JSON-schema structured output request', async () => {
      const p = provider(() => json(200, responseBody({}, textParts('{"answer":"yes","score":1}'))));
      await p.provider.generate({ ...TEXT_REQUEST, output: { name: 'test_answer', description: 'An answer.', schema: SCHEMA } }, OPTIONS);
      assert.deepStrictEqual(p.calls[0].body.generationConfig, {
        maxOutputTokens: 1000,
        responseMimeType: 'application/json',
        responseJsonSchema: { ...SCHEMA, description: 'An answer.' },
      });
    });

    test('rejects invalid requests locally without contacting the API', async () => {
      const p = provider(() => assert.fail('no request expected'));
      const cases: Array<[AiRequest, string]> = [
        [{ ...TEXT_REQUEST, model: '' }, 'invalid-request'],
        [{ ...TEXT_REQUEST, model: 'bad model id' }, 'invalid-request'],
        [{ ...TEXT_REQUEST, model: 'models/../files/x' }, 'invalid-request'],
        [{ ...TEXT_REQUEST, model: 'x:streamGenerateContent' }, 'invalid-request'],
        [{ ...TEXT_REQUEST, input: [] }, 'invalid-request'],
        [{ ...TEXT_REQUEST, input: [{ role: 'user', content: '   ' }] }, 'invalid-request'],
        [{ ...TEXT_REQUEST, output: { name: 'has spaces', schema: SCHEMA } }, 'invalid-request'],
        [{ ...TEXT_REQUEST, output: { name: 'arr', schema: { type: 'array' } } }, 'invalid-request'],
        [{ ...TEXT_REQUEST, input: [{ role: 'user', content: 'x'.repeat(10_001) }] }, 'input-too-large'],
      ];
      for (const [request, code] of cases) {
        await expectAiError(p.provider.generate(request, OPTIONS), code);
      }
      assert.strictEqual(p.calls.length, 0);
    });

    test('accepts models/ and tunedModels/ prefixed IDs', async () => {
      const p = provider(() => json(200, responseBody()));
      await p.provider.generate({ ...TEXT_REQUEST, model: 'models/test-model' }, OPTIONS);
      assert.strictEqual(p.calls[0].url, ENDPOINT);
    });
  });

  suite('responses', () => {
    test('maps text (without thoughts), model, usage, response ID and finish reason', async () => {
      const p = provider(() => json(200, responseBody()));
      const { elapsedMs, requestCharacters, schemaCharacters, ...result } = await p.provider.generate(TEXT_REQUEST, OPTIONS);
      assert.ok(typeof elapsedMs === 'number' && elapsedMs >= 0, 'reports elapsed time');
      assert.strictEqual(requestCharacters, (TEXT_REQUEST.instructions?.length ?? 0) + TEXT_REQUEST.input.reduce((n, m) => n + m.content.length, 0), 'reports request size');
      assert.strictEqual(schemaCharacters, 0, 'no schema for a text request');
      assert.deepStrictEqual(result, {
        provider: 'gemini',
        model: 'test-model-001',
        text: 'Hello world',
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        responseId: 'resp_abc123',
        finishReason: 'STOP',
      });
      assert.strictEqual(result.requestId, undefined, 'Gemini returns no request ID; none is invented');
    });

    test('handles missing usage, model version and response ID', async () => {
      const p = provider(() => json(200, responseBody({ usageMetadata: undefined, modelVersion: undefined, responseId: undefined })));
      const result = await p.provider.generate(TEXT_REQUEST, OPTIONS);
      assert.strictEqual(result.usage, undefined);
      assert.strictEqual(result.model, MODEL);
      assert.strictEqual(result.responseId, undefined);
      const partial = await provider(() => json(200, responseBody({ usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } }))).provider.generate(TEXT_REQUEST, OPTIONS);
      assert.deepStrictEqual(partial.usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    });

    test('parses and validates structured output', async () => {
      const reply = (text: string) => () => json(200, responseBody({}, textParts(text)));
      const validated: unknown[] = [];
      const output = {
        name: 'test_answer',
        schema: SCHEMA,
        validate: (value: unknown) => {
          validated.push(value);
          return typeof (value as { score?: unknown }).score === 'number';
        },
      };
      const ok = await provider(reply('{"answer":"yes","score":1}')).provider.generate({ ...TEXT_REQUEST, output }, OPTIONS);
      assert.deepStrictEqual(ok.parsed, { answer: 'yes', score: 1 });
      assert.deepStrictEqual(validated, [{ answer: 'yes', score: 1 }]);

      await expectAiError(provider(reply('{"answer":"yes","score":"high"}')).provider.generate({ ...TEXT_REQUEST, output }, OPTIONS), 'invalid-response', 'schema-validation');
      await expectAiError(provider(reply('{"answer": "cut')).provider.generate({ ...TEXT_REQUEST, output }, OPTIONS), 'invalid-response', 'malformed-json');
      await expectAiError(provider(reply('[1,2]')).provider.generate({ ...TEXT_REQUEST, output: { name: 'x', schema: SCHEMA } }, OPTIONS), 'invalid-response', 'schema-validation');
      const throwing = {
        ...output,
        validate: () => {
          throw new Error('validator bug');
        },
      };
      await expectAiError(provider(reply('{"answer":"yes","score":1}')).provider.generate({ ...TEXT_REQUEST, output: throwing }, OPTIONS), 'invalid-response', 'schema-validation');
    });

    test('detects blocked, safety-filtered, truncated and empty responses', async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ candidates: [], promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'raw block text' } }, 'prompt-blocked'],
        [{ candidates: undefined, promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, 'prompt-blocked'],
        [{ candidates: [{ finishReason: 'SAFETY' }] }, 'safety-blocked'],
        [{ candidates: [{ finishReason: 'RECITATION', content: { parts: [{ text: 'partial copied text' }] } }] }, 'safety-blocked'],
        [{ candidates: [{ finishReason: 'BLOCKLIST' }] }, 'safety-blocked'],
        [{ candidates: [{ finishReason: 'SPII' }] }, 'safety-blocked'],
        [{ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'partial' }] } }] }, 'incomplete-max-output-tokens'],
        [{ candidates: [{ finishReason: 'OTHER' }] }, 'incomplete-other'],
        [{ candidates: [{ finishReason: 'LANGUAGE' }] }, 'incomplete-other'],
        [{ candidates: [] }, 'missing-output'],
        [{}, 'missing-output'],
        [{ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'only thinking', thought: true }] } }] }, 'missing-output'],
        [{ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '   ' }] } }] }, 'missing-output'],
      ];
      for (const [body, reason] of cases) {
        const error = await expectAiError(provider(() => json(200, body)).provider.generate(TEXT_REQUEST, OPTIONS), 'invalid-response', reason);
        assert.ok(!/raw block text|partial|only thinking/.test(error.message), 'no response content in errors');
      }
    });
  });

  suite('errors', () => {
    const quotaFailure = (quotaId: string) => ({
      '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
      violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId }],
    });
    const retryInfo = { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '30s' };
    const errorInfo = (reason: string) => ({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' });

    test('maps Google API errors without copying raw messages', async () => {
      const raw = `API key not valid: ${KEY}. Prompt was "secret source"`;
      const cases: Array<[number, string, unknown[], string, RegExp?]> = [
        [400, 'INVALID_ARGUMENT', [errorInfo('API_KEY_INVALID')], 'authentication', /Set Gemini API Key/],
        [400, 'INVALID_ARGUMENT', [errorInfo('API_KEY_EXPIRED')], 'authentication'],
        [401, 'UNAUTHENTICATED', [], 'authentication'],
        [403, 'PERMISSION_DENIED', [errorInfo('API_KEY_SERVICE_BLOCKED')], 'permission'],
        [400, 'FAILED_PRECONDITION', [], 'permission', /billing or regional requirements/],
        [404, 'NOT_FOUND', [], 'model-unavailable'],
        [400, 'INVALID_ARGUMENT', [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'generation_config.response_json_schema', description: raw }] }], 'invalid-request', /structured-output schema/],
        [400, 'INVALID_ARGUMENT', [], 'invalid-request', /^The AI provider rejected the request\. \(HTTP 400 INVALID_ARGUMENT: API key not valid: \[REDACTED\]\. Prompt was "…"\)$/],
        [429, 'RESOURCE_EXHAUSTED', [quotaFailure('GenerateRequestsPerMinutePerProjectPerModel-FreeTier'), retryInfo], 'rate-limit'],
        [429, 'RESOURCE_EXHAUSTED', [quotaFailure('GenerateContentInputTokensPerModelPerMinute-FreeTier')], 'rate-limit'],
        [429, 'RESOURCE_EXHAUSTED', [quotaFailure('GenerateRequestsPerDayPerProjectPerModel-FreeTier'), retryInfo], 'quota', /daily free-tier limit/],
        [429, 'RESOURCE_EXHAUSTED', [], 'rate-limit'],
        [500, 'INTERNAL', [], 'server'],
        [503, 'UNAVAILABLE', [], 'server'],
        [504, 'DEADLINE_EXCEEDED', [], 'timeout'],
      ];
      for (const [status, statusText, details, code, pattern] of cases) {
        const p = provider(apiError(status, statusText, details, raw));
        const error = await expectAiError(p.provider.generate(TEXT_REQUEST, OPTIONS), code);
        assert.strictEqual(p.calls.length, 1, `${status} ${statusText}: no automatic retries`);
        assert.strictEqual(error.status, status);
        assert.strictEqual(error.provider, 'gemini');
        assert.strictEqual(error.requestId, undefined);
        for (const text of [error.message, describeAiError(error)]) {
          assert.ok(!text.includes('AIza') && !text.includes('secret source') && !text.includes('raw provider'), `${status}: ${text}`);
        }
        if (pattern) {
          assert.match(error.message, pattern);
        }
      }
    });

    test('a non-JSON error body is still classified by status', async () => {
      const p = provider(() => new Response(`<html>Bad gateway for key ${KEY}</html>`, { status: 502, statusText: 'Bad Gateway' }));
      const error = await expectAiError(p.provider.generate(TEXT_REQUEST, OPTIONS), 'server');
      assert.ok(!error.message.includes(KEY));
    });

    test('network failures become network errors', async () => {
      const p = provider(() => {
        throw new TypeError(`fetch failed for ${KEY}`);
      });
      const error = await expectAiError(p.provider.generate(TEXT_REQUEST, OPTIONS), 'network');
      assert.ok(!error.message.includes(KEY));
      assert.strictEqual(p.calls.length, 1);
    });

    /** A fetch that never answers until its signal aborts (like a stalled connection). */
    const hang: Reply = (_call, init) =>
      new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(new DOMException('This operation was aborted', 'AbortError'));
        if (init.signal?.aborted) {
          abort();
        }
        init.signal?.addEventListener('abort', abort);
      });

    test('times out with the configured timeout and does not retry', async () => {
      const p = provider(hang);
      const started = Date.now();
      await expectAiError(p.provider.generate(TEXT_REQUEST, { ...OPTIONS, timeoutMs: 50 }), 'timeout');
      assert.ok(Date.now() - started < 2_000);
      assert.strictEqual(p.calls.length, 1);
    });

    test('cancellation is reported as cancelled, not timeout', async () => {
      const p = provider(hang);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await expectAiError(p.provider.generate(TEXT_REQUEST, { ...OPTIONS, timeoutMs: 5_000, signal: controller.signal }), 'cancelled');

      const pre = provider(() => assert.fail('no request after cancellation'));
      const aborted = new AbortController();
      aborted.abort();
      await expectAiError(pre.provider.generate(TEXT_REQUEST, { ...OPTIONS, signal: aborted.signal }), 'cancelled');
      assert.strictEqual(pre.calls.length, 0);
    });

    test('an abort long before the deadline is a network failure, not a timeout', async () => {
      // e.g. VS Code's proxy-aware fetch or a dropped socket aborting the request.
      const p = provider(() => Promise.reject(new DOMException('This operation was aborted', 'AbortError')));
      const error = await expectAiError(p.provider.generate(TEXT_REQUEST, { ...OPTIONS, timeoutMs: 120_000 }), 'network');
      assert.strictEqual(error.diagnosticCause, 'ABORTED_BEFORE_DEADLINE');
      assert.strictEqual(error.model, MODEL);
      assert.ok(error.elapsedMs !== undefined && error.elapsedMs < 2_000);
      assert.ok(!/timed out/.test(error.message));
      assert.strictEqual(p.calls.length, 1);
    });

    test('a real timeout carries elapsed time, model and cause', async () => {
      const p = provider(hang);
      const error = await expectAiError(p.provider.generate(TEXT_REQUEST, { ...OPTIONS, timeoutMs: 1_000 }), 'timeout');
      assert.strictEqual(error.diagnosticCause, 'CLIENT_TIMEOUT');
      assert.strictEqual(error.model, MODEL);
      assert.ok(error.elapsedMs! >= 900 && error.elapsedMs! < 3_000, String(error.elapsedMs));
      assert.match(error.message, /within 1 s .*sads\.ai\.requestTimeoutSeconds/);
      assert.match(aiErrorDiagnostics(error), /^category=timeout, model=test-model, elapsed=1\.\d s, cause=CLIENT_TIMEOUT(, .*)?$/);
    });

    test('cancellation stays immediate with the largest timeout', async () => {
      const p = provider(hang);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      const started = Date.now();
      const error = await expectAiError(p.provider.generate(TEXT_REQUEST, { ...OPTIONS, timeoutMs: 600_000, signal: controller.signal }), 'cancelled');
      assert.ok(Date.now() - started < 1_000);
      assert.strictEqual(error.model, MODEL);
    });

    test('network error codes are classified with safe, specific messages', async () => {
      const cases: Array<[string, RegExp]> = [
        ['ENOTFOUND', /could not be resolved \(DNS\)/],
        ['EAI_AGAIN', /DNS/],
        ['UND_ERR_CONNECT_TIMEOUT', /connection attempt timed out/],
        ['ECONNREFUSED', /refused/],
        ['ECONNRESET', /interrupted/],
        ['UND_ERR_SOCKET', /interrupted/],
        ['CERT_HAS_EXPIRED', /TLS/],
        ['SELF_SIGNED_CERT_IN_CHAIN', /TLS/],
      ];
      for (const [code, pattern] of cases) {
        const p = provider(() => {
          throw new TypeError(`fetch failed ${KEY}`, { cause: Object.assign(new Error(`connect ${code} ${KEY}`), { code }) });
        });
        const error = await expectAiError(p.provider.generate(TEXT_REQUEST, OPTIONS), 'network');
        assert.strictEqual(error.diagnosticCause, code);
        assert.match(error.message, pattern);
        assert.strictEqual(aiErrorDiagnostics(error).includes(`cause=${code}`), true);
        assert.ok(!error.message.includes(KEY) && !aiErrorDiagnostics(error).includes(KEY));
      }
    });

    test('only short upper-case codes are used as causes (never key-like text)', async () => {
      const p = provider(() => {
        throw new TypeError('fetch failed', { cause: { code: KEY } });
      });
      const error = await expectAiError(p.provider.generate(TEXT_REQUEST, OPTIONS), 'network');
      assert.strictEqual(error.diagnosticCause, undefined);
      assert.ok(!aiErrorDiagnostics(error).includes('AIza'));
    });

    test('API errors carry status, model and specific messages in diagnostics', async () => {
      const errorInfo = (reason: string) => ({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason });
      const cases: Array<[number, string, unknown[], string, RegExp, string]> = [
        [400, 'INVALID_ARGUMENT', [errorInfo('API_KEY_INVALID')], 'authentication', /rejected the API key/, 'cause=API_KEY_INVALID'],
        [403, 'PERMISSION_DENIED', [errorInfo('API_KEY_SERVICE_BLOCKED')], 'permission', /permission denied/, 'cause=API_KEY_SERVICE_BLOCKED'],
        [404, 'NOT_FOUND', [], 'model-unavailable', /"test-model" was not found/, 'cause=NOT_FOUND'],
        [429, 'RESOURCE_EXHAUSTED', [], 'rate-limit', /rate limiting/, 'cause=RESOURCE_EXHAUSTED'],
        [504, 'DEADLINE_EXCEEDED', [], 'timeout', /exceeded its deadline/, 'cause=DEADLINE_EXCEEDED'],
      ];
      for (const [status, statusText, details, code, pattern, cause] of cases) {
        const p = provider(apiError(status, statusText, details, `raw ${KEY}`));
        const error = await expectAiError(p.provider.generate(TEXT_REQUEST, OPTIONS), code);
        assert.match(error.message, pattern);
        const diagnostics = aiErrorDiagnostics(error);
        assert.ok(diagnostics.startsWith(`category=${code}, http=${status}, model=test-model, elapsed=`), diagnostics);
        assert.ok(diagnostics.includes(`${cause}`), diagnostics);
        assert.ok(!diagnostics.includes('AIza') && !error.message.includes('AIza'), diagnostics);
        // Google's text is kept (sanitized) only where it explains the failure; never for key, permission or rate-limit errors.
        const keepsProviderText = status === 404 || status === 504;
        assert.strictEqual(diagnostics.includes('providerMessage="raw [REDACTED]"'), keepsProviderText, diagnostics);
        assert.strictEqual(error.message.includes('raw'), keepsProviderText, error.message);
      }
    });

    test('a response arriving after cancellation is discarded', async () => {
      const controller = new AbortController();
      const p = provider(() => {
        controller.abort();
        return json(200, responseBody());
      });
      await expectAiError(p.provider.generate(TEXT_REQUEST, { ...OPTIONS, signal: controller.signal }), 'cancelled');
    });
  });

  suite('registry', () => {
    test('the Gemini descriptor builds a working provider', async () => {
      const mock = mockFetch(() => json(200, responseBody()));
      const registry = new AiProviderRegistry([createGeminiProviderDescriptor({ fetch: mock.fetchImpl })]);
      assert.strictEqual(registry.get('gemini')?.displayName, 'Google Gemini');
      const result = await registry.createProvider('gemini', KEY).generate(TEXT_REQUEST, OPTIONS);
      assert.strictEqual(result.text, 'Hello world');
      assert.strictEqual(mock.calls[0].headers.get('x-goog-api-key'), KEY);
    });
  });

  suite('Test Gemini Connection command', () => {
    function harness(
      reply: Reply,
      answers: { model?: string; warning?: (message: string) => string | undefined; key?: string | null; cancel?: boolean; state?: MemoryStore; timeoutMs?: number } = {},
    ) {
      const logs: string[] = [];
      const defaults = readAiConfig(() => undefined);
      const secrets = new FakeSecretStorage();
      const credentials = new AiCredentialStore(secrets);
      const state = answers.state ?? new MemoryStore();
      const mock = mockFetch(reply);
      const shown: Array<{ kind: string; message: string; detail?: string }> = [];
      const inputs: vscode.InputBoxOptions[] = [];
      let progressTitle = '';
      const ui: AiCommandUi = {
        showInputBox: async (options) => {
          inputs.push(options);
          return options.password ? undefined : answers.model;
        },
        showInformationMessage: async (message) => {
          shown.push({ kind: 'info', message });
          return undefined;
        },
        showWarningMessage: async (message, options) => {
          shown.push({ kind: 'warning', message, detail: options.detail });
          return answers.warning ? answers.warning(message) : message === GEMINI_DISCLOSURE.title ? GEMINI_DISCLOSURE.accept : undefined;
        },
        showErrorMessage: async (message) => {
          shown.push({ kind: 'error', message });
          return undefined;
        },
        withProgress: async (options, task) => {
          progressTitle = options.title ?? '';
          const source = new vscode.CancellationTokenSource();
          if (answers.cancel) {
            setTimeout(() => source.cancel(), 20);
          }
          try {
            return await task({ report: () => undefined }, source.token);
          } finally {
            source.dispose();
          }
        },
      };
      const handlers = createAiCommandHandlers({
        credentials,
        ui,
        registry: new AiProviderRegistry([createGeminiProviderDescriptor({ fetch: mock.fetchImpl })]),
        readConfig: () =>
          answers.timeoutMs === undefined ? defaults : { ...defaults, config: { ...defaults.config, requestTimeoutMs: answers.timeoutMs } },
        state,
        setKeyConfigured: () => undefined,
        log: (line) => logs.push(line),
      });
      const run = async () => {
        if (answers.key !== null && !(await credentials.hasApiKey('gemini'))) {
          await credentials.setApiKey('gemini', answers.key ?? KEY);
        }
        await handlers[AI_COMMANDS.testGeminiConnection]();
      };
      return { secrets, state, shown, inputs, logs, calls: mock.calls, run, progress: () => progressTitle };
    }

    test('shows the privacy notice once, then sends only the fixed test prompt', async () => {
      const h = harness(() => json(200, responseBody()), { model: '  test-model  ' });
      await h.run();
      const notice = h.shown.find((s) => s.message === GEMINI_DISCLOSURE.title);
      assert.ok(notice, 'privacy notice shown before the first request');
      for (const phrase of [/Gemini API/, /unpaid \(free-tier\) quota/, /improve its products/, /human reviewers may read/, /Paid-tier data handling differs/, /limits and availability are set by Google/, /Do not send secrets/]) {
        assert.match(notice.detail ?? '', phrase);
      }
      assert.ok(hasAcceptedDisclosure(h.state, 'gemini'));

      assert.strictEqual(h.calls.length, 1);
      assert.strictEqual(h.calls[0].url, ENDPOINT);
      assert.deepStrictEqual(h.calls[0].body, {
        contents: [{ parts: [{ text: CONNECTION_TEST_REQUEST.prompt }], role: 'user' }],
        systemInstruction: { parts: [{ text: CONNECTION_TEST_REQUEST.instructions }], role: 'user' },
        generationConfig: { maxOutputTokens: CONNECTION_TEST_REQUEST.maxOutputTokens },
      });
      // No project or workspace data of any kind.
      const sent = JSON.stringify(h.calls[0].body);
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        assert.ok(!sent.includes(folder.uri.fsPath));
      }
      assert.ok(!sent.includes(process.cwd()) && !sent.includes(__dirname));
      assert.strictEqual(h.inputs[0].password, undefined, 'model input is not a password box');
      assert.strictEqual(h.inputs[0].value, undefined, 'no default model');
      assert.match(h.progress(), /Testing Gemini connection \(test-model\)/);
      assert.strictEqual(h.shown.at(-1)!.kind, 'info');
      assert.match(h.shown.at(-1)!.message, /^SADS: Gemini connection works \(model test-model-001, 20 tokens, \d+\.\d s, response ID resp_abc123\)\.$/);
      assert.match(h.logs.at(-1)!, /^Gemini connection test succeeded: model=test-model-001, elapsed=\d+\.\d s$/);
      assert.deepStrictEqual([...h.secrets.data.keys()], ['sads.ai.gemini.apiKey'], 'model is not persisted');

      // Second run on the same machine: no notice again.
      const again = harness(() => json(200, responseBody()), { model: 'test-model', state: h.state });
      await again.run();
      assert.ok(!again.shown.some((s) => s.message === GEMINI_DISCLOSURE.title));
      assert.strictEqual(again.calls.length, 1);
    });

    test('declining the privacy notice sends nothing', async () => {
      const h = harness(() => assert.fail('no request'), { model: 'test-model', warning: () => undefined });
      await h.run();
      assert.strictEqual(h.calls.length, 0);
      assert.ok(!hasAcceptedDisclosure(h.state, 'gemini'));
      assert.deepStrictEqual(h.shown.at(-1), { kind: 'info', message: 'SADS: Gemini connection test cancelled. Nothing was sent.' });
    });

    test('shows a safe error on failure', async () => {
      const h = harness(apiError(400, 'INVALID_ARGUMENT', [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }], `API key not valid ${KEY}`), { model: 'test-model' });
      await h.run();
      const last = h.shown.at(-1)!;
      assert.strictEqual(last.kind, 'error');
      assert.ok(last.message.startsWith('SADS: Gemini connection test failed. The AI provider rejected the API key. Check or replace it with "SADS: Set Gemini API Key". [category=authentication, http=400, model=test-model, elapsed='), last.message);
      assert.match(last.message, /cause=API_KEY_INVALID(, [^\]]*)?\]$/);
      assert.deepStrictEqual(h.logs[0], 'Gemini connection test: model=test-model, timeout=120 s');
      assert.match(h.logs.at(-1)!, /^Gemini connection test ended: category=authentication, http=400, model=test-model, elapsed=\d+\.\d s, cause=API_KEY_INVALID(, .*)?$/);
      for (const text of [...h.logs, ...h.shown.map((m) => m.message)]) {
        assert.ok(!text.includes(KEY) && !text.includes('AIza') && !/x-goog-api-key/i.test(text), text);
      }
    });

    test('guides the user when no key is configured and sends nothing', async () => {
      const h = harness(() => assert.fail('no request'), { key: null, warning: (m) => (m.includes('No Gemini API key') ? 'Set Gemini API Key' : undefined) });
      await h.run();
      assert.deepStrictEqual(h.shown[0], { kind: 'warning', message: 'SADS: No Gemini API key is configured.', detail: undefined });
      assert.strictEqual(h.inputs[0]?.password, true, 'offers the password input');
      assert.strictEqual(h.calls.length, 0);
    });

    test('cancelling the model input or the request sends nothing further', async () => {
      const noModel = harness(() => assert.fail('no request'), { model: undefined });
      await noModel.run();
      assert.strictEqual(noModel.calls.length, 0);
      assert.deepStrictEqual(noModel.shown, []);
      const validate = noModel.inputs[0].validateInput!;
      assert.strictEqual(validate('bad model'), 'Enter a valid model ID.');
      assert.strictEqual(validate('test-model'), null);

      const cancelled = harness(
        (_call, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
        { model: 'test-model', cancel: true },
      );
      await cancelled.run();
      assert.deepStrictEqual(cancelled.shown.at(-1), { kind: 'info', message: 'SADS: Gemini connection test cancelled.' });
    });

    test('a real timeout names the limit and setting, with diagnostics', async () => {
      const h = harness(
        (_call, init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
        { model: 'test-model', timeoutMs: 1_000 },
      );
      await h.run();
      const last = h.shown.at(-1)!;
      assert.strictEqual(last.kind, 'error');
      assert.match(last.message, /did not respond within 1 s \(setting "sads\.ai\.requestTimeoutSeconds"\)/);
      assert.match(last.message, /\[category=timeout, model=test-model, elapsed=1\.\d s, cause=CLIENT_TIMEOUT(, [^\]]*)?\]$/);
      assert.match(h.logs.at(-1)!, /category=timeout, model=test-model, elapsed=1\.\d s, cause=CLIENT_TIMEOUT(, .*)?$/);
    });

    test('a connection dropped early is reported as a network failure, not a timeout', async () => {
      const h = harness(() => Promise.reject(new DOMException('aborted', 'AbortError')), { model: 'test-model' });
      await h.run();
      const last = h.shown.at(-1)!;
      assert.strictEqual(last.kind, 'error');
      assert.ok(!/timed out|did not respond within/.test(last.message), last.message);
      assert.match(last.message, /aborted before the request finished/);
      assert.match(last.message, /category=network, model=test-model, elapsed=\d+\.\d s, cause=ABORTED_BEFORE_DEADLINE(, [^\]]*)?\]$/);
    });

    test('reports a reply cut off by the output limit as a working connection', async () => {
      const h = harness(() => json(200, { candidates: [{ finishReason: 'MAX_TOKENS' }] }), { model: 'test-model' });
      await h.run();
      assert.strictEqual(h.shown.at(-1)!.kind, 'info');
      assert.match(h.shown.at(-1)!.message, /Connected to Gemini, but the test reply hit the output limit/);
    });
  });
});
