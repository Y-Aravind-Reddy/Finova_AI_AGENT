-- ==============================================================================
-- FINOVA AI — VOICE AGENT: OTP, CALL SUMMARIES, TICKETS
-- Migration ID: 20261231090000_voice_account_access
-- Spec: docs/AGENT_BUILD_SPEC.md section 4.4
--
--   voice_calls              one row per phone call: events, summary, outcome, ticket
--   voice_otps               one-time codes (hash only), server-only
--   voice_start_call         call answered
--   voice_start_otp          caller number must match ONE active customer of the bank -> 6-digit code
--   voice_verify_otp         3 attempts, 5 minutes, bound to the call
--   voice_account_context    the caller's OWN data, only after the code was accepted
--   voice_log_turn           append one event
--   voice_finish_call        write the summary; create a ticket when unresolved
--
-- WHO MAY CALL THESE: phone callers have no Supabase session and the voice routes must
-- not use the service role (CLAUDE.md rule 3). The service calls with the anon key plus a
-- secret (VOICE_DB_SECRET) that must equal the Vault secret 'finova_voice_secret'.
-- The anon key alone gets nothing. Without the Vault secret every call is rejected.
--
-- BEFORE enabling, store a long random value once (32+ characters), e.g. from
-- `openssl rand -hex 32`, in the SQL editor and in Render as VOICE_DB_SECRET:
--   SELECT vault.create_secret('<random value>', 'finova_voice_secret');
--
-- Needs: 20261212090000 (write_system_audit_log), 20261221090000
-- (is_authorized_super_admin), 20261222090000 (normalize_phone_e164).
-- Safe to re-run (IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS).
-- ==============================================================================

