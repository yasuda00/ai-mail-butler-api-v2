import { Mastra } from '@mastra/core';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore, TABLE_THREADS } from '@mastra/core/storage';
import { PostgresStore } from '@mastra/pg';
import { IntegrationError } from '../integrations/errors.ts';
import type { chatRoute } from '../integrations/openrouter.ts';
import { geminiBaseUrl, type geminiRoute } from '../integrations/gemini.ts';
import type { Caller } from '../integrations/mailbox-review.ts';
import { gmailWriteVerifier, mailButler, setRouteKey, withChatRecallGuard, type OpenRouterRequestContext } from './agents/mail-butler.ts';
import { grantGmailTools, type ChatAccess } from './agents/gmail-tools.ts';
import { publicThreadKey, storageThreadId } from '../routes/chat-history-shape.ts';
import { assertBindingAuthorized, historyBindingKey, historyChanged, parseHistoryBinding, type ChatHistoryBinding } from './chat-binding.ts';
import { firstTitleMessageKey, titleMessage } from './chat-title.ts';

const databaseUrl = process.env.MASTRA_DATABASE_URL?.trim();
const schemaName = 'mail_butler_mastra';
const storage = databaseUrl ? new PostgresStore({
  id: 'mail-butler-storage',
  connectionString: databaseUrl,
  schemaName,
  max: 5,
}) : new InMemoryStore({ id: 'mail-butler-dev' });

export const mastra = new Mastra({
  agents: { mailButler },
  storage,
  logger: false,

});

// The verifier has no access to chat storage or Gmail tools.
const verifierMastra = new Mastra({ agents: { gmailWriteVerifier }, logger: false });
export const writeVerifier = verifierMastra.getAgent('gmailWriteVerifier');

export function modelRequestContext(userId: string, modelId: string, key?: string) {
  const requestContext = new RequestContext<OpenRouterRequestContext>();
  requestContext.set('userId', userId);
  requestContext.set('modelId', modelId);
  if (key !== undefined) setRouteKey(requestContext, key);
  return requestContext;
}

// Server only: pass a verified caller and server-resolved model credentials.
function chatOptions(
  { userId }: Caller,
  { threadId, modelId, openRouterApiKey }: { threadId: string; modelId: string; openRouterApiKey?: string },
) {
  assertChatStorage();
  if (!userId.trim() || !threadId.trim()) throw new Error('Chat requires a user and thread ID.');
  const storedId = storageThreadId(userId, threadId);
  return {
    requestContext: modelRequestContext(userId, modelId, openRouterApiKey),
    memory: { thread: storedId, resource: userId },
  };
}

export function assertChatStorage() {
  if (!databaseUrl) throw new IntegrationError(503, 'chat_storage_required', 'Persistent chat storage is not configured.');
}

// Session locks also fence runs and deletion across API workers.
let threadLockClients = 0;
export async function withChatThreadLock<T>(userId: string, threadId: string, run: () => Promise<T>): Promise<T> {
  assertChatStorage();
  if (!(storage instanceof PostgresStore)) throw new Error('Persistent chat storage is not available.');
  // Keep a pool connection free for the memory queries made while locks are held.
  if (threadLockClients >= storage.pool.options.max! - 1) throw new IntegrationError(409, 'chat_busy', 'Chat is busy. Try again shortly.');
  threadLockClients++;
  const client = await storage.pool.connect().catch(error => { threadLockClients--; throw error; });
  const key = storageThreadId(userId, threadId);
  let locked = false;
  let discard = false;
  try {
    const result = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
    locked = result.rows[0]?.locked === true;
    if (!locked) throw new IntegrationError(409, 'chat_busy', 'Wait for the current reply or deletion to finish.');
    return await run();
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
    } catch (error) { discard = true; throw error; }
    finally { client.release(discard); threadLockClients--; }
  }
}

export async function chatWithMailButler(caller: Caller, input: Parameters<typeof chatOptions>[1] & { message: string }) {
  return withChatThreadLock(caller.userId, input.threadId, () => chatWithMailButlerUnlocked(caller, input));
}

