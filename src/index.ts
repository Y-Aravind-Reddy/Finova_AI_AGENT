import dotenv from 'dotenv';
import { createApp } from './app.ts';
import { logger } from './lib/logger.ts';

// Local .env only (missing file is fine); on Render variables come from the dashboard.
dotenv.config({ quiet: true });

const port = Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 8080;

const server = createApp().listen(port, () => {
  logger.info('finova-agents listening', { port });
});

// Render sends SIGTERM on deploy/restart: stop accepting requests, then exit.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    logger.info('shutting down', { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
