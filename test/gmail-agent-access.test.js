import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';

Object.assign(process.env, { DATABASE_URL: 'postgresql://local:***@127.0.0.1:1/not_used', BETTER_AUTH_URL: 'http://localhost:3000', BETTER_AUTH_SECRET: 'local-permission-test-secret-32-characters', GOOGLE_CLIENT_ID: 'local-test', GOOGLE_CLIENT_SECRET: 'local-test' });
const { prisma } = await import('../dist/models/prisma.js');
const { auth } = await import('../dist/models/auth.js');
const { mountIntegrationRoutes } = await import('../dist/routes/integrations.js');
const { assertChatSession } = await import('../dist/integrations/chat-session.js');

test('removed grant endpoints stay absent; session owner and expiry still enforced', async t => {
  t.mock.method(auth.api, 'getSession', async () => Response.json({ user: { id: 'owner' }, session: { id: 'session' } }));
  const original = prisma.session.findUnique;
  let row = { userId: 'owner', expiresAt: new Date('2099-01-01') };
  prisma.session.findUnique = async () => row;
  t.after(() => { prisma.session.findUnique = original; });
  const caller = { userId: 'owner', sessionId: 'session' };
  await assertChatSession(caller);
  row = { ...row, userId: 'foreign' };
  await assert.rejects(assertChatSession(caller), { code: 'chat_session_mismatch' });
  row = { userId: 'owner', expiresAt: new Date(0) };
  await assert.rejects(assertChatSession(caller), { code: 'not_signed_in' });
  row = null;
  await assert.rejects(assertChatSession(caller), { code: 'not_signed_in' });
  const app = express();
  mountIntegrationRoutes(app, 'http://localhost:3000');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/mail-butler/gmail/agent-access`;
  for (const method of ['GET', 'PUT']) {
    const response = await fetch(url, { method, headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, ...(method === 'PUT' ? { body: '{"enabled":true}' } : {}) });
    assert.equal(response.status, 404);
  }
});

test('explicit private binding fences owner and scope but not model; revoked recall stops before storage', async () => {
  const { chatHistoryBinding } = await import('../dist/mastra/index.js');
  const { ChatMemory, withChatRecallGuard } = await import('../dist/mastra/agents/mail-butler.js');
  const { assertBindingAuthorized, parseHistoryBinding, historyBindingKey } = await import('../dist/mastra/chat-binding.js');
  const access = { ids: ['account'], activeIds: ['account'], revision: 'grant-1' };
  const binding = chatHistoryBinding('owner', access);
  assert.deepEqual(binding, { userId: 'owner', gmailConnectionIds: ['account'], mailboxScope: { pinned: null } });
  assert.doesNotThrow(() => assertBindingAuthorized(binding, chatHistoryBinding('owner', { ...access, ids: ['added', 'account'] })));
  for (const changed of [chatHistoryBinding('foreign', access),
    chatHistoryBinding('owner', { ...access, pinned: 'account' }), chatHistoryBinding('owner', { ...access, ids: ['added'] }), chatHistoryBinding('owner')]) {
    assert.throws(() => assertBindingAuthorized(binding, changed), { code: 'chat_history_route_changed' });
  }
  for (const metadata of [undefined, {}, { mailButlerGmailHistory: 'legacy-hash' }, { [historyBindingKey]: 'opaque' }]) {
    assert.throws(() => parseHistoryBinding(metadata, 'owner'), { code: 'chat_history_route_changed' });
  }
  assert.deepEqual(parseHistoryBinding({ [historyBindingKey]: binding }, 'owner'), binding);
  const legacy = { ...binding, grantRevision: 'obsolete-grant' };
  assert.deepEqual(parseHistoryBinding({ [historyBindingKey]: legacy }, 'owner'), legacy);
  assert.doesNotThrow(() => assertBindingAuthorized(legacy, binding));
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
