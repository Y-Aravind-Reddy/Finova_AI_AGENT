-- ==============================================================================
-- FINOVA AI — CRON CONNECTION CHECK (diagnostics for build step 4 / 6)
-- Migration ID: 20261219100000_cron_status_check
--
-- public.finova_cron_status() -> jsonb, READ ONLY. Shows whether pg_cron can
-- reach the agents service on Render:
--   jobs           the four finova-agents-* schedules (name, schedule, active)
--   vault          which of the two Vault secrets EXIST (true/false; never the values)
--   recent_runs    last 10 pg_cron runs of those jobs (status + message)
--   http_responses last 5 pg_net responses (status code, first 200 chars, error)
--   summary        one-line diagnosis
--
-- Callable ONLY by service_role (the agents service's server-side key), so it is
-- not reachable from the browser. It reads, so no audit row is written.
--
-- Run once in the Supabase SQL editor. Safe to re-run (CREATE OR REPLACE).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.finova_cron_status()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_jobs      JSONB := '[]'::jsonb;
    v_vault     JSONB := '{}'::jsonb;
    v_runs      JSONB := '[]'::jsonb;
    v_http      JSONB := '[]'::jsonb;
    v_errors    JSONB := '[]'::jsonb;
    v_job_count INT := 0;
    v_url_ok    BOOLEAN := FALSE;
    v_secret_ok BOOLEAN := FALSE;
    v_last_code INT;
    v_summary   TEXT;
BEGIN
    -- 1. schedules
    BEGIN
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'jobname', j.jobname, 'schedule', j.schedule, 'active', j.active) ORDER BY j.jobname), '[]'::jsonb),
               count(*)
        INTO v_jobs, v_job_count
        FROM cron.job j
        WHERE j.jobname LIKE 'finova-agents-%';
    EXCEPTION WHEN OTHERS THEN
        v_errors := v_errors || to_jsonb('cron.job: ' || SQLERRM);
    END;

    -- 2. Vault secrets: existence only, never the values
    BEGIN
        SELECT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'finova_agents_api_url'),
               EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'finova_agents_cron_secret')
        INTO v_url_ok, v_secret_ok;
        v_vault := jsonb_build_object('finova_agents_api_url', v_url_ok, 'finova_agents_cron_secret', v_secret_ok);
    EXCEPTION WHEN OTHERS THEN
        v_errors := v_errors || to_jsonb('vault.secrets: ' || SQLERRM);
    END;

    -- 3. recent runs
    BEGIN
        SELECT COALESCE(jsonb_agg(x ORDER BY x->>'start_time' DESC), '[]'::jsonb)
        INTO v_runs
        FROM (
            SELECT jsonb_build_object(
                       'jobname', j.jobname,
                       'status', d.status,
                       'message', LEFT(d.return_message, 300),
                       'start_time', d.start_time) AS x
            FROM cron.job_run_details d
            JOIN cron.job j ON j.jobid = d.jobid
            WHERE j.jobname LIKE 'finova-agents-%'
            ORDER BY d.start_time DESC
            LIMIT 10
        ) t;
    EXCEPTION WHEN OTHERS THEN
        v_errors := v_errors || to_jsonb('cron.job_run_details: ' || SQLERRM);
    END;

    -- 4. what Render answered (pg_net keeps responses for a few hours)
    BEGIN
        SELECT COALESCE(jsonb_agg(x ORDER BY x->>'created' DESC), '[]'::jsonb)
        INTO v_http
        FROM (
            SELECT jsonb_build_object(
                       'created', r.created,
                       'status_code', r.status_code,
                       'timed_out', r.timed_out,
                       'error', LEFT(r.error_msg, 200),
                       'content', LEFT(r.content, 200)) AS x
            FROM net._http_response r
            ORDER BY r.created DESC
            LIMIT 5
        ) t;
        SELECT (v_http->0->>'status_code')::INT INTO v_last_code;
    EXCEPTION WHEN OTHERS THEN
        v_errors := v_errors || to_jsonb('net._http_response: ' || SQLERRM);
    END;

    v_summary := CASE
        WHEN v_job_count < 4 THEN
            'Schedules missing: re-run the cron.schedule block (section 8 of 20261218090000_jobs_and_cron.sql).'
        WHEN NOT v_url_ok OR NOT v_secret_ok THEN
            'Vault secrets missing: run vault.create_secret for finova_agents_api_url and finova_agents_cron_secret.'
        WHEN jsonb_array_length(v_runs) = 0 THEN
            'No runs recorded yet: wait 2 minutes, or check that pg_cron is enabled.'
        WHEN v_last_code = 401 THEN
            'Render rejects the calls (401): the Vault cron secret differs from CRON_SECRET on Render.'
        WHEN v_last_code = 200 THEN
            'Connected: Render answered 200.'
        WHEN v_last_code IS NULL AND jsonb_array_length(v_http) > 0 THEN
            'Calls are sent but got no HTTP status (timeout or network error): see http_responses.'
        WHEN jsonb_array_length(v_http) = 0 THEN
            'Runs exist but no HTTP responses: see recent_runs messages.'
        ELSE
            'Render answered ' || v_last_code || ': see http_responses.'
    END;

    RETURN jsonb_build_object(
        'checked_at',     now(),
        'summary',        v_summary,
        'jobs',           v_jobs,
        'vault',          v_vault,
        'recent_runs',    v_runs,
        'http_responses', v_http,
        'errors',         v_errors
    );
END;
$$;

REVOKE ALL ON FUNCTION public.finova_cron_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finova_cron_status() TO service_role;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- USE (SQL editor):  SELECT public.finova_cron_status();
-- ==============================================================================
