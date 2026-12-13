import express from 'express';

export const app = express();
app.disable('x-powered-by');

app.get('/healthz', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ status: 'ok' });
});

app.get('/readyz', (_req, res) => {
  // shortcut: HTTP readiness only; add DB checks if the deployment needs dependency-aware routing.
  res.set('Cache-Control', 'no-store').json({ status: 'ready' });
});