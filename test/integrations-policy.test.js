import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';

process.env.DATABASE_URL = 'postgresql://local:unused@127.0.0.1:1/not_used';
process.env.BETTER_AUTH_URL = 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET = 'local-test-only-not-a-real-auth-secret';
process.env.GOOGLE_CLIENT_ID = 'local-test';
process.env.GOOGLE_CLIENT_SECRET = 'local-test';

const { gmailStatus, gmailAccounts, mailbox, disconnect, localGmailEnabled, gmailConfigured } = await import('../dist/integrations/gmail-connection.js');
const { gmailData } = await import('../dist/integrations/composio-gmail.js');
const { providerHttpStatus } = await import('../dist/integrations/errors.js');
const { assertApprovingSession, closeInlineReview, propose } = await import('../dist/integrations/mailbox-review.js');
const { prisma } = await import('../dist/models/prisma.js');
const { mountIntegrationRoutes } = await import('../dist/routes/integrations.js');


test('missing Composio settings fail before DB or network access', async () => {
  delete process.env.COMPOSIO_API_KEY;
  delete process.env.COMPOSIO_GMAIL_AUTH_CONFIG_ID;
  assert.deepEqual(await gmailStatus('local-user'), { state: 'unconfigured' });
  await assert.rejects(mailbox('local-user'), { code: 'gmail_unconfigured' });
  await assert.rejects(disconnect('local-user', () => assert.fail('Reviews must not be invalidated')), { code: 'gmail_unconfigured' });
});

test('write authorization requires a current session owned by the approving user', async t => {
  const caller = { userId: 'local-user', sessionId: 'local-session' };
  const accountId = 'local-account';
  const current = { userId: caller.userId, expiresAt: new Date(Date.now() + 60_000), user: { gmail: [{ accountId, revoking: false }] } };
  let row = current;
  const delegate = prisma.session;
  const original = delegate.findUnique;
  delegate.findUnique = async ({ where }) => {
    assert.deepEqual(where, { id: caller.sessionId });
    return row;
  };
  t.after(() => { delegate.findUnique = original; });
  const check = () => assertApprovingSession(caller, accountId);
  await check();
  row = { ...current, user: { gmail: [{ accountId: 'other-linked-account', revoking: false }, { accountId, revoking: true }] } };
  await assert.rejects(check(), { status: 409 });
  row = { ...row, userId: 'another-user' };
  await assert.rejects(check(), { status: 403 });
  row = { userId: caller.userId, expiresAt: new Date(0) };
  await assert.rejects(check(), { status: 401 });
  row = null;
  await assert.rejects(check(), { status: 401 });
});

test('closed inline proposals do not count toward the per-user review limit', async () => {
  const caller = { userId: 'review-user', sessionId: 'review-session' };
  const account = { accountId: 'test-account', execute: () => assert.fail('No provider calls in this check') };
  const open = () => propose(caller, account, 'trash_message', { messageId: 'test-target' }, true);
  const pending = [];
  for (let i = 0; i < 5; i++) pending.push(await open());
  await assert.rejects(open(), { status: 429 });
  closeInlineReview(pending[0].id);
  pending.push(await open());
  for (const review of pending) closeInlineReview(review.id);
});

test('provider diagnostics extract only a numeric HTTP error status from SDK wrappers', () => {
  const upstream = Object.assign(new Error('private upstream message'), { status: 403 });
  assert.equal(providerHttpStatus(new Error('SDK wrapper', { cause: upstream })), 403);
  assert.equal(providerHttpStatus({ statusCode: 429 }), 429);
  assert.equal(providerHttpStatus({ cause: { status: '403', statusCode: 200 } }), undefined);
});

test('provider failures cannot be hidden in a nested response', () => {
  assert.throws(() => gmailData('profile', { data: { data: { response_data: { successful: false } } } }), { code: 'gmail_result_unverified' });
});

test('Gmail production opt-in requires credentials and does not enable loopback binding', t => {
  const keys = ['MAIL_BUTLER_LOCAL_GMAIL', 'MAIL_BUTLER_GMAIL_ENABLED', 'NODE_ENV', 'COMPOSIO_API_KEY', 'COMPOSIO_GMAIL_AUTH_CONFIG_ID'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  } });
  process.env.NODE_ENV = 'development';
  delete process.env.MAIL_BUTLER_GMAIL_ENABLED;
  process.env.COMPOSIO_API_KEY = 'test-only';
  process.env.COMPOSIO_GMAIL_AUTH_CONFIG_ID = 'test-config';
  delete process.env.MAIL_BUTLER_LOCAL_GMAIL;
  assert.equal(localGmailEnabled(), false);
  assert.equal(gmailConfigured(), false);
  process.env.MAIL_BUTLER_LOCAL_GMAIL = 'true';
  assert.equal(localGmailEnabled(), true);
  assert.equal(gmailConfigured(), true);
  process.env.NODE_ENV = 'production';
  assert.equal(localGmailEnabled(), false);
  assert.equal(gmailConfigured(), false);
  process.env.MAIL_BUTLER_GMAIL_ENABLED = 'true';
  assert.equal(gmailConfigured(), true);
  assert.equal(localGmailEnabled(), false);
  delete process.env.MAIL_BUTLER_LOCAL_GMAIL;
  assert.equal(gmailConfigured(), true);
  for (const key of ['COMPOSIO_API_KEY', 'COMPOSIO_GMAIL_AUTH_CONFIG_ID']) {
    const value = process.env[key];
    process.env[key] = '  ';
    assert.equal(gmailConfigured(), false);
    delete process.env[key];
    assert.equal(gmailConfigured(), false);
    process.env[key] = value;
  }
  process.env.MAIL_BUTLER_GMAIL_ENABLED = 'false';
  assert.equal(gmailConfigured(), false);
  process.env.MAIL_BUTLER_GMAIL_ENABLED = 'TRUE';
  assert.equal(gmailConfigured(), false);
});

