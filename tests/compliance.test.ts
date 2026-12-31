import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import type { AuthContext, Role } from '../src/auth.ts';
import { agentsForRole } from '../src/agents/router.ts';
import type { Generate } from '../src/agents/runAgent.ts';
import { kycFindings, ROLE_TOOLS, TOOLS } from '../src/agents/tools.ts';
import type { ToolContext } from '../src/agents/types.ts';
import { fakeSupabase } from './helpers/fakeSupabase.ts';

const TENANT = 'bank_a';
const OTHER = 'bank_b';
const ADMIN = '11111111-1111-4111-8111-111111111111';
const ASHA = '22222222-2222-4222-8222-222222222222';
const RAVI = '33333333-3333-4333-8333-333333333333';
const FOREIGN = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-12-31T20:00:00Z'); // already 2027-01-01 in India

function seed() {
  const person = (id: string, name: string, tenant_id = TENANT, role = 'CUSTOMER') => ({ id, name, tenant_id, role, status: 'Active' });
  const doc = (id: string, user_id: string, status: string, expiry_date: string | null, tenant_id = TENANT) => ({
    id, user_id, status, expiry_date, tenant_id, title: 'Passport', document_type: 'Passport', uploaded_at: '2026-12-01T00:00:00Z', rejection_reason: null,
  });
  return {
    profiles: [person(ASHA, 'Asha Rao'), person(RAVI, 'Ravi Rao'), person(FOREIGN, 'Asha Other', OTHER), person(ADMIN, 'Asha Admin', TENANT, 'ADMIN')],
    kyc_records: [
      doc('K1', ASHA, 'Verified', '2026-12-31'), // expired in India time
      doc('K2', ASHA, 'Under Review', null),
      doc('K3', RAVI, 'Verified', '2027-01-20'),
      doc('K4', FOREIGN, 'Verified', '2026-01-01', OTHER),
    ],
    onboarding_progress: [{ user_id: ASHA, tenant_id: TENANT, steps: { profile: true, kyc_upload: true, ocr_verified: false } }],
    alerts: [
      { id: 'A1', tenant_id: TENANT, customer_user_id: ASHA, rule_code: 'KYC_MISSING', status: 'OPEN', details: { action: 'transfer' }, alert_date: '2027-01-01', created_at: '2026-12-31T19:00:00Z' },
      { id: 'A2', tenant_id: OTHER, customer_user_id: ASHA, rule_code: 'KYC_MISSING', status: 'OPEN', details: {}, alert_date: '2027-01-01', created_at: '2026-12-31T19:00:00Z' },
    ],
    ai_chat_threads: [], ai_chat_messages: [],
  } as Record<string, Record<string, unknown>[]>;
}
const ctx = (): ToolContext => ({
  auth: { userId: ADMIN, email: 'a@bank.test', role: 'ADMIN', tenantId: TENANT, supabase: fakeSupabase(seed()).client },
  embed: async () => [],
  now: NOW,
});
const call = (name: string, args = {}) => TOOLS[name]!.handler(args, ctx()) as Promise<any>;

describe('KYC findings are decided by code', () => {
  it.each([
    [[], false, ['NO_DOCUMENTS']],
    [[{ status: 'Pending' }], false, ['NOT_VERIFIED', 'AWAITING_REVIEW']],
    [[{ status: 'Archived' }], false, ['NOT_VERIFIED']],
    [[{ status: 'Verified', expiry_date: null }], true, []],
    [[{ status: 'Verified', expiry_date: '2026-12-30' }], true, ['VERIFIED_DOCUMENT_EXPIRED']],
    [[{ status: 'Verified', expiry_date: '2026-12-31' }], true, ['VERIFIED_DOCUMENT_EXPIRING_SOON']],
    [[{ status: 'Verified', expiry_date: '2027-01-30' }], true, ['VERIFIED_DOCUMENT_EXPIRING_SOON']],
    [[{ status: 'Verified', expiry_date: '2027-01-31' }], true, []],
  ])('%j -> verified %s, %j', (docs, verified, findings) => {
    expect(kycFindings(docs, '2026-12-31')).toEqual({ verified, findings });
  });
});

