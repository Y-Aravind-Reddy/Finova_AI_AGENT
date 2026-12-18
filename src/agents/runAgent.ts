import {
  FunctionCallingConfigMode,
  type Content,
  type FunctionCall,
  type GenerateContentConfig,
  type Part,
} from '@google/genai';
import { generateWithFallback, type ModelTier } from '../lib/gemini.ts';
import { errorMessage, logger } from '../lib/logger.ts';
import { AGENT_ROLES, sourcesFrom, TOOLS, ToolError } from './tools.ts';
import type { AgentConfig, AgentName, AgentResult, AgentSource, AgentStep, ToolContext } from './types.ts';

/**
 * Gemini function-calling loop shared by all agents.
 *  - At most MAX_TOOL_CALLS tool calls per question, then the model must answer.
 *  - A tool the agent does not own is refused (the model only sees its own tools,
 *    but the check is repeated here).
 *  - Tool errors go back to the model as { error }, never as a crash.
 */

export const MAX_TOOL_CALLS = 5;
const MAX_TOOL_RESULT_CHARS = 12_000;

/** Minimal shape of a Gemini response the loop needs (tests provide fakes). */
export interface ModelResponse {
  text?: string;
  functionCalls?: FunctionCall[];
  candidates?: { content?: Content }[];
}

export type Generate = (req: {
  tier: ModelTier;
  contents: Content[];
  config: GenerateContentConfig;
}) => Promise<{ response: ModelResponse; model: string }>;

export const geminiGenerate: Generate = async ({ tier, contents, config }) => {
  const { response, model } = await generateWithFallback({ tier, contents, config });
  return { response, model };
};

export interface RunOptions {
  agent: AgentConfig;
  message: string;
  history?: Content[];
  ctx: ToolContext;
  generate?: Generate;
  /** Nested ask_agent calls may not delegate again. */
  depth?: number;
  agents?: Record<AgentName, AgentConfig>;
}

function summarise(result: unknown): string {
  if (result && typeof result === 'object') {
    const r = result as Record<string, unknown>;
    if (typeof r.error === 'string') return `error: ${r.error.slice(0, 120)}`;
    if (r.found === false) return 'not found';
    for (const key of ['count', 'found']) if (typeof r[key] === 'number') return `${r[key]} result(s)`;
    for (const key of ['alerts', 'tickets', 'transactions', 'pending', 'documents', 'steps', 'results']) {
      if (Array.isArray(r[key])) return `${(r[key] as unknown[]).length} ${key}`;
    }
    if (typeof r.ticket_id === 'string') return `ticket ${r.ticket_id}`;
    if (typeof r.answer === 'string') return 'answered';
  }
  return 'done';
}

function clipResult(result: unknown): unknown {
  const json = JSON.stringify(result ?? null);
  if (json.length <= MAX_TOOL_RESULT_CHARS) return result;
  return { truncated: true, partial_json: json.slice(0, MAX_TOOL_RESULT_CHARS) };
}

export async function runAgent(opts: RunOptions): Promise<AgentResult> {
  const { agent, message, ctx, depth = 0 } = opts;
  const generate = opts.generate ?? geminiGenerate;

  const allowed = new Set(agent.tools.filter((t) => t !== 'ask_agent' || depth === 0));
  const declarations = [...allowed].map((name) => {
    const t = TOOLS[name]!;
    return { name: t.name, description: t.description, parametersJsonSchema: t.parameters };
  });

  // ask_agent runs a specialist with the SAME caller context (same RLS, same tenant).
  const toolCtx: ToolContext = {
    ...ctx,
    askAgent: async (name, question) => {
      const target = opts.agents?.[name];
      if (!target || !AGENT_ROLES[name].includes(ctx.auth.role)) throw new ToolError(`Agent ${name} is not available.`);
      const sub = await runAgent({ ...opts, agent: target, message: question, history: [], depth: depth + 1 });
      return sub.answer;
    },
  };

  const contents: Content[] = [...(opts.history ?? []), { role: 'user', parts: [{ text: message }] }];
  const steps: AgentStep[] = [];
  const sources: AgentSource[] = [];
  let toolCalls = 0;
  let model: string | null = null;

  for (let round = 0; round <= MAX_TOOL_CALLS; round++) {
    const mustAnswer = toolCalls >= MAX_TOOL_CALLS;
    const config: GenerateContentConfig = {
      systemInstruction: agent.system,
      maxOutputTokens: 2048,
      ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
      ...(mustAnswer && declarations.length
        ? { toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } }
        : {}),
    };

    const out = await generate({ tier: agent.tier, contents, config });
    model = out.model;
    const calls = mustAnswer ? [] : (out.response.functionCalls ?? []);

    if (calls.length === 0) {
      return { answer: (out.response.text ?? '').trim(), steps, sources, model };
    }

    // Keep the model turn as returned (it carries thought signatures for function calling).
    contents.push(out.response.candidates?.[0]?.content ?? { role: 'model', parts: calls.map((c) => ({ functionCall: c })) });

    const responses: Part[] = [];
    for (const call of calls) {
      const name = call.name ?? '';
      const args = (call.args ?? {}) as Record<string, unknown>;
      let result: unknown;

      if (toolCalls >= MAX_TOOL_CALLS) {
        result = { error: 'Tool call limit reached. Answer with what you have.' };
      } else if (!allowed.has(name) || !TOOLS[name]) {
        result = { error: `Tool ${name} is not available to this agent.` };
      } else {
        toolCalls++;
        try {
          result = await TOOLS[name]!.handler(args, toolCtx);
          if (name === 'search_policy') sources.push(...sourcesFrom(result));
        } catch (err) {
          const msg = err instanceof ToolError ? err.message : 'The tool failed. Try again later.';
          if (!(err instanceof ToolError)) logger.warn('agent tool failed', { tool: name, error: errorMessage(err).slice(0, 200) });
          result = { error: msg };
        }
      }

      steps.push({ tool: name, args, ok: !(result as { error?: unknown })?.error, summary: summarise(result) });
      responses.push({ functionResponse: { id: call.id, name, response: { result: clipResult(result) } } });
    }
    contents.push({ role: 'user', parts: responses });
  }

  return { answer: '', steps, sources, model };
}

/** Deduplicate sources by document (keep the best match). */
export function uniqueSources(list: AgentSource[]): AgentSource[] {
  const best = new Map<string, AgentSource>();
  for (const s of list) {
    const key = s.document_id ?? s.title;
    const prev = best.get(key);
    if (!prev || (s.similarity ?? 0) > (prev.similarity ?? 0)) best.set(key, s);
  }
  return [...best.values()];
}
