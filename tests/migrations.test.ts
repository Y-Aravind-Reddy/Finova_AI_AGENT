import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Static checks on supabase/migrations (no database needed). Enforces CLAUDE.md conventions:
 *  - 14-digit unique timestamp file names
 *  - every SECURITY DEFINER function sets search_path = public, extensions, pg_temp
 *  - every new table enables RLS in the same migration
 *  - no secrets in SQL
 */
const DIR = fileURLToPath(new URL('../supabase/migrations', import.meta.url));
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
const read = (f: string) => readFileSync(join(DIR, f), 'utf8');

/** Each "CREATE OR REPLACE FUNCTION ... AS $$" header (body excluded). */
function functionHeaders(sql: string): { name: string; header: string }[] {
  const out: { name: string; header: string }[] = [];
  const re = /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+([\w.]+)\s*\(([\s\S]*?)AS\s+\$\$/gi;
  for (const m of sql.matchAll(re)) out.push({ name: m[1]!, header: m[0] });
  return out;
}

describe('supabase migrations', () => {
  it('exist and use unique 14-digit timestamps', () => {
    expect(files.length).toBeGreaterThan(0);
    const stamps = files.map((f) => /^(\d{14})_[a-z0-9_]+\.sql$/.exec(f)?.[1]);
    expect(stamps.every(Boolean)).toBe(true);
    expect(new Set(stamps).size).toBe(files.length);
  });

  it.each(files)('%s: SECURITY DEFINER functions pin search_path', (file) => {
    const bad = functionHeaders(read(file))
      .filter((f) => /SECURITY\s+DEFINER/i.test(f.header))
      .filter((f) => !/SET\s+search_path\s*=\s*public,\s*extensions,\s*pg_temp/i.test(f.header))
      .map((f) => f.name);
    expect(bad).toEqual([]);
  });

  it.each(files)('%s: new tables enable RLS in the same file', (file) => {
    const sql = read(file);
    const tables = [...sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w.]+)/gi)].map((m) => m[1]!);
    const missing = tables.filter(
      (t) => !new RegExp(`ALTER\\s+TABLE\\s+${t.replace('.', '\\.')}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sql),
    );
    expect(missing).toEqual([]);
  });

  it.each(files)('%s: contains no keys or JWTs', (file) => {
    const sql = read(file);
    expect(sql).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/); // JWT
    expect(sql).not.toMatch(/sb_secret_[A-Za-z0-9_-]+/);
    expect(sql).not.toMatch(/service_role_key\s*[:=]/i);
  });

  it.each(files)('%s: contains no email addresses (keep them in Vault)', (file) => {
    expect(read(file)).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
  });
});

describe('alert triggers migration', () => {
  const sql = read(files.find((f) => f.endsWith('_alert_triggers.sql'))!);

  it('creates the three triggers and the KYC gate functions', () => {
    for (const name of [
      'trg_transactions_alert_check',
      'trg_support_tickets_auto_assign',
      'trg_support_ticket_events',
      'public.kyc_gate_check',
      'public.assert_kyc_verified',
    ]) {
      expect(sql).toContain(name);
    }
    expect(sql).toMatch(/ERRCODE\s*=\s*'KYC01'/);
  });

  it('customer-facing transaction text has no thresholds, rule codes or numbers', () => {
    const m = /'Was this you\?',\s*([\s\S]*?)'\/customer\/transactions'/.exec(sql);
    expect(m).not.toBeNull();
    const customerText = m![1]!;
    expect(customerText).not.toMatch(/\d|limit|threshold|score|BURST|LARGE_TXN|COUNT_LIMIT|AMOUNT_LIMIT|r\./i);
  });

  it('never lets a trigger failure block the business action', () => {
    for (const fn of ['transactions_alert_check', 'support_tickets_auto_assign', 'support_ticket_events']) {
      const body = sql.slice(sql.indexOf(`FUNCTION public.${fn}()`));
      const end = body.indexOf('$$;', body.indexOf('AS $$') + 5);
      expect(body.slice(0, end)).toMatch(/EXCEPTION\s+WHEN\s+OTHERS\s+THEN\s+RAISE\s+WARNING/i);
    }
  });
});

describe('jobs + cron migration', () => {
  const sql = read(files.find((f) => f.endsWith('_jobs_and_cron.sql'))!);

  it('reads the Render URL and cron secret from Vault, never hard-coded', () => {
    expect(sql).toContain('vault.decrypted_secrets');
    expect(sql).toContain("'finova_agents_api_url'");
    expect(sql).toContain("'finova_agents_cron_secret'");
    // No real URL in executable SQL (comments may show a placeholder).
    const code = sql.replace(/--.*$/gm, '');
    expect(code).not.toMatch(/https?:\/\//);
    expect(code).not.toMatch(/onrender\.com/);
  });

  it('sends x-cron-secret with a 120 s timeout (Render wake-up)', () => {
    expect(sql).toMatch(/'x-cron-secret'/);
    expect(sql).toMatch(/timeout_milliseconds\s*:=\s*120000/);
  });

  it('schedules the four jobs from spec 3.6', () => {
    for (const [path, schedule] of [
      ['/api/jobs/dispatch', '*/2 * * * *'],
      ['/api/jobs/red-ticket-escalation', '*/5 * * * *'],
      ['/api/jobs/onboarding-reminders', '0 * * * *'],
      ['/api/jobs/daily-report', '30 3 * * *'],
    ]) {
      expect(sql).toContain(`'${schedule}'`);
      expect(sql).toContain(`call_agents_job('${path}')`);
    }
  });

  it('claims rows with SKIP LOCKED so two runs never handle the same row', () => {
    for (const fn of ['claim_notification_emails', 'claim_alerts_for_explanation', 'escalate_red_alerts', 'notify_stalled_onboarding']) {
      const body = sql.slice(sql.indexOf(`FUNCTION public.${fn}(`));
      expect(body.slice(0, body.indexOf('$$;', body.indexOf('AS $$') + 5))).toMatch(/FOR UPDATE[\s\S]*SKIP LOCKED/);
    }
  });

  it('job functions are callable only by service_role', () => {
    const fns = [...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.(\w+)/gi)].map((m) => m[1]!);
    expect(fns.length).toBeGreaterThan(5);
    for (const fn of fns) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated`));
      expect(sql).not.toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO[^;]*authenticated`));
    }
  });
});
