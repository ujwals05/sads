import * as assert from 'assert';

import { ApiClient, ApiClientError } from '../backend/apiClient';
import { AuthService } from '../backend/authService';
import type { TokenStorage } from '../backend/tokenStorage';

/** TokenStorage over a plain variable (SecretStorage is only used for its type). */
function memoryTokens(initial?: string) {
  let token = initial;
  const storage = {
    getRefreshToken: async () => token,
    setRefreshToken: async (value: string) => {
      token = value;
    },
    clearRefreshToken: async () => {
      token = undefined;
    },
  } as unknown as TokenStorage;
  return { storage, current: () => token };
}

suite('Session restore and expiry', () => {
  const realFetch = globalThis.fetch;

  teardown(() => {
    globalThis.fetch = realFetch;
  });

  function respond(status: number, body: unknown) {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), { status })) as typeof fetch;
  }

  test('restores a session from the stored refresh token', async () => {
    respond(200, {
      data: {
        accessToken: 'a',
        refreshToken: 'rotated',
        tokenType: 'Bearer',
        refreshTokenExpiresAt: '',
        user: { id: 'u1', email: 'dev@sads.dev' },
      },
    });
    const tokens = memoryTokens('stored');
    const auth = new AuthService(new ApiClient(() => 'http://localhost:5001'), tokens.storage);
    const user = await auth.restoreSession();
    assert.strictEqual(user?.id, 'u1');
    assert.strictEqual(auth.getState().status, 'authenticated');
    assert.strictEqual(tokens.current(), 'rotated');
  });

  test('an expired refresh token signs the user out and clears it', async () => {
    respond(401, { error: { code: 'INVALID_REFRESH_TOKEN', message: 'expired' } });
    const tokens = memoryTokens('stale');
    const auth = new AuthService(new ApiClient(() => 'http://localhost:5001'), tokens.storage);
    assert.strictEqual(await auth.restoreSession(), null);
    assert.strictEqual(auth.getState().status, 'unauthenticated');
    assert.strictEqual(tokens.current(), undefined);
  });

  test('a backend outage keeps the refresh token for a later retry', async () => {
    respond(503, { error: { code: 'UNAVAILABLE', message: 'down' } });
    const tokens = memoryTokens('keep-me');
    const auth = new AuthService(new ApiClient(() => 'http://localhost:5001'), tokens.storage);
    await assert.rejects(auth.restoreSession(), ApiClientError);
    assert.strictEqual(tokens.current(), 'keep-me');
  });
});
