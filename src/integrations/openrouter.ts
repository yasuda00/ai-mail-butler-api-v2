import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../models/prisma.ts';
import { IntegrationError } from './errors.ts';
import { openRouterModelIdSchema as modelId } from './openrouter-input.ts';
import { openRouterBaseUrl } from './openrouter-url.ts';

const db = prisma.openRouterSetting;

const endpointId = z.string().max(180).regex(/^[a-z0-9-]+(?:\/[a-z0-9.-]+)+$/);
const price = z.string().min(1).refine(s => /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s) && Number.isFinite(Number(s)));
const prices = z.object({ prompt: price, completion: price, request: price.optional() });
const endpointRow = z.object({ model_id: modelId, model_name: z.string(), tag: endpointId, safety_retention: z.literal(false), status: z.literal(0), context_length: z.number().min(16_000), supported_parameters: z.array(z.string()), supports_tool_choice: z.object({ auto: z.literal(true) }), pricing: prices });
const asUnavailable = () => new IntegrationError(502, 'openrouter_unavailable', 'OpenRouter could not complete this request. Check your key, limits, and selected endpoint.');
const settingsChanged = () => new IntegrationError(409, 'key_changed', 'OpenRouter settings changed; reload and try again.');
const routeIneligible = () => new IntegrationError(409, 'openrouter_route_ineligible', 'The exact OpenRouter endpoint is no longer eligible. Choose another.');
function masterKey() {
  const encoded = process.env.OPENROUTER_KEY_ENCRYPTION_KEY ?? '';
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new IntegrationError(503, 'key_storage_unconfigured', 'OpenRouter key storage is not configured.');
  }
  return key;
}

function seal(userId: string, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv).setAAD(Buffer.from(`openrouter:v1:${userId}`));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

function unseal(userId: string, value: string) {
  const [version, iv, tag, ciphertext] = value.split('.');
  if (version !== 'v1' || !iv || !tag || !ciphertext) throw asUnavailable();
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(iv, 'base64url'))
    .setAAD(Buffer.from(`openrouter:v1:${userId}`)).setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
}

async function get(path: string, key?: string, signal?: AbortSignal) {
  const base = openRouterBaseUrl();
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      headers: key ? { Authorization: `Bearer ${key}` } : undefined,
      cache: 'no-store', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    });
  } catch { throw asUnavailable(); }
  if (!response.ok) {
    await response.body?.cancel();
    if (key && (response.status === 401 || response.status === 403)) {
      throw new IntegrationError(422, 'openrouter_key_rejected', 'OpenRouter rejected this key.');
    }
    throw asUnavailable();
  }
  try { return await response.json() as unknown; } catch { throw asUnavailable(); }
}

export async function keyStatus(userId: string) {
  const row = await db.findUnique({ where: { userId }, select: { model: true, endpoint: true } });
  return { configured: Boolean(row), model: row?.model ?? null, endpoint: row?.endpoint ?? null };
}

export async function saveKey(userId: string, key: string) {
  const ciphertext = seal(userId, key);
  const check = z.object({ data: z.object({ label: z.string() }) }).safeParse(await get('/key', key));
  if (!check.success) throw asUnavailable();
  const selected = (await catalog(key))[0];
  if (selected) await revalidate(key, selected.model, selected.endpoint);
  const route = { model: selected?.model ?? null, endpoint: selected?.endpoint ?? null };
  const revision = randomUUID();
  await db.upsert({ where: { userId }, create: { userId, ciphertext, revision, ...route }, update: { ciphertext, revision, ...route } });
  return keyStatus(userId);
}

export async function removeKey(userId: string) {
  await db.deleteMany({ where: { userId } });
  return keyStatus(userId);
}

async function setting(userId: string) {
  const row = await db.findUnique({ where: { userId } });
  if (!row) throw new IntegrationError(409, 'openrouter_key_required', 'Add your OpenRouter key first.');
  return row;
}

async function catalog(key: string, signal?: AbortSignal) {
  const [rawCandidates, rawModels] = await Promise.all([get('/endpoints/zdr', undefined, signal), get('/models/user', key, signal)]);
  const candidates = z.object({ data: z.array(z.unknown()) }).safeParse(rawCandidates);
  const models = z.object({ data: z.array(z.object({ id: z.string() })) }).safeParse(rawModels);
  if (!candidates.success || !models.success) throw asUnavailable();
  const allowed = new Set(models.data.data.map(m => m.id));
  const eligible = candidates.data.data.flatMap(raw => {
    const row = endpointRow.safeParse(raw);
    return row.success && allowed.has(row.data.model_id) && ['tools', 'tool_choice', 'max_tokens'].every(p => row.data.supported_parameters.includes(p))
      ? [{ model: row.data.model_id, name: row.data.model_name, endpoint: row.data.tag, pricing: row.data.pricing }] : [];
  });
  const counts = new Map<string, number>();
  for (const m of eligible) {
    const id = `${m.model}:${m.endpoint}`;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return eligible.filter(m => counts.get(`${m.model}:${m.endpoint}`) === 1);
}

export async function listModels(userId: string) {
  const row = await setting(userId);
  return catalog(unseal(userId, row.ciphertext));
}

async function revalidate(key: string, model: string, endpoint: string, signal?: AbortSignal) {
  if (!modelId.safeParse(model).success || !endpointId.safeParse(endpoint).success) throw asUnavailable();
  const [author, slug] = model.split('/');
  const [candidates, raw] = await Promise.all([catalog(key, signal), get(`/models/${author}/${encodeURIComponent(slug!)}/endpoints`, undefined, signal)]);
  const scoped = z.object({ data: z.object({ id: z.literal(model), endpoints: z.array(z.object({ tag: z.string(), supported_parameters: z.array(z.string()).nullish() })) }) }).safeParse(raw);
  const matches = scoped.success ? scoped.data.data.endpoints.filter(e => e.tag === endpoint || e.tag.startsWith(`${endpoint}/`)) : [];
  if (matches.length !== 1 || matches[0]?.tag !== endpoint || !['tools', 'tool_choice', 'max_tokens'].every(p => matches[0]?.supported_parameters?.includes(p)) ||
      candidates.filter(m => m.model === model && m.endpoint === endpoint).length !== 1) {
    throw routeIneligible();
  }
}

export async function selectModel(userId: string, model: string, endpoint: string) {
  const row = await setting(userId);
  await revalidate(unseal(userId, row.ciphertext), model, endpoint);
  const saved = await db.updateMany({ where: { userId, revision: row.revision }, data: { model, endpoint, revision: randomUUID() } });
  if (!saved.count) throw settingsChanged();
  return keyStatus(userId);
}

export async function chatRoute(userId: string, signal: AbortSignal) {
  const row = await setting(userId);
  if (!row.model || !row.endpoint) throw new IntegrationError(409, 'openrouter_model_required', 'Choose an OpenRouter model and endpoint first.');
  const key = unseal(userId, row.ciphertext);
  await revalidate(key, row.model, row.endpoint, signal);
  return {
    revision: row.revision,
    modelId: row.model, endpoint: row.endpoint, openRouterApiKey: key,
    async assertCurrent() {
      const current = await db.findUnique({ where: { userId }, select: { revision: true } });
      if (current?.revision !== row.revision) throw settingsChanged();
    },
  };
}
