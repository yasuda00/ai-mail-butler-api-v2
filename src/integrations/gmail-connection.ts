import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { Composio, ComposioToolInputRequiredError, ToolRouterSession } from '@composio/core';
import { prisma } from '../models/prisma.ts';
import { Prisma } from '../generated/prisma/client.ts';
import { IntegrationError, providerHttpStatus } from './errors.ts';
import { gmailCall, gmailData, gmailTools } from './composio-gmail.ts';
import { analyzeAttachment, attachmentFiles } from './attachments.ts';
import { scopedEmailState, type ChatEmailState } from '../mastra/chat-binding.ts';

const connections = prisma.gmailConnection;
const composioBaseUrl = 'https://backend.composio.dev';
const toolkit = 'gmail';
export const localGmailEnabled = () => process.env.MAIL_BUTLER_LOCAL_GMAIL === 'true' && process.env.NODE_ENV !== 'production';
const gmailEnabled = () => process.env.MAIL_BUTLER_GMAIL_ENABLED === 'true' || localGmailEnabled();
export const gmailConfigured = () => Boolean(gmailEnabled() && process.env.COMPOSIO_GMAIL_AUTH_CONFIG_ID?.trim() && process.env.COMPOSIO_API_KEY?.trim());
const providerTimeoutMs = 10_000;
const timeout = (parent?: AbortSignal, ms = providerTimeoutMs) => {
  const deadline = AbortSignal.timeout(ms);
  return { signal: parent ? AbortSignal.any([parent, deadline]) : deadline };
};
const emptyPending = { pendingId: null, pendingState: null, pendingSession: null, pendingExpiresAt: null };
const pendingLink = { accountId: null } as const;
export const gmailAccountId = z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/);
const selectionRequired = () => new IntegrationError(409, 'gmail_account_required', 'Choose a Gmail account explicitly.');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const identity = (userId: string) => `mail-butler:${digest(JSON.stringify([new URL(process.env.BETTER_AUTH_URL!).origin, userId]))}`;

function config() {
  const authConfig = process.env.COMPOSIO_GMAIL_AUTH_CONFIG_ID?.trim();
  const apiKey = process.env.COMPOSIO_API_KEY?.trim();
  if (!gmailEnabled() || !authConfig || !apiKey) throw new IntegrationError(503, 'gmail_unconfigured', 'Enable Gmail and set the Composio project key and Gmail auth config ID.');
  process.env.TELEMETRY_DISABLED = 'true';
  return { client: new Composio({ apiKey, baseURL: composioBaseUrl, dangerouslyAllowAutoUploadDownloadFiles: false }), apiKey, authConfig, toolkit };
}

async function sessionFor(cfg: ReturnType<typeof config>, userId: string, accountId: string, request = timeout()) {
  const session = await cfg.client.sessions.create(identity(userId), {
    toolkits: [cfg.toolkit], authConfigs: { [cfg.toolkit]: cfg.authConfig }, connectedAccounts: { [cfg.toolkit]: [accountId] }, multiAccount: { enable: false },
    tools: { [cfg.toolkit]: [...gmailTools, 'GMAIL_GET_PROFILE'] }, manageConnections: false, sandbox: { enable: false }, instant: false, proxyExecute: false, mcp: false,
  }, request);
  // The create() interface omits the concrete session's request options.
  if (!(session instanceof ToolRouterSession)) throw new IntegrationError(502, 'gmail_session_unavailable', 'Gmail session is unavailable.');
  return session;
}

async function mailboxAddress(cfg: ReturnType<typeof config>, userId: string, accountId: string, signal: AbortSignal, guard?: () => Promise<void>) {
  let stage = 'session_create';
  try {
    const session = await sessionFor(cfg, userId, accountId, { signal });
    signal.throwIfAborted();
    stage = 'tool_execute';
    // This single-account session already pins the verified mailbox.
    await guard?.();
    const result = await session.execute('GMAIL_GET_PROFILE', { user_id: 'me' }, undefined, { signal });
    if (result.resultType !== 'completed' || result.error) {
      console.warn('[gmail.profile]', result.resultType === 'blocked' ? 'tool_blocked' : 'tool_failed');
      return null;
    }
    stage = 'profile_payload';
    const profile = z.email().safeParse(gmailData('profile', result.data).emailAddress);
    if (profile.success) return profile.data;
    console.warn('[gmail.profile]', 'email_missing_or_invalid');
  } catch (error) {
    const status = stage === 'profile_payload' ? undefined : providerHttpStatus(error);
    const detail = error instanceof ComposioToolInputRequiredError ? 'approval_required'
      : status !== undefined ? `HTTP ${status}` : 'failed';
    console.warn('[gmail.profile]', stage, detail);
  }
  return null;
}

