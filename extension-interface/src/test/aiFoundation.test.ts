import * as assert from 'assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import {
  AI_COMMANDS,
  AiCredentialStore,
  AiError,
  AiProviderRegistry,
  GEMINI_KEY_CONTEXT,
  aiErrorFromStatus,
  apiKeyProblem,
  apiKeySecretName,
  createDefaultProviderRegistry,
  describeAiError,
  formatAiStatus,
  readAiConfig,
  redactSecrets,
  registerAiCommands,
  toAiError,
} from '../ai';
import { createAiCommandHandlers, type AiCommandUi } from '../ai/commands';
import { ApiClient } from '../backend/apiClient';
import { AuthService } from '../backend/authService';
import { TokenStorage } from '../backend/tokenStorage';
import { FakeSecretStorage, MemoryStore } from './helpers';

// Clearly fake test values (never real credentials).
const KEY = 'AIzaTEST-0123456789abcdefghijklmnopqrs';
const OTHER_KEY = 'AIzaTEST-ZYXWVUTSRQPONMLKJIHGFEDCBA987';
const SK_KEY = 'sk-test-0123456789abcdefghijklmnopqrstuv';

async function assertAiError(promise: Promise<unknown>, code: string): Promise<AiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AiError, `expected AiError, got ${String(error)}`);
    assert.strictEqual(error.code, code);
    return error;
  }
  assert.fail(`expected AiError ${code}`);
}

