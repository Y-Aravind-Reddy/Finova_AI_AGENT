import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Database tests for the step-4 job functions (supabase/migrations/*_jobs_and_cron.sql).
 * Same setup as alertTriggers.test.ts: runs ONLY with TEST_DATABASE_URL (a test
 * project or local `supabase start` with all migrations applied), each test in
 * BEGIN ... ROLLBACK.
 */
const DB_URL = process.env.TEST_DATABASE_URL;

type Role = 'ADMIN' | 'FINANCE_ANALYST' | 'SUPPORT_EXECUTIVE' | 'CUSTOMER';

describe.skipIf(!DB_URL)('job functions (database)', () => {
  let client: pg.Client;
  let tenant: string;
  let customer: string;
  let admin: string;

  const q = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    (await client.query<T>(sql, params)).rows;
  const one = async <T = unknown>(sql: string, params: unknown[] = []) =>
    (await q<{ v: T }>(sql, params))[0]!.v;

  async function createUser(role: Role, name: string): Promise<string> {
    const id = randomUUID();
    const email = `${role.toLowerCase()}-${id.slice(0, 8)}@test.finova.invalid`;
    await q(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1, $2, $3)`, [
      id,
      email,
      JSON.stringify({ tenant_id: tenant, name }),
    ]);
    await q(
      `INSERT INTO public.profiles (id, email, name, role, status, tenant_id)
       VALUES ($1, $2, $3, $4::user_role_type, 'Active', $5)
       ON CONFLICT (id) DO UPDATE
         SET email = EXCLUDED.email, name = EXCLUDED.name, role = EXCLUDED.role,
             status = EXCLUDED.status, tenant_id = EXCLUDED.tenant_id`,
      [id, email, name, role, tenant],
    );
    return id;
  }

  beforeAll(async () => {
    client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
  });

  beforeEach(async () => {
    await q('BEGIN');
    tenant = `test_tenant_jobs_${randomUUID().slice(0, 8)}`;
    await q(
      `INSERT INTO public.tenant_workspaces (id, name, short_name, headquarters, license_no, status)
       VALUES ($1, $1, $1, 'Test City', 'TEST-LICENSE', 'Active')`,
      [tenant],
    );
    await q(`INSERT INTO public.alert_rules (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`, [tenant]);
    customer = await createUser('CUSTOMER', 'Asha Customer');
    admin = await createUser('ADMIN', 'Ada Admin');
    await createUser('FINANCE_ANALYST', 'Fin Analyst');
    await createUser('SUPPORT_EXECUTIVE', 'Sam Support');
    // Other rows in the test database must not crowd out this test's rows.
    await q(`UPDATE public.notifications SET email_status = 'SENT' WHERE email_status IN ('PENDING', 'FAILED')`);
  });

  afterEach(async () => {
    await q('ROLLBACK');
  });

  const notify = (userId: string | null, role: string | null, severity = 'NORMAL') =>
    one<string>(`SELECT public.create_notification($1, $2, $3, $4, 'T', 'B', '/x', NULL) AS v`, [
      tenant,
      userId,
      role,
      severity,
    ]);

  // ---------------------------------------------------------------- dispatch
  it('dispatch claimed twice -> each notification handed out once, emails resolved', async () => {
    const personal = await notify(customer, null);
    const team = await notify(null, 'ADMIN', 'RED');

    type Claimed = { id: string; emails: string[]; attempt: number };
    const first = await one<Claimed[]>(`SELECT public.claim_notification_emails(50) AS v`);
    const second = await one<Claimed[]>(`SELECT public.claim_notification_emails(50) AS v`);

    const mine = first.filter((n) => [personal, team].includes(n.id));
    expect(mine).toHaveLength(2);
    expect(second.filter((n) => [personal, team].includes(n.id))).toHaveLength(0);

    const adminEmail = await one<string>(`SELECT email AS v FROM public.profiles WHERE id = $1`, [admin]);
    expect(mine.find((n) => n.id === team)!.emails).toEqual([adminEmail]);
    expect(mine.every((n) => n.attempt === 1)).toBe(true);
  });

  it('FAILED is retried after the lease, up to the max attempts; SENT is final', async () => {
    const id = await notify(customer, null);
    await one(`SELECT public.claim_notification_emails(50, 2) AS v`);
    expect(await one(`SELECT public.complete_notification_email($1, 'FAILED', 'boom') AS v`, [id])).toBe(true);

    // lease cleared on complete -> attempt 2 can be claimed now
    const retry = await one<{ id: string }[]>(`SELECT public.claim_notification_emails(50, 2) AS v`);
    expect(retry.map((n) => n.id)).toContain(id);
    await one(`SELECT public.complete_notification_email($1, 'FAILED', 'boom') AS v`, [id]);

    // 2 attempts used -> not claimed again
    const none = await one<{ id: string }[]>(`SELECT public.claim_notification_emails(50, 2) AS v`);
    expect(none.map((n) => n.id)).not.toContain(id);
    expect(await one(`SELECT email_status AS v FROM public.notifications WHERE id = $1`, [id])).toBe('FAILED');
  });

  // ---------------------------------------------------------------- explanations
  it('alert explanation: claimed once, first save wins', async () => {
    const alertId = await one<string>(
      `SELECT public.raise_alert($1, $2, 'LARGE_TXN', 'RED', $3, NULL, '{}'::jsonb) AS v`,
      [tenant, customer, `TXN-J-${randomUUID()}`],
    );
    const first = await one<{ id: string }[]>(`SELECT public.claim_alerts_for_explanation(50) AS v`);
    const second = await one<{ id: string }[]>(`SELECT public.claim_alerts_for_explanation(50) AS v`);
    expect(first.map((a) => a.id)).toContain(alertId);
    expect(second.map((a) => a.id)).not.toContain(alertId);

    expect(await one(`SELECT public.save_alert_explanation($1, 'First.') AS v`, [alertId])).toBe(true);
    expect(await one(`SELECT public.save_alert_explanation($1, 'Second.') AS v`, [alertId])).toBe(false);
    expect(await one(`SELECT ai_explanation AS v FROM public.alerts WHERE id = $1`, [alertId])).toBe('First.');
  });

  // ---------------------------------------------------------------- escalation
  it('RED alert open > 15 min -> one ADMIN notification, only once', async () => {
    const alertId = await one<string>(
      `SELECT public.raise_alert($1, $2, 'BURST', 'RED', $3, NULL, '{"customer_name":"Asha"}'::jsonb) AS v`,
      [tenant, customer, `TXN-J-${randomUUID()}`],
    );
    await q(`UPDATE public.alerts SET created_at = now() - INTERVAL '20 minutes' WHERE id = $1`, [alertId]);

    await q(`SELECT public.escalate_red_alerts()`);
    await q(`SELECT public.escalate_red_alerts()`);

    const rows = await q<{ title: string; recipient_role: string }>(
      `SELECT title, recipient_role FROM public.notifications WHERE alert_id = $1 AND title = 'RED alert not acknowledged'`,
      [alertId],
    );
    expect(rows).toEqual([{ title: 'RED alert not acknowledged', recipient_role: 'ADMIN' }]);
  });

  it('RED alert younger than the escalation time, or acknowledged -> no escalation', async () => {
    const fresh = await one<string>(
      `SELECT public.raise_alert($1, $2, 'BURST', 'RED', $3, NULL, '{}'::jsonb) AS v`,
      [tenant, customer, `TXN-J-${randomUUID()}`],
    );
    const acked = await one<string>(
      `SELECT public.raise_alert($1, $2, 'LARGE_TXN', 'RED', $3, NULL, '{}'::jsonb) AS v`,
      [tenant, customer, `TXN-J-${randomUUID()}`],
    );
    await q(`UPDATE public.alerts SET created_at = now() - INTERVAL '20 minutes', status = 'ACKNOWLEDGED' WHERE id = $1`, [acked]);

    await q(`SELECT public.escalate_red_alerts()`);
    expect(await q(`SELECT 1 FROM public.alerts WHERE id IN ($1, $2) AND escalated_at IS NOT NULL`, [fresh, acked])).toHaveLength(0);
  });

  // ---------------------------------------------------------------- onboarding
  it('onboarding incomplete 25 h -> 1 reminder; after max -> support notified once', async () => {
    await q(`UPDATE public.alert_rules SET max_onboarding_reminders = 1 WHERE tenant_id = $1`, [tenant]);
    await q(
      `INSERT INTO public.onboarding_progress (user_id, tenant_id, steps, started_at)
       VALUES ($1, $2, '{"profile":true,"kyc_upload":false,"ocr_verified":false,"first_login_done":true}', now() - INTERVAL '25 hours')`,
      [customer, tenant],
    );

    const candidates = await one<{ user_id: string; missing_steps: string[] }[]>(
      `SELECT public.onboarding_reminder_candidates(200) AS v`,
    );
    const mine = candidates.find((c) => c.user_id === customer);
    expect(mine?.missing_steps).toEqual(['kyc_upload', 'ocr_verified']);

    expect(await one(`SELECT public.record_onboarding_reminder($1, 'Finish', 'Please upload KYC.') AS v`, [customer])).not.toBeNull();
    // second run in the same window: nothing
    expect(await one(`SELECT public.record_onboarding_reminder($1, 'Finish', 'Please upload KYC.') AS v`, [customer])).toBeNull();
    expect(
      await q(`SELECT 1 FROM public.notifications WHERE recipient_user_id = $1 AND title = 'Finish'`, [customer]),
    ).toHaveLength(1);

    // max (1) reached; 24 h after the last reminder support is told, once
    await q(`UPDATE public.onboarding_progress SET last_reminder_at = now() - INTERVAL '25 hours' WHERE user_id = $1`, [customer]);
    await q(`SELECT public.notify_stalled_onboarding()`);
    await q(`SELECT public.notify_stalled_onboarding()`);
    const support = await q<{ recipient_role: string }>(
      `SELECT recipient_role FROM public.notifications WHERE tenant_id = $1 AND title = 'Customer has not finished sign-up'`,
      [tenant],
    );
    expect(support).toEqual([{ recipient_role: 'SUPPORT_EXECUTIVE' }]);
  });

  // ---------------------------------------------------------------- daily report
  it('daily report stored once; ADMIN + FINANCE_ANALYST notified; customer cannot read it', async () => {
    const date = await one<string>(`SELECT ((timezone('Asia/Kolkata', now()))::date)::text AS v`);
    await one(`SELECT public.raise_alert($1, $2, 'LARGE_TXN', 'RED', $3, NULL, '{}'::jsonb) AS v`, [
      tenant,
      customer,
      `TXN-J-${randomUUID()}`,
    ]);

    const stats = await one<{ alerts_total: number; alerts_by_rule: Record<string, number> }>(
      `SELECT public.daily_report_stats($1, $2::date) AS v`,
      [tenant, date],
    );
    expect(stats.alerts_total).toBe(1);
    expect(stats.alerts_by_rule).toEqual({ LARGE_TXN: 1 });

    expect(await one<string[]>(`SELECT public.daily_report_tenants($1::date) AS v`, [date])).toContain(tenant);
    const id = await one(`SELECT public.store_daily_report($1, $2::date, 'Report', $3::jsonb, NULL) AS v`, [tenant, date, stats]);
    expect(id).not.toBeNull();
    expect(await one(`SELECT public.store_daily_report($1, $2::date, 'Again', '{}'::jsonb, NULL) AS v`, [tenant, date])).toBeNull();
    expect(await one<string[]>(`SELECT public.daily_report_tenants($1::date) AS v`, [date])).not.toContain(tenant);

    const roles = await q<{ recipient_role: string }>(
      `SELECT recipient_role FROM public.notifications WHERE tenant_id = $1 AND link = '/admin/reports' ORDER BY 1`,
      [tenant],
    );
    expect(roles.map((r) => r.recipient_role)).toEqual(['ADMIN', 'FINANCE_ANALYST']);

    // RLS: the customer sees no reports
    await q(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: customer, role: 'authenticated' })]);
    await q(`SET LOCAL ROLE authenticated`);
    const visible = await q(`SELECT 1 FROM public.daily_reports WHERE tenant_id = $1`, [tenant]);
    await q(`RESET ROLE`);
    expect(visible).toHaveLength(0);
  });

  it('daily report stats list each transaction alert (RED first) and leave out ticket / KYC alerts', async () => {
    const date = await one<string>(`SELECT ((timezone('Asia/Kolkata', now()))::date)::text AS v`);
    const orangeTxn = `TXN-J-${randomUUID()}`;
    const redTxn = `TXN-J-${randomUUID()}`;
    await one(`SELECT public.raise_alert($1, $2, 'COUNT_LIMIT', 'ORANGE', $3, NULL, '{}'::jsonb) AS v`, [tenant, customer, orangeTxn]);
    await one(`SELECT public.raise_alert($1, $2, 'LARGE_TXN', 'RED', $3, NULL, '{}'::jsonb) AS v`, [tenant, customer, redTxn]);
    await one(`SELECT public.raise_alert($1, $2, 'EMERGENCY_TICKET', 'RED', NULL, 'TCK-J-1', '{}'::jsonb) AS v`, [tenant, customer]);
    await one(`SELECT public.raise_alert($1, $2, 'KYC_MISSING', 'ORANGE', NULL, NULL, '{}'::jsonb) AS v`, [tenant, customer]);

    type Item = { severity: string; rule: string; reason: string; transaction_id: string; customer: string; customer_ref: string; status: string; escalated: boolean };
    const stats = await one<{ alert_items: Item[]; alert_items_total: number }>(
      `SELECT public.daily_report_stats($1, $2::date) AS v`,
      [tenant, date],
    );
    expect(stats.alert_items_total).toBe(2);
    expect(stats.alert_items.map((i) => `${i.severity}:${i.rule}:${i.transaction_id}`)).toEqual([
      `RED:LARGE_TXN:${redTxn}`,
      `ORANGE:COUNT_LIMIT:${orangeTxn}`,
    ]);
    expect(stats.alert_items[0]).toMatchObject({
      reason: 'Large transaction',
      customer: 'Asha Customer',
      customer_ref: customer,
      status: 'OPEN',
      escalated: false,
    });
  });

  // ---------------------------------------------------------------- RED alert SMS
  describe('RED alert SMS', () => {
    type Claimed = { id: string; notification_id: string; phone: string | null; attempt: number };
    const claimSms = () => one<Claimed[]>(`SELECT public.claim_sms_deliveries(200, 3) AS v`);
    const deliveriesFor = (notificationId: string) =>
      q<{ user_id: string; phone: string | null; status: string; error: string | null }>(
        `SELECT user_id, phone, status, error FROM public.sms_deliveries WHERE notification_id = $1 ORDER BY user_id`,
        [notificationId],
      );

    beforeEach(async () => {
      // Other rows in the test database must not crowd out this test's rows.
      await q(`UPDATE public.sms_deliveries SET status = 'SENT' WHERE status IN ('PENDING', 'FAILED')`);
      await q(`UPDATE public.notifications SET sms_queued_at = now() WHERE severity = 'RED' AND sms_queued_at IS NULL`);
    });

    it('normalizes phone numbers (India default), invalid -> NULL', async () => {
      const cases: [string | null, string | null][] = [
        ['98765 43210', '+919876543210'],
        ['098765-43210', '+919876543210'],
        ['919876543210', '+919876543210'],
        ['+91 (98765) 43210', '+919876543210'],
        ['0044 20 7946 0958', '+442079460958'],
        ['+1 415 555 0100', '+14155550100'],
        ['12345', null],
        ['5876543210', null], // Indian mobiles start with 6-9
        ['', null],
        [null, null],
      ];
      for (const [input, expected] of cases) {
        expect(await one(`SELECT public.normalize_phone_e164($1) AS v`, [input])).toBe(expected);
      }
    });

    it('off by default: a RED notification creates no SMS', async () => {
      await q(`UPDATE public.profiles SET phone = '9876543210' WHERE id = $1`, [admin]);
      const id = await notify(null, 'ADMIN', 'RED');
      expect((await claimSms()).filter((d) => d.notification_id === id)).toHaveLength(0);
      expect(await deliveriesFor(id)).toHaveLength(0);
    });

    it('enabled: one SMS per staff member of the role, handed out once; no phone -> SKIPPED', async () => {
      await q(`UPDATE public.alert_rules SET sms_enabled = TRUE WHERE tenant_id = $1`, [tenant]);
      await q(`UPDATE public.profiles SET phone = '98765 43210' WHERE id = $1`, [admin]);
      const admin2 = await createUser('ADMIN', 'Ada Two');
      await q(`UPDATE public.profiles SET phone = NULL WHERE id = $1`, [admin2]); // sign-up fills in a default number
      const id = await notify(null, 'ADMIN', 'RED');

      const first = (await claimSms()).filter((d) => d.notification_id === id);
      expect(first).toEqual([expect.objectContaining({ phone: '+919876543210', attempt: 1 })]);
      expect((await claimSms()).filter((d) => d.notification_id === id)).toHaveLength(0);

      const rows = await deliveriesFor(id);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.user_id === admin2)).toMatchObject({ status: 'SKIPPED', error: 'No valid phone number.' });
    });

    it('never texts customers; ORANGE/NORMAL and old RED notifications are ignored', async () => {
      await q(`UPDATE public.alert_rules SET sms_enabled = TRUE WHERE tenant_id = $1`, [tenant]);
      await q(`UPDATE public.profiles SET phone = '9876543210' WHERE id IN ($1, $2)`, [admin, customer]);
      const toCustomer = await notify(customer, null, 'RED');
      const orange = await notify(null, 'ADMIN', 'ORANGE');
      const old = await notify(null, 'ADMIN', 'RED');
      await q(`UPDATE public.notifications SET created_at = now() - INTERVAL '2 hours' WHERE id = $1`, [old]);

      await claimSms();
      expect(await deliveriesFor(toCustomer)).toHaveLength(0);
      expect(await deliveriesFor(orange)).toHaveLength(0);
      expect(await deliveriesFor(old)).toHaveLength(0);
    });

    it('hourly cap: deliveries over max_sms_per_hour are SKIPPED', async () => {
      await q(`UPDATE public.alert_rules SET sms_enabled = TRUE, max_sms_per_hour = 1 WHERE tenant_id = $1`, [tenant]);
      const admin2 = await createUser('ADMIN', 'Ada Two');
      await q(`UPDATE public.profiles SET phone = '9876543210' WHERE id IN ($1, $2)`, [admin, admin2]);
      const id = await notify(null, 'ADMIN', 'RED');

      await claimSms();
      const statuses = (await deliveriesFor(id)).map((r) => r.status).sort();
      expect(statuses).toEqual(['PENDING', 'SKIPPED']);
      expect((await deliveriesFor(id)).find((r) => r.status === 'SKIPPED')!.error).toBe('Hourly SMS cap reached.');
    });

    it('FAILED is retried up to the max attempts; SENT is final and audited', async () => {
      await q(`UPDATE public.alert_rules SET sms_enabled = TRUE WHERE tenant_id = $1`, [tenant]);
      await q(`UPDATE public.profiles SET phone = '9876543210' WHERE id = $1`, [admin]);
      const id = await notify(null, 'ADMIN', 'RED');

      const [d] = (await claimSms()).filter((x) => x.notification_id === id);
      expect(await one(`SELECT public.complete_sms_delivery($1, 'FAILED', NULL, 'Twilio HTTP 503') AS v`, [d!.id])).toBe(true);
      const [retry] = (await claimSms()).filter((x) => x.notification_id === id);
      expect(retry).toMatchObject({ id: d!.id, attempt: 2 });

      expect(await one(`SELECT public.complete_sms_delivery($1, 'SENT', 'SM123', NULL) AS v`, [d!.id])).toBe(true);
      expect(await one(`SELECT public.complete_sms_delivery($1, 'FAILED', NULL, 'late') AS v`, [d!.id])).toBe(false);
      expect(await one(`SELECT status AS v FROM public.sms_deliveries WHERE id = $1`, [d!.id])).toBe('SENT');
      expect(await q(`SELECT 1 FROM public.audit_logs WHERE target = $1 AND action = 'SMS_SENT'`, [`sms:${d!.id}`])).toHaveLength(1);
    });

    it('a logged-in ADMIN cannot read sms_deliveries or call the SMS functions', async () => {
      await q(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: admin, role: 'authenticated' })]);
      await q(`SET LOCAL ROLE authenticated`);
      for (const sql of [
        `SELECT 1 FROM public.sms_deliveries LIMIT 1`,
        `SELECT public.claim_sms_deliveries(50)`,
        `SELECT public.complete_sms_delivery(gen_random_uuid(), 'SENT')`,
      ]) {
        await q('SAVEPOINT s');
        await expect(q(sql)).rejects.toThrow(/permission denied/);
        await q('ROLLBACK TO SAVEPOINT s');
      }
      await q(`RESET ROLE`);
    });
  });

  it('job functions cannot be called by a logged-in user', async () => {
    await q(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: admin, role: 'authenticated' })]);
    await q(`SET LOCAL ROLE authenticated`);
    await q('SAVEPOINT s');
    await expect(q(`SELECT public.claim_notification_emails(50)`)).rejects.toThrow(/permission denied/);
    await q('ROLLBACK TO SAVEPOINT s');
    await q(`RESET ROLE`);
  });
});
