import type { AuthContext, Role } from '../auth.ts';
import type { ModelTier } from '../lib/gemini.ts';

export type AgentName = 'main' | 'finance' | 'support' | 'customer' | 'compliance';

/** Everything a tool may use. `auth.supabase` is the CALLER'S client: RLS always applies. */
export interface ToolContext {
  auth: Pick<AuthContext, 'userId' | 'email' | 'role' | 'tenantId' | 'supabase'>;
  /** Policy search embedding (injected in tests). */
  embed: (text: string) => Promise<number[]>;
  /** Used by ask_agent (main agent only). */
  askAgent?: (agent: AgentName, question: string) => Promise<string>;
  now: Date;
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema for the arguments (Gemini parametersJsonSchema). */
  parameters: Record<string, unknown>;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

export interface AgentConfig {
  name: AgentName;
  /** Shown in the UI. */
  label: string;
  tier: ModelTier;
  tools: string[];
  system: string;
}

export interface AgentStep {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  /** Short result summary for the "Agent steps" panel (never the raw data). */
  summary: string;
}

export interface AgentSource {
  title: string;
  document_id: string | null;
  similarity: number | null;
}

export interface AgentResult {
  answer: string;
  steps: AgentStep[];
  sources: AgentSource[];
  model: string | null;
}

export type { Role };
