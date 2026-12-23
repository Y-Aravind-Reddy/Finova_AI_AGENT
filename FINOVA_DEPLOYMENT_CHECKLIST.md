# Finova — Deployment Checklist

Nothing below has been done by the assistant. Every step is for the owner. Do them in order and stop at the first failure.

## A. Decisions first (Plan §3)

- [ ] D-3: decide which repo owns `alerts` / `notifications` / `kyc_gate_check` SQL. Then check which `kyc_gate_check` is live:
      `SELECT pg_get_functiondef('public.kyc_gate_check(uuid,text)'::regprocedure);`
- [ ] D-1: LARGE_TXN at exactly the limit, alert or not?
- [ ] D-2, D-4, D-5 can wait, but read them.

## B. Test database (required before production)

- [ ] Create a separate Supabase **test** project.
- [ ] Apply the main website migrations, then this repo's `supabase/migrations/*` in name order, including the two new ones:
      `20261223090000_rule_engine_hardening.sql`, `20261223100000_daily_report_alert_items.sql`.
- [ ] `TEST_DATABASE_URL=… npm test` → expect **0 skipped, 0 failed**. Fix anything that fails before continuing.

## C. Production database (SQL editor, reviewed files only)

- [ ] Back up the database (or confirm Supabase PITR is on).
- [ ] Vault secrets exist (names only; values are not in git):
      `finova_super_admin_email`, `finova_agents_api_url`, `finova_agents_cron_secret`.
- [ ] Apply `20261223090000_rule_engine_hardening.sql`. Run its VERIFY block.
- [ ] Apply `20261223100000_daily_report_alert_items.sql`. Run its VERIFY block.
- [ ] Smoke check on a test tenant only: insert one ticket and confirm `TICKET_AUTO_ASSIGNED` in `audit_logs`.
- [ ] Watch for `SELECT * FROM audit_logs WHERE action = 'RULE_ENGINE_ERROR' ORDER BY timestamp DESC;`
      It should stay empty. Any row means alerts were missed.

## D. Render service

- [ ] Environment variables set in the dashboard (`.env.example` lists the names): `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
      `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `RESEND_API_KEY`, `NOTIFY_FROM_EMAIL`, `CRON_SECRET` (= Vault value),
      `ALLOWED_ORIGINS`, `PUBLIC_APP_URL`, `AUTHORIZED_SUPER_ADMIN_EMAIL`. `VOICE_AGENT_ENABLED=false`. SMS stays off.
- [ ] `npm ci && npm run build` succeeds on Render. Start command `npm start`. Health check path `/health`.
- [ ] `curl https://<service>/health` → `{"status":"ok",…}`
- [ ] `curl -X POST https://<service>/api/jobs/dispatch` without the header → **401**.
- [ ] In Supabase: `SELECT public.finova_cron_status();` → all four jobs scheduled, recent runs succeed.

## E. End-to-end (test tenant)

- [ ] Website `AGENTS_API_URL` points at the service. Agent mode answers for each role.
- [ ] Notification bell shows a new notification without reload (Realtime).
- [ ] An email arrives for a RED notification (Resend dashboard shows one send per recipient).
- [ ] Next 09:00 IST: daily report notification lists per-alert lines.

## Known operational limits

- **Free Render plan:** the service sleeps after 15 minutes idle and takes about 1 minute to wake. Emails,
  escalations and reports can be minutes late after a sleep or restart. Database rules and in-app notifications
  are not affected. Use the Starter plan for anything real.
- **RED escalation** runs every 5 minutes, so a RED alert is escalated 15–20 minutes after creation.
- **SMS is not operational**: no Twilio credentials, and no live send has been tested.
- **KYC holds are not enforced server-side** until a real transfer or card RPC exists (C-1). Do not describe KYC
  blocking as live to customers or auditors.

## Readiness

**Not production-ready as a banking control system.** It is reasonable for a demo or pilot on a test tenant once
B passes. Blockers: C-1 (KYC enforcement), H-2 (two owners for the same SQL), and the 38 database tests never
having been run.
