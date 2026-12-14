import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

process.env.DATABASE_URL = 'postgresql://local:unused@127.0.0.1:1/not_used';
process.env.OPENROUTER_KEY_ENCRYPTION_KEY = randomBytes(32).toString('base64');
const { prisma } = await import('../dist/models/prisma.js');
const { saveKey, selectModel, listModels, chatRoute } = await import('../dist/integrations/openrouter.js');

test('saving a key selects first unique eligible route, supports overrides and fails safely', async t => {
  const db = prisma.openRouterSetting;
  let saved, writes = 0, failed = false, invalid = false;
  const parameters = ['tools', 'tool_choice', 'max_tokens'];
  const row = (model, endpoint) => ({ model_id: model, model_name: model, tag: endpoint, safety_retention: false, status: 0, context_length: 32_000, supported_parameters: parameters, supports_tool_choice: { auto: true }, pricing: { prompt: '0.01', completion: '0.02' } });
  let candidates = [
    row('example/blocked', 'example/blocked'),
    { ...row('example/no-tools', 'example/no-tools'), supported_parameters: [] },
    row('example/duplicate', 'example/duplicate'), row('example/duplicate', 'example/duplicate'),
    row('example/first', 'example/first'), row('example/second', 'example/second'),
  ];
  const original = { findUnique: db.findUnique, upsert: db.upsert, updateMany: db.updateMany };
  t.after(() => { Object.assign(db, original); });
  db.findUnique = async () => saved ? { ...saved } : null;
  db.upsert = async ({ create, update }) => {
    writes++;
    saved = saved ? { ...saved, ...update } : { ...create };
    return saved;
  };
  db.updateMany = async ({ where, data }) => {
    assert.equal(where.revision, saved.revision);
    saved = { ...saved, ...data };
    return { count: 1 };
  };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://openrouter.ai');
    assert.equal(options.redirect, 'error');
    if (url.pathname.endsWith('/key')) return Response.json({ data: { label: 'local' } });
    if (url.pathname.endsWith('/models/user')) {
      assert.equal(options.headers.Authorization, 'Bearer local-test-only');
      if (failed) return new Response(null, { status: 503 });
      return Response.json({ data: ['no-tools', 'duplicate', 'first', 'second'].map(id => ({ id: `example/${id}` })) });
    }
    if (url.pathname.endsWith('/endpoints/zdr')) return Response.json({ data: candidates });
    const match = url.pathname.match(/^\/api\/v1\/models\/(example\/[^/]+)\/endpoints$/);
    assert.ok(match, 'No inference or unexpected provider requests');
    return Response.json({ data: { id: match[1], endpoints: invalid ? [] : [{ tag: match[1], supported_parameters: parameters }] } });
  });

  assert.deepEqual(await saveKey('owner', 'local-test-only'), { configured: true, model: 'example/first', endpoint: 'example/first' });
  assert.deepEqual((await listModels('owner')).map(m => m.model), ['example/first', 'example/second']);
  const route = await chatRoute('owner', new AbortController().signal);
  assert.equal(route.modelId, 'example/first');
  assert.equal(route.endpoint, 'example/first');
  await route.assertCurrent();
  await selectModel('owner', 'example/second', 'example/second');
  assert.equal(saved.model, 'example/second');
  await assert.rejects(route.assertCurrent(), { code: 'key_changed' });
  assert.equal((await saveKey('owner', 'local-test-only')).model, 'example/first');

  const previous = { ...saved }, previousWrites = writes;
  failed = true;
  await assert.rejects(saveKey('owner', 'local-test-only'), { code: 'openrouter_unavailable' });
  failed = false;
  invalid = true;
  await assert.rejects(saveKey('owner', 'local-test-only'), { code: 'openrouter_route_ineligible' });
  assert.deepEqual(saved, previous);
  assert.equal(writes, previousWrites);
  invalid = false;
  candidates = [];
  assert.deepEqual(await saveKey('owner', 'local-test-only'), { configured: true, model: null, endpoint: null });
  await assert.rejects(chatRoute('owner', new AbortController().signal), { code: 'openrouter_model_required' });
});
