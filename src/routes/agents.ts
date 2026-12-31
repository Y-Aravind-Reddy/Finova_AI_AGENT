import type { Content } from '@google/genai';
import { Router, type Request, type RequestHandler } from 'express';
import { authenticate, getAuth, type AuthContext, type AuthResult } from '../auth.ts';
import { checkAnswer, checkQuestion } from '../agents/guardrail.ts';
import { AGENTS, agentForRole, agentsForRole } from '../agents/router.ts';
import { geminiGenerate, runAgent, uniqueSources, type Generate } from '../agents/runAgent.ts';
import type { AgentName, AgentResult } from '../agents/types.ts';
import { embedText768 } from '../lib/gemini.ts';
import { errorMessage, logger } from '../lib/logger.ts';
import { ConfigError } from '../lib/supabase.ts';

/**
 * /api/agents/* — signed-in users only (Supabase JWT). Role and tenant come from
 * profiles via the verified token (CLAUDE.md rule 1); every database call uses the
 * caller's own client so RLS applies (rule 2). No service role here (rule 3).
 *
 *   GET  /api/agents/me    -> { role, agent, label, tools[], agents[{ name, label }] }
 *   POST /api/agents/chat  { message, thread_id?, agent? } -> { answer, steps[], sources[], thread_id, agent }
 *
 * `agent` lets an ADMIN talk to a specialist (e.g. compliance) directly. It can only pick
 * from the agents the verified role already has; it never adds rights.
 */

export const MAX_MESSAGE_CHARS = 4000;

export const EMPTY_ANSWER = "Sorry, I couldn't find an answer to that. Please try rephrasing.";
export const POLICY_FALLBACK_ANSWER =
  "I can't look up the bank's policy documents right now. Please try again in a few minutes, or contact your bank for help.";

/** Used only when the model returned no text: a failed policy search gets its own honest message. */
export function fallbackAnswer(result: AgentResult): string {
  return result.steps.some((s) => s.tool === 'search_policy' && !s.ok) ? POLICY_FALLBACK_ANSWER : EMPTY_ANSWER;
}
export const RATE_LIMIT_PER_MIN = 10;
const HISTORY_MESSAGES = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AgentsDeps {
  authenticate?: (req: Request) => Promise<AuthResult>;
  generate?: Generate;
  embed?: (text: string) => Promise<number[]>;
  now?: () => Date;
}

/** Per-instance limiter (backs up the database limiter if that RPC is unavailable). */
export class MinuteLimiter {
  private hits = new Map<string, number[]>();
  constructor(private readonly limit: number) {}

  take(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (!v.some((t) => now - t < 60_000)) this.hits.delete(k);
    }
    return true;
  }
}

/** check_ai_rate_limit_v218 (uses auth.uid()). Returns false only on an explicit "limited". */
async function databaseAllows(auth: AuthContext): Promise<boolean> {
  try {
    const { data, error } = await auth.supabase.rpc('check_ai_rate_limit_v218');
    if (error) {
      logger.warn('ai rate limit rpc failed; using local limit only', { error: error.message.slice(0, 150) });
      return true;
    }
    if (data === false) return false;
    if (data && typeof data === 'object') {
      const d = data as Record<string, unknown>;
      if (d.allowed === false || d.ok === false || d.limited === true) return false;
    }
    return true;
  } catch (err) {
    logger.warn('ai rate limit rpc threw; using local limit only', { error: errorMessage(err).slice(0, 150) });
    return true;
  }
}

async function loadOrCreateThread(
  auth: AuthContext,
  threadId: string | undefined,
  message: string,
  agent: string,
): Promise<{ id: string | null; history: Content[]; notFound?: boolean }> {
  const db = auth.supabase;

  if (threadId) {
    const { data: thread } = await db
      .from('ai_chat_threads')
      .select('id, tenant_id, user_id')
      .eq('id', threadId)
      .eq('user_id', auth.userId)
      .eq('tenant_id', auth.tenantId)
      .maybeSingle();
    if (!thread) return { id: null, history: [], notFound: true };

    const { data: msgs } = await db
      .from('ai_chat_messages')
      .select('role, content, created_at')
      .eq('thread_id', threadId)
      .order('created_at', { ascending: false })
      .limit(HISTORY_MESSAGES);
    const history: Content[] = (msgs ?? [])
      .reverse()
      .filter((m) => typeof m.content === 'string' && m.content.trim())
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: String(m.content).slice(0, 4000) }] }));
    return { id: threadId, history };
  }

  const { data, error } = await db
    .from('ai_chat_threads')
    .insert({
      tenant_id: auth.tenantId,
      user_id: auth.userId,
      title: message.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Agent chat',
      metadata: { agent_mode: true, agent },
    })
    .select('id')
    .single();
  if (error || !data) {
    logger.warn('could not create chat thread', { error: error?.message.slice(0, 150) });
    return { id: null, history: [] };
  }
  return { id: data.id as string, history: [] };
}

