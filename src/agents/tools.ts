import type { SupabaseClient } from '@supabase/supabase-js';
import type { Role } from '../auth.ts';
import { errorMessage, logger } from '../lib/logger.ts';
import type { AgentName, AgentSource, ToolContext, ToolDef } from './types.ts';

/**
 * Agent tools. Every handler uses the CALLER'S Supabase client (ctx.auth.supabase),
 * so Postgres RLS decides what is visible (CLAUDE.md rule 2). On top of RLS:
 *  - every query is filtered to the caller's tenant (and to the caller for "my_*" tools)
 *  - every returned row is checked again for tenant_id (defence in depth)
 *  - customer tools never return risk scores, fraud flags or thresholds (rule 8)
 * Tools only READ, except raise_ticket, which goes through a SECURITY DEFINER RPC
 * that writes audit_logs (rule 6).
 */

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

const MAX_ROWS = 50;
const RULE_CODES = ['COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN', 'KYC_MISSING', 'EMERGENCY_TICKET'] as const;
const TXN_RULES = ['COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN'];
const OPEN_TICKET_STATUSES = ['Open', 'In Progress', 'Pending Client'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const CUSTOMER_REVIEW_TEXT = 'Your transaction is under routine review.';

/**
 * What the model is told when policy search (embedding or match_ai_chunks) fails. It must not
 * answer policy questions from memory. The raw error stays in the server log.
 */
export const POLICY_UNAVAILABLE =
  "Policy search is unavailable right now. Tell the user you cannot look up the bank's policy documents at the moment, " +
  'do not answer the policy question from memory, and suggest trying again in a few minutes or contacting the bank.';

// ------------------------------------------------------------------ helpers
function db(ctx: ToolContext): SupabaseClient {
  return ctx.auth.supabase;
}

async function rows<T>(query: PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const { data, error } = await query;
  if (error) throw new ToolError(`Database read failed: ${error.message}`);
  return data ?? [];
}

/** Drops any row from another tenant, even if RLS were misconfigured. */
export function sameTenant<T extends { tenant_id?: unknown }>(list: T[], tenantId: string): T[] {
  return list.filter((r) => r.tenant_id === tenantId);
}

function str(v: unknown, max = 200): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
}

function int(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : def;
}

/** India business day YYYY-MM-DD. */
export function istToday(now: Date): string {
  return new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
}

function dateArg(v: unknown, now: Date): string {
  const s = str(v, 10);
  if (!s || s.toLowerCase() === 'today') return istToday(now);
  if (s.toLowerCase() === 'yesterday') return istToday(new Date(now.getTime() - 86_400_000));
  if (!DATE_RE.test(s)) throw new ToolError('date must be YYYY-MM-DD, "today" or "yesterday".');
  return s;
}

function sinceDays(days: number, now: Date): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/** Customer-safe status: anything held / flagged / under review becomes the neutral text. */
export function customerTxnStatus(status: unknown, flagged: unknown): string {
  const s = String(status ?? '');
  if (flagged === true || /hold|held|review|flag|block|suspend|investigat|fraud|frozen/i.test(s)) {
    return CUSTOMER_REVIEW_TEXT;
  }
  return s || 'Unknown';
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
});

