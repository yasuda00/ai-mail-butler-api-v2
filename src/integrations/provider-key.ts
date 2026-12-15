import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { IntegrationError } from './errors.ts';

function masterKey() {
  const encoded = process.env.OPENROUTER_KEY_ENCRYPTION_KEY ?? '';
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new IntegrationError(503, 'key_storage_unconfigured', 'Provider key storage is not configured.');
  }
  return key;
}

export function sealProviderKey(provider: string, userId: string, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv).setAAD(Buffer.from(`${provider}:v1:${userId}`));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function unsealProviderKey(provider: string, userId: string, value: string, unavailable: () => IntegrationError) {
  const [version, iv, tag, ciphertext] = value.split('.');
  if (version !== 'v1' || !iv || !tag || !ciphertext) throw unavailable();
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(iv, 'base64url'))
    .setAAD(Buffer.from(`${provider}:v1:${userId}`)).setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
}
