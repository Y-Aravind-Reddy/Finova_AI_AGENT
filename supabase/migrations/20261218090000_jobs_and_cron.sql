-- ==============================================================================
-- FINOVA AI — AGENTS & SMART NOTIFICATIONS: JOBS + PG_CRON (build step 4)
-- Migration ID: 20261218090000_jobs_and_cron
-- Spec: docs/AGENT_BUILD_SPEC.md sections 3.6, 4.1, 4.2
-- Requires: 20261212090000_alerts_notifications_foundation.sql
--           20261215090000_alert_triggers.sql
--
--   1. Columns          - claim leases (so two job runs never handle the same row)
--   2. daily_reports    - one stored report per tenant per day (+ RLS)
--   3. Email dispatch   - claim_notification_emails() / complete_notification_email()
--   4. Explanations     - claim_alerts_for_explanation() / save_alert_explanation()
--   5. Escalation       - escalate_red_alerts()
--   6. Onboarding       - onboarding_reminder_candidates() / record_onboarding_reminder()
--                         / notify_stalled_onboarding()
--   7. Daily report     - daily_report_tenants() / daily_report_stats() / store_daily_report()
--   8. pg_cron + pg_net - call_agents_job() reads the Render URL + cron secret from Vault
--
-- Every job function is SECURITY DEFINER, callable ONLY by service_role (the Render
-- jobs) and safe to run twice: rows are claimed with FOR UPDATE SKIP LOCKED + a lease,
-- and every write re-checks its condition.
--
-- Safe to re-run (IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS).
-- ==============================================================================

-- ==============================================================================
-- 1. Columns on the step-2 tables (server-only: no grants to authenticated)
-- ==============================================================================
ALTER TABLE public.notifications       ADD COLUMN IF NOT EXISTS email_claimed_until          TIMESTAMPTZ;
ALTER TABLE public.alerts              ADD COLUMN IF NOT EXISTS ai_explanation_attempts      INT NOT NULL DEFAULT 0;
ALTER TABLE public.alerts              ADD COLUMN IF NOT EXISTS ai_explanation_claimed_until TIMESTAMPTZ;
ALTER TABLE public.onboarding_progress ADD COLUMN IF NOT EXISTS support_notified_at          TIMESTAMPTZ;

-- ==============================================================================
-- 2. public.daily_reports
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.daily_reports (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   TEXT NOT NULL REFERENCES public.tenant_workspaces(id) ON DELETE CASCADE,
    report_date DATE NOT NULL,
    body        TEXT NOT NULL,
    stats       JSONB NOT NULL DEFAULT '{}'::jsonb,
    model       TEXT,              -- Gemini model id, NULL when the numbers-only fallback was used
    created_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    UNIQUE (tenant_id, report_date)
);

REVOKE ALL ON TABLE public.daily_reports FROM PUBLIC, anon, authenticated;
GRANT ALL    ON TABLE public.daily_reports TO service_role;
GRANT SELECT ON TABLE public.daily_reports TO authenticated;

ALTER TABLE public.daily_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "staff_select_tenant_daily_reports" ON public.daily_reports;
CREATE POLICY "staff_select_tenant_daily_reports" ON public.daily_reports
    FOR SELECT TO authenticated
    USING (
        tenant_id = (SELECT public.get_auth_tenant())
        AND (SELECT public.get_auth_role()) IN ('ADMIN', 'FINANCE_ANALYST')
    );

DROP POLICY IF EXISTS "super_admin_select_daily_reports" ON public.daily_reports;
CREATE POLICY "super_admin_select_daily_reports" ON public.daily_reports
    FOR SELECT TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND EXISTS (SELECT 1 FROM public.profiles p
                    WHERE p.id = (SELECT auth.uid()) AND p.role::text = 'SUPER_ADMIN'
                      AND p.status::text = 'Active'
                      AND LOWER(TRIM(p.email)) = '<super-admin-email>')
    );

-- ==============================================================================
-- 3. Email dispatch
-- ==============================================================================

