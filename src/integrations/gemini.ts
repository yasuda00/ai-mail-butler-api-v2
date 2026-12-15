import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../models/prisma.ts';
import { IntegrationError } from './errors.ts';
import { sealProviderKey, unsealProviderKey } from './provider-key.ts';

export const geminiBaseUrl = 'https://generativelanguage.googleapis.com/v1beta';
export const geminiKeySchema = z.string().min(16).max(256).regex(/^[A-Za-z0-9_.-]+$/);
export const geminiModelSchema = z.string().max(100).regex(/^gemini-[a-z0-9][a-z0-9.-]*$/);
const unavailable = () => new IntegrationError(502, 'gemini_unavailable', 'Gemini could not complete this request. Check your key, model, and quota.');
const changed = () => new IntegrationError(409, 'key_changed', 'Gemini settings changed. Send a new message.');
const db = () => prisma.geminiSetting;

function configuredModel() {
  return geminiModelSchema.parse(process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite');
}

async function checkModel(key: string, model: string, signal?: AbortSignal) {
  let response: Response;
  try {
    response = await fetch(`${geminiBaseUrl}/models/${geminiModelSchema.parse(model)}`, {
      headers: { 'x-goog-api-key': key }, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    });
  } catch { throw unavailable(); }
  if (!response.ok) {
    await response.body?.cancel();
    if ([400, 401, 403].includes(response.status)) throw new IntegrationError(422, 'gemini_key_rejected', 'Google rejected this Gemini key or its permissions.');
    throw unavailable();
  }
  const data = z.object({ name: z.literal(`models/${model}`), supportedGenerationMethods: z.array(z.string()) })
    .safeParse(await response.json().catch(() => null));
  if (!data.success || !data.data.supportedGenerationMethods.includes('generateContent')) throw unavailable();
}

export async function geminiStatus(userId: string) {
  const row = await db().findUnique({ where: { userId }, select: { model: true } });
  return { configured: Boolean(row), model: row?.model ?? null, endpoint: null };
}

export async function saveGeminiKey(userId: string, key: string) {
  const model = configuredModel();
  const ciphertext = sealProviderKey('gemini', userId, key);
  await checkModel(key, model);
  const fields = { model, ciphertext, revision: randomUUID() };
  await db().upsert({ where: { userId }, create: { userId, ...fields }, update: fields });
  return geminiStatus(userId);
}

export async function removeGeminiKey(userId: string) {
  await db().deleteMany({ where: { userId } });
  return geminiStatus(userId);
}

export async function geminiRoute(userId: string, signal: AbortSignal) {
  const row = await db().findUnique({ where: { userId } });
  if (!row) throw new IntegrationError(409, 'gemini_key_required', 'Add your Gemini key in Settings first.');
  const key = unsealProviderKey('gemini', userId, row.ciphertext, unavailable);
  await checkModel(key, row.model, signal);
  return {
    modelId: row.model, credential: key,
    async assertCurrent() {
      const current = await db().findUnique({ where: { userId }, select: { revision: true } });
      if (current?.revision !== row.revision) throw changed();
    },
  };
}
