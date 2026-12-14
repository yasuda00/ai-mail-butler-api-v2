import { z } from 'zod';
import { IntegrationError } from '../integrations/errors.ts';

export const historyBindingKey = 'mailButlerHistoryBinding';
const connectionId = z.string().min(1);
const bindingSchema = z.strictObject({
  userId: z.string().min(1),
  gmailConnectionIds: z.array(connectionId).refine(ids => new Set(ids).size === ids.length),
  mailboxScope: z.strictObject({ pinned: connectionId.nullable() }).nullable(),
  grantRevision: z.string().min(1).nullable(),
}).refine(binding => binding.mailboxScope === null
  ? binding.gmailConnectionIds.length === 0 && binding.grantRevision === null
  : binding.gmailConnectionIds.length > 0 && binding.grantRevision !== null
    && (binding.mailboxScope.pinned === null || (binding.gmailConnectionIds.length === 1 && binding.gmailConnectionIds[0] === binding.mailboxScope.pinned)));
export type ChatHistoryBinding = z.infer<typeof bindingSchema>;
export type ChatEmailState = 'available' | 'disconnected' | 'access-required' | 'mismatch' | 'checking' | 'unavailable';
// Account IDs, never display addresses, define conversation authority.
export function scopedEmailState(ids: string[], accounts: { accountId: string | null; state: string }[], configured: boolean): ChatEmailState {
  const connected = accounts.filter(account => account.state === 'connected');
  if (ids.length && ids.every(id => connected.some(account => account.accountId === id))) return 'available';
  if (connected.some(account => account.accountId !== null && !ids.includes(account.accountId))) return 'mismatch';
  if (!configured) return 'unavailable';
  if (accounts.some(account => ['ownership_unverified', 'profile_unverified'].includes(account.state))) return 'unavailable';
  if (accounts.some(account => ['link_pending', 'disconnect_pending'].includes(account.state))) return 'checking';
  return 'disconnected';
}
export function historyChanged() {
  return new IntegrationError(409, 'chat_history_route_changed', 'Conversation authorization changed or uses an older format. Start a new chat.');
}
export function parseHistoryBinding(metadata: Record<string, unknown> | undefined, userId: string): ChatHistoryBinding {
  const parsed = bindingSchema.safeParse(metadata?.[historyBindingKey]);
  if (!parsed.success || parsed.data.userId !== userId) throw historyChanged();
  return parsed.data;
}
export function assertBindingAuthorized(stored: ChatHistoryBinding, current: ChatHistoryBinding) {
  if (stored.userId !== current.userId || stored.grantRevision !== current.grantRevision
    || stored.mailboxScope?.pinned !== current.mailboxScope?.pinned
    || (stored.mailboxScope === null) !== (current.mailboxScope === null)
    || !stored.gmailConnectionIds.every(id => current.gmailConnectionIds.includes(id))) throw historyChanged();
}
export function authorizedThreadScope(stored: ChatHistoryBinding, current: ChatHistoryBinding, explicitlyPinned: boolean) {
  // Adding the first mailbox must not upgrade a non-Gmail conversation.
  assertBindingAuthorized(stored, stored.mailboxScope === null && !explicitlyPinned
    ? { userId: current.userId, gmailConnectionIds: [], mailboxScope: null, grantRevision: null } : current);
  return [...stored.gmailConnectionIds];
}