-- 3.1 Claim up to p_limit notifications whose email is due (PENDING, or FAILED with
--     attempts left). Each claimed row gets a lease and +1 attempt, so a second run
--     started meanwhile skips it. Returns a JSON array with the resolved addresses:
--       recipient_email set -> that address
--       personal            -> the profile email
--       team (role)         -> every Active user of that role in the tenant
CREATE OR REPLACE FUNCTION public.claim_notification_emails(
    p_limit         INT DEFAULT 50,
    p_max_attempts  INT DEFAULT 4,
    p_lease_seconds INT DEFAULT 300
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_result JSONB;
BEGIN
    WITH picked AS (
        SELECT n.id
        FROM public.notifications n
        WHERE (n.email_status = 'PENDING'
               OR (n.email_status = 'FAILED' AND n.email_attempts < p_max_attempts))
          AND (n.email_claimed_until IS NULL OR n.email_claimed_until < now())
        ORDER BY n.created_at
        LIMIT LEAST(GREATEST(p_limit, 1), 200)
        FOR UPDATE SKIP LOCKED
    ),
    claimed AS (
        UPDATE public.notifications n
        SET email_claimed_until = now() + make_interval(secs => p_lease_seconds),
            email_attempts      = n.email_attempts + 1
        FROM picked
        WHERE n.id = picked.id
        RETURNING n.*
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',        c.id,
        'tenant_id', c.tenant_id,
        'severity',  c.severity,
        'title',     c.title,
        'body',      c.body,
        'link',      c.link,
        'attempt',   c.email_attempts,
        'emails',    CASE
            WHEN NULLIF(TRIM(c.recipient_email), '') IS NOT NULL THEN
                to_jsonb(ARRAY[LOWER(TRIM(c.recipient_email))])
            WHEN c.recipient_user_id IS NOT NULL THEN
                COALESCE((SELECT to_jsonb(array_agg(LOWER(TRIM(p.email))))
                          FROM public.profiles p
                          WHERE p.id = c.recipient_user_id
                            AND NULLIF(TRIM(p.email), '') IS NOT NULL), '[]'::jsonb)
            ELSE
                COALESCE((SELECT to_jsonb(array_agg(DISTINCT LOWER(TRIM(p.email))))
                          FROM public.profiles p
                          WHERE p.tenant_id = c.tenant_id
                            AND p.role::text = c.recipient_role
                            AND p.status::text = 'Active'
                            AND NULLIF(TRIM(p.email), '') IS NOT NULL), '[]'::jsonb)
        END
    ) ORDER BY c.created_at), '[]'::jsonb)
    INTO v_result
    FROM claimed c;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_notification_emails(INT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_notification_emails(INT, INT, INT) TO service_role;

-- 3.2 Store the result of one claimed email and release the lease.
CREATE OR REPLACE FUNCTION public.complete_notification_email(
    p_id     UUID,
    p_status TEXT,
    p_error  TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_tenant TEXT;
BEGIN
    IF p_status NOT IN ('SENT', 'FAILED', 'SKIPPED') THEN
        RAISE EXCEPTION 'Invalid email status %', p_status USING ERRCODE = '22023';
    END IF;

    UPDATE public.notifications
    SET email_status        = p_status,
        email_error         = CASE WHEN p_status = 'SENT' THEN NULL ELSE LEFT(p_error, 500) END,
        email_claimed_until = NULL
    WHERE id = p_id
      AND email_status IN ('PENDING', 'FAILED')
    RETURNING tenant_id INTO v_tenant;

    IF v_tenant IS NULL THEN
        RETURN FALSE;
    END IF;

    PERFORM public.write_system_audit_log(
        v_tenant, 'NOTIFICATION_EMAIL_' || p_status, 'notification:' || p_id::text);
    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_notification_email(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_notification_email(UUID, TEXT, TEXT) TO service_role;

-- ==============================================================================
-- 4. Alert explanations (written by the AI from details only, staff-facing)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.claim_alerts_for_explanation(
    p_limit         INT DEFAULT 10,
    p_max_attempts  INT DEFAULT 3,
    p_lease_seconds INT DEFAULT 300
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_result JSONB;
BEGIN
    WITH picked AS (
        SELECT a.id
        FROM public.alerts a
        WHERE a.ai_explanation IS NULL
          AND a.ai_explanation_attempts < p_max_attempts
          AND (a.ai_explanation_claimed_until IS NULL OR a.ai_explanation_claimed_until < now())
        ORDER BY a.created_at
        LIMIT LEAST(GREATEST(p_limit, 1), 50)
        FOR UPDATE SKIP LOCKED
    ),
    claimed AS (
        UPDATE public.alerts a
        SET ai_explanation_claimed_until = now() + make_interval(secs => p_lease_seconds),
            ai_explanation_attempts      = a.ai_explanation_attempts + 1
        FROM picked
        WHERE a.id = picked.id
        RETURNING a.*
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',        c.id,
        'tenant_id', c.tenant_id,
        'rule_code', c.rule_code,
        'severity',  c.severity,
        'details',   c.details
    ) ORDER BY c.created_at), '[]'::jsonb)
    INTO v_result
    FROM claimed c;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_alerts_for_explanation(INT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_alerts_for_explanation(INT, INT, INT) TO service_role;

CREATE OR REPLACE FUNCTION public.save_alert_explanation(p_id UUID, p_text TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_tenant TEXT;
BEGIN
    IF NULLIF(TRIM(p_text), '') IS NULL THEN
        RETURN FALSE;
    END IF;

    UPDATE public.alerts
    SET ai_explanation               = LEFT(TRIM(p_text), 1000),
        ai_explanation_claimed_until = NULL
    WHERE id = p_id
      AND ai_explanation IS NULL      -- first writer wins
    RETURNING tenant_id INTO v_tenant;

    IF v_tenant IS NULL THEN
        RETURN FALSE;
    END IF;

    PERFORM public.write_system_audit_log(v_tenant, 'ALERT_EXPLAINED', 'alert:' || p_id::text);
    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.save_alert_explanation(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_alert_explanation(UUID, TEXT) TO service_role;

-- ==============================================================================
-- 5. RED escalation: OPEN RED alerts older than red_ticket_escalation_minutes
--    -> one RED notification to the tenant's ADMIN role, once per alert.
--    An emergency ticket counts as picked up once its status left 'Open'.
--    Only alerts from the last 2 days (no flood of old alerts on first deploy).
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.escalate_red_alerts(p_limit INT DEFAULT 100)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    rec       RECORD;
    v_count   INT := 0;
    v_minutes INT;
    v_title   TEXT;
    v_body    TEXT;
    v_link    TEXT;
BEGIN
    FOR rec IN
        SELECT a.*
        FROM public.alerts a
        LEFT JOIN public.alert_rules r ON r.tenant_id = a.tenant_id
        WHERE a.status = 'OPEN'
          AND a.severity = 'RED'
          AND a.escalated_at IS NULL
          AND a.created_at > now() - INTERVAL '2 days'
          AND a.created_at < now() - make_interval(mins => COALESCE(r.red_ticket_escalation_minutes, 15))
          AND NOT (
              a.rule_code = 'EMERGENCY_TICKET'
              AND EXISTS (SELECT 1 FROM public.support_tickets st
                          WHERE st.ticket_id = a.ticket_id
                            AND COALESCE(st.status, 'Open') <> 'Open')
          )
        ORDER BY a.created_at
        LIMIT LEAST(GREATEST(p_limit, 1), 500)
        FOR UPDATE OF a SKIP LOCKED
    LOOP
        v_minutes := GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (now() - rec.created_at)) / 60)::INT);

        IF rec.rule_code = 'EMERGENCY_TICKET' THEN
            v_title := 'Emergency ticket not picked up';
            v_body  := 'Emergency ticket ' || COALESCE(rec.ticket_id, '-') || ' has been open for '
                       || v_minutes || ' minutes without being picked up.';
            v_link  := '/admin/case-management';
        ELSE
            v_title := 'RED alert not acknowledged';
            v_body  := 'RED alert ' || rec.rule_code
                       || COALESCE(' for ' || NULLIF(rec.details->>'customer_name', ''), '')
                       || COALESCE(' (transaction ' || rec.transaction_id || ')', '')
                       || ' has been open for ' || v_minutes || ' minutes.';
            v_link  := '/admin/fraud-aml';
        END IF;

        UPDATE public.alerts SET escalated_at = timezone('utc'::text, now()) WHERE id = rec.id;
        PERFORM public.create_notification(rec.tenant_id, NULL, 'ADMIN', 'RED', v_title, v_body, v_link, rec.id);
        PERFORM public.write_system_audit_log(rec.tenant_id, 'ALERT_ESCALATED', 'alert:' || rec.id::text);
        v_count := v_count + 1;
    END LOOP;

    RETURN jsonb_build_object('escalated', v_count);
END;
$$;

REVOKE ALL ON FUNCTION public.escalate_red_alerts(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.escalate_red_alerts(INT) TO service_role;

-- ==============================================================================
-- 6. Onboarding reminders
-- ==============================================================================

-- 6.1 Users due for a reminder (AI writes the text in the job, then 6.2 stores it).
CREATE OR REPLACE FUNCTION public.onboarding_reminder_candidates(p_limit INT DEFAULT 50)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_result JSONB;
BEGIN
    SELECT COALESCE(jsonb_agg(x ORDER BY x->>'started_at'), '[]'::jsonb)
    INTO v_result
    FROM (
        SELECT jsonb_build_object(
                   'user_id',        o.user_id,
                   'tenant_id',      o.tenant_id,
                   'name',           COALESCE(NULLIF(TRIM(p.name), ''), 'there'),
                   'missing_steps',  (SELECT COALESCE(jsonb_agg(s.key ORDER BY s.key), '[]'::jsonb)
                                      FROM jsonb_each(o.steps) s
                                      WHERE s.value = 'false'::jsonb),
                   'reminders_sent', o.reminders_sent,
                   'started_at',     o.started_at
               ) AS x
        FROM public.onboarding_progress o
        JOIN public.profiles p ON p.id = o.user_id
        CROSS JOIN LATERAL public.get_effective_alert_rules(o.tenant_id) r
        WHERE o.completed = FALSE
          AND o.reminders_sent < r.max_onboarding_reminders
          AND o.started_at < now() - make_interval(hours => r.onboarding_reminder_hours)
          AND (o.last_reminder_at IS NULL OR o.last_reminder_at < now() - INTERVAL '24 hours')
          AND EXISTS (SELECT 1 FROM jsonb_each(o.steps) s WHERE s.value = 'false'::jsonb)
        ORDER BY o.started_at
        LIMIT LEAST(GREATEST(p_limit, 1), 200)
    ) t;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.onboarding_reminder_candidates(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.onboarding_reminder_candidates(INT) TO service_role;

-- 6.2 Atomically re-check the conditions, count the reminder and notify the customer.
--     Returns the notification id, or NULL when another run already sent it.
CREATE OR REPLACE FUNCTION public.record_onboarding_reminder(
    p_user_id UUID,
    p_title   TEXT,
    p_body    TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_tenant TEXT;
    v_id     UUID;
BEGIN
    UPDATE public.onboarding_progress o
    SET reminders_sent   = o.reminders_sent + 1,
        last_reminder_at = timezone('utc'::text, now())
    FROM public.get_effective_alert_rules(
             (SELECT op.tenant_id FROM public.onboarding_progress op WHERE op.user_id = p_user_id)) r
    WHERE o.user_id = p_user_id
      AND o.completed = FALSE
      AND o.reminders_sent < r.max_onboarding_reminders
      AND o.started_at < now() - make_interval(hours => r.onboarding_reminder_hours)
      AND (o.last_reminder_at IS NULL OR o.last_reminder_at < now() - INTERVAL '24 hours')
    RETURNING o.tenant_id INTO v_tenant;

    IF v_tenant IS NULL THEN
        RETURN NULL;
    END IF;

    v_id := public.create_notification(v_tenant, p_user_id, NULL, 'NORMAL',
        COALESCE(NULLIF(TRIM(p_title), ''), 'Finish setting up your account'),
        p_body, '/customer/dashboard', NULL);
    PERFORM public.write_system_audit_log(v_tenant, 'ONBOARDING_REMINDER_SENT', 'user:' || p_user_id::text);
    RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_onboarding_reminder(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_onboarding_reminder(UUID, TEXT, TEXT) TO service_role;

-- 6.3 All reminders used up, still not finished 24 h after the last one
--     -> one NORMAL notification to the tenant's SUPPORT_EXECUTIVE role, once per user.
CREATE OR REPLACE FUNCTION public.notify_stalled_onboarding(p_limit INT DEFAULT 100)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    rec     RECORD;
    v_count INT := 0;
BEGIN
    FOR rec IN
        SELECT o.user_id, o.tenant_id, o.reminders_sent,
               COALESCE(NULLIF(TRIM(p.name), ''), p.email, 'A customer') AS name,
               (SELECT string_agg(s.key, ', ' ORDER BY s.key)
                FROM jsonb_each(o.steps) s WHERE s.value = 'false'::jsonb) AS missing
        FROM public.onboarding_progress o
        JOIN public.profiles p ON p.id = o.user_id
        CROSS JOIN LATERAL public.get_effective_alert_rules(o.tenant_id) r
        WHERE o.completed = FALSE
          AND o.support_notified_at IS NULL
          AND r.max_onboarding_reminders > 0
          AND o.reminders_sent >= r.max_onboarding_reminders
          AND o.last_reminder_at < now() - INTERVAL '24 hours'
        ORDER BY o.started_at
        LIMIT LEAST(GREATEST(p_limit, 1), 500)
        FOR UPDATE OF o SKIP LOCKED
    LOOP
        UPDATE public.onboarding_progress
        SET support_notified_at = timezone('utc'::text, now())
        WHERE user_id = rec.user_id;

        PERFORM public.create_notification(rec.tenant_id, NULL, 'SUPPORT_EXECUTIVE', 'NORMAL',
            'Customer has not finished sign-up',
            rec.name || ' has not finished sign-up after ' || rec.reminders_sent || ' reminders.'
                || COALESCE(' Missing steps: ' || rec.missing || '.', ''),
            '/support/dashboard', NULL);
        PERFORM public.write_system_audit_log(rec.tenant_id, 'ONBOARDING_SUPPORT_NOTIFIED', 'user:' || rec.user_id::text);
        v_count := v_count + 1;
    END LOOP;

    RETURN jsonb_build_object('support_notified', v_count);
END;
$$;

REVOKE ALL ON FUNCTION public.notify_stalled_onboarding(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notify_stalled_onboarding(INT) TO service_role;

-- ==============================================================================
-- 7. Daily report (numbers from SQL; the AI only writes the prose)
-- ==============================================================================

-- 7.1 Bank tenants that have no stored report for p_date yet.
CREATE OR REPLACE FUNCTION public.daily_report_tenants(p_date DATE)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
    SELECT COALESCE(jsonb_agg(tw.id ORDER BY tw.id), '[]'::jsonb)
    FROM public.tenant_workspaces tw
    WHERE tw.id <> 'platform_root'
      AND NOT EXISTS (SELECT 1 FROM public.daily_reports d
                      WHERE d.tenant_id = tw.id AND d.report_date = p_date);
$$;

REVOKE ALL ON FUNCTION public.daily_report_tenants(DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.daily_report_tenants(DATE) TO service_role;

-- 7.2 The numbers for one tenant and one (India) business day.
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

    RETURN jsonb_build_object(
        'tenant_id',            p_tenant_id,
        'date',                 p_date,
        'alerts_total',         v_total,
        'alerts_by_rule',       v_by_rule,
        'alerts_by_severity',   v_by_severity,
        'top_customers',        v_top,
        'open_red_alerts',      v_open_red_n,
        'open_red_items',       v_open_red,
        'tickets',              v_tickets || jsonb_build_object(
                                    'emergency_on_date', COALESCE((v_by_rule->>'EMERGENCY_TICKET')::INT, 0))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.daily_report_stats(TEXT, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.daily_report_stats(TEXT, DATE) TO service_role;

-- 7.3 Store the report once per tenant per day and notify ADMIN + FINANCE_ANALYST
--     (the dispatch job emails them). Returns NULL when already stored.
CREATE OR REPLACE FUNCTION public.store_daily_report(
    p_tenant_id TEXT,
    p_date      DATE,
    p_body      TEXT,
    p_stats     JSONB,
    p_model     TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_id    UUID;
    v_title TEXT := 'Daily report for ' || to_char(p_date, 'DD Mon YYYY');
BEGIN
    INSERT INTO public.daily_reports (tenant_id, report_date, body, stats, model)
    VALUES (p_tenant_id, p_date, LEFT(p_body, 8000), COALESCE(p_stats, '{}'::jsonb), p_model)
    ON CONFLICT (tenant_id, report_date) DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
        RETURN NULL;
    END IF;

    PERFORM public.write_system_audit_log(p_tenant_id, 'DAILY_REPORT_CREATED', 'daily_report:' || v_id::text);
    PERFORM public.create_notification(p_tenant_id, NULL, 'ADMIN', 'NORMAL', v_title, p_body, '/admin/reports', NULL);
    PERFORM public.create_notification(p_tenant_id, NULL, 'FINANCE_ANALYST', 'NORMAL', v_title, p_body, '/admin/reports', NULL);
    RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.store_daily_report(TEXT, DATE, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_daily_report(TEXT, DATE, TEXT, JSONB, TEXT) TO service_role;

-- ==============================================================================
-- 8. pg_cron + pg_net -> Render
--
-- The Render URL and the cron secret live in Supabase Vault, never in this file.
-- Set them once in the SQL editor (replace the placeholders):
--
--   SELECT vault.create_secret('https://<your-service>.onrender.com', 'finova_agents_api_url');
--   SELECT vault.create_secret('<same value as CRON_SECRET on Render>', 'finova_agents_cron_secret');
--
-- To change one later:
--   SELECT vault.update_secret(id, '<new value>') FROM vault.secrets WHERE name = 'finova_agents_api_url';
--
-- Until both secrets exist the scheduled calls only log a WARNING.
-- ==============================================================================
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS pg_net  WITH SCHEMA extensions;

CREATE OR REPLACE FUNCTION public.call_agents_job(p_path TEXT)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_url    TEXT;
    v_secret TEXT;
    v_id     BIGINT;
BEGIN
    IF p_path NOT IN ('/api/jobs/dispatch', '/api/jobs/red-ticket-escalation',
                      '/api/jobs/onboarding-reminders', '/api/jobs/daily-report') THEN
        RAISE EXCEPTION 'Unknown agents job path %', p_path USING ERRCODE = '22023';
    END IF;

    SELECT ds.decrypted_secret INTO v_url
    FROM vault.decrypted_secrets ds WHERE ds.name = 'finova_agents_api_url' LIMIT 1;
    SELECT ds.decrypted_secret INTO v_secret
    FROM vault.decrypted_secrets ds WHERE ds.name = 'finova_agents_cron_secret' LIMIT 1;

    IF NULLIF(TRIM(v_url), '') IS NULL OR NULLIF(TRIM(v_secret), '') IS NULL THEN
        RAISE WARNING 'call_agents_job(%): Vault secrets finova_agents_api_url / finova_agents_cron_secret are not set', p_path;
        RETURN NULL;
    END IF;

    -- Render free services take about a minute to wake up: allow 120 s.
    SELECT net.http_post(
        url                  := regexp_replace(TRIM(v_url), '/+$', '') || p_path,
        body                 := '{}'::jsonb,
        headers              := jsonb_build_object('Content-Type', 'application/json',
                                                   'x-cron-secret', TRIM(v_secret)),
        timeout_milliseconds := 120000
    ) INTO v_id;

    RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.call_agents_job(TEXT) FROM PUBLIC, anon, authenticated;

-- cron.schedule() with a job name replaces an existing job of that name (re-run safe).
DO $$
BEGIN
    PERFORM cron.schedule('finova-agents-dispatch',             '*/2 * * * *',
        $cmd$SELECT public.call_agents_job('/api/jobs/dispatch')$cmd$);
    PERFORM cron.schedule('finova-agents-red-ticket-escalation', '*/5 * * * *',
        $cmd$SELECT public.call_agents_job('/api/jobs/red-ticket-escalation')$cmd$);
    PERFORM cron.schedule('finova-agents-onboarding-reminders',  '0 * * * *',
        $cmd$SELECT public.call_agents_job('/api/jobs/onboarding-reminders')$cmd$);
    -- 09:00 IST = 03:30 UTC
    PERFORM cron.schedule('finova-agents-daily-report',          '30 3 * * *',
        $cmd$SELECT public.call_agents_job('/api/jobs/daily-report')$cmd$);
END $$;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- VERIFY (optional, run after the migration)
--
-- SELECT jobname, schedule, command FROM cron.job WHERE jobname LIKE 'finova-agents-%';
-- SELECT name FROM vault.secrets WHERE name LIKE 'finova_agents_%';
-- SELECT public.call_agents_job('/api/jobs/dispatch');            -- returns a request id
-- SELECT status_code, content FROM net._http_response ORDER BY created DESC LIMIT 5;
-- SELECT jobname, status, return_message, start_time
--   FROM cron.job_run_details d JOIN cron.job j USING (jobid)
--   WHERE j.jobname LIKE 'finova-agents-%' ORDER BY start_time DESC LIMIT 10;
-- ==============================================================================
