import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestContext } from '@mastra/core/request-context';
import { gmailToolsForRequest, grantGmailTools, parseChatOperation, selectChatTargets } from '../dist/mastra/agents/gmail-tools.js';

const work = { accountId: 'ca_work', email: 'work@example.test' };
const personal = { accountId: 'ca_personal', email: 'personal@example.test' };
const unavailable = { accountId: 'ca_unavailable' };
const linked = [work, personal, unavailable];

function targets(name, input, roster = linked) {
  const { args, target } = parseChatOperation(name, input);
  return selectChatTargets(name, args, target, roster);
}

test('search requires a mailbox or explicit all; follow-ups stay with their source', () => {
  assert.throws(() => targets('search_threads', {}), { code: 'gmail_account_required' });
  assert.throws(() => targets('search_threads', {}, [personal]), { code: 'gmail_account_required' });
  assert.deepEqual(targets('search_threads', { mailbox: 'all' }), linked);
  assert.deepEqual(targets('search_threads', { mailbox: personal.email }), [personal]);
  assert.deepEqual(targets('get_thread', { threadId: 'thread', mailbox: personal.accountId }), [personal]);
  assert.deepEqual(targets('search_threads', { pageToken: 'next', mailbox: 'WORK@example.test' }), [work]);
  assert.throws(() => targets('search_threads', { pageToken: 'next' }), { code: 'gmail_account_required' });
  assert.throws(() => targets('search_threads', { pageToken: 'next', mailbox: 'all' }), { code: 'gmail_account_required' });
  assert.throws(() => targets('search_threads', { mailbox: 'ca_foreign' }), { code: 'gmail_account_required' });
});

test('a write cannot fan out or infer a default sender when several mailboxes are linked', () => {
  const input = { messageId: 'message' };
  assert.throws(() => targets('trash_message', input), { code: 'gmail_account_required' });
  assert.throws(() => targets('trash_message', { ...input, mailbox: 'all' }), { code: 'gmail_account_required' });
  assert.throws(() => targets('trash_message', { ...input, mailbox: work.email }, [work, { ...personal, email: work.email }]), { code: 'gmail_account_required' });
  assert.deepEqual(targets('trash_message', { ...input, mailbox: work.email }), [work]);
  assert.deepEqual(targets('trash_message', input, [personal]), [personal]);
});

test('Mastra loads the multi-mailbox tools with current grant and no individual write review', async () => {
  const caller = { userId: 'local-user', sessionId: 'local-session' };
  const context = new RequestContext([['userId', caller.userId]]);
  const ids = [work.accountId, personal.accountId];
  const noIO = () => assert.fail('Loading tools must not access Gmail');
  grantGmailTools(context, caller, { ids, activeIds: ids, assertCurrent: async () => {}, onAttachment: noIO, signal: AbortSignal.timeout(1000) });
  const tools = await gmailToolsForRequest(context);
  assert.ok(!tools.send_message.requireApproval);
  assert.ok(tools.search_threads);
  assert.ok(tools.update_label);
});
