import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';

test('auth routes preserve the cookie when revocation fails and recover missing OAuth state', async (t) => {
  const secret = randomBytes(32).toString('base64');
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, {
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_ERROR_PATH: '/sign-in',
    BETTER_AUTH_SECRET: secret,
    GOOGLE_CLIENT_ID: 'fixture-client',
    GOOGLE_CLIENT_SECRET: 'fixture-secret',
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture',
  });
  const { auth } = await import('../dist/models/auth.js');
  const { mountAuthRoutes } = await import('../dist/routes/auth.js');
  mountAuthRoutes(app);
  const { authCookies, internalAdapter } = await auth.$context;
  const token = 'fixture-session';
  const signature = createHmac('sha256', secret).update(token).digest('base64');
  const Cookie = `${authCookies.sessionToken.name}=${encodeURIComponent(`${token}.${signature}`)}`;
  const revoke = t.mock.method(internalAdapter, 'deleteSession', async () => { throw new Error('fixture database unavailable'); });
  const signOut = (Origin) => fetch(`${origin}/api/auth/sign-out`, { method: 'POST', headers: { Cookie, Origin } });

  const forbidden = await signOut('https://other.example.test');
  assert.equal(forbidden.status, 403);
  assert.equal(revoke.mock.callCount(), 0);

  const failed = await signOut(origin);
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.headers.getSetCookie(), []);
  assert.deepEqual(revoke.mock.calls[0].arguments, [token]);

  revoke.mock.mockImplementation(async () => {});
  const signedOut = await signOut(origin);
  assert.deepEqual(await signedOut.json(), { success: true });
  assert.ok(signedOut.headers.getSetCookie().some((cookie) => cookie.startsWith(`${authCookies.sessionToken.name}=;`) && cookie.includes('Max-Age=0')));
  assert.equal(revoke.mock.callCount(), 2);

  const callback = await fetch(`${origin}/api/auth/callback/google?error=access_denied`, { redirect: 'manual' });
  assert.equal(callback.status, 302);
  const destination = new URL(callback.headers.get('Location'), origin);
  assert.equal(destination.origin, origin);
  assert.equal(destination.pathname, '/sign-in');
  assert.equal(destination.searchParams.get('error'), 'state_not_found');
});
