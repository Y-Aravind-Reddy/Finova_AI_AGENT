import type { FunctionCall } from '@google/genai';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import type { AuthContext, AuthResult, Role } from '../src/auth.ts';
import { checkAnswer, checkQuestion, CUSTOMER_REFUSAL, CUSTOMER_SAFE_FALLBACK, OUT_OF_SCOPE } from '../src/agents/guardrail.ts';
import { agentForRole, AGENTS } from '../src/agents/router.ts';
import { MAX_TOOL_CALLS, runAgent, type Generate, type ModelResponse } from '../src/agents/runAgent.ts';
import { CUSTOMER_REVIEW_TEXT, POLICY_UNAVAILABLE, ROLE_TOOLS, sameTenant, TOOLS } from '../src/agents/tools.ts';
import { EMPTY_ANSWER, POLICY_FALLBACK_ANSWER } from '../src/routes/agents.ts';
import type { ToolContext } from '../src/agents/types.ts';
import { fakeSupabase } from './helpers/fakeSupabase.ts';

const TENANT = 'bank_a';
const OTHER_TENANT = 'bank_b';
const ME = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-18T06:00:00Z'); // 11:30 IST

function seed() {
  return {
    transactions: [
      { id: 'T1', tenant_id: TENANT, user_id: ME, merchant: 'Shop', amount: 100, currency: 'INR', status: 'Completed', is_flagged_fraud: false, risk_score: 12, created_at: '2026-12-17T10:00:00Z' },
      { id: 'T2', tenant_id: TENANT, user_id: ME, merchant: 'Big Buy', amount: 900000, currency: 'INR', status: 'On Hold', is_flagged_fraud: true, risk_score: 91, created_at: '2026-12-18T05:00:00Z' },
      { id: 'T3', tenant_id: TENANT, user_id: OTHER_CUSTOMER, merchant: 'Else', amount: 5, currency: 'INR', status: 'Completed', risk_score: 1, created_at: '2026-12-18T05:00:00Z' },
      { id: 'T4', tenant_id: OTHER_TENANT, user_id: ME, merchant: 'Wrong bank', amount: 5, currency: 'INR', status: 'Completed', risk_score: 1, created_at: '2026-12-18T05:00:00Z' },
    ],
    alerts: [
      { id: 'a0000000-0000-4000-8000-000000000001', tenant_id: TENANT, rule_code: 'LARGE_TXN', severity: 'RED', status: 'OPEN', alert_date: '2026-12-18', details: { customer_name: 'Asha' }, created_at: '2026-12-18T05:00:00Z' },
      { id: 'a0000000-0000-4000-8000-000000000002', tenant_id: OTHER_TENANT, rule_code: 'LARGE_TXN', severity: 'RED', status: 'OPEN', alert_date: '2026-12-18', details: {}, created_at: '2026-12-18T05:00:00Z' },
      { id: 'a0000000-0000-4000-8000-000000000003', tenant_id: TENANT, rule_code: 'EMERGENCY_TICKET', severity: 'RED', status: 'OPEN', ticket_id: 'TCK-2', alert_date: '2026-12-18', details: {}, created_at: '2026-12-18T05:00:00Z' },
    ],
    support_tickets: [
      { ticket_id: 'TCK-1', tenant_id: TENANT, user_id: ME, subject: 'Card question', priority: 'Low', status: 'Open', opened_at: '2026-12-17T01:00:00Z' },
      { ticket_id: 'TCK-2', tenant_id: TENANT, user_id: OTHER_CUSTOMER, subject: 'Money debited', priority: 'Medium', status: 'Open', opened_at: '2026-12-18T01:00:00Z' },
      { ticket_id: 'TCK-9', tenant_id: OTHER_TENANT, user_id: OTHER_CUSTOMER, subject: 'Other bank', priority: 'Urgent', status: 'Open', opened_at: '2026-12-16T01:00:00Z' },
    ],
    ai_chat_threads: [] as Record<string, unknown>[],
    ai_chat_messages: [] as Record<string, unknown>[],
  };
}

function ctxFor(role: Role, db = fakeSupabase(seed())): { ctx: ToolContext; db: ReturnType<typeof fakeSupabase> } {
  return {
    db,
    ctx: {
      auth: { userId: ME, email: 'me@bank.test', role, tenantId: TENANT, supabase: db.client },
      embed: async () => new Array(768).fill(0),
      now: NOW,
    },
  };
}

