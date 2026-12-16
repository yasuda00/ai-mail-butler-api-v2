import { createHash, randomUUID } from 'node:crypto';
import { IntegrationError } from './errors.ts';
import { mailbox, mailboxProfile } from './gmail-connection.ts';
import { attachmentManifests } from './attachments.ts';
import { bounded, parseOperation, verifyWrite } from './mailbox-operations.ts';
import type { Execute, Operation } from './mailbox-operations.ts';
import { prisma } from '../models/prisma.ts';

export type Caller = { userId: string; sessionId: string };

export async function assertApprovingSession({ userId, sessionId }: Caller, accountId: string) {
  // Better Auth revokes Prisma-backed sessions by deleting their row.
  const session = await prisma.session.findUnique({
    relationLoadStrategy: 'join',
    where: { id: sessionId },
    select: { userId: true, expiresAt: true, user: { select: { gmail: { where: { accountId, revoking: false }, select: { accountId: true, revoking: true } } } } },
  });
  if (!session || session.expiresAt.getTime() <= Date.now()) {
    throw new IntegrationError(401, 'approval_session_expired', 'Your approving session is no longer active. Sign in and request a new review.');
  }
  if (session.userId !== userId) {
    throw new IntegrationError(403, 'approval_session_mismatch', 'The approving session does not own this mailbox.');
  }
  if (!session.user.gmail.some(connection => connection.accountId === accountId && !connection.revoking)) {
    throw new IntegrationError(409, 'gmail_review_stale', 'Mailbox access changed. Request a new review.');
  }
}
const lifetime = 5 * 60_000;
type Review = { id: string; accountId: string; expiresAt: number; name: Operation; args: Record<string, unknown>; basis: Record<string, unknown> };
type ChatScope = { threadId: string; assertRoute: () => Promise<void>; ready?: boolean };
const reviews = new Map<string, Caller & { review: Review; payload: string; basisHash: string; chat?: ChatScope }>();
type WriteGuard = { assertCurrent: () => Promise<void>; signal: AbortSignal };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function sweep() { for (const [id, item] of reviews) if (item.review.expiresAt <= Date.now()) reviews.delete(id); }
const timer = setInterval(sweep, 30_000);
timer.unref();
export function clearReviews(userId: string, accountId: string) {
  for (const [id, item] of reviews) if (item.userId === userId && item.review.accountId === accountId) reviews.delete(id);
}

export const needsSendReview = (name: string) => ['send_message', 'reply_to_thread', 'forward'].includes(name);

export function chatReview(caller: Caller, threadId: string) {
  sweep();
  for (const item of reviews.values()) {
    if (item.userId !== caller.userId || item.sessionId !== caller.sessionId || item.chat?.threadId !== threadId || !item.chat.ready) continue;
    const { id, accountId, name, expiresAt, args, basis } = item.review;
    return { type: 'paused' as const, kind: 'write' as const, id, accountId, name, expiresAt, details: { args, basis } };
  }
  return null;
}

export function publishChatReview(id: string) {
  const item = reviews.get(id);
  if (item?.chat) item.chat.ready = true;
}

export function clearThreadReviews(userId: string, threadId: string) {
  for (const [id, item] of reviews) if (item.userId === userId && item.chat?.threadId === threadId) reviews.delete(id);
}