test('an expired Gmail link no longer reports pending', async t => {
  const settings = { NODE_ENV: 'development', MAIL_BUTLER_LOCAL_GMAIL: 'true', COMPOSIO_API_KEY: 'test-only', COMPOSIO_GMAIL_AUTH_CONFIG_ID: 'test-only' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  } });
  Object.assign(process.env, settings);
  const record = { accountId: null, pendingState: 'reserved', pendingExpiresAt: new Date(0) };
  const delegate = prisma.gmailConnection;
  const original = delegate.findMany;
  delegate.findMany = async () => [record];
  t.after(() => { delegate.findMany = original; });
  assert.deepEqual(await gmailStatus('local-user'), { state: 'link_expired' });
});

test('a stalled profile check does not block the other mailbox status', { timeout: 15_000 }, async t => {
  for (const [key, value] of Object.entries({ NODE_ENV: 'development', MAIL_BUTLER_LOCAL_GMAIL: 'true', COMPOSIO_API_KEY: 'test-only', COMPOSIO_GMAIL_AUTH_CONFIG_ID: 'test-config' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const delegate = prisma.gmailConnection;
  const { findMany } = delegate;
  t.after(() => { delegate.findMany = findMany; });
  delegate.findMany = async () => [
    { userId: 'local-user', accountId: 'ca_stalled', revoking: false },
    { userId: 'local-user', accountId: 'ca_other', revoking: true },
  ];
  let profileRequested = false;
  const profile = Promise.withResolvers();
  t.after(() => profile.resolve(Response.json({ result_type: 'completed', data: {}, error: 'fixture stopped' })));
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.origin, 'https://backend.composio.dev');
    if (url.pathname.endsWith('/connected_accounts')) return Response.json({ items: [{
      id: 'ca_stalled', toolkit: { slug: 'gmail' }, auth_config: { id: 'test-config', is_composio_managed: true, is_disabled: false },
      status: 'ACTIVE', status_reason: null, is_disabled: false, created_at: '2026-01-01', updated_at: '2026-01-01',
    }], total_pages: 1 });
    if (url.pathname.endsWith('/tool_router/session')) return Response.json({ session_id: 'fixture-session', config: {}, mcp: { type: 'http', url: 'https://backend.composio.dev/mock' } });
    assert.match(url.pathname, /\/session\/fixture-session\/execute$/);
    profileRequested = true;
    return profile.promise;
  });
  // Keep the deadline test alive without a real HTTP listener or mailbox.
  const keepAlive = setTimeout(() => {}, 15_000);
  t.after(() => clearTimeout(keepAlive));
  const status = await gmailAccounts('local-user');
  assert.equal(profileRequested, true);
  assert.deepEqual(status, { configured: true, pending: null, accounts: [
    { accountId: 'ca_stalled', state: 'ownership_unverified' },
    { accountId: 'ca_other', state: 'disconnect_pending' },
  ] });
});

