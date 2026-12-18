import { logger } from '../lib/logger.ts';
import { serviceRpc, type JobRpc } from './db.ts';

/**
 * RED escalation (spec 4.2). Called by pg_cron every 5 minutes.
 * Pure SQL rule (escalate_red_alerts): OPEN RED alerts older than the tenant's
 * red_ticket_escalation_minutes -> one RED notification to ADMIN, once per alert
 * (alerts.escalated_at). No AI involved.
 */
export async function redTicketEscalation(deps: { rpc?: JobRpc } = {}): Promise<{ escalated: number }> {
  const rpc = deps.rpc ?? serviceRpc;
  const result = (await rpc<{ escalated?: number }>('escalate_red_alerts', { p_limit: 100 })) ?? {};
  const escalated = Number(result.escalated) || 0;
  if (escalated > 0) logger.info('red alerts escalated', { escalated });
  return { escalated };
}
