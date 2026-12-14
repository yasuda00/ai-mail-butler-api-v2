import { prisma } from '../models/prisma.ts';
import { IntegrationError } from './errors.ts';
import type { Caller } from './mailbox-review.ts';

export async function assertChatSession({ userId, sessionId }: Caller) {
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { userId: true, expiresAt: true } });
  if (!session || session.expiresAt.getTime() <= Date.now()) throw new IntegrationError(401, 'not_signed_in', 'Sign in first.');
  if (session.userId !== userId) throw new IntegrationError(403, 'chat_session_mismatch', 'Session does not own this conversation.');
}
