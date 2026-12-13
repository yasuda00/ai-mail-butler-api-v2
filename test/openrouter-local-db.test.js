import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';

// Opt-in disposable loopback DB only. OpenRouter fetch is intercepted; no email or inference credentials.
test('BYOK persistence, isolation and route validation', { skip: !process.env.MAIL_BUTLER_LOCAL_TEST_DATABASE_URL }, async t => {
  const database = new URL(process.env.MAIL_BUTLER_LOCAL_TEST_DATABASE_URL);
  assert.equal(database.hostname, '127.0.0.1');
  assert.equal(database.pathname, '/mailbutler_acceptance');
  process.env.DATABASE_URL = database.href;
  process.env.OPENROUTER_KEY_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  const { prisma } = await import('../dist/models/prisma.js');
  const { saveKey, selectModel, listModels, keyStatus, removeKey } = await import('../dist/integrations/openrouter.js');
  const a = randomUUID(), b = randomUUID();
  const key = `sk-or-local-${randomUUID()}`;
  const model = 'example/model', endpoint = 'example/exact';
  const parameters = ['tools', 'tool_choice', 'max_tokens'];
  let stale = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://openrouter.ai');
    assert.equal(options.redirect, 'error');
    switch (parsed.pathname) {
      case '/api/v1/key':
      case '/api/v1/models/user':
        assert.equal(options.headers.Authorization, `Bearer ${key}`);
        return Response.json({ data: parsed.pathname.endsWith('/key') ? { label: 'local' } : [{ id: model }] });
      case '/api/v1/endpoints/zdr':
        return Response.json({ data: stale ? [] : [{ model_id: model, model_name: 'Example', tag: endpoint, safety_retention: false, status: 0, context_length: 32_000, supported_parameters: parameters, supports_tool_choice: { auto: true }, pricing: { prompt: '0.00001', completion: '0.00002' } }] });
      case '/api/v1/models/example/model/endpoints':
        return Response.json({ data: { id: model, endpoints: [{ tag: endpoint, supported_parameters: parameters }] } });
      default: throw new Error('Unexpected provider URL');
    }
  });
  t.after(async () => { await prisma.user.deleteMany({ where: { id: { in: [a, b] } } }); await prisma.$disconnect(); });
  await prisma.user.createMany({ data: [a, b].map(id => ({ id, email: `${id}@example.test`, name: 'local' })) });
  assert.equal((await saveKey(a, key)).configured, true);
  const stored = await prisma.openRouterSetting.findUniqueOrThrow({ where: { userId: a } });
  assert.ok(!stored.ciphertext.includes(key));
  assert.equal((await keyStatus(b)).configured, false);
  await prisma.openRouterSetting.create({ data: { userId: b, ciphertext: stored.ciphertext } });
  await assert.rejects(listModels(b));
  assert.ok((await listModels(a)).some(x => x.endpoint === endpoint));
  await selectModel(a, model, endpoint);
  assert.equal((await keyStatus(a)).endpoint, endpoint);
  stale = true;
  await assert.rejects(selectModel(a, model, endpoint), { code: 'openrouter_route_ineligible' });
  assert.equal((await removeKey(a)).configured, false);
  await assert.rejects(listModels(a), { code: 'openrouter_key_required' });
});
