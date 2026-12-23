import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import type { EmailMessage, EmailResult } from '../src/lib/email.ts';
import type { TextGen } from '../src/jobs/ai.ts';
import {
  alertItemLine,
  composeReportBody,
  dailyReport,
  fallbackReport,
  REPORT_BODY_BUDGET,
  type AlertItem,
  type DailyStats,
} from '../src/jobs/dailyReport.ts';
import type { JobRpc } from '../src/jobs/db.ts';
import { istDate, mapLimit } from '../src/jobs/db.ts';
import {
  appLink,
  buildEmail,
  dispatchNotifications,
  type ClaimedNotification,
} from '../src/jobs/dispatchNotifications.ts';
import { explainAlerts } from '../src/jobs/explainAlerts.ts';
import { fallbackReminder, onboardingReminders, reminderProblem } from '../src/jobs/onboardingReminders.ts';
import { redTicketEscalation } from '../src/jobs/redTicketEscalation.ts';
import type { JobRunners } from '../src/routes/jobs.ts';

const SECRET = 'test-cron-secret-123';

/** Fake RPC: handlers per function name, records every call. */
function fakeRpc(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const rpc: JobRpc = async <T>(fn: string, args: Record<string, unknown> = {}) => {
    calls.push({ fn, args });
    const h = handlers[fn];
    if (!h) throw new Error(`unexpected rpc ${fn}`);
    return (await h(args)) as T;
  };
  return { rpc, calls, of: (fn: string) => calls.filter((c) => c.fn === fn).map((c) => c.args) };
}

type MockRunners = { [K in keyof JobRunners]: ReturnType<typeof vi.fn<JobRunners[K]>> };

function fakeRunners(): MockRunners {
  return {
    dispatch: vi.fn<JobRunners['dispatch']>(async () => ({ claimed: 0 })),
    sms: vi.fn<JobRunners['sms']>(async () => ({ enabled: false, claimed: 0 })),
    explain: vi.fn<JobRunners['explain']>(async () => ({ claimed: 0 })),
    redTicketEscalation: vi.fn<JobRunners['redTicketEscalation']>(async () => ({ escalated: 0 })),
    onboardingReminders: vi.fn<JobRunners['onboardingReminders']>(async () => ({ reminded: 0 })),
    dailyReport: vi.fn<JobRunners['dailyReport']>(async (date?: string) => ({ date: date ?? 'yesterday' })),
  };
}

const notification = (over: Partial<ClaimedNotification> = {}): ClaimedNotification => ({
  id: 'n1',
  tenant_id: 't1',
  severity: 'NORMAL',
  title: 'New ticket TCK-1',
  body: 'Ticket TCK-1: help.',
  link: '/support/tickets',
  attempt: 1,
  emails: ['a@bank.test'],
  ...over,
});

beforeEach(() => {
  process.env.CRON_SECRET = SECRET;
});

afterEach(() => {
  for (const k of ['CRON_SECRET', 'PUBLIC_APP_URL']) delete process.env[k];
});

// ------------------------------------------------------------------ routes
describe('/api/jobs/* protection', () => {
  const paths = ['/api/jobs/dispatch', '/api/jobs/red-ticket-escalation', '/api/jobs/onboarding-reminders', '/api/jobs/daily-report'];

  it.each(paths)('%s without x-cron-secret -> 401 and the job does not run', async (path) => {
    const runners = fakeRunners();
    const res = await request(createApp({ jobRunners: runners })).post(path).send({});
    expect(res.status).toBe(401);
    for (const fn of Object.values(runners)) expect(fn).not.toHaveBeenCalled();
  });

  it('wrong secret -> 401', async () => {
    const res = await request(createApp({ jobRunners: fakeRunners() }))
      .post('/api/jobs/dispatch')
      .set('x-cron-secret', 'wrong')
      .send({});
    expect(res.status).toBe(401);
  });

  it('CRON_SECRET not configured -> 401 even with a header (fails closed)', async () => {
    delete process.env.CRON_SECRET;
    const res = await request(createApp({ jobRunners: fakeRunners() }))
      .post('/api/jobs/dispatch')
      .set('x-cron-secret', '')
      .send({});
    expect(res.status).toBe(401);
  });

  it('a user Bearer token is not accepted instead of the secret', async () => {
    const res = await request(createApp({ jobRunners: fakeRunners() }))
      .post('/api/jobs/dispatch')
      .set('Authorization', 'Bearer some.user.jwt')
      .send({});
    expect(res.status).toBe(401);
  });
});