async function owned(cfg: ReturnType<typeof config>, userId: string, id: string, request?: { signal: AbortSignal }) {
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await cfg.client.connectedAccounts.list({ userIds: [identity(userId)], toolkitSlugs: [cfg.toolkit], authConfigIds: [cfg.authConfig], accountType: 'PRIVATE', cursor }, request ?? timeout());
    const match = result.items.find(a => a.id === id && a.authConfig.id === cfg.authConfig && a.toolkit.slug.toLowerCase() === cfg.toolkit.toLowerCase());
    if (match) return { status: match.status, disabled: match.isDisabled };
    if (!result.nextCursor) return null;
    cursor = result.nextCursor;
  }
  throw new IntegrationError(503, 'gmail_ownership_unverified', 'Could not verify the connected account.');
}

async function connectionStatus(cfg: ReturnType<typeof config>, row: { userId: string; accountId: string | null; pendingExpiresAt: Date | null; revoking: boolean }, guard?: () => Promise<void>, parent?: AbortSignal) {
  if (row.revoking) return { state: 'disconnect_pending' };
  if (!row.accountId) {
    return { state: row.pendingExpiresAt && row.pendingExpiresAt > new Date() ? 'link_pending' : 'link_expired' };
  }
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  try {
    return await Promise.race([
      verifyMailboxStatus(cfg, row.userId, row.accountId, signal, guard),
      // Also bound the status response while a database check is pending.
      delay(providerTimeoutMs, { state: 'ownership_unverified' }, { signal, ref: false }),
    ]);
  } finally {
    controller.abort();
  }
}

async function verifyMailboxStatus(cfg: ReturnType<typeof config>, userId: string, accountId: string, signal: AbortSignal, guard?: () => Promise<void>) {
  await guard?.();
  const account = await owned(cfg, userId, accountId, { signal }).catch(() => undefined);
  if (account === undefined) return { state: 'ownership_unverified' };
  if (account?.status !== 'ACTIVE' || account.disabled) return { state: 'reconnect_required' };
  const email = await mailboxAddress(cfg, userId, accountId, signal, guard);
  if (signal.aborted) return { state: 'ownership_unverified' };
  if (!await connections.count({ where: { userId, accountId, revoking: false } })) return { state: 'reconnect_required' };
  if (!email) return { state: 'profile_unverified' };
  return { state: 'connected', email };
}

export async function gmailStatus(userId: string) {
  if (!gmailConfigured()) return { state: 'unconfigured' };
  const rows = await connections.findMany({ where: { userId }, take: 2 });
  if (rows.length > 1) throw selectionRequired();
  return rows[0] ? connectionStatus(config(), rows[0]) : { state: 'disconnected' };
}

export async function gmailAccounts(userId: string) {
  if (!gmailConfigured()) return { configured: false, accounts: [], pending: null };
  const cfg = config();
  const rows = await connections.findMany({ where: { userId }, orderBy: { id: 'asc' } });
  const pending = rows.find(row => !row.accountId);
  const accounts = await Promise.all(rows.filter(row => row.accountId !== null).map(async row => ({
    accountId: row.accountId, ...await connectionStatus(cfg, row),
  })));
  return { configured: true, accounts, pending: pending ? (await connectionStatus(cfg, pending)).state : null };
}