describe('compliance tools', () => {
  it('get_customer_kyc: full file of one customer, own bank only', async () => {
    const out = await call('get_customer_kyc', { customer_id: ASHA });
    expect(out).toMatchObject({
      found: true,
      customer: { name: 'Asha Rao' },
      verified: true,
      findings: ['AWAITING_REVIEW', 'VERIFIED_DOCUMENT_EXPIRED'],
      ocr_step_done: false,
      missing_steps: ['KYC documents verified'],
      held_actions: [{ action: 'transfer', status: 'OPEN' }],
    });
    expect(out.documents.map((d: any) => d.id).sort()).toEqual(['K1', 'K2']);
  });

  it('name search finds customers of this bank only, never staff or another bank', async () => {
    expect(await call('get_customer_kyc', { name: 'asha' })).toMatchObject({ found: true, customer: { customer_id: ASHA } });
    const many = await call('get_customer_kyc', { name: 'rao' });
    expect(many.found).toBe(false);
    expect(many.matches).toHaveLength(2);
    expect(await call('get_customer_kyc', { customer_id: FOREIGN })).toMatchObject({ found: false });
  });

  it('a wildcard-only name is rejected', async () => {
    await expect(call('get_customer_kyc', { name: '%%%' })).rejects.toThrow('required');
    await expect(call('get_customer_kyc', { customer_id: 'x' })).rejects.toThrow('uuid');
  });

  it('list_expiring_kyc uses the India date and stays in the bank', async () => {
    const out = await call('list_expiring_kyc');
    expect(out.documents.map((d: any) => [d.customer, d.expired])).toEqual([['Asha Rao', true], ['Ravi Rao', false]]);
    expect((await call('list_expiring_kyc', { days: 0 })).count).toBe(1);
  });

  it('kyc_summary counts only this bank', async () => {
    expect(await call('kyc_summary')).toEqual({
      date: '2027-01-01',
      documents_by_status: { verified: 2, under_review: 1, pending: 0, archived: 0 },
      verified_but_expired: 1,
      actions_held_today: 1,
    });
  });
});

describe('talking to the Compliance Agent directly', () => {
  function app(role: Role) {
    const db = fakeSupabase(seed(), { check_ai_rate_limit_v218: () => true, agent_audit: () => null });
    const seen: string[][] = [];
    const generate: Generate = async (req) => {
      seen.push((req.config.tools![0] as { functionDeclarations: { name: string }[] }).functionDeclarations.map((d) => d.name));
      return { response: { text: 'ok' }, model: 'fake' };
    };
    const auth = { userId: ADMIN, email: 'a@bank.test', role, tenantId: TENANT, accessToken: 't', supabase: db.client } as AuthContext;
    return { seen, db, app: createApp({ agents: { authenticate: async () => ({ ok: true, auth }), generate, embed: async () => [], now: () => NOW } }) };
  }
  const chat = (a: ReturnType<typeof app>, agent?: unknown) => request(a.app).post('/api/agents/chat').send({ message: 'pending KYC?', agent });

  it('ADMIN may pick compliance and gets only its tools; the audit row names it', async () => {
    const a = app('ADMIN');
    const res = await chat(a, 'compliance');
    expect(res.status).toBe(200);
    expect(res.body.agent).toBe('compliance');
    expect(a.seen[0]).toEqual(ROLE_TOOLS.compliance);
    expect(a.db.rpcCalls.at(-1)!.args.p_target).toContain('agent:compliance');
  });

  it.each(['FINANCE_ANALYST', 'SUPPORT_EXECUTIVE', 'CUSTOMER'] as Role[])('%s -> 403, the model is not called', async (role) => {
    const a = app(role);
    expect((await chat(a, 'compliance')).status).toBe(403);
    expect((await chat(a, 'main')).status).toBe(403);
    expect(a.seen).toEqual([]);
  });

  it('unknown agent -> 400; no agent -> the default one', async () => {
    expect((await chat(app('ADMIN'), 'constructor')).status).toBe(400);
    expect((await chat(app('ADMIN'))).body.agent).toBe('main');
  });

  it('an ADMIN never gets the customer agent', () => {
    expect(agentsForRole('ADMIN')).toEqual(['main', 'finance', 'support', 'compliance']);
    expect(agentsForRole('CUSTOMER')).toEqual(['customer']);
  });
});
