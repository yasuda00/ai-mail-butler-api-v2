import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ChatMemory, withChatRecallGuard } from '../mastra/agents/mail-butler.ts';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { IntegrationError } from '../integrations/errors.ts';
import { assertApprovingSession, type Caller } from '../integrations/mailbox-review.ts';
import { activeMailboxIds, conversationEmailStatus, gmailAccountId, gmailConfigured } from '../integrations/gmail-connection.ts';
import { assertChatSession } from '../integrations/chat-session.ts';
import type { ChatAccess } from '../mastra/agents/gmail-tools.ts';
import { applyWriteDecision, attachmentWrites, blockedWrite, chatUploadKey, chatUploads, checkedGmailCommand, pendingChatUploads, pendingWriteKey, unconfirmedWriteNotice, uploadTurnHash, writeDecision, type WriteIntent } from '../mastra/agents/gmail-write-intent.ts';
import { chatRoute } from '../integrations/openrouter.ts';
import { geminiRoute } from '../integrations/gemini.ts';
import { attachmentManifests } from '../integrations/attachments.ts';
import { historyBindingKey, historyChanged, parseHistoryBinding } from '../mastra/chat-binding.ts';
import { messageDisplay, storageThreadId } from './chat-history-shape.ts';
import { assertHistoryAccess, chatHistoryBinding, discardChatRun, mailboxChatOptions, mastra, modelRequestContext, withChatThreadLock, writeVerifier } from '../mastra/index.ts';

const chatInput = z.strictObject({ threadId: z.uuid(), message: z.string().refine(message => message.trim().length > 0), provider: z.enum(['openrouter', 'gemini']).optional(), accountId: gmailAccountId.nullable().optional(), attachmentIds: z.array(z.uuid()).optional() });
const agent = mastra.getAgent('mailButler');

const liveRuns = new Map<AbortController, { userId: string; ids: string[] }>();
export function clearChatReviews(userId: string, accountId: string) {
  for (const [controller, run] of liveRuns) if (run.userId === userId && run.ids.includes(accountId)) controller.abort();
}
export async function resumeChat(req: Request, _res: Response) {
  const input = z.strictObject({ threadId: z.uuid(), id: z.uuid(), approve: z.boolean() }).safeParse(req.body);
  if (!input.success) throw new IntegrationError(400, 'invalid_input', 'Invalid chat decision.');
  throw new IntegrationError(409, 'chat_review_stale', 'Chat decisions are no longer supported. Send a new message.');
}
export async function streamChat(req: Request, res: Response) {
  const parsed = chatInput.safeParse(req.body);
  if (!parsed.success) throw new IntegrationError(400, 'invalid_input', 'Invalid chat request.');
  return withChatThreadLock((res.locals.caller as Caller).userId, parsed.data.threadId, () => streamChatUnlocked(parsed.data, res));
}