describe('/api/jobs/* with the secret', () => {
  const call = (app: ReturnType<typeof createApp>, path: string, body: object = {}) =>
    request(app).post(path).set('x-cron-secret', SECRET).send(body);

  it('dispatch runs email dispatch, then RED alert SMS, then alert explanations', async () => {
    const runners = fakeRunners();
    const order: string[] = [];
    runners.dispatch.mockImplementation(async () => (order.push('dispatch'), { claimed: 2 }));
    runners.sms.mockImplementation(async () => (order.push('sms'), { claimed: 3 }));
    runners.explain.mockImplementation(async () => (order.push('explain'), { claimed: 1 }));
    const res = await call(createApp({ jobRunners: runners }), '/api/jobs/dispatch');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      job: 'dispatch',
      ok: true,
      result: { dispatch: { claimed: 2 }, sms: { claimed: 3 }, explain: { claimed: 1 } },
    });
    expect(order).toEqual(['dispatch', 'sms', 'explain']);
  });

  it('an SMS failure still reports email dispatch and runs explanations', async () => {
    const runners = fakeRunners();
    runners.sms.mockRejectedValue(new Error('twilio down'));
    const res = await call(createApp({ jobRunners: runners }), '/api/jobs/dispatch');
    expect(res.status).toBe(200);
    expect(res.body.result.sms).toEqual({ error: 'twilio down' });
    expect(res.body.result.dispatch).toEqual({ claimed: 0 });
    expect(runners.explain).toHaveBeenCalledOnce();
  });

  it('an explanation failure still reports the dispatch result', async () => {
    const runners = fakeRunners();
    runners.explain.mockRejectedValue(new Error('gemini down'));
    const res = await call(createApp({ jobRunners: runners }), '/api/jobs/dispatch');
    expect(res.status).toBe(200);
    expect(res.body.result.explain).toEqual({ error: 'gemini down' });
  });

  it('runs the other jobs', async () => {
    const runners = fakeRunners();
    const app = createApp({ jobRunners: runners });
    expect((await call(app, '/api/jobs/red-ticket-escalation')).status).toBe(200);
    expect((await call(app, '/api/jobs/onboarding-reminders')).status).toBe(200);
    expect((await call(app, '/api/jobs/daily-report', { date: '2026-12-17' })).status).toBe(200);
    expect(runners.redTicketEscalation).toHaveBeenCalledOnce();
    expect(runners.onboardingReminders).toHaveBeenCalledOnce();
    expect(runners.dailyReport).toHaveBeenCalledWith('2026-12-17');
  });

  it('daily-report rejects a bad date with 400', async () => {
    const runners = fakeRunners();
    const res = await call(createApp({ jobRunners: runners }), '/api/jobs/daily-report', { date: '17/12/2026' });
    expect(res.status).toBe(400);
    expect(runners.dailyReport).not.toHaveBeenCalled();
  });

  it('a failing job returns 502 without leaking a stack trace', async () => {
    const runners = fakeRunners();
    runners.redTicketEscalation.mockRejectedValue(new Error('db down'));
    const res = await call(createApp({ jobRunners: runners }), '/api/jobs/red-ticket-escalation');
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ ok: false, error: 'Job failed' });
    expect(JSON.stringify(res.body)).not.toContain('at ');
  });
});

