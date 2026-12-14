import assert from 'node:assert/strict';
import test from 'node:test';

Object.assign(process.env, { DATABASE_URL: 'postgresql://local:***@127.0.0.1:1/not_used', MASTRA_DATABASE_URL: 'postgresql://local:***@127.0.0.1:1/not_used', BETTER_AUTH_URL: 'http://localhost:3000', BETTER_AUTH_SECRET: 'local-binding-check-secret-32-characters' });
const { mastra, mailboxChatOptions, assertHistoryAccess, chatHistoryBinding } = await import('../dist/mastra/index.js');
const { historyBindingKey } = await import('../dist/mastra/chat-binding.js');
const { authorizedThreadScope } = await import('../dist/mastra/chat-binding.js');
const { storageThreadId } = await import('../dist/routes/chat-history-shape.js');

test('first mailbox addition preserves zero-mailbox thread without granting tools', () => {
  const stored = chatHistoryBinding('owner');
  const current = chatHistoryBinding('owner', { ids: ['first'], revision: 'grant' });
  assert.deepEqual(authorizedThreadScope(stored, current, false), []);
  assert.throws(() => authorizedThreadScope(stored, { ...current, userId: 'foreign' }, false), { code: 'chat_history_route_changed' });
  assert.throws(() => authorizedThreadScope(stored, current, true), { code: 'chat_history_route_changed' });
});

test('same stored thread survives model switch; extra connections never expand tools; legacy fails closed', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider calls allowed'));
  const storage = mastra.getStorage();
  t.mock.method(storage, 'init', async () => {});
  const caller = { userId: 'owner', sessionId: 'session' };
  const threadId = crypto.randomUUID();
  const memory = { thread: storageThreadId(caller.userId, threadId), resource: caller.userId };
  const original = chatHistoryBinding(caller.userId, { ids: ['account'], revision: 'grant' });
  const row = { id: memory.thread, resourceId: caller.userId, metadata: { [historyBindingKey]: original } };
  t.mock.method(storage, 'getStore', async () => ({ getThreadById: async () => row }));
  t.mock.method(storage.pool, 'query', async () => ({ rows: [] }));
  let validRoute = true;
  const access = () => ({ ids: ['account', 'added'], activeIds: ['account', 'added'], revision: 'grant', signal: AbortSignal.timeout(10000),
    assertCurrent: async () => { if (!validRoute) throw new Error('route changed'); }, onAttachment: async () => {} });
  for (const modelId of ['model-one', 'model-two']) {
    const grant = access();
    const options = await mailboxChatOptions(caller, threadId, { modelId, openRouterApiKey: 'unused', endpoint: 'unused', assertCurrent: grant.assertCurrent }, grant.signal, grant);
    assert.equal(options.requestContext.get('modelId'), modelId);
    assert.equal(options.memory.thread, memory.thread);
    assert.deepEqual(grant.ids, ['account']);
    assert.deepEqual(grant.activeIds, ['account']);
    assert.deepEqual(row.metadata[historyBindingKey], original);
    await options.inputProcessors[1].processLLMRequest({ abort: message => { throw new Error(message); } });
    validRoute = false;
    await assert.rejects(options.inputProcessors[1].processLLMRequest({ abort: message => { throw new Error(message); } }), /Chat access changed/);
    validRoute = true;
  }
  for (const metadata of [{}, { mailButlerGmailHistory: 'old-hash' }]) {
    row.metadata = metadata;
    await assert.rejects(assertHistoryAccess(memory, original, true), { code: 'chat_history_route_changed' });
  }
});

test('disconnected conversation keeps saved binding without granting mailbox tools; inference guard remains current', async t => {
  const storage = mastra.getStorage();
  t.mock.method(storage, 'init', async () => {});
  t.mock.method(storage.pool, 'query', async () => ({ rows: [] }));
  const caller = { userId: 'disconnected-owner', sessionId: 'session' };
  const threadId = crypto.randomUUID();
  const binding = chatHistoryBinding(caller.userId, { ids: ['original-account'], revision: 'saved-grant' });
  const row = { id: storageThreadId(caller.userId, threadId), resourceId: caller.userId, metadata: { [historyBindingKey]: binding } };
  t.mock.method(storage, 'getStore', async () => ({ getThreadById: async () => row }));
  let granted = true;
  const assertRecall = async () => { if (!granted) throw new Error('grant revoked'); };
  const route = { modelId: 'example/model', openRouterApiKey: 'unused', endpoint: 'unused', async assertCurrent() {} };
  const options = await mailboxChatOptions(caller, threadId, route, new AbortController().signal, undefined, 'Discuss saved reply', binding, assertRecall);
  assert.equal(options.memory.thread, row.id);
  assert.deepEqual(row.metadata[historyBindingKey], binding);
  await options.inputProcessors[1].processLLMRequest({ abort: message => { throw new Error(message); } });
  granted = false;
  await assert.rejects(options.inputProcessors[1].processLLMRequest({ abort: message => { throw new Error(message); } }), /Chat access changed/);
});

test('thread preparation seeds only sanitized first message without replacing existing metadata or binding', async t => {
  const { firstTitleMessageKey } = await import('../dist/mastra/chat-title.js');
  const storage = mastra.getStorage();
  t.mock.method(storage, 'init', async () => {});
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider calls allowed'));
  const caller = { userId: 'title-owner', sessionId: 'session' }, threadId = crypto.randomUUID();
  let row;
  t.mock.method(storage.pool, 'query', async (sql, values) => {
    assert.match(sql, /ON CONFLICT \(id\) DO NOTHING/);
    if (!row) row = { id: values[0], resourceId: values[1], title: '', metadata: JSON.parse(values[2]) };
    return { rows: [] };
  });
  t.mock.method(storage, 'getStore', async () => ({ getThreadById: async () => row }));
  const route = { modelId: 'example/model', openRouterApiKey: 'unused', endpoint: 'unused', async assertCurrent() {} };
  await mailboxChatOptions(caller, threadId, route, new AbortController().signal, undefined, 'Plan work for person@example.test');
  assert.equal(row.metadata[firstTitleMessageKey], 'Plan work for [address]');
  const original = structuredClone(row.metadata);
  await mailboxChatOptions(caller, threadId, route, new AbortController().signal, undefined, 'Later private message');
  assert.deepEqual(row.metadata, original);
  assert.deepEqual(row.metadata[historyBindingKey], chatHistoryBinding(caller.userId));
});
