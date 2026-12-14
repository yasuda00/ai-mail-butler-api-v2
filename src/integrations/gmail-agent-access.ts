import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../models/prisma.ts';
import { IntegrationError } from './errors.ts';
import type { Caller } from './mailbox-review.ts';

export const agentAccessInput = z.strictObject({ enabled: z.boolean() });
const runs = new Map<string, Set<AbortController>>();
export async function agentAccessStatus(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { gmailAgentEnabled: true } });
  return { enabled: user.gmailAgentEnabled };
}
export async function setAgentAccess(userId: string, enabled: boolean) {
  const user = await prisma.user.update({ where: { id: userId }, data: { gmailAgentEnabled: enabled, gmailAgentOptOut: !enabled, gmailAgentRevision: randomUUID() }, select: { gmailAgentEnabled: true } });
  // Every update invalidates running grants, including rapid off/on cycles.
  for (const controller of runs.get(userId) ?? []) controller.abort();
  return { enabled: user.gmailAgentEnabled };
}
export async function assertAgentAccess(caller: Caller, revision?: string) {
  const session = await prisma.session.findUnique({ where: { id: caller.sessionId }, select: {
    userId: true, expiresAt: true, user: { select: { gmailAgentEnabled: true, gmailAgentRevision: true } },
  } });
  if (!session || session.expiresAt.getTime() <= Date.now()) throw new IntegrationError(401, 'not_signed_in', 'Sign in first.');
  if (session.userId !== caller.userId) throw new IntegrationError(403, 'gmail_agent_access_denied', 'Session does not own this grant.');
  if (!session.user.gmailAgentEnabled || (revision !== undefined && session.user.gmailAgentRevision !== revision)) {
    throw new IntegrationError(403, 'gmail_agent_access_denied', 'Gmail agent access is off or changed. Enable access in settings and start a new chat.');
  }
  return session.user.gmailAgentRevision;
}
export function watchAgentAccess(userId: string, controller: AbortController) {
  const active = runs.get(userId) ?? new Set<AbortController>();
  active.add(controller);
  runs.set(userId, active);
  return () => { active.delete(controller); if (!active.size) runs.delete(userId); };
}