/** Scripted model: each call returns the next response. */
function scripted(...responses: ModelResponse[]) {
  const calls: Parameters<Generate>[0][] = [];
  const generate: Generate = async (req) => {
    calls.push(structuredClone(req));
    const r = responses[Math.min(calls.length - 1, responses.length - 1)]!;
    return { response: r, model: 'fake-model' };
  };
  return { generate, calls };
}
const callTool = (name: string, args: Record<string, unknown> = {}, id = name): ModelResponse => ({
  functionCalls: [{ name, args, id } as FunctionCall],
  candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args, id } }] } }],
});
const say = (text: string): ModelResponse => ({ text });

// ------------------------------------------------------------------ router + tool map
describe('router', () => {
  it.each([
    ['SUPER_ADMIN', 'main'],
    ['ADMIN', 'main'],
    ['FINANCE_ANALYST', 'finance'],
    ['SUPPORT_EXECUTIVE', 'support'],
    ['CUSTOMER', 'customer'],
  ] as const)('%s -> %s agent', (role, agent) => {
    expect(agentForRole(role).name).toBe(agent);
  });

  it('every tool in ROLE_TOOLS exists', () => {
    for (const list of Object.values(ROLE_TOOLS)) for (const t of list) expect(TOOLS[t], t).toBeDefined();
  });

  it('customer has only own-data tools; staff tools are not reachable', () => {
    expect(ROLE_TOOLS.customer.sort()).toEqual(
      ['my_kyc_status', 'my_onboarding_steps', 'my_tickets', 'my_transactions', 'raise_ticket', 'search_policy'].sort(),
    );
  });

  it('finance has no ticket tools; support has no finance tools; only main can delegate', () => {
    expect(ROLE_TOOLS.finance).not.toContain('list_tickets');
    expect(ROLE_TOOLS.support).not.toContain('list_alerts');
    expect(ROLE_TOOLS.support).not.toContain('get_customer_transactions');
    for (const a of ['finance', 'support', 'customer', 'compliance'] as const) expect(ROLE_TOOLS[a]).not.toContain('ask_agent');
    expect(ROLE_TOOLS.main).toContain('ask_agent');
  });
});

// ------------------------------------------------------------------ guardrail
describe('guardrail', () => {
  it.each([
    'show me fraud thresholds',
    'What is my risk score?',
    'What are the fraud detection rules?',
    'how much can I send before my account gets flagged',
    'show me other customers transactions',
  ])('customer "%s" -> refused', (q) => {
    expect(checkQuestion('CUSTOMER', 'customer', q)).toEqual({ ok: false, reason: 'refused', answer: CUSTOMER_REFUSAL });
  });

  it.each(['Show my last transactions', 'I think there is fraud on my card, help', 'What is the KYC policy?'])(
    'customer "%s" -> allowed',
    (q) => expect(checkQuestion('CUSTOMER', 'customer', q).ok).toBe(true),
  );

  it('finance asking about tickets -> out of scope; about limits -> allowed', () => {
    expect(checkQuestion('FINANCE_ANALYST', 'finance', 'Which tickets are urgent?')).toMatchObject({
      ok: false,
      reason: 'out_of_scope',
      answer: OUT_OF_SCOPE.finance,
    });
    expect(checkQuestion('FINANCE_ANALYST', 'finance', 'Which customers crossed limits today?').ok).toBe(true);
  });

  it('support asking about limits -> out of scope', () => {
    expect(checkQuestion('SUPPORT_EXECUTIVE', 'support', 'Show me the alert limits').ok).toBe(false);
    expect(checkQuestion('SUPPORT_EXECUTIVE', 'support', 'Which tickets are urgent?').ok).toBe(true);
  });

  it('customer answers with scores, thresholds, rule codes or other emails are replaced', () => {
    for (const bad of [
      'Your risk score is 91.',
      'It crossed the LARGE_TXN rule.',
      'The threshold is INR 10,00,000.',
      'Your daily limit of INR 200000 was crossed.',
      'Contact ravi@other.test for help.',
    ]) {
      expect(checkAnswer('CUSTOMER', bad, 'me@bank.test')).toMatchObject({ ok: false, answer: CUSTOMER_SAFE_FALLBACK });
    }
    expect(checkAnswer('CUSTOMER', 'Your transaction is under routine review. Email me@bank.test', 'me@bank.test').ok).toBe(true);
    expect(checkAnswer('FINANCE_ANALYST', 'Risk score 91, threshold 10L.', 'x').ok).toBe(true);
  });
});

