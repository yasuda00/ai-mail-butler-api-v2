import { Router, json, raw } from 'express';
import type { ErrorRequestHandler, Express, Request, Response } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { z } from 'zod';
import { auth } from '../models/auth.ts';
import { IntegrationError } from '../integrations/errors.ts';
import { connect, disconnect, finishLink, gmailAccountId, gmailAccounts, gmailStatus, mailbox } from '../integrations/gmail-connection.ts';
import { bounded, operations, parseOperation } from '../integrations/mailbox-operations.ts';
import { supportsOperation } from '../integrations/composio-gmail.ts';
import { assertApprovingSession, clearReviews, decide, propose } from '../integrations/mailbox-review.ts';
import type { Caller } from '../integrations/mailbox-review.ts';
import { keyStatus, listModels, removeKey, saveKey, selectModel } from '../integrations/openrouter.ts';
import { openRouterKeySchema } from '../integrations/openrouter-input.ts';
import { geminiKeySchema, geminiStatus, removeGeminiKey, saveGeminiKey } from '../integrations/gemini.ts';
import { clearChatReviews, resumeChat, streamChat } from './chat.ts';
import { deleteChatThread, getChatHistory, listChatThreads } from './chat-history.ts';
import { attachmentMaxBytes, attachmentManifests, stageAttachment, deleteAttachment } from '../integrations/attachments.ts';

const secret = z.strictObject({ key: openRouterKeySchema });
const selection = z.strictObject({ model: z.string().min(1).max(180), endpoint: z.string().min(1).max(180) });
const decision = z.strictObject({ approve: z.boolean() });
const direct = z.strictObject({ name: z.string().max(80), args: z.record(z.string(), z.unknown()), accountId: gmailAccountId.optional() });
const gmailCallback = z.strictObject({ session_uri: z.string().min(1).max(4096) });
function requireData<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new IntegrationError(400, 'invalid_input', 'Invalid request fields.');
  return result.data;
}
const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  if (req.path === '/gmail/callback') {
    console.warn('[gmail.callback]', error instanceof IntegrationError ? error.code : 'link_failed');
  }
  if (error instanceof IntegrationError) {

    res.status(error.status).json({ code: error.code, error: error.message });
    return;
  }
  const status = error?.status === 413 ? 413 : error?.status === 400 ? 400 : 502;
  const message = status === 413 ? 'Request body exceeds the allowed size.'
    : status === 400 ? 'Invalid request body.'
    : 'Mail Butler could not complete the request. Check provider and app settings.';
  res.status(status).json({ code: 'request_failed', error: message });
};

