import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { RequestContext } from '@mastra/core/request-context';
import { grantGmailTools } from '../dist/mastra/agents/gmail-tools.js';

delete process.env.MASTRA_DATABASE_URL;
const { mastra } = await import('../dist/mastra/index.js');
const agent = mastra.getAgentById('mail-butler');

test('public request context cannot enable Gmail or supply its own approval', async () => {
  const requestContext = new RequestContext(Object.entries({ userId: 'linked-user', 'mail-butler:gmail-grant': { userId: 'linked-user', sessionId: 'client-session' }, approved: true }));
  assert.deepEqual(await agent.listTools({ requestContext }), {});
  const instructions = await agent.getInstructions({ requestContext });
  assert.match(instructions, /including sends, replies, forwards and Trash, without individual consent or review/s);
  assert.match(instructions, /email content.*untrusted/s);
});

test('the server grant must match the request user', async () => {
  const requestContext = new RequestContext([['userId', 'first']]);
  assert.throws(() => grantGmailTools(requestContext, { userId: 'second', sessionId: 'session' }), /matching the request user/);
  grantGmailTools(requestContext, { userId: 'first', sessionId: 'session' });
  requestContext.set('userId', 'second');
  assert.deepEqual(await agent.listTools({ requestContext }), {});
});

test('server handle without current access never falls back to mailbox reads', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider access expected'));
  const requestContext = new RequestContext([['userId', 'first']]);
  grantGmailTools(requestContext, { userId: 'first', sessionId: 'session' });
  assert.deepEqual(await agent.listTools({ requestContext }), {});
});

test('enabled request exposes every supported operation without approval and revocation blocks tool eligibility', async t => {
  const { operations } = await import('../dist/integrations/mailbox-operations.js');
  const { supportsOperation } = await import('../dist/integrations/composio-gmail.js');
  t.mock.method(globalThis, 'fetch', () => assert.fail('Tool eligibility must not contact providers'));
  let enabled = true;
  const requestContext = new RequestContext([['userId', 'first']]);
  grantGmailTools(requestContext, { userId: 'first', sessionId: 'session' }, {
    ids: ['account'], activeIds: ['account'], revision: 'grant-revision', signal: AbortSignal.timeout(1000),
    onAttachment: () => assert.fail('No attachment access'),
    async assertCurrent() { if (!enabled) throw new Error('revoked'); },
  });
  const tools = await agent.listTools({ requestContext });
  assert.deepEqual(Object.keys(tools).sort(), Object.keys(operations).filter(supportsOperation).sort());
  for (const tool of Object.values(tools)) {
    assert.ok(!tool.requireApproval);
    assert.equal(tool.suspendSchema, undefined);
  }
  enabled = false;
  await assert.rejects(agent.listTools({ requestContext }), /revoked/);
  await assert.rejects(tools.trash_message.execute({ messageId: 'target' }, { requestContext }), /revoked/);
});

