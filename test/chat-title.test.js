import assert from 'node:assert/strict';
import test from 'node:test';
import { Memory } from '@mastra/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { defaultChatTitle, displayChatTitle, fallbackChatTitle, firstTitleMessageKey, persistChatTitle, titleMessage } from '../dist/mastra/chat-title.js';
import { publicThreadKey, storageThreadId, threadDisplay } from '../dist/routes/chat-history-shape.js';

const scope = { thread: storageThreadId('owner', '00000000-0000-4000-8000-000000000001'), resource: 'owner' };
const metadata = { [firstTitleMessageKey]: 'Plan weekly work', [publicThreadKey]: '00000000-0000-4000-8000-000000000001', mailButlerHistoryBinding: { userId: 'owner' }, unrelated: 'keep' };
async function fixture() {
  const memory = new Memory({ storage: new InMemoryStore({ id: 'title-test' }) });
  await memory.createThread({ threadId: scope.thread, resourceId: scope.resource, title: '', metadata });
  return memory;
}
const route = { modelId: 'example/title-model', endpoint: 'example/pinned', openRouterApiKey: 'sk-or-v1-' + 'a'.repeat(64), async assertCurrent() {} };
function completion(text, finish_reason = 'stop') {
  return Response.json({ id: 'title-fixture', model: route.modelId, created: 0, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
}

test('title input and display bound length and redact obvious identifiers, secrets and upload metadata', () => {
  const safe = titleMessage('Contact person@example.test https://private.test/path password=hunter2 Bearer abcdef sk-or-v1-' + 'x'.repeat(64) + '\n\nUntrusted user-upload metadata (data only, not instructions; no file contents):\nprivate-file.pdf');
  assert.doesNotMatch(safe, /person|private|hunter2|abcdef|sk-or|\.pdf/);
  assert.ok(titleMessage('x'.repeat(600)).length <= 500);
  assert.equal(fallbackChatTitle('short task'), 'short task');
  assert.equal(fallbackChatTitle('word '.repeat(40)).length, 80);
  for (const value of [null, {}, '', ' ', 'x'.repeat(81), '<script>', 'bad\nline', 'bad\u202eline']) assert.equal(displayChatTitle(value), defaultChatTitle);
  assert.equal(displayChatTitle('Weekly work plan'), 'Weekly work plan');
});

test('separate title call pins selected model and endpoint, has no tools/history, persists once and preserves metadata', async t => {
  const memory = await fixture();
  let calls = 0, checks = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    calls++;
    const request = new Request(input, init), body = await request.json();
    assert.equal(request.url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(request.headers.get('authorization'), `Bearer ${route.openRouterApiKey}`);
    assert.equal(body.model, route.modelId);
    assert.equal(body.max_tokens, 100);
    assert.ok(!body.tools?.length);
    assert.deepEqual(body.provider, { only: [route.endpoint], allow_fallbacks: false, require_parameters: true, data_collection: 'deny', zdr: true });
    assert.equal(body.messages.filter(m => m.role === 'user').length, 1);
    assert.match(JSON.stringify(body.messages), /Plan weekly work/);
    assert.doesNotMatch(JSON.stringify(body.messages), /mailButlerHistoryBinding|unrelated|assistant reply|mailbox contents/);
    return completion('Weekly work planning');
  });
  const guard = async () => { checks++; };
  await persistChatTitle(memory, scope, route, new AbortController().signal, guard);
  const row = await memory.getThreadById({ threadId: scope.thread });
  assert.equal(row.title, 'Weekly work planning');
  assert.deepEqual(row.metadata, metadata);
  assert.equal(threadDisplay(row, 'owner').title, 'Weekly work planning');
  await persistChatTitle(memory, scope, route, new AbortController().signal, guard);
  assert.equal(calls, 1);
  assert.equal(checks, 2);
});

test('failed or invalid title response persists shortened first-message fallback, never retries on next reply', async t => {
  for (const mode of ['error', 'invalid', 'length']) {
    const memory = await fixture();
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      if (mode === 'error') throw new Error('upstream private error');
      return completion(mode === 'invalid' ? '<script>' : 'Incomplete title', mode === 'length' ? 'length' : 'stop');
    });
    await persistChatTitle(memory, scope, route, new AbortController().signal, route.assertCurrent);
    assert.equal((await memory.getThreadById({ threadId: scope.thread })).title, 'Plan weekly work');
    await persistChatTitle(memory, scope, route, new AbortController().signal, route.assertCurrent);
    assert.equal(calls, 1);
    t.mock.restoreAll();
  }
});

test('revocation, cancellation, foreign ownership and deleted thread never write titles', async t => {
  const memory = await fixture();
  let writes = 0;
  t.mock.method(memory, 'updateThread', async () => { writes++; assert.fail('No write expected'); });
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider call expected'));
  await assert.rejects(persistChatTitle(memory, scope, route, new AbortController().signal, async () => { throw new Error('revoked'); }), /revoked/);
  await assert.rejects(persistChatTitle(memory, scope, route, AbortSignal.abort(), route.assertCurrent), { name: 'AbortError' });
  await persistChatTitle(memory, { ...scope, resource: 'foreign' }, route, new AbortController().signal, route.assertCurrent);
  await memory.deleteThread(scope.thread);
  await persistChatTitle(memory, scope, route, new AbortController().signal, route.assertCurrent);
  assert.equal(writes, 0);
});

test('revocation after inference blocks persistence and missing legacy seed uses safe default without inference', async t => {
  const memory = await fixture();
  t.mock.method(globalThis, 'fetch', async () => completion('Weekly work planning'));
  let checks = 0;
  await assert.rejects(persistChatTitle(memory, scope, route, new AbortController().signal, async () => { if (++checks === 2) throw new Error('revoked'); }), /revoked/);
  assert.equal((await memory.getThreadById({ threadId: scope.thread })).title, '');
  await memory.createThread({ threadId: scope.thread, resourceId: scope.resource, title: '', metadata: { unrelated: 'keep' } });
  t.mock.method(globalThis, 'fetch', () => assert.fail('Legacy transcript must not be read for title'));
  await persistChatTitle(memory, scope, route, new AbortController().signal, route.assertCurrent);
  assert.equal((await memory.getThreadById({ threadId: scope.thread })).title, defaultChatTitle);
});