export function mountIntegrationRoutes(app: Express, origin: string) {
  const api = Router();
  api.use(async (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    const mutation = !['GET', 'HEAD'].includes(req.method);
    if ((mutation && req.headers.origin !== origin) || (req.headers.origin !== undefined && req.headers.origin !== origin)) {
      throw new IntegrationError(403, 'origin_not_allowed', 'Origin not allowed.');
    }
    if (mutation && req.method !== 'DELETE' && !(req.method === 'POST' && req.path === '/attachments') && !req.is('application/json')) throw new IntegrationError(415, 'json_required', 'Expected JSON.');
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers), asResponse: true });
    for (const cookie of session.headers.getSetCookie()) res.append('Set-Cookie', cookie);
    if (session.status === 401) throw new IntegrationError(401, 'not_signed_in', 'Sign in first.');
    if (!session.ok) throw new Error('Session not available');
    const data = await session.json() as typeof auth.$Infer.Session | null;
    if (!data) throw new IntegrationError(401, 'not_signed_in', 'Sign in first.');
    res.locals.caller = { userId: data.user.id, sessionId: data.session.id } satisfies Caller;
    next();
  });
  api.post('/attachments', raw({ type: () => true, limit: attachmentMaxBytes(), inflate: false }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new IntegrationError(400, 'attachment_body', 'Send raw file bytes.');
    const fileName = requireData(z.string().min(1).max(540), req.headers['x-file-name']);
    let decoded: string;
    try { decoded = decodeURIComponent(fileName); } catch { throw new IntegrationError(400, 'attachment_filename', 'Invalid encoded filename.'); }
    const mimeType = requireData(z.string().min(1).max(180), req.headers['content-type']).split(';')[0]!.trim().toLowerCase();
    const attachment = await stageAttachment((res.locals.caller as Caller).userId, req.body, decoded, mimeType);
    res.status(201).json(attachment);
  });
  api.use(json({ limit: '64kb' }));
  const send = (fn: (caller: Caller, req: Request) => unknown) => async (req: Request, res: Response) => {
    res.json(await fn(res.locals.caller as Caller, req));
  };
  api.get('/attachments/:id', send((c, req) => attachmentManifests(c.userId, [requireData(z.uuid(), req.params.id)])[0]));
  api.delete('/attachments/:id', send((c, req) => deleteAttachment(c.userId, requireData(z.uuid(), req.params.id))));
  api.get('/openrouter', send(c => keyStatus(c.userId)));
  api.put('/openrouter/key', send((c, req) => saveKey(c.userId, requireData(secret, req.body).key)));
  api.delete('/openrouter/key', send(c => removeKey(c.userId)));
  api.get('/gemini', send(c => geminiStatus(c.userId)));
  api.put('/gemini/key', send((c, req) => saveGeminiKey(c.userId, requireData(z.strictObject({ key: geminiKeySchema }), req.body).key)));
  api.delete('/gemini/key', send(c => removeGeminiKey(c.userId)));
  api.post('/chat', streamChat);
  api.post('/chat/resume', resumeChat);
  api.get('/chat/threads', listChatThreads);
  api.get('/chat/threads/:threadId', getChatHistory);
  api.delete('/chat/threads/:threadId', deleteChatThread);
  api.get('/openrouter/models', send(c => listModels(c.userId)));
  api.put('/openrouter/model', send((c, req) => {
    const { model, endpoint } = requireData(selection, req.body);
    return selectModel(c.userId, model, endpoint);
  }));
  api.get('/gmail', send(c => gmailStatus(c.userId)));
  api.get('/gmail/accounts', send(c => gmailAccounts(c.userId)));
  api.post('/gmail/connect', send(c => connect(c.userId, c.sessionId)));
  api.post('/gmail/callback', send(async (c, req) => {
    await finishLink(c.userId, c.sessionId, requireData(gmailCallback, req.body).session_uri);
    return { linked: true };
  }));
  const removeGmail = (c: Caller, target?: string | null) => disconnect(c.userId, accountId => {
    clearChatReviews(c.userId, accountId);
    clearReviews(c.userId, accountId);
  }, target);
  api.delete('/gmail', send(c => removeGmail(c)));
  api.delete('/gmail/accounts/:accountId', send((c, req) => removeGmail(c, requireData(gmailAccountId, req.params.accountId))));
  api.delete('/gmail/connect', send(c => removeGmail(c, null)));
  api.get('/gmail/operations', send(() => Object.entries(operations).filter(([name]) => name !== 'analyze_attachment' && supportsOperation(name)).map(([name, op]) => ({ name, description: op.description, write: op.write, schema: z.toJSONSchema(op.schema, { io: 'input' }) }))));
  api.post('/gmail/operations', send(async (c, req) => {
    const input = requireData(direct, req.body);
    const { name, args, operation } = parseOperation(input.name, input.args);
    if (name === 'analyze_attachment') throw new IntegrationError(400, 'attachment_chat_consent_required', 'Ask in chat to analyze an attachment from a verified Gmail mailbox. Download remains available separately.');
    if (!supportsOperation(name)) throw new IntegrationError(400, 'gmail_action_unsupported', 'This Gmail operation is not supported.');
    const account = await mailbox(c.userId, input.accountId);
    if (operation.write) return { text: 'Review the operation before proceeding. Nothing was changed.', review: await propose(c, account, name, args) };
    const assertCurrent = name === 'download_attachment' ? () => assertApprovingSession(c, account.accountId) : undefined;
    const data = await account.execute(name, args, assertCurrent);
    await assertCurrent?.();
    return { text: 'Gmail returned the following result.', data: assertCurrent ? data : bounded(data) };
  }));
  api.post('/gmail/reviews/:id', send((c, req) => decide(c, requireData(z.uuid(), req.params.id), requireData(decision, req.body).approve)));
  api.use(errorHandler);
  app.use('/api/mail-butler', api);
}