// ------------------------------------------------------------------ all roles
const searchPolicy: ToolDef = {
  name: 'search_policy',
  description:
    "Search the bank's policy and product documents. Use for questions about rules, fees, processes, KYC requirements, limits policy wording, etc.",
  parameters: obj({ query: { type: 'string', description: 'What to look for, in plain words.' } }, ['query']),
  async handler(args, ctx) {
    const query = str(args.query, 500);
    if (!query) throw new ToolError('query is required.');
    let data: unknown;
    try {
      const embedding = await ctx.embed(query);
      const res = await db(ctx).rpc('match_ai_chunks', {
        query_embedding: JSON.stringify(embedding),
        match_threshold: 0.5,
        match_count: 5,
      });
      if (res.error) throw new Error(res.error.message);
      data = res.data;
    } catch (err) {
      logger.warn('policy search unavailable', { error: errorMessage(err).slice(0, 200) });
      throw new ToolError(POLICY_UNAVAILABLE);
    }
    const chunks = ((data as Record<string, unknown>[] | null) ?? []).filter(
      (c) => c.tenant_id === undefined || c.tenant_id === ctx.auth.tenantId,
    );

    const docIds = [...new Set(chunks.map((c) => c.document_id).filter((v): v is string => typeof v === 'string'))];
    const titles = new Map<string, string>();
    if (docIds.length) {
      const docs = await rows<{ id: string; title: string; tenant_id: string }>(
        db(ctx).from('ai_knowledge_documents').select('id, title, tenant_id').in('id', docIds),
      );
      for (const d of sameTenant(docs, ctx.auth.tenantId)) titles.set(d.id, d.title);
    }

    const results = chunks.map((c) => {
      const id = typeof c.document_id === 'string' ? c.document_id : null;
      return {
        title: (id && titles.get(id)) || String(c.title ?? 'Policy document'),
        document_id: id,
        similarity: typeof c.similarity === 'number' ? Math.round(c.similarity * 1000) / 1000 : null,
        content: String(c.content ?? '').slice(0, 1500),
      };
    });
    return { results, found: results.length };
  },
};

// ------------------------------------------------------------------ finance
const listAlerts: ToolDef = {
  name: 'list_alerts',
  description: 'List transaction alerts (limit / unusual activity) for one day, optionally for one rule.',
  parameters: obj({
    date: { type: 'string', description: 'YYYY-MM-DD, "today" (default) or "yesterday".' },
    rule_code: { type: 'string', enum: [...RULE_CODES], description: 'Optional rule filter.' },
  }),
  async handler(args, ctx) {
    const date = dateArg(args.date, ctx.now);
    let q = db(ctx)
      .from('alerts')
      .select('id, tenant_id, rule_code, severity, status, transaction_id, ticket_id, details, ai_explanation, created_at')
      .eq('tenant_id', ctx.auth.tenantId)
      .eq('alert_date', date)
      .order('created_at', { ascending: false })
      .limit(MAX_ROWS);
    const rule = str(args.rule_code, 30);
    if (rule) {
      if (!(RULE_CODES as readonly string[]).includes(rule)) throw new ToolError('Unknown rule_code.');
      q = q.eq('rule_code', rule);
    }
    const list = sameTenant(await rows<Record<string, any>>(q), ctx.auth.tenantId);
    return {
      date,
      count: list.length,
      alerts: list.map((a) => ({
        id: a.id,
        rule_code: a.rule_code,
        severity: a.severity,
        status: a.status,
        customer: a.details?.customer_name ?? null,
        transaction_id: a.transaction_id,
        ticket_id: a.ticket_id,
        details: a.details,
        ai_explanation: a.ai_explanation,
        created_at: a.created_at,
      })),
    };
  },
};

const getCustomerTransactions: ToolDef = {
  name: 'get_customer_transactions',
  description: "A customer's recent transactions (staff only). customer_id is the profile id (uuid) or the bank customer id.",
  parameters: obj(
    {
      customer_id: { type: 'string' },
      days: { type: 'integer', description: 'How many days back (1-90, default 7).' },
    },
    ['customer_id'],
  ),
  async handler(args, ctx) {
    const id = str(args.customer_id, 100);
    if (!id) throw new ToolError('customer_id is required.');
    const days = int(args.days, 7, 1, 90);
    const q = db(ctx)
      .from('transactions')
      .select('id, tenant_id, user_id, customer_id, date, merchant, category, amount, currency, amount_inr, type, status, channel, is_flagged_fraud, risk_score, created_at')
      .eq('tenant_id', ctx.auth.tenantId)
      .eq(UUID_RE.test(id) ? 'user_id' : 'customer_id', id)
      .gte('created_at', sinceDays(days, ctx.now))
      .order('created_at', { ascending: false })
      .limit(MAX_ROWS);
    const list = sameTenant(await rows<Record<string, unknown>>(q), ctx.auth.tenantId);
    const totalInr = list.reduce((s, t) => s + (typeof t.amount_inr === 'number' ? t.amount_inr : Number(t.amount_inr) || 0), 0);
    return {
      days,
      count: list.length,
      total_amount_inr: Math.round(totalInr * 100) / 100,
      transactions: list.map(({ tenant_id: _t, ...t }) => t),
    };
  },
};