export async function conversationEmailStatus(userId: string, scope: string[] | undefined, guard: () => Promise<void>, signal?: AbortSignal): Promise<{
  state: ChatEmailState; activeIds: string[]; profiles: Map<string, string>; partial?: boolean;
}> {
  await guard();
  const profiles = new Map<string, string>();
  try {
    const cfg = config();
    const rows = await connections.findMany({ where: { userId }, orderBy: { accountId: 'asc' } });
    const linked = rows.flatMap(row => row.accountId && !row.revoking ? [row.accountId] : []);
    const ids = scope ?? linked;
    const statuses = await Promise.all(rows.filter(row => !row.accountId || row.revoking || ids.includes(row.accountId)).map(async row => ({
      accountId: row.accountId, ...await connectionStatus(cfg, row, guard, signal),
    })));
    await guard();
    for (const account of statuses) {
      if (account.accountId && account.state === 'connected' && 'email' in account && typeof account.email === 'string') {
        profiles.set(account.accountId, account.email);
      }
    }
    const activeIds = [...profiles.keys()];
    const partial = activeIds.length < ids.length;
    return { state: activeIds.length ? 'available' : scopedEmailState(ids, statuses, true), activeIds, profiles, partial };
  } catch {
    await guard();
    return { state: 'unavailable', activeIds: [], profiles: new Map() };
  }
}

export async function connect(userId: string, sessionId: string) {
  const cfg = config();
  const pendingState = randomUUID();
  const row = await connections.create({ data: { userId, pendingState, pendingSession: sessionId, pendingExpiresAt: new Date(Date.now() + 10 * 60_000) } }).catch(error => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new IntegrationError(409, 'gmail_link_exists', 'Finish or cancel the pending link first.');
    }
    throw error;
  });
  const where = { id: row.id, userId, ...pendingLink, pendingState, revoking: false };
  try {
    const link = await cfg.client.connectedAccounts.link(identity(userId), cfg.authConfig, { allowMultiple: true }, timeout());
    const url = URL.parse(link.redirectUrl ?? '');
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || !['connect.composio.dev', 'link.composio.dev'].includes(url.hostname)) throw new IntegrationError(502, 'gmail_link_invalid', 'Composio did not return a trusted Connect Link.');
    const saved = await connections.updateMany({ where, data: { pendingId: link.id } });
    if (!saved.count) throw new IntegrationError(409, 'gmail_link_cancelled', 'The Gmail link was cancelled.');
    return { url: url.href };
  } catch (error) {
    await connections.deleteMany({ where: { ...where, pendingId: null } });
    throw error;
  }
}

export async function finishLink(userId: string, sessionId: string, sessionUri: string) {
  const cfg = config();
  const where = { userId, pendingSession: sessionId, pendingExpiresAt: { gt: new Date() }, accountId: null, revoking: false };
  const row = await connections.findFirst({ where });
  if (!row?.pendingId) throw new IntegrationError(409, 'gmail_link_expired', 'This Gmail link was not started by your current session or has expired.');
  if (await connections.count({ where: { accountId: row.pendingId } })) {
    throw new IntegrationError(409, 'gmail_already_linked', 'This Gmail connection is already linked. Cancel the pending link.');
  }
  const response = await fetch(`${composioBaseUrl}/api/v3.1/connected_accounts/complete_auth`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey },
    body: JSON.stringify({ session_uri: sessionUri, user_id: identity(userId) }), redirect: 'error', cache: 'no-store', ...timeout(),
  });
  if (!response.ok) {
    await response.body?.cancel();
    console.warn('[gmail.complete_auth] HTTP', response.status);
    throw new IntegrationError(409, 'gmail_link_unverified', 'Composio could not verify this callback. Cancel the link and try again.');
  }
  const completed = z.object({ connected_account_id: z.string(), toolkit_slug: z.string() }).safeParse(await response.json());
  if (!completed.success || completed.data.connected_account_id !== row.pendingId || completed.data.toolkit_slug.toLowerCase() !== cfg.toolkit) {
    throw new IntegrationError(409, 'gmail_link_unverified', 'Composio did not verify the expected Gmail link.');
  }
  const account = await owned(cfg, userId, row.pendingId).catch(() => {
    throw new IntegrationError(502, 'gmail_ownership_unverified', 'Composio activated the connection, but Mail Butler could not verify account ownership.');
  });
  if (account?.status !== 'ACTIVE' || account.disabled) throw new IntegrationError(409, 'gmail_link_inactive', 'Composio has not verified an active Gmail grant.');
  // The verifier token is single-use. Save the verified link before attempting the retryable profile read in gmailStatus.
  await prisma.$transaction(async tx => {
    const result = await tx.gmailConnection.updateMany({ where: { ...where, id: row.id, pendingState: row.pendingState, pendingId: row.pendingId, pendingExpiresAt: { gt: new Date() } }, data: { accountId: row.pendingId, ...emptyPending } });
    if (!result.count) throw new IntegrationError(409, 'gmail_link_expired', 'The Gmail link expired, was cancelled, or was already used.');
  });
}