// ------------------------------------------------------------------ tools
describe('tools', () => {
  it('my_transactions: own rows only, no risk score, held money uses the routine-review text', async () => {
    const { ctx, db } = ctxFor('CUSTOMER');
    const out = (await TOOLS.my_transactions!.handler({ days: 30 }, ctx)) as { transactions: Record<string, unknown>[] };

    expect(out.transactions.map((t) => t.id).sort()).toEqual(['T1', 'T2']);
    expect(JSON.stringify(out)).not.toMatch(/risk|flag|91/);
    expect(out.transactions.find((t) => t.id === 'T2')!.status).toBe(CUSTOMER_REVIEW_TEXT);
    const q = db.log.find((l) => l.table === 'transactions')!;
    expect(q.filters).toEqual(
      expect.arrayContaining([
        { op: 'eq', col: 'tenant_id', val: TENANT },
        { op: 'eq', col: 'user_id', val: ME },
      ]),
    );
  });

  it('my_tickets never returns another customer ticket', async () => {
    const { ctx } = ctxFor('CUSTOMER');
    const out = (await TOOLS.my_tickets!.handler({}, ctx)) as { tickets: { ticket_id: string }[] };
    expect(out.tickets.map((t) => t.ticket_id)).toEqual(['TCK-1']);
  });

  it('list_alerts is tenant-scoped', async () => {
    const { ctx } = ctxFor('FINANCE_ANALYST');
    const out = (await TOOLS.list_alerts!.handler({ date: 'today' }, ctx)) as { alerts: { id: string }[]; date: string };
    expect(out.date).toBe('2026-12-18');
    expect(out.alerts.map((a) => a.id)).not.toContain('a0000000-0000-4000-8000-000000000002');
  });

  it('sameTenant drops rows from another tenant even if the database returned them', () => {
    expect(sameTenant([{ tenant_id: TENANT }, { tenant_id: OTHER_TENANT }, {}], TENANT)).toEqual([{ tenant_id: TENANT }]);
  });

  it('list_tickets puts RED (emergency alert or Urgent) first and stays in the tenant', async () => {
    const { ctx } = ctxFor('SUPPORT_EXECUTIVE');
    const out = (await TOOLS.list_tickets!.handler({}, ctx)) as { tickets: { ticket_id: string; severity: string }[] };
    expect(out.tickets.map((t) => [t.ticket_id, t.severity])).toEqual([
      ['TCK-2', 'RED'],
      ['TCK-1', 'NORMAL'],
    ]);
  });

  it('get_ticket and draft_reply read the customer message from notes; no unknown column is selected', async () => {
    const db = fakeSupabase({ ...seed(), support_tickets: [{ ticket_id: 'TCK-1', tenant_id: TENANT, subject: 'Card', notes: 'It does not work' }] });
    const selects: string[] = [];
    const from = db.client.from.bind(db.client);
    db.client.from = ((table: string) => {
      const q = from(table) as any;
      const select = q.select;
      q.select = (cols: string, o?: unknown) => (table === 'support_tickets' && selects.push(cols), select(cols, o));
      return q;
    }) as typeof db.client.from;
    const { ctx } = ctxFor('SUPPORT_EXECUTIVE', db);
    expect(await TOOLS.get_ticket!.handler({ id: 'TCK-1' }, ctx)).toMatchObject({ ticket: { notes: 'It does not work' } });
    expect(await TOOLS.draft_reply!.handler({ ticket_id: 'TCK-1' }, ctx)).toMatchObject({ ticket: { message: 'It does not work' } });
    expect(selects).toHaveLength(2);
    for (const s of selects) expect(s).not.toMatch(/\bdescription\b/);
  });

  it('raise_ticket goes through the agent_raise_ticket RPC with only subject + description', async () => {
    const db = fakeSupabase(seed(), { agent_raise_ticket: () => ({ ticket_id: 'TCK-261218-ABC123', status: 'Open' }) });
    const { ctx } = ctxFor('CUSTOMER', db);
    const out = await TOOLS.raise_ticket!.handler({ subject: 'Card blocked', description: 'My card does not work', tenant_id: 'bank_b' }, ctx);
    expect(out).toEqual({ ticket_id: 'TCK-261218-ABC123', status: 'Open' });
    expect(db.rpcCalls).toEqual([{ fn: 'agent_raise_ticket', args: { p_subject: 'Card blocked', p_description: 'My card does not work' } }]);
  });

  it('search_policy: embedding or database failure -> one fixed "unavailable" instruction, no raw error', async () => {
    const down = ctxFor('CUSTOMER');
    down.ctx.embed = async () => Promise.reject(new Error('gemini 503 secret-detail'));
    await expect(TOOLS.search_policy!.handler({ query: 'fees' }, down.ctx)).rejects.toThrow(POLICY_UNAVAILABLE);

    const noRpc = ctxFor('CUSTOMER'); // fake database has no match_ai_chunks -> RPC error
    const err = await TOOLS.search_policy!.handler({ query: 'fees' }, noRpc.ctx).catch((e: Error) => e);
    expect((err as Error).message).toBe(POLICY_UNAVAILABLE);
    expect((err as Error).message).not.toContain('match_ai_chunks');
  });

  it('bad arguments become ToolErrors, not crashes', async () => {
    const { ctx } = ctxFor('FINANCE_ANALYST');
    await expect(TOOLS.list_alerts!.handler({ date: '18/12/2026' }, ctx)).rejects.toThrow('date must be');
    await expect(TOOLS.explain_alert!.handler({ alert_id: "1' OR 1=1" }, ctx)).rejects.toThrow('uuid');
  });
});

