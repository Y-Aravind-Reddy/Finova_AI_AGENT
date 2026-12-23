-- ==============================================================================
-- FINOVA AI — RULE ENGINE HARDENING (audit phase 1)
-- Migration ID: 20261223090000_rule_engine_hardening
-- Requires: 20261212090000_alerts_notifications_foundation.sql
--           20261215090000_alert_triggers.sql
-- Audit refs: FINOVA_AUDIT_REPORT.md H-1, H-3, M-2, M-5; FINOVA_DECISIONS.md D-1
--
--   1. record_rule_engine_error()   - durable RULE_ENGINE_ERROR audit row when a rule
--                                     trigger fails (it used to leave only a WARNING)
--   2. transactions_alert_check()   - unchanged rules; failure now recorded
--   3. support_tickets_auto_assign()- per-tenant advisory lock: concurrent tickets no
--                                     longer go to the same "least busy" executive
--   4. support_ticket_events()      - also audits ticket status changes (resolution)
--                                     and manual reassignment
--
--   5. LARGE_TXN fires only when the INR amount is strictly ABOVE large_txn_inr
--      (decision D-1, approved 2026-12-23; was ">=", so exactly the limit alerted)
--
-- Functions 2-4 are copied from 20261215090000_alert_triggers.sql; ONLY the lines
-- described above differ. Thresholds are unchanged; the one comparison change is
-- item 5. The triggers themselves already exist and pick up the new function bodies
-- automatically.
--
-- A failure inside a rule trigger still never blocks the customer's transaction or
-- ticket (detection must not take the bank offline).
--
-- Review, then apply to a TEST project first. Safe to re-run (CREATE OR REPLACE).
-- ==============================================================================