const explainAlert: ToolDef = {
  name: 'explain_alert',
  description: 'Get one alert with its facts and the stored AI explanation, to explain why it fired.',
  parameters: obj({ alert_id: { type: 'string' } }, ['alert_id']),
  async handler(args, ctx) {
    const id = str(args.alert_id, 64);
    if (!id || !UUID_RE.test(id)) throw new ToolError('alert_id must be an alert uuid.');
    const list = sameTenant(
      await rows<Record<string, unknown>>(
        db(ctx)
          .from('alerts')
          .select('id, tenant_id, rule_code, severity, status, transaction_id, ticket_id, details, ai_explanation, created_at, escalated_at')
          .eq('tenant_id', ctx.auth.tenantId)
          .eq('id', id)
          .limit(1),
      ),
      ctx.auth.tenantId,
    );
    if (!list.length) return { found: false, message: 'No alert with that id that you can see.' };
    const { tenant_id: _t, ...alert } = list[0]!;
    return { found: true, alert };
  },
};

// ------------------------------------------------------------------ support
type Ticket = Record<string, any> & { ticket_id: string; tenant_id?: unknown; priority?: string };

async function emergencyTicketIds(ctx: ToolContext): Promise<Set<string>> {
  // RLS: support + admin can read EMERGENCY_TICKET alerts; others get an empty list.
  const list = await rows<{ ticket_id: string | null; tenant_id: string }>(
    db(ctx)
      .from('alerts')
      .select('ticket_id, tenant_id')
      .eq('tenant_id', ctx.auth.tenantId)
      .eq('rule_code', 'EMERGENCY_TICKET')
      .limit(500),
  );
  return new Set(sameTenant(list, ctx.auth.tenantId).map((a) => a.ticket_id).filter((v): v is string => !!v));
}

export function ticketSeverity(t: Ticket, emergencies: Set<string>): 'RED' | 'NORMAL' {
  return emergencies.has(t.ticket_id) || ['Urgent', 'Critical'].includes(String(t.priority)) ? 'RED' : 'NORMAL';
}

const TICKET_COLUMNS =
  'ticket_id, tenant_id, customer_name, subject, category, priority, status, assigned_executive, opened_at, sla_target_hours, hours_open';

const listTickets: ToolDef = {
  name: 'list_tickets',
  description: 'List support tickets, RED (emergency/urgent) first. Defaults to open tickets.',
  parameters: obj({
    status: { type: 'string', description: 'open (default), all, or an exact status like "Resolved".' },
    severity: { type: 'string', enum: ['RED', 'NORMAL', 'ALL'], description: 'Default ALL.' },
  }),
  async handler(args, ctx) {
    const status = str(args.status, 40) ?? 'open';
    let q = db(ctx)
      .from('support_tickets')
      .select(TICKET_COLUMNS)
      .eq('tenant_id', ctx.auth.tenantId)
      .order('opened_at', { ascending: true })
      .limit(200);
    if (status.toLowerCase() === 'open') q = q.in('status', OPEN_TICKET_STATUSES);
    else if (status.toLowerCase() !== 'all') q = q.eq('status', status);

    const [tickets, emergencies] = await Promise.all([rows<Ticket>(q), emergencyTicketIds(ctx)]);
    const wanted = String(args.severity ?? 'ALL').toUpperCase();
    const list = sameTenant(tickets, ctx.auth.tenantId)
      .map(({ tenant_id: _t, ...t }) => ({ ...t, severity: ticketSeverity(t as Ticket, emergencies) }))
      .filter((t) => wanted === 'ALL' || t.severity === wanted)
      .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'RED' ? -1 : 1))
      .slice(0, MAX_ROWS);
    return { count: list.length, tickets: list };
  },
};

