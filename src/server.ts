import { app } from './app.ts';
import { mountAuthRoutes } from './routes/auth.ts';
import { mountIntegrationRoutes } from './routes/integrations.ts';

import { localGmailEnabled } from './integrations/gmail-connection.ts';

const port = Number(process.env.PORT ?? '3000');
if (process.env.PORT?.trim() === '' || !Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('PORT must be an integer between 0 and 65535');
}

mountAuthRoutes(app);
mountIntegrationRoutes(app, new URL(process.env.BETTER_AUTH_URL!).origin);
app.use((_req, res) => res.status(404).json({ code: 'not_found', error: 'Route not found.' }));
const server = localGmailEnabled() ? app.listen(port, '127.0.0.1') : app.listen(port);
server.on('listening', () => {
  const address = server.address();
  if (address && typeof address !== 'string') {
    console.log(`API listening on port ${address.port}`);
  }
});