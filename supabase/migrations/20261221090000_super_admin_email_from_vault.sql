-- ==============================================================================
-- FINOVA AI — AGENTS: SUPER_ADMIN EMAIL FROM VAULT
-- Migration ID: 20261221090000_super_admin_email_from_vault
--
-- The super_admin_* policies used to compare the profile email with an email
-- written into the SQL. They now call public.is_authorized_super_admin(), which
-- reads the email from Supabase Vault, so no email is kept in git.
--
-- BEFORE running this file, store the email once in the SQL editor:
--   SELECT vault.create_secret('<owner email>', 'finova_super_admin_email');
-- (Fails closed: without the secret, no one passes the SUPER_ADMIN policies.)
--
-- Safe to re-run (CREATE OR REPLACE / DROP POLICY IF EXISTS).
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

-- ---------- alert_rules ----------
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

-- ---------- alerts ----------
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

-- ---------- daily_reports ----------
DROP POLICY IF EXISTS "super_admin_select_daily_reports" ON public.daily_reports;
CREATE POLICY "super_admin_select_daily_reports" ON public.daily_reports
    FOR SELECT TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND (SELECT public.is_authorized_super_admin())
    );

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- VERIFY (optional)
--   SELECT name FROM vault.secrets WHERE name = 'finova_super_admin_email';
--   -- signed in as the super admin (website), this should return true:
--   SELECT public.is_authorized_super_admin();
-- ==============================================================================
