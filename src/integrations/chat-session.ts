import { prisma } from '../models/prisma.ts';
import { IntegrationError } from './errors.ts';
import type { Caller } from './mailbox-review.ts';

export async function assertChatSession({ userId, sessionId }: Caller, mailboxIds: string[] = []) {
  const where = { id: sessionId };
  const select = { userId: true, expiresAt: true } as const;
  const linkedSession = mailboxIds.length ? await prisma.session.findUnique({ where, relationLoadStrategy: 'join', select: {
    ...select, user: { select: { gmail: { where: { accountId: { in: mailboxIds }, revoking: false }, select: { accountId: true } } } },
  } }) : undefined;
  const session = mailboxIds.length ? linkedSession : await prisma.session.findUnique({ where, select });
  if (!session || session.expiresAt.getTime() <= Date.now()) throw new IntegrationError(401, 'not_signed_in', 'Sign in first.');
  if (session.userId !== userId) throw new IntegrationError(403, 'chat_session_mismatch', 'Session does not own this conversation.');
  if (mailboxIds.some(id => !linkedSession?.user.gmail.some(link => link.accountId === id))) {
    throw new IntegrationError(409, 'gmail_connection_changed', 'Mailbox access changed.');
  }
}
