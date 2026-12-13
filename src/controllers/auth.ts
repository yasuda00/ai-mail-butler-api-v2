import type { RequestHandler } from 'express';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { auth } from '../models/auth.ts';

const handle = toNodeHandler(auth);

export const handleAuth: RequestHandler = (req, res) => {
  res.set('Cache-Control', 'no-store');
  return handle(req, res);
};

export const getSession: RequestHandler = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const response = await auth.api.getSession({ headers: fromNodeHeaders(req.headers), asResponse: true });
  for (const cookie of response.headers.getSetCookie()) res.append('Set-Cookie', cookie);
  if (response.status === 401) return res.status(401).json({ error: 'Not signed in' });
  if (!response.ok) return res.status(500).json({ error: 'Could not read session' });

  const data = await response.json() as typeof auth.$Infer.Session | null;
  if (!data) return res.status(401).json({ error: 'Not signed in' });
  return res.json({ user: data.user, expiresAt: data.session.expiresAt });
};
