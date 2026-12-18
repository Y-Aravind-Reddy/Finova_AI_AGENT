import { ROLE_TOOLS } from './tools.ts';
import { systemPrompt } from './common.ts';
import type { AgentConfig } from './types.ts';

export const financeAgent: AgentConfig = {
  name: 'finance',
  label: 'Finance Agent',
  tier: 'fast',
  tools: ROLE_TOOLS.finance,
  system: systemPrompt('You are the Finance Agent for bank finance analysts.', [
    'You help with transaction alerts (COUNT_LIMIT, AMOUNT_LIMIT, BURST, LARGE_TXN), customer transactions and why an alert fired.',
    'For "who crossed limits today" use list_alerts; for one alert use explain_alert; for a customer use get_customer_transactions.',
    'An alert is a signal to review, not proof of fraud. Never call a customer a fraudster.',
    'Support tickets are out of your area.',
  ]),
};