async function saveMessages(auth: AuthContext, threadId: string | null, message: string, result: AgentResult, agent: string) {
  if (!threadId) return;
  const db = auth.supabase;
  const base = { thread_id: threadId, tenant_id: auth.tenantId };
  const { error } = await db.from('ai_chat_messages').insert([
    { ...base, role: 'user', content: message, citations: [], telemetry: {} },
    {
      ...base,
      role: 'assistant',
      content: result.answer,
      citations: result.sources,
      telemetry: { agent, model: result.model, steps: result.steps.map((s) => ({ tool: s.tool, ok: s.ok, summary: s.summary })) },
    },
  ]);
  if (error) logger.warn('could not save chat messages', { error: error.message.slice(0, 150) });

  await db.from('ai_chat_threads').update({ updated_at: new Date().toISOString() }).eq('id', threadId);

  // audit_logs via SECURITY DEFINER RPC (tenant + actor are taken from the session, not from us).
  const { error: auditError } = await db.rpc('agent_audit', {
    p_action: 'AI_AGENT_CHAT',
    p_target: `thread:${threadId} agent:${agent} tools:${result.steps.map((s) => s.tool).join(',') || '-'}`,
  });
  if (auditError) logger.warn('agent audit write failed', { error: auditError.message.slice(0, 150) });
}

export function createAgentsRouter(deps: AgentsDeps = {}): Router {
  const router = Router();
  const auth = deps.authenticate ?? ((req: Request) => authenticate(req));
  const generate = deps.generate ?? geminiGenerate;
  const embed = deps.embed ?? ((text: string) => embedText768(text));
  const now = deps.now ?? (() => new Date());
  const limiter = new MinuteLimiter(RATE_LIMIT_PER_MIN);

  const requireUser: RequestHandler = async (req, res, next) => {
    const result = await auth(req);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, details: result.details });
      return;
    }
    res.locals.auth = result.auth;
    next();
  };
  router.use(requireUser);

  router.get('/me', (_req, res) => {
    const a = getAuth(res);
    const agent = agentForRole(a.role);
    res.json({
      role: a.role,
      agent: agent.name,
      label: agent.label,
      tools: agent.tools,
      agents: agentsForRole(a.role).map((name) => ({ name, label: AGENTS[name].label })),
    });
  });

  router.post('/chat', async (req, res) => {
    const a = getAuth(res);
    const body = (req.body ?? {}) as { message?: unknown; thread_id?: unknown; agent?: unknown };
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const threadId = body.thread_id === undefined || body.thread_id === null ? undefined : body.thread_id;

    if (!message) {
      res.status(400).json({ error: 'Bad Request', details: 'message is required.' });
      return;
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      res.status(400).json({ error: 'Bad Request', details: `message must be at most ${MAX_MESSAGE_CHARS} characters.` });
      return;
    }
    if (threadId !== undefined && (typeof threadId !== 'string' || !UUID_RE.test(threadId))) {
      res.status(400).json({ error: 'Bad Request', details: 'thread_id must be a uuid.' });
      return;
    }

    const wanted = body.agent === undefined || body.agent === null ? agentForRole(a.role).name : body.agent;
    if (typeof wanted !== 'string' || !Object.hasOwn(AGENTS, wanted)) {
      res.status(400).json({ error: 'Bad Request', details: 'Unknown agent.' });
      return;
    }
    if (!agentsForRole(a.role).includes(wanted as AgentName)) {
      res.status(403).json({ error: 'Forbidden', details: 'Your role cannot use this agent.' });
      return;
    }
    const agent = AGENTS[wanted as AgentName];

    if (!limiter.take(a.userId) || !(await databaseAllows(a))) {
      res.status(429).json({ error: 'Too Many Requests', details: 'Please wait a minute before asking again.' });
      return;
    }

    try {
      const thread = await loadOrCreateThread(a, threadId, message, agent.name);
      if (thread.notFound) {
        res.status(404).json({ error: 'Not Found', details: 'Chat thread not found.' });
        return;
      }

      let result: AgentResult;
      const pre = checkQuestion(a.role, agent.name, message);
      if (!pre.ok) {
        result = { answer: pre.answer, steps: [], sources: [], model: null };
      } else {
        result = await runAgent({
          agent,
          message,
          history: thread.history,
          ctx: { auth: a, embed, now: now() },
          generate,
          agents: AGENTS,
        });
        if (!result.answer) result.answer = fallbackAnswer(result);

        // Model answers only (our own fixed refusal texts name what they refuse).
        const post = checkAnswer(a.role, result.answer, a.email);
        if (!post.ok) logger.warn('guardrail replaced an answer', { agent: agent.name, violations: post.violations });
        result = { ...result, answer: post.answer, sources: uniqueSources(result.sources) };
      }

      await saveMessages(a, thread.id, message, result, agent.name);

      res.json({
        answer: result.answer,
        steps: result.steps,
        sources: result.sources,
        thread_id: thread.id,
        agent: agent.name,
      });
    } catch (err) {
      if (err instanceof ConfigError) {
        logger.error('agent misconfigured', { error: err.message });
        res.status(500).json({ error: 'Configuration Error', details: 'The assistant is not configured on the server.' });
        return;
      }
      logger.error('agent chat failed', { agent: agent.name, error: errorMessage(err).slice(0, 300) });
      res.status(503).json({ error: 'Service Unavailable', details: 'The assistant is busy right now. Please try again.' });
    }
  });

  return router;
}
