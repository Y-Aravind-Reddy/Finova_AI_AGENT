import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import { errorMessage, logger } from '../lib/logger.ts';
import { dial, gather, hangup, say, twiml, validTwilioSignature } from '../voice/twilio.ts';
import {
  answerPolicy,
  classify,
  defaultVoiceDeps,
  normalizeNumber,
  numberTenants,
  type Intent,
  type VoiceDeps,
} from '../voice/voiceAgent.ts';

/**
 * /api/voice/* — Twilio voice webhooks (spec 4.4), behind VOICE_AGENT_ENABLED=true.
 * Every request must carry a valid X-Twilio-Signature (TWILIO_AUTH_TOKEN).
 * Policy answers only: no account data, no service role, nothing written.
 * Call state (turn, failed answers) travels in the Gather action URL, so a Render
 * restart mid-call loses nothing.
 */

export const MAX_FAILED_ANSWERS = 2;
export const MAX_TURNS = 8;
export const ANSWER_TIMEOUT_MS = 10_000; // Twilio waits ~15 s for a webhook reply

export const GREETING =
  'Welcome to the Finova phone assistant. I can answer questions about our policies, fees and services. ' +
  'For anything about your own account, I will connect you to our team. How can I help you?';

const TRANSFER_TEXT: Partial<Record<Intent | 'failed' | 'limit', string>> = {
  emergency: 'I am connecting you to our team right away.',
  angry: 'I am sorry about this. Let me connect you to a member of our team.',
  human: 'Sure, connecting you to our team now.',
  account: 'For questions about your own account, I need to connect you to our team.',
  failed: "I'm sorry I couldn't help with that. Let me connect you to our team.",
  limit: 'Let me connect you to our team for further help.',
};

const enabled = () => (process.env.VOICE_AGENT_ENABLED || '').trim().toLowerCase() === 'true';

function baseUrl(req: Request): string {
  const configured = (process.env.VOICE_WEBHOOK_BASE_URL || '').trim().replace(/\/+$/, '');
  return configured || `${req.protocol}://${req.get('host')}`;
}

function send(res: Response, body: string) {
  res.status(200).type('text/xml').send(body);
}

function transfer(reason: keyof typeof TRANSFER_TEXT): string {
  const number = (process.env.VOICE_TRANSFER_NUMBER || '').trim();
  if (!number) {
    return twiml(say("Our team can't take calls on this line right now. Please call your bank's customer care number. Goodbye."), hangup());
  }
  return twiml(say(TRANSFER_TEXT[reason] ?? TRANSFER_TEXT.limit!), dial(number));
}

function intParam(v: unknown, max: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : 0;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('voice answer timeout')), ms).unref())]);
}

export function createVoiceRouter(deps: VoiceDeps = defaultVoiceDeps): Router {
  const router = Router();

  router.use((req, res, next) => {
    if (!enabled()) {
      res.status(404).json({ error: 'Not Found' });
      return;
    }
    next();
  });
  router.use(express.urlencoded({ extended: false, limit: '100kb' }));

  const requireTwilio: RequestHandler = (req, res, next) => {
    const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    if (!token) logger.error('voice enabled but TWILIO_AUTH_TOKEN is missing; rejecting');
    const url = baseUrl(req) + req.originalUrl;
    if (!validTwilioSignature(token, req.headers['x-twilio-signature'], url, (req.body ?? {}) as Record<string, unknown>)) {
      logger.warn('voice webhook with invalid Twilio signature', { path: req.path });
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    next();
  };
  router.use(requireTwilio);

  /** The bank comes from the dialled number only. */
  const tenantOf = (req: Request): string | undefined =>
    numberTenants().get(normalizeNumber(String((req.body as Record<string, unknown>)?.To ?? '')));

  const respondUrl = (req: Request, turn: number, fails: number) =>
    `${baseUrl(req)}/api/voice/respond?turn=${turn}&fails=${fails}`;

  router.post('/incoming', (req, res) => {
    const tenant = tenantOf(req);
    logger.info('voice call', { callSid: req.body?.CallSid, tenant: tenant ?? null });
    if (!tenant) {
      send(res, twiml(say('This number is not set up yet. Please call your bank directly. Goodbye.'), hangup()));
      return;
    }
    send(res, twiml(gather(respondUrl(req, 1, 0), GREETING), say("I didn't hear anything. Goodbye."), hangup()));
  });

  router.post('/respond', async (req, res) => {
    const tenant = tenantOf(req);
    if (!tenant) {
      send(res, twiml(say('This number is not set up yet. Goodbye.'), hangup()));
      return;
    }
    const turn = intParam(req.query.turn, 100);
    let fails = intParam(req.query.fails, 100);
    const speech = String(req.body?.SpeechResult ?? '').trim().slice(0, 500);
    const log = (outcome: string, intent?: Intent) =>
      logger.info('voice turn', { callSid: req.body?.CallSid, tenant, turn, fails, intent, outcome }); // never the speech text

    if (turn > MAX_TURNS) {
      log('turn limit');
      send(res, transfer('limit'));
      return;
    }

    const retry = (prompt: string) =>
      send(res, twiml(gather(respondUrl(req, turn + 1, fails), prompt), say('Goodbye.'), hangup()));

    if (!speech) {
      fails++;
      if (fails >= MAX_FAILED_ANSWERS) {
        log('no speech, transfer');
        send(res, transfer('failed'));
        return;
      }
      log('no speech');
      retry("Sorry, I didn't catch that. Could you say it again?");
      return;
    }

    const intent = classify(speech);
    if (intent === 'goodbye') {
      log('goodbye', intent);
      send(res, twiml(say('Thank you for calling. Goodbye.'), hangup()));
      return;
    }
    if (intent !== 'policy') {
      log('transfer', intent);
      send(res, transfer(intent));
      return;
    }

    let answer: string | null = null;
    try {
      answer = await withTimeout(answerPolicy(tenant, speech, deps), ANSWER_TIMEOUT_MS);
    } catch (err) {
      logger.warn('voice answer failed', { callSid: req.body?.CallSid, error: errorMessage(err).slice(0, 200) });
    }

    if (!answer) {
      fails++;
      if (fails >= MAX_FAILED_ANSWERS) {
        log('no answer, transfer', intent);
        send(res, transfer('failed'));
        return;
      }
      log('no answer', intent);
      retry("I couldn't find that in our policies. Could you ask it in a different way?");
      return;
    }

    log('answered', intent);
    retry(`${answer} Is there anything else I can help with?`);
  });

  return router;
}
