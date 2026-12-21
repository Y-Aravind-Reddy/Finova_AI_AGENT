-- ==============================================================================
-- FINOVA AI — AGENTS: SMS FOR RED ALERTS (Twilio)
-- Migration ID: 20261222090000_red_alert_sms
-- Requires: 20261212090000_alerts_notifications_foundation.sql
--           20261215090000_alert_triggers.sql
--           20261218090000_jobs_and_cron.sql
--
--   1. alert_rules      - sms_enabled (default OFF) + max_sms_per_hour (cost cap)
--   2. notifications    - sms_queued_at (a RED notification is expanded into SMS once)
--   3. sms_deliveries   - one row per notification per staff member (server-only, RLS)
--   4. normalize_phone_e164()   - "98765 43210" -> "+919876543210", invalid -> NULL
--   5. claim_sms_deliveries()   - expand new RED notifications, claim due SMS (lease)
--   6. complete_sms_delivery()  - store SENT / FAILED / SKIPPED + audit row
--
-- Who gets an SMS: Active ADMIN / FINANCE_ANALYST / SUPPORT_EXECUTIVE members of the
-- notification's role (or its named staff user) in the same tenant, with a valid
-- profiles.phone. Customers never get SMS from this. Only RED notifications from the
-- last hour, and only for tenants with alert_rules.sms_enabled = TRUE.
-- The hourly cap is enforced here in SQL, never by the AI.
--
-- The Render job (/api/jobs/dispatch, every 2 min) calls these functions with the
-- service role and sends through Twilio. Safe to re-run.
-- ==============================================================================

-- ==============================================================================
-- 1. alert_rules: per-tenant switch + hourly cap (ADMIN can edit both)
-- ==============================================================================
ALTER TABLE public.alert_rules ADD COLUMN IF NOT EXISTS sms_enabled      BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.alert_rules ADD COLUMN IF NOT EXISTS max_sms_per_hour INT     NOT NULL DEFAULT 20;

DO $$ BEGIN
    ALTER TABLE public.alert_rules
        ADD CONSTRAINT chk_alert_rules_sms_cap CHECK (max_sms_per_hour BETWEEN 1 AND 500);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Same column-level pattern as the other thresholds (RLS decides which row).
GRANT UPDATE (sms_enabled, max_sms_per_hour) ON TABLE public.alert_rules TO authenticated;

-- ==============================================================================
-- 2. notifications: marker so each RED notification is expanded into SMS once
-- ==============================================================================
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS sms_queued_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_notifications_red_sms_pending
    ON public.notifications (created_at)
    WHERE severity = 'RED' AND sms_queued_at IS NULL;

-- ==============================================================================
-- 3. public.sms_deliveries (server-only: RLS on, no policies for app users)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.sms_deliveries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    notification_id UUID NOT NULL REFERENCES public.notifications(id) ON DELETE CASCADE,
    tenant_id       TEXT NOT NULL REFERENCES public.tenant_workspaces(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    phone           TEXT,                       -- E.164; NULL when the profile has no valid number
    status          TEXT NOT NULL DEFAULT 'PENDING',
    attempts        INT  NOT NULL DEFAULT 0,
    claimed_until   TIMESTAMPTZ,
    provider_id     TEXT,                       -- Twilio message SID
    error           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    UNIQUE (notification_id, user_id)           -- one SMS per person per notification
);

