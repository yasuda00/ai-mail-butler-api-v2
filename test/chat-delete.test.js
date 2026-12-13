import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';

const fixtureUrl = process.env.MAIL_BUTLER_MASTRA_TEST_DATABASE_URL;
test('owned conversation deletion removes persisted messages, preserves preferences, and fences concurrent runs', { skip: !fixtureUrl, timeout: 30_000 }, async t => {
  const db = new URL(fixtureUrl);
  assert.equal(db.hostname, '127.0.0.1');
  assert.equal(db.pathname, '/mailbutler_mastra_acceptance');
  Object.assign(process.env, {
    MASTRA_DATABASE_URL: db.href, DATABASE_URL: db.href,
    BETTER_AUTH_URL: 'http://localhost:3000', BETTER_AUTH_SECRET: 'local-delete-test-only-secret-32-characters',
    GOOGLE_CLIENT_ID: 'local-delete-test', GOOGLE_CLIENT_SECRET: 'local-delete-test',
    MASTRA_TELEMETRY_DISABLED: 'true',
  });
  const { mastra, withChatThreadLock } = await import('../dist/mastra/index.js');
  const { mountIntegrationRoutes } = await import('../dist/routes/integrations.js');
  const { auth } = await import('../dist/models/auth.js');
  const memory = await mastra.getAgent('mailButler').getMemory();
  const { storageThreadId } = await import('../dist/routes/chat-history-shape.js');
  const owner = randomUUID(), foreign = randomUUID(), threadId = randomUUID();
  const storedId = storageThreadId(owner, threadId);
  const otherId = storageThreadId(owner, randomUUID());
  let caller = owner;
  t.mock.method(auth.api, 'getSession', async () => Response.json({ user: { id: caller }, session: { id: 'local-session' } }));
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider access expected'));
  await mastra.getStorage().init();
  await memory.createThread({ threadId: storedId, resourceId: owner });
  await memory.createThread({ threadId: otherId, resourceId: owner });
  await memory.updateWorkingMemory({ resourceId: owner, threadId: storedId, workingMemory: JSON.stringify({ tone: 'concise' }) });
  await memory.saveMessages({ messages: [{ id: randomUUID(), threadId: storedId, resourceId: owner, role: 'user', createdAt: new Date(), content: { format: 2, parts: [{ type: 'text', text: 'Local deletion check' }] } }] });
  const store = await mastra.getStorage().getStore('memory');
  const app = express();
  mountIntegrationRoutes(app, process.env.BETTER_AUTH_URL);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await memory.deleteThread(storedId);
    await memory.deleteThread(otherId);
    await mastra.getStorage().close();
  });
  const remove = (id = threadId, origin = process.env.BETTER_AUTH_URL) => nativeFetch(`http://127.0.0.1:${server.address().port}/api/mail-butler/chat/threads/${id}`, { method: 'DELETE', headers: { Origin: origin } });
  assert.equal((await remove('invalid')).status, 400);
  assert.equal((await remove(threadId, 'https://foreign.test')).status, 403);
  caller = foreign;
  assert.equal((await remove()).status, 404);
  caller = owner;
  assert.ok(await memory.getThreadById({ threadId: storedId }));
  const before = await store.listMessages({ threadId: storedId, resourceId: owner, perPage: 100, page: 0 });
  assert.equal(before.messages.length, 1);
  await withChatThreadLock(owner, threadId, async () => {
    assert.equal((await remove()).status, 409);
    await assert.rejects(withChatThreadLock(owner, threadId, async () => assert.fail('Must not enter')), { code: 'chat_busy' });
  });
  assert.equal((await remove()).status, 204);
  assert.equal(await memory.getThreadById({ threadId: storedId }), null);
  assert.equal((await store.listMessages({ threadId: storedId, resourceId: owner, perPage: 100, page: 0 })).messages.length, 0);
  assert.match((await store.getResourceById({ resourceId: owner })).workingMemory, /concise/);
  assert.ok(await memory.getThreadById({ threadId: otherId }));
  assert.equal((await remove()).status, 404);
  await assert.rejects(withChatThreadLock(owner, threadId, async () => { throw new Error('release check'); }), /release check/);
  await withChatThreadLock(owner, threadId, async () => {});
  const holdLocks = async count => {
    if (count) return withChatThreadLock(owner, randomUUID(), () => holdLocks(count - 1));
    await assert.rejects(withChatThreadLock(owner, randomUUID(), async () => assert.fail('Pool must keep one client free')), { code: 'chat_busy' });
    assert.equal((await mastra.getStorage().pool.query('SELECT 1 AS available')).rows[0].available, 1);
  };
  await holdLocks(mastra.getStorage().pool.options.max - 1);
});