async function reviewBasis(name: Operation, args: Record<string, unknown>, exec: Execute): Promise<Record<string, unknown>> {
  // Native forward copies original parts; review content, not byte-identical MIME rendering.
  if (name === 'forward') {
    const data = await exec('get_message', { messageId: args.messageId, messageFormat: 'FULL_CONTENT' });
    const attachments = data.attachments ?? [];
    const attachmentIds = data.attachmentIds ?? [];
    if (data.id !== args.messageId || !Array.isArray(attachments) || !Array.isArray(attachmentIds) || data.omittedContent ||
        !attachments.every(a => typeof a?.filename === 'string' && a.filename.length > 0 && typeof a.mimeType === 'string' && a.mimeType.includes('/') && Number.isSafeInteger(a.size) && a.size >= 0) ||
        typeof data.plaintextBody !== 'string') {
      throw new IntegrationError(409, 'gmail_forward_unreviewable', 'Open this message in Gmail. Mail Butler cannot review its complete forward payload.');
    }
    return { original: bounded(data), sourceContentHash: data.sourceContentHash, note: 'Composio copies the original message parts, including attachments shown here. MIME structure and attachment metadata may change. This preview is readable text, not byte-identical output.' };
  }
  if (name === 'update_draft') {
    const data = await exec('get_draft', { draftId: args.draftId, messageFormat: 'PLAIN_TEXT' });
    if (data.id !== args.draftId || data.omittedContent || typeof data.plaintextBody !== 'string' || !Array.isArray(data.attachments)) throw new IntegrationError(409, 'gmail_draft_unreviewable', 'The current draft could not be verified.');
    return { currentDraft: bounded(data) };
  }
  if (args.threadId && typeof args.threadId === 'string') {
    const data = await exec('get_thread', { threadId: args.threadId });
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const ids = messages.map(m => m?.id);
    if (data.id !== args.threadId || data.omittedContent || !ids.length || ids.length !== data.messageCount || new Set(ids).size !== ids.length || !ids.every(id => typeof id === 'string')) {
      throw new IntegrationError(409, 'gmail_thread_unreviewable', 'Could not verify the entire thread and its targets.');
    }

    const targets = { messageCount: ids.length, messageIds: ids.sort() };
    if (name !== 'reply_to_thread') return targets;
    const unreviewable = () => new IntegrationError(409, 'gmail_reply_unreviewable', 'Could not verify the latest delivered message and its quote. Open this thread in Gmail.');
    if (!messages.every(m => Array.isArray(m.labelIds))) throw unreviewable();
    const delivered = messages.filter(m => !m.labelIds.includes('DRAFT')).map(m => {
      const value = m.internalDate;
      const timestamp = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? Number(value)
        : typeof value === 'string' ? Date.parse(value) : NaN;
      return { m, timestamp };
    });
    if (!delivered.length || delivered.some(x => !Number.isSafeInteger(x.timestamp) || x.timestamp <= 0 || !Number.isFinite(new Date(x.timestamp).getTime()))) throw unreviewable();
    delivered.sort((a, b) => b.timestamp - a.timestamp);
    const latest = delivered[0]!;
    const { timestamp } = latest;
    if (timestamp === delivered[1]?.timestamp) throw unreviewable();
    const m = await exec('get_message', { messageId: latest.m.id, messageFormat: 'FULL_CONTENT' });
    if (m.id !== latest.m.id || m.threadId !== args.threadId || m.omittedContent || !Array.isArray(m.attachments) ||
        typeof m.plaintextBody !== 'string' ||
        typeof m.sender !== 'string' || !m.sender || m.sender.length > 1000 || typeof m.subject !== 'string' || !m.subject || m.subject.length > 300 ||
        typeof m.rfcMessageId !== 'string' || !/^<[^<>\s]+>$/.test(m.rfcMessageId) || m.rfcMessageId.length > 998) throw unreviewable();
    return { ...targets, sourceContentHash: m.sourceContentHash, subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`,
      quotedMessage: { id: m.id, rfcMessageId: m.rfcMessageId, sender: m.sender, date: new Date(timestamp).toISOString(), body: m.plaintextBody, attachments: m.attachments, bodyConvertedFromHtml: m.bodyConvertedFromHtml },
      note: 'Composio quotes the latest delivered message and formats the quote itself. Source attachments are not added to this reply. Only explicitly staged attachments shown in this review are added.' };
  }
  return {};
}

async function approvalBasis(caller: Caller, account: Awaited<ReturnType<typeof mailbox>>, name: Operation, args: Record<string, unknown>, guard?: () => Promise<void>, signal?: AbortSignal) {
  const basis = await reviewBasis(name, args, account.execute);
  if (!['send_message', 'reply_to_thread', 'forward', 'create_draft', 'update_draft'].includes(name)) return basis;
  const sender = await mailboxProfile(caller.userId, account.accountId, guard, signal);
  if (!sender) throw new IntegrationError(409, 'gmail_sender_unverified', 'Could not verify the sender address. Request a new review.');
  const attachments = attachmentManifests(caller.userId, Array.isArray(args.attachmentIds) ? args.attachmentIds as string[] : []);
  return { ...basis, sender, attachments };
}

export async function propose(caller: Caller, account: Awaited<ReturnType<typeof mailbox>>, name: Operation, args: Record<string, unknown>, chat?: ChatScope & WriteGuard) {
  const basis = await approvalBasis(caller, account, name, args, chat?.assertCurrent, chat?.signal);
  await chat?.assertCurrent();
  sweep();
  if (reviews.size >= 500 || [...reviews.values()].filter(item => item.userId === caller.userId).length >= 5) {
    throw new IntegrationError(429, 'gmail_review_limit', 'Resolve existing reviews or wait for them to expire.');
  }
  const id = randomUUID();
  const expiresAt = Date.now() + lifetime;
  const review = { id, accountId: account.accountId, name, args, basis, expiresAt };
  reviews.set(id, { ...caller, review, payload: JSON.stringify(args), basisHash: digest(JSON.stringify(basis)),
    chat: chat && { threadId: chat.threadId, assertRoute: chat.assertRoute } });
  return review;
}

export async function decide(caller: Caller, id: string, approve: boolean, threadId?: string, abortSignal?: AbortSignal) {
  sweep();
  const item = reviews.get(id);
  if (!item || item.userId !== caller.userId || item.sessionId !== caller.sessionId || item.chat?.threadId !== threadId || (item.chat && !item.chat.ready)) {
    if (threadId) throw new IntegrationError(409, 'chat_review_stale', 'This send review is no longer current. Request a new review.');
    throw new IntegrationError(409, 'gmail_review_expired', 'This review has expired, was used, or belongs to another session.');
  }
  reviews.delete(id);
  if (!approve) return { state: 'denied' as const };
  const { accountId, name, expiresAt } = item.review;
  const signal = AbortSignal.any([AbortSignal.timeout(lifetime), ...(abortSignal ? [abortSignal] : [])]);
  const assertCurrent = async () => {
    signal.throwIfAborted();
    await item.chat?.assertRoute();
    await assertApprovingSession(caller, accountId);
    signal.throwIfAborted();
    if (expiresAt <= Date.now()) throw new IntegrationError(409, 'gmail_review_stale', 'The review expired. Request a new review.');
  };
  await assertCurrent();
  const account = await mailbox(caller.userId, accountId, assertCurrent, signal);
  const { args } = parseOperation(name, JSON.parse(item.payload));
  const basis = await approvalBasis(caller, account, name, args, assertCurrent, signal);
  if (item.basisHash !== digest(JSON.stringify(basis))) {
    throw new IntegrationError(409, 'gmail_review_stale', 'The review is stale. Inspect the current content and request a new review.');
  }
  return performWrite(caller, account, name, args, basis, { signal, assertCurrent });
}

export async function executeGrantedWrite(caller: Caller, account: Awaited<ReturnType<typeof mailbox>>, name: Operation, args: Record<string, unknown>, write: WriteGuard) {
  if (needsSendReview(name)) throw new IntegrationError(409, 'chat_review_pending', 'Sending requires an approved review.');
  await write.assertCurrent();
  await assertApprovingSession(caller, account.accountId);
  const basis = await approvalBasis(caller, account, name, args, write.assertCurrent, write.signal);
  await write.assertCurrent();
  return performWrite(caller, account, name, args, basis, write);
}

async function performWrite(caller: Caller, account: Awaited<ReturnType<typeof mailbox>>, name: Operation, args: Record<string, unknown>, basis: Record<string, unknown>, write: WriteGuard) {
  let dispatched = false;
  try {
    const result = await account.execute(name, args, async () => {
      await write.assertCurrent();
      await assertApprovingSession(caller, account.accountId);
      write.signal.throwIfAborted();
      dispatched = true;
    });
    const accepted = ['send_message', 'reply_to_thread', 'forward', 'create_draft', 'update_draft'].includes(name) && typeof result.id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(result.id);
    let verified = false;
    try { verified = await verifyWrite(name, args, result, account.execute, basis); }
    catch { /* Acceptance remains distinct from independent read-back failure. */ }
    if (verified) {
      return { state: 'verified' as const, name: name, result: bounded({ id: result.id, labelId: result.labelId, threadId: result.threadId }) };
    }
    if (accepted) return { state: 'accepted' as const, name: name, result: bounded({ id: result.id, threadId: result.threadId }), message: 'Gmail accepted the operation. Content and attachments were not independently verified; check Sent or Drafts before attempting again.' };
  } catch (err) {
    if (!dispatched || (err instanceof IntegrationError && err.code === 'gmail_provider_approval_required')) throw err;
  }
  // No retry or success claim on an ambiguous response; the user must reconcile in Gmail.
  return { state: 'uncertain' as const, name: name, message: 'Gmail did not confirm the change. Check the exact target in Gmail (including Sent or Drafts) before attempting again.' };
}
