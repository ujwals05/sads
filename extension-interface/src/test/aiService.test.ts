import * as assert from 'assert';
import * as os from 'os';
import * as vscode from 'vscode';
import { z } from 'zod';

import {
  AiCredentialStore,
  AiError,
  AiProviderRegistry,
  AiService,
  MAX_RETRY_AFTER_MS,
  aiErrorDiagnostics,
  createGeminiProviderDescriptor,
  readAiConfig,
  retryDelayFromErrorBody,
  summarizeIssues,
  toGeminiJsonSchema,
  type AiCallOptions,
  type AiProvider,
  type AiProviderDescriptor,
  type AiRequest,
  type AiResult,
  type AiServiceDeps,
} from '../ai';
import { createModelContracts } from '../understanding/contracts';
import { SYNTHETIC_SMOKE_TEST, createStructuredOutputSmokeTest, syntheticSmokeTestRequest, type SmokeTestUi } from '../understanding/smokeTest';
import { FakeSecretStorage } from './helpers';

// Clearly fake values: no real key or model ID is ever used.
const KEY = 'AIzaTEST-0123456789abcdefghijklmnopqrs';
const MODEL = 'test-model';
const SCHEMA = z.strictObject({ answer: z.enum(['yes', 'no']), score: z.number().int().min(0).max(10) });
const OUTPUT = { name: 'test_answer', description: 'An answer.', schema: SCHEMA };
const INPUT = [{ role: 'user' as const, content: 'Question?' }];

type Behaviour = (request: AiRequest, options: AiCallOptions) => Promise<AiResult>;

/** Provider double that, like the real adapters, runs `output.validate` on the parsed JSON. */
class FakeProvider implements AiProvider {
  readonly id = 'gemini' as const;
  readonly calls: Array<{ request: AiRequest; options: AiCallOptions }> = [];
  constructor(private readonly behaviour: Behaviour) {}
  generate(request: AiRequest, options: AiCallOptions) {
    this.calls.push({ request, options });
    return this.behaviour(request, options);
  }
}

function reply(parsed: unknown, { runValidate = true } = {}): Behaviour {
  return async (request) => {
    if (runValidate && request.output?.validate && !request.output.validate(parsed)) {
      throw new AiError('invalid-response', undefined, { provider: 'gemini', reason: 'schema-validation', model: request.model });
    }
    return { provider: 'gemini', model: `${request.model}-001`, text: JSON.stringify(parsed), parsed, usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 }, responseId: 'resp_1', finishReason: 'STOP', elapsedMs: 42 };
  };
}

interface Harness {
  service: AiService;
  provider?: FakeProvider;
  created: string[];
  logs: string[];
  disclosures: number;
}

function harness(behaviour: Behaviour, overrides: Partial<AiServiceDeps> & { descriptor?: Partial<AiProviderDescriptor>; model?: string } = {}): Harness {
  const h: Harness = { service: undefined as unknown as AiService, created: [], logs: [], disclosures: 0 };
  const descriptor: AiProviderDescriptor = {
    id: 'gemini',
    displayName: 'Fake Gemini',
    requiresApiKey: true,
    create: (apiKey) => {
      h.created.push(apiKey);
      h.provider = new FakeProvider(behaviour);
      return h.provider;
    },
    structuredOutput: { toJsonSchema: (schema) => toGeminiJsonSchema(schema).schema },
    ...overrides.descriptor,
  };
  h.service = new AiService({
    credentials: { requireApiKey: async () => KEY },
    registry: new AiProviderRegistry([descriptor]),
    readConfig: () => readAiConfig(() => undefined),
    readModel: () => ({ model: 'model' in overrides ? overrides.model : MODEL }),
    ensureDisclosure: async () => {
      h.disclosures++;
      return true;
    },
    log: (line) => h.logs.push(line),
    ...overrides,
  });
  return h;
}

async function failure(promise: Promise<unknown>): Promise<AiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AiError, `expected AiError, got ${String(error)}`);
    return error;
  }
  return assert.fail('expected the call to fail');
}

