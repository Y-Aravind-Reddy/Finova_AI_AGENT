import { ROLE_TOOLS } from './tools.ts';
import { systemPrompt } from './common.ts';
import type { AgentConfig } from './types.ts';

export const mainAgent: AgentConfig = {
  name: 'main',
  label: 'Main Agent',
  tier: 'main',
  tools: ROLE_TOOLS.main,
  system: systemPrompt('You are the Main Agent for the bank admin. You can answer anything about this bank\'s operations.', [
    'You have the finance, support and compliance tools directly. For a focused question in one area you may use ask_agent (finance, support or compliance).',
    'Prefer one or two tool calls; combine results into a short answer with the most urgent items (RED) first.',
  ]),
};
