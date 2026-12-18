-- ==============================================================================
-- FINOVA AI — AGENTS & SMART NOTIFICATIONS: RULE TRIGGERS (build step 3)
-- Migration ID: 20261215090000_alert_triggers
-- Spec: docs/AGENT_BUILD_SPEC.md section 3.5
-- Requires: 20261212090000_alerts_notifications_foundation.sql
--
--   0. Audit fix          - system-written audit_logs rows were silently dropped
--   1. Helpers            - effective alert rules, INR conversion, alert + notification writers
--   2. Transactions       - COUNT_LIMIT, AMOUNT_LIMIT, BURST, LARGE_TXN  (trg_transactions_alert_check)
--   3. Support tickets    - auto-assign, emergency (RED) / normal notifications, resolved message
--                           (trg_support_tickets_auto_assign, trg_support_ticket_events)
--   4. KYC gate           - kyc_gate_check() records + notifies, assert_kyc_verified() raises KYC01
--
-- Rules are exact SQL (CLAUDE.md rule 9). The AI never decides a limit.
-- Customer-facing text never contains thresholds, scores or counts (rule 8).
-- Every function: SECURITY DEFINER + SET search_path = public, extensions, pg_temp.
-- Every alert / notification / assignment writes audit_logs (rule 6).
--
-- A failure inside an alert trigger is reported as a WARNING and never blocks
-- the customer's transaction or ticket.
--
-- Matches the live schema of the main website:
--   * support_tickets.priority uses 'Urgent' (no 'Critical'); both count as emergency.
--   * support_tickets.status ends in 'Resolved' (no 'Closed'); both count as resolved.
--   * support_tickets.assigned_executive stores the executive's name ('Unassigned' = none).
--
-- Safe to re-run (CREATE OR REPLACE / DROP TRIGGER IF EXISTS / IF NOT EXISTS).
-- ==============================================================================

-- ==============================================================================
-- 0. Fix: system audit rows were silently dropped
--
-- The existing BEFORE INSERT trigger trg_secure_audit_log (20261102_finova_rls_v5_revised)
-- forces tenant_id := get_auth_tenant(). With no logged-in user (pg_cron jobs, service
-- role, SQL editor, triggers fired by them) that is '' -> tenant FK violation -> the
-- audit row is lost (write_system_audit_log turns the error into a WARNING).
--
-- New behaviour:
--   * logged-in user (auth.uid() set): UNCHANGED - actor/role/tenant forced from profiles.
--   * no user session (trusted server/database code only; anon/authenticated always
--     have a uid): keep the tenant/actor/role the system writer passed in.
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.secure_audit_log_handler()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_actor_name TEXT;
BEGIN
    NEW.timestamp := timezone('utc'::text, now());

    IF auth.uid() IS NULL THEN
        NEW.actor := COALESCE(NULLIF(TRIM(NEW.actor), ''), 'System');
        NEW.role  := COALESCE(NULLIF(TRIM(NEW.role), ''), 'SYSTEM');
        RETURN NEW;
    END IF;

    -- Force actor identity from profiles (never trust user-provided values)
    SELECT name INTO v_actor_name FROM public.profiles WHERE id = auth.uid();
    NEW.actor     := COALESCE(v_actor_name, 'Unknown Session');
    NEW.role      := public.get_auth_role();
    NEW.tenant_id := public.get_auth_tenant();
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.secure_audit_log_handler() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_secure_audit_log ON public.audit_logs;
CREATE TRIGGER trg_secure_audit_log
    BEFORE INSERT ON public.audit_logs
    FOR EACH ROW EXECUTE FUNCTION public.secure_audit_log_handler();

-- At most one KYC_MISSING alert per customer per day (no spam on repeated attempts).
CREATE UNIQUE INDEX IF NOT EXISTS uq_alerts_kyc_daily
    ON public.alerts (tenant_id, customer_user_id, rule_code, alert_date)
    WHERE rule_code = 'KYC_MISSING';

-- ==============================================================================
-- 1. Helpers
-- ==============================================================================

