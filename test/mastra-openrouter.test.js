import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestContext } from '@mastra/core/request-context';

const agentId = 'mail-butler';

test('the registered agent sends each request with its own OpenRouter key and model', async t => {
  const previousBase = process.env.OPENROUTER_BASE_URL;
  t.after(() => {
    if (previousBase === undefined) delete process.env.OPENROUTER_BASE_URL;
    else process.env.OPENROUTER_BASE_URL = previousBase;
  });
  process.env.OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
  delete process.env.MASTRA_DATABASE_URL;
  const { mastra } = await import('../dist/mastra/index.js');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    const body = await request.json();
    calls.push({ url: request.url, auth: request.headers.get('authorization'), model: body.model });
    return Response.json({
      id: 'fixture', model: body.model, created: 0, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });

  const agent = mastra.getAgentById(agentId);
  const inputs = [
    { userId: 'first', openRouterApiKey: 'sk-or-fixture-first-key', modelId: 'openai/gpt-4o-mini' },
    { userId: 'second', openRouterApiKey: 'sk-or-fixture-second-key', modelId: 'google/gemma-3-27b-it:free' },
  ];
  for (const input of inputs) {
    const result = await agent.generate('Reply with Ready.', { requestContext: new RequestContext(Object.entries(input)) });
    assert.equal(result.text, 'Ready');
  }
  await assert.rejects(agent.generate('Do not send', {
    requestContext: new RequestContext([['userId', 'first'], ['modelId', inputs[0].modelId]]),
  }), /OpenRouter request context/);
  for (const invalid of [
    { openRouterApiKey: 'sk-or-fixture\ninvalid-key' },
    { modelId: `a/${'b'.repeat(179)}` },
  ]) {
    await assert.rejects(agent.generate('Do not send', {
      requestContext: new RequestContext(Object.entries({ ...inputs[0], ...invalid })),
    }), /^Error: OpenRouter request context requires a user ID, API key, and model ID\.$/);
  }
  assert.deepEqual(calls, [
    { url: 'https://openrouter.ai/api/v1/chat/completions', auth: 'Bearer sk-or-fixture-first-key', model: 'openai/gpt-4o-mini' },
    { url: 'https://openrouter.ai/api/v1/chat/completions', auth: 'Bearer sk-or-fixture-second-key', model: 'google/gemma-3-27b-it:free' },
  ]);
  process.env.OPENROUTER_BASE_URL = 'https://example.test/api/v1';
  await assert.rejects(agent.generate('Do not send', {
    requestContext: new RequestContext(Object.entries(inputs[0])),
  }), /OpenRouter base URL is not allowed/);
  assert.equal(calls.length, inputs.length);
});