-- ==============================================================================
-- 1. Durable record of a rule-engine failure
--    Written from the EXCEPTION handler of each rule trigger. The failed work has
--    already been rolled back to the handler's savepoint; this row is what an
--    operator queries:
--      SELECT * FROM public.audit_logs WHERE action = 'RULE_ENGINE_ERROR'
--      ORDER BY timestamp DESC;
--    Never raises: losing this row must not block the business action either.
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.record_rule_engine_error(
    p_tenant_id TEXT,
    p_source    TEXT,
    p_target    TEXT,
    p_sqlstate  TEXT,
    p_message   TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
    BEGIN
        PERFORM public.write_system_audit_log(
            p_tenant_id,
            'RULE_ENGINE_ERROR',
            LEFT(COALESCE(p_source, '?') || ' ' || COALESCE(p_target, '-')
                 || ' [' || COALESCE(p_sqlstate, '?') || '] ' || COALESCE(p_message, ''), 500)
        );
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'record_rule_engine_error failed: %', SQLERRM;
    END;
END;
$$;

REVOKE ALL ON FUNCTION public.record_rule_engine_error(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_rule_engine_error(TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- ==============================================================================
-- 2. Transactions: same rules as 20261215090000 §2; failures now leave an audit row
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.transactions_alert_check()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    r                 public.alert_rules;
    v_today           DATE        := (timezone('Asia/Kolkata'::text, now()))::date;
    v_day_start       TIMESTAMPTZ := (v_today::timestamp AT TIME ZONE 'Asia/Kolkata');
    v_amount_inr      NUMERIC;
    v_base            JSONB;
    v_count           INT;
    v_sum_inr         NUMERIC;
    v_unconverted     INT;
    v_burst           INT;
    v_alert           UUID;
    v_customer        TEXT;
    v_fired_any       BOOLEAN := FALSE;
    v_rule            TEXT;
    v_severity        TEXT;
    v_title           TEXT;
    v_body            TEXT;
BEGIN
    IF NEW.user_id IS NULL OR NEW.tenant_id IS NULL THEN
        RETURN NULL;
    END IF;
    -- Back-dated imports / demo data shifts are history, not live activity.
    IF NEW.created_at < now() - INTERVAL '1 day' THEN
        RETURN NULL;
    END IF;

    BEGIN
        -- Serialise rule checks per customer so two concurrent inserts cannot both
        -- miss (or both create) the same alert.
        PERFORM pg_advisory_xact_lock(hashtext('finova_txn_rules:' || NEW.user_id::text));

        r            := public.get_effective_alert_rules(NEW.tenant_id);
        v_amount_inr := public.amount_to_inr(NEW.amount, NEW.currency);

        SELECT COALESCE(NULLIF(TRIM(p.name), ''), p.email, 'Unknown customer') INTO v_customer
        FROM public.profiles p WHERE p.id = NEW.user_id;

        v_base := jsonb_build_object(
            'transaction_id', NEW.id,
            'customer_name',  v_customer,
            'amount',         NEW.amount,
            'currency',       NEW.currency,
            'amount_inr',     v_amount_inr,
            'unconverted',    v_amount_inr IS NULL
        );

        FOR v_rule IN SELECT unnest(ARRAY['COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN']) LOOP
            v_alert := NULL;

            IF v_rule = 'COUNT_LIMIT' THEN
                SELECT count(*) INTO v_count
                FROM public.transactions t
                WHERE t.user_id = NEW.user_id AND t.tenant_id = NEW.tenant_id AND t.created_at >= v_day_start;

                IF v_count > r.max_txn_count_per_day THEN
                    v_severity := 'ORANGE';
                    v_title    := 'Daily transaction count limit crossed';
                    v_body     := v_customer || ' made ' || v_count || ' transactions today (limit '
                                  || r.max_txn_count_per_day || ').';
                    v_alert := public.raise_alert(NEW.tenant_id, NEW.user_id, v_rule, v_severity, NEW.id, NULL,
                        v_base || jsonb_build_object('txn_count_today', v_count, 'limit', r.max_txn_count_per_day));
                END IF;

            ELSIF v_rule = 'AMOUNT_LIMIT' AND v_amount_inr IS NOT NULL THEN
                SELECT COALESCE(SUM(public.amount_to_inr(t.amount, t.currency)), 0),
                       COUNT(*) FILTER (WHERE public.amount_to_inr(t.amount, t.currency) IS NULL)
                INTO v_sum_inr, v_unconverted
                FROM public.transactions t
                WHERE t.user_id = NEW.user_id AND t.tenant_id = NEW.tenant_id AND t.created_at >= v_day_start;

                IF v_sum_inr > r.max_amount_per_day_inr THEN
                    v_severity := 'ORANGE';
                    v_title    := 'Daily amount limit crossed';
                    v_body     := v_customer || ' moved INR ' || to_char(v_sum_inr, 'FM999,999,999,990.00')
                                  || ' today (limit INR ' || to_char(r.max_amount_per_day_inr, 'FM999,999,999,990.00') || ').';
                    v_alert := public.raise_alert(NEW.tenant_id, NEW.user_id, v_rule, v_severity, NEW.id, NULL,
                        v_base || jsonb_build_object(
                            'amount_inr_today', v_sum_inr,
                            'limit_inr', r.max_amount_per_day_inr,
                            'unconverted_txns_today', v_unconverted));
                END IF;

            ELSIF v_rule = 'BURST' THEN
                SELECT count(*) INTO v_burst
                FROM public.transactions t
                WHERE t.user_id = NEW.user_id AND t.tenant_id = NEW.tenant_id
                  AND t.created_at >  NEW.created_at - make_interval(secs => r.burst_window_seconds)
                  AND t.created_at <= NEW.created_at;

                -- One BURST alert per window, not one per extra transaction.
                IF v_burst >= r.burst_count AND NOT EXISTS (
                    SELECT 1 FROM public.alerts a
                    WHERE a.tenant_id = NEW.tenant_id AND a.customer_user_id = NEW.user_id
                      AND a.rule_code = 'BURST'
                      AND a.created_at > now() - make_interval(secs => r.burst_window_seconds)
                ) THEN
                    v_severity := 'RED';
                    v_title    := 'Burst of transactions';
                    v_body     := v_customer || ' made ' || v_burst || ' transactions within '
                                  || r.burst_window_seconds || ' seconds.';
                    v_alert := public.raise_alert(NEW.tenant_id, NEW.user_id, v_rule, v_severity, NEW.id, NULL,
                        v_base || jsonb_build_object(
                            'txn_count_in_window', v_burst,
                            'burst_count', r.burst_count,
                            'window_seconds', r.burst_window_seconds));
                END IF;

            ELSIF v_rule = 'LARGE_TXN' AND v_amount_inr IS NOT NULL THEN
                IF v_amount_inr > r.large_txn_inr THEN  -- D-1: strictly above the limit
                    v_severity := 'RED';
                    v_title    := 'Large transaction';
                    v_body     := v_customer || ' made a transaction of INR '
                                  || to_char(v_amount_inr, 'FM999,999,999,990.00') || ' (threshold INR '
                                  || to_char(r.large_txn_inr, 'FM999,999,999,990.00') || ').';
                    v_alert := public.raise_alert(NEW.tenant_id, NEW.user_id, v_rule, v_severity, NEW.id, NULL,
                        v_base || jsonb_build_object('large_txn_inr', r.large_txn_inr));
                END IF;
            END IF;

            IF v_alert IS NOT NULL THEN
                v_fired_any := TRUE;
                -- Staff see the numbers.
                PERFORM public.create_notification(NEW.tenant_id, NULL, 'FINANCE_ANALYST', v_severity,
                    v_title, v_body || ' Transaction ' || NEW.id || '.', '/finance/fraud-detection', v_alert);
                IF v_severity = 'RED' THEN
                    PERFORM public.create_notification(NEW.tenant_id, NULL, 'ADMIN', 'RED',
                        v_title, v_body || ' Transaction ' || NEW.id || '.', '/admin/fraud-aml', v_alert);
                END IF;
            END IF;
        END LOOP;

        -- The customer gets ONE neutral message per transaction: no rule, threshold or alert id.
        IF v_fired_any THEN
            PERFORM public.create_notification(NEW.tenant_id, NEW.user_id, NULL, 'ORANGE',
                'Was this you?',
                'We noticed unusual activity on your account. Was this you? '
                    || 'If you do not recognise this activity, please contact support right away.',
                '/customer/transactions', NULL);
        END IF;
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'transactions_alert_check skipped for %: %', NEW.id, SQLERRM;
        PERFORM public.record_rule_engine_error(NEW.tenant_id, 'transactions_alert_check',
            'txn:' || NEW.id, SQLSTATE, SQLERRM);
    END;

    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.transactions_alert_check() FROM PUBLIC, anon, authenticated;

-- ==============================================================================
-- 3. Ticket auto-assign: per-tenant lock (concurrency-safe least-busy assignment)
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.support_tickets_auto_assign()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_exec TEXT;
BEGIN
    IF NEW.tenant_id IS NULL
       OR COALESCE(NULLIF(TRIM(NEW.assigned_executive), ''), 'Unassigned') NOT IN ('Unassigned', 'Unassigned Desk')
    THEN
        RETURN NEW;
    END IF;

    BEGIN
        -- Serialise assignment per tenant: a second ticket inserted at the same moment
        -- waits here until the first commits, then counts it (READ COMMITTED takes a
        -- new snapshot for the next statement), so both never pick the same executive.
        PERFORM pg_advisory_xact_lock(hashtext('finova_ticket_assign:' || NEW.tenant_id));

        SELECT COALESCE(NULLIF(TRIM(p.name), ''), p.email) INTO v_exec
        FROM public.profiles p
        LEFT JOIN LATERAL (
            SELECT count(*) AS open_count
            FROM public.support_tickets st
            WHERE st.tenant_id = NEW.tenant_id
              AND st.status IN ('Open', 'In Progress', 'Pending Client')
              AND TRIM(st.assigned_executive) IN (TRIM(p.name), p.email)
        ) o ON TRUE
        WHERE p.tenant_id = NEW.tenant_id
          AND p.role::text = 'SUPPORT_EXECUTIVE'
          AND p.status::text = 'Active'
        ORDER BY o.open_count ASC, p.created_at ASC, p.id ASC
        LIMIT 1;

        IF v_exec IS NOT NULL THEN
            NEW.assigned_executive := v_exec;
            PERFORM public.write_system_audit_log(
                NEW.tenant_id, 'TICKET_AUTO_ASSIGNED', 'ticket:' || NEW.ticket_id || ' -> ' || v_exec);
        END IF;
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'support_tickets_auto_assign skipped for %: %', NEW.ticket_id, SQLERRM;
        PERFORM public.record_rule_engine_error(NEW.tenant_id, 'support_tickets_auto_assign',
            'ticket:' || COALESCE(NEW.ticket_id, '-'), SQLSTATE, SQLERRM);
    END;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.support_tickets_auto_assign() FROM PUBLIC, anon, authenticated;

-- ==============================================================================
-- 4. Ticket events: + audit of status changes and reassignment
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.support_ticket_events()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    c_keywords CONSTANT TEXT[] := ARRAY[
        'fraud', 'unauthori', 'stolen', 'lost card', 'blocked', 'hacked', 'money debited', 'not received'
    ];
    v_text      TEXT;
    v_matched   TEXT[];
    v_emergency BOOLEAN;
    v_alert     UUID;
    v_summary   TEXT;
BEGIN
    BEGIN
        IF TG_OP = 'INSERT' THEN
            IF NEW.tenant_id IS NULL THEN
                RETURN NULL;
            END IF;

            v_text := LOWER(concat_ws(' ', NEW.subject, NEW.category, NEW.notes));
            SELECT COALESCE(array_agg(k), ARRAY[]::TEXT[]) INTO v_matched
            FROM unnest(c_keywords) AS k
            WHERE position(k IN v_text) > 0;

            v_emergency := cardinality(v_matched) > 0 OR NEW.priority IN ('Urgent', 'Critical');

            v_summary := 'Ticket ' || NEW.ticket_id
                || COALESCE(': ' || LEFT(NULLIF(TRIM(NEW.subject), ''), 120), '')
                || '. Category: ' || COALESCE(NEW.category, '-')
                || '. Priority: ' || COALESCE(NEW.priority, '-')
                || '. Assigned to: ' || COALESCE(NULLIF(TRIM(NEW.assigned_executive), ''), 'Unassigned') || '.';

            IF v_emergency THEN
                v_alert := public.raise_alert(NEW.tenant_id, NEW.user_id, 'EMERGENCY_TICKET', 'RED', NULL, NEW.ticket_id,
                    jsonb_build_object(
                        'ticket_id', NEW.ticket_id,
                        'category', NEW.category,
                        'priority', NEW.priority,
                        'matched_keywords', to_jsonb(v_matched),
                        'assigned_executive', NEW.assigned_executive));

                IF v_alert IS NOT NULL THEN
                    PERFORM public.create_notification(NEW.tenant_id, NULL, 'SUPPORT_EXECUTIVE', 'RED',
                        'Emergency ticket ' || NEW.ticket_id, v_summary, '/support/tickets', v_alert);
                    PERFORM public.create_notification(NEW.tenant_id, NULL, 'ADMIN', 'RED',
                        'Emergency ticket ' || NEW.ticket_id, v_summary, '/admin/case-management', v_alert);
                END IF;
            ELSE
                PERFORM public.create_notification(NEW.tenant_id, NULL, 'SUPPORT_EXECUTIVE', 'NORMAL',
                    'New ticket ' || NEW.ticket_id, v_summary, '/support/tickets', NULL);
            END IF;

        ELSIF TG_OP = 'UPDATE' THEN
            -- Audit trail for resolution and manual (re)assignment. The actor is the
            -- signed-in staff member when there is one (trg_secure_audit_log).
            IF NEW.status IS DISTINCT FROM OLD.status THEN
                PERFORM public.write_system_audit_log(COALESCE(NEW.tenant_id, OLD.tenant_id),
                    'TICKET_STATUS_CHANGED',
                    'ticket:' || COALESCE(NEW.ticket_id, '-') || ' (' || COALESCE(OLD.status, '-') || ' -> '
                        || COALESCE(NEW.status, '-') || ')');
            END IF;
            IF NEW.assigned_executive IS DISTINCT FROM OLD.assigned_executive THEN
                PERFORM public.write_system_audit_log(COALESCE(NEW.tenant_id, OLD.tenant_id),
                    'TICKET_REASSIGNED',
                    'ticket:' || COALESCE(NEW.ticket_id, '-') || ' (' || COALESCE(NULLIF(TRIM(OLD.assigned_executive), ''), 'Unassigned')
                        || ' -> ' || COALESCE(NULLIF(TRIM(NEW.assigned_executive), ''), 'Unassigned') || ')');
            END IF;

            IF NEW.user_id IS NOT NULL
               AND NEW.status IN ('Resolved', 'Closed')
               AND COALESCE(OLD.status, '') NOT IN ('Resolved', 'Closed')
            THEN
                PERFORM public.create_notification(NEW.tenant_id, NEW.user_id, NULL, 'SUCCESS',
                    'Ticket resolved',
                    'Your ticket ' || NEW.ticket_id || ' has been resolved.',
                    '/customer/support', NULL);
            END IF;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'support_ticket_events skipped for %: %', NEW.ticket_id, SQLERRM;
        PERFORM public.record_rule_engine_error(NEW.tenant_id, 'support_ticket_events',
            'ticket:' || COALESCE(NEW.ticket_id, '-'), SQLSTATE, SQLERRM);
    END;

    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.support_ticket_events() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- VERIFY (optional, run after the migration)
--
-- SELECT proname FROM pg_proc WHERE proname = 'record_rule_engine_error';
-- SELECT position('finova_ticket_assign' IN pg_get_functiondef('public.support_tickets_auto_assign()'::regprocedure)) > 0;
-- SELECT action, target, timestamp FROM public.audit_logs
--   WHERE action IN ('RULE_ENGINE_ERROR', 'TICKET_STATUS_CHANGED', 'TICKET_REASSIGNED')
--   ORDER BY timestamp DESC LIMIT 20;
-- ==============================================================================
