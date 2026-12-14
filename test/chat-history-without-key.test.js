import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

Object.assign(process.env, {
  DATABASE_URL: 'postgresql://local:***@127.0.0.1:1/not_used',
  MASTRA_DATABASE_URL: 'postgresql://local:***@127.0.0.1:1/not_used',
  BETTER_AUTH_URL: 'http://localhost:3000',
  BETTER_AUTH_SECRET: 'local-history-no-key-check-32-characters',
});
const { mastra, chatHistoryBinding } = await import('../dist/mastra/index.js');
const { historyBindingKey } = await import('../dist/mastra/chat-binding.js');
const { publicThreadKey, storageThreadId } = await import('../dist/routes/chat-history-shape.js');
const { getChatHistory } = await import('../dist/routes/chat-history.js');
const { chatRoute } = await import('../dist/integrations/openrouter.js');
const { prisma } = await import('../dist/models/prisma.js');

test('owned history remains readable without a key; inference still requires one', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('History must not contact a model provider'));
  const delegate = prisma.openRouterSetting;
  const original = delegate.findUnique;
  let keyReads = 0;
  delegate.findUnique = async () => { keyReads++; return null; };
  t.after(() => { delegate.findUnique = original; });
  const caller = { userId: 'history-owner', sessionId: 'session' };
  const threadId = randomUUID();
  const storedId = storageThreadId(caller.userId, threadId);
  const binding = chatHistoryBinding(caller.userId);
  const row = { id: storedId, resourceId: caller.userId, title: 'Saved conversation',
    metadata: { [publicThreadKey]: threadId, [historyBindingKey]: binding }, createdAt: new Date(), updatedAt: new Date() };
  const memory = await mastra.getAgent('mailButler').getMemory();
  let authorizationReads = 0;
  t.mock.method(memory, 'getThreadById', async () => { authorizationReads++; return row; });
  let recalls = 0;
  let duringRecall = () => {};
  t.mock.method(memory, 'recall', async input => {
    recalls++;
    assert.equal(input.threadId, storedId);
    assert.equal(input.resourceId, caller.userId);
    assert.equal(input.hideSignals, true);
    duringRecall();
    return { messages: [{ id: 'saved-answer', threadId: storedId, resourceId: caller.userId, role: 'assistant', createdAt: new Date(),
      content: { format: 2, parts: [{ type: 'text', text: 'Saved answer remains readable.' }] } }], page: input.page, perPage: input.perPage, total: 1, hasMore: false };
  });
  const res = { locals: { caller }, json(value) { this.body = value; } };
  await getChatHistory({ query: {}, params: { threadId } }, res);
  assert.equal(res.body.messages[0].parts[0].text, 'Saved answer remains readable.');
  assert.equal(res.body.thread.threadId, threadId);
  assert.equal(res.body.pending, null);
  assert.equal(authorizationReads, 2);
  assert.equal(recalls, 1);
  assert.equal(keyReads, 0);
  await assert.rejects(chatRoute(caller.userId, new AbortController().signal), { code: 'openrouter_key_required' });
  assert.equal(keyReads, 1);

  const sessionDelegate = prisma.session;
  const findSession = sessionDelegate.findUnique;
  sessionDelegate.findUnique = async () => ({ userId: caller.userId, expiresAt: new Date('2099-01-01'), user: {} });
  t.after(() => { sessionDelegate.findUnique = findSession; });
  row.metadata[historyBindingKey] = chatHistoryBinding(caller.userId, { ids: ['disconnected-account'] });
  await getChatHistory({ query: {}, params: { threadId } }, res);
  assert.equal(Object.hasOwn(res.body, 'emailState'), false);
  assert.equal(res.body.messages[0].parts[0].text, 'Saved answer remains readable.');
  assert.equal(recalls, 2);

  sessionDelegate.findUnique = async () => ({ userId: caller.userId, expiresAt: new Date('2099-01-01'), user: {} });
  const connections = prisma.gmailConnection;
  const findConnections = connections.findMany;
  connections.findMany = async () => [];
  t.after(() => { connections.findMany = findConnections; });
  await getChatHistory({ query: {}, params: { threadId } }, res);
  assert.equal(Object.hasOwn(res.body, 'emailState'), false);
  assert.equal(res.body.messages[0].parts[0].text, 'Saved answer remains readable.');
  assert.equal(recalls, 3);

  row.metadata[historyBindingKey] = binding;
  duringRecall = () => { row.metadata[historyBindingKey] = chatHistoryBinding(caller.userId, { ids: ['first'] }); };
  await getChatHistory({ query: {}, params: { threadId } }, res);
  assert.equal(res.body.messages[0].parts[0].text, 'Saved answer remains readable.');

  duringRecall = () => { row.metadata[historyBindingKey] = chatHistoryBinding(caller.userId, { ids: ['replacement'] }); };
  await assert.rejects(getChatHistory({ query: {}, params: { threadId } }, res), { code: 'chat_history_route_changed' });
  assert.equal(recalls, 5);

  row.resourceId = 'foreign-owner';
  await assert.rejects(getChatHistory({ query: {}, params: { threadId } }, res), { code: 'chat_not_found' });
  assert.equal(recalls, 5);
  row.resourceId = caller.userId;
  row.metadata[historyBindingKey] = { ...binding, userId: 'foreign-owner' };
  await assert.rejects(getChatHistory({ query: {}, params: { threadId } }, res), { code: 'chat_history_route_changed' });
  assert.equal(recalls, 5);
});
