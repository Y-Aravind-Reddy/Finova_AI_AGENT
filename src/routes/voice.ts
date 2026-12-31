import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import { errorMessage, logger } from '../lib/logger.ts';
import { dial, gather, gatherCode, hangup, say, twiml, validTwilioSignature } from '../voice/twilio.ts';
import { checkQuestion } from '../agents/guardrail.ts';
import {
  answerAccount,
  answerPolicy,
  classify,
  defaultVoiceDeps,
  normalizeNumber,
  numberTenants,
  type Intent,
  type VoiceDeps,
} from '../voice/voiceAgent.ts';
import { redact, type CallEvent, type CallOutcome, type VoiceStore } from '../voice/voiceStore.ts';

/**
 * /api/voice/* — Twilio voice webhooks (spec 4.4), behind VOICE_AGENT_ENABLED=true.
 * Every request must carry a valid X-Twilio-Signature (TWILIO_AUTH_TOKEN).
 * No service role. Account data only after an SMS code was accepted, and the database
 * (not this file or the URL) remembers that. Turn and failed-answer counters travel in the
 * Gather action URL, so a Render restart mid-call loses nothing.
 *
 *   /incoming  call answered            /respond  the caller's next sentence
 *   /otp       code typed on the keypad /dialed   result of a transfer
 *   /status    Twilio's end-of-call callback (writes the summary if the caller hung up)
 *
 * Without VOICE_DB_SECRET: policy answers and transfers only, nothing stored.
 */

export const MAX_FAILED_ANSWERS = 2;
export const MAX_TURNS = 8;
export const ANSWER_TIMEOUT_MS = 8_000; // Twilio waits ~15 s for a webhook reply, database writes included
export const SMS_TIMEOUT_MS = 6_000;

export const GREETING =
  'Welcome to the Finova phone assistant. I can answer questions about our policies, fees and services. ' +
  'For anything about your own account, I will connect you to our team. How can I help you?';

export const GREETING_ACCOUNT =
  'Welcome to the Finova phone assistant. I can answer questions about our policies, fees and services, ' +
  'and about your own account once I have checked who you are. How can I help you?';