// ------------------------------------------------------------------ dispatch
describe('email dispatch', () => {
  const sendOk = () => vi.fn(async (_m: EmailMessage): Promise<EmailResult> => ({ status: 'SENT', id: 'x' }));

  it('RED subject gets [URGENT]; link uses PUBLIC_APP_URL; body is HTML-escaped', () => {
    process.env.PUBLIC_APP_URL = 'https://finova.example.com/';
    const email = buildEmail(notification({ severity: 'RED', title: 'Burst', body: '<script>x</script>', link: '/admin/fraud-aml' }));
    expect(email.subject).toBe('[URGENT] Burst');
    expect(email.html).toContain('https://finova.example.com/admin/fraud-aml');
    expect(email.html).not.toContain('<script>');
    expect(buildEmail(notification()).subject).toBe('New ticket TCK-1');
  });

  it('only builds app-relative links', () => {
    expect(appLink('/x', 'https://a.com')).toBe('https://a.com/x');
    expect(appLink('https://evil.com', 'https://a.com')).toBeNull();
    expect(appLink('//evil.com', 'https://a.com')).toBeNull();
    expect(appLink('/x', '')).toBeNull();
  });

  it('sends one email per recipient with an idempotency key, then stores SENT', async () => {
    const db = fakeRpc({
      claim_notification_emails: () => [notification({ emails: ['a@bank.test', 'B@bank.test ', 'a@bank.test'] })],
      complete_notification_email: () => true,
    });
    const send = sendOk();
    const summary = await dispatchNotifications({ rpc: db.rpc, send });

    expect(summary).toEqual({ claimed: 1, sent: 1, failed: 0, skipped: 0 });
    expect(send.mock.calls.map(([m]) => m.to).sort()).toEqual(['a@bank.test', 'b@bank.test']);
    expect(send.mock.calls.map(([m]) => m.idempotencyKey)).toEqual(
      expect.arrayContaining(['finova-notification-n1-a@bank.test', 'finova-notification-n1-b@bank.test']),
    );
    expect(db.of('complete_notification_email')).toEqual([{ p_id: 'n1', p_status: 'SENT', p_error: null }]);
  });

  it('no recipients -> SKIPPED; provider not configured -> SKIPPED', async () => {
    const db = fakeRpc({
      claim_notification_emails: () => [notification({ id: 'n1', emails: [] }), notification({ id: 'n2' })],
      complete_notification_email: () => true,
    });
    const send = vi.fn(async (): Promise<EmailResult> => ({ status: 'SKIPPED', reason: 'Email provider not configured.' }));
    const summary = await dispatchNotifications({ rpc: db.rpc, send });
    expect(summary.skipped).toBe(2);
    expect(db.of('complete_notification_email').map((a) => a.p_status)).toEqual(['SKIPPED', 'SKIPPED']);
  });

  it('any failed recipient -> FAILED (retried later), never throws', async () => {
    const db = fakeRpc({
      claim_notification_emails: () => [notification({ emails: ['a@bank.test', 'b@bank.test'] })],
      complete_notification_email: () => true,
    });
    const send = vi.fn(async (m: EmailMessage): Promise<EmailResult> =>
      m.to === 'b@bank.test' ? { status: 'FAILED', error: 'Resend HTTP 500' } : { status: 'SENT', id: '1' },
    );
    const summary = await dispatchNotifications({ rpc: db.rpc, send });
    expect(summary.failed).toBe(1);
    const [done] = db.of('complete_notification_email');
    expect(done).toMatchObject({ p_status: 'FAILED' });
    expect(String(done!.p_error)).toContain('1/2 failed');
  });

  it('run twice: the second claim returns nothing, so nothing is sent twice', async () => {
    let claimedOnce = false;
    const db = fakeRpc({
      claim_notification_emails: () => (claimedOnce ? [] : ((claimedOnce = true), [notification()])),
      complete_notification_email: () => true,
    });
    const send = sendOk();
    await dispatchNotifications({ rpc: db.rpc, send });
    await dispatchNotifications({ rpc: db.rpc, send });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('asks the database for at most 50 rows and 4 attempts', async () => {
    const db = fakeRpc({ claim_notification_emails: () => [] });
    await dispatchNotifications({ rpc: db.rpc, send: sendOk() });
    expect(db.of('claim_notification_emails')).toEqual([{ p_limit: 50, p_max_attempts: 4 }]);
  });
});

// ------------------------------------------------------------------ explanations
describe('alert explanations', () => {
  it('explains from details only and saves the text', async () => {
    const db = fakeRpc({
      claim_alerts_for_explanation: () => [
        { id: 'a1', tenant_id: 't1', rule_code: 'LARGE_TXN', severity: 'RED', details: { amount_inr: 1500000, large_txn_inr: 1000000 } },
      ],
      save_alert_explanation: () => true,
    });
    const ai = vi.fn<TextGen>(async () => ({ text: '  A large   transaction.\nReview it. ', model: 'm' }));
    const result = await explainAlerts({ rpc: db.rpc, ai });

    expect(result).toEqual({ claimed: 1, explained: 1, failed: 0 });
    const prompt = ai.mock.calls[0]![0].prompt;
    expect(prompt).toContain('"amount_inr":1500000');
    expect(prompt).toContain('LARGE_TXN');
    expect(db.of('save_alert_explanation')).toEqual([{ p_id: 'a1', p_text: 'A large transaction. Review it.' }]);
  });

  it('a Gemini failure leaves the alert for a later retry', async () => {
    const db = fakeRpc({
      claim_alerts_for_explanation: () => [{ id: 'a1', tenant_id: 't1', rule_code: 'BURST', severity: 'RED', details: {} }],
    });
    const result = await explainAlerts({ rpc: db.rpc, ai: async () => Promise.reject(new Error('503')) });
    expect(result).toEqual({ claimed: 1, explained: 0, failed: 1 });
    expect(db.of('save_alert_explanation')).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ escalation
describe('red ticket escalation', () => {
  it('runs the SQL rule and reports the count', async () => {
    const db = fakeRpc({ escalate_red_alerts: () => ({ escalated: 3 }) });
    expect(await redTicketEscalation({ rpc: db.rpc })).toEqual({ escalated: 3 });
  });
});

// ------------------------------------------------------------------ onboarding
describe('onboarding reminders', () => {
  const candidate = { user_id: 'u1', tenant_id: 't1', name: 'Asha Rao', missing_steps: ['kyc_upload', 'profile'], reminders_sent: 0 };

  it('AI writes the reminder; it is recorded; stalled users go to support', async () => {
    const db = fakeRpc({
      onboarding_reminder_candidates: () => [candidate],
      record_onboarding_reminder: () => 'notif-1',
      notify_stalled_onboarding: () => ({ support_notified: 1 }),
    });
    const ai = vi.fn<TextGen>(async () => ({ text: 'Hi Asha, please upload your KYC documents.', model: 'm' }));
    const result = await onboardingReminders({ rpc: db.rpc, ai });

    expect(result).toEqual({ candidates: 1, reminded: 1, supportNotified: 1 });
    expect(ai.mock.calls[0]![0].prompt).toContain('Upload your KYC documents');
    expect(ai.mock.calls[0]![0].prompt).not.toContain('Rao'); // first name only
    expect(db.of('record_onboarding_reminder')[0]).toMatchObject({ p_user_id: 'u1', p_body: 'Hi Asha, please upload your KYC documents.' });
  });

  it('falls back to a fixed text listing the missing steps when Gemini fails', async () => {
    const db = fakeRpc({
      onboarding_reminder_candidates: () => [candidate],
      record_onboarding_reminder: () => null, // another run already sent it
      notify_stalled_onboarding: () => ({ support_notified: 0 }),
    });
    const result = await onboardingReminders({ rpc: db.rpc, ai: async () => Promise.reject(new Error('down')) });
    expect(result.reminded).toBe(0);
    expect(db.of('record_onboarding_reminder')[0]!.p_body).toBe(fallbackReminder(candidate));
    expect(fallbackReminder(candidate)).toContain('Upload your KYC documents');
    expect(fallbackReminder(candidate)).toContain('Complete your profile details');
  });
  it.each([
    ['a link', 'Hi Asha, finish here: https://evil.example/login to continue setting up.'],
    ['an email', 'Hi Asha, send your KYC documents to help@finova-mail.com today please.'],
    ['numbers', 'Hi Asha, upload your KYC within 24 hours to keep your account active.'],
    ['markup', 'Hi Asha, **please** upload your KYC documents to finish setting up.'],
    ['a forbidden topic', 'Hi Asha, upload your KYC documents to raise your transfer limit.'],
    ['an over-long text', `Hi Asha, ${'please upload your KYC documents '.repeat(30)}`],
  ])('rejects AI reminder text with %s and sends the template instead', async (_what, text) => {
    expect(reminderProblem(text)).not.toBeNull();
    const db = fakeRpc({
      onboarding_reminder_candidates: () => [candidate],
      record_onboarding_reminder: () => 'notif-1',
      notify_stalled_onboarding: () => ({ support_notified: 0 }),
    });
    await onboardingReminders({ rpc: db.rpc, ai: async () => ({ text, model: 'm' }) });
    expect(db.of('record_onboarding_reminder')[0]!.p_body).toBe(fallbackReminder(candidate));
  });

  it('accepts a plain reminder about the missing steps', () => {
    expect(reminderProblem('Hi Asha, you are almost done. Please upload your KYC documents and complete your profile.')).toBeNull();
    expect(reminderProblem(fallbackReminder(candidate))).toBeNull(); // the template itself passes
  });
});

// ------------------------------------------------------------------ daily report
describe('daily report', () => {
  const stats: DailyStats = {
    tenant_id: 't1',
    date: '2026-12-17',
    alerts_total: 3,
    alerts_by_rule: { BURST: 1, COUNT_LIMIT: 2 },
    alerts_by_severity: { RED: 1, ORANGE: 2 },
    top_customers: [{ customer: 'Asha', alerts: 3, rules: ['BURST', 'COUNT_LIMIT'] }],
    open_red_alerts: 1,
    open_red_items: [],
    tickets: { open: 4, open_urgent: 1, open_unassigned: 0, emergency_on_date: 0 },
  };

  it('stores one AI report per tenant from the SQL numbers', async () => {
    const db = fakeRpc({
      daily_report_tenants: () => ['t1'],
      daily_report_stats: () => stats,
      store_daily_report: () => 'r1',
    });
    const ai = vi.fn<TextGen>(async () => ({ text: 'Summary.', model: 'gemini-x' }));
    const result = await dailyReport({ rpc: db.rpc, ai }, '2026-12-17');

    expect(result).toMatchObject({ date: '2026-12-17', tenants: 1, created: 1, fallback: 0, failed: 0 });
    expect(ai.mock.calls[0]![0].prompt).toContain('"alerts_total":3');
    expect(ai.mock.calls[0]![0].tier).toBe('main');
    expect(db.of('store_daily_report')[0]).toMatchObject({ p_tenant_id: 't1', p_body: 'Summary.', p_model: 'gemini-x' });
  });

  it('uses the numbers-only text when Gemini fails, and one tenant failing does not stop the others', async () => {
    const db = fakeRpc({
      daily_report_tenants: () => ['bad', 't1'],
      daily_report_stats: (a) => {
        if (a.p_tenant_id === 'bad') throw new Error('boom');
        return stats;
      },
      store_daily_report: () => 'r1',
    });
    const result = await dailyReport({ rpc: db.rpc, ai: async () => Promise.reject(new Error('down')) }, '2026-12-17');
    expect(result).toMatchObject({ created: 1, fallback: 1, failed: 1 });
    expect(db.of('store_daily_report')[0]).toMatchObject({ p_body: fallbackReport(stats), p_model: null });
    expect(fallbackReport(stats)).toContain('Alerts: 3 (BURST 1, COUNT_LIMIT 2)');
  });

  const item = (n: number, over: Partial<AlertItem> = {}): AlertItem => ({
    severity: 'ORANGE',
    rule: 'COUNT_LIMIT',
    reason: 'Daily transaction count limit crossed',
    transaction_id: `TXN-${n}`,
    customer: `Customer ${n}`,
    customer_ref: `${String(n).padStart(8, '0')}-aaaa-bbbb-cccc-dddddddddddd`,
    status: 'OPEN',
    escalated: false,
    ...over,
  });

  it('per-alert line has severity, reason, transaction ref, customer ref and investigation status', () => {
    const line = alertItemLine(
      item(1, { severity: 'RED', rule: 'LARGE_TXN', reason: 'Large transaction', status: 'ACKNOWLEDGED', escalated: true }),
    );
    expect(line).toBe('- RED · Large transaction · txn TXN-1 · Customer 1 (ref 00000001) · ACKNOWLEDGED, escalated');
  });

  it('appends the SQL alert lines after the AI summary; the model never sees or writes them', async () => {
    const withItems: DailyStats = {
      ...stats,
      alert_items: [item(1, { severity: 'RED', rule: 'BURST', reason: 'Burst of transactions' }), item(2)],
      alert_items_total: 2,
    };
    const db = fakeRpc({
      daily_report_tenants: () => ['t1'],
      daily_report_stats: () => withItems,
      store_daily_report: () => 'r1',
    });
    const ai = vi.fn<TextGen>(async () => ({ text: 'Summary.', model: 'gemini-x' }));
    await dailyReport({ rpc: db.rpc, ai }, '2026-12-17');

    expect(ai.mock.calls[0]![0].prompt).not.toContain('"alert_items":'); // the count is fine, the list is not
    expect(ai.mock.calls[0]![0].prompt).not.toContain('TXN-1');
    const body = String(db.of('store_daily_report')[0]!.p_body);
    expect(body).toBe(
      [
        'Summary.',
        '',
        'Transaction alerts (2, RED first):',
        '- RED · Burst of transactions · txn TXN-1 · Customer 1 (ref 00000001) · OPEN',
        '- ORANGE · Daily transaction count limit crossed · txn TXN-2 · Customer 2 (ref 00000002) · OPEN',
      ].join('\n'),
    );
  });

  it('keeps the body under the 2000-character notification limit and counts what did not fit', () => {
    const many = Array.from({ length: 200 }, (_, i) => item(i + 1));
    const body = composeReportBody('x'.repeat(5000), { ...stats, alert_items: many, alert_items_total: 350 });
    expect(body.length).toBeLessThanOrEqual(REPORT_BODY_BUDGET);
    const shown = body.split('\n').filter((l) => l.startsWith('- ORANGE')).length;
    expect(shown).toBeGreaterThan(5);
    expect(body).toContain(`…and ${350 - shown} more in Finova (Admin > Reports).`);
    expect(body.startsWith('x'.repeat(700) + '\n')).toBe(true); // summary capped at 700
  });

  it('no transaction alerts -> says none; old database without alert_items -> summary only', () => {
    expect(composeReportBody('S.', { ...stats, alert_items: [], alert_items_total: 0 })).toBe(
      'S.\n\nTransaction alerts: none.',
    );
    expect(composeReportBody('S.', stats)).toBe('S.');
  });

  it('defaults to yesterday in India time', () => {
    // 2026-12-18 20:00 UTC = 2026-12-19 01:30 IST -> yesterday is 2026-12-18
    expect(istDate(-1, new Date('2026-12-18T20:00:00Z'))).toBe('2026-12-18');
    expect(istDate(-1, new Date('2026-12-18T10:00:00Z'))).toBe('2026-12-17');
  });

  it('rejects an invalid date', async () => {
    await expect(dailyReport({ rpc: fakeRpc({}).rpc }, 'nope')).rejects.toThrow('Invalid report date');
  });
});

describe('mapLimit', () => {
  it('keeps order and the concurrency limit', async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
