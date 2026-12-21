import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { errorMessage, logger } from '../lib/logger.ts';
import { ConfigError } from '../lib/supabase.ts';
import { dailyReport, isValidReportDate } from '../jobs/dailyReport.ts';
import { dispatchNotifications } from '../jobs/dispatchNotifications.ts';
import { explainAlerts } from '../jobs/explainAlerts.ts';
import { onboardingReminders } from '../jobs/onboardingReminders.ts';
import { redTicketEscalation } from '../jobs/redTicketEscalation.ts';
import { sendRedSms } from '../jobs/sendRedSms.ts';

/**
 * /api/jobs/* — called ONLY by pg_cron (pg_net) with the `x-cron-secret` header
 * (CLAUDE.md rule 4). No user JWT here; the jobs use the service role internally.
 * Every job is idempotent, so a retry or an overlapping run is safe.
 */

export interface JobRunners {
  dispatch: () => Promise<unknown>;
  sms: () => Promise<unknown>;
  explain: () => Promise<unknown>;
  redTicketEscalation: () => Promise<unknown>;
  onboardingReminders: () => Promise<unknown>;
  dailyReport: (date?: string) => Promise<unknown>;
}

export const defaultRunners: JobRunners = {
  dispatch: () => dispatchNotifications(),
  sms: () => sendRedSms(),
  explain: () => explainAlerts(),
  redTicketEscalation: () => redTicketEscalation(),
  onboardingReminders: () => onboardingReminders(),
  dailyReport: (date) => dailyReport({}, date),
};

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Constant-time comparison (hashing first makes the lengths equal). */
export function secretMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0 || expected.length === 0) return false;
  return timingSafeEqual(digest(provided), digest(expected));
}

export function requireCronSecret(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const expected = (process.env.CRON_SECRET || '').trim();
    if (!expected) {
      logger.error('CRON_SECRET is not configured; rejecting job call');
      res.status(401).json({ error: 'Unauthorized', details: 'Job endpoint is not configured.' });
      return;
    }
    if (!secretMatches(req.headers['x-cron-secret'], expected)) {
      logger.warn('job call with missing or wrong x-cron-secret', { path: req.path });
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  };
}

function run(name: string, fn: (req: Request) => Promise<unknown>): RequestHandler {
  return async (req, res) => {
    const started = Date.now();
    try {
      const result = await fn(req);
      res.json({ job: name, ok: true, ms: Date.now() - started, result });
    } catch (err) {
      const config = err instanceof ConfigError;
      logger.error('job failed', { job: name, error: errorMessage(err).slice(0, 300) });
      res.status(config ? 500 : 502).json({
        job: name,
        ok: false,
        error: config ? 'Configuration Error' : 'Job failed',
        details: errorMessage(err).slice(0, 200),
      });
    }
  };
}

export function createJobsRouter(runners: JobRunners = defaultRunners): Router {
  const router = Router();
  router.use(requireCronSecret());

  // Every 2 min: emails first, then SMS for RED alerts, then AI explanations (spec 4.1).
  // An SMS or explanation failure must not hide the email dispatch result.
  const isolated = async (name: string, fn: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await fn();
    } catch (err) {
      logger.error(`${name} failed`, { error: errorMessage(err).slice(0, 300) });
      return { error: errorMessage(err).slice(0, 200) };
    }
  };
  router.post(
    '/dispatch',
    run('dispatch', async () => {
      const dispatch = await runners.dispatch();
      const sms = await isolated('RED alert SMS', runners.sms);
      const explain = await isolated('alert explanations', runners.explain);
      return { dispatch, sms, explain };
    }),
  );

  router.post('/red-ticket-escalation', run('red-ticket-escalation', () => runners.redTicketEscalation()));
  router.post('/onboarding-reminders', run('onboarding-reminders', () => runners.onboardingReminders()));

  // Optional body { "date": "YYYY-MM-DD" } re-runs a past day; default = yesterday (IST).
  const dailyReportHandler = run('daily-report', (req) => runners.dailyReport(req.body?.date as string | undefined));
  router.post('/daily-report', (req, res, next) => {
    const date = (req.body as { date?: unknown } | undefined)?.date;
    if (date !== undefined && !isValidReportDate(date)) {
      res.status(400).json({ error: 'Bad Request', details: 'date must be YYYY-MM-DD.' });
      return;
    }
    return dailyReportHandler(req, res, next);
  });

  return router;
}