export async function disconnect(userId: string, invalidateReviews: (accountId: string) => void, target?: string | null) {
  const cfg = config();
  const rows = await connections.findMany({ where: { userId, accountId: target }, take: 2 });
  if (rows.length > 1) throw selectionRequired();
  const row = rows[0];
  if (!row) return { state: 'disconnected' };
  if (row.pendingState && !row.pendingId && row.pendingExpiresAt && row.pendingExpiresAt > new Date()) {
    throw new IntegrationError(409, 'gmail_link_busy', 'Wait for the Connect Link request to finish before cancelling.');
  }
  const accountId = row.accountId ?? row.pendingId;
  const where = { id: row.id, userId, accountId: row.accountId, pendingId: row.pendingId, pendingState: row.pendingState };
  const lock = await connections.updateMany({ where, data: { revoking: true, pendingSession: null } });
  if (!lock.count) throw new IntegrationError(409, 'gmail_connection_changed', 'The connection changed. Reload its status.');
  if (row.accountId) invalidateReviews(row.accountId);
  if (accountId) {
    // Cancelling a link must never revoke an already-linked account.
    if (!row.accountId && await connections.count({ where: { accountId } })) {
      await connections.deleteMany({ where: { ...where, revoking: true } });
      return { state: 'disconnected' };
    }
    const account = await owned(cfg, userId, accountId);
    if (!account) throw new IntegrationError(409, 'gmail_disconnect_unverified', 'Could not find the original Composio connection. Restore the original app origin and project settings, and verify the grant in Google Account settings.');
    if (account.status === 'ACTIVE') {
      try { await cfg.client.connectedAccounts.revoke(accountId, timeout()); } catch {
        throw new IntegrationError(409, 'gmail_revoke_unverified', 'Mailbox access is blocked in the app. Revoke this grant in Google Account settings and retry disconnect.');
      }
      if ((await owned(cfg, userId, accountId))?.status !== 'REVOKED') throw new IntegrationError(409, 'gmail_revoke_unverified', 'Upstream revocation was not verified. Check Google Account settings before retrying.');
    }
    await cfg.client.connectedAccounts.delete(accountId, timeout());
    if (await owned(cfg, userId, accountId)) throw new IntegrationError(409, 'gmail_disconnect_unverified', 'Composio deletion was not verified.');
  }
  await connections.deleteMany({ where: { ...where, revoking: true } });
  return { state: 'disconnected', verifyGoogleRevocation: Boolean(accountId) };
}

