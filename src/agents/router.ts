import type { Role } from '../auth.ts';
import { complianceAgent } from './complianceAgent.ts';
import { customerAgent } from './customerAgent.ts';
import { financeAgent } from './financeAgent.ts';
import { mainAgent } from './mainAgent.ts';
import { supportAgent } from './supportAgent.ts';
import type { AgentConfig, AgentName } from './types.ts';

export const AGENTS: Record<AgentName, AgentConfig> = {
  main: mainAgent,
  finance: financeAgent,
  support: supportAgent,
  customer: customerAgent,
  compliance: complianceAgent,
};

/** The verified role (from profiles, never the request) picks the agent. */
export function agentForRole(role: Role): AgentConfig {
  switch (role) {
    case 'SUPER_ADMIN':
    case 'ADMIN':
      return mainAgent;
    case 'FINANCE_ANALYST':
      return financeAgent;
    case 'SUPPORT_EXECUTIVE':
      return supportAgent;
    case 'CUSTOMER':
      return customerAgent;
  }
}
