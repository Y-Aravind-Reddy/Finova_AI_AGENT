-- ==============================================================================
-- FINOVA AI — DAILY REPORT: PER-ALERT LINES (audit phase 2)
-- Migration ID: 20261223100000_daily_report_alert_items
-- Requires: 20261218090000_jobs_and_cron.sql
-- Audit ref: FINOVA_AUDIT_REPORT.md M-1
--
-- daily_report_stats() now also returns
--   alert_items        - one row per transaction alert of the day (RED first, max 200):
--                        severity, rule, reason, transaction_id, customer, customer_ref,
--                        status (investigation status), escalated, created_at
--   alert_items_total  - how many there were (the list may be capped)
-- Everything else is unchanged (function copied from 20261218090000 §7.2).
-- The Render job prints these lines itself; the AI only writes the summary above them.
--
-- Review, then apply to a TEST project first. Safe to re-run (CREATE OR REPLACE).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.daily_report_stats(p_tenant_id TEXT, p_date DATE)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_by_rule     JSONB;
    v_by_severity JSONB;
    v_total       INT;
    v_top         JSONB;
    v_open_red    JSONB;
    v_open_red_n  INT;
    v_tickets     JSONB;
    v_items       JSONB;
    v_items_total INT;
BEGIN
    SELECT COALESCE(jsonb_object_agg(rule_code, n), '{}'::jsonb), COALESCE(SUM(n), 0)::INT
    INTO v_by_rule, v_total
    FROM (SELECT rule_code, count(*) AS n FROM public.alerts
          WHERE tenant_id = p_tenant_id AND alert_date = p_date GROUP BY rule_code) t;

    SELECT COALESCE(jsonb_object_agg(severity, n), '{}'::jsonb)
    INTO v_by_severity
    FROM (SELECT severity, count(*) AS n FROM public.alerts
          WHERE tenant_id = p_tenant_id AND alert_date = p_date GROUP BY severity) t;

    SELECT COALESCE(jsonb_agg(jsonb_build_object('customer', name, 'alerts', n, 'rules', rules)
                              ORDER BY n DESC, name), '[]'::jsonb)
    INTO v_top
    FROM (
        SELECT COALESCE(NULLIF(TRIM(p.name), ''), p.email, 'Unknown customer') AS name,
               count(*) AS n,
               jsonb_agg(DISTINCT a.rule_code) AS rules
        FROM public.alerts a
        LEFT JOIN public.profiles p ON p.id = a.customer_user_id
        WHERE a.tenant_id = p_tenant_id AND a.alert_date = p_date AND a.customer_user_id IS NOT NULL
        GROUP BY a.customer_user_id, p.name, p.email
        ORDER BY count(*) DESC
        LIMIT 10
    ) t;

    SELECT count(*)::INT INTO v_open_red_n
    FROM public.alerts WHERE tenant_id = p_tenant_id AND status = 'OPEN' AND severity = 'RED';

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'rule', rule_code, 'ticket_id', ticket_id, 'transaction_id', transaction_id,
               'customer', details->>'customer_name', 'created_at', created_at) ORDER BY created_at), '[]'::jsonb)
    INTO v_open_red
    FROM (SELECT * FROM public.alerts
          WHERE tenant_id = p_tenant_id AND status = 'OPEN' AND severity = 'RED'
          ORDER BY created_at LIMIT 10) t;

    SELECT jsonb_build_object(
               'open',            count(*) FILTER (WHERE status IN ('Open', 'In Progress', 'Pending Client')),
               'open_urgent',     count(*) FILTER (WHERE status IN ('Open', 'In Progress', 'Pending Client')
                                                     AND priority IN ('Urgent', 'Critical')),
               'open_unassigned', count(*) FILTER (WHERE status IN ('Open', 'In Progress', 'Pending Client')
                                                     AND COALESCE(NULLIF(TRIM(assigned_executive), ''), 'Unassigned')
                                                         IN ('Unassigned', 'Unassigned Desk')))
    INTO v_tickets
    FROM public.support_tickets
    WHERE tenant_id = p_tenant_id;

    -- One line per transaction alert of the day: severity, transaction reference,
    -- customer reference, reason and investigation status (RED first, max 200).
    -- Transaction rules only: the report also goes to FINANCE_ANALYST, whose RLS
    -- does not cover ticket or KYC alerts.
    SELECT count(*)::INT INTO v_items_total
    FROM public.alerts
    WHERE tenant_id = p_tenant_id AND alert_date = p_date
      AND rule_code IN ('COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN');

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'severity',       t.severity,
               'rule',           t.rule_code,
               'reason',         CASE t.rule_code
                                     WHEN 'COUNT_LIMIT'  THEN 'Daily transaction count limit crossed'
                                     WHEN 'AMOUNT_LIMIT' THEN 'Daily amount limit crossed'
                                     WHEN 'BURST'        THEN 'Burst of transactions'
                                     WHEN 'LARGE_TXN'    THEN 'Large transaction'
                                 END,
               'transaction_id', t.transaction_id,
               'customer',       t.customer,
               'customer_ref',   t.customer_user_id,
               'status',         t.status,
               'escalated',      t.escalated_at IS NOT NULL,
               'created_at',     t.created_at
           ) ORDER BY (t.severity = 'RED') DESC, t.created_at), '[]'::jsonb)
    INTO v_items
    FROM (
        SELECT a.severity, a.rule_code, a.transaction_id, a.customer_user_id, a.status,
               a.escalated_at, a.created_at,
               COALESCE(NULLIF(TRIM(p.name), ''), a.details->>'customer_name', 'Unknown customer') AS customer
        FROM public.alerts a
        LEFT JOIN public.profiles p ON p.id = a.customer_user_id
        WHERE a.tenant_id = p_tenant_id AND a.alert_date = p_date
          AND a.rule_code IN ('COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN')
        ORDER BY (a.severity = 'RED') DESC, a.created_at
        LIMIT 200
    ) t;

    RETURN jsonb_build_object(
        'tenant_id',            p_tenant_id,
        'date',                 p_date,
        'alerts_total',         v_total,
        'alerts_by_rule',       v_by_rule,
        'alerts_by_severity',   v_by_severity,
        'top_customers',        v_top,
        'open_red_alerts',      v_open_red_n,
        'open_red_items',       v_open_red,
        'alert_items',          v_items,
        'alert_items_total',    v_items_total,
        'tickets',              v_tickets || jsonb_build_object(
                                    'emergency_on_date', COALESCE((v_by_rule->>'EMERGENCY_TICKET')::INT, 0))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.daily_report_stats(TEXT, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.daily_report_stats(TEXT, DATE) TO service_role;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- VERIFY (optional)
-- SELECT public.daily_report_stats('<tenant id>', (timezone('Asia/Kolkata', now()))::date - 1)
--        -> 'alert_items';
-- ==============================================================================