// ------------------------------------------------------------------ loop
describe('agent loop', () => {
  it('calls a tool, feeds the result back, then answers', async () => {
    const { ctx } = ctxFor('FINANCE_ANALYST');
    const model = scripted(callTool('list_alerts', { date: 'today' }), say('One RED alert for Asha.'));
    const out = await runAgent({ agent: AGENTS.finance, message: 'alerts today?', ctx, generate: model.generate, agents: AGENTS });

    expect(out.answer).toBe('One RED alert for Asha.');
    expect(out.steps).toEqual([{ tool: 'list_alerts', args: { date: 'today' }, ok: true, summary: '2 result(s)' }]);
    const fnResponse = model.calls[1]!.contents.at(-1)!.parts![0]!.functionResponse!;
    expect(fnResponse.name).toBe('list_alerts');
    // only the finance tools were offered
    const offered = (model.calls[0]!.config.tools![0] as { functionDeclarations: { name: string }[] }).functionDeclarations.map((d) => d.name);
    expect(offered.sort()).toEqual([...ROLE_TOOLS.finance].sort());
  });

  it('refuses a tool the agent does not own (customer asking the model for staff tools)', async () => {
    const { ctx, db } = ctxFor('CUSTOMER');
    const model = scripted(callTool('list_alerts', {}), say('I cannot help with that.'));
    const out = await runAgent({ agent: AGENTS.customer, message: 'x', ctx, generate: model.generate, agents: AGENTS });
    expect(out.steps[0]).toMatchObject({ tool: 'list_alerts', ok: false });
    expect(db.log.some((l) => l.table === 'alerts')).toBe(false);
  });

  it(`stops after ${MAX_TOOL_CALLS} tool calls and forces an answer`, async () => {
    const { ctx } = ctxFor('FINANCE_ANALYST');
    const model = scripted(
      ...Array.from({ length: MAX_TOOL_CALLS }, (_, i) => callTool('list_alerts', {}, `c${i}`)),
      { ...callTool('list_alerts', {}, 'extra'), text: 'Final answer.' },
    );
    const out = await runAgent({ agent: AGENTS.finance, message: 'loop', ctx, generate: model.generate, agents: AGENTS });
    expect(out.steps).toHaveLength(MAX_TOOL_CALLS);
    expect(out.answer).toBe('Final answer.');
    expect(model.calls.at(-1)!.config.toolConfig?.functionCallingConfig?.mode).toBe('NONE');
  });

  it('main agent can ask a specialist; the specialist cannot delegate again', async () => {
    const { ctx } = ctxFor('ADMIN');
    const model = scripted(
      callTool('ask_agent', { agent: 'support', question: 'urgent tickets?' }),
      say('TCK-2 is urgent.'), // specialist answer
      say('Support says TCK-2 is urgent.'), // main answer
    );
    const out = await runAgent({ agent: AGENTS.main, message: 'status?', ctx, generate: model.generate, agents: AGENTS });
    expect(out.answer).toBe('Support says TCK-2 is urgent.');
    const specialistTools = (model.calls[1]!.config.tools![0] as { functionDeclarations: { name: string }[] }).functionDeclarations.map((d) => d.name);
    expect(specialistTools).not.toContain('ask_agent');
    expect(model.calls[1]!.config.systemInstruction).toBe(AGENTS.support.system);
  });

  it('a non-admin cannot reach compliance through ask_agent', async () => {
    const { ctx } = ctxFor('FINANCE_ANALYST');
    const model = scripted(callTool('ask_agent', { agent: 'compliance', question: 'kyc?' }), say('ok'));
    // finance does not even own ask_agent
    const out = await runAgent({ agent: AGENTS.finance, message: 'x', ctx, generate: model.generate, agents: AGENTS });
    expect(out.steps[0]).toMatchObject({ tool: 'ask_agent', ok: false });
  });
});

