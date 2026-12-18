import { readFileSync } from 'node:fs';
import express, { type ErrorRequestHandler, type Express } from 'express';
import cors, { type CorsOptions } from 'cors';
import { errorMessage, logger } from './lib/logger.ts';
import { createAgentsRouter, type AgentsDeps } from './routes/agents.ts';
import { createJobsRouter, type JobRunners } from './routes/jobs.ts';
import { createVoiceRouter } from './routes/voice.ts';
import type { VoiceDeps } from './voice/voiceAgent.ts';

/** package.json sits one level above both src/ (dev) and dist/ (production). */
function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();

/** ALLOWED_ORIGINS="https://a.com, https://b.com/" -> ["https://a.com", "https://b.com"] */
export function parseAllowedOrigins(raw = process.env.ALLOWED_ORIGINS || ''): string[] {
  return raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

export function corsOptions(allowed: string[]): CorsOptions {
  return {
    // Requests without an Origin (server-to-server proxy, pg_net, curl) are not
    // browser cross-origin calls; auth / cron secret still protects them.
    origin: (origin, callback) => callback(null, !origin || allowed.includes(origin)),
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 600,
  };
}

export interface AppOptions {
  /** Tests inject fake job runners (no database / Gemini / email). */
  jobRunners?: JobRunners;
  /** Tests inject a fake authenticate / Gemini. */
  agents?: AgentsDeps;
  /** Tests inject fake policy search / Gemini for the voice agent. */
  voice?: VoiceDeps;
}

/** Builds the Express app without listening (tests use it directly). */
export function createApp(options: AppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render sits behind one proxy

  app.use(cors(corsOptions(parseAllowedOrigins())));
  app.use(express.json({ limit: '1mb' }));

  // Render health check. No auth, no database call (must answer even if Supabase is down).
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', version: VERSION });
  });

  // pg_cron only (x-cron-secret). Registered before the 404 handler.
  app.use('/api/jobs', createJobsRouter(options.jobRunners));

  // Signed-in users (Supabase JWT, RLS via the user's own client).
  app.use('/api/agents', createAgentsRouter(options.agents));

  // Twilio voice webhooks (VOICE_AGENT_ENABLED=true + valid X-Twilio-Signature).
  app.use('/api/voice', createVoiceRouter(options.voice));

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not Found' });
  });

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    const status = Number((err as { status?: number }).status) || 500;
    if (status === 400) {
      res.status(400).json({ error: 'Bad Request', details: 'Malformed JSON body.' });
      return;
    }
    if (status === 413) {
      res.status(413).json({ error: 'Payload Too Large', details: 'Request body exceeds 1 MB.' });
      return;
    }
    logger.error('unhandled error', { error: errorMessage(err).slice(0, 300) });
    res.status(500).json({ error: 'Internal Server Error' });
  };
  app.use(onError);

  return app;
}
