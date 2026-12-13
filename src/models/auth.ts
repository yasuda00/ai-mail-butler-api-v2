import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { deleteSessionCookie } from 'better-auth/cookies';
import { prisma } from './prisma.ts';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`${name} is required`);
  return value;
}

const baseURL = requiredEnv('BETTER_AUTH_URL');
const errorPath = process.env.BETTER_AUTH_ERROR_PATH?.trim();
const errorURL = errorPath ? new URL(errorPath, baseURL) : undefined;
if (errorURL && errorURL.origin !== new URL(baseURL).origin) {
  throw new Error('BETTER_AUTH_ERROR_PATH must resolve to the public app origin');
}
const secret = requiredEnv('BETTER_AUTH_SECRET');
if (secret.length < 32) throw new Error('BETTER_AUTH_SECRET must be at least 32 characters');

const clientId = requiredEnv('GOOGLE_CLIENT_ID');
const clientSecret = requiredEnv('GOOGLE_CLIENT_SECRET');

export const auth = betterAuth({
  baseURL,
  secret,
  database: prismaAdapter(prisma, { provider: 'postgresql', transaction: true }),
  emailAndPassword: { enabled: false },
  account: { accountLinking: { enabled: false }, encryptOAuthTokens: true },
  onAPIError: { errorURL: errorURL?.href },
  socialProviders: {
    google: { clientId, clientSecret, disableIdTokenSignIn: true, includeGrantedScopes: false },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === '/sign-out') {
        // Better Auth's default sign-out clears the cookie even if deletion throws.
        const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
        if (token) {
          try {
            await ctx.context.internalAdapter.deleteSession(token);
          } catch {
            throw new APIError('SERVICE_UNAVAILABLE', { message: 'Could not revoke session' });
          }
        }
        deleteSessionCookie(ctx);
        return ctx.json({ success: true });
      }
      if (ctx.path !== '/sign-in/social') return;
      if (ctx.body?.scopes !== undefined || ctx.body?.additionalParams !== undefined) {
        throw new APIError('BAD_REQUEST', { message: 'Custom OAuth scopes and parameters are not supported' });
      }
    }),
  },
});
