import { sendEmail, type EmailMessage, type EmailResult } from '../lib/email.ts';
import { errorMessage, logger } from '../lib/logger.ts';
import { mapLimit, serviceRpc, type JobRpc } from './db.ts';

/**
 * Email dispatch (spec 4.1). Called by pg_cron every 2 minutes via POST /api/jobs/dispatch.
 *
 *  1. claim_notification_emails() picks due rows (PENDING, or FAILED with attempts left)
 *     with FOR UPDATE SKIP LOCKED and a 5-minute lease -> a second run skips them.
 *  2. One email per recipient (team members never see each other's addresses),
 *     each with a Resend Idempotency-Key -> a retry never delivers a duplicate.
 *  3. complete_notification_email() stores SENT / FAILED / SKIPPED (+ audit row).
 */

export const MAX_EMAIL_ATTEMPTS = 4; // first try + 3 retries
export const DISPATCH_BATCH = 50;

export interface ClaimedNotification {
  id: string;
  tenant_id: string;
  severity: 'RED' | 'ORANGE' | 'NORMAL' | 'SUCCESS';
  title: string;
  body: string;
  link: string | null;
  attempt: number;
  emails: string[];
}

export interface DispatchDeps {
  rpc?: JobRpc;
  send?: (msg: EmailMessage) => Promise<EmailResult>;
}

export interface DispatchSummary {
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** PUBLIC_APP_URL + link, only for app-relative links ("/admin/..."). */
export function appLink(link: string | null, base = process.env.PUBLIC_APP_URL || ''): string | null {
  const root = base.trim().replace(/\/+$/, '');
  if (!root || !link || !link.startsWith('/') || link.startsWith('//')) return null;
  return root + link;
}

const SEVERITY_COLOR: Record<ClaimedNotification['severity'], string> = {
  RED: '#c62828',
  ORANGE: '#ef6c00',
  NORMAL: '#1565c0',
  SUCCESS: '#2e7d32',
};

export function buildEmail(n: ClaimedNotification): Omit<EmailMessage, 'to'> {
  const subject = `${n.severity === 'RED' ? '[URGENT] ' : ''}${n.title}`.slice(0, 200);
  const url = appLink(n.link);
  const color = SEVERITY_COLOR[n.severity] ?? SEVERITY_COLOR.NORMAL;
  const bodyHtml = escapeHtml(n.body).replace(/\n/g, '<br>');

  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;color:#1f2933">',
    `<h2 style="color:${color};font-size:18px;margin:0 0 12px">${escapeHtml(n.title)}</h2>`,
    `<p style="font-size:14px;line-height:1.5;margin:0 0 16px">${bodyHtml}</p>`,
    url
      ? `<p><a href="${escapeHtml(url)}" style="background:${color};color:#fff;padding:10px 16px;border-radius:4px;text-decoration:none;font-size:14px">Open in Finova</a></p>`
      : '',
    '<p style="font-size:12px;color:#6b7280;margin-top:24px">This is an automatic message from Finova AI.</p>',
    '</div>',
  ].join('');

  const text = [n.title, '', n.body, ...(url ? ['', url] : [])].join('\n');
  return { subject, html, text };
}

/** Send to every recipient; SENT only when all succeeded. */
export async function deliver(
  n: ClaimedNotification,
  send: (msg: EmailMessage) => Promise<EmailResult>,
): Promise<{ status: 'SENT' | 'FAILED' | 'SKIPPED'; error: string | null }> {
  const emails = Array.from(new Set((n.emails || []).map((e) => e.trim().toLowerCase()).filter(Boolean)));
  if (emails.length === 0) return { status: 'SKIPPED', error: 'No recipient email address.' };

  const base = buildEmail(n);
  const results = await mapLimit(emails, 5, (to) =>
    send({ ...base, to, idempotencyKey: `finova-notification-${n.id}-${to}` }),
  );

  const failed = results.filter((r): r is Extract<EmailResult, { status: 'FAILED' }> => r.status === 'FAILED');
  if (failed.length > 0) {
    return { status: 'FAILED', error: `${failed.length}/${emails.length} failed: ${failed[0]!.error}`.slice(0, 500) };
  }
  if (results.every((r) => r.status === 'SKIPPED')) {
    const first = results[0] as Extract<EmailResult, { status: 'SKIPPED' }>;
    return { status: 'SKIPPED', error: first.reason };
  }
  return { status: 'SENT', error: null };
}

export async function dispatchNotifications(deps: DispatchDeps = {}): Promise<DispatchSummary> {
  const rpc = deps.rpc ?? serviceRpc;
  const send = deps.send ?? ((msg: EmailMessage) => sendEmail(msg));

  const claimed =
    (await rpc<ClaimedNotification[]>('claim_notification_emails', {
      p_limit: DISPATCH_BATCH,
      p_max_attempts: MAX_EMAIL_ATTEMPTS,
    })) ?? [];

  const summary: DispatchSummary = { claimed: claimed.length, sent: 0, failed: 0, skipped: 0 };

  await mapLimit(claimed, 5, async (n) => {
    let outcome: Awaited<ReturnType<typeof deliver>>;
    try {
      outcome = await deliver(n, send);
    } catch (err) {
      outcome = { status: 'FAILED', error: errorMessage(err).slice(0, 500) };
    }
    if (outcome.status === 'SENT') summary.sent++;
    else if (outcome.status === 'FAILED') summary.failed++;
    else summary.skipped++;

    try {
      await rpc('complete_notification_email', { p_id: n.id, p_status: outcome.status, p_error: outcome.error });
    } catch (err) {
      // The lease expires after 5 minutes and the row is retried; Idempotency-Key prevents a duplicate.
      logger.error('could not store email status', { notificationId: n.id, error: errorMessage(err).slice(0, 200) });
    }
  });

  if (summary.claimed > 0) logger.info('email dispatch done', { ...summary });
  return summary;
}