-- 1.1 Tenant thresholds, falling back to the spec defaults when a tenant has no row.
CREATE OR REPLACE FUNCTION public.get_effective_alert_rules(p_tenant_id TEXT)
RETURNS public.alert_rules
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    r public.alert_rules;
BEGIN
    SELECT * INTO r FROM public.alert_rules WHERE tenant_id = p_tenant_id;
    IF NOT FOUND THEN
        r.tenant_id                     := p_tenant_id;
        r.max_txn_count_per_day         := 20;
        r.max_amount_per_day_inr        := 200000;
        r.burst_count                   := 5;
        r.burst_window_seconds          := 60;
        r.large_txn_inr                 := 1000000;
        r.onboarding_reminder_hours     := 24;
        r.max_onboarding_reminders      := 3;
        r.red_ticket_escalation_minutes := 15;
    END IF;
    RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION public.get_effective_alert_rules(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_effective_alert_rules(TEXT) TO service_role;

-- 1.2 Absolute amount in INR using exchange_rates (rate = INR per 1 unit). NULL when no rate.
CREATE OR REPLACE FUNCTION public.amount_to_inr(p_amount NUMERIC, p_currency TEXT)
RETURNS NUMERIC
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_currency TEXT := UPPER(TRIM(COALESCE(p_currency, '')));
    v_rate     NUMERIC;
BEGIN
    IF p_amount IS NULL OR v_currency = '' THEN
        RETURN NULL;
    END IF;
    IF v_currency = 'INR' THEN
        RETURN ABS(p_amount);
    END IF;

    SELECT er.rate INTO v_rate
    FROM public.exchange_rates er
    WHERE er.base_currency = 'INR'
      AND UPPER(er.target_currency) = v_currency
      AND er.rate > 0
    ORDER BY er.effective_date DESC, er.retrieved_at DESC
    LIMIT 1;

    IF v_rate IS NULL THEN
        RETURN NULL;
    END IF;
    RETURN ROUND(ABS(p_amount) * v_rate, 2);
END;
$$;

REVOKE ALL ON FUNCTION public.amount_to_inr(NUMERIC, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.amount_to_inr(NUMERIC, TEXT) TO service_role;

-- 1.3 Insert one alert. Returns NULL when a no-spam unique index already holds it.
CREATE OR REPLACE FUNCTION public.raise_alert(
    p_tenant_id        TEXT,
    p_customer_user_id UUID,
    p_rule_code        TEXT,
    p_severity         TEXT,
    p_transaction_id   TEXT,
    p_ticket_id        TEXT,
    p_details          JSONB
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_id UUID;
BEGIN
    INSERT INTO public.alerts
        (tenant_id, customer_user_id, rule_code, severity, transaction_id, ticket_id, details, alert_date)
    VALUES
        (p_tenant_id, p_customer_user_id, p_rule_code, p_severity, p_transaction_id, p_ticket_id,
         COALESCE(p_details, '{}'::jsonb), (timezone('Asia/Kolkata'::text, now()))::date)
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NOT NULL THEN
        PERFORM public.write_system_audit_log(
            p_tenant_id,
            'ALERT_CREATED_' || p_rule_code,
            'alert:' || v_id::text
                || COALESCE(' txn:' || p_transaction_id, '')
                || COALESCE(' ticket:' || p_ticket_id, '')
                || ' (' || p_severity || ')'
        );
    END IF;
    RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.raise_alert(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.raise_alert(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, JSONB) TO service_role;

-- 1.4 Insert one notification (personal: p_user_id, team: p_role). Email is sent later by
--     the dispatch job (email_status defaults to PENDING).
CREATE OR REPLACE FUNCTION public.create_notification(
    p_tenant_id TEXT,
    p_user_id   UUID,
    p_role      TEXT,
    p_severity  TEXT,
    p_title     TEXT,
    p_body      TEXT,
    p_link      TEXT,
    p_alert_id  UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_id UUID;
BEGIN
    INSERT INTO public.notifications
        (tenant_id, recipient_user_id, recipient_role, severity, title, body, link, alert_id)
    VALUES
        (p_tenant_id, p_user_id, p_role, p_severity, LEFT(p_title, 200), LEFT(COALESCE(p_body, ''), 2000),
         p_link, p_alert_id)
    RETURNING id INTO v_id;

    PERFORM public.write_system_audit_log(
        p_tenant_id,
        'NOTIFICATION_CREATED',
        'notification:' || v_id::text || ' to '
            || COALESCE('user:' || p_user_id::text, 'role:' || p_role) || ' (' || p_severity || ')'
    );
    RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_notification(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_notification(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, UUID) TO service_role;

-- ==============================================================================
-- 2. Transactions: limit + unusual-activity rules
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
                IF v_amount_inr >= r.large_txn_inr THEN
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
    END;

    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.transactions_alert_check() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_transactions_alert_check ON public.transactions;
CREATE TRIGGER trg_transactions_alert_check
    AFTER INSERT ON public.transactions
    FOR EACH ROW EXECUTE FUNCTION public.transactions_alert_check();

-- ==============================================================================
-- 3. Support tickets
-- ==============================================================================

-- 3.1 BEFORE INSERT: assign the Active executive in the tenant with the fewest open tickets.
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
    END;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.support_tickets_auto_assign() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_support_tickets_auto_assign ON public.support_tickets;
CREATE TRIGGER trg_support_tickets_auto_assign
    BEFORE INSERT ON public.support_tickets
    FOR EACH ROW EXECUTE FUNCTION public.support_tickets_auto_assign();

-- 3.2 AFTER INSERT OR UPDATE: emergency / normal notifications, resolved message.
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
    END;

    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.support_ticket_events() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_support_ticket_events ON public.support_tickets;
CREATE TRIGGER trg_support_ticket_events
    AFTER INSERT OR UPDATE ON public.support_tickets
    FOR EACH ROW EXECUTE FUNCTION public.support_ticket_events();

-- ==============================================================================
-- 4. KYC gate
--
-- Two functions, because a RAISE rolls back everything written in the same
-- database transaction (including the alert and notifications):
--
--   kyc_gate_check(user_id, action)  -> jsonb {allowed, code, message}
--       Records the KYC_MISSING alert + notifications and RETURNS (commits).
--       The website calls this as an RPC before a transfer / card / large payment.
--
--   assert_kyc_verified(user_id, action)  -> void, RAISES SQLSTATE 'KYC01'
--       Hard guard to call inside the action itself (RPC or trigger), so the
--       action can never go through without verified KYC.
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.kyc_gate_check(p_user_id UUID, p_action TEXT DEFAULT 'transfer')
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_caller      UUID := auth.uid();
    v_caller_role TEXT;
    v_tenant      TEXT;
    v_name        TEXT;
    v_action      TEXT;
    v_alert       UUID;
BEGIN
    IF p_user_id IS NULL THEN
        RAISE EXCEPTION 'p_user_id is required' USING ERRCODE = '22004';
    END IF;

    SELECT p.tenant_id, COALESCE(NULLIF(TRIM(p.name), ''), p.email)
    INTO v_tenant, v_name
    FROM public.profiles p WHERE p.id = p_user_id;

    -- Callers: the customer for themself, staff of the same tenant, or the service role.
    IF v_caller IS NOT NULL THEN
        v_caller_role := public.get_auth_role();
        IF v_caller_role = 'CUSTOMER' THEN
            IF v_caller <> p_user_id THEN
                RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
            END IF;
        ELSIF v_caller_role IN ('ADMIN', 'FINANCE_ANALYST', 'SUPPORT_EXECUTIVE') THEN
            IF v_tenant IS DISTINCT FROM public.get_auth_tenant() THEN
                RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
            END IF;
        ELSIF v_caller_role IS DISTINCT FROM 'SUPER_ADMIN' THEN
            RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'Profile not found' USING ERRCODE = 'P0002';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.kyc_records k
        WHERE k.user_id = p_user_id AND k.status = 'Verified'
    ) THEN
        RETURN jsonb_build_object('allowed', TRUE);
    END IF;

    v_action := LEFT(regexp_replace(COALESCE(NULLIF(TRIM(p_action), ''), 'action'), '[^A-Za-z0-9 _-]', '', 'g'), 40);

    v_alert := public.raise_alert(v_tenant, p_user_id, 'KYC_MISSING', 'ORANGE', NULL, NULL,
        jsonb_build_object('action', v_action, 'customer_name', v_name));

    IF v_alert IS NOT NULL THEN
        PERFORM public.create_notification(v_tenant, p_user_id, NULL, 'ORANGE',
            'KYC documents needed',
            'Please upload your KYC documents to continue.',
            '/customer/kyc', NULL);
        PERFORM public.create_notification(v_tenant, NULL, 'ADMIN', 'ORANGE',
            'Action held: KYC not verified',
            'A ' || v_action || ' by ' || COALESCE(v_name, 'a customer')
                || ' was held because their KYC is not verified.',
            '/admin/kyc-verification', v_alert);
    END IF;

    PERFORM public.write_system_audit_log(v_tenant, 'KYC_GATE_HELD', 'user:' || p_user_id::text || ' action:' || v_action);

    RETURN jsonb_build_object(
        'allowed', FALSE,
        'code', 'KYC01',
        'message', 'Please upload your KYC documents to continue.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.kyc_gate_check(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.kyc_gate_check(UUID, TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.assert_kyc_verified(p_user_id UUID, p_action TEXT DEFAULT 'transfer')
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_result JSONB;
BEGIN
    v_result := public.kyc_gate_check(p_user_id, p_action);
    IF NOT COALESCE((v_result->>'allowed')::BOOLEAN, FALSE) THEN
        RAISE EXCEPTION 'KYC verification required'
            USING ERRCODE = 'KYC01',
                  HINT    = 'Please upload your KYC documents to continue.';
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.assert_kyc_verified(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assert_kyc_verified(UUID, TEXT) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- VERIFY (optional, run after the migration)
--
-- SELECT tgname, tgrelid::regclass FROM pg_trigger
--   WHERE tgname IN ('trg_transactions_alert_check', 'trg_support_tickets_auto_assign',
--                    'trg_support_ticket_events');
-- SELECT public.amount_to_inr(100, 'USD');   -- about 8407 with the seeded rate
-- ==============================================================================