DO $$ BEGIN
    ALTER TABLE public.sms_deliveries ADD CONSTRAINT chk_sms_deliveries_status
        CHECK (status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_sms_deliveries_due
    ON public.sms_deliveries (created_at)
    WHERE status IN ('PENDING', 'FAILED');
CREATE INDEX IF NOT EXISTS idx_sms_deliveries_tenant_created
    ON public.sms_deliveries (tenant_id, created_at);

REVOKE ALL ON TABLE public.sms_deliveries FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.sms_deliveries TO service_role;

-- Phone numbers stay on the server: no policy for anon/authenticated = no access.
ALTER TABLE public.sms_deliveries ENABLE ROW LEVEL SECURITY;

-- ==============================================================================
-- 4. Phone number -> E.164 (India default), NULL when it cannot be used
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.normalize_phone_e164(p_phone TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v TEXT;
BEGIN
    IF p_phone IS NULL THEN
        RETURN NULL;
    END IF;

    v := regexp_replace(TRIM(p_phone), '[[:space:]().-]', '', 'g');
    IF v LIKE '00%' THEN
        v := '+' || substr(v, 3);
    END IF;

    IF v ~ '^\+[1-9][0-9]{7,14}$' THEN
        RETURN v;                                   -- already international
    ELSIF v ~ '^0?[6-9][0-9]{9}$' THEN
        RETURN '+91' || right(v, 10);               -- Indian mobile, 10 digits (optional leading 0)
    ELSIF v ~ '^91[6-9][0-9]{9}$' THEN
        RETURN '+' || v;                            -- Indian mobile with country code, no "+"
    END IF;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.normalize_phone_e164(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_phone_e164(TEXT) TO service_role;

-- ==============================================================================
-- 5. Expand new RED notifications into deliveries, then claim due deliveries
--    Returns a JSON array: { id, notification_id, tenant_id, phone, attempt, title, link }
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.claim_sms_deliveries(
    p_limit         INT DEFAULT 50,
    p_max_attempts  INT DEFAULT 3,
    p_lease_seconds INT DEFAULT 300
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    n        RECORD;
    rcpt     RECORD;
    v_cap    INT;
    v_used   INT;
    v_status TEXT;
    v_error  TEXT;
    v_count  INT;
    v_result JSONB;
BEGIN
    -- 5.1 Expand: each new RED notification (last hour, SMS-enabled tenant) once.
    FOR n IN
        SELECT nt.id, nt.tenant_id, nt.recipient_user_id, nt.recipient_role
        FROM public.notifications nt
        JOIN public.alert_rules r ON r.tenant_id = nt.tenant_id AND r.sms_enabled
        WHERE nt.severity = 'RED'
          AND nt.sms_queued_at IS NULL
          AND nt.created_at > now() - INTERVAL '1 hour'
        ORDER BY nt.created_at
        LIMIT 200
        FOR UPDATE OF nt SKIP LOCKED
    LOOP
        -- One expander per tenant at a time, so the hourly cap cannot be overrun.
        PERFORM pg_advisory_xact_lock(hashtext('finova_sms:' || n.tenant_id));

        SELECT r.max_sms_per_hour INTO v_cap FROM public.alert_rules r WHERE r.tenant_id = n.tenant_id;
        SELECT count(*)::INT INTO v_used
        FROM public.sms_deliveries d
        WHERE d.tenant_id = n.tenant_id
          AND d.created_at > now() - INTERVAL '1 hour'
          AND d.status <> 'SKIPPED';

        v_count := 0;
        FOR rcpt IN
            SELECT p.id, public.normalize_phone_e164(p.phone) AS phone
            FROM public.profiles p
            WHERE p.tenant_id = n.tenant_id
              AND p.status::text = 'Active'
              AND p.role::text IN ('ADMIN', 'FINANCE_ANALYST', 'SUPPORT_EXECUTIVE')
              AND ((n.recipient_user_id IS NOT NULL AND p.id = n.recipient_user_id)
                   OR (n.recipient_user_id IS NULL AND p.role::text = n.recipient_role))
            ORDER BY p.id
        LOOP
            IF rcpt.phone IS NULL THEN
                v_status := 'SKIPPED'; v_error := 'No valid phone number.';
            ELSIF v_used >= COALESCE(v_cap, 20) THEN
                v_status := 'SKIPPED'; v_error := 'Hourly SMS cap reached.';
            ELSE
                v_status := 'PENDING'; v_error := NULL;
                v_used := v_used + 1;
            END IF;

            INSERT INTO public.sms_deliveries (notification_id, tenant_id, user_id, phone, status, error)
            VALUES (n.id, n.tenant_id, rcpt.id, rcpt.phone, v_status, v_error)
            ON CONFLICT (notification_id, user_id) DO NOTHING;
            v_count := v_count + 1;
        END LOOP;

        UPDATE public.notifications SET sms_queued_at = timezone('utc'::text, now()) WHERE id = n.id;
        IF v_count > 0 THEN
            PERFORM public.write_system_audit_log(n.tenant_id, 'SMS_QUEUED', 'notification:' || n.id::text);
        END IF;
    END LOOP;

    -- 5.2 Claim: PENDING, or FAILED with attempts left; lease + attempt, like email.
    WITH picked AS (
        SELECT d.id
        FROM public.sms_deliveries d
        WHERE (d.status = 'PENDING' OR (d.status = 'FAILED' AND d.attempts < p_max_attempts))
          AND (d.claimed_until IS NULL OR d.claimed_until < now())
          AND d.created_at > now() - INTERVAL '1 day'
        ORDER BY d.created_at
        LIMIT LEAST(GREATEST(p_limit, 1), 200)
        FOR UPDATE SKIP LOCKED
    ),
    claimed AS (
        UPDATE public.sms_deliveries d
        SET claimed_until = now() + make_interval(secs => p_lease_seconds),
            attempts      = d.attempts + 1,
            updated_at    = timezone('utc'::text, now())
        FROM picked
        WHERE d.id = picked.id
        RETURNING d.*
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id',              c.id,
        'notification_id', c.notification_id,
        'tenant_id',       c.tenant_id,
        'phone',           c.phone,
        'attempt',         c.attempts,
        'title',           nt.title,
        'link',            nt.link
    ) ORDER BY c.created_at), '[]'::jsonb)
    INTO v_result
    FROM claimed c
    JOIN public.notifications nt ON nt.id = c.notification_id;

    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_sms_deliveries(INT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_sms_deliveries(INT, INT, INT) TO service_role;

-- ==============================================================================
-- 6. Store the result of one claimed SMS and release the lease
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.complete_sms_delivery(
    p_id          UUID,
    p_status      TEXT,
    p_provider_id TEXT DEFAULT NULL,
    p_error       TEXT DEFAULT NULL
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
        RAISE EXCEPTION 'Invalid SMS status %', p_status USING ERRCODE = '22023';
    END IF;

    UPDATE public.sms_deliveries
    SET status        = p_status,
        provider_id   = COALESCE(LEFT(p_provider_id, 64), provider_id),
        error         = CASE WHEN p_status = 'SENT' THEN NULL ELSE LEFT(p_error, 500) END,
        claimed_until = NULL,
        updated_at    = timezone('utc'::text, now())
    WHERE id = p_id
      AND status IN ('PENDING', 'FAILED')
    RETURNING tenant_id INTO v_tenant;

    IF v_tenant IS NULL THEN
        RETURN FALSE;
    END IF;

    PERFORM public.write_system_audit_log(v_tenant, 'SMS_' || p_status, 'sms:' || p_id::text);
    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_sms_delivery(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_sms_delivery(UUID, TEXT, TEXT, TEXT) TO service_role;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- TURN ON for one bank (ADMIN can also do this from the website later):
--   UPDATE public.alert_rules SET sms_enabled = TRUE WHERE tenant_id = '<tenant_id>';
--
-- VERIFY (optional)
--   SELECT public.normalize_phone_e164('98765 43210');   -- +919876543210
--   SELECT status, error, count(*) FROM public.sms_deliveries GROUP BY 1, 2;
-- ==============================================================================
