import { errorMessage, logger } from '../lib/logger.ts';
import { geminiText, type TextGen } from './ai.ts';
import { istDate, serviceRpc, type JobRpc } from './db.ts';

/**
 * Daily report (spec 4.2). Called by pg_cron at 09:00 IST for the previous India day.
 *
 *  - daily_report_stats() computes every number in SQL.
 *  - The Main Agent writes a short report from those numbers ONLY
 *    (falls back to a plain numbers-only text if Gemini is unavailable).
 *  - store_daily_report() saves it once per tenant per day (daily_reports UNIQUE)
 *    and notifies ADMIN + FINANCE_ANALYST (emailed by the dispatch job).
 *    Running the job twice never creates a second report.
 */

export interface DailyStats {
  tenant_id: string;
  date: string;
  alerts_total: number;
  alerts_by_rule: Record<string, number>;
  alerts_by_severity: Record<string, number>;
  top_customers: { customer: string; alerts: number; rules: string[] }[];
  open_red_alerts: number;
  open_red_items: { rule: string; ticket_id: string | null; transaction_id: string | null; customer: string | null }[];
  tickets: { open: number; open_urgent: number; open_unassigned: number; emergency_on_date: number };
}

export const MAIN_AGENT_REPORT_SYSTEM = [
  'You are the Main Agent of Finova, a banking platform. Write the daily operations report for the bank admin and finance team.',
  'Use ONLY the numbers and names in the STATS JSON. Never invent, estimate or recalculate numbers.',
  'Structure: one summary sentence; then short lines for Alerts, Customers to review (top customers), Open RED items, Support tickets;',
  'end with at most 2 suggested follow-ups based only on the stats. If a section has nothing, say "None".',
  'Plain text with simple "-" bullets, no markdown headings or bold. Maximum 1200 characters.',
].join(' ');

export function fallbackReport(s: DailyStats): string {
  const rules = Object.entries(s.alerts_by_rule || {})
    .map(([rule, n]) => `${rule} ${n}`)
    .join(', ');
  const top = (s.top_customers || [])
    .slice(0, 5)
    .map((c) => `${c.customer} (${c.alerts})`)
    .join(', ');
  return [
    `Daily report for ${s.date}.`,
    `- Alerts: ${s.alerts_total}${rules ? ` (${rules})` : ''}.`,
    `- Customers to review: ${top || 'None'}.`,
    `- Open RED alerts: ${s.open_red_alerts}.`,
    `- Support tickets: ${s.tickets?.open ?? 0} open, ${s.tickets?.open_urgent ?? 0} urgent, ${s.tickets?.open_unassigned ?? 0} unassigned, ${s.tickets?.emergency_on_date ?? 0} emergency yesterday.`,
  ].join('\n');
}

export interface DailyReportDeps {
  rpc?: JobRpc;
  ai?: TextGen;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidReportDate(date: unknown): date is string {
  return typeof date === 'string' && DATE_RE.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`));
}

export async function dailyReport(
  deps: DailyReportDeps = {},
  date: string = istDate(-1),
): Promise<{ date: string; tenants: number; created: number; fallback: number; failed: number }> {
  if (!isValidReportDate(date)) throw new Error('Invalid report date (YYYY-MM-DD).');
  const rpc = deps.rpc ?? serviceRpc;
  const ai = deps.ai ?? geminiText;

  const tenants = (await rpc<string[]>('daily_report_tenants', { p_date: date })) ?? [];
  let created = 0;
  let fallback = 0;
  let failed = 0;

  for (const tenant of tenants) {
    try {
      const stats = await rpc<DailyStats>('daily_report_stats', { p_tenant_id: tenant, p_date: date });

      let body = fallbackReport(stats);
      let model: string | null = null;
      try {
        const out = await ai({
          system: MAIN_AGENT_REPORT_SYSTEM,
          prompt: `STATS: ${JSON.stringify(stats)}`,
          tier: 'main',
        });
        body = out.text.trim().slice(0, 4000);
        model = out.model;
      } catch (err) {
        fallback++;
        logger.warn('daily report used numbers-only text', { tenant, error: errorMessage(err).slice(0, 200) });
      }

      const id = await rpc<string | null>('store_daily_report', {
        p_tenant_id: tenant,
        p_date: date,
        p_body: body,
        p_stats: stats,
        p_model: model,
      });
      if (id) created++;
    } catch (err) {
      failed++;
      logger.error('daily report failed', { tenant, error: errorMessage(err).slice(0, 200) });
    }
  }

  logger.info('daily report done', { date, tenants: tenants.length, created, fallback, failed });
  return { date, tenants: tenants.length, created, fallback, failed };
}
