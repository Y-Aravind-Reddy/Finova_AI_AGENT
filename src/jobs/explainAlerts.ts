import { errorMessage, logger } from '../lib/logger.ts';
import { clip, geminiText, type TextGen } from './ai.ts';
import { serviceRpc, type JobRpc } from './db.ts';

/**
 * Alert explanations (spec 4.1, after email dispatch).
 * Alerts with ai_explanation IS NULL -> the Finance Agent writes 2–3 sentences
 * from the alert's `details` ONLY -> saved on the alert (staff-only; customers
 * cannot read alerts). The rule already fired in SQL; the AI only explains it.
 *
 * Each alert gets at most 3 attempts (claim_alerts_for_explanation counts them).
 */

export const EXPLAIN_BATCH = 10;

export interface ClaimedAlert {
  id: string;
  tenant_id: string;
  rule_code: string;
  severity: string;
  details: Record<string, unknown>;
}

const RULE_MEANING: Record<string, string> = {
  COUNT_LIMIT: "the customer's number of transactions today went over the bank's daily count limit",
  AMOUNT_LIMIT: "the customer's total amount moved today (in INR) went over the bank's daily amount limit",
  BURST: 'the customer made many transactions within a very short time window',
  LARGE_TXN: 'a single transaction was at or above the bank\'s large-transaction threshold (in INR)',
  KYC_MISSING: 'the customer tried an action that needs verified KYC, but their KYC is not verified, so the action was held',
  EMERGENCY_TICKET: 'a support ticket matched emergency keywords or was marked Urgent',
};

export const FINANCE_AGENT_SYSTEM = [
  'You are the Finance Agent of Finova, a banking platform. You explain alerts to bank staff.',
  'Write 2 or 3 short, plain sentences: what happened and why the rule fired, then one practical next step for the analyst.',
  'Use ONLY the facts in the DETAILS JSON. Never invent amounts, counts, dates, names or limits.',
  'Do not judge whether the customer is guilty and do not suggest changing limits.',
  'If amount_inr is null or unconverted is true, say the amount could not be converted to INR.',
  'Plain text only: no markdown, no lists, no headings.',
].join(' ');

export function explanationPrompt(a: ClaimedAlert): string {
  return [
    `RULE: ${a.rule_code} (${RULE_MEANING[a.rule_code] ?? 'alert rule'})`,
    `SEVERITY: ${a.severity}`,
    `DETAILS: ${JSON.stringify(a.details ?? {})}`,
  ].join('\n');
}

export interface ExplainDeps {
  rpc?: JobRpc;
  ai?: TextGen;
}

export async function explainAlerts(deps: ExplainDeps = {}): Promise<{ claimed: number; explained: number; failed: number }> {
  const rpc = deps.rpc ?? serviceRpc;
  const ai = deps.ai ?? geminiText;

  const alerts = (await rpc<ClaimedAlert[]>('claim_alerts_for_explanation', { p_limit: EXPLAIN_BATCH })) ?? [];
  let explained = 0;
  let failed = 0;

  // One at a time: keeps Gemini rate limits and the 120 s pg_net timeout comfortable.
  for (const alert of alerts) {
    try {
      const { text } = await ai({ system: FINANCE_AGENT_SYSTEM, prompt: explanationPrompt(alert), tier: 'fast' });
      const saved = await rpc<boolean>('save_alert_explanation', { p_id: alert.id, p_text: clip(text, 900) });
      if (saved) explained++;
    } catch (err) {
      failed++; // left NULL; retried after the lease expires (max 3 attempts)
      logger.warn('alert explanation failed', { alertId: alert.id, error: errorMessage(err).slice(0, 200) });
    }
  }

  if (alerts.length > 0) logger.info('alert explanations done', { claimed: alerts.length, explained, failed });
  return { claimed: alerts.length, explained, failed };
}
