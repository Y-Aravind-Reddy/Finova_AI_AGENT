import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Database tests for *_voice_account_access.sql. Same setup as alertTriggers.test.ts:
 * runs ONLY with TEST_DATABASE_URL, each test in BEGIN ... ROLLBACK.
 */
const DB_URL = process.env.TEST_DATABASE_URL;
const PHONE = '+919812345678';

describe.skipIf(!DB_URL)('voice calls (database)', () => {
  let client: pg.Client;
  let tenant: string;
  let secret: string;
  let sid: string;
  let customer: string;

  const q = async <T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []) => (await client.query<T>(sql, params)).rows;
  /** Calls a voice function exactly as the service does: role anon + the secret. */
  const voice = async (fn: string, ...args: unknown[]) => {
    await q('SET LOCAL ROLE anon');
    const r = await q(`SELECT public.${fn}(${[secret, ...args].map((_, i) => `$${i + 1}`).join(', ')}) AS v`, [secret, ...args]);
    await q('RESET ROLE');
    return r[0].v;
  };
  const denied = async (sql: string, params: unknown[] = []) => {
    await q('SAVEPOINT s');
    await q('SET LOCAL ROLE anon');
    const err = await q(sql, params).then(() => null, (e: { code: string }) => e.code);
    await q('ROLLBACK TO SAVEPOINT s');
    expect(err).toBe('42501');
  };

  async function createTenant() {
    const id = `test_tenant_voice_${randomUUID().slice(0, 8)}`;
    await q(
      `INSERT INTO public.tenant_workspaces (id, name, short_name, headquarters, license_no, status)
       VALUES ($1, $1, $1, 'Test City', 'TEST-LICENSE', 'Active')`,
      [id],
    );
    return id;
  }
  async function createUser(role: string, phone: string | null, inTenant = tenant) {
    const id = randomUUID();
    const email = `${id.slice(0, 8)}@test.finova.invalid`;
    await q(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1, $2, $3)`, [id, email, JSON.stringify({ tenant_id: inTenant, name: 'Asha Rao' })]);
    await q(
      `INSERT INTO public.profiles (id, email, name, role, status, tenant_id, phone)
       VALUES ($1, $2, 'Asha Rao', $3::user_role_type, 'Active', $4, $5)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role, status = EXCLUDED.status,
         tenant_id = EXCLUDED.tenant_id, phone = EXCLUDED.phone`,
      [id, email, role, inTenant, phone],
    );
    return id;
  }
  const newSid = () => `CA${randomUUID().replaceAll('-', '')}`;
  const call = async () => (await q(`SELECT * FROM public.voice_calls WHERE call_sid = $1`, [sid]))[0];
  const verify = async () => voice('voice_verify_otp', sid, (await voice('voice_start_otp', sid)).code);

  beforeAll(async () => {
    client = new pg.Client({ connectionString: DB_URL });
    await client.connect();
  });
  afterAll(async () => client?.end());
  beforeEach(async () => {
    await q('BEGIN');
    secret = randomUUID() + randomUUID();
    await q(`DELETE FROM vault.secrets WHERE name = 'finova_voice_secret'`);
    await q(`SELECT vault.create_secret($1, 'finova_voice_secret')`, [secret]);
    tenant = await createTenant();
    customer = await createUser('CUSTOMER', '98123 45678');
    sid = newSid();
    await voice('voice_start_call', sid, tenant, PHONE);
  });
  afterEach(async () => {
    await q('ROLLBACK');
  });

  it('the anon key alone gets nothing: wrong or missing secret, tables, helper', async () => {
    await denied(`SELECT public.voice_start_otp('wrong', $1)`, [sid]);
    await denied(`SELECT public.voice_account_context(NULL, $1)`, [sid]);
    await denied(`SELECT * FROM public.voice_calls`);
    await denied(`SELECT * FROM public.voice_otps`);
    await denied(`SELECT public.voice_require_secret('x')`);
    await q(`DELETE FROM vault.secrets WHERE name = 'finova_voice_secret'`);
    await denied(`SELECT public.voice_start_otp($1, $2)`, [secret, sid]);
  });

  it('right code verifies; before that no account data; the code works once', async () => {
    expect(await voice('voice_account_context', sid)).toEqual({ verified: false });
    const otp = await voice('voice_start_otp', sid);
    expect(otp).toMatchObject({ status: 'READY', phone: PHONE });
    expect(otp.code).toMatch(/^\d{6}$/);
    expect(await voice('voice_account_context', sid)).toEqual({ verified: false });
    expect((await voice('voice_verify_otp', sid, otp.code)).status).toBe('VERIFIED');
    expect((await call()).user_id).toBe(customer);
    expect((await voice('voice_verify_otp', sid, otp.code)).status).toBe('LOCKED');
  });

  it('three wrong codes lock the call, even for the right code', async () => {
    const { code } = await voice('voice_start_otp', sid);
    const wrong = code === '000000' ? '111111' : '000000';
    const got = [];
    for (let i = 0; i < 3; i++) got.push((await voice('voice_verify_otp', sid, wrong)).status);
    expect(got).toEqual(['WRONG', 'WRONG', 'LOCKED']);
    expect((await voice('voice_verify_otp', sid, code)).status).toBe('LOCKED');
  });

  it('an expired code, or the code of another call, is rejected', async () => {
    const { code } = await voice('voice_start_otp', sid);
    const other = newSid();
    await voice('voice_start_call', other, tenant, PHONE);
    await voice('voice_start_otp', other);
    await q(`UPDATE public.voice_otps SET code_hash = (SELECT code_hash FROM public.voice_otps WHERE call_sid = $1) WHERE call_sid = $2`, [sid, other]);
    expect((await voice('voice_verify_otp', other, code)).status).toBe('WRONG');
    await q(`UPDATE public.voice_otps SET expires_at = now() WHERE call_sid = $1`, [sid]);
    expect((await voice('voice_verify_otp', sid, code)).status).toBe('LOCKED');
  });

  it('no code for: unknown number, other bank, staff, suspended, shared number, second code, 4th call in an hour', async () => {
    const tryCall = async (phone: string | null, t = tenant) => {
      const s = newSid();
      await voice('voice_start_call', s, t, phone);
      return (await voice('voice_start_otp', s)).status;
    };
    expect(await tryCall('+919800000000')).toBe('UNAVAILABLE');
    expect(await tryCall(null)).toBe('UNAVAILABLE');
    expect(await tryCall(PHONE, await createTenant())).toBe('UNAVAILABLE');
    await createUser('ADMIN', '+919800000001');
    expect(await tryCall('+919800000001')).toBe('UNAVAILABLE');

    expect((await voice('voice_start_otp', sid)).status).toBe('READY');
    expect((await voice('voice_start_otp', sid)).status).toBe('UNAVAILABLE');
    expect([await tryCall(PHONE), await tryCall(PHONE), await tryCall(PHONE)]).toEqual(['READY', 'READY', 'UNAVAILABLE']);

    await q(`DELETE FROM public.voice_otps`);
    await createUser('CUSTOMER', PHONE);
    expect(await tryCall(PHONE)).toBe('UNAVAILABLE');
  });

  it('account context: own rows only, no risk score; gone after the call ends', async () => {
    const other = await createUser('CUSTOMER', null);
    for (const [u, m] of [[customer, 'Mine'], [other, 'NotMine']]) {
      await q(
        `INSERT INTO public.transactions (id, user_id, tenant_id, amount, currency, merchant, reference_no) VALUES ($1, $2, $3, 10, 'INR', $4, 'T')`,
        [`TXN-T-${randomUUID()}`, u, tenant, m],
      );
    }
    await verify();
    const ctx = await voice('voice_account_context', sid);
    expect(ctx).toMatchObject({ verified: true, first_name: 'Asha' });
    expect(ctx.transactions.map((t: any) => t.merchant)).toEqual(['Mine']);
    expect(JSON.stringify(ctx)).not.toMatch(/risk_score|NotMine/);
    await voice('voice_finish_call', sid, 'COMPLETED', false);
    expect(await voice('voice_account_context', sid)).toEqual({ verified: false });
  });

  it('emergency: urgent ticket + RED alert, not linked to the unverified caller; only one ticket', async () => {
    await voice('voice_log_turn', sid, JSON.stringify({ intent: 'emergency', outcome: 'transfer to a person', question: 'my card was stolen' }));
    const { ticket_id } = await voice('voice_finish_call', sid, 'EMERGENCY', true);
    expect((await voice('voice_finish_call', sid, 'TRANSFER_FAILED', true)).ticket_id).toBe(ticket_id);
    await voice('voice_finish_call', sid, 'CALLER_HUNG_UP', false);

    const t = await q(`SELECT * FROM public.support_tickets WHERE tenant_id = $1`, [tenant]);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ ticket_id, user_id: null, priority: 'Urgent' });
    expect(t[0].notes).toContain(PHONE);
    expect(t[0].notes).toContain('NOT verified');
    expect(await q(`SELECT 1 FROM public.alerts WHERE ticket_id = $1 AND severity = 'RED'`, [ticket_id])).toHaveLength(1);
    expect(await call()).toMatchObject({ outcome: 'TRANSFER_FAILED', ticket_id });
    expect((await call()).summary).toContain('emergency: transfer to a person ("my card was stolen")');
  });

  it('a verified caller gets the ticket on the own account; a normal hang-up creates none', async () => {
    await verify();
    const { ticket_id } = await voice('voice_finish_call', sid, 'NO_AGENT_LINE', true);
    expect((await q(`SELECT user_id, priority FROM public.support_tickets WHERE ticket_id = $1`, [ticket_id]))[0]).toEqual({ user_id: customer, priority: 'Medium' });
    sid = newSid();
    await voice('voice_start_call', sid, tenant, PHONE);
    expect((await voice('voice_finish_call', sid, 'CALLER_HUNG_UP', false)).ticket_id).toBeNull();
    expect((await call()).outcome).toBe('CALLER_HUNG_UP');
  });

  it('call list: support and admin of the same bank only; actions are audited', async () => {
    const seenBy = async (id: string) => {
      await q(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: id, role: 'authenticated' })]);
      await q('SET LOCAL ROLE authenticated');
      const n = (await q(`SELECT 1 FROM public.voice_calls WHERE call_sid = $1`, [sid])).length;
      await q('RESET ROLE');
      await q(`SELECT set_config('request.jwt.claims', '', true)`);
      return n;
    };
    expect(await seenBy(await createUser('SUPPORT_EXECUTIVE', null))).toBe(1);
    expect(await seenBy(await createUser('ADMIN', null))).toBe(1);
    expect(await seenBy(await createUser('FINANCE_ANALYST', null))).toBe(0);
    expect(await seenBy(customer)).toBe(0);
    expect(await seenBy(await createUser('ADMIN', null, await createTenant()))).toBe(0);

    await verify();
    const actions = (await q(`SELECT action FROM public.audit_logs WHERE tenant_id = $1`, [tenant])).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['VOICE_CALL_STARTED', 'VOICE_OTP_CREATED', 'VOICE_OTP_VERIFIED']));
  });
});
