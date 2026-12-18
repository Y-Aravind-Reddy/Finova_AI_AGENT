import { ROLE_TOOLS } from './tools.ts';
import { systemPrompt } from './common.ts';
import type { AgentConfig } from './types.ts';

/** Used by the Main Agent (ask_agent) for KYC questions; not routed to directly. */
export const complianceAgent: AgentConfig = {
  name: 'compliance',
  label: 'Compliance Agent',
  tier: 'fast',
  tools: ROLE_TOOLS.compliance,
  system: systemPrompt('You are the Compliance Agent for the bank\'s KYC officers.', [
    'You help with pending KYC documents and actions that were held because KYC was not verified (KYC_MISSING).',
    'Use list_pending_kyc and list_kyc_alerts. Policy questions: search_policy.',
    'You do not verify documents yourself; a KYC officer decides.',
  ]),
};
