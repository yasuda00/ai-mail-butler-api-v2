import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { InMemoryStore } from '@mastra/core/storage';

Object.assign(process.env, {
  DATABASE_URL: 'postgresql://local:***@127.0.0.1:1/not_used',
  MASTRA_DATABASE_URL: 'postgresql://local:***@127.0.0.1:1/not_used',
  BETTER_AUTH_URL: 'http://localhost:3000', BETTER_AUTH_SECRET: 'local-capability-check-secret-32-characters',
  OPENROUTER_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  MAIL_BUTLER_GMAIL_ENABLED: 'false', MASTRA_TELEMETRY_DISABLED: 'true',
});
const { mastra, chatHistoryBinding } = await import('../dist/mastra/index.js');
const { historyBindingKey } = await import('../dist/mastra/chat-binding.js');
const { publicThreadKey, storageThreadId } = await import('../dist/routes/chat-history-shape.js');
const { streamChat, resumeChat } = await import('../dist/routes/chat.js');
const { getChatHistory } = await import('../dist/routes/chat-history.js');
const { gmailToolsForRequest } = await import('../dist/mastra/agents/gmail-tools.js');
const { saveKey } = await import('../dist/integrations/openrouter.js');
const { prisma } = await import('../dist/models/prisma.js');

// Authorization seam only: no mailbox actions, live providers, secrets or database.
test('the same saved chat sees newly verified Gmail links without changing stored provenance', async t => {
  const caller = { userId: 'capability-owner', sessionId: 'session' };
  const threadId = randomUUID();
  const binding = { ...chatHistoryBinding(caller.userId, { ids: ['original'] }), grantRevision: 'obsolete-grant' };
  const row = { id: storageThreadId(caller.userId, threadId), resourceId: caller.userId, title: 'Saved chat',
    metadata: { [historyBindingKey]: binding } };
  const originalMetadata = structuredClone(row.metadata);
  let links = [], sessionOwner = caller.userId, routeRow, providerActive = false;
  const probedMailboxes = [];
  const unavailable = new Set();
  const addresses = { first: 'first@example.test', additional: 'new@example.test' };

  let modelCalls = 0, recallCalls = 0, keyReads = 0;
  let ownershipReads = 0, profileReads = 0, completions = 0, sessionReads = 0;
  let completion;
  function stub(delegate, name, implementation) {
    const original = delegate[name];
    delegate[name] = implementation;
    t.after(() => { delegate[name] = original; });
  }
  const mailboxes = () => links.map(accountId => ({ accountId, userId: caller.userId, revoking: false }));
  stub(prisma.session, 'findUnique', async () => {
    sessionReads++;
    return { userId: sessionOwner, expiresAt: new Date('2099-01-01'), user: { gmail: mailboxes() } };
  });
  stub(prisma.gmailConnection, 'findMany', async () => mailboxes());
  stub(prisma.gmailConnection, 'count', async ({ where }) => Number(links.includes(where.accountId)));
  stub(prisma.openRouterSetting, 'upsert', async ({ create }) => { routeRow = create; });
  stub(prisma.openRouterSetting, 'findUnique', async () => { keyReads++; return routeRow; });
  const supported_parameters = ['tools', 'tool_choice', 'max_tokens'];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.origin === 'https://backend.composio.dev') {
      if (url.pathname.endsWith('/connected_accounts')) {
        ownershipReads++;
        return Response.json({ total_pages: 1, items: links.map(id => ({ id,
          toolkit: { slug: 'gmail' }, auth_config: { id: 'fixture-config', is_composio_managed: false, is_disabled: false },
          status: providerActive && !unavailable.has(id) ? 'ACTIVE' : 'INACTIVE', status_reason: null, is_disabled: false, created_at: '', updated_at: '',
        })) });
      }
      if (url.pathname.endsWith('/tool_router/session')) {
        const [id] = (await new Request(input, init).json()).connected_accounts.gmail;
        probedMailboxes.push(id);
        return Response.json({ session_id: `fixture-session-${id}`, config: {}, mcp: { type: 'http', url: 'https://backend.composio.dev/mock' } });
      }
      assert.match(url.pathname, /\/execute$/);
      assert.equal((await new Request(input, init).json()).tool_slug, 'GMAIL_GET_PROFILE', 'No mailbox actions may be replayed');
      profileReads++;
      const profileAccount = url.pathname.split('/').at(-2).replace('fixture-session-', '');
      return Response.json({ result_type: 'completed', data: { emailAddress: addresses[profileAccount] ?? 'fixture@example.test' }, error: null, log_id: 'fixture-profile' });
    }
    assert.equal(url.origin, 'https://openrouter.ai');
    switch (url.pathname) {
      case '/api/v1/key': return Response.json({ data: { label: 'local' } });
      case '/api/v1/models/user': return Response.json({ data: [{ id: 'example/model' }] });
      case '/api/v1/endpoints/zdr': return Response.json({ data: [{ model_id: 'example/model', model_name: 'Local', tag: 'example/exact', safety_retention: false, status: 0, context_length: 16000, supported_parameters, supports_tool_choice: { auto: true }, pricing: { prompt: '0', completion: '0' } }] });
      case '/api/v1/models/example/model/endpoints': return Response.json({ data: { id: 'example/model', endpoints: [{ tag: 'example/exact', supported_parameters }] } });
      case '/api/v1/chat/completions': completions++; return completion(new Request(input, init));
      default: assert.fail('No inference or Gmail transport allowed');
    }
  });
  await saveKey(caller.userId, ['sk', 'or', 'localfixture'.repeat(3)].join('-'));
  const storage = mastra.getStorage();
  const agent = mastra.getAgent('mailButler');
  const memory = await agent.getMemory();
  t.mock.method(storage.pool, 'connect', async () => ({ query: async () => ({ rows: [{ locked: true }] }), release() {} }));
  t.mock.method(storage.pool, 'query', async () => ({ rows: [] }));
  t.mock.method(storage, 'init', async () => {});
  const mockStore = t.mock.method(storage, 'getStore', async () => ({ getThreadById: async () => row }));
  t.mock.method(memory, 'getThreadById', async () => row);
  t.mock.method(memory, 'saveMessages', async ({ messages, memoryConfig }) => {
    assert.equal(memoryConfig.workingMemory.enabled, false);
    assert.fail('Removed access-off pathway must not save a fixed notice');
    return { messages };
  });
  t.mock.method(memory, 'recall', async () => { recallCalls++; assert.fail('Route fixture must not recall protected messages'); });
  let lastOptions;
  const mockStream = t.mock.method(agent, 'stream', async (_message, options) => {
    modelCalls++;
    lastOptions = options;
    assert.deepEqual(await memory.listTools(options.memory.options), {});
    assert.deepEqual(await gmailToolsForRequest(options.requestContext), {});
    await options.inputProcessors[1].processLLMRequest({ abort: message => { throw new Error(message); } });
    return { fullStream: (async function* () { yield { type: 'text-delta', payload: { text: 'Local answer' } }; })(), finishReason: Promise.resolve('stop') };
  });
  function startChat(message, request = {}) {
    const res = Object.assign(new EventEmitter(), { locals: { caller }, headersSent: false, destroyed: false, chunks: [],
      set() {}, flushHeaders() { this.headersSent = true; }, write(value) { this.chunks.push(JSON.parse(value)); return true; },
      end(value) { if (value) this.write(value); this.writableEnded = true; } });
    return { res, run: streamChat({ body: { threadId, message, ...request } }, res) };
  }
  async function send(message = 'Discuss this or answer a general question', request = {}) {
    const { res, run } = startChat(message, request);
    await run;
    return res.chunks;
  }
  for (const currentLinks of [[], ['replacement'], ['original', 'additional']]) {
    links = currentLinks;
    const reply = await send();
    assert.equal(reply.at(-1).type, 'done');
    assert.match(lastOptions.context[0].content, /no live Gmail tools/);
    assert.match(lastOptions.context[0].content, /Saved content discussion is available/);
    assert.equal(lastOptions.memory.thread, row.id);
    assert.equal(lastOptions.memory.options.workingMemory.enabled, false);
    assert.equal(lastOptions.memory.options.workingMemory.agentManaged, false);
    assert.equal(lastOptions.maxSteps, 4);
    assert.deepEqual(row.metadata, originalMetadata);
  }
  row.metadata[historyBindingKey] = chatHistoryBinding(caller.userId);
  assert.equal((await send()).at(-1).type, 'done');
  assert.equal(lastOptions.memory.options.workingMemory.enabled, false);
  assert.match(lastOptions.context[0].content, /Saved content discussion is available/);
  const beforeForeign = modelCalls;
  row.resourceId = 'foreign';
  await assert.rejects(send(), { code: 'chat_not_found' });
  assert.equal(modelCalls, beforeForeign);
  row.resourceId = caller.userId;
  row.metadata[historyBindingKey] = binding;
  sessionOwner = 'foreign';
  await assert.rejects(send(), { code: 'chat_session_mismatch' });
  assert.equal(modelCalls, beforeForeign);
  assert.equal(recallCalls, 0);
  await assert.rejects(resumeChat({ body: { threadId, id: randomUUID(), approve: true } }, {}), { code: 'chat_review_stale' });

  // Stub only the transport and storage for the regression, not the Mastra text stream.
  sessionOwner = caller.userId;
  links = [];
  mockStream.mock.restore();
  memory.saveMessages.mock.restore();
  memory.recall.mock.restore();
  const fixture = new InMemoryStore({ id: 'chat-text-regression' });
  const memoryStore = await fixture.getStore('memory');
  await memoryStore.saveThread({ thread: { ...row, createdAt: new Date(), updatedAt: new Date() } });
  mockStore.mock.mockImplementation(domain => fixture.getStore(domain));

  const toolText = ['<｜D', 'SML｜ca', 'lls>\n<｜DSML｜invoke name="get_thread">',
    '<｜DSML｜parameter name="threadId">fixture-argument</｜DSML｜parameter>',
    '</｜DSML｜invoke>\n</｜DSML｜calls>'];
  let modelText = toolText;
  let modelRequest;
  completion = async request => {
    modelRequest = await request.json();
    const events = [...modelText.map(content => ({ delta: { content }, finish_reason: null })), { delta: {}, finish_reason: 'stop' }];
    return new Response(events.map(choice => `data: ${JSON.stringify({ id: 'fixture', model: 'example/model', created: 0, object: 'chat.completion.chunk', choices: [{ index: 0, ...choice }] })}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const notice = 'Live Gmail is unavailable for this turn. Check Gmail in Settings, then ask again in this chat.';
  const result = await send('Check my second latest email');
  assert.ok(!modelRequest.tools?.length);
  assert.deepEqual(result, [{ type: 'text', text: notice }, { type: 'done', truncated: false }]);
  const saved = await memoryStore.listMessages({ threadId: row.id, resourceId: caller.userId });
  assert.deepEqual(saved.messages.map(({ role, content }) => [role, content.parts.filter(p => p.type === 'text').map(p => p.text).join('')]), [
    ['user', 'Check my second latest email'], ['assistant', notice],
  ]);
  modelText = ['Here is the saved ', 'summary: 2 < 3', ' and `get_thread` is just a name. ', 'Symbol: <'];
  const followUp = await send('Discuss the saved conversation');
  assert.equal(followUp.filter(event => event.type === 'text').map(event => event.text).join(''), modelText.join(''));
  assert.equal(followUp.at(-1).type, 'done');

  // Continue an owned thread saved before any Gmail link. Exercise real recall and tool exposure.
  Object.assign(process.env, { MAIL_BUTLER_GMAIL_ENABLED: 'true', COMPOSIO_API_KEY: 'fixture-key', COMPOSIO_GMAIL_AUTH_CONFIG_ID: 'fixture-config' });
  memory.getThreadById.mock.restore();
  const generalId = randomUUID(), general = { threadId: generalId };
  const generalStoredId = storageThreadId(caller.userId, generalId);
  const generalMetadata = { [historyBindingKey]: chatHistoryBinding(caller.userId), [publicThreadKey]: generalId, preserved: 'metadata' };
  await memoryStore.saveThread({ thread: { ...row, id: generalStoredId, metadata: generalMetadata, createdAt: new Date(), updatedAt: new Date() } });
  const storedGeneral = () => memoryStore.getThreadById({ threadId: generalStoredId, resourceId: caller.userId });
  const request = async (message, options, hasGmail, text) => {
    modelText = [text];
    assert.deepEqual(await send(message, { ...general, ...options }), [{ type: 'text', text }, { type: 'done', truncated: false }]);
    assert.equal(Boolean(modelRequest.tools?.some(tool => tool.function?.name === 'search_threads')), hasGmail, message);
  };
  await request('Find my email', {}, false, 'Connect Gmail in Settings first.');
  links = ['first'];
  await request('Try again before verification', {}, false, 'Gmail is not verified yet.');
  providerActive = true;
  await request('Keep Gmail off for this turn', { accountId: null }, false, 'Chat without Gmail.');
  assert.deepEqual((await storedGeneral()).metadata, generalMetadata);
  ownershipReads = profileReads = completions = sessionReads = 0;
  await request('Try again to find my email', {}, true, 'Gmail search is now available.');
  assert.equal(ownershipReads, 2, 'verify at turn setup and before sending private context to the model');
  assert.equal(profileReads, 1);
  assert.equal(completions, 1);
  const boundMetadata = { ...generalMetadata, [historyBindingKey]: chatHistoryBinding(caller.userId, { ids: ['first'] }) };
  assert.deepEqual((await storedGeneral()).metadata, boundMetadata);
  assert.equal((await storedGeneral()).title, row.title);
  assert.match(JSON.stringify(modelRequest.messages), /Connect Gmail in Settings first/);
  assert.ok(modelRequest.messages.some(({ role, content }) => role === 'system' && content.includes('Earlier connection notices are historical')));

  const history = { locals: { caller }, json(value) { this.body = value; } };
  await getChatHistory({ query: {}, params: general }, history);
  assert.equal(history.body.thread.threadId, generalId);
  assert.equal(history.body.messages[1].parts[0].text, 'Connect Gmail in Settings first.');
  assert.equal(history.body.messages.at(-1).parts[0].text, 'Gmail search is now available.');

  const driveTextStream = async parts => {
    const start = sessionReads;
    modelText = parts;
    const reply = await send('Continue discussing this thread', general);
    assert.equal(reply.at(-1).type, 'done');
    assert.equal(reply.filter(event => event.type === 'text').map(event => event.text).join(''), parts.join(''));
    return sessionReads - start;
  };
  const parts = Array.from({ length: 40 }, () => 'word ');
  const single = await driveTextStream([parts.join('')]);
  const split = await driveTextStream(parts);
  assert.ok(split <= single + 4, `database checks must not scale with token chunks (${single} vs ${split})`);

  links = ['additional', 'first'];
  probedMailboxes.length = 0;
  await request('Check my new Gmail only', {}, true, 'The newly linked mailbox is available.');
  assert.deepEqual(probedMailboxes.sort(), ['additional', 'first']);
  const currentContext = modelRequest.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.match(currentContext, /new@example\.test/);
  assert.match(currentContext, /only verified account added since this chat's original link: "new@example\.test"/i);
  assert.match(currentContext, /first@example\.test/);
  assert.match(JSON.stringify(modelRequest.messages), /Gmail search is now available/);
  assert.deepEqual((await storedGeneral()).metadata, boundMetadata);
  unavailable.add('first');
  await request('Check new@example.test even if the first mailbox is unverified', {}, true, 'Still available.');
  unavailable.clear();
  links = ['additional'];
  await request('Check new@example.test after unlinking the first mailbox', {}, true, 'Available in this chat.');
  assert.deepEqual((await storedGeneral()).metadata, boundMetadata);
  await getChatHistory({ query: {}, params: general }, history);
  assert.equal(history.body.thread.threadId, generalId);
  assert.ok(history.body.messages.some(message => message.parts[0].text === 'Gmail search is now available.'));

  // The same chat has no live Gmail after the last link is removed.
  links = [];
  const beforeDisconnectTurn = [ownershipReads, profileReads];
  modelText = ['<|to', 'ol_call>call:search_threads{mailbox:<|"|>first@example.test<|"|>,pageSize:2,query:<|"|>label:inbox<|"|>}<tool_call|>',
    '<|tool_call>call:search_threads{mailbox:<|"|>new@example.test<|"|>}<tool_call|>'];
  const disconnectedNotice = 'Gmail is disconnected. Reconnect it in Settings to check new emails.';
  const disconnectedReply = await send('Check my latest emails', general);
  assert.ok(!modelRequest.tools?.length);
  assert.deepEqual([ownershipReads, profileReads], beforeDisconnectTurn);
  assert.deepEqual(disconnectedReply, [{ type: 'text', text: disconnectedNotice }, { type: 'done', truncated: false }]);
  const disconnectedMessages = await memoryStore.listMessages({ threadId: generalStoredId, resourceId: caller.userId });
  assert.equal(disconnectedMessages.messages.at(-1).content.parts.filter(p => p.type === 'text').map(p => p.text).join(''), disconnectedNotice);
  await getChatHistory({ query: {}, params: general }, history);
  assert.equal(history.body.messages.at(-1).parts[0].text, disconnectedNotice);
  assert.deepEqual((await storedGeneral()).metadata, boundMetadata);

  // Simulate the former chat deadline without waiting 90 seconds.
  const deadline = new AbortController();
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => ms === 90_000 ? deadline.signal : originalTimeout(ms));
  const paused = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(agent, 'stream', async () => ({
    fullStream: (async function* () {
      yield { type: 'text-delta', payload: { text: 'Partial answer' } };
      paused.resolve();
      await release.promise;
      yield { type: 'text-delta', payload: { text: 'Still streaming' } };
    })(),
    finishReason: Promise.resolve('stop'), consumeStream: async () => {},
  }));
  const { res, run } = startChat('Check the deadline', { ...general, accountId: null });
  await Promise.race([paused.promise, run.then(() => assert.fail('Expected a held stream'))]);
  try {
    deadline.abort(new DOMException('Test timeout', 'TimeoutError'));
    assert.ok(!res.writableEnded);
  } finally { release.resolve(); await run; }
  assert.deepEqual(res.chunks, [
    { type: 'text', text: 'Partial answer' },
    { type: 'text', text: 'Still streaming' },
    { type: 'done', truncated: false },
  ]);
});
