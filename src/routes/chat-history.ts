import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Caller } from '../integrations/mailbox-review.ts';
import { IntegrationError } from '../integrations/errors.ts';

import { assertChatStorage, mastra, withChatThreadLock } from '../mastra/index.ts';
import { assertBindingAuthorized, historyChanged, parseHistoryBinding } from '../mastra/chat-binding.ts';
import { recoverChatDecision } from './chat.ts';
import { ChatMemory } from '../mastra/agents/mail-butler.ts';
import { messageDisplay, parseHistoryPage, storageThreadId, threadDisplay } from './chat-history-shape.ts';

const agent = mastra.getAgent('mailButler');

export async function deleteChatThread(req: Request, res: Response) {
  const parsed = z.uuid().safeParse(req.params.threadId);
  if (!parsed.success) throw new IntegrationError(400, 'invalid_input', 'Invalid thread ID.');
  const { userId } = res.locals.caller as Caller;
  await withChatThreadLock(userId, parsed.data, async () => {
    const memory = await agent.getMemory();
    if (!(memory instanceof ChatMemory)) throw new Error('Chat memory is not available.');
    const threadId = storageThreadId(userId, parsed.data);
    const thread = await memory.getThreadById({ threadId, resourceId: userId });
    if (!thread || thread.resourceId !== userId) throw new IntegrationError(404, 'chat_not_found', 'Conversation not found.');
    // Deletion needs ownership, not a still-valid model route or Gmail grant.
    await memory.deleteThread(threadId);
    if (await memory.getThreadById({ threadId, resourceId: userId })) throw new Error('Conversation deletion could not be verified.');
  });
  res.status(204).end();
}

export async function listChatThreads(req: Request, res: Response) {
  const page = parseHistoryPage(req.query);
  assertChatStorage();
  const caller = res.locals.caller as Caller;
  const memory = await agent.getMemory();
  if (!memory) throw new Error('Chat memory is not available.');
  const result = await memory.listThreads({ ...page, filter: { resourceId: caller.userId }, orderBy: { field: 'updatedAt', direction: 'DESC' } });
  res.json({ threads: result.threads.filter(t => t.resourceId === caller.userId).map(t => threadDisplay(t, caller.userId)),
    page: result.page, perPage: result.perPage, total: result.total, hasMore: result.hasMore });
}

export async function getChatHistory(req: Request, res: Response) {
  const page = parseHistoryPage(req.query);
  const parsed = z.uuid().safeParse(req.params.threadId);
  if (!parsed.success) throw new IntegrationError(400, 'invalid_input', 'Invalid thread ID.');
  assertChatStorage();
  const caller = res.locals.caller as Caller;
  const threadId = parsed.data;
  const storedId = storageThreadId(caller.userId, threadId);
  const memory = await agent.getMemory();
  if (!memory) throw new Error('Chat memory is not available.');
  if (!(memory instanceof ChatMemory)) throw new Error('Chat memory is not available.');
  const thread = await memory.getThreadById({ threadId: storedId, resourceId: caller.userId });
  if (!thread || thread.resourceId !== caller.userId) throw new IntegrationError(404, 'chat_not_found', 'Conversation not found.');
  const binding = parseHistoryBinding(thread.metadata, caller.userId);
  const result = await memory.recall({ ...page, threadId: storedId, resourceId: caller.userId, hideSignals: true, orderBy: { field: 'createdAt', direction: 'ASC' } });
  const pending = await recoverChatDecision();
  const current = await memory.getThreadById({ threadId: storedId, resourceId: caller.userId });
  if (!current || current.resourceId !== caller.userId) throw historyChanged();
  const currentBinding = parseHistoryBinding(current.metadata, caller.userId);
  // An owned transcript stays readable if its first mailbox is attached during this read.
  if (binding.mailboxScope) {
    if (binding.gmailConnectionIds.length !== currentBinding.gmailConnectionIds.length) throw historyChanged();
    assertBindingAuthorized(currentBinding, binding);
  }
  res.json({ thread: { ...threadDisplay(current, caller.userId), threadId, canResume: true },
    messages: result.messages.filter(m => m.resourceId === caller.userId && m.threadId === storedId).map(messageDisplay).filter(m => m !== null),
    pending, page: result.page, perPage: result.perPage, total: result.total, hasMore: result.hasMore });
}
