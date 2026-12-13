import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';

const fixtureUrl = process.env.MAIL_BUTLER_MASTRA_TEST_DATABASE_URL;
test('HTTP chat streams a real Mastra tool loop, pins BYOK, and trims long persisted context', { skip: !fixtureUrl, timeout: 30_000 }, async t => {
  const db = new URL(fixtureUrl);
  assert.ok(['postgresql:', 'postgres:'].includes(db.protocol));
  assert.equal(db.hostname, '127.0.0.1');
  assert.equal(db.pathname, '/mailbutler_mastra_acceptance');
  assert.equal(db.search, '');
  Object.assign(process.env, {
    MASTRA_DATABASE_URL: db.href, DATABASE_URL: db.href,
    BETTER_AUTH_URL: 'http://localhost:3000', BETTER_AUTH_SECRET: 'local-test-only-not-a-real-auth-secret',
    GOOGLE_CLIENT_ID: 'fixture', GOOGLE_CLIENT_SECRET: 'fixture', MASTRA_TELEMETRY_DISABLED: 'true',
    OPENROUTER_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  });
  const { mountIntegrationRoutes } = await import('../dist/routes/integrations.js');
  const { auth } = await import('../dist/models/auth.js');
  const { prisma } = await import('../dist/models/prisma.js');
  const { mastra } = await import('../dist/mastra/index.js');
  const userId = randomUUID(), threadId = randomUUID();
  const model = 'example/model', endpoint = 'example/exact', key = '«redacted:sk-…»' + randomUUID();
  const supported_parameters = ['tools', 'tool_choice', 'max_tokens'];
  const calls = [];
  let stale = false, mode = 'tool', release, gmailExecutions = 0, sessionId = 'fixture';
  let nextTool, trashed = false;
  const held = new Promise(resolve => { release = resolve; });
  const preflightEntered = Promise.withResolvers();
  const preflightAborted = Promise.withResolvers();
  const nativeFetch = globalThis.fetch;
  t.mock.method(auth.api, 'getSession', async () => Response.json({ user: { id: userId }, session: { id: sessionId } }));
  t.after(async () => { await prisma.user.deleteMany({ where: { id: userId } }); await prisma.$disconnect(); });
  await prisma.user.create({ data: { id: userId, name: 'Chat fixture', email: `${userId}@example.test` } });
  sessionId = randomUUID();
  const fixtureSession = sessionId;
  await prisma.session.create({ data: { id: fixtureSession, userId, token: randomUUID(), expiresAt: new Date(Date.now() + 60_000) } });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === 'https://backend.composio.dev') {
      if (url.pathname.endsWith('/connected_accounts')) return Response.json({ total_pages: 1, items: [{ id: 'fixture-account', toolkit: { slug: 'gmail' }, auth_config: { id: 'fixture-config', is_composio_managed: false, is_disabled: false }, status: 'ACTIVE', status_reason: null, is_disabled: false, created_at: '', updated_at: '' }] });
      if (url.pathname.endsWith('/tool_router/session')) return Response.json({ session_id: 'fixture-tool-session', config: {}, mcp: { type: 'http', url: 'https://backend.composio.dev/mock' } });
      assert.match(url.pathname, /\/execute$/);
      const { tool_slug, arguments: args } = await req.json();
      if (tool_slug === 'GMAIL_GET_PROFILE') return Response.json({ result_type: 'completed', data: { emailAddress: 'fixture@example.test' }, error: null, log_id: 'fixture-profile' });
      gmailExecutions++;
      let data;
      if (tool_slug === 'GMAIL_LIST_LABELS') data = { labels: [] };
      else if (tool_slug === 'GMAIL_MOVE_TO_TRASH') {
        assert.equal(args.message_id, 'target');
        assert.equal(trashed, false);
        trashed = true;
        data = { id: 'target' };
      } else if (tool_slug === 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID') {
        assert.equal(args.message_id, 'target');
        assert.equal(trashed, true);
        data = { id: 'target', labelIds: ['TRASH'] };
      } else assert.fail('Unexpected Gmail tool');
      return Response.json({ result_type: 'completed', data, error: null, log_id: 'fixture-log' });
    }
    assert.equal(url.origin, 'https://openrouter.ai');
    switch (url.pathname) {
      case '/api/v1/key': return Response.json({ data: { label: 'fixture' } });
      case '/api/v1/models/user':
        if (mode === 'preflight') {
          preflightEntered.resolve();
          await once(req.signal, 'abort');
          preflightAborted.resolve(req.signal.reason.name);
          req.signal.throwIfAborted();
        }
        return Response.json({ data: [{ id: model }] });
      case '/api/v1/endpoints/zdr': return Response.json({ data: stale ? [] : [{ model_id: model, model_name: 'Fixture', tag: endpoint, safety_retention: false, status: 0, context_length: 16_000, supported_parameters, supports_tool_choice: { auto: true }, pricing: { prompt: '0', completion: '0' } }] });
      case '/api/v1/models/example/model/endpoints': return Response.json({ data: { id: model, endpoints: [{ tag: endpoint, supported_parameters }] } });
      case '/api/v1/chat/completions': break;
      default: assert.fail('Unexpected provider route');
    }
    const body = await req.json();
    calls.push(body);
    assert.equal(req.headers.get('authorization'), `Bearer ${key}`);
    assert.equal(body.model, model);
    assert.equal(body.stream, true);
    assert.deepEqual(body.provider, { only: [endpoint], allow_fallbacks: false, require_parameters: true, data_collection: 'deny', zdr: true });
    assert.equal(Boolean(body.tools?.some(tool => tool.function?.name === 'create_draft')), mode === 'gmail');
    if (mode === 'error') return Response.json({ error: { message: 'private-marker ' + key } }, { status: 400 });
    const preference = mode === 'tool' && calls.length === 1 ? { tone: 'direct' } : mode === 'signature' ? { signature: 'Fixture signature' } : null;
    if (mode === 'signature') mode = 'text';
    const selected = nextTool;
    nextTool = undefined;
    const events = selected ? [
      [{ role: 'assistant', tool_calls: [{ index: 0, id: 'gmail-call', type: 'function', function: { name: selected, arguments: selected === 'trash_message' ? '{"messageId":"target"}' : '{}' } }] }, null],
      [{}, 'tool_calls'],
    ] : preference ? [
      [{ role: 'assistant', tool_calls: [{ index: 0, id: 'preference', type: 'function', function: { name: 'updateWorkingMemory', arguments: JSON.stringify({ memory: preference }) } }] }, null],
      [{}, 'tool_calls'],
    ] : [[{ role: 'assistant', content: 'Hel' }, null], [{ content: 'lo' }, null], [{}, 'stop']];
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ async start(controller) {
      for (let i = 0; i < events.length; i++) {
        if (mode === 'tool' && !preference && i === 1) await held;
        const [delta, finish_reason] = events[i];
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'fixture', model, created: 0, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`));
      }
      controller.close();
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const app = express();
  mountIntegrationRoutes(app, process.env.BETTER_AUTH_URL);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => { release(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await mastra.getStorage().close(); });
  await once(server, 'listening');
  const post = (path, data, method = 'POST', signal = AbortSignal.timeout(10_000)) => nativeFetch(`http://127.0.0.1:${server.address().port}/api/mail-butler${path}`, {
    method, headers: { Origin: process.env.BETTER_AUTH_URL, 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal,
  });
  assert.equal((await post('/openrouter/key', { key }, 'PUT')).status, 200);
  assert.equal((await post('/openrouter/model', { model, endpoint }, 'PUT')).status, 200);
  const response = await post('/chat', { threadId, message: 'Old marker. Remember I prefer a direct tone.' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let streamed = '';
  try {
    while (!streamed.includes('Hel')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, streamed);
      streamed += chunk.value;
    }
    assert.match(streamed, /"status":"running"/);
    assert.match(streamed, /"status":"completed"/);
    const duplicate = await post('/chat', { threadId, message: 'Concurrent' });
    assert.equal(duplicate.status, 409);
  } finally { release(); }
  for (;;) { const chunk = await reader.read(); if (chunk.done) break; streamed += chunk.value; }
  assert.deepEqual(streamed.trim().split('\n').map(JSON.parse).filter(e => e.type === 'text').map(e => e.text), ['Hel', 'lo']);
  assert.match(streamed, /"type":"done"/);
  mode = 'text';
  for (let i = 0; i < 4; i++) {
    const reply = await post('/chat', { threadId, message: `turn-${i}: ` + ' x!'.repeat(1300) });
    assert.match(await reply.text(), /"type":"done"/);
  }
  const prompt = JSON.stringify(calls.at(-1).messages);
  assert.match(prompt, /turn-3/);
  assert.doesNotMatch(prompt, /Old marker/);
  assert.match(prompt, /direct/);
  const memory = await mastra.getStorage().getStore('memory');
  await memory.updateResource({ resourceId: userId, workingMemory: JSON.stringify({ tone: 'oversized marker '.repeat(3000), unknown: 'unsupported marker' }) });
  mode = 'signature';
  const update = await post('/chat', { threadId: randomUUID(), message: 'Remember my signature is Fixture signature.' });
  assert.match(await update.text(), /"status":"completed"/);
  const recovered = await post('/chat', { threadId: randomUUID(), message: 'Hello in a different thread' });
  assert.match(await recovered.text(), /"type":"done"/);
  const recoveredPrompt = JSON.stringify(calls.at(-1).messages);
  assert.ok(!/oversized marker|unsupported marker/.test(recoveredPrompt));
  assert.match(recoveredPrompt, /Fixture signature/);
  stale = true;
  const count = calls.length;
  const blocked = await post('/chat', { threadId, message: 'Do not send' });
  assert.equal(blocked.status, 409);
  assert.equal(calls.length, count);
  stale = false;
  mode = 'error';
  const failed = await post('/chat', { threadId, message: 'Fixture error' });
  const wire = await failed.text();
  assert.match(wire, /"type":"error"/);
  assert.doesNotMatch(wire, /private-marker|sk-or-|"type":"done"/);
  assert.equal(calls.length, count + 1);
  mode = 'preflight';
  const stop = new AbortController();
  const pending = assert.rejects(post('/chat', { threadId, message: 'Cancelled before inference' }, 'POST', stop.signal), { name: 'AbortError' });
  await preflightEntered.promise;
  stop.abort();
  await pending;
  assert.equal(await preflightAborted.promise, 'AbortError');
  assert.equal(calls.length, count + 1);

  // Private provider workflows are user-operated acceptance, not synthetic email tests.
  const obsolete = await post('/chat/resume', { threadId, id: randomUUID(), approve: true });
  assert.equal(obsolete.status, 409);
});