function assertNoSecrets(text: string) {
  assert.ok(!text.includes(KEY) && !text.includes('AIza') && !/x-goog-api-key/i.test(text), text);
}

// ------------------------------------------------------------- Gemini over a mock fetch

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
  raw: string;
}

function mockFetch(respond: (call: Captured, init: RequestInit) => Response | Promise<Response>) {
  const calls: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const raw = typeof init.body === 'string' ? init.body : '';
    const call = { url: String(input), headers: new Headers(init.headers as ConstructorParameters<typeof Headers>[0]), body: raw ? JSON.parse(raw) : {}, raw };
    calls.push(call);
    return respond(call, init);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const geminiText = (text: string) =>
  json(200, {
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
    modelVersion: `${MODEL}-001`,
    responseId: 'resp_gemini',
  });
const hang = (_call: Captured, init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
  });

function geminiService(respond: Parameters<typeof mockFetch>[0], deps: Partial<AiServiceDeps> = {}) {
  const mock = mockFetch(respond);
  const logs: string[] = [];
  const service = new AiService({
    credentials: { requireApiKey: async () => KEY },
    registry: new AiProviderRegistry([createGeminiProviderDescriptor({ fetch: mock.fetchImpl })]),
    readConfig: () => readAiConfig(() => undefined),
    readModel: () => ({ model: MODEL }),
    log: (line) => logs.push(line),
    ...deps,
  });
  return { ...mock, service, logs };
}