async function loadTicket(ctx: ToolContext, idArg: unknown): Promise<Ticket | null> {
  const id = str(idArg, 64);
  if (!id) throw new ToolError('ticket id is required.');
  const list = await rows<Ticket>(
    db(ctx)
      .from('support_tickets')
      .select(`${TICKET_COLUMNS}, notes, account_tier, csat_rating`)
      .eq('tenant_id', ctx.auth.tenantId)
      .eq('ticket_id', id)
      .limit(1),
  );
  return sameTenant(list, ctx.auth.tenantId)[0] ?? null;
}

const getTicket: ToolDef = {
  name: 'get_ticket',
  description: 'Get one support ticket with the customer\'s message (notes).',
  parameters: obj({ id: { type: 'string', description: 'Ticket id, e.g. TCK-1234.' } }, ['id']),
  async handler(args, ctx) {
    const t = await loadTicket(ctx, args.id);
    if (!t) return { found: false, message: 'No ticket with that id that you can see.' };
    const { tenant_id: _t, ...ticket } = t;
    return { found: true, ticket: { ...ticket, severity: ticketSeverity(t, await emergencyTicketIds(ctx)) } };
  },
};

const draftReply: ToolDef = {
  name: 'draft_reply',
  description:
    'Load a ticket so you can draft a reply to the customer. Returns the ticket facts; you then write the draft. Nothing is sent.',
  parameters: obj({ ticket_id: { type: 'string' } }, ['ticket_id']),
  async handler(args, ctx) {
    const t = await loadTicket(ctx, args.ticket_id);
    if (!t) return { found: false, message: 'No ticket with that id that you can see.' };
    return {
      found: true,
      ticket: {
        ticket_id: t.ticket_id,
        customer_name: t.customer_name,
        subject: t.subject,
        category: t.category,
        status: t.status,
        message: t.notes,
      },
      instructions:
        'Draft a short, polite reply addressed to the customer by first name. Do not promise refunds or timelines, do not mention internal risk scores, thresholds or other customers. Mark it clearly as a DRAFT for the executive to review.',
    };
  },
};

// ------------------------------------------------------------------ customer (own data only)
const myTransactions: ToolDef = {
  name: 'my_transactions',
  description: "The signed-in customer's own recent transactions.",
  parameters: obj({ days: { type: 'integer', description: 'How many days back (1-90, default 30).' } }),
  async handler(args, ctx) {
    const days = int(args.days, 30, 1, 90);
    // risk_score is deliberately NOT selected; is_flagged_fraud is only used to word the status.
    const list = await rows<Record<string, unknown>>(
      db(ctx)
        .from('transactions')
        .select('id, tenant_id, date, merchant, category, amount, currency, type, status, is_flagged_fraud, created_at')
        .eq('tenant_id', ctx.auth.tenantId)
        .eq('user_id', ctx.auth.userId)
        .gte('created_at', sinceDays(days, ctx.now))
        .order('created_at', { ascending: false })
        .limit(MAX_ROWS),
    );
    return {
      days,
      count: list.length,
      transactions: sameTenant(list, ctx.auth.tenantId).map((t) => ({
        id: t.id,
        date: t.date,
        merchant: t.merchant,
        category: t.category,
        amount: t.amount,
        currency: t.currency,
        type: t.type,
        status: customerTxnStatus(t.status, t.is_flagged_fraud),
      })),
    };
  },
};

const myTickets: ToolDef = {
  name: 'my_tickets',
  description: "The signed-in customer's own support tickets.",
  parameters: obj({}),
  async handler(_args, ctx) {
    const list = await rows<Record<string, unknown>>(
      db(ctx)
        .from('support_tickets')
        .select('ticket_id, tenant_id, subject, category, status, opened_at')
        .eq('tenant_id', ctx.auth.tenantId)
        .eq('user_id', ctx.auth.userId)
        .order('opened_at', { ascending: false })
        .limit(MAX_ROWS),
    );
    return { tickets: sameTenant(list, ctx.auth.tenantId).map(({ tenant_id: _t, ...t }) => t) };
  },
};