async function chatWithMailButlerUnlocked(caller: Caller, input: Parameters<typeof chatOptions>[1] & { message: string }) {
  const { assertChatSession } = await import('../integrations/chat-session.ts');
  await assertChatSession(caller);
  const options = chatOptions(caller, input);
  const binding = chatHistoryBinding(caller.userId);
  await assertHistoryAccess(options.memory, binding, true, { [publicThreadKey]: input.threadId });
  const assertCurrent = async () => { await assertChatSession(caller); await assertHistoryAccess(options.memory, binding); };
  return withChatRecallGuard(assertCurrent, () => mailButler.generate(input.message, { ...options, inputProcessors: [historyGuard(options.memory, binding, assertCurrent)] }));
}

export async function assertHistoryAccess({ thread, resource }: { thread: string; resource: string }, binding: ChatHistoryBinding, prepare = false, metadata: Record<string, unknown> = {}) {
  await storage.init();
  const store = await storage.getStore('memory');
  if (!store) throw new Error('Chat memory is not available.');
  if (prepare) {
    if (!(storage instanceof PostgresStore)) throw new Error('Persistent chat storage is not available.');
    // saveThread upserts metadata, which could overwrite a concurrent request's binding.
    await storage.pool.query(`INSERT INTO "${schemaName}"."${TABLE_THREADS}"
      (id, "resourceId", title, metadata, "createdAt", "createdAtZ", "updatedAt", "updatedAtZ")
      VALUES ($1, $2, '', $3, now(), now(), now(), now()) ON CONFLICT (id) DO NOTHING`,
    [thread, resource, JSON.stringify({ ...metadata, [historyBindingKey]: binding })]);
  }
  const record = await store.getThreadById({ threadId: thread, resourceId: resource });
  if (!record || record.resourceId !== resource) throw historyChanged();
  const stored = parseHistoryBinding(record.metadata, resource);
  assertBindingAuthorized(stored, binding);
  return stored;
}

function historyGuard(memory: { thread: string; resource: string }, binding: ChatHistoryBinding, assertCurrent?: () => Promise<void>) {
  return {
    id: 'current-openrouter-route',
    async processLLMRequest({ abort }: { abort: (reason: string) => never }) {
      try {
        await assertHistoryAccess(memory, binding);
        await assertCurrent?.();
      } catch { abort('Chat access changed.'); }
      return {};
    },
  };
}

export function chatHistoryBinding(userId: string, access?: Pick<ChatAccess, 'ids' | 'pinned'>): ChatHistoryBinding {
  return { userId, gmailConnectionIds: access ? [...access.ids] : [],
    mailboxScope: access ? { pinned: access.pinned ?? null } : null };
}

export async function mailboxChatOptions(caller: Caller, threadId: string, route: Awaited<ReturnType<typeof chatRoute | typeof geminiRoute>>, abortSignal: AbortSignal, access?: ChatAccess, firstMessage?: string, historyBinding?: ChatHistoryBinding, assertInference?: () => Promise<void>) {
  const { requestContext, memory } = chatOptions(caller, { threadId, ...route });
  const binding = historyBinding ?? chatHistoryBinding(caller.userId, access);
  await assertHistoryAccess(memory, binding, true, {
    [publicThreadKey]: threadId,

    ...(firstMessage === undefined ? {} : { [firstTitleMessageKey]: titleMessage(firstMessage) }),
  });

  await access?.assertCurrent();
  if (access) grantGmailTools(requestContext, caller, access);
  return {
    requestContext,
    // Resource-wide preferences are readable here, but Gmail content must not enter them.
    // Saved-content-only and general runs must not inherit the agent's writable resource memory.
    memory: { ...memory, options: { workingMemory: { enabled: Boolean(access), agentManaged: false } } },
    abortSignal,
    ...('credential' in route ? {
      model: createGoogleGenerativeAI({ apiKey: route.credential, baseURL: geminiBaseUrl,
        fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }) })(route.modelId),
    } : { providerOptions: { openrouter: { provider: {
      only: [route.endpoint], allow_fallbacks: false, require_parameters: true, data_collection: 'deny', zdr: true,
    } } } }),
    inputProcessors: [historyGuard(memory, binding, assertInference ?? access?.assertCurrent ?? route.assertCurrent)],
  };
}

export async function discardChatRun(runId: string) {
  mailButler.abortRunStream(runId);
  const store = await storage.getStore('workflows');
  if (!store) throw new Error('Chat workflow storage is not available.');
  // Snapshot names used by the pinned Mastra agent.
  for (const workflowName of ['agentic-loop', 'executionWorkflow']) await store.deleteWorkflowRunById({ runId, workflowName });
}
