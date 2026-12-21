import { errorMessage, logger } from '../lib/logger.ts';
import { sendSms, smsConfig, smsEnabled, type SmsMessage, type SmsResult } from '../lib/sms.ts';
import { appLink } from './dispatchNotifications.ts';
import { mapLimit, serviceRpc, type JobRpc } from './db.ts';

/**
 * SMS for RED alerts. Runs inside /api/jobs/dispatch (every 2 min), after email.
 *
 *  1. claim_sms_deliveries() turns new RED notifications (SMS-enabled tenants, last hour)
 *     into one delivery per staff member, applies the hourly cap, then claims due
 *     deliveries with FOR UPDATE SKIP LOCKED and a 5-minute lease.
 *  2. One short SMS per delivery through Twilio. No customer names, amounts or account
 *     details: SMS is not a secure channel, the details stay in the app.
 *  3. complete_sms_delivery() stores SENT / FAILED / SKIPPED (+ audit row).
 *
 * When SMS_ENABLED is not "true" or Twilio is not configured, nothing is claimed.
 */

export const MAX_SMS_ATTEMPTS = 3;
export const SMS_BATCH = 50;
export const SMS_MAX_CHARS = 160; // one GSM-7 segment

export interface ClaimedSms {
  id: string;
  notification_id: string;
  tenant_id: string;
  phone: string | null;
  attempt: number;
  title: string;
  link: string | null;
}

export interface SmsDeps {
  rpc?: JobRpc;
  send?: (msg: SmsMessage) => Promise<SmsResult>;
  /** Defaults to SMS_ENABLED + Twilio settings. */
  enabled?: () => boolean;
}

export interface SmsSummary {
  enabled: boolean;
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
}

/** Plain GSM-7-friendly text: one line, no characters that force a 70-char UCS-2 SMS. */
const plain = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** "Finova URGENT: <title>. Open: <url>" in at most 160 characters; the title is shortened first. */
export function buildSms(n: Pick<ClaimedSms, 'title' | 'link'>): string {
  const head = 'Finova URGENT: ';
  const noLink = '. Open the Finova app.';
  const url = appLink(n.link);
  let tail = url ? `. Open: ${url}` : noLink;
  if (SMS_MAX_CHARS - head.length - tail.length < 20) tail = noLink; // URL too long to fit
  const room = SMS_MAX_CHARS - head.length - tail.length;

  let title = plain(n.title || '').replace(/\.+$/, '') || 'RED alert needs action';
  if (title.length > room) title = `${title.slice(0, room - 3).trimEnd()}...`;
  return `${head}${title}${tail}`;
}

export async function sendRedSms(deps: SmsDeps = {}): Promise<SmsSummary> {
  const enabled = deps.enabled ?? (() => smsEnabled() && smsConfig() !== null);
  if (!enabled()) return { enabled: false, claimed: 0, sent: 0, failed: 0, skipped: 0 };

  const rpc = deps.rpc ?? serviceRpc;
  const send = deps.send ?? ((msg: SmsMessage) => sendSms(msg));

  const claimed =
    (await rpc<ClaimedSms[]>('claim_sms_deliveries', {
      p_limit: SMS_BATCH,
      p_max_attempts: MAX_SMS_ATTEMPTS,
    })) ?? [];

  const summary: SmsSummary = { enabled: true, claimed: claimed.length, sent: 0, failed: 0, skipped: 0 };

  await mapLimit(claimed, 5, async (d) => {
    let result: SmsResult;
    if (!d.phone) {
      result = { status: 'SKIPPED', reason: 'No valid phone number.' };
    } else {
      try {
        result = await send({ to: d.phone, body: buildSms(d) });
      } catch (err) {
        result = { status: 'FAILED', error: errorMessage(err).slice(0, 300) };
      }
    }

    if (result.status === 'SENT') summary.sent++;
    else if (result.status === 'FAILED') summary.failed++;
    else summary.skipped++;

    try {
      await rpc('complete_sms_delivery', {
        p_id: d.id,
        p_status: result.status,
        p_provider_id: result.status === 'SENT' ? result.id : null,
        p_error: result.status === 'FAILED' ? result.error : result.status === 'SKIPPED' ? result.reason : null,
      });
    } catch (err) {
      // The lease expires after 5 minutes and the delivery is retried.
      logger.error('could not store SMS status', { deliveryId: d.id, error: errorMessage(err).slice(0, 200) });
    }
  });

  if (summary.claimed > 0) logger.info('SMS dispatch done', { ...summary });
  return summary;
}
