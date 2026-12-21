-- ==============================================================================
-- FINOVA AI — AGENTS & SMART NOTIFICATIONS: DATABASE FOUNDATION (Step 1)
-- Migration ID: 20261212090000_alerts_notifications_foundation
-- Spec: docs/AGENT_BUILD_SPEC.md sections 3.1 – 3.4
--
--   1. public.alert_rules          - per-tenant limits (ADMIN / SUPER_ADMIN edit)
--   2. public.alerts               - rule hits (role-scoped read, status update only)
--   3. public.notifications        - in-app + email queue (own / own-role rows only)
--   4. public.onboarding_progress  - customer sign-up checklist
--   5. Audit triggers              - alert_rules changes + alert status changes -> audit_logs
--   6. Indexes on existing tables  - for the step-2 triggers (no other changes)
--   7. Realtime                    - notifications added to supabase_realtime
--   8. Seed                        - default alert_rules for every existing tenant
--
-- Who writes what:
--   * alerts / notifications rows are INSERTED only by SECURITY DEFINER triggers
--     (step 2) and server workers/jobs using the service role. The app cannot insert.
--   * The app may UPDATE only: alert_rules thresholds, alerts.status,
--     notifications.is_read, onboarding_progress.steps/completed/last_seen_at.
--     This is enforced with column-level GRANTs on top of RLS.
--
-- "Today" for daily rules is the India business day (Asia/Kolkata).
--
-- Safe to re-run (IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS).
-- ==============================================================================

GRANT USAGE ON SCHEMA public TO authenticated, service_role;

-- ==============================================================================
-- 1. public.alert_rules
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.alert_rules (
    tenant_id                     TEXT PRIMARY KEY
                                  REFERENCES public.tenant_workspaces(id) ON DELETE CASCADE,
    max_txn_count_per_day         INT     NOT NULL DEFAULT 20,
    max_amount_per_day_inr        NUMERIC(15, 2) NOT NULL DEFAULT 200000,
    burst_count                   INT     NOT NULL DEFAULT 5,
    burst_window_seconds          INT     NOT NULL DEFAULT 60,
    large_txn_inr                 NUMERIC(15, 2) NOT NULL DEFAULT 1000000,
    onboarding_reminder_hours     INT     NOT NULL DEFAULT 24,
    max_onboarding_reminders      INT     NOT NULL DEFAULT 3,
    red_ticket_escalation_minutes INT     NOT NULL DEFAULT 15,
    updated_at                    TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_by                    UUID REFERENCES public.profiles(id) ON DELETE SET NULL
);

DO $$ BEGIN
    ALTER TABLE public.alert_rules
        ADD CONSTRAINT chk_alert_rules_positive CHECK (
                max_txn_count_per_day         > 0
            AND max_amount_per_day_inr        > 0
            AND burst_count                   > 1
            AND burst_window_seconds          > 0
            AND large_txn_inr                 > 0
            AND onboarding_reminder_hours     > 0
            AND max_onboarding_reminders      >= 0
            AND red_ticket_escalation_minutes > 0
        );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ==============================================================================
-- 2. public.alerts
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.alerts (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        TEXT NOT NULL REFERENCES public.tenant_workspaces(id) ON DELETE CASCADE,
    customer_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    rule_code        TEXT NOT NULL,
    severity         TEXT NOT NULL DEFAULT 'NORMAL',
    transaction_id   TEXT,          -- public.transactions.id (no FK: keep existing tables untouched)
    ticket_id        TEXT,          -- public.support_tickets.ticket_id
    details          JSONB NOT NULL DEFAULT '{}'::jsonb,
    ai_explanation   TEXT,
    status           TEXT NOT NULL DEFAULT 'OPEN',
    acknowledged_at  TIMESTAMPTZ,
    acknowledged_by  UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    escalated_at     TIMESTAMPTZ,   -- set once by the red-ticket-escalation job (step 4)
    created_at       TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    alert_date       DATE NOT NULL DEFAULT (timezone('Asia/Kolkata'::text, now()))::date
);