suite('AI foundation', () => {
  suite('credential storage', () => {
    test('stores, retrieves, checks and removes the Gemini key in SecretStorage only', async () => {
      const secrets = new FakeSecretStorage();
      const store = new AiCredentialStore(secrets);
      assert.strictEqual(await store.hasApiKey('gemini'), false);

      await store.setApiKey('gemini', `  ${KEY}\n`);
      assert.deepStrictEqual([...secrets.data.keys()], ['sads.ai.gemini.apiKey']);
      assert.strictEqual(secrets.data.get('sads.ai.gemini.apiKey'), KEY, 'stored trimmed');
      assert.strictEqual(await store.getApiKey('gemini'), KEY);
      assert.strictEqual(await store.requireApiKey('gemini'), KEY);
      assert.strictEqual(await store.hasApiKey('gemini'), true);

      await store.setApiKey('gemini', OTHER_KEY);
      assert.strictEqual(await store.getApiKey('gemini'), OTHER_KEY, 'replaced');

      await store.deleteApiKey('gemini');
      assert.strictEqual(secrets.data.size, 0);
      assert.strictEqual(await store.hasApiKey('gemini'), false);
      await store.deleteApiKey('gemini'); // Removing twice is harmless.
    });

    test('missing credentials report not-configured', async () => {
      const store = new AiCredentialStore(new FakeSecretStorage());
      assert.strictEqual(await store.getApiKey('gemini'), undefined);
      const error = await assertAiError(store.requireApiKey('gemini'), 'not-configured');
      assert.strictEqual(error.provider, 'gemini');
      assert.match(error.message, /Set Gemini API Key/);
    });

    test('rejects empty or malformed keys without echoing them', async () => {
      const secrets = new FakeSecretStorage();
      const store = new AiCredentialStore(secrets);
      const invalid = ['', '   ', 'AIza-short', `${KEY} extra`, `"${KEY}"`, `${KEY}é`, `AIza${'a'.repeat(600)}`, `Bearer ${KEY}`];
      for (const value of invalid) {
        const error = await assertAiError(store.setApiKey('gemini', value), 'invalid-credential');
        assert.ok(!error.message.includes(KEY), 'message must not contain the key');
        assert.ok(apiKeyProblem(value));
      }
      assert.strictEqual(secrets.data.size, 0, 'nothing stored');
      assert.strictEqual(apiKeyProblem(KEY), null);
    });

    test('treats a blank or corrupted stored entry as missing', async () => {
      const secrets = new FakeSecretStorage();
      secrets.data.set(apiKeySecretName('gemini'), '   ');
      const store = new AiCredentialStore(secrets);
      assert.strictEqual(await store.hasApiKey('gemini'), false);
      await assertAiError(store.requireApiKey('gemini'), 'not-configured');
    });

    test('storage failures become safe credential-storage errors', async () => {
      const secrets = new FakeSecretStorage();
      secrets.failWith = new Error(`keychain locked while handling ${KEY}`);
      const store = new AiCredentialStore(secrets);
      for (const call of [store.getApiKey('gemini'), store.setApiKey('gemini', KEY), store.deleteApiKey('gemini')]) {
        const error = await assertAiError(call, 'credential-storage');
        assert.ok(!error.message.includes(KEY));
      }
    });

    test('reports AI key changes by provider only and ignores other secrets', async () => {
      const secrets = new FakeSecretStorage();
      const store = new AiCredentialStore(secrets);
      const seen: unknown[] = [];
      const subscription = store.onDidChange((provider) => seen.push(provider));
      await store.setApiKey('gemini', KEY);
      await secrets.store('sads.auth.refreshToken', 'refresh-token-value');
      await store.deleteApiKey('gemini');
      subscription.dispose();
      await store.setApiKey('gemini', KEY);
      await secrets.store('sads.ai.openai.apiKey', SK_KEY); // Legacy, unsupported provider: not reported.
      assert.deepStrictEqual(seen, ['gemini', 'gemini']);
    });
  });

  suite('independence from SADS sign-in', () => {
    const realFetch = globalThis.fetch;
    teardown(() => {
      globalThis.fetch = realFetch;
    });

    test('SADS sign-out keeps the AI key, and removing the AI key keeps the session', async () => {
      const secrets = new FakeSecretStorage();
      const tokens = new TokenStorage(secrets as unknown as vscode.SecretStorage);
      const ai = new AiCredentialStore(secrets);
      await tokens.setRefreshToken('refresh-token-value');
      await ai.setApiKey('gemini', KEY);

      const requests: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        requests.push(String(input));
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      const auth = new AuthService(new ApiClient(() => 'http://localhost:5001'), tokens);
      await auth.logout();

      assert.strictEqual(await tokens.getRefreshToken(), undefined, 'session cleared');
      assert.strictEqual(await ai.getApiKey('gemini'), KEY, 'AI key kept');
      assert.ok(requests.every((url) => !url.includes(KEY)));

      await tokens.setRefreshToken('refresh-token-value');
      await ai.deleteApiKey('gemini');
      assert.strictEqual(await tokens.getRefreshToken(), 'refresh-token-value', 'session kept');
    });
  });

  suite('configuration', () => {
    const reader = (values: Record<string, unknown>) => (key: string) => values[key];

    test('uses defaults and has no model setting', () => {
      const { config, warnings } = readAiConfig(reader({}));
      assert.deepStrictEqual(config, { provider: 'gemini', requestTimeoutMs: 120_000, maxOutputTokens: 4096, maxInputCharacters: 200_000 });
      assert.deepStrictEqual(warnings, []);
      assert.ok(!('model' in config));
    });

    test('accepts valid values and clamps or replaces invalid ones', () => {
      assert.deepStrictEqual(
        readAiConfig(reader({ requestTimeoutSeconds: 30, maxOutputTokens: 1000.6, maxInputCharacters: 5000 })).config,
        { provider: 'gemini', requestTimeoutMs: 30_000, maxOutputTokens: 1001, maxInputCharacters: 5000 },
      );
      const { config, warnings } = readAiConfig(
        reader({ requestTimeoutSeconds: 0, maxOutputTokens: 10_000_000, maxInputCharacters: 'lots', provider: KEY }),
      );
      assert.deepStrictEqual(config, { provider: 'gemini', requestTimeoutMs: 10_000, maxOutputTokens: 32_768, maxInputCharacters: 200_000 });
      assert.strictEqual(warnings.length, 4);
      // A settings.json still naming the removed provider falls back to Gemini with a warning.
      assert.deepStrictEqual(readAiConfig(reader({ provider: 'openai' })).config.provider, 'gemini');
      assert.strictEqual(readAiConfig(reader({ provider: 'openai' })).warnings.length, 1);
      assert.ok(warnings.every((w) => !w.includes(KEY)), 'invalid provider value is not echoed');
      assert.strictEqual(readAiConfig(reader({ requestTimeoutSeconds: Number.NaN })).config.requestTimeoutMs, 120_000);
    });

    test('package.json declares matching settings, no credential setting and no default model', () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
      const props = manifest.contributes.configuration.properties as Record<string, { default: unknown; minimum?: number; maximum?: number; scope?: string }>;
      const aiKeys = Object.keys(props).filter((k) => k.startsWith('sads.ai.')).sort();
      assert.deepStrictEqual(aiKeys, ['sads.ai.maxInputCharacters', 'sads.ai.maxOutputTokens', 'sads.ai.model', 'sads.ai.provider', 'sads.ai.requestTimeoutSeconds']);
      // The model is chosen by the user (AI Settings); user settings only, never a workspace.
      assert.strictEqual(props['sads.ai.model'].default, '');
      assert.strictEqual(props['sads.ai.model'].scope, 'application');
      assert.deepStrictEqual(
        [props['sads.ai.requestTimeoutSeconds'].minimum, props['sads.ai.requestTimeoutSeconds'].maximum, props['sads.ai.requestTimeoutSeconds'].default],
        [10, 600, 120],
      );
      assert.strictEqual(props['sads.ai.maxOutputTokens'].default, 4096);
      assert.strictEqual(props['sads.ai.maxInputCharacters'].default, 200000);
    });
  });

  suite('errors and redaction', () => {
    test('maps HTTP statuses to normalized codes', () => {
      const cases: Array<[number, string | null, string, boolean]> = [
        [401, null, 'authentication', false],
        [403, null, 'permission', false],
        [404, null, 'model-unavailable', false],
        [408, null, 'timeout', true],
        [413, null, 'input-too-large', false],
        [429, 'rate_limit_exceeded', 'rate-limit', true],
        [429, 'quota_exceeded', 'quota', false],
        [402, null, 'quota', false],
        [400, null, 'invalid-request', false],
        [422, null, 'invalid-request', false],
        [500, null, 'server', true],
        [503, null, 'server', true],
        [200, null, 'invalid-response', false],
      ];
      for (const [status, providerCode, code, retryable] of cases) {
        const error = aiErrorFromStatus(status, providerCode, { provider: 'gemini', requestId: 'req_123' });
        assert.deepStrictEqual([error.code, error.retryable, error.status, error.requestId], [code, retryable, status, 'req_123'], String(status));
      }
    });

    test('normalizes thrown values and discards unknown raw messages', () => {
      const abort = new Error('aborted');
      abort.name = 'AbortError';
      const timeout = new Error('timed out');
      timeout.name = 'TimeoutError';
      assert.strictEqual(toAiError(abort).code, 'cancelled');
      assert.strictEqual(toAiError(timeout).code, 'timeout');
      const unknown = toAiError(new Error(`provider said: prompt "secret source code" with key ${KEY}`));
      assert.ok(!unknown.message.includes(KEY));
      assert.strictEqual(unknown.code, 'unknown');
      assert.strictEqual(unknown.message, 'The AI request failed.');
      assert.strictEqual(toAiError('a string').code, 'unknown');
      const existing = new AiError('quota');
      assert.strictEqual(toAiError(existing), existing);
    });

    test('AiError messages and descriptions are redacted', () => {
      const error = new AiError('invalid-request', `Incorrect API key provided: ${KEY}`, { requestId: 'req_abc' });
      assert.ok(!error.message.includes(KEY));
      assert.strictEqual(describeAiError(error), 'Incorrect API key provided: [REDACTED] (request ID req_abc)');
      assert.strictEqual(new AiError('rate-limit').message, 'The AI provider is rate limiting requests. Please wait and try again.');
    });

    test('redacts API keys, masked keys, bearer tokens, JWTs and key/value secrets', () => {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      const samples: Array<[string, string]> = [
        [`key ${KEY} used`, 'key [REDACTED] used'],
        [`https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=${KEY}`, 'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=[REDACTED]'],
        [`x-goog-api-key: ${OTHER_KEY}`, 'x-goog-api-key: [REDACTED]'],
        [`key ${SK_KEY} used`, 'key [REDACTED] used'],
        ['Incorrect API key provided: sk-proj-abcd****************************wxyz.', 'Incorrect API key provided: [REDACTED].'],
        ['sk-ant-api03-abcdefghijklmnop', '[REDACTED]'],
        ['Authorization: Bearer abc.def.ghi-123456', 'Authorization: Bearer [REDACTED]'],
        [`token ${jwt}`, 'token [REDACTED]'],
        ['api_key=abcdef123456&x=1', 'api_key=[REDACTED]&x=1'],
        ['{"apiKey": "abcdef123456"}', '{"apiKey": "[REDACTED]"}'],
        ['x-api-key: 0123456789abcdef', 'x-api-key: [REDACTED]'],
      ];
      for (const [input, expected] of samples) {
        assert.strictEqual(redactSecrets(input), expected);
      }
      const harmless = 'The task-manager module asks for risk-assessment data; primary key: id; skip it.';
      assert.strictEqual(redactSecrets(harmless), harmless);
    });
  });

  suite('provider registry', () => {
    test('refuses providers without an adapter and duplicate registrations', () => {
      const registry = new AiProviderRegistry([{ id: 'gemini', displayName: 'No adapter', requiresApiKey: true }]);
      assert.throws(() => registry.createProvider('gemini', KEY), (e: unknown) => e instanceof AiError && e.code === 'provider-unavailable');
      assert.throws(() => createDefaultProviderRegistry().register({ id: 'gemini', displayName: 'Again', requiresApiKey: true }), /already registered/);
      assert.deepStrictEqual(createDefaultProviderRegistry().list().map((p) => [p.id, p.displayName, p.requiresApiKey]), [['gemini', 'Google Gemini', true]]);
    });

    test('creates an adapter through a registered factory', () => {
      const registry = new AiProviderRegistry([
        {
          id: 'gemini',
          displayName: 'Fake',
          requiresApiKey: true,
          create: () => ({ id: 'gemini', generate: async () => ({ provider: 'gemini', model: 'fake', text: 'ok' }) }),
        },
      ]);
      assert.strictEqual(registry.createProvider('gemini', KEY).id, 'gemini');
      assert.strictEqual(registry.get('gemini')?.displayName, 'Fake');
    });
  });

  suite('commands', () => {
    function harness(answers: { input?: string; confirm?: string; info?: string } = {}) {
      const secrets = new FakeSecretStorage();
      const credentials = new AiCredentialStore(secrets);
      const shown: Array<{ kind: string; message: string; detail?: string; items?: string[] }> = [];
      const state = new MemoryStore();
      const inputs: vscode.InputBoxOptions[] = [];
      const contextValues: boolean[] = [];
      const ui: AiCommandUi = {
        showInputBox: async (options) => {
          inputs.push(options);
          return answers.input;
        },
        showInformationMessage: async (message, options, ...items) => {
          shown.push({ kind: 'info', message, detail: options?.detail, items });
          return answers.info;
        },
        showWarningMessage: async (message, options) => {
          shown.push({ kind: 'warning', message, detail: options.detail });
          return answers.confirm;
        },
        showErrorMessage: async (message) => {
          shown.push({ kind: 'error', message });
          return undefined;
        },
        withProgress: async () => assert.fail('no progress expected in these commands'),
      };
      const handlers = createAiCommandHandlers({
        credentials,
        ui,
        registry: createDefaultProviderRegistry(),
        readConfig: () => readAiConfig(() => undefined),
        state,
        setKeyConfigured: (configured) => {
          contextValues.push(configured);
        },
      });
      return { secrets, credentials, shown, inputs, contextValues, handlers };
    }

    test('Set Gemini API Key uses a password input and stores the key', async () => {
      const h = harness({ input: KEY });
      await h.handlers[AI_COMMANDS.setGeminiKey]();
      assert.strictEqual(h.inputs[0].password, true);
      assert.strictEqual(h.inputs[0].ignoreFocusOut, true);
      assert.strictEqual(await h.credentials.getApiKey('gemini'), KEY);
      assert.deepStrictEqual(h.contextValues, [true]);
      assert.deepStrictEqual(h.shown.map((s) => s.message), ['SADS: Gemini API key saved to secure storage. Run "SADS: Test Gemini Connection" to check it.']);
      assert.ok(h.shown.every((s) => !s.message.includes(KEY)));

      const validate = h.inputs[0].validateInput!;
      assert.strictEqual(validate(''), null);
      assert.strictEqual(validate(KEY), null);
      const problem = validate(`${KEY} more`);
      assert.ok(typeof problem === 'string' && !problem.includes(KEY));
    });

    test('Set Gemini API Key: cancelling changes nothing; an invalid key shows a safe error', async () => {
      const cancelled = harness({ input: undefined });
      await cancelled.handlers[AI_COMMANDS.setGeminiKey]();
      assert.strictEqual(cancelled.secrets.data.size, 0);
      assert.deepStrictEqual(cancelled.shown, []);

      const invalid = harness({ input: 'AIza-short' });
      await invalid.handlers[AI_COMMANDS.setGeminiKey]();
      assert.strictEqual(invalid.secrets.data.size, 0);
      assert.strictEqual(invalid.shown[0].kind, 'error');
      assert.ok(!invalid.shown[0].message.includes('AIza-short'));
    });

    test('Remove Gemini API Key asks for confirmation and leaves other credentials alone', async () => {
      const keep = harness({ confirm: undefined });
      await keep.credentials.setApiKey('gemini', KEY);
      await keep.handlers[AI_COMMANDS.removeGeminiKey]();
      assert.strictEqual(await keep.credentials.getApiKey('gemini'), KEY, 'dismissed: key kept');

      const remove = harness({ confirm: 'Remove' });
      await remove.credentials.setApiKey('gemini', KEY);
      await remove.secrets.store('sads.auth.refreshToken', 'refresh-token-value');
      await remove.secrets.store('sads.ai.openai.apiKey', SK_KEY);
      await remove.handlers[AI_COMMANDS.removeGeminiKey]();
      assert.strictEqual(await remove.credentials.hasApiKey('gemini'), false);
      assert.deepStrictEqual([...remove.secrets.data.keys()].sort(), ['sads.ai.openai.apiKey', 'sads.auth.refreshToken']);
      assert.deepStrictEqual(remove.contextValues, [false]);
      assert.match(remove.shown[0].detail ?? '', /SADS sign-in is not affected/);

      const none = harness();
      await none.handlers[AI_COMMANDS.removeGeminiKey]();
      assert.deepStrictEqual(none.shown.map((s) => s.message), ['SADS: No Gemini API key is stored.']);
    });

    test('Show AI Status reveals only whether a key is configured', async () => {
      const h = harness();
      await h.handlers[AI_COMMANDS.showStatus]();
      assert.match(h.shown[0].detail ?? '', /API key: not configured/);

      await h.credentials.setApiKey('gemini', KEY);
      await h.handlers[AI_COMMANDS.showStatus]();
      const detail = h.shown[1].detail ?? '';
      assert.match(detail, /Provider: Google Gemini/);
      assert.match(detail, /Privacy notice: shown before the first request/);
      assert.ok(!/OpenAI/.test(detail), 'no legacy notice without a legacy key');
      assert.deepStrictEqual(h.shown[1].items, []);
      assert.match(detail, /API key: configured/);
      assert.match(detail, /Provider adapter: available/);
      assert.match(detail, /Model: none saved/);
      for (const fragment of [KEY, KEY.slice(0, 8), KEY.slice(-4)]) {
        assert.ok(!detail.includes(fragment), 'no part of the key is shown');
      }
      assert.deepStrictEqual(h.contextValues, [false, true]);
    });

    test('Show AI Status offers to remove a legacy OpenAI key only when the user chooses to', async () => {
      const keep = harness();
      await keep.secrets.store('sads.ai.openai.apiKey', SK_KEY);
      await keep.handlers[AI_COMMANDS.showStatus]();
      assert.match(keep.shown[0].detail ?? '', /OpenAI API key from an earlier SADS version/);
      assert.deepStrictEqual(keep.shown[0].items, ['Remove Old OpenAI Key']);
      assert.ok(!(keep.shown[0].detail ?? '').includes(SK_KEY.slice(0, 10)));
      assert.ok(keep.secrets.data.has('sads.ai.openai.apiKey'), 'not deleted without consent');

      const remove = harness({ info: 'Remove Old OpenAI Key' });
      await remove.secrets.store('sads.ai.openai.apiKey', SK_KEY);
      await remove.credentials.setApiKey('gemini', KEY);
      await remove.secrets.store('sads.auth.refreshToken', 'refresh-token-value');
      await remove.handlers[AI_COMMANDS.showStatus]();
      assert.deepStrictEqual([...remove.secrets.data.keys()].sort(), ['sads.ai.gemini.apiKey', 'sads.auth.refreshToken']);
      assert.strictEqual(remove.shown[1].message, 'SADS: Old OpenAI API key removed from secure storage.');
    });

    test('formatAiStatus lists settings warnings', () => {
      const text = formatAiStatus({
        keyConfigured: false,
        adapterAvailable: false,
        disclosureAccepted: false,
        legacyKeyStored: false,
        providerName: 'Google Gemini',
        config: readAiConfig((key) => (key === 'maxOutputTokens' ? 1 : undefined)),
      });
      assert.match(text, /Settings warnings:\n- sads\.ai\.maxOutputTokens must be between 256 and 32768; using 256\./);
    });

    test('registers the commands declared in package.json and syncs the context key', async () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
      const declared = (manifest.contributes.commands as Array<{ command: string; title: string }>).filter((c) => c.command.startsWith('sads-agent.ai.'));
      assert.deepStrictEqual(
        declared.map((c) => [c.command, c.title]),
        [
          [AI_COMMANDS.setGeminiKey, 'SADS: Set Gemini API Key'],
          [AI_COMMANDS.removeGeminiKey, 'SADS: Remove Gemini API Key'],
          [AI_COMMANDS.showStatus, 'SADS: Show AI Status'],
          [AI_COMMANDS.testGeminiConnection, 'SADS: Test Gemini Connection'],
        ],
      );
      for (const id of Object.values(AI_COMMANDS)) {
        assert.ok((manifest.activationEvents as string[]).includes(`onCommand:${id}`));
      }

      const before = await vscode.commands.getCommands(true);
      assert.ok(Object.values(AI_COMMANDS).every((id) => !before.includes(id)), 'extension not activated in the test host');

      const secrets = new FakeSecretStorage();
      const subscriptions: vscode.Disposable[] = [];
      const contextValues: boolean[] = [];
      const { credentials } = registerAiCommands(
        { secrets: secrets as unknown as vscode.SecretStorage, subscriptions, globalState: new MemoryStore() as unknown as vscode.ExtensionContext['globalState'] },
        { setKeyConfigured: (v) => void contextValues.push(v) },
      );
      try {
        const after = await vscode.commands.getCommands(true);
        assert.ok(Object.values(AI_COMMANDS).every((id) => after.includes(id)));
        await credentials.setApiKey('gemini', KEY); // Fires onDidChange -> context refresh.
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepStrictEqual(contextValues, [false, true]);
        assert.strictEqual(GEMINI_KEY_CONTEXT, 'sads.ai.geminiKeyConfigured');
      } finally {
        subscriptions.forEach((d) => d.dispose());
      }
      const disposed = await vscode.commands.getCommands(true);
      assert.ok(Object.values(AI_COMMANDS).every((id) => !disposed.includes(id)));
    });
  });
});