// Twilio sends these as the caller number when it is withheld.
const WITHHELD = new Set(['+266696687', '+7378742833', '+2562533', '+8656696', '+86282452253']);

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

  const sidOf = (req: Request) => String(req.body?.CallSid ?? '');
  const storeOf = (): VoiceStore | null => deps.store?.() ?? null;

  /** Database trouble must never drop a call: log it and carry on without the result. */
  const attempt = async <T>(req: Request, what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      logger.warn(`voice ${what} failed`, { callSid: sidOf(req), error: errorMessage(err).slice(0, 200) });
      return null;
    }
  };
  const record = async (req: Request, event: CallEvent) => {
    const store = storeOf();
    if (store) await attempt(req, 'event', () => store.logTurn(sidOf(req), event));
  };
  /** Returns true when a ticket exists for this call. */
  const finish = async (req: Request, outcome: CallOutcome, ticket: boolean): Promise<boolean> => {
    const store = storeOf();
    if (!store) return false;
    return !!(await attempt(req, 'finish', () => store.finishCall(sidOf(req), outcome, ticket)))?.ticketId;
  };

  const TICKET_TEXT = 'I have opened a support ticket so our team can follow up.';

  /** Hand over to a person. Unresolved calls (nobody to take them, or an emergency) get a ticket. */
  const transfer = async (req: Request, res: Response, reason: keyof typeof TRANSFER_TEXT, question?: string) => {
    await record(req, { intent: reason, outcome: 'transfer to a person', ...(question ? { question: redact(question) } : {}) });
    const number = (process.env.VOICE_TRANSFER_NUMBER || '').trim();
    if (!number) {
      const ticket = await finish(req, reason === 'emergency' ? 'EMERGENCY' : 'NO_AGENT_LINE', true);
      const text = `Our team can't take calls on this line right now. ${ticket ? `${TICKET_TEXT} ` : ''}Please call your bank's customer care number. Goodbye.`;
      send(res, twiml(say(text), hangup()));
      return;
    }
    if (reason === 'emergency') await finish(req, 'EMERGENCY', true);
    const action = storeOf() ? `${baseUrl(req)}/api/voice/dialed` : undefined;
    send(res, twiml(say(TRANSFER_TEXT[reason] ?? TRANSFER_TEXT.limit!), dial(number, action)));
  };

  const respondUrl = (req: Request, turn: number, fails: number) =>
    `${baseUrl(req)}/api/voice/respond?turn=${turn}&fails=${fails}`;

  const otpUrl = (req: Request, turn: number, fails: number) => `${baseUrl(req)}/api/voice/otp?turn=${turn}&fails=${fails}`;

  router.post('/incoming', async (req, res) => {
    const tenant = tenantOf(req);
    logger.info('voice call', { callSid: req.body?.CallSid, tenant: tenant ?? null });
    if (!tenant) {
      send(res, twiml(say('This number is not set up yet. Please call your bank directly. Goodbye.'), hangup()));
      return;
    }
    const store = storeOf();
    if (store) {
      const from = normalizeNumber(String(req.body?.From ?? ''));
      await attempt(req, 'start', () => store.startCall(sidOf(req), tenant, from && !WITHHELD.has(from) ? from : null));
    }
    send(res, twiml(gather(respondUrl(req, 1, 0), store ? GREETING_ACCOUNT : GREETING), say("I didn't hear anything. Goodbye."), hangup()));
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
      await transfer(req, res, 'limit');
      return;
    }

    const retry = (prompt: string) =>
      send(res, twiml(gather(respondUrl(req, turn + 1, fails), prompt), say('Goodbye.'), hangup()));

    if (!speech) {
      fails++;
      if (fails >= MAX_FAILED_ANSWERS) {
        log('no speech, transfer');
        await transfer(req, res, 'failed');
        return;
      }
      log('no speech');
      retry("Sorry, I didn't catch that. Could you say it again?");
      return;
    }

    const intent = classify(speech);
    if (intent === 'goodbye') {
      log('goodbye', intent);
      await finish(req, 'COMPLETED', false);
      send(res, twiml(say('Thank you for calling. Goodbye.'), hangup()));
      return;
    }
    if (intent !== 'policy' && intent !== 'account') {
      log('transfer', intent);
      await transfer(req, res, intent, speech);
      return;
    }

    let answer: string | null = null;
    if (intent === 'account') {
      const store = storeOf();
      if (!store) {
        log('transfer', intent);
        await transfer(req, res, intent);
        return;
      }
      const refused = checkQuestion('CUSTOMER', 'customer', speech);
      if (!refused.ok) {
        log('refused', intent);
        await record(req, { intent, outcome: 'refused', question: redact(speech) });
        retry(refused.answer);
        return;
      }
      const context = await attempt(req, 'account', () => store.accountContext(sidOf(req)));
      if (!context) {
        // Not verified yet: text a code to the number on file, or hand over.
        const otp = await attempt(req, 'otp', () => store.startOtp(sidOf(req)));
        const sms =
          otp &&
          (await attempt(req, 'otp sms', () =>
            withTimeout(
              deps.sendSms!({
                to: otp.phone,
                body: `${otp.code} is your Finova code for this phone call. Type it on your keypad. It ends in 5 minutes. Never tell it to anyone, including bank staff.`,
              }),
              SMS_TIMEOUT_MS,
            ),
          ));
        if (sms?.status !== 'SENT') {
          log('cannot verify, transfer', intent);
          await transfer(req, res, intent, speech);
          return;
        }
        log('otp sent', intent);
        await record(req, { intent, outcome: 'code sent', question: redact(speech) });
        send(
          res,
          twiml(
            gatherCode(
              otpUrl(req, turn, 0),
              'To protect your account, I have sent a six digit code by text message to your registered phone number. Please type it on your keypad now. Do not say it aloud.',
            ),
          ),
        );
        return;
      }
      answer = await attempt(req, 'answer', () => withTimeout(answerAccount(context, speech, deps), ANSWER_TIMEOUT_MS));
    } else {
      answer = await attempt(req, 'answer', () => withTimeout(answerPolicy(tenant, speech, deps), ANSWER_TIMEOUT_MS));
    }

    if (!answer) {
      fails++;
      if (fails >= MAX_FAILED_ANSWERS) {
        log('no answer, transfer', intent);
        await transfer(req, res, 'failed', speech);
        return;
      }
      log('no answer', intent);
      await record(req, { intent, outcome: 'no answer', question: redact(speech) });
      retry(
        intent === 'account'
          ? "I couldn't find that in your account details. Could you ask it in a different way?"
          : "I couldn't find that in our policies. Could you ask it in a different way?",
      );
      return;
    }

    log('answered', intent);
    await record(req, { intent, outcome: 'answered', question: redact(speech) });
    retry(`${answer} Is there anything else I can help with?`);
  });

  router.post('/otp', async (req, res) => {
    const store = storeOf();
    if (!tenantOf(req) || !store) {
      await transfer(req, res, 'account');
      return;
    }
    const turn = intParam(req.query.turn, 100);
    const fails = intParam(req.query.fails, 100) + 1;
    const digits = String(req.body?.Digits ?? '').trim();
    const log = (outcome: string) => logger.info('voice otp', { callSid: sidOf(req), outcome }); // never the digits
    const again = (prompt: string) => send(res, twiml(gatherCode(otpUrl(req, turn, fails), prompt)));

    if (!/^\d{6}$/.test(digits)) {
      if (fails >= 3) {
        log('no code, transfer');
        await transfer(req, res, 'account');
        return;
      }
      log('no code');
      again('I did not get a six digit code. Please type it on your keypad.');
      return;
    }

    // The database counts the attempts; a database error counts as locked.
    const status = (await attempt(req, 'otp check', () => store.verifyOtp(sidOf(req), digits))) ?? 'LOCKED';
    log(status);
    if (status === 'VERIFIED') {
      await record(req, { intent: 'account', outcome: 'verified by code' });
      send(
        res,
        twiml(gather(respondUrl(req, turn + 1, 0), 'Thank you, you are verified. What would you like to know about your account?'), say('Goodbye.'), hangup()),
      );
      return;
    }
    if (status === 'WRONG') {
      again('That code is not correct. Please type the six digits again.');
      return;
    }
    await transfer(req, res, 'account');
  });

  // The transfer ended, or nobody answered it.
  router.post('/dialed', async (req, res) => {
    const reached = req.body?.DialCallStatus === 'completed' || req.body?.DialCallStatus === 'answered';
    const ticket = await finish(req, reached ? 'TRANSFERRED' : 'TRANSFER_FAILED', !reached);
    logger.info('voice transfer ended', { callSid: sidOf(req), reached, ticket });
    send(
      res,
      reached
        ? twiml(hangup())
        : twiml(say(`Sorry, nobody could take your call. ${ticket ? TICKET_TEXT : "Please call your bank's customer care number."} Goodbye.`), hangup()),
    );
  });

  // Twilio "Call status changes" callback: covers callers who simply hang up.
  router.post('/status', async (req, res) => {
    if (['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(String(req.body?.CallStatus ?? ''))) {
      await finish(req, 'CALLER_HUNG_UP', false);
    }
    res.status(204).end();
  });

  return router;
}