const myKycStatus: ToolDef = {
  name: 'my_kyc_status',
  description: "The signed-in customer's own KYC documents and their status.",
  parameters: obj({}),
  async handler(_args, ctx) {
    const list = await rows<Record<string, unknown>>(
      db(ctx)
        .from('kyc_records')
        .select('id, tenant_id, title, document_type, status, uploaded_at')
        .eq('tenant_id', ctx.auth.tenantId)
        .eq('user_id', ctx.auth.userId)
        .order('uploaded_at', { ascending: false })
        .limit(MAX_ROWS),
    );
    const docs = sameTenant(list, ctx.auth.tenantId).map(({ tenant_id: _t, id: _i, ...d }) => d);
    return { verified: docs.some((d) => d.status === 'Verified'), documents: docs };
  },
};

const STEP_TEXT: Record<string, string> = {
  profile: 'Complete your profile details',
  kyc_upload: 'Upload your KYC documents',
  ocr_verified: 'KYC documents verified',
  first_login_done: 'First sign-in',
};

const myOnboardingSteps: ToolDef = {
  name: 'my_onboarding_steps',
  description: "The signed-in customer's sign-up checklist: which steps are done and which are missing.",
  parameters: obj({}),
  async handler(_args, ctx) {
    const list = await rows<{ steps: Record<string, boolean>; completed: boolean; tenant_id: string }>(
      db(ctx).from('onboarding_progress').select('steps, completed, tenant_id').eq('user_id', ctx.auth.userId).limit(1),
    );
    const row = sameTenant(list, ctx.auth.tenantId)[0];
    if (!row) return { found: false, message: 'No sign-up checklist found for your account.' };
    const steps = Object.entries(row.steps ?? {}).map(([key, done]) => ({ step: STEP_TEXT[key] ?? key, done: done === true }));
    return { found: true, completed: row.completed, steps };
  },
};

const raiseTicket: ToolDef = {
  name: 'raise_ticket',
  description:
    'Create a support ticket for the signed-in customer. Only when the customer clearly asks for one or has a problem the assistant cannot solve. Confirm the ticket id afterwards.',
  parameters: obj(
    {
      subject: { type: 'string', description: 'Short subject, max 120 characters.' },
      description: { type: 'string', description: 'What the customer needs, in their words. Max 2000 characters.' },
    },
    ['subject', 'description'],
  ),
  async handler(args, ctx) {
    const subject = str(args.subject, 120);
    const description = str(args.description, 2000);
    if (!subject || !description) throw new ToolError('subject and description are required.');
    // SECURITY DEFINER RPC: tenant + customer come from auth.uid(); writes audit_logs.
    const { data, error } = await db(ctx).rpc('agent_raise_ticket', { p_subject: subject, p_description: description });
    if (error) throw new ToolError(`Could not create the ticket: ${error.message}`);
    return data;
  },
};

// ------------------------------------------------------------------ compliance
async function customerNames(ctx: ToolContext, list: { user_id?: any }[]): Promise<Map<string, string>> {
  const ids = [...new Set(list.map((k) => k.user_id).filter(Boolean))];
  if (!ids.length) return new Map();
  const people = await rows<{ id: string; name: string; tenant_id: string }>(
    db(ctx).from('profiles').select('id, name, tenant_id').in('id', ids),
  );
  return new Map(sameTenant(people, ctx.auth.tenantId).map((p) => [p.id, p.name]));
}

const listPendingKyc: ToolDef = {
  name: 'list_pending_kyc',
  description: 'KYC documents in this bank that are not verified yet, with the customer name.',
  parameters: obj({}),
  async handler(_args, ctx) {
    const list = sameTenant(
      await rows<Record<string, any>>(
        db(ctx)
          .from('kyc_records')
          .select('id, tenant_id, user_id, title, document_type, status, uploaded_at')
          .eq('tenant_id', ctx.auth.tenantId)
          .neq('status', 'Verified')
          .order('uploaded_at', { ascending: true })
          .limit(MAX_ROWS),
      ),
      ctx.auth.tenantId,
    );
    const names = await customerNames(ctx, list);
    return {
      count: list.length,
      pending: list.map((k) => ({
        customer: names.get(k.user_id) ?? 'Unknown customer',
        customer_id: k.user_id,
        document: k.title,
        document_type: k.document_type,
        status: k.status,
        uploaded_at: k.uploaded_at,
      })),
    };
  },
};

