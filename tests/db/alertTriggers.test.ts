import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Database tests for spec section 3.5 (step 3 triggers) and the role isolation in 3.2/3.3.
 *
 * Runs ONLY when TEST_DATABASE_URL points at a Postgres that already has both
 * migrations applied: a separate Supabase test project or local `supabase start`
 * (postgresql://postgres:postgres@127.0.0.1:54322/postgres). Never the production project.
 *
 * Every test runs inside BEGIN ... ROLLBACK, so nothing is left behind.
 */
const DB_URL = process.env.TEST_DATABASE_URL;

type Role = 'ADMIN' | 'FINANCE_ANALYST' | 'SUPPORT_EXECUTIVE' | 'CUSTOMER';
interface Fixture {
  tenantA: string;
  tenantB: string;
  customer: string;
  customer2: string;
  customerB: string;
  finance: string;
  support: string;
  admin: string;
}

describe.skipIf(!DB_URL)('alert triggers (database)', () => {
  let client: pg.Client;
  let fx: Fixture;

  const q = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    (await client.query<T>(sql, params)).rows;

  async function createTenant(id: string) {
    await q(
      `INSERT INTO public.tenant_workspaces (id, name, short_name, headquarters, license_no, status)
       VALUES ($1, $1, $1, 'Test City', 'TEST-LICENSE', 'Active')`,
      [id],
    );
    await q(`INSERT INTO public.alert_rules (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`, [id]);
  }

  async function createUser(tenant: string, role: Role, name: string): Promise<string> {
    const id = randomUUID();
    const email = `${role.toLowerCase()}-${id.slice(0, 8)}@test.finova.invalid`;
    await q(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1, $2, $3)`, [
      id,
      email,
      JSON.stringify({ tenant_id: tenant, name }),
    ]);
    // handle_new_user() may already have created a CUSTOMER profile; force the test values.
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

  async function insertTxn(userId: string, tenant: string, amount: number, currency = 'INR') {
    await q(
      `INSERT INTO public.transactions (id, user_id, tenant_id, amount, currency, merchant, reference_no)
       VALUES ($1, $2, $3, $4, $5, 'Test Merchant', 'TEST')`,
      [`TXN-T-${randomUUID()}`, userId, tenant, amount, currency],
    );
  }

  async function insertTicket(userId: string, tenant: string, fields: Record<string, string>) {
    const ticketId = `TCK-T-${randomUUID().slice(0, 8)}`;
    await q(
      `INSERT INTO public.support_tickets
         (ticket_id, user_id, tenant_id, customer_name, subject, category, priority, notes, assigned_executive)
       VALUES ($1, $2, $3, 'Test Customer', $4, $5, $6, $7, 'Unassigned')`,
      [
        ticketId,
        userId,
        tenant,
        fields.subject ?? 'Question',
        fields.category ?? 'General Inquiry',
        fields.priority ?? 'Medium',
        fields.notes ?? '',
      ],
    );
    return ticketId;
  }

  const alerts = (userId: string, rule?: string) =>
    q<{ rule_code: string; severity: string }>(
      `SELECT rule_code, severity FROM public.alerts WHERE customer_user_id = $1 ${rule ? 'AND rule_code = $2' : ''}`,
      rule ? [userId, rule] : [userId],
    );

  const notifications = (where: string, params: unknown[]) =>
    q<{ title: string; body: string; severity: string; recipient_role: string | null }>(
      `SELECT title, body, severity, recipient_role FROM public.notifications WHERE ${where}`,
      params,
    );

  /** Run the callback as a logged-in user (RLS applies), then switch back. */
  async function asUser<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    await q(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: 'authenticated' }),
    ]);
    await q(`SET LOCAL ROLE authenticated`);
    try {
      return await fn();
    } finally {
      await q(`RESET ROLE`);
      await q(`SELECT set_config('request.jwt.claims', '', true)`); // back to "no user session"
    }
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
    const suffix = randomUUID().slice(0, 8);
    const tenantA = `test_tenant_a_${suffix}`;
    const tenantB = `test_tenant_b_${suffix}`;
    await createTenant(tenantA);
    await createTenant(tenantB);
    fx = {
      tenantA,
      tenantB,
      customer: await createUser(tenantA, 'CUSTOMER', 'Asha Customer'),
      customer2: await createUser(tenantA, 'CUSTOMER', 'Ravi Customer'),
      customerB: await createUser(tenantB, 'CUSTOMER', 'Other Bank Customer'),
      finance: await createUser(tenantA, 'FINANCE_ANALYST', 'Fin Analyst'),
      support: await createUser(tenantA, 'SUPPORT_EXECUTIVE', 'Sam Support'),
      admin: await createUser(tenantA, 'ADMIN', 'Ada Admin'),
    };
  });

  afterEach(async () => {
    await q('ROLLBACK');
  });

  // ---------------------------------------------------------------- transactions
  it('21st transaction in a day -> exactly one COUNT_LIMIT alert; 22nd -> no duplicate', async () => {
    for (let i = 0; i < 20; i++) await insertTxn(fx.customer, fx.tenantA, 10);
    expect(await alerts(fx.customer, 'COUNT_LIMIT')).toHaveLength(0);

    await insertTxn(fx.customer, fx.tenantA, 10);
    expect(await alerts(fx.customer, 'COUNT_LIMIT')).toEqual([{ rule_code: 'COUNT_LIMIT', severity: 'ORANGE' }]);

    await insertTxn(fx.customer, fx.tenantA, 10);
    expect(await alerts(fx.customer, 'COUNT_LIMIT')).toHaveLength(1);
  });

  it('5 transactions in 60 s -> one BURST RED alert, finance + admin notified', async () => {
    // Make the count rule unreachable so only BURST fires.
    await q(`UPDATE public.alert_rules SET max_txn_count_per_day = 1000 WHERE tenant_id = $1`, [fx.tenantA]);
    for (let i = 0; i < 4; i++) await insertTxn(fx.customer, fx.tenantA, 10);
    expect(await alerts(fx.customer, 'BURST')).toHaveLength(0);

    await insertTxn(fx.customer, fx.tenantA, 10);
    await insertTxn(fx.customer, fx.tenantA, 10); // 6th in the same window: no second alert
    expect(await alerts(fx.customer, 'BURST')).toEqual([{ rule_code: 'BURST', severity: 'RED' }]);

    const team = await notifications(`tenant_id = $1 AND recipient_role IS NOT NULL AND title = 'Burst of transactions'`, [
      fx.tenantA,
    ]);
    expect(team.map((n) => n.recipient_role).sort()).toEqual(['ADMIN', 'FINANCE_ANALYST']);
  });

  it('large transaction -> LARGE_TXN RED; customer only gets a neutral "Was this you?"', async () => {
    await insertTxn(fx.customer, fx.tenantA, 1_500_000);
    expect(await alerts(fx.customer, 'LARGE_TXN')).toEqual([{ rule_code: 'LARGE_TXN', severity: 'RED' }]);

    // LARGE_TXN and AMOUNT_LIMIT both fire, but the customer gets ONE message.
    const mine = await notifications('recipient_user_id = $1', [fx.customer]);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.title).toBe('Was this you?');
    expect(mine[0]!.body).toContain('Was this you?');
    expect(mine[0]!.body).not.toMatch(/\d|limit|threshold|score|INR/i);
  });

  it('converts foreign currency to INR before the amount rules', async () => {
    const [{ inr }] = await q<{ inr: string | null }>(`SELECT public.amount_to_inr(100, 'USD') AS inr`);
    expect(inr).not.toBeNull();
    expect(Number(inr)).toBeGreaterThan(100);

    const [{ none }] = await q<{ none: string | null }>(`SELECT public.amount_to_inr(100, 'XXX') AS none`);
    expect(none).toBeNull();
  });

  // ---------------------------------------------------------------- tickets
  it('"card stolen" ticket -> RED alert + support and admin notified, auto-assigned', async () => {
    const ticketId = await insertTicket(fx.customer, fx.tenantA, { subject: 'My card stolen yesterday' });

    expect(await alerts(fx.customer, 'EMERGENCY_TICKET')).toEqual([{ rule_code: 'EMERGENCY_TICKET', severity: 'RED' }]);
    const team = await notifications(`tenant_id = $1 AND title = $2`, [fx.tenantA, `Emergency ticket ${ticketId}`]);
    expect(team.map((n) => `${n.recipient_role}:${n.severity}`).sort()).toEqual(['ADMIN:RED', 'SUPPORT_EXECUTIVE:RED']);

    const [{ assigned_executive }] = await q<{ assigned_executive: string }>(
      `SELECT assigned_executive FROM public.support_tickets WHERE ticket_id = $1`,
      [ticketId],
    );
    expect(assigned_executive).toBe('Sam Support');
  });

  it('normal ticket -> NORMAL notification to support only, no alert', async () => {
    const ticketId = await insertTicket(fx.customer, fx.tenantA, { subject: 'How do I change my address?' });
    expect(await alerts(fx.customer, 'EMERGENCY_TICKET')).toHaveLength(0);
    const team = await notifications(`tenant_id = $1 AND title = $2`, [fx.tenantA, `New ticket ${ticketId}`]);
    expect(team).toEqual([expect.objectContaining({ recipient_role: 'SUPPORT_EXECUTIVE', severity: 'NORMAL' })]);
  });

  it('Urgent priority counts as an emergency', async () => {
    await insertTicket(fx.customer, fx.tenantA, { subject: 'Need help', priority: 'Urgent' });
    expect(await alerts(fx.customer, 'EMERGENCY_TICKET')).toHaveLength(1);
  });

  it('resolving a ticket -> one SUCCESS notification to the customer', async () => {
    const ticketId = await insertTicket(fx.customer, fx.tenantA, { subject: 'Statement copy' });
    await q(`UPDATE public.support_tickets SET status = 'Resolved' WHERE ticket_id = $1`, [ticketId]);
    await q(`UPDATE public.support_tickets SET csat_rating = 5 WHERE ticket_id = $1`, [ticketId]); // no repeat

    const mine = await notifications('recipient_user_id = $1', [fx.customer]);
    expect(mine).toEqual([
      expect.objectContaining({ severity: 'SUCCESS', body: `Your ticket ${ticketId} has been resolved.` }),
    ]);
  });

  // ---------------------------------------------------------------- KYC gate
  it('transfer without verified KYC -> KYC01 + 2 notifications (once per day)', async () => {
    const result = await asUser(fx.customer, () =>
      q<{ r: { allowed: boolean; code: string } }>(`SELECT public.kyc_gate_check($1, 'transfer') AS r`, [fx.customer]),
    );
    expect(result[0]!.r).toMatchObject({ allowed: false, code: 'KYC01' });

    const sent = await notifications(`tenant_id = $1 AND (recipient_user_id = $2 OR recipient_role = 'ADMIN')`, [
      fx.tenantA,
      fx.customer,
    ]);
    expect(sent).toHaveLength(2);
    expect(await alerts(fx.customer, 'KYC_MISSING')).toEqual([{ rule_code: 'KYC_MISSING', severity: 'ORANGE' }]);

    // Hard guard raises SQLSTATE KYC01.
    await q('SAVEPOINT kyc');
    const err = await q(`SELECT public.assert_kyc_verified($1)`, [fx.customer]).catch((e: { code?: string }) => e);
    await q('ROLLBACK TO SAVEPOINT kyc');
    expect((err as { code?: string }).code).toBe('KYC01');

    // Second attempt the same day: still held, no new notifications.
    await q(`SELECT public.kyc_gate_check($1, 'transfer')`, [fx.customer]);
    expect(await notifications(`recipient_user_id = $1`, [fx.customer])).toHaveLength(1);
  });

  it('verified KYC -> allowed, no alert', async () => {
    await q(`INSERT INTO public.kyc_records (id, user_id, tenant_id, status) VALUES ($1, $2, $3, 'Verified')`, [
      `KYC-T-${randomUUID().slice(0, 8)}`,
      fx.customer,
      fx.tenantA,
    ]);
    const [{ r }] = await q<{ r: { allowed: boolean } }>(`SELECT public.kyc_gate_check($1) AS r`, [fx.customer]);
    expect(r.allowed).toBe(true);
    await q(`SELECT public.assert_kyc_verified($1)`, [fx.customer]); // does not raise
    expect(await alerts(fx.customer, 'KYC_MISSING')).toHaveLength(0);
  });

  it('a customer cannot run the KYC gate for another customer', async () => {
    await q('SAVEPOINT gate');
    const err = await asUser(fx.customer, () =>
      q(`SELECT public.kyc_gate_check($1)`, [fx.customer2]).catch((e: { code?: string }) => e),
    );
    await q('ROLLBACK TO SAVEPOINT gate');
    expect((err as { code?: string }).code).toBe('42501');
  });

  // ---------------------------------------------------------------- isolation (RLS)
  it('customer cannot read another customer\'s notifications', async () => {
    await insertTxn(fx.customer2, fx.tenantA, 1_500_000);
    const seen = await asUser(fx.customer, () => q(`SELECT id FROM public.notifications`));
    expect(seen).toHaveLength(0);
    const own = await asUser(fx.customer2, () => q(`SELECT id FROM public.notifications`));
    expect(own).toHaveLength(1);
  });

  it('customers cannot read alerts at all', async () => {
    await insertTxn(fx.customer, fx.tenantA, 1_500_000);
    expect(await asUser(fx.customer, () => q(`SELECT id FROM public.alerts`))).toHaveLength(0);
  });

  it('support cannot read finance alerts; finance cannot read ticket alerts', async () => {
    await insertTxn(fx.customer, fx.tenantA, 1_500_000);
    await insertTicket(fx.customer, fx.tenantA, { subject: 'Account hacked' });

    const supportSees = await asUser(fx.support, () => q<{ rule_code: string }>(`SELECT rule_code FROM public.alerts`));
    expect(supportSees.map((a) => a.rule_code)).toEqual(['EMERGENCY_TICKET']);

    const financeSees = await asUser(fx.finance, () => q<{ rule_code: string }>(`SELECT rule_code FROM public.alerts`));
    expect(financeSees.map((a) => a.rule_code)).not.toContain('EMERGENCY_TICKET');
    expect(financeSees.map((a) => a.rule_code)).toContain('LARGE_TXN');
  });

  it('tenant A staff cannot see tenant B alerts or notifications', async () => {
    await insertTxn(fx.customerB, fx.tenantB, 1_500_000);
    const adminAlerts = await asUser(fx.admin, () => q(`SELECT id FROM public.alerts`));
    const adminNotes = await asUser(fx.admin, () => q(`SELECT id FROM public.notifications`));
    expect(adminAlerts).toHaveLength(0);
    expect(adminNotes).toHaveLength(0);
  });

  // ---------------------------------------------------------------- audit
  it('writes audit_logs for alerts and notifications (even with no user session)', async () => {
    await insertTxn(fx.customer, fx.tenantA, 1_500_000);
    const rows = await q<{ action: string }>(
      `SELECT action FROM public.audit_logs WHERE tenant_id = $1
         AND action IN ('ALERT_CREATED_LARGE_TXN', 'NOTIFICATION_CREATED')`,
      [fx.tenantA],
    );
    expect(rows.map((r) => r.action)).toContain('ALERT_CREATED_LARGE_TXN');
    expect(rows.map((r) => r.action)).toContain('NOTIFICATION_CREATED');
  });
});
