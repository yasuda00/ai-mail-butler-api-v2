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
