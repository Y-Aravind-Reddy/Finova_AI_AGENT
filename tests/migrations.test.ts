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

/** Body of `CREATE OR REPLACE FUNCTION public.<fn>(` up to its closing `$$;` (LF line ends). */
function fnBody(text: string, fn: string): string {
  const src = text.replace(/\r\n/g, '\n');
  const start = src.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`);
  if (start < 0) throw new Error(`function ${fn} not found`);
  return src.slice(start, src.indexOf('\n$$;', start));
}

/**
 * Lines of `before` that are not found, in order, in `after`. Empty = the redefinition only ADDS
 * lines, so a copied function cannot silently change a rule.
 */
function removedLines(before: string, after: string): string[] {
  const old = before.split('\n');
  let i = 0;
  for (const line of after.split('\n')) if (i < old.length && line === old[i]) i++;
  return old.slice(i);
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

describe('rule engine hardening migration', () => {
  const original = read(files.find((f) => f.endsWith('_alert_triggers.sql'))!);
  const sql = read(files.find((f) => f.endsWith('_rule_engine_hardening.sql'))!);

  const RULE_FNS = ['transactions_alert_check', 'support_tickets_auto_assign', 'support_ticket_events'];

  it.each(RULE_FNS)('%s keeps every original line, in order (only additions, except approved D-1)', (fn) => {
    // The only approved change to an original line is the LARGE_TXN comparison (decision D-1).
    const approved = fnBody(original, fn).replace(
      '                IF v_amount_inr >= r.large_txn_inr THEN',
      '                IF v_amount_inr > r.large_txn_inr THEN  -- D-1: strictly above the limit',
    );
    expect(removedLines(approved, fnBody(sql, fn))).toEqual([]);
  });

  it('LARGE_TXN fires only strictly above the limit (D-1)', () => {
    const body = fnBody(sql, 'transactions_alert_check');
    expect(body).toMatch(/IF v_amount_inr > r\.large_txn_inr THEN/);
    expect(body).not.toMatch(/v_amount_inr >= r\.large_txn_inr/);
  });

  it.each(RULE_FNS)('%s records a durable RULE_ENGINE_ERROR and still never blocks', (fn) => {
    const body = fnBody(sql, fn);
    expect(body).toMatch(/EXCEPTION\s+WHEN\s+OTHERS\s+THEN\s+RAISE\s+WARNING[^;]*;\s+PERFORM public\.record_rule_engine_error\(/);
    expect(body).not.toMatch(/\bRAISE\s+EXCEPTION\b/i);
  });

  it('the error recorder itself can never raise and is not callable by app users', () => {
    const body = fnBody(sql, 'record_rule_engine_error');
    expect(body).toMatch(/EXCEPTION\s+WHEN\s+OTHERS\s+THEN\s+RAISE\s+WARNING/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.record_rule_engine_error\([^)]*\) FROM PUBLIC, anon, authenticated;/);
  });

  it('auto-assign takes a per-tenant lock BEFORE counting open tickets', () => {
    const body = fnBody(sql, 'support_tickets_auto_assign');
    const lock = body.indexOf("pg_advisory_xact_lock(hashtext('finova_ticket_assign:' || NEW.tenant_id))");
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(body.indexOf('open_count'));
  });

  it('audits ticket status changes and reassignment', () => {
    const body = fnBody(sql, 'support_ticket_events');
    expect(body).toContain("'TICKET_STATUS_CHANGED'");
    expect(body).toContain("'TICKET_REASSIGNED'");
    expect(body).toMatch(/NEW\.status IS DISTINCT FROM OLD\.status/);
    expect(body).toMatch(/NEW\.assigned_executive IS DISTINCT FROM OLD\.assigned_executive/);
  });
});

describe('daily report alert items migration', () => {
  const original = read(files.find((f) => f.endsWith('_jobs_and_cron.sql'))!);
  const sql = read(files.find((f) => f.endsWith('_daily_report_alert_items.sql'))!);
  const body = fnBody(sql, 'daily_report_stats');

  it('daily_report_stats keeps every original line, in order (only additions)', () => {
    expect(removedLines(fnBody(original, 'daily_report_stats'), body)).toEqual([]);
  });

  it('returns per-alert severity, transaction ref, customer ref, reason and status', () => {
    for (const key of ["'alert_items'", "'alert_items_total'", "'severity'", "'transaction_id'", "'customer_ref'", "'reason'", "'status'"]) {
      expect(body).toContain(key);
    }
  });

  it('lists transaction rules only (the report also goes to FINANCE_ANALYST) and caps the list', () => {
    const lists = [...body.matchAll(/rule_code IN \(([^)]*)\)/g)].map((m) => m[1]);
    expect(lists.length).toBeGreaterThanOrEqual(2);
    for (const l of lists) expect(l).toBe("'COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN'");
    expect(body).toMatch(/LIMIT 200/);
  });

  it('stays callable only by service_role', () => {
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.daily_report_stats\(TEXT, DATE\) FROM PUBLIC, anon, authenticated;/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.daily_report_stats\(TEXT, DATE\) TO service_role;/);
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

describe('RED alert SMS migration', () => {
  const sql = read(files.find((f) => f.endsWith('_red_alert_sms.sql'))!);
  const fnBody = (fn: string) => {
    const body = sql.slice(sql.indexOf(`FUNCTION public.${fn}(`));
    return body.slice(0, body.indexOf('$$;', body.indexOf('AS $$') + 5));
  };

  it('SMS is off by default per tenant, with a capped hourly limit the ADMIN can edit', () => {
    expect(sql).toMatch(/sms_enabled\s+BOOLEAN NOT NULL DEFAULT FALSE/);
    expect(sql).toMatch(/max_sms_per_hour\s+INT\s+NOT NULL DEFAULT 20/);
    expect(sql).toMatch(/CHECK \(max_sms_per_hour BETWEEN 1 AND 500\)/);
    expect(sql).toMatch(/GRANT UPDATE \(sms_enabled, max_sms_per_hour\) ON TABLE public\.alert_rules TO authenticated/);
  });

  it('sms_deliveries is server-only: RLS on, no grants or policies for app users', () => {
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.sms_deliveries FROM PUBLIC, anon, authenticated/);
    expect(sql).toMatch(/ALTER TABLE public\.sms_deliveries ENABLE ROW LEVEL SECURITY/);
    expect(sql).not.toMatch(/CREATE POLICY[^;]*sms_deliveries/i);
    expect(sql).toMatch(/UNIQUE \(notification_id, user_id\)/);
  });

  it('only RED notifications, only staff roles, never customers', () => {
    const claim = fnBody('claim_sms_deliveries');
    expect(claim).toMatch(/nt\.severity = 'RED'/);
    expect(claim).toMatch(/r\.sms_enabled/);
    expect(claim).toMatch(/p\.role::text IN \('ADMIN', 'FINANCE_ANALYST', 'SUPPORT_EXECUTIVE'\)/);
    expect(claim).not.toMatch(/CUSTOMER/);
    expect(claim).toMatch(/p\.status::text = 'Active'/);
  });

  it('claims with SKIP LOCKED, applies the hourly cap under a per-tenant lock', () => {
    const claim = fnBody('claim_sms_deliveries');
    expect(claim).toMatch(/FOR UPDATE OF nt SKIP LOCKED/);
    expect(claim).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(claim).toMatch(/pg_advisory_xact_lock/);
    expect(claim).toMatch(/Hourly SMS cap reached/);
  });

  it('writes audit rows and every function is callable only by service_role', () => {
    expect(fnBody('complete_sms_delivery')).toMatch(/write_system_audit_log/);
    expect(fnBody('claim_sms_deliveries')).toMatch(/write_system_audit_log/);
    const fns = [...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.(\w+)/gi)].map((m) => m[1]!);
    expect(fns.sort()).toEqual(['claim_sms_deliveries', 'complete_sms_delivery', 'normalize_phone_e164']);
    for (const fn of fns) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated`));
      expect(sql).not.toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO[^;]*authenticated`));
    }
  });
});

describe('agent_raise_ticket fix', () => {
  it('stores the message in notes (scanned by the emergency rule) and changes nothing else', () => {
    const old = fnBody(read('20261219090000_agent_actions.sql'), 'agent_raise_ticket');
    const fixed = fnBody(read('20261231100000_agent_raise_ticket_notes.sql'), 'agent_raise_ticket');
    expect(fixed).toBe(old.replace('subject, description,', 'subject, notes,'));
  });
});

describe('voice account access migration', () => {
  const sql = read(files.find((f) => f.endsWith('_voice_account_access.sql'))!).replace(/\r\n/g, '\n');
  const fns = [...sql.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.(\w+)/gi)].map((m) => m[1]!);

  it('every function anon may call checks the secret before anything else', () => {
    const open = [...sql.matchAll(/GRANT EXECUTE ON FUNCTION public\.(\w+)\([^)]*\) TO anon;/g)].map((m) => m[1]!);
    expect(open.sort()).toEqual(fns.filter((f) => f !== 'voice_require_secret').sort());
    for (const fn of open) expect(fnBody(sql, fn), fn).toMatch(/\nBEGIN\n\s+PERFORM public\.voice_require_secret\(p_secret\);/);
    for (const fn of fns) expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated`));
  });

  it('codes are server-only and calls are read-only for staff', () => {
    expect(sql).not.toMatch(/CREATE POLICY[^;]*voice_otps/i);
    expect(sql).toContain('REVOKE ALL ON TABLE public.voice_otps FROM PUBLIC, anon, authenticated;');
    expect(sql).not.toMatch(/GRANT (INSERT|UPDATE|DELETE|ALL)/i);
    expect(fnBody(sql, 'voice_account_context')).not.toMatch(/risk_score/);
  });
});