suite('AI service (structured output)', () => {
  suite('provider and model selection', () => {
    test('uses the configured provider and the saved model; an override wins', async () => {
      const h = harness(reply({ answer: 'yes', score: 3 }));
      assert.deepStrictEqual(
        (({ providerId, providerName, model }) => ({ providerId, providerName, model }))(h.service.resolveTarget()),
        { providerId: 'gemini', providerName: 'Fake Gemini', model: MODEL },
      );
      await h.service.generateStructured({ output: OUTPUT, input: INPUT, model: ' other-model ' });
      assert.strictEqual(h.provider!.calls[0].request.model, 'other-model');
      assert.deepStrictEqual(h.created, [KEY], 'the key goes only to the provider factory');
    });

    test('requires a model and rejects key-like or invalid overrides without sending', async () => {
      const none = harness(reply({}), { model: undefined });
      const error = await failure(none.service.generateStructured({ output: OUTPUT, input: INPUT }));
      assert.strictEqual(error.code, 'invalid-request');
      assert.match(error.message, /Choose a Fake Gemini model in AI Settings/);
      for (const model of [KEY, 'has spaces', '../x']) {
        const h = harness(reply({}));
        const e = await failure(h.service.generateStructured({ output: OUTPUT, input: INPUT, model }));
        assert.strictEqual(e.code, 'invalid-request');
        assertNoSecrets(e.message + aiErrorDiagnostics(e));
        assert.deepStrictEqual(h.created, []);
      }
    });

    test('a provider without an adapter or without structured output sends nothing', async () => {
      const noAdapter = harness(reply({}), { descriptor: { create: undefined } });
      assert.strictEqual((await failure(noAdapter.service.generateStructured({ output: OUTPUT, input: INPUT }))).code, 'provider-unavailable');
      const noStructured = harness(reply({}), { descriptor: { structuredOutput: undefined } });
      const error = await failure(noStructured.service.generateStructured({ output: OUTPUT, input: INPUT }));
      assert.strictEqual(error.code, 'provider-unavailable');
      assert.deepStrictEqual(noStructured.created, []);
    });

    test('a missing key reports not-configured and sends nothing', async () => {
      const h = harness(reply({}), { credentials: new AiCredentialStore(new FakeSecretStorage()) });
      assert.strictEqual((await failure(h.service.generateStructured({ output: OUTPUT, input: INPUT }))).code, 'not-configured');
      assert.deepStrictEqual(h.created, []);
    });

    test('declining the privacy notice sends nothing', async () => {
      const h = harness(reply({}), { ensureDisclosure: async () => false });
      const error = await failure(h.service.generateStructured({ output: OUTPUT, input: INPUT }));
      assert.strictEqual(error.code, 'cancelled');
      assert.match(error.message, /Nothing was sent/);
      assert.deepStrictEqual(h.created, []);
    });
  });

  suite('requests and validation', () => {
    test('sends the converted schema with a Zod validator and returns typed data plus usage', async () => {
      const h = harness(reply({ answer: 'no', score: 9 }));
      const result = await h.service.generateStructured({ output: OUTPUT, instructions: 'Be brief.', input: INPUT });
      const data: { answer: 'yes' | 'no'; score: number } = result.data;
      assert.deepStrictEqual(data, { answer: 'no', score: 9 });
      assert.deepStrictEqual(result.usage, { inputTokens: 5, outputTokens: 7, totalTokens: 12 });
      assert.strictEqual(result.model, `${MODEL}-001`);
      assert.strictEqual(result.elapsedMs, 42);
      const { request, options } = h.provider!.calls[0];
      assert.deepStrictEqual(request.output?.schema, toGeminiJsonSchema(SCHEMA).schema);
      assert.strictEqual(typeof request.output?.validate, 'function');
      assert.strictEqual(request.instructions, 'Be brief.');
      const defaults = readAiConfig(() => undefined).config;
      assert.strictEqual(options.timeoutMs, defaults.requestTimeoutMs);
      assert.strictEqual(options.maxOutputTokens, defaults.maxOutputTokens);
      assert.strictEqual(h.disclosures, 1);
    });

    test('timeout and output-token options override the settings within bounds', async () => {
      const h = harness(reply({ answer: 'yes', score: 1 }));
      await h.service.generateStructured({ output: OUTPUT, input: INPUT }, { timeoutMs: 1_234, maxOutputTokens: 20_000 });
      assert.strictEqual(h.provider!.calls[0].options.timeoutMs, 1_234);
      assert.strictEqual(h.provider!.calls[0].options.maxOutputTokens, 20_000);
      for (const options of [{ timeoutMs: 0 }, { timeoutMs: 600_001 }, { timeoutMs: 1.5 }, { maxOutputTokens: 0 }, { maxOutputTokens: 32_769 }, { maxOutputTokens: Number.NaN }]) {
        const bad = harness(reply({}));
        assert.strictEqual((await failure(bad.service.generateStructured({ output: OUTPUT, input: INPUT }, options))).code, 'invalid-request', JSON.stringify(options));
        assert.deepStrictEqual(bad.created, []);
      }
    });

    test('rejects an invalid output name or an unconvertible schema before sending', async () => {
      const h = harness(reply({}));
      assert.strictEqual((await failure(h.service.generateStructured({ output: { ...OUTPUT, name: 'bad name' }, input: INPUT }))).code, 'invalid-request');
      const record = { name: 'rec', schema: z.strictObject({ m: z.record(z.string(), z.string()) }) };
      const error = await failure(h.service.generateStructured({ output: record, input: INPUT }));
      assert.strictEqual(error.code, 'invalid-request');
      assert.match(error.message, /output schema/);
      assert.deepStrictEqual(h.created, []);
    });

    test('malformed responses fail with safe "path:code" issues only', async () => {
      const cases: Array<[unknown, string[]]> = [
        [{ answer: 'yes' }, ['score:invalid_type']],
        [{ answer: 'maybe', score: 1 }, ['answer:invalid_value']],
        [{ answer: 'yes', score: 11 }, ['score:too_big']],
        [{ answer: 'yes', score: 1, [KEY]: 'x', '/etc/passwd': 1 }, [':unrecognized_keys']],
        [[], [':invalid_type']],
      ];
      for (const [parsed, issues] of cases) {
        const h = harness(reply(parsed));
        const error = await failure(h.service.generateStructured({ output: OUTPUT, input: INPUT }));
        assert.strictEqual(error.code, 'invalid-response');
        assert.strictEqual(error.reason, 'schema-validation');
        assert.deepStrictEqual(error.validationIssues, issues, JSON.stringify(parsed));
        const text = [error.message, aiErrorDiagnostics(error), ...h.logs].join('\n');
        assertNoSecrets(text);
        assert.ok(!text.includes('/etc/passwd') && !text.includes('maybe'), text);
      }
    });

    test('invalid evidence, module and enum values from a contract are rejected', async () => {
      const contracts = createModelContracts({ excerptIds: ['E1'], moduleIds: ['.::src/a'] });
      const claim = (excerptId: string, confidence = 'confirmed') => ({ statement: 'x', confidence, evidence: [{ excerptId, startLine: null, endLine: null, quote: null, why: 'y' }] });
      const module = (moduleId: string, excerptId = 'E1') => ({ modules: [{ moduleId, responsibility: claim(excerptId), keyExcerpts: [], publicInterface: [], relationships: [] }] });
      const output = { name: 'modules', schema: contracts.modules() };
      assert.ok((await harness(reply(module('.::src/a'))).service.generateStructured({ output, input: INPUT })).data.modules.length === 1);
      const cases: Array<[unknown, string]> = [
        [module('.::src/a', 'E2'), 'modules[0].responsibility.evidence[0].excerptId:invalid_value'],
        [module('.::src/other'), 'modules[0].moduleId:invalid_value'],
        [{ modules: [{ ...module('.::src/a').modules[0], responsibility: claim('E1', 'sure') }] }, 'modules[0].responsibility.confidence:invalid_value'],
      ];
      for (const [parsed, issue] of cases) {
        const error = await failure(harness(reply(parsed)).service.generateStructured({ output, input: INPUT }));
        assert.deepStrictEqual(error.validationIssues, [issue]);
      }
    });

    test('validates again when a provider did not run the validator', async () => {
      const h = harness(reply({ answer: 'maybe', score: 1 }, { runValidate: false }));
      const error = await failure(h.service.generateStructured({ output: OUTPUT, input: INPUT }));
      assert.strictEqual(error.reason, 'schema-validation');
      assert.deepStrictEqual(error.validationIssues, ['answer:invalid_value']);
      const ok = await harness(reply({ answer: 'yes', score: 2 }, { runValidate: false })).service.generateStructured({ output: OUTPUT, input: INPUT });
      assert.deepStrictEqual(ok.data, { answer: 'yes', score: 2 });
    });

    test('summarizeIssues hides non-identifier keys and limits the count', () => {
      const issues = [
        { code: 'custom', path: ['a', 0, 'b c', KEY], message: KEY, input: KEY },
        ...Array.from({ length: 15 }, () => ({ code: 'invalid_type', path: ['x'], message: 'm', expected: 'string' })),
      ] as unknown as z.core.$ZodIssue[];
      const summary = summarizeIssues(issues);
      assert.strictEqual(summary.length, 10);
      assert.strictEqual(summary[0], 'a[0].?.?:custom');
    });

    test('logs safe metadata only (no prompts, responses or keys)', async () => {
      const h = harness(reply({ answer: 'yes', score: 4 }));
      await h.service.generateStructured({ output: OUTPUT, instructions: 'SECRET-INSTRUCTION', input: [{ role: 'user', content: 'SECRET-PROMPT' }] });
      const failing = harness(reply({ answer: 'SECRET-ANSWER', [KEY]: 1 }));
      await failure(failing.service.generateStructured({ output: OUTPUT, input: [{ role: 'user', content: 'SECRET-PROMPT' }] }));
      assert.match(failing.logs.join('\n'), /Structured output "test_answer" failed: category=invalid-response, reason=schema-validation/);
      const text = [...h.logs, ...failing.logs].join('\n');
      assert.match(text, /Structured output "test_answer": provider=gemini, model=test-model-001, elapsed=0\.0 s, tokens=12/);
      assert.ok(!/SECRET|yes/.test(text), text); // field names in issue paths are fine; values never appear
      assertNoSecrets(text);
    });
  });

  suite('cancellation, timeout and provider errors', () => {
    test('an already aborted signal sends nothing', async () => {
      const h = harness(reply({}));
      const controller = new AbortController();
      controller.abort();
      assert.strictEqual((await failure(h.service.generateStructured({ output: OUTPUT, input: INPUT }, { signal: controller.signal }))).code, 'cancelled');
      assert.deepStrictEqual(h.created, []);
    });

    test('Gemini: sends responseJsonSchema with the key only in the header', async () => {
      const g = geminiService(() => geminiText('{"answer":"yes","score":5}'));
      const result = await g.service.generateStructured({ output: OUTPUT, input: INPUT });
      assert.deepStrictEqual(result.data, { answer: 'yes', score: 5 });
      assert.deepStrictEqual(result.usage, { inputTokens: 10, outputTokens: 20, totalTokens: 30 });
      const config = g.calls[0].body.generationConfig as Record<string, unknown>;
      assert.strictEqual(config.responseMimeType, 'application/json');
      assert.deepStrictEqual(config.responseJsonSchema, { ...toGeminiJsonSchema(SCHEMA).schema, description: 'An answer.' });
      assert.strictEqual(g.calls[0].headers.get('x-goog-api-key'), KEY);
      assert.ok(!g.calls[0].raw.includes(KEY) && !g.calls[0].url.includes(KEY));
    });

    test('Gemini: a reply that does not match the Zod schema is rejected', async () => {
      const g = geminiService(() => geminiText('{"answer":"perhaps","score":5}'));
      const error = await failure(g.service.generateStructured({ output: OUTPUT, input: INPUT }));
      assert.strictEqual(error.code, 'invalid-response');
      assert.deepStrictEqual(error.validationIssues, ['answer:invalid_value']);
      assert.ok(!aiErrorDiagnostics(error).includes('perhaps'));
    });

    test('Gemini: cancellation during the request', async () => {
      const g = geminiService(hang);
      const controller = new AbortController();
      const pending = g.service.generateStructured({ output: OUTPUT, input: INPUT }, { signal: controller.signal, timeoutMs: 10_000 });
      setTimeout(() => controller.abort(), 20);
      assert.strictEqual((await failure(pending)).code, 'cancelled');
    });

    test('Gemini: timeout with diagnostics', async () => {
      const g = geminiService(hang);
      const error = await failure(g.service.generateStructured({ output: OUTPUT, input: INPUT }, { timeoutMs: 60 }));
      assert.strictEqual(error.code, 'timeout');
      assert.match(aiErrorDiagnostics(error), /category=timeout/);
      assert.match(g.logs.join('\n'), /Structured output "test_answer" failed: category=timeout/);
    });

    test('Gemini: rate limits keep RetryInfo as retryAfterMs; raw messages and keys never leak', async () => {
      const g = geminiService(() =>
        json(429, {
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: `Rate limited for key ${KEY}`,
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '31.5s' }],
          },
        }),
      );
      const error = await failure(g.service.generateStructured({ output: OUTPUT, input: INPUT }));
      assert.strictEqual(error.code, 'rate-limit');
      assert.strictEqual(error.retryAfterMs, 31_500);
      assert.match(aiErrorDiagnostics(error), /http=429.*retryAfter=31\.5 s/);
      assertNoSecrets([error.message, aiErrorDiagnostics(error), ...g.logs].join('\n'));
      assert.ok(!error.message.includes('Rate limited for key'));
    });

    test('Gemini: server errors without RetryInfo have no retryAfterMs', async () => {
      const g = geminiService(() => json(503, { error: { code: 503, status: 'UNAVAILABLE', message: 'overloaded' } }));
      const error = await failure(g.service.generateStructured({ output: OUTPUT, input: INPUT }));
      assert.strictEqual(error.code, 'server');
      assert.strictEqual(error.retryAfterMs, undefined);
      assert.ok(!aiErrorDiagnostics(error).includes('retryAfter'));
    });
  });

  suite('retry delay', () => {
    const body = (retryDelay: unknown, type = 'type.googleapis.com/google.rpc.RetryInfo') => JSON.stringify({ error: { code: 429, details: [{ '@type': type, retryDelay }] } });

    test('parses Google Duration strings and objects', () => {
      assert.strictEqual(retryDelayFromErrorBody(body('30s')), 30_000);
      assert.strictEqual(retryDelayFromErrorBody(body('1.5s')), 1_500);
      assert.strictEqual(retryDelayFromErrorBody(body('0.250s')), 250);
      assert.strictEqual(retryDelayFromErrorBody(body('0s')), 0);
      assert.strictEqual(retryDelayFromErrorBody(body({ seconds: 2, nanos: 500_000_000 })), 2_500);
      assert.strictEqual(retryDelayFromErrorBody(body({ seconds: '7' })), 7_000);
    });

    test('missing, malformed, negative or huge values are ignored', () => {
      for (const value of [undefined, null, '', '30', '30 s', '-1s', 'abcs', '1e3s', 30, { seconds: -1 }, { seconds: 1, nanos: 2e9 }, { seconds: 1.5 }, `${MAX_RETRY_AFTER_MS / 1000 + 1}s`]) {
        assert.strictEqual(retryDelayFromErrorBody(body(value)), undefined, JSON.stringify(value));
      }
      assert.strictEqual(retryDelayFromErrorBody(body('30s', 'type.googleapis.com/google.rpc.ErrorInfo')), undefined);
      for (const message of ['', 'not json', '{"error":null}', '{"error":{"details":"x"}}', JSON.stringify({ error: { details: [null, 1] } })]) {
        assert.strictEqual(retryDelayFromErrorBody(message), undefined, message);
      }
    });

    test('AiError keeps only valid delays and shows them in diagnostics', () => {
      assert.strictEqual(new AiError('rate-limit', undefined, { retryAfterMs: 1_500.4 }).retryAfterMs, 1_500);
      for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, MAX_RETRY_AFTER_MS + 1]) {
        assert.strictEqual(new AiError('rate-limit', undefined, { retryAfterMs: bad }).retryAfterMs, undefined, String(bad));
      }
      const error = new AiError('rate-limit', undefined, { status: 429 }).withDiagnostics({ retryAfterMs: 2_000 });
      assert.strictEqual(error.retryAfterMs, 2_000);
      assert.strictEqual(error.code, 'rate-limit', 'existing fields are kept');
      assert.match(aiErrorDiagnostics(error), /retryAfter=2\.0 s/);
    });

    test('validation issues on errors are filtered to the safe format', () => {
      const error = new AiError('invalid-response', undefined, { validationIssues: ['a.b:invalid_type', `${KEY}:custom`, 'x y:custom', ...Array.from({ length: 12 }, (_, i) => `f${i}:too_big`)] });
      assert.ok(!error.validationIssues!.some((i) => i.includes('AIza') || i.includes(' ')));
      assert.ok(error.validationIssues!.length <= 10);
      assert.strictEqual(error.validationIssues![0], 'a.b:invalid_type');
    });
  });

  suite('synthetic structured-output smoke test (offline)', () => {
    const validOverview = () => {
      const claim = { statement: 'Demonstrates structured JSON generation.', confidence: 'confirmed', evidence: [{ excerptId: 'E1', startLine: 3, endLine: 3, quote: 'Purpose: Demonstrate structured JSON generation.', why: 'States the purpose.' }] };
      return { name: 'Synthetic Test Project', summary: 'A synthetic project.', purpose: claim, problemSolved: claim, targetUsers: [], projectType: { category: 'other', claim }, goals: [], keyCapabilities: [], openQuestions: [] };
    };

    function smokeUi(answer: string | undefined) {
      const messages: Array<{ kind: string; message: string; detail?: string }> = [];
      const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as unknown as vscode.CancellationToken;
      const ui: SmokeTestUi = {
        showInformationMessage: async (message: string, options?: vscode.MessageOptions, ...items: string[]) => {
          messages.push({ kind: 'info', message, detail: options?.detail });
          return items.length > 0 ? answer : undefined;
        },
        showErrorMessage: async (message: string) => {
          messages.push({ kind: 'error', message });
          return undefined;
        },
        withProgress: (_options, task) => task({ report() {} }, token),
      };
      return { ui, messages };
    }

    test('the request contains only the synthetic payload', () => {
      const request = syntheticSmokeTestRequest();
      const text = JSON.stringify(request.input) + request.instructions;
      assert.ok(text.includes('Synthetic Test Project') && text.includes('Demonstrate structured JSON generation'));
      const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
      for (const local of [os.homedir(), process.cwd(), ...folders]) {
        assert.ok(!text.includes(local), local);
      }
    });

    test('declining the confirmation sends nothing', async () => {
      const g = geminiService(() => assert.fail('nothing may be sent'));
      const { ui, messages } = smokeUi(undefined);
      await createStructuredOutputSmokeTest({ service: g.service, ui })();
      assert.strictEqual(g.calls.length, 0);
      assert.ok(messages[0].detail?.includes(SYNTHETIC_SMOKE_TEST.excerpt), 'the confirmation shows exactly what is sent');
      assert.match(messages.at(-1)!.message, /cancelled\. Nothing was sent/);
    });

    test('reports schema acceptance and validation with model, tokens and time', async () => {
      const g = geminiService(() => geminiText(JSON.stringify(validOverview())));
      const { ui, messages } = smokeUi('Send Synthetic Test');
      const logs: string[] = [];
      await createStructuredOutputSmokeTest({ service: g.service, ui, log: (l) => logs.push(l) })();
      assert.strictEqual(g.calls.length, 1);
      const sent = g.calls[0].raw;
      assert.ok(sent.includes('Synthetic Test Project'));
      assert.ok(!sent.includes(os.homedir()) && !sent.includes(process.cwd()), 'no local paths are sent');
      const config = g.calls[0].body.generationConfig as Record<string, unknown>;
      assert.ok(JSON.stringify(config.responseJsonSchema).includes('"enum":["E1"]'));
      assert.ok((config.maxOutputTokens as number) >= 8192);
      const last = messages.at(-1)!;
      assert.strictEqual(last.kind, 'info');
      assert.match(last.message, /accepted the output schema and the reply passed validation \(model test-model-001, 30 tokens, .* s; 3 claims, 3 evidence references\)/);
      assert.match(logs.join('\n'), /smoke test passed/);
    });

    test('reports an invalid reply as a failure with issues', async () => {
      const g = geminiService(() => geminiText(JSON.stringify({ ...validOverview(), purpose: { ...validOverview().purpose, evidence: [{ excerptId: 'E7', startLine: null, endLine: null, quote: null, why: 'x' }] } })));
      const { ui, messages } = smokeUi('Send Synthetic Test');
      await createStructuredOutputSmokeTest({ service: g.service, ui })();
      const last = messages.at(-1)!;
      assert.strictEqual(last.kind, 'error');
      assert.match(last.message, /issues=purpose\.evidence\[0\]\.excerptId:invalid_value/);
    });

    test('guides the user when no model is saved, without sending', async () => {
      const g = geminiService(() => assert.fail('nothing may be sent'), { readModel: () => ({}) });
      const { ui, messages } = smokeUi('Send Synthetic Test');
      await createStructuredOutputSmokeTest({ service: g.service, ui })();
      assert.strictEqual(g.calls.length, 0);
      assert.match(messages.at(-1)!.message, /Choose a Google Gemini model in AI Settings/);
    });

    test('is registered in package.json but never activates on startup', () => {
      const pkg = vscode.extensions.all.find((e) => e.packageJSON?.name === 'sads-agent')?.packageJSON as
        | { activationEvents: string[]; contributes: { commands: Array<{ command: string }> } }
        | undefined;
      if (!pkg) {
        return; // Extension not loaded in this host.
      }
      assert.ok(pkg.contributes.commands.some((c) => c.command === 'sads-agent.understanding.testStructuredOutput'));
      assert.ok(!pkg.activationEvents.includes('*') && !pkg.activationEvents.includes('onStartupFinished'));
    });
  });
});