test('verified Gmail callback saves the link and returns JSON without forwarding the verifier', async t => {
  for (const [key, value] of Object.entries({ NODE_ENV: 'development', MAIL_BUTLER_LOCAL_GMAIL: 'true', COMPOSIO_API_KEY: 'test-only', COMPOSIO_GMAIL_AUTH_CONFIG_ID: 'test-config', TELEMETRY_DISABLED: 'true' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.mock.method((await import('../dist/models/auth.js')).auth.api, 'getSession', async () => Response.json({ user: { id: 'local-user' }, session: { id: 'local-session' } }));
  const delegate = prisma.gmailConnection;
  const { findFirst, updateMany, count } = delegate;
  t.after(() => Object.assign(delegate, { findFirst, updateMany, count }));
  delegate.findFirst = async () => ({ id: 'test-row', pendingId: 'test-account', pendingState: 'reserved' });
  delegate.count = async () => 0;
  const transaction = prisma.$transaction;
  t.after(() => { prisma.$transaction = transaction; });
  let granted = false;
  prisma.$transaction = async run => run({ gmailConnection: delegate, user: {
    updateMany: async ({ where, data }) => {
      assert.deepEqual(where, { id: 'local-user', gmailAgentOptOut: false, gmailAgentEnabled: false });
      assert.equal(saved, true, 'grant follows verified link persistence');
      assert.equal(data.gmailAgentEnabled, true);
      assert.match(data.gmailAgentRevision, /^[0-9a-f-]{36}$/);
      granted = true;
      return { count: 1 };
    },
  } });
  let saved = false;
  delegate.updateMany = async ({ where, data }) => {
    assert.equal(where.id, 'test-row');
    assert.equal(data.accountId, 'test-account');
    saved = true;
    return { count: 1 };
  };
  const app = express();
  mountIntegrationRoutes(app, 'https://app.example.test');
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');

  const fetchLocal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://backend.composio.dev');
    if (url.pathname === '/api/v3.1/connected_accounts/complete_auth') {
      assert.equal(JSON.parse(init.body).session_uri, 'test-verifier');
      return Response.json({ connected_account_id: 'test-account', toolkit_slug: 'gmail' });
    }
    assert.match(url.pathname, /^\/api\/v3(?:\.1)?\/connected_accounts$/);
    return Response.json({ items: [{
      id: 'test-account', toolkit: { slug: 'gmail' },
      auth_config: { id: 'test-config', is_composio_managed: true, is_disabled: false },
      status: 'ACTIVE', status_reason: null, is_disabled: false,
      created_at: '2026-01-01', updated_at: '2026-01-01',
    }], total_pages: 1 });
  });
  const response = await fetchLocal(`http://127.0.0.1:${server.address().port}/api/mail-butler/gmail/callback`, {
    method: 'POST', headers: { Origin: 'https://app.example.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_uri: 'test-verifier' }), redirect: 'manual',
  });
  assert.equal(saved, true);
  assert.equal(response.status, 200);
  assert.equal(granted, true);
  assert.equal(response.headers.get('location'), null);
  assert.deepEqual(await response.json(), { linked: true });
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
});

test('integration API returns JSON errors and requires authenticated, same-origin requests', async t => {
  const app = express();
  mountIntegrationRoutes(app, 'http://localhost:3000');

  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  t.mock.method((await import('../dist/models/auth.js')).auth.api, 'getSession', async () => Response.json({ user: { id: 'local-user' }, session: { id: 'local-session' } }));
  const catalog = await fetch(`${url}/api/mail-butler/gmail/operations`);
  assert.equal(catalog.status, 200);
  const controls = new Map((await catalog.json()).map(({ name, write }) => [name, write]));
  for (const name of ['reply_to_thread', 'mark_message_spam', 'unmark_message_spam', 'mark_thread_spam', 'unmark_thread_spam']) {
    assert.equal(controls.get(name), true, name);
  }
  assert.equal(controls.get('download_attachment'), false);
  const callbackUrl = `${url}/api/mail-butler/gmail/callback`;
  const callbackRequest = { method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' } };
  const invalidCallback = await fetch(callbackUrl, { ...callbackRequest, body: '{}' });
  assert.equal(invalidCallback.status, 400);
  assert.equal(invalidCallback.headers.get('location'), null);
  assert.equal((await invalidCallback.json()).code, 'invalid_input');
  const oldCallback = await fetch(`${callbackUrl}?session_uri=unredeemed`);
  assert.equal(oldCallback.status, 404);
  const crossOriginCallback = await fetch(callbackUrl, {
    ...callbackRequest, headers: { ...callbackRequest.headers, Origin: 'https://elsewhere.example' }, body: '{}',
  });
  assert.equal(crossOriginCallback.status, 403);
  for (const [path, method] of [['/turns', 'POST'], ['/conversations', 'GET'], ['/memory/settings', 'GET']]) {
    const response = await fetch(`${url}/api/mail-butler${path}`, { method, headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' } });
    assert.equal(response.status, 404, path);
  }
  const invalid = await fetch(`${url}/api/mail-butler/gmail/operations`, { method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(invalid.status, 400);
  for (const path of ['/chat', '/chat/resume']) {
    const response = await fetch(`${url}/api/mail-butler${path}`, { method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 400);
  }
  for (const path of ['/chat/draft-review', '/chat/draft-decision']) {
    const response = await fetch(`${url}/api/mail-butler${path}`, { method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 404, path);
  }
  t.mock.restoreAll();
  const unauthorized = await fetch(`${url}/api/mail-butler/openrouter`);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('cache-control'), 'no-store');
  const callback = await fetch(callbackUrl, { ...callbackRequest, body: JSON.stringify({ session_uri: 'unredeemed' }) });
  assert.equal(callback.status, 401);
  assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
  const forbidden = await fetch(`${url}/api/mail-butler/openrouter/key`, { method: 'DELETE', headers: { Origin: 'https://elsewhere.example' } });
  assert.equal(forbidden.status, 403);
});
