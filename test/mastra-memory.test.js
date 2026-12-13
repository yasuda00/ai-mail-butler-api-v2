import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const runTurn = `
  import assert from 'node:assert/strict';
  import { writeFileSync } from 'node:fs';
  import { chatWithMailButler, mastra } from './dist/mastra/index.js';

  const [userId, threadId, message, preference] = process.argv.slice(1);
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    assert.equal(req.url, 'https://openrouter.ai/api/v1/chat/completions');
    const body = await req.json();
    calls.push(body.messages);
    const updateTool = body.tools?.find(tool => tool.function.name === 'updateWorkingMemory');
    const update = preference && calls.length === 1;
    if (update) assert.ok(updateTool, 'the model must be able to update working memory');
    return Response.json({
      id: 'fixture', model: body.model, created: 0, object: 'chat.completion',
      choices: [{ index: 0, message: update ? {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'save-preference', type: 'function', function: {
          name: updateTool.function.name,
          arguments: JSON.stringify({ memory: JSON.parse(preference) }),
        } }],
      } : { role: 'assistant', content: 'Ready' }, finish_reason: update ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  };
  const result = await chatWithMailButler({ userId, sessionId: 'fixture-session' }, {
    threadId, message, modelId: 'openai/gpt-4o-mini', openRouterApiKey: 'sk-or-v1-' + 'a'.repeat(64),
  });
  assert.equal(result.text, 'Ready');
  if (preference) assert.equal(calls.length, 2);
  writeFileSync(process.env.MEMORY_TEST_CAPTURE, JSON.stringify(calls[0]));
  await mastra.getStorage().close();
`;

const fixtureUrl = process.env.MAIL_BUTLER_MASTRA_TEST_DATABASE_URL;
test('PostgreSQL chat remembers recent turns and preferences after restart without mixing users or threads', { skip: !fixtureUrl }, t => {
  const database = new URL(fixtureUrl);
  assert.ok(['postgres:', 'postgresql:'].includes(database.protocol));
  assert.equal(database.hostname, '127.0.0.1');
  assert.equal(database.pathname, '/mailbutler_mastra_acceptance');
  assert.equal(database.search, '');
  const dir = mkdtempSync(join(tmpdir(), 'mail-butler-memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const capture = join(dir, 'prompt.json');
  const alice = randomUUID();
  const bob = randomUUID();
  const turn = (...args) => {
    execFileSync(process.execPath, ['--input-type=module', '--eval', runTurn, '--', ...args], {
      env: { ...process.env, MASTRA_DATABASE_URL: database.href, MASTRA_TELEMETRY_DISABLED: 'true', MEMORY_TEST_CAPTURE: capture },
      timeout: 20_000,
    });
    return JSON.parse(readFileSync(capture, 'utf8'));
  };

  const first = 'Keep this thread marker violet-harbor. Remember my default tone is warmly formal.';
  turn(alice, 'shared-id', first, JSON.stringify({ tone: 'warmly formal' }));

  const sameThread = turn(alice, 'shared-id', 'What is the thread marker?');
  assert.ok(sameThread.some(m => m.role === 'user' && m.content === first));
  assert.ok(sameThread.some(m => m.role === 'assistant' && m.content === 'Ready'));
  assert.match(JSON.stringify(sameThread.filter(m => m.role === 'system')), /warmly formal/);

  const newThread = turn(alice, 'new-thread', 'What tone do I prefer?');
  assert.doesNotMatch(JSON.stringify(newThread), /violet-harbor/);
  assert.match(JSON.stringify(newThread.filter(m => m.role === 'system')), /warmly formal/);

  turn(alice, 'new-thread', 'My default signature is Regards, Alice.', JSON.stringify({ signature: 'Regards, Alice' }));
  const updated = turn(alice, 'third-thread', 'What are my email preferences?');
  const preferences = JSON.stringify(updated.filter(m => m.role === 'system'));
  assert.match(preferences, /warmly formal/);
  assert.match(preferences, /Regards, Alice/);

  const otherUser = turn(bob, 'shared-id', 'What do you know about this conversation?');
  assert.doesNotMatch(JSON.stringify(otherUser), /violet-harbor|warmly formal/);
});