DO $$ BEGIN
    ALTER TABLE public.alerts ADD CONSTRAINT chk_alerts_rule_code CHECK (
        rule_code IN ('COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN', 'KYC_MISSING', 'EMERGENCY_TICKET')
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE public.alerts ADD CONSTRAINT chk_alerts_severity CHECK (severity IN ('RED', 'ORANGE', 'NORMAL'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE public.alerts ADD CONSTRAINT chk_alerts_status CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'CLOSED'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- No-spam guarantees (used with ON CONFLICT DO NOTHING by the step-2 triggers):
--   daily rules  -> at most one alert per customer per rule per day
CREATE UNIQUE INDEX IF NOT EXISTS uq_alerts_daily_rule
    ON public.alerts (tenant_id, customer_user_id, rule_code, alert_date)
    WHERE rule_code IN ('COUNT_LIMIT', 'AMOUNT_LIMIT');
--   per-transaction rules -> at most one alert per transaction per rule
CREATE UNIQUE INDEX IF NOT EXISTS uq_alerts_transaction_rule
    ON public.alerts (transaction_id, rule_code)
    WHERE transaction_id IS NOT NULL;
--   emergency tickets -> at most one alert per ticket
CREATE UNIQUE INDEX IF NOT EXISTS uq_alerts_ticket_rule
    ON public.alerts (ticket_id, rule_code)
    WHERE ticket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_alerts_tenant_created     ON public.alerts (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_tenant_rule_date   ON public.alerts (tenant_id, rule_code, alert_date DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_customer           ON public.alerts (customer_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_open_red           ON public.alerts (tenant_id, created_at)
    WHERE status = 'OPEN' AND severity = 'RED';
CREATE INDEX IF NOT EXISTS idx_alerts_missing_explanation ON public.alerts (created_at)
    WHERE ai_explanation IS NULL;

-- ==============================================================================
-- 3. public.notifications
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.notifications (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         TEXT NOT NULL REFERENCES public.tenant_workspaces(id) ON DELETE CASCADE,
    recipient_user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
    recipient_role    TEXT,
    recipient_email   TEXT,
    severity          TEXT NOT NULL DEFAULT 'NORMAL',
    title             TEXT NOT NULL,
    body              TEXT NOT NULL DEFAULT '',
    link              TEXT,
    alert_id          UUID REFERENCES public.alerts(id) ON DELETE SET NULL,
    is_read           BOOLEAN NOT NULL DEFAULT FALSE,
    email_status      TEXT NOT NULL DEFAULT 'PENDING',
    email_error       TEXT,
    email_attempts    INT  NOT NULL DEFAULT 0,   -- dispatcher retries FAILED up to 3 times (step 3)
    created_at        TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

DO $$ BEGIN
    ALTER TABLE public.notifications ADD CONSTRAINT chk_notifications_severity
        CHECK (severity IN ('RED', 'ORANGE', 'NORMAL', 'SUCCESS'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE public.notifications ADD CONSTRAINT chk_notifications_email_status
        CHECK (email_status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Every notification needs a recipient. Team (role) notifications are for staff only:
-- a CUSTOMER role broadcast would show one customer's notice to every customer.
DO $$ BEGIN
    ALTER TABLE public.notifications ADD CONSTRAINT chk_notifications_recipient
        CHECK (
            (recipient_user_id IS NOT NULL OR recipient_role IS NOT NULL)
            AND (recipient_role IS NULL
                 OR recipient_role IN ('SUPER_ADMIN', 'ADMIN', 'FINANCE_ANALYST', 'SUPPORT_EXECUTIVE'))
        );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
    ON public.notifications (recipient_user_id, is_read, created_at DESC)
    WHERE recipient_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_notifications_tenant_role
    ON public.notifications (tenant_id, recipient_role, created_at DESC)
    WHERE recipient_role IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_notifications_email_queue
    ON public.notifications (created_at)
    WHERE email_status IN ('PENDING', 'FAILED');
CREATE INDEX IF NOT EXISTS idx_notifications_alert
    ON public.notifications (alert_id)
    WHERE alert_id IS NOT NULL;

-- ==============================================================================
-- 4. public.onboarding_progress
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.onboarding_progress (
    user_id          UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
    tenant_id        TEXT NOT NULL REFERENCES public.tenant_workspaces(id) ON DELETE CASCADE,
    steps            JSONB NOT NULL DEFAULT
                     '{"profile": false, "kyc_upload": false, "ocr_verified": false, "first_login_done": false}'::jsonb,
    completed        BOOLEAN NOT NULL DEFAULT FALSE,
    started_at       TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    last_seen_at     TIMESTAMPTZ,
    reminders_sent   INT NOT NULL DEFAULT 0,
    last_reminder_at TIMESTAMPTZ
);

DO $$ BEGIN
    ALTER TABLE public.onboarding_progress ADD CONSTRAINT chk_onboarding_steps_object
        CHECK (jsonb_typeof(steps) = 'object');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_onboarding_tenant            ON public.onboarding_progress (tenant_id);
CREATE INDEX IF NOT EXISTS idx_onboarding_incomplete_started ON public.onboarding_progress (started_at)
    WHERE completed = FALSE;

-- ==============================================================================
-- 5. Grants (table + column level). RLS below decides WHICH rows.
-- ==============================================================================
REVOKE ALL ON TABLE public.alert_rules         FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.alerts              FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.notifications       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.onboarding_progress FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.alert_rules         TO service_role;
GRANT ALL ON TABLE public.alerts              TO service_role;
GRANT ALL ON TABLE public.notifications       TO service_role;
GRANT ALL ON TABLE public.onboarding_progress TO service_role;

-- alert_rules: read + edit thresholds (never tenant_id; updated_at/by set by trigger)
GRANT SELECT ON TABLE public.alert_rules TO authenticated;
GRANT UPDATE (max_txn_count_per_day, max_amount_per_day_inr, burst_count, burst_window_seconds,
              large_txn_inr, onboarding_reminder_hours, max_onboarding_reminders,
              red_ticket_escalation_minutes)
    ON TABLE public.alert_rules TO authenticated;

-- alerts: read + acknowledge/close only
GRANT SELECT ON TABLE public.alerts TO authenticated;
GRANT UPDATE (status) ON TABLE public.alerts TO authenticated;

-- notifications: read + mark as read only
GRANT SELECT ON TABLE public.notifications TO authenticated;
GRANT UPDATE (is_read) ON TABLE public.notifications TO authenticated;

-- onboarding_progress: own row; reminder counters stay server-only
GRANT SELECT ON TABLE public.onboarding_progress TO authenticated;
GRANT INSERT (user_id, tenant_id, steps, completed, last_seen_at) ON TABLE public.onboarding_progress TO authenticated;
GRANT UPDATE (steps, completed, last_seen_at) ON TABLE public.onboarding_progress TO authenticated;

-- ==============================================================================
-- 5b. Verified SUPER_ADMIN check (used by the super_admin_* policies)
--     The one authorised email lives in Supabase Vault, never in git:
--       SELECT vault.create_secret('<owner email>', 'finova_super_admin_email');
--     Fails closed: without the secret no one passes.
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.is_authorized_super_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_email TEXT;
BEGIN
    SELECT LOWER(TRIM(ds.decrypted_secret)) INTO v_email
    FROM vault.decrypted_secrets ds
    WHERE ds.name = 'finova_super_admin_email'
    LIMIT 1;

    IF NULLIF(v_email, '') IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = auth.uid()
          AND p.role::text = 'SUPER_ADMIN'
          AND p.status::text = 'Active'
          AND LOWER(TRIM(p.email)) = v_email
    );
END;
$$;

REVOKE ALL ON FUNCTION public.is_authorized_super_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_authorized_super_admin() TO authenticated, service_role;

-- ==============================================================================
-- 6. Row Level Security
-- ==============================================================================
ALTER TABLE public.alert_rules         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alerts              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.onboarding_progress ENABLE ROW LEVEL SECURITY;

-- ---------- 6.1 alert_rules: ADMIN (own tenant) + verified SUPER_ADMIN ----------
DROP POLICY IF EXISTS "super_admin_select_alert_rules" ON public.alert_rules;
CREATE POLICY "super_admin_select_alert_rules" ON public.alert_rules
    FOR SELECT TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND (SELECT public.is_authorized_super_admin())
    );

DROP POLICY IF EXISTS "super_admin_update_alert_rules" ON public.alert_rules;
CREATE POLICY "super_admin_update_alert_rules" ON public.alert_rules
    FOR UPDATE TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND (SELECT public.is_authorized_super_admin())
    )
    WITH CHECK (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND (SELECT public.is_authorized_super_admin())
    );

DROP POLICY IF EXISTS "admin_select_tenant_alert_rules" ON public.alert_rules;
CREATE POLICY "admin_select_tenant_alert_rules" ON public.alert_rules
    FOR SELECT TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'ADMIN'
        AND tenant_id = (SELECT public.get_auth_tenant())
    );

DROP POLICY IF EXISTS "admin_update_tenant_alert_rules" ON public.alert_rules;
CREATE POLICY "admin_update_tenant_alert_rules" ON public.alert_rules
    FOR UPDATE TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'ADMIN'
        AND tenant_id = (SELECT public.get_auth_tenant())
    )
    WITH CHECK (
        (SELECT public.get_auth_role()) = 'ADMIN'
        AND tenant_id = (SELECT public.get_auth_tenant())
    );

-- ---------- 6.2 alerts: role-scoped; customers have NO access ----------
--   ADMIN             -> every alert in own tenant (incl. KYC_MISSING for compliance)
--   FINANCE_ANALYST   -> transaction rules in own tenant
--   SUPPORT_EXECUTIVE -> EMERGENCY_TICKET in own tenant
--   SUPER_ADMIN       -> all tenants (verified identity)
DROP POLICY IF EXISTS "super_admin_select_alerts" ON public.alerts;
CREATE POLICY "super_admin_select_alerts" ON public.alerts
    FOR SELECT TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND (SELECT public.is_authorized_super_admin())
    );

DROP POLICY IF EXISTS "super_admin_update_alerts" ON public.alerts;
CREATE POLICY "super_admin_update_alerts" ON public.alerts
    FOR UPDATE TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND (SELECT public.is_authorized_super_admin())
    )
    WITH CHECK (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND (SELECT public.is_authorized_super_admin())
    );

DROP POLICY IF EXISTS "staff_select_tenant_alerts" ON public.alerts;
CREATE POLICY "staff_select_tenant_alerts" ON public.alerts
    FOR SELECT TO authenticated
    USING (
        tenant_id = (SELECT public.get_auth_tenant())
        AND (
               (SELECT public.get_auth_role()) = 'ADMIN'
            OR ((SELECT public.get_auth_role()) = 'FINANCE_ANALYST'
                AND rule_code IN ('COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN'))
            OR ((SELECT public.get_auth_role()) = 'SUPPORT_EXECUTIVE'
                AND rule_code = 'EMERGENCY_TICKET')
        )
    );

DROP POLICY IF EXISTS "staff_update_tenant_alerts" ON public.alerts;
CREATE POLICY "staff_update_tenant_alerts" ON public.alerts
    FOR UPDATE TO authenticated
    USING (
        tenant_id = (SELECT public.get_auth_tenant())
        AND (
               (SELECT public.get_auth_role()) = 'ADMIN'
            OR ((SELECT public.get_auth_role()) = 'FINANCE_ANALYST'
                AND rule_code IN ('COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN'))
            OR ((SELECT public.get_auth_role()) = 'SUPPORT_EXECUTIVE'
                AND rule_code = 'EMERGENCY_TICKET')
        )
    )
    WITH CHECK (
        tenant_id = (SELECT public.get_auth_tenant())
        AND (
               (SELECT public.get_auth_role()) = 'ADMIN'
            OR ((SELECT public.get_auth_role()) = 'FINANCE_ANALYST'
                AND rule_code IN ('COUNT_LIMIT', 'AMOUNT_LIMIT', 'BURST', 'LARGE_TXN'))
            OR ((SELECT public.get_auth_role()) = 'SUPPORT_EXECUTIVE'
                AND rule_code = 'EMERGENCY_TICKET')
        )
    );

-- ---------- 6.3 notifications: own rows or own-role rows in own tenant ----------
DROP POLICY IF EXISTS "recipient_select_notifications" ON public.notifications;
CREATE POLICY "recipient_select_notifications" ON public.notifications
    FOR SELECT TO authenticated
    USING (
        recipient_user_id = (SELECT auth.uid())
        OR (
            recipient_role IS NOT NULL
            AND recipient_role = (SELECT public.get_auth_role())
            AND tenant_id = (SELECT public.get_auth_tenant())
        )
    );

DROP POLICY IF EXISTS "recipient_update_notifications" ON public.notifications;
CREATE POLICY "recipient_update_notifications" ON public.notifications
    FOR UPDATE TO authenticated
    USING (
        recipient_user_id = (SELECT auth.uid())
        OR (
            recipient_role IS NOT NULL
            AND recipient_role = (SELECT public.get_auth_role())
            AND tenant_id = (SELECT public.get_auth_tenant())
        )
    )
    WITH CHECK (
        recipient_user_id = (SELECT auth.uid())
        OR (
            recipient_role IS NOT NULL
            AND recipient_role = (SELECT public.get_auth_role())
            AND tenant_id = (SELECT public.get_auth_tenant())
        )
    );

-- ---------- 6.4 onboarding_progress: own row; ADMIN reads tenant ----------
DROP POLICY IF EXISTS "user_select_own_onboarding" ON public.onboarding_progress;
CREATE POLICY "user_select_own_onboarding" ON public.onboarding_progress
    FOR SELECT TO authenticated
    USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "user_insert_own_onboarding" ON public.onboarding_progress;
CREATE POLICY "user_insert_own_onboarding" ON public.onboarding_progress
    FOR INSERT TO authenticated
    WITH CHECK (
        user_id = (SELECT auth.uid())
        AND tenant_id = (SELECT public.get_auth_tenant())
    );

DROP POLICY IF EXISTS "user_update_own_onboarding" ON public.onboarding_progress;
CREATE POLICY "user_update_own_onboarding" ON public.onboarding_progress
    FOR UPDATE TO authenticated
    USING (user_id = (SELECT auth.uid()))
    WITH CHECK (
        user_id = (SELECT auth.uid())
        AND tenant_id = (SELECT public.get_auth_tenant())
    );

DROP POLICY IF EXISTS "admin_select_tenant_onboarding" ON public.onboarding_progress;
CREATE POLICY "admin_select_tenant_onboarding" ON public.onboarding_progress
    FOR SELECT TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'ADMIN'
        AND tenant_id = (SELECT public.get_auth_tenant())
    );

-- ==============================================================================
-- 7. Audit logging (CLAUDE.md rule 5)
-- ==============================================================================

-- 7.0 Shared helper used by every new trigger (here and in later steps).
--   * audit_logs.id has a random 6-digit default that can collide -> pass a UUID id.
--   * An existing BEFORE INSERT trigger (trg_secure_audit_log) may overwrite
--     tenant_id with get_auth_tenant(), which is '' when there is no logged-in
--     user (SQL editor, service-role workers). That can violate the tenant FK.
--     An audit write must never roll back the business action, so a failed
--     audit insert is reported as a WARNING instead of an error.
CREATE OR REPLACE FUNCTION public.write_system_audit_log(
    p_tenant_id TEXT,
    p_action    TEXT,
    p_target    TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_actor TEXT;
    v_role  TEXT;
BEGIN
    SELECT p.email, p.role::text INTO v_actor, v_role
    FROM public.profiles p WHERE p.id = auth.uid();

    BEGIN
        INSERT INTO public.audit_logs (id, tenant_id, actor, role, action, target, status)
        VALUES (
            'AUD-' || gen_random_uuid()::text,
            p_tenant_id,
            COALESCE(v_actor, 'System'),
            COALESCE(v_role, 'SYSTEM'),
            p_action,
            p_target,
            'Authorized'
        );
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'audit_logs write skipped (% / %): %', p_action, p_target, SQLERRM;
    END;
END;
$$;

REVOKE ALL ON FUNCTION public.write_system_audit_log(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.write_system_audit_log(TEXT, TEXT, TEXT) TO service_role;

-- 7.1 alert_rules: stamp updated_at/updated_by and log every real change
CREATE OR REPLACE FUNCTION public.alert_rules_before_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
    IF NEW IS NOT DISTINCT FROM OLD THEN
        RETURN NEW;
    END IF;

    NEW.updated_at := timezone('utc'::text, now());
    NEW.updated_by := COALESCE(auth.uid(), OLD.updated_by);

    PERFORM public.write_system_audit_log(
        NEW.tenant_id,
        'ALERT_RULES_UPDATED',
        'alert_rules:' || NEW.tenant_id
    );

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.alert_rules_before_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_alert_rules_before_update ON public.alert_rules;
CREATE TRIGGER trg_alert_rules_before_update
    BEFORE UPDATE ON public.alert_rules
    FOR EACH ROW EXECUTE FUNCTION public.alert_rules_before_update();

-- 7.2 alerts: stamp acknowledged_at/by and log status changes
CREATE OR REPLACE FUNCTION public.alerts_before_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;   -- e.g. worker filling ai_explanation / escalated_at: no audit row
    END IF;

    IF NEW.status = 'ACKNOWLEDGED' AND OLD.status = 'OPEN' THEN
        NEW.acknowledged_at := timezone('utc'::text, now());
        NEW.acknowledged_by := auth.uid();
    END IF;

    PERFORM public.write_system_audit_log(
        NEW.tenant_id,
        'ALERT_STATUS_' || NEW.status,
        'alert:' || NEW.id::text || ' (' || NEW.rule_code || ', ' || OLD.status || ' -> ' || NEW.status || ')'
    );

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.alerts_before_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_alerts_before_update ON public.alerts;
CREATE TRIGGER trg_alerts_before_update
    BEFORE UPDATE ON public.alerts
    FOR EACH ROW EXECUTE FUNCTION public.alerts_before_update();

-- ==============================================================================
-- 8. Indexes on EXISTING tables (indexes only — no other changes)
--    Used by the step-2 triggers and step-3/4 workers.
-- ==============================================================================
-- daily count/amount + burst window per customer
CREATE INDEX IF NOT EXISTS idx_transactions_user_created_at
    ON public.transactions (user_id, created_at DESC);
-- auto-assign: executive with fewest open tickets
CREATE INDEX IF NOT EXISTS idx_support_tickets_tenant_exec_status
    ON public.support_tickets (tenant_id, assigned_executive, status);
-- KYC gate lookup by user
CREATE INDEX IF NOT EXISTS idx_kyc_records_user_status
    ON public.kyc_records (user_id, status);
-- resolve "all Active users of role X in tenant" for team emails
CREATE INDEX IF NOT EXISTS idx_profiles_tenant_role_status
    ON public.profiles (tenant_id, role, status);

-- ==============================================================================
-- 9. Realtime on notifications (RLS still applies to subscribers)
-- ==============================================================================
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
       AND NOT EXISTS (
           SELECT 1 FROM pg_publication_tables
           WHERE pubname = 'supabase_realtime'
             AND schemaname = 'public'
             AND tablename = 'notifications'
       )
    THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.notifications;
    END IF;
END $$;

-- ==============================================================================
-- 10. Seed default alert_rules for every existing bank tenant (one audit row each)
-- ==============================================================================
-- New tenants created later get no row automatically (tenant_workspaces is left
-- untouched); the step-2 triggers fall back to these same defaults when a row is missing.
DO $$
DECLARE
    v_tenant TEXT;
BEGIN
    FOR v_tenant IN
        INSERT INTO public.alert_rules (tenant_id)
        SELECT tw.id
        FROM public.tenant_workspaces tw
        WHERE tw.id <> 'platform_root'
        ON CONFLICT (tenant_id) DO NOTHING
        RETURNING tenant_id
    LOOP
        PERFORM public.write_system_audit_log(v_tenant, 'ALERT_RULES_SEEDED', 'alert_rules:' || v_tenant);
    END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- VERIFY (optional, run after the migration)
--
-- SELECT tenant_id, max_txn_count_per_day, large_txn_inr FROM public.alert_rules;
-- SELECT tablename, rowsecurity FROM pg_tables
--   WHERE schemaname = 'public'
--     AND tablename IN ('alert_rules','alerts','notifications','onboarding_progress');
-- SELECT tablename, policyname, cmd FROM pg_policies
--   WHERE schemaname = 'public'
--     AND tablename IN ('alert_rules','alerts','notifications','onboarding_progress')
--   ORDER BY 1, 2;
-- SELECT * FROM pg_publication_tables WHERE pubname = 'supabase_realtime';
-- ==============================================================================
