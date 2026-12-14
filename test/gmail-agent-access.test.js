import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';

Object.assign(process.env, { DATABASE_URL: 'postgresql://local:local@127.0.0.1:1/not_used', BETTER_AUTH_URL: 'http://localhost:3000', BETTER_AUTH_SECRET: 'local-permission-test-secret-32-characters', GOOGLE_CLIENT_ID: 'local-test', GOOGLE_CLIENT_SECRET: 'local-test' });
const { prisma } = await import('../dist/models/prisma.js');
const { auth } = await import('../dist/models/auth.js');
const { mountIntegrationRoutes } = await import('../dist/routes/integrations.js');
const { assertAgentAccess, watchAgentAccess } = await import('../dist/integrations/gmail-agent-access.js');

test('persisted user toggle: default off, strict API, owner scope, revocation and obsolete decisions', async t => {
  const users = new Map([['owner', { gmailAgentEnabled: false, gmailAgentRevision: 'initial' }], ['other', { gmailAgentEnabled: false, gmailAgentRevision: 'other' }]]);
  let signedIn = true;
  t.mock.method(auth.api, 'getSession', async () => Response.json(signedIn ? { user: { id: 'owner' }, session: { id: 'session' } } : null));
  const originalfindUniqueOrThrow = prisma.user.findUniqueOrThrow;
  prisma.user.findUniqueOrThrow = async ({ where }) => users.get(where.id);
  t.after(() => { prisma.user.findUniqueOrThrow = originalfindUniqueOrThrow; });
  const originalupdate = prisma.user.update;
  prisma.user.update = async ({ where, data }) => { Object.assign(users.get(where.id), data); return users.get(where.id); };
  t.after(() => { prisma.user.update = originalupdate; });
  let sessionUser = 'owner';
  let expired = false;
  const originalSession = prisma.session.findUnique;
  prisma.session.findUnique = async () => ({ userId: sessionUser, expiresAt: new Date(expired ? 0 : Date.now() + 60000), user: users.get(sessionUser) });
  t.after(() => { prisma.session.findUnique = originalSession; });
  const app = express();
  mountIntegrationRoutes(app, 'http://localhost:3000');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/mail-butler`;
  const get = () => fetch(`${url}/gmail/agent-access`);
  const put = (body, origin = 'http://localhost:3000') => fetch(`${url}/gmail/agent-access`, { method: 'PUT', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const caller = { userId: 'owner', sessionId: 'session' };
  assert.deepEqual(await (await get()).json(), { enabled: false });
  await assert.rejects(assertAgentAccess(caller), { code: 'gmail_agent_access_denied' });
  for (const body of [{}, { enabled: 'true' }, { enabled: true, userId: 'other' }]) assert.equal((await put(body)).status, 400);
  assert.equal((await put({ enabled: true }, 'https://foreign.test')).status, 403);
  assert.deepEqual(await (await put({ enabled: true })).json(), { enabled: true });
  assert.deepEqual(await (await get()).json(), { enabled: true });
  assert.equal(users.get('other').gmailAgentEnabled, false);
  const revision = await assertAgentAccess(caller);
  const controller = new AbortController();
  const stop = watchAgentAccess('owner', controller);
  assert.equal((await put({ enabled: false })).status, 200);
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(await (await get()).json(), { enabled: false });
  await assert.rejects(assertAgentAccess(caller, revision), { code: 'gmail_agent_access_denied' });
  await put({ enabled: true });
  await assert.rejects(assertAgentAccess(caller, revision), { code: 'gmail_agent_access_denied' });
  stop();
  sessionUser = 'other';
  await assert.rejects(assertAgentAccess(caller), { status: 403 });
  sessionUser = 'owner'; expired = true;
  await assert.rejects(assertAgentAccess(caller), { status: 401 });
  const old = await fetch(`${url}/chat/resume`, { method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: JSON.stringify({ threadId: crypto.randomUUID(), id: crypto.randomUUID(), approve: true }) });
  assert.equal(old.status, 409);
  signedIn = false;
  assert.equal((await get()).status, 401);
  assert.equal((await put({ enabled: true })).status, 401);
});

test('explicit private binding fences owner, grant and scope but not model; revoked recall stops before storage', async () => {
  const { chatHistoryBinding } = await import('../dist/mastra/index.js');
  const { ChatMemory, withChatRecallGuard } = await import('../dist/mastra/agents/mail-butler.js');
  const { assertBindingAuthorized, parseHistoryBinding, historyBindingKey } = await import('../dist/mastra/chat-binding.js');
  const access = { ids: ['account'], activeIds: ['account'], revision: 'grant-1' };
  const binding = chatHistoryBinding('owner', access);
  assert.deepEqual(binding, { userId: 'owner', gmailConnectionIds: ['account'], mailboxScope: { pinned: null }, grantRevision: 'grant-1' });
  assert.doesNotThrow(() => assertBindingAuthorized(binding, chatHistoryBinding('owner', { ...access, ids: ['added', 'account'] })));
  for (const changed of [chatHistoryBinding('foreign', access), chatHistoryBinding('owner', { ...access, revision: 'grant-2' }),
    chatHistoryBinding('owner', { ...access, pinned: 'account' }), chatHistoryBinding('owner', { ...access, ids: ['added'] }), chatHistoryBinding('owner')]) {
    assert.throws(() => assertBindingAuthorized(binding, changed), { code: 'chat_history_route_changed' });
  }
  for (const metadata of [undefined, {}, { mailButlerGmailHistory: 'legacy-hash' }, { [historyBindingKey]: 'opaque' }]) {
    assert.throws(() => parseHistoryBinding(metadata, 'owner'), { code: 'chat_history_route_changed' });
  }
  assert.deepEqual(parseHistoryBinding({ [historyBindingKey]: binding }, 'owner'), binding);
  const memory = new ChatMemory();
  await assert.rejects(withChatRecallGuard(async () => { throw new Error('revoked before recall'); }, () => memory.recall({ threadId: 'private', resourceId: 'owner' })), /revoked before recall/);
});

test('revocation during in-flight recall discards result before inference', async t => {
  const { Memory } = await import('@mastra/memory');
  const { ChatMemory, withChatRecallGuard } = await import('../dist/mastra/agents/mail-butler.js');
  let current = true;
  let reads = 0;
  t.mock.method(Memory.prototype, 'recall', async () => {
    reads++;
    current = false;
    return { messages: [], total: 0, page: 0, perPage: 30, hasMore: false };
  });
  await assert.rejects(withChatRecallGuard(async () => {
    if (!current) throw new Error('revoked during recall');
  }, () => new ChatMemory().recall({ threadId: 'private', resourceId: 'owner' })), /revoked during recall/);
  assert.equal(reads, 1);
});