-- ==============================================================================
-- 1. Tables
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.voice_calls (
    call_sid     TEXT PRIMARY KEY,
    tenant_id    TEXT NOT NULL REFERENCES public.tenant_workspaces(id) ON DELETE CASCADE,
    caller_phone TEXT,                                   -- E.164; NULL when withheld
    user_id      UUID REFERENCES public.profiles(id) ON DELETE SET NULL,  -- set ONLY after the code was accepted
    verified_at  TIMESTAMPTZ,
    events       JSONB NOT NULL DEFAULT '[]'::jsonb,
    outcome      TEXT,
    summary      TEXT,
    ticket_id    TEXT,
    started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_voice_calls_tenant_started ON public.voice_calls (tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_calls_phone ON public.voice_calls (tenant_id, caller_phone, started_at DESC);

CREATE TABLE IF NOT EXISTS public.voice_otps (
    call_sid   TEXT PRIMARY KEY REFERENCES public.voice_calls(call_sid) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    attempts   INT NOT NULL DEFAULT 0,
    used_at    TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_voice_otps_user_created ON public.voice_otps (user_id, created_at DESC);

-- ==============================================================================
-- 2. RLS: support staff and admins read their own bank's calls. Nobody writes directly.
-- ==============================================================================
REVOKE ALL ON TABLE public.voice_calls FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.voice_calls TO authenticated;
ALTER TABLE public.voice_calls ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "super_admin_select_voice_calls" ON public.voice_calls;
CREATE POLICY "super_admin_select_voice_calls" ON public.voice_calls
    FOR SELECT TO authenticated
    USING (
        (SELECT public.get_auth_role()) = 'SUPER_ADMIN'
        AND (SELECT public.is_authorized_super_admin())
    );

DROP POLICY IF EXISTS "staff_select_tenant_voice_calls" ON public.voice_calls;
CREATE POLICY "staff_select_tenant_voice_calls" ON public.voice_calls
    FOR SELECT TO authenticated
    USING (
        (SELECT public.get_auth_role()) IN ('ADMIN', 'SUPPORT_EXECUTIVE')
        AND tenant_id = (SELECT public.get_auth_tenant())
    );

-- Codes: no grants and no policies, so only the functions below can touch them.
REVOKE ALL ON TABLE public.voice_otps FROM PUBLIC, anon, authenticated;
ALTER TABLE public.voice_otps ENABLE ROW LEVEL SECURITY;

-- ==============================================================================
-- 3. Shared secret check (fails closed)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.voice_require_secret(p_secret TEXT)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_expected TEXT;
BEGIN
    SELECT ds.decrypted_secret INTO v_expected
    FROM vault.decrypted_secrets ds
    WHERE ds.name = 'finova_voice_secret'
    LIMIT 1;

    -- Hashes are compared, so timing says nothing about the secret itself.
    IF v_expected IS NULL OR length(v_expected) < 32 OR p_secret IS NULL
       OR sha256(convert_to(p_secret, 'UTF8')) <> sha256(convert_to(v_expected, 'UTF8'))
    THEN
        RAISE EXCEPTION 'Access denied' USING ERRCODE = '42501';
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.voice_require_secret(TEXT) FROM PUBLIC, anon, authenticated;

-- ==============================================================================
-- 4. Call started
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.voice_start_call(
    p_secret TEXT, p_call_sid TEXT, p_tenant_id TEXT, p_phone TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
    PERFORM public.voice_require_secret(p_secret);
    IF COALESCE(p_call_sid, '') !~ '^[A-Za-z0-9]{5,64}$' THEN
        RAISE EXCEPTION 'Invalid call id' USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.voice_calls (call_sid, tenant_id, caller_phone)
    VALUES (p_call_sid, p_tenant_id, public.normalize_phone_e164(p_phone))
    ON CONFLICT (call_sid) DO NOTHING;                  -- webhook retry
    IF FOUND THEN
        PERFORM public.write_system_audit_log(p_tenant_id, 'VOICE_CALL_STARTED', 'call:' || p_call_sid);
    END IF;
END;
$$;

-- ==============================================================================
-- 5. One-time code. The code goes to the phone number stored in the profile, so a
--    faked caller ID does not help: the real owner receives the SMS.
--    Returns { status: 'READY', phone, code } or { status: 'UNAVAILABLE' }.
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.voice_start_otp(p_secret TEXT, p_call_sid TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    c       public.voice_calls%ROWTYPE;
    v_users UUID[];
    v_code  TEXT;
BEGIN
    PERFORM public.voice_require_secret(p_secret);

    SELECT * INTO c FROM public.voice_calls WHERE call_sid = p_call_sid FOR UPDATE;
    IF c.call_sid IS NULL OR c.ended_at IS NOT NULL OR c.caller_phone IS NULL THEN
        RETURN jsonb_build_object('status', 'UNAVAILABLE');
    END IF;

    SELECT array_agg(p.id) INTO v_users
    FROM public.profiles p
    WHERE p.tenant_id = c.tenant_id
      AND p.role::text = 'CUSTOMER'
      AND p.status::text = 'Active'
      AND public.normalize_phone_e164(p.phone) = c.caller_phone;

    -- No customer, or a number shared by several customers: a person must help.
    IF COALESCE(cardinality(v_users), 0) <> 1 THEN
        RETURN jsonb_build_object('status', 'UNAVAILABLE');
    END IF;

    -- One code per call, three per customer per hour (guessing and SMS cost).
    PERFORM pg_advisory_xact_lock(hashtext('finova_voice_otp:' || v_users[1]::text));
    IF EXISTS (SELECT 1 FROM public.voice_otps o WHERE o.call_sid = p_call_sid)
       OR (SELECT count(*) FROM public.voice_otps o
           WHERE o.user_id = v_users[1] AND o.created_at > now() - INTERVAL '1 hour') >= 3
    THEN
        PERFORM public.write_system_audit_log(c.tenant_id, 'VOICE_OTP_REFUSED', 'call:' || p_call_sid);
        RETURN jsonb_build_object('status', 'UNAVAILABLE');
    END IF;

    -- gen_random_uuid() uses the server's cryptographic random source.
    v_code := lpad(((('x' || substr(md5(gen_random_uuid()::text || gen_random_uuid()::text), 1, 15))::bit(60)::bigint)
                    % 1000000)::text, 6, '0');

    INSERT INTO public.voice_otps (call_sid, user_id, code_hash, expires_at)
    VALUES (p_call_sid, v_users[1],
            encode(sha256(convert_to(p_secret || ':' || p_call_sid || ':' || v_code, 'UTF8')), 'hex'),
            now() + INTERVAL '5 minutes');
    PERFORM public.write_system_audit_log(c.tenant_id, 'VOICE_OTP_CREATED', 'call:' || p_call_sid);

    RETURN jsonb_build_object('status', 'READY', 'phone', c.caller_phone, 'code', v_code);
END;
$$;

-- Returns { status: 'VERIFIED' | 'WRONG' | 'LOCKED' }. Never raises for a wrong code,
-- because an error would roll the attempt counter back.
CREATE OR REPLACE FUNCTION public.voice_verify_otp(p_secret TEXT, p_call_sid TEXT, p_code TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    c public.voice_calls%ROWTYPE;
    o public.voice_otps%ROWTYPE;
BEGIN
    PERFORM public.voice_require_secret(p_secret);

    SELECT * INTO c FROM public.voice_calls WHERE call_sid = p_call_sid FOR UPDATE;
    SELECT * INTO o FROM public.voice_otps WHERE call_sid = p_call_sid FOR UPDATE;
    IF c.call_sid IS NULL OR c.ended_at IS NOT NULL OR o.call_sid IS NULL
       OR o.used_at IS NOT NULL OR o.expires_at <= now() OR o.attempts >= 3
    THEN
        RETURN jsonb_build_object('status', 'LOCKED');
    END IF;

    UPDATE public.voice_otps SET attempts = attempts + 1 WHERE call_sid = p_call_sid;

    IF o.code_hash = encode(sha256(convert_to(p_secret || ':' || p_call_sid || ':' || COALESCE(p_code, ''), 'UTF8')), 'hex') THEN
        UPDATE public.voice_otps SET used_at = now() WHERE call_sid = p_call_sid;
        UPDATE public.voice_calls SET user_id = o.user_id, verified_at = now() WHERE call_sid = p_call_sid;
        PERFORM public.write_system_audit_log(c.tenant_id, 'VOICE_OTP_VERIFIED',
            'call:' || p_call_sid || ' user:' || o.user_id::text);
        RETURN jsonb_build_object('status', 'VERIFIED');
    END IF;

    PERFORM public.write_system_audit_log(c.tenant_id, 'VOICE_OTP_FAILED', 'call:' || p_call_sid);
    RETURN jsonb_build_object('status', CASE WHEN o.attempts + 1 >= 3 THEN 'LOCKED' ELSE 'WRONG' END);
END;
$$;

-- ==============================================================================
-- 6. The verified caller's own data. The customer comes from the call row, never from
--    an argument. No risk scores; is_flagged_fraud is only for the service to choose the
--    neutral "routine review" wording and is never spoken (CLAUDE.md rule 8).
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.voice_account_context(p_secret TEXT, p_call_sid TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_uid    UUID;
    v_tenant TEXT;
    v_name   TEXT;
BEGIN
    PERFORM public.voice_require_secret(p_secret);

    SELECT p.id, p.tenant_id, p.name INTO v_uid, v_tenant, v_name
    FROM public.voice_calls c
    JOIN public.profiles p ON p.id = c.user_id AND p.tenant_id = c.tenant_id
    WHERE c.call_sid = p_call_sid
      AND c.ended_at IS NULL
      AND c.verified_at > now() - INTERVAL '30 minutes'
      AND p.role::text = 'CUSTOMER'
      AND p.status::text = 'Active';

    IF v_uid IS NULL THEN
        RETURN jsonb_build_object('verified', FALSE);
    END IF;

    PERFORM public.write_system_audit_log(v_tenant, 'VOICE_ACCOUNT_READ',
        'call:' || p_call_sid || ' user:' || v_uid::text);

    RETURN jsonb_build_object(
        'verified', TRUE,
        'first_name', split_part(TRIM(COALESCE(v_name, '')), ' ', 1),
        'transactions', COALESCE((
            SELECT jsonb_agg(to_jsonb(t) - 'created_at' ORDER BY t.created_at DESC)
            FROM (SELECT x.date, x.merchant, x.amount, x.currency, x.type, x.status, x.is_flagged_fraud, x.created_at
                  FROM public.transactions x
                  WHERE x.user_id = v_uid AND x.tenant_id = v_tenant
                  ORDER BY x.created_at DESC LIMIT 10) t), '[]'::jsonb),
        'tickets', COALESCE((
            SELECT jsonb_agg(to_jsonb(t) ORDER BY t.opened_at DESC)
            FROM (SELECT s.subject, s.category, s.status, s.opened_at
                  FROM public.support_tickets s
                  WHERE s.user_id = v_uid AND s.tenant_id = v_tenant
                  ORDER BY s.opened_at DESC LIMIT 5) t), '[]'::jsonb),
        'kyc_documents', COALESCE((
            SELECT jsonb_agg(to_jsonb(t) ORDER BY t.uploaded_at DESC)
            FROM (SELECT k.document_type, k.status, k.uploaded_at
                  FROM public.kyc_records k
                  WHERE k.user_id = v_uid AND k.tenant_id = v_tenant
                  ORDER BY k.uploaded_at DESC LIMIT 5) t), '[]'::jsonb)
    );
END;
$$;

-- ==============================================================================
-- 7. Events + summary + ticket
-- ==============================================================================
-- p_event: { intent, outcome, question }. The service removes digits from the question.
CREATE OR REPLACE FUNCTION public.voice_log_turn(p_secret TEXT, p_call_sid TEXT, p_event JSONB)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
    PERFORM public.voice_require_secret(p_secret);
    UPDATE public.voice_calls
    SET events = events || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
            'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            'intent', LEFT(p_event->>'intent', 20),
            'outcome', LEFT(p_event->>'outcome', 30),
            'question', LEFT(p_event->>'question', 200))))
    WHERE call_sid = p_call_sid
      AND jsonb_array_length(events) < 40;
END;
$$;

-- The summary is built from the logged events by rule, not by the AI model.
-- May run more than once per call (transfer, then the result of the transfer, then
-- Twilio's end-of-call callback): at most one ticket, and a hang-up never replaces an outcome.
CREATE OR REPLACE FUNCTION public.voice_finish_call(
    p_secret TEXT, p_call_sid TEXT, p_outcome TEXT, p_create_ticket BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    c           public.voice_calls%ROWTYPE;
    v_outcome   TEXT;
    v_lines     TEXT;
    v_summary   TEXT;
    v_ticket    TEXT;
    v_emergency BOOLEAN;
    v_name      TEXT;
    v_bank      TEXT;
BEGIN
    PERFORM public.voice_require_secret(p_secret);
    IF p_outcome IS NULL OR p_outcome NOT IN
       ('COMPLETED', 'TRANSFERRED', 'TRANSFER_FAILED', 'NO_AGENT_LINE', 'EMERGENCY', 'CALLER_HUNG_UP')
    THEN
        RAISE EXCEPTION 'Invalid outcome' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO c FROM public.voice_calls WHERE call_sid = p_call_sid FOR UPDATE;
    IF c.call_sid IS NULL THEN
        RETURN jsonb_build_object('found', FALSE);
    END IF;

    v_outcome := CASE WHEN p_outcome = 'CALLER_HUNG_UP' THEN COALESCE(c.outcome, p_outcome) ELSE p_outcome END;
    v_emergency := EXISTS (SELECT 1 FROM jsonb_array_elements(c.events) e WHERE e->>'intent' = 'emergency');

    SELECT string_agg('- ' || COALESCE(e->>'intent', 'call') || ': ' || COALESCE(e->>'outcome', '-')
                      || COALESCE(' ("' || (e->>'question') || '")', ''), E'\n' ORDER BY n)
    INTO v_lines
    FROM jsonb_array_elements(c.events) WITH ORDINALITY AS x(e, n);

    v_summary := 'Phone call. '
        || CASE WHEN c.verified_at IS NOT NULL THEN 'Caller verified by SMS code. ' ELSE 'Caller NOT verified. ' END
        || 'Result: ' || lower(replace(v_outcome, '_', ' ')) || '.'
        || COALESCE(E'\n' || v_lines, '');

    v_ticket := c.ticket_id;
    -- At most 5 phone tickets per number per day (a withheld number has no such cap).
    IF p_create_ticket AND v_ticket IS NULL AND (
        c.caller_phone IS NULL OR
        (SELECT count(*) FROM public.voice_calls v
         WHERE v.tenant_id = c.tenant_id AND v.caller_phone = c.caller_phone
           AND v.ticket_id IS NOT NULL AND v.started_at > now() - INTERVAL '24 hours') < 5)
    THEN
        SELECT p.name INTO v_name FROM public.profiles p WHERE p.id = c.user_id;
        SELECT t.name INTO v_bank FROM public.tenant_workspaces t WHERE t.id = c.tenant_id;
        v_ticket := 'TCK-' || to_char(timezone('Asia/Kolkata'::text, now()), 'YYMMDD') || '-'
                    || UPPER(SUBSTRING(REPLACE(gen_random_uuid()::text, '-', '') FROM 1 FOR 6));

        -- user_id only for a verified caller: caller ID alone proves nothing.
        -- The existing ticket triggers assign an executive and raise the RED alert.
        INSERT INTO public.support_tickets
            (ticket_id, user_id, tenant_id, tenant_name, customer_name, subject, notes,
             category, priority, assigned_executive)
        VALUES
            (v_ticket, c.user_id, c.tenant_id, v_bank, COALESCE(NULLIF(TRIM(v_name), ''), 'Phone caller (not verified)'),
             CASE WHEN v_emergency THEN 'Phone call: urgent help needed' ELSE 'Phone call: follow-up needed' END,
             'Call back: ' || COALESCE(c.caller_phone, 'number withheld') || E'\n' || v_summary,
             'General Inquiry', CASE WHEN v_emergency THEN 'Urgent' ELSE 'Medium' END, 'Unassigned');
        PERFORM public.write_system_audit_log(c.tenant_id, 'VOICE_TICKET_CREATED',
            'call:' || p_call_sid || ' ticket:' || v_ticket);
    END IF;

    UPDATE public.voice_calls
    SET outcome = v_outcome, summary = v_summary, ticket_id = v_ticket, ended_at = COALESCE(ended_at, now())
    WHERE call_sid = p_call_sid;
    PERFORM public.write_system_audit_log(c.tenant_id, 'VOICE_CALL_SUMMARY',
        'call:' || p_call_sid || ' outcome:' || v_outcome);

    RETURN jsonb_build_object('found', TRUE, 'ticket_id', v_ticket);
END;
$$;

-- ==============================================================================
-- 8. Grants. anon is needed because the voice service has no user session; every
--    function checks the secret first.
-- ==============================================================================
REVOKE ALL ON FUNCTION public.voice_start_call(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.voice_start_otp(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.voice_verify_otp(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.voice_account_context(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.voice_log_turn(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.voice_finish_call(TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.voice_start_call(TEXT, TEXT, TEXT, TEXT) TO anon;
GRANT EXECUTE ON FUNCTION public.voice_start_otp(TEXT, TEXT) TO anon;
GRANT EXECUTE ON FUNCTION public.voice_verify_otp(TEXT, TEXT, TEXT) TO anon;
GRANT EXECUTE ON FUNCTION public.voice_account_context(TEXT, TEXT) TO anon;
GRANT EXECUTE ON FUNCTION public.voice_log_turn(TEXT, TEXT, JSONB) TO anon;
GRANT EXECUTE ON FUNCTION public.voice_finish_call(TEXT, TEXT, TEXT, BOOLEAN) TO anon;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- VERIFY (optional)
--   SELECT name FROM vault.secrets WHERE name = 'finova_voice_secret';
--   SELECT public.voice_start_otp('wrong', 'CAtest');      -- must fail: Access denied
--   SELECT started_at, outcome, ticket_id, summary FROM public.voice_calls ORDER BY started_at DESC LIMIT 10;
-- ==============================================================================
