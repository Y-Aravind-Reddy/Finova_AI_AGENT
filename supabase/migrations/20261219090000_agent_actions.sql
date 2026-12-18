-- ==============================================================================
-- FINOVA AI — AGENTS: WRITE ACTIONS (build step 5)
-- Migration ID: 20261219090000_agent_actions
-- Spec: docs/AGENT_BUILD_SPEC.md section 4.3
--
--   1. agent_raise_ticket(subject, description)  - Customer Agent "raise_ticket" tool
--   2. agent_audit(action, target)               - audit row for each agent chat
--
-- Both are called by /api/agents/* with the USER'S token (never the service role).
-- Identity, role and tenant come from auth.uid() / profiles, never from arguments
-- (CLAUDE.md rule 1). Both write audit_logs (rule 6).
-- The new ticket fires the step-3 triggers (auto-assign + support notification).
--
-- Safe to re-run (CREATE OR REPLACE).
-- ==============================================================================

-- ==============================================================================
-- 1. Customer raises a support ticket through the agent
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.agent_raise_ticket(p_subject TEXT, p_description TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_uid       UUID := auth.uid();
    v_profile   RECORD;
    v_subject   TEXT := LEFT(NULLIF(TRIM(p_subject), ''), 120);
    v_desc      TEXT := LEFT(NULLIF(TRIM(p_description), ''), 2000);
    v_ticket_id TEXT;
    v_recent    INT;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Sign in required' USING ERRCODE = '42501';
    END IF;

    SELECT p.id, p.tenant_id, p.tenant_name, p.role::text AS role, p.status::text AS status,
           COALESCE(NULLIF(TRIM(p.name), ''), p.email) AS name
    INTO v_profile
    FROM public.profiles p WHERE p.id = v_uid;

    IF v_profile.id IS NULL OR v_profile.role <> 'CUSTOMER' OR v_profile.status <> 'Active' THEN
        RAISE EXCEPTION 'Only active customers can raise tickets here' USING ERRCODE = '42501';
    END IF;
    IF v_subject IS NULL OR v_desc IS NULL THEN
        RAISE EXCEPTION 'Subject and description are required' USING ERRCODE = '22023';
    END IF;

    -- No spam: at most 5 tickets per customer per 24 hours through this path.
    SELECT count(*) INTO v_recent
    FROM public.support_tickets st
    WHERE st.user_id = v_uid AND st.opened_at > now() - INTERVAL '24 hours';
    IF v_recent >= 5 THEN
        RAISE EXCEPTION 'Too many tickets today. Please wait for the support team to reply.' USING ERRCODE = '54000';
    END IF;

    v_ticket_id := 'TCK-' || to_char(timezone('Asia/Kolkata'::text, now()), 'YYMMDD') || '-'
                   || UPPER(SUBSTRING(REPLACE(gen_random_uuid()::text, '-', '') FROM 1 FOR 6));

    -- status / opened_at / SLA columns use the table defaults (same as the website).
    INSERT INTO public.support_tickets
        (ticket_id, user_id, tenant_id, tenant_name, customer_name, subject, description,
         category, priority, assigned_executive)
    VALUES
        (v_ticket_id, v_uid, v_profile.tenant_id, v_profile.tenant_name, v_profile.name, v_subject, v_desc,
         'General Inquiry', 'Medium', 'Unassigned');

    PERFORM public.write_system_audit_log(v_profile.tenant_id, 'AI_AGENT_TICKET_CREATED', 'ticket:' || v_ticket_id);

    RETURN jsonb_build_object('ticket_id', v_ticket_id, 'status', 'Open');
END;
$$;

REVOKE ALL ON FUNCTION public.agent_raise_ticket(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_raise_ticket(TEXT, TEXT) TO authenticated;

-- ==============================================================================
-- 2. Audit row for an agent action. Tenant + actor are forced from the session by
--    the existing trg_secure_audit_log trigger; the caller only names the action.
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.agent_audit(p_action TEXT, p_target TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_tenant TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Sign in required' USING ERRCODE = '42501';
    END IF;
    IF p_action !~ '^AI_AGENT_[A-Z_]{1,40}$' THEN
        RAISE EXCEPTION 'Invalid audit action' USING ERRCODE = '22023';
    END IF;

    SELECT p.tenant_id INTO v_tenant FROM public.profiles p WHERE p.id = auth.uid();
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'Profile not found' USING ERRCODE = '42501';
    END IF;

    PERFORM public.write_system_audit_log(v_tenant, p_action, LEFT(COALESCE(p_target, ''), 300));
END;
$$;

REVOKE ALL ON FUNCTION public.agent_audit(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_audit(TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
