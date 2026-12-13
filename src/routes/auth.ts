import type { Express } from 'express';
import { getSession, handleAuth } from '../controllers/auth.ts';

export function mountAuthRoutes(app: Express): void {
  app.post('/api/auth/sign-in/social', handleAuth);
  app.get('/api/auth/callback/google', handleAuth);
  app.get('/api/auth/error', (_req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.status(400).json({ code: 'sign_in_failed', error: 'Google sign-in did not complete.' });
  });
  app.get('/api/auth/get-session', getSession);
  app.post('/api/auth/sign-out', handleAuth);
}