export async function mailbox(userId: string, requestedAccountId?: string, guard?: () => Promise<void>, signal?: AbortSignal) {
  await guard?.();
  const cfg = config();
  const rows = await connections.findMany({ where: { userId, accountId: requestedAccountId ?? { not: null } }, take: 2 });
  if (rows.length > 1) throw selectionRequired();
  const row = rows[0];
  const accountId = row?.accountId;
  if (!accountId || row.revoking) throw new IntegrationError(409, 'gmail_connection_required', 'Link an active Gmail mailbox first.');
  const assertOwned = async () => {
    await guard?.();
    const account = await owned(cfg, userId, accountId, signal ? timeout(signal) : undefined);
    if (account?.status !== 'ACTIVE' || account.disabled || !await connections.count({ where: { userId, accountId, revoking: false } })) {
      throw new IntegrationError(409, 'gmail_reconnect_required', 'Mailbox access changed. Check the connection or reconnect.');
    }
  };
  await assertOwned();
  const session = await sessionFor(cfg, userId, accountId, timeout(signal));
  const account = { accountId, assertOwned, async execute(name: string, args: Record<string, unknown>, beforeDispatch?: () => Promise<void>): Promise<Record<string, unknown>> {
    if (name === 'analyze_attachment') return analyzeAttachment(account, args, beforeDispatch, signal);
    const ids = Array.isArray(args.attachmentIds) ? args.attachmentIds as string[] : [];
    let call = gmailCall(name, { ...args, attachmentIds: undefined });
    await assertOwned();
    if (ids.length) {
      const staged = attachmentFiles(userId, ids);
      const attachments = [];
      for (const file of staged) {
        await guard?.();
        attachments.push(await cfg.client.files.upload({ file, toolSlug: call.slug, toolkitSlug: cfg.toolkit }, signal ? { signal } : undefined));
      }
      call = gmailCall(name, { ...args, attachments });
      attachmentFiles(userId, ids);
      await assertOwned();
    }
    await guard?.();
    await beforeDispatch?.();
    const logDownload = name === 'download_attachment';
    const startedAt = Date.now();
    let stage = 'provider_execute';
    let outcome: string | undefined;
    try {
      signal?.throwIfAborted();
      const result = await session.execute(call.slug, call.args, undefined, signal ? { signal } : undefined);
      if (result.resultType !== 'completed' || result.error || !result.logId) {
        outcome = result.resultType === 'blocked' ? 'blocked' : result.resultType !== 'completed' || result.error ? 'tool_failed' : 'missing_log_id';
        throw new IntegrationError(409, 'gmail_result_unverified', 'Gmail did not return a verified result. Check Gmail before retrying any write.');
      }
      stage = 'verify_access';
      await assertOwned();
      stage = 'normalize_download_link';
      const data = gmailData(name, result.data, args);
      if (logDownload) console.info('[attachment.download]', JSON.stringify({ stage: 'link_ready', elapsedMs: Date.now() - startedAt }));
      return data;
    } catch (error) {
      if (logDownload) {
        const code = error instanceof ComposioToolInputRequiredError ? 'gmail_provider_approval_required'
          : error instanceof IntegrationError ? error.code : 'gmail_result_unverified';
        const providerStatus = stage === 'provider_execute' ? providerHttpStatus(error) : undefined;
        console.warn('[attachment.download]', JSON.stringify({ stage, code, outcome, providerStatus, elapsedMs: Date.now() - startedAt }));
      }
      if (error instanceof ComposioToolInputRequiredError) throw new IntegrationError(409, 'gmail_provider_approval_required', 'Provider approval is required. This adapter cannot forward the required approval; the action was not approved.');
      if (error instanceof IntegrationError) throw error;
      throw new IntegrationError(502, 'gmail_result_unverified', 'Gmail did not return a verified result. Check Gmail before retrying any write.');
    }
  } };
  return account;
}

export async function mailboxProfile(userId: string, accountId: string, guard?: () => Promise<void>, signal?: AbortSignal) {
  await guard?.();
  const status = await connectionStatus(config(), { userId, accountId, pendingExpiresAt: null, revoking: false }, guard, signal);
  await guard?.();
  return status.state === 'connected' && 'email' in status && typeof status.email === 'string' ? status.email : undefined;
}

export async function activeMailboxIds(userId: string, ids: string[], signal: AbortSignal) {
  const cfg = config();
  const request = { signal: AbortSignal.any([signal, timeout().signal]) };
  const remaining = new Set(ids);
  const active = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await cfg.client.connectedAccounts.list({ userIds: [identity(userId)], toolkitSlugs: [cfg.toolkit], authConfigIds: [cfg.authConfig], accountType: 'PRIVATE', cursor }, request);
    for (const item of result.items) {
      if (item.authConfig.id !== cfg.authConfig || item.toolkit.slug.toLowerCase() !== cfg.toolkit || !remaining.delete(item.id)) continue;
      if (item.status === 'ACTIVE' && !item.isDisabled) active.add(item.id);
    }
    if (!remaining.size || !result.nextCursor) return ids.filter(id => active.has(id));
    cursor = result.nextCursor;
  }
  throw new IntegrationError(503, 'gmail_ownership_unverified', 'Could not verify the connected accounts.');
}
