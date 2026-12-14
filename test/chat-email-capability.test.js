import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';

Object.assign(process.env, {
  DATABASE_URL: 'postgresql://local:local@127.0.0.1:1/not_used',
  MASTRA_DATABASE_URL: 'postgresql://local:local@127.0.0.1:1/not_used',
  BETTER_AUTH_URL: 'http://localhost:3000', BETTER_AUTH_SECRET: 'local-capability-check-secret-32-characters',
  OPENROUTER_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  MAIL_BUTLER_GMAIL_ENABLED: 'false', MASTRA_TELEMETRY_DISABLED: 'true',
});
const { mastra, chatHistoryBinding } = await import('../dist/mastra/index.js');
const { historyBindingKey } = await import('../dist/mastra/chat-binding.js');
const { storageThreadId } = await import('../dist/routes/chat-history-shape.js');
const { streamChat, resumeChat } = await import('../dist/routes/chat.js');
const { gmailToolsForRequest } = await import('../dist/mastra/agents/gmail-tools.js');
const { saveKey } = await import('../dist/integrations/openrouter.js');
const { prisma } = await import('../dist/models/prisma.js');

// Authorization seam only: no mailbox operations, real model, secrets or database.
test('chat preserves saved provenance, restricts inference, and explains denied access in conversation', async t => {
  const caller = { userId: 'capability-owner', sessionId: 'session' };
  const threadId = randomUUID();
  const binding = chatHistoryBinding(caller.userId, { ids: ['original'], revision: 'old-revision' });
  const row = { id: storageThreadId(caller.userId, threadId), resourceId: caller.userId, title: 'Saved chat',
    metadata: { [historyBindingKey]: binding } };
  const originalMetadata = structuredClone(row.metadata);
  let enabled = false, revision = 'current-revision', links = [], sessionOwner = caller.userId, routeRow;
  let modelCalls = 0, recallCalls = 0, keyReads = 0;
  function stub(delegate, name, implementation) {
    const original = delegate[name];
    delegate[name] = implementation;
    t.after(() => { delegate[name] = original; });
  }
  stub(prisma.session, 'findUnique', async () => ({ userId: sessionOwner, expiresAt: new Date('2099-01-01'), user: { gmailAgentEnabled: enabled, gmailAgentRevision: revision } }));
  stub(prisma.user, 'findUniqueOrThrow', async () => ({ gmailAgentEnabled: enabled }));
  stub(prisma.gmailConnection, 'findMany', async () => links.map(accountId => ({ accountId })));
  stub(prisma.openRouterSetting, 'upsert', async ({ create }) => { routeRow = create; });
  stub(prisma.openRouterSetting, 'findUnique', async () => { keyReads++; return routeRow; });
  const supported_parameters = ['tools', 'tool_choice', 'max_tokens'];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    assert.equal(url.origin, 'https://openrouter.ai');
    switch (url.pathname) {
      case '/api/v1/key': return Response.json({ data: { label: 'local' } });
      case '/api/v1/models/user': return Response.json({ data: [{ id: 'example/model' }] });
      case '/api/v1/endpoints/zdr': return Response.json({ data: [{ model_id: 'example/model', model_name: 'Local', tag: 'example/exact', safety_retention: false, status: 0, context_length: 16000, supported_parameters, supports_tool_choice: { auto: true }, pricing: { prompt: '0', completion: '0' } }] });
      case '/api/v1/models/example/model/endpoints': return Response.json({ data: { id: 'example/model', endpoints: [{ tag: 'example/exact', supported_parameters }] } });
      default: assert.fail('No inference or Gmail transport allowed');
    }
  });
  await saveKey(caller.userId, 'sk-or-v1-local-not-a-real-key');
  const storage = mastra.getStorage();
  const agent = mastra.getAgent('mailButler');
  const memory = await agent.getMemory();
  t.mock.method(storage.pool, 'connect', async () => ({ query: async () => ({ rows: [{ locked: true }] }), release() {} }));
  t.mock.method(storage.pool, 'query', async () => ({ rows: [] }));
  t.mock.method(storage, 'init', async () => {});
  t.mock.method(storage, 'getStore', async () => ({ getThreadById: async () => row }));
  t.mock.method(memory, 'getThreadById', async () => row);
  const savedMessages = [];
  t.mock.method(memory, 'saveMessages', async ({ messages, memoryConfig }) => {
    assert.equal(memoryConfig.workingMemory.enabled, false);
    savedMessages.push(...messages);
    return { messages };
  });
  t.mock.method(memory, 'recall', async () => { recallCalls++; assert.fail('Route fixture must not recall protected messages'); });
  let lastOptions;
  t.mock.method(agent, 'stream', async (_message, options) => {
    modelCalls++;
    lastOptions = options;
    assert.deepEqual(await memory.listTools(options.memory.options), {});
    assert.deepEqual(await gmailToolsForRequest(options.requestContext), {});
    await options.inputProcessors[1].processLLMRequest({ abort: message => { throw new Error(message); } });
    return { fullStream: (async function* () { yield { type: 'text-delta', payload: { text: 'Local answer' } }; })(), finishReason: Promise.resolve('stop') };
  });
  async function send() {
    const res = Object.assign(new EventEmitter(), { locals: { caller }, headersSent: false, destroyed: false, chunks: [],
      set() {}, flushHeaders() { this.headersSent = true; }, write(value) { this.chunks.push(JSON.parse(value)); return true; }, end() {} });
    await streamChat({ body: { threadId, message: 'Discuss this or answer a general question' } }, res);
    return res.chunks;
  }
  const readsBefore = keyReads;
  const denied = await send();
  assert.match(denied[0].text, /Email access is off/);
  assert.equal(denied.at(-1).type, 'done');
  assert.equal(keyReads, readsBefore);
  assert.equal(modelCalls, 0);
  assert.equal(recallCalls, 0);
  assert.equal(savedMessages.length, 2);
  assert.equal(savedMessages[0].role, 'user');
  assert.equal(savedMessages[1].content.parts[0].text, denied[0].text);
  assert.ok(savedMessages.every(message => message.threadId === row.id && message.resourceId === caller.userId));

  enabled = true;
  for (const currentLinks of [[], ['replacement'], ['original', 'additional']]) {
    links = currentLinks;
    const reply = await send();
    assert.equal(reply.at(-1).type, 'done');
    assert.match(lastOptions.context[0].content, /no live Gmail tools/);
    assert.match(lastOptions.context[0].content, /Saved content discussion is authorized/);
    assert.equal(lastOptions.memory.thread, row.id);
    assert.equal(lastOptions.memory.options.workingMemory.enabled, false);
    assert.equal(lastOptions.memory.options.workingMemory.agentManaged, false);
    assert.equal(lastOptions.maxSteps, 4);
    assert.deepEqual(row.metadata, originalMetadata);
  }
  // Captured current grant, not stored old revision, fences each model step.
  revision = 'revoked-again';
  await assert.rejects(lastOptions.inputProcessors[1].processLLMRequest({ abort: message => { throw new Error(message); } }), /Chat access changed/);

  enabled = false;
  row.metadata[historyBindingKey] = chatHistoryBinding(caller.userId);
  assert.equal((await send()).at(-1).type, 'done');
  assert.equal(lastOptions.memory.options.workingMemory.enabled, false);
  assert.match(lastOptions.context[0].content, /General chat is available/);
  const beforeForeign = modelCalls;
  row.resourceId = 'foreign';
  await assert.rejects(send(), { code: 'chat_not_found' });
  assert.equal(modelCalls, beforeForeign);
  row.resourceId = caller.userId;
  row.metadata[historyBindingKey] = binding;
  sessionOwner = 'foreign';
  // Foreign grant cannot authorize private inference, even under an inconsistent fixture session.
  assert.equal((await send()).at(-1).type, 'done');
  assert.equal(modelCalls, beforeForeign);
  assert.equal(recallCalls, 0);
  await assert.rejects(resumeChat({ body: { threadId, id: randomUUID(), approve: true } }, {}), { code: 'chat_review_stale' });
});
