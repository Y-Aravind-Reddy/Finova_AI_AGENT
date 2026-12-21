import { errorMessage, logger } from './logger.ts';

/**
 * Send one SMS through the Twilio REST API (no SDK, same as the voice agent).
 * Never throws: the SMS job stores the returned status on the delivery row.
 *  - SKIPPED: SMS_ENABLED is not "true", Twilio is not configured, or Twilio answered 400
 *             (bad number, unsubscribed, region blocked): no retry
 *  - SENT:    accepted by Twilio
 *  - FAILED:  network error, 401/403, 429 or 5xx (the job retries up to 3 times)
 */

export interface SmsMessage {
  /** E.164, e.g. +919876543210 */
  to: string;
  body: string;
}

export type SmsResult =
  | { status: 'SENT'; id: string | null }
  | { status: 'SKIPPED'; reason: string }
  | { status: 'FAILED'; error: string };

const SMS_TIMEOUT_MS = 15_000;
const E164 = /^\+[1-9]\d{7,14}$/;
let warnedDisabled = false;

export const smsEnabled = () => (process.env.SMS_ENABLED || '').trim().toLowerCase() === 'true';

/** Twilio settings, or null when SMS cannot be sent. TWILIO_SMS_FROM falls back to TWILIO_PHONE_NUMBER. */
export function smsConfig(): { sid: string; token: string; from: string } | null {
  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const from = (process.env.TWILIO_SMS_FROM || process.env.TWILIO_PHONE_NUMBER || '').trim();
  if (!/^AC[0-9a-fA-F]{32}$/.test(sid) || !token || !from) return null;
  return { sid, token, from };
}

export async function sendSms(msg: SmsMessage, fetchImpl: typeof fetch = fetch): Promise<SmsResult> {
  const config = smsEnabled() ? smsConfig() : null;
  if (!config) {
    if (!warnedDisabled) {
      logger.warn('SMS disabled: SMS_ENABLED is not true or Twilio is not configured; marking SMS SKIPPED');
      warnedDisabled = true;
    }
    return { status: 'SKIPPED', reason: 'SMS provider not configured.' };
  }

  const to = (msg.to || '').trim();
  if (!E164.test(to)) return { status: 'SKIPPED', reason: 'No valid phone number.' };

  const url = `https://api.twilio.com/2010-04-01/Accounts/${config.sid}/Messages.json`;
  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.sid}:${config.token}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: to, From: config.from, Body: msg.body }).toString(),
      signal: AbortSignal.timeout(SMS_TIMEOUT_MS),
    });
    const body = (await resp.json().catch(() => ({}))) as { sid?: string; code?: number; message?: string };
    if (resp.ok) return { status: 'SENT', id: body.sid ?? null };

    const detail = `Twilio HTTP ${resp.status}${body.code ? ` (${body.code})` : ''}: ${String(body.message || '').slice(0, 250)}`;
    // 400 = this message can never be sent (bad number, unsubscribed, region blocked): no retry.
    // 401/403 (wrong keys), 429 and 5xx are retried, so fixing the keys still delivers it.
    if (resp.status === 400) {
      return { status: 'SKIPPED', reason: detail };
    }
    return { status: 'FAILED', error: detail };
  } catch (err) {
    return { status: 'FAILED', error: errorMessage(err).slice(0, 300) };
  }
}