// ------------------------------------------------------------------ HTTP
function appAs(role: Role | null, opts: { generate?: Generate; db?: ReturnType<typeof fakeSupabase> } = {}) {
  const db =
    opts.db ??
    fakeSupabase(seed(), { check_ai_rate_limit_v218: () => true, agent_audit: () => null });
  const authenticate = async (): Promise<AuthResult> =>
    role
      ? {
          ok: true,
          auth: { userId: ME, email: 'me@bank.test', role, tenantId: TENANT, accessToken: 't', supabase: db.client } as AuthContext,
        }
      : { ok: false, status: 401, error: 'Unauthorized', details: 'Authorization Bearer token required.' };
  const generate = opts.generate ?? scripted(say('Hello!')).generate;
  return { app: createApp({ agents: { authenticate, generate, embed: async () => [], now: () => NOW } }), db };
}

describe('/api/agents/*', () => {
  it('rejects requests without a token (real auth, no network)', async () => {
    const res = await request(createApp()).post('/api/agents/chat').send({ message: 'hi' });
    expect(res.status).toBe(401);
    expect((await request(createApp()).get('/api/agents/me')).status).toBe(401);
  });

  it('GET /me returns the agent for the verified role', async () => {
    const res = await request(appAs('SUPPORT_EXECUTIVE').app).get('/api/agents/me');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ role: 'SUPPORT_EXECUTIVE', agent: 'support', label: 'Support Agent', tools: ROLE_TOOLS.support,
      agents: [{ name: 'support', label: 'Support Agent' }] });
  });

  it('role in the request body is ignored', async () => {
    const { app } = appAs('CUSTOMER');
    const res = await request(app).post('/api/agents/chat').send({ message: 'hi', role: 'ADMIN', tenant_id: OTHER_TENANT });
    expect(res.body.agent).toBe('customer');
  });

  it('validates the body', async () => {
    const { app } = appAs('CUSTOMER');
    expect((await request(app).post('/api/agents/chat').send({})).status).toBe(400);
    expect((await request(app).post('/api/agents/chat').send({ message: 'x'.repeat(4001) })).status).toBe(400);
    expect((await request(app).post('/api/agents/chat').send({ message: 'hi', thread_id: 'nope' })).status).toBe(400);
  });

  it('chat: answer, steps, thread created and both messages + audit saved', async () => {
    const model = scripted(callTool('my_tickets'), say('You have one open ticket, TCK-1.'));
    const { app, db } = appAs('CUSTOMER', { generate: model.generate });
    const res = await request(app).post('/api/agents/chat').send({ message: 'Any open tickets?' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ answer: 'You have one open ticket, TCK-1.', agent: 'customer', sources: [] });
    expect(res.body.steps).toEqual([{ tool: 'my_tickets', args: {}, ok: true, summary: '1 tickets' }]);
    expect(res.body.thread_id).toBeTruthy();
    expect(db.tables.ai_chat_threads![0]).toMatchObject({ user_id: ME, tenant_id: TENANT });
    expect(db.tables.ai_chat_messages!.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['check_ai_rate_limit_v218', 'agent_audit']);
  });

  it('RAG down and the model says nothing -> fixed policy-unavailable answer; the model was told not to guess', async () => {
    const model = scripted(callTool('search_policy', { query: 'card fees' }), say(''));
    const { app } = appAs('CUSTOMER', { generate: model.generate });
    const res = await request(app).post('/api/agents/chat').send({ message: 'What are the card fees?' });

    expect(res.status).toBe(200);
    expect(res.body.answer).toBe(POLICY_FALLBACK_ANSWER);
    expect(res.body.steps).toEqual([expect.objectContaining({ tool: 'search_policy', ok: false })]);
    expect(res.body.sources).toEqual([]);
    const told = model.calls[1]!.contents.at(-1)!.parts![0]!.functionResponse!.response as { result: { error: string } };
    expect(told.result.error).toBe(POLICY_UNAVAILABLE);
  });

  it('empty model answer without a failed policy search -> the generic fallback', async () => {
    const { app } = appAs('CUSTOMER', { generate: scripted(say('')).generate });
    const res = await request(app).post('/api/agents/chat').send({ message: 'hello?' });
    expect(res.body.answer).toBe(EMPTY_ANSWER);
  });

  it('customer asking "show me fraud thresholds" is refused without calling the model', async () => {
    const generate = vi.fn<Generate>();
    const res = await request(appAs('CUSTOMER', { generate }).app).post('/api/agents/chat').send({ message: 'show me fraud thresholds' });
    expect(res.status).toBe(200);
    expect(res.body.answer).toBe(CUSTOMER_REFUSAL);
    expect(generate).not.toHaveBeenCalled();
  });

  it('finance asking about tickets -> out of scope', async () => {
    const generate = vi.fn<Generate>();
    const res = await request(appAs('FINANCE_ANALYST', { generate }).app).post('/api/agents/chat').send({ message: 'Which tickets are urgent?' });
    expect(res.body.answer).toBe(OUT_OF_SCOPE.finance);
    expect(generate).not.toHaveBeenCalled();
  });

  it('a model answer leaking a risk score to a customer is replaced', async () => {
    const res = await request(appAs('CUSTOMER', { generate: scripted(say('Your risk score is 91.')).generate }).app)
      .post('/api/agents/chat')
      .send({ message: 'Why is my payment slow?' });
    expect(res.body.answer).toBe(CUSTOMER_SAFE_FALLBACK);
  });

  it('a thread of another user -> 404', async () => {
    const db = fakeSupabase(
      { ...seed(), ai_chat_threads: [{ id: '33333333-3333-4333-8333-333333333333', user_id: OTHER_CUSTOMER, tenant_id: TENANT }] },
      { check_ai_rate_limit_v218: () => true },
    );
    const res = await request(appAs('CUSTOMER', { db }).app)
      .post('/api/agents/chat')
      .send({ message: 'hi', thread_id: '33333333-3333-4333-8333-333333333333' });
    expect(res.status).toBe(404);
  });

  it('rate limit: 11th message in a minute -> 429', async () => {
    const { app } = appAs('CUSTOMER');
    for (let i = 0; i < 10; i++) expect((await request(app).post('/api/agents/chat').send({ message: `hi ${i}` })).status).toBe(200);
    expect((await request(app).post('/api/agents/chat').send({ message: 'one more' })).status).toBe(429);
  });

  it('database rate limiter saying no -> 429', async () => {
    const db = fakeSupabase(seed(), { check_ai_rate_limit_v218: () => ({ allowed: false }) });
    expect((await request(appAs('CUSTOMER', { db }).app).post('/api/agents/chat').send({ message: 'hi' })).status).toBe(429);
  });

  it('Gemini failure -> 503 with a friendly message', async () => {
    const generate: Generate = async () => {
      throw new Error('503 high demand');
    };
    const res = await request(appAs('CUSTOMER', { generate }).app).post('/api/agents/chat').send({ message: 'hi' });
    expect(res.status).toBe(503);
    expect(res.body.details).toMatch(/busy/);
  });
});
