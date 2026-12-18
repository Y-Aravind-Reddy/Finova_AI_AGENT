import { errorMessage, logger } from './logger.ts';

/**
 * Send one email through the Resend HTTP API.
 * Never throws: the dispatcher (step 4) stores the returned status on the notification.
 *  - SKIPPED: RESEND_API_KEY or NOTIFY_FROM_EMAIL not configured (in-app notifications still work)
 *  - SENT:    accepted by Resend
 *  - FAILED:  Resend/network error (dispatcher retries up to 3 times)
 */

export interface EmailMessage {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  /**
   * Resend Idempotency-Key: the same key within 24 h is delivered only once,
   * so a retried or re-run dispatch never sends a duplicate email.
   */
  idempotencyKey?: string;
}

export type EmailResult =
  | { status: 'SENT'; id: string | null }
  | { status: 'SKIPPED'; reason: string }
  | { status: 'FAILED'; error: string };

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const EMAIL_TIMEOUT_MS = 15_000;
let warnedMissingKey = false;

export async function sendEmail(msg: EmailMessage, fetchImpl: typeof fetch = fetch): Promise<EmailResult> {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const from = (process.env.NOTIFY_FROM_EMAIL || '').trim();

  if (!apiKey || !from) {
    if (!warnedMissingKey) {
      logger.warn('email disabled: RESEND_API_KEY or NOTIFY_FROM_EMAIL missing; marking emails SKIPPED');
      warnedMissingKey = true;
    }
    return { status: 'SKIPPED', reason: 'Email provider not configured.' };
  }

  const to = (Array.isArray(msg.to) ? msg.to : [msg.to]).map((s) => s.trim()).filter(Boolean);
  if (to.length === 0) return { status: 'SKIPPED', reason: 'No recipient email address.' };

  try {
    const resp = await fetchImpl(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(msg.idempotencyKey ? { 'Idempotency-Key': msg.idempotencyKey.slice(0, 256) } : {}),
      },
      body: JSON.stringify({ from, to, subject: msg.subject, html: msg.html, text: msg.text }),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    });
    const body = (await resp.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!resp.ok) {
      return { status: 'FAILED', error: `Resend HTTP ${resp.status}: ${String(body.message || '').slice(0, 300)}` };
    }
    return { status: 'SENT', id: body.id ?? null };
  } catch (err) {
    return { status: 'FAILED', error: errorMessage(err).slice(0, 300) };
  }
}