const listKycAlerts: ToolDef = {
  name: 'list_kyc_alerts',
  description: 'Actions held because KYC was not verified (KYC_MISSING alerts) on one day.',
  parameters: obj({ date: { type: 'string', description: 'YYYY-MM-DD, "today" (default) or "yesterday".' } }),
  async handler(args, ctx) {
    return listAlerts.handler({ date: args.date, rule_code: 'KYC_MISSING' }, ctx);
  },
};

/** Verified documents that expire within this many days are listed as "expiring soon". */
const KYC_EXPIRY_NOTICE_DAYS = 30;

type KycDoc = { status?: unknown; expiry_date?: unknown };

/**
 * KYC findings decided by code, not by the model (CLAUDE.md rule 9). `verified` follows the same
 * rule as kyc_gate_check in SQL (any document with status Verified); expiry is reported, not enforced.
 */
export function kycFindings(docs: KycDoc[], today: string): { verified: boolean; findings: string[] } {
  const verified = docs.some((d) => d.status === 'Verified');
  const findings: string[] = [];
  if (!docs.length) findings.push('NO_DOCUMENTS');
  else if (!verified) findings.push('NOT_VERIFIED');
  if (docs.some((d) => d.status === 'Pending' || d.status === 'Under Review')) findings.push('AWAITING_REVIEW');
  const soon = addDays(today, KYC_EXPIRY_NOTICE_DAYS);
  const expiries = docs.filter((d) => d.status === 'Verified' && typeof d.expiry_date === 'string').map((d) => String(d.expiry_date));
  if (expiries.some((e) => e < today)) findings.push('VERIFIED_DOCUMENT_EXPIRED');
  if (expiries.some((e) => e >= today && e <= soon)) findings.push('VERIFIED_DOCUMENT_EXPIRING_SOON');
  return { verified, findings };
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const getCustomerKyc: ToolDef = {
  name: 'get_customer_kyc',
  description:
    "One customer's KYC file: documents, review status, expiry, rejection reason, sign-up steps, held actions and rule-based findings. Give customer_id (uuid) or a name.",
  parameters: obj({
    customer_id: { type: 'string', description: 'Profile id (uuid), if known.' },
    name: { type: 'string', description: 'Full or part of the customer name, when the id is not known.' },
  }),
  async handler(args, ctx) {
    const id = str(args.customer_id, 64);
    const name = str(args.name, 100)?.replace(/[%_\\*]/g, '').trim();
    if (id && !UUID_RE.test(id)) throw new ToolError('customer_id must be a uuid. Use name to search by name.');
    if (!id && (!name || name.length < 2)) throw new ToolError('customer_id or a name (2+ characters) is required.');

    let people = db(ctx).from('profiles').select('id, name, status, tenant_id').eq('tenant_id', ctx.auth.tenantId).eq('role', 'CUSTOMER');
    people = id ? people.eq('id', id) : people.ilike('name', `%${name}%`);
    const found = sameTenant(await rows<Record<string, any>>(people.limit(6)), ctx.auth.tenantId);
    if (!found.length) return { found: false, message: 'No customer like that in this bank.' };
    if (found.length > 1) {
      return {
        found: false,
        message: found.length > 5 ? 'Many customers match. Ask for the full name.' : 'Several customers match. Ask which one is meant.',
        matches: found.slice(0, 5).map((p) => ({ customer_id: p.id, name: p.name })),
      };
    }

    const customer = found[0]!;
    const own = <T>(q: T) => (q as any).eq('tenant_id', ctx.auth.tenantId) as T;
    const [docs, onboarding, held] = await Promise.all([
      rows<Record<string, any>>(
        own(db(ctx).from('kyc_records').select('id, tenant_id, title, document_type, status, verified_by, uploaded_at, expiry_date, rejection_reason'))
          .eq('user_id', customer.id)
          .order('uploaded_at', { ascending: false })
          .limit(MAX_ROWS),
      ),
      rows<Record<string, any>>(own(db(ctx).from('onboarding_progress').select('steps, tenant_id')).eq('user_id', customer.id).limit(1)),
      rows<Record<string, any>>(
        own(db(ctx).from('alerts').select('id, tenant_id, status, details, created_at'))
          .eq('customer_user_id', customer.id)
          .eq('rule_code', 'KYC_MISSING')
          .order('created_at', { ascending: false })
          .limit(10),
      ),
    ]);
    const documents = sameTenant(docs, ctx.auth.tenantId).map(({ tenant_id: _t, ...d }) => d);
    const steps = sameTenant(onboarding, ctx.auth.tenantId)[0]?.steps as Record<string, boolean> | undefined;
    return {
      found: true,
      customer: { customer_id: customer.id, name: customer.name, status: customer.status },
      ...kycFindings(documents, istToday(ctx.now)),
      // Set by the website when a KYC officer verifies a document. No OCR text or score is stored.
      ocr_step_done: steps ? steps.ocr_verified === true : null,
      missing_steps: Object.entries(steps ?? {}).filter(([, done]) => done !== true).map(([key]) => STEP_TEXT[key] ?? key),
      documents,
      held_actions: sameTenant(held, ctx.auth.tenantId).map((a) => ({ action: a.details?.action ?? null, status: a.status, created_at: a.created_at })),
    };
  },
};

const listExpiringKyc: ToolDef = {
  name: 'list_expiring_kyc',
  description: 'Verified KYC documents that have expired or will expire soon, oldest expiry first.',
  parameters: obj({ days: { type: 'integer', description: `Days ahead to look (0-365, default ${KYC_EXPIRY_NOTICE_DAYS}). 0 = already expired or expiring today.` } }),
  async handler(args, ctx) {
    const today = istToday(ctx.now);
    const days = int(args.days, KYC_EXPIRY_NOTICE_DAYS, 0, 365);
    const list = sameTenant(
      await rows<Record<string, any>>(
        db(ctx)
          .from('kyc_records')
          .select('id, tenant_id, user_id, title, document_type, status, expiry_date')
          .eq('tenant_id', ctx.auth.tenantId)
          .eq('status', 'Verified')
          .lte('expiry_date', addDays(today, days))
          .order('expiry_date', { ascending: true })
          .limit(MAX_ROWS),
      ),
      ctx.auth.tenantId,
    );
    const names = await customerNames(ctx, list);
    return {
      today,
      days,
      count: list.length,
      more_may_exist: list.length === MAX_ROWS,
      documents: list.map((k) => ({
        customer: names.get(k.user_id) ?? 'Unknown customer',
        customer_id: k.user_id,
        document: k.title,
        document_type: k.document_type,
        expiry_date: k.expiry_date,
        expired: String(k.expiry_date) < today,
      })),
    };
  },
};

const kycSummary: ToolDef = {
  name: 'kyc_summary',
  description: 'KYC counts for this bank: documents per status, expired verified documents, and actions held today because KYC was missing.',
  parameters: obj({}),
  async handler(_args, ctx) {
    const today = istToday(ctx.now);
    // Counted by the database (head request), so large banks are not cut off at a row limit.
    const count = async (query: PromiseLike<{ count: number | null; error: { message: string } | null }>) => {
      const { count: n, error } = await query;
      if (error) throw new ToolError(`Database read failed: ${error.message}`);
      return n ?? 0;
    };
    const docs = () => db(ctx).from('kyc_records').select('id', { count: 'exact', head: true }).eq('tenant_id', ctx.auth.tenantId);
    const [verified, underReview, pending, archived, expired, held] = await Promise.all([
      count(docs().eq('status', 'Verified')),
      count(docs().eq('status', 'Under Review')),
      count(docs().eq('status', 'Pending')),
      count(docs().eq('status', 'Archived')),
      count(docs().eq('status', 'Verified').lt('expiry_date', today)),
      count(
        db(ctx)
          .from('alerts')
          .select('id', { count: 'exact', head: true })
          .eq('tenant_id', ctx.auth.tenantId)
          .eq('rule_code', 'KYC_MISSING')
          .eq('alert_date', today),
      ),
    ]);
    return {
      date: today,
      documents_by_status: { verified, under_review: underReview, pending, archived },
      verified_but_expired: expired,
      actions_held_today: held,
    };
  },
};

// ------------------------------------------------------------------ main
const askAgent: ToolDef = {
  name: 'ask_agent',
  description:
    'Ask a specialist agent (finance, support or compliance) a question for this bank and get its answer. Use for focused questions in that area.',
  parameters: obj(
    {
      agent: { type: 'string', enum: ['finance', 'support', 'compliance'] },
      question: { type: 'string' },
    },
    ['agent', 'question'],
  ),
  async handler(args, ctx) {
    const agent = str(args.agent, 20) as AgentName | undefined;
    const question = str(args.question, 1000);
    if (!agent || !['finance', 'support', 'compliance'].includes(agent) || !question) {
      throw new ToolError('agent (finance|support|compliance) and question are required.');
    }
    if (!ctx.askAgent) throw new ToolError('ask_agent is not available here.');
    return { agent, answer: await ctx.askAgent(agent, question) };
  },
};

// ------------------------------------------------------------------ registry
export const TOOLS: Record<string, ToolDef> = Object.fromEntries(
  [
    searchPolicy,
    listAlerts,
    getCustomerTransactions,
    explainAlert,
    listTickets,
    getTicket,
    draftReply,
    myTransactions,
    myTickets,
    myKycStatus,
    myOnboardingSteps,
    raiseTicket,
    listPendingKyc,
    listKycAlerts,
    getCustomerKyc,
    listExpiringKyc,
    kycSummary,
    askAgent,
  ].map((t) => [t.name, t]),
);

const FINANCE = ['list_alerts', 'get_customer_transactions', 'explain_alert'];
const SUPPORT = ['list_tickets', 'get_ticket', 'draft_reply'];
const CUSTOMER = ['my_transactions', 'my_tickets', 'my_kyc_status', 'my_onboarding_steps', 'raise_ticket'];
const COMPLIANCE = ['list_pending_kyc', 'list_kyc_alerts', 'get_customer_kyc', 'list_expiring_kyc', 'kyc_summary'];

/** Which tools each agent gets (spec 4.3). */
export const ROLE_TOOLS: Record<AgentName, string[]> = {
  finance: ['search_policy', ...FINANCE],
  support: ['search_policy', ...SUPPORT],
  customer: ['search_policy', ...CUSTOMER],
  compliance: ['search_policy', ...COMPLIANCE],
  // Staff view of the tenant + delegation. Customer "my_*" tools are about the caller's own
  // account, which is meaningless for an admin, so they are left out.
  main: ['search_policy', ...FINANCE, ...SUPPORT, ...COMPLIANCE, 'ask_agent'],
};

/** Roles allowed to run each agent (the router and ask_agent check this). */
export const AGENT_ROLES: Record<AgentName, Role[]> = {
  main: ['ADMIN', 'SUPER_ADMIN'],
  finance: ['FINANCE_ANALYST', 'ADMIN', 'SUPER_ADMIN'],
  support: ['SUPPORT_EXECUTIVE', 'ADMIN', 'SUPER_ADMIN'],
  compliance: ['ADMIN', 'SUPER_ADMIN'],
  customer: ['CUSTOMER'],
};

export function toolsFor(agent: AgentName): ToolDef[] {
  return ROLE_TOOLS[agent].map((n) => TOOLS[n]!).filter(Boolean);
}

/** search_policy results -> response sources (deduplicated by document). */
export function sourcesFrom(result: unknown): AgentSource[] {
  const list = (result as { results?: { title: string; document_id: string | null; similarity: number | null }[] })?.results;
  if (!Array.isArray(list)) return [];
  return list.map(({ title, document_id, similarity }) => ({ title, document_id, similarity }));
}