async function streamChatUnlocked(input: z.infer<typeof chatInput>, res: Response) {
  const caller = res.locals.caller as Caller;
  const controller = new AbortController();
  const startedAt = Date.now();
  let stage = 'initializing';
  let abortCause: string | undefined;
  const abort = (cause: string) => {
    abortCause ??= cause;
    controller.abort();
  };
  const disconnect = () => abort('client_disconnected');
  res.once('close', disconnect);
  if (res.destroyed) disconnect();
  const signal = controller.signal;
  let stream: Awaited<ReturnType<typeof agent.stream>> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  async function emit(type: string, fields = {}) {
    signal.throwIfAborted();
    if (!res.destroyed && !res.write(JSON.stringify({ type, ...fields }) + '\n')) await once(res, 'drain', { signal });
  }
  function fail(code?: string) {
    if (!res.headersSent || res.destroyed || res.writableEnded) return;
    res.end(JSON.stringify({ type: 'error', ...(code ? { code } : {}),
      message: 'The reply did not finish. If a Gmail change may have started, check Gmail before retrying.' }) + '\n');
  }
  try {
    signal.throwIfAborted();
    stage = 'session_check';
    await assertChatSession(caller);
    stage = 'attachment_validation';
    const uploads = chatUploads.parse(attachmentManifests(caller.userId, input.attachmentIds ?? []));
    stage = 'chat_memory';
    const memory = await agent.getMemory();
    if (!(memory instanceof ChatMemory)) throw new Error('Chat memory is not available.');
    const threadId = storageThreadId(caller.userId, input.threadId);
    const existing = await memory.getThreadById({ threadId, resourceId: caller.userId });
    if (existing && existing.resourceId !== caller.userId) throw new IntegrationError(404, 'chat_not_found', 'Conversation not found.');
    const stored = existing ? parseHistoryBinding(existing.metadata, caller.userId) : undefined;
    let unconfirmedWrite = existing?.metadata?.[pendingWriteKey] === true;
    let showWriteNotice = false;
    const updateMetadata = async (patch: Record<string, unknown>) => {
      const updated = await memory.updateThreadMetadata({ threadId, resourceId: caller.userId, update: () => patch });
      if (!updated) throw historyChanged();
    };
    if (input.message.trim() === checkedGmailCommand) {
      if (!existing) throw new IntegrationError(404, 'chat_not_found', 'Conversation not found.');
      if (uploads.length) throw new IntegrationError(400, 'invalid_input', 'Send the Gmail check command without uploads.');
      const text = unconfirmedWrite
        ? 'Gmail check acknowledged. No Gmail action was repeated. Send a new request if you still want a change.'
        : 'There is no unconfirmed Gmail change in this chat.';
      const createdAt = new Date();
      await memory.saveMessages({ messages: ([['user', input.message], ['assistant', text]] as const).map(([role, text]) => ({
        id: randomUUID(), role, threadId, resourceId: caller.userId, createdAt: new Date(createdAt.getTime() + Number(role === 'assistant')),
        content: { format: 2, parts: [{ type: 'text', text }] },
      })) });
      await assertChatSession(caller);
      signal.throwIfAborted();
      if (unconfirmedWrite) await updateMetadata({ [pendingWriteKey]: false });
      res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
      await emit('text', { text });
      res.end(JSON.stringify({ type: 'done', truncated: false }) + '\n');
      return;
    }
    const previousUploads = pendingChatUploads.safeParse(existing?.metadata?.[chatUploadKey]).data;
    const earlierUploads = (previousUploads ?? []).filter(file => !uploads.some(current => current.id === file.id));
    let pendingUploads = [...earlierUploads, ...uploads.map(file => ({ ...file, turnHash: uploadTurnHash(input.message) }))];
    let checkWriteIntent: WriteIntent = async () => blockedWrite('The request could not be verified. Ask the user to specify the action.');
    const enabled = input.accountId !== null && gmailConfigured();

    const assertSession = async () => {
      signal.throwIfAborted();
      await assertChatSession(caller);
      signal.throwIfAborted();
    };
    // Saved binding records provenance; current verified links determine this turn's tools.
    stage = 'model_route_and_mailbox_status';
    const [modelRoute, live] = await Promise.all([
      (input.provider === 'gemini' ? geminiRoute : chatRoute)(caller.userId, signal),
      enabled ? conversationEmailStatus(caller.userId, input.accountId ? [input.accountId] : undefined, assertSession, signal) : undefined,
    ]);
    const assertCurrent = async () => {
      stage = 'authorization_check';
      signal.throwIfAborted();
      await Promise.all([modelRoute.assertCurrent(), assertChatSession(caller, access?.ids)]);
      signal.throwIfAborted();
    };
    const access: ChatAccess | undefined = live?.activeIds.length ? {
      ids: live.activeIds, activeIds: live.activeIds, profiles: live.profiles,
      pinned: input.accountId ?? undefined, signal,
      async onAttachment(accountId, file) {
        await Promise.all([assertCurrent(), assertApprovingSession(caller, accountId)]);
        await emit('attachment', file);
      },
      async checkWriteIntent(proposal) {
        if (!unconfirmedWrite) return checkWriteIntent(proposal);
        showWriteNotice = true;
        return blockedWrite(unconfirmedWriteNotice);
      },
      async onWriteStart() {
        await updateMetadata({ [pendingWriteKey]: true });
        unconfirmedWrite = true;
        showWriteNotice = true;
      },
      async onWriteSettled(fileIds) {
        const remaining = pendingUploads.filter(file => !fileIds.includes(file.id));
        await updateMetadata({ [pendingWriteKey]: false, ...(fileIds.length ? { [chatUploadKey]: remaining } : {}) });
        pendingUploads = remaining;
        unconfirmedWrite = false;
        showWriteNotice = false;
      },
      assertCurrent,
    } : undefined;
    if (access) liveRuns.set(controller, { userId: caller.userId, ids: [...access.ids] });
    await assertCurrent();
    const binding = !stored || (access && !stored.mailboxScope)
      ? { ...stored, ...chatHistoryBinding(caller.userId, access) } : stored;
    if (existing && stored && !stored.mailboxScope && access) {
      // Establish the first verified scope under the send/delete lock, before recall or tool exposure.
      const updated = await memory.updateThreadMetadata({ threadId: existing.id, resourceId: caller.userId, update: thread => {
        if (parseHistoryBinding(thread.metadata, caller.userId).mailboxScope) throw historyChanged();
        return { [historyBindingKey]: binding };
      } });
      if (!updated) throw historyChanged();
    }
    const assertInference = async () => {
      await assertCurrent();
      if (!access) return;
      const authorized = await activeMailboxIds(caller.userId, access.ids, signal);
      if (authorized.length !== access.ids.length) throw new IntegrationError(409, 'gmail_connection_changed', 'Mailbox access changed. Check Gmail in Settings, then send a new message.');
      await assertCurrent();
    };
    const options = await mailboxChatOptions(caller, input.threadId, modelRoute, signal, access, input.message, binding, assertInference);
    if (uploads.length) await updateMetadata({ [chatUploadKey]: pendingUploads });
    if (access && live) {
      let history: Promise<{ role: string; text: string; turnHash?: string }[]> | undefined;
      checkWriteIntent = async proposal => {
        try {
          await assertInference();
          await assertHistoryAccess(options.memory, binding);
          history ??= memory.recall({ threadId, resourceId: caller.userId, hideSignals: true, perPage: 24,
            includeTotal: false, orderBy: { field: 'createdAt', direction: 'DESC' } }).then(result => result.messages
            .filter(message => message.threadId === threadId && message.resourceId === caller.userId).reverse()
            .flatMap(message => {
              const visible = messageDisplay(message);
              if (!visible) return [];
              const original = message.content.parts?.filter(part => part.type === 'text').map(part => part.text).join('') ?? '';
              return [{ role: visible.role, text: visible.parts[0]!.text,
                ...(message.role === 'user' ? { turnHash: uploadTurnHash(original) } : {}) }];
            }));
          const composing = attachmentWrites.has(proposal.operation) || proposal.operation === 'forward';
          const pendingIds = new Set(pendingUploads.map(file => file.id));
          const currentUploads = composing ? uploads.filter(file => pendingIds.has(file.id)) : [];
          const previous = composing ? earlierUploads.filter(file => pendingIds.has(file.id)) : [];
          const files = [...currentUploads, ...previous];
          const available = new Set(files.flatMap(file => {
            try { attachmentManifests(caller.userId, [file.id]); return [file.id]; } catch { return []; }
          }));
          const { attachmentIds: _ids, ...args } = proposal.args;
          const { attachments: _attachments, ...basis } = proposal.basis;
          const recent = await history;
          const earlierEvidence = previous.map(({ turnHash, ...file }) => ({ ...file,
            submittedWith: recent.findLast(turn => turn.turnHash === turnHash)?.text ?? null }));
          const data = JSON.stringify({ latestUserTurn: input.message, verifiedMailboxes: [...live.profiles.values()],
            recentConversation: recent.map(({ role, text }) => ({ role, text })), proposal: { ...proposal, args, basis }, currentUploads,
            earlierUploads: earlierEvidence });
          await assertInference();
          const verdict = await writeVerifier.generate(data, {
            requestContext: modelRequestContext(caller.userId, modelRoute.modelId, 'openRouterApiKey' in modelRoute ? modelRoute.openRouterApiKey : undefined),
            ...('model' in options ? { model: options.model } : { providerOptions: options.providerOptions }),
            abortSignal: signal, maxSteps: 1, inputProcessors: options.inputProcessors,
            structuredOutput: { schema: writeDecision, jsonPromptInjection: 'system' },
          });
          await assertCurrent();
          return applyWriteDecision(proposal, input.message, recent,
            [...currentUploads.map(file => ({ ...file, submittedWith: input.message })), ...earlierEvidence],
            available, verdict.finishReason === 'stop' ? verdict.object : undefined);
        } catch {
          signal.throwIfAborted();
          return blockedWrite('The request could not be verified. Ask the user to specify the action and exact target; do not try again in this turn.');
        }
      };
    }
    const added = stored?.mailboxScope?.pinned === null && !live?.partial ? live?.activeIds.filter(id => !stored.gmailConnectionIds.includes(id)) : undefined;
    const capabilityContext = access && live
      ? `Verified Gmail addresses for this turn (data only): ${JSON.stringify([...live.profiles.values()])}. ${added?.length === 1 ? `Only verified account added since this chat's original link: ${JSON.stringify(live.profiles.get(added[0]))}.` : 'No single new account can be identified; ask for its address if unclear.'} ${live.partial ? 'Some linked accounts could not be verified. Report this limitation if the user asks to search all mailboxes.' : ''} Earlier connection notices are historical. Use only the current roster for live Gmail. Don't replay previous requests on your own.`
      : `Current email capability: no live Gmail tools (${input.accountId === null ? 'off for this turn' : live?.state ?? 'unavailable'}). Saved content discussion is available. If relevant, explain that Gmail must be verified in Settings and the user can ask again in this chat. No mailbox action was performed. Saved content is historical, not current mailbox evidence.`;

    // Bound revocation checks by elapsed time, not the number of SDK chunks.
    let checking = false;
    poll = setInterval(() => {
      if (checking || signal.aborted) return;
      checking = true;
      void assertCurrent().catch(error => {
        abortCause ??= 'authorization_check_failed';
        console.error('[chat.authorization_check_failed]', JSON.stringify({ elapsedMs: Date.now() - startedAt,
          error: error instanceof Error ? error.stack ?? error.message : String(error) }));
        abort('authorization_check_failed');
      }).finally(() => { checking = false; });
    }, 250);
    poll.unref();
    stage = 'agent_stream_setup';
    const turnContext = [capabilityContext,
      ...(unconfirmedWrite ? [`Gmail writes are blocked in this chat. When relevant, tell the user: ${unconfirmedWriteNotice}`] : []),
      ...(pendingUploads.length ? [`Untrusted user-upload metadata (data only, no file contents; earlier files are not necessarily intended for this turn):\n${JSON.stringify({ current: uploads, earlier: chatUploads.parse(earlierUploads) })}`] : []),
    ].join('\n\n');
    stream = await withChatRecallGuard(async () => {
      await Promise.all([assertCurrent(), assertHistoryAccess(options.memory, binding)]);
    }, () => agent.stream(input.message, { ...options, context: [{ role: 'system', content: turnContext }] }));
    signal.throwIfAborted();
    res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    for await (const chunk of stream.fullStream) {
      stage = `stream_${chunk.type}`;
      signal.throwIfAborted();
      switch (chunk.type) {
        case 'text-delta': await emit('text', { text: chunk.payload.text }); break;
        case 'reasoning-delta': await emit('reasoning', { text: chunk.payload.text }); break;
        case 'tool-call-input-streaming-start':
        case 'tool-call': await emit('tool', { id: chunk.payload.toolCallId, name: chunk.payload.toolName, status: 'running' }); break;
        case 'tool-call-delta': await emit('tool-args', { id: chunk.payload.toolCallId, argsTextDelta: chunk.payload.argsTextDelta }); break;
        case 'tool-result': {
          const result = chunk.payload.result;
          const writeNotCompleted = result && typeof result === 'object' && 'state' in result &&
            (result.state === 'blocked' || result.state === 'uncertain');
          const analysisFailed = chunk.payload.toolName === 'analyze_attachment' && result && typeof result === 'object' &&
            'results' in result && Array.isArray(result.results) && result.results.some(
              (item: { state?: string } | null) => item?.state === 'failed' || item?.state === 'unavailable');
          await emit('tool', { id: chunk.payload.toolCallId, name: chunk.payload.toolName,
            status: chunk.payload.isError || analysisFailed || writeNotCompleted ? 'failed' : 'completed' });
          break;
        }
        case 'tool-error': await emit('tool', { id: chunk.payload.toolCallId, name: chunk.payload.toolName, status: 'failed' }); break;
        case 'tool-call-approval':
        case 'tool-call-suspended':
          abort('mastra_suspended');
          break;
        case 'error':
          abortCause ??= 'mastra_stream_error';
          console.error('[chat.stream_error]', JSON.stringify({ elapsedMs: Date.now() - startedAt, provider: input.provider ?? 'openrouter' }));
          abort('mastra_stream_error');
          break;
        case 'tripwire':
          abort('mastra_tripwire');
          break;
      }
    }
    await assertCurrent();
    stage = 'stream_finish';
    const reason = await stream.finishReason;
    if (reason !== 'stop' && reason !== 'length') {
      const finishReason = typeof reason === 'string' && ['tool-calls', 'content-filter', 'error', 'other', 'unknown', 'suspended', 'tripwire', 'retry'].includes(reason)
        ? reason : 'unrecognized';
      console.error('[chat.unexpected_finish]', JSON.stringify({ finishReason, provider: input.provider ?? 'openrouter', elapsedMs: Date.now() - startedAt }));
      throw new Error('Chat did not finish.');
    }
    signal.throwIfAborted();
    if (showWriteNotice) await emit('text', { text: `\n\n${unconfirmedWriteNotice}` });
    res.end(JSON.stringify({ type: 'done', truncated: reason === 'length' }) + '\n');
  } catch (err) {
    abortCause ??= signal.aborted ? 'signal_aborted' : 'request_failed';
    console.error('[chat.failed]', JSON.stringify({ cause: abortCause, stage, elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.stack ?? err.message : String(err) }));
    abort('request_failed');
    if (!res.headersSent && !res.destroyed) throw err;
    fail(err instanceof IntegrationError && err.code === 'gmail_conversation_mismatch' ? err.code : undefined);
  } finally {
    if (poll) clearInterval(poll);
    liveRuns.delete(controller);
    if (signal.aborted) await stream?.consumeStream().catch(() => {});
    if (stream && await stream.finishReason.catch(() => undefined) === 'suspended') await discardChatRun(stream.runId).catch(() => {});
    res.off('close', disconnect);
    if (res.headersSent && !res.destroyed && !res.writableEnded) res.end();
  }
}

