# Finova — Implementation Plan

Order follows the brief: critical security first, then isolation, rules, notifications/scheduling, agents,
website, voice. Each phase is small and reviewable. **No migration is applied, nothing is deployed or pushed.**
Migrations are written for review and must be applied by the owner to a **test** project first.

## 1. Phases done in this session

| Phase | Gap (audit ref) | Files | Verification |
|---|---|---|---|
| 1. Rule-engine hardening | H-1 assignment race, H-3 silent rule failures, M-5 ticket status/reassignment not audited | `supabase/migrations/20261223090000_rule_engine_hardening.sql` (new), `tests/migrations.test.ts`, `tests/db/alertTriggers.test.ts` | static migration tests (run); DB tests incl. a two-connection concurrency test (written, skipped without DB) |
| 2. Daily report contents | M-1 per-alert severity / txn ref / customer ref / reason / status | `supabase/migrations/20261223100000_daily_report_alert_items.sql` (new), `src/jobs/dailyReport.ts`, `tests/jobs.test.ts`, `tests/db/jobs.test.ts` | unit tests (run); DB test (skipped) |
| 3. Model output validation + RAG fallback | M-3, M-4 | `src/jobs/onboardingReminders.ts`, `src/agents/tools.ts`, `src/routes/agents.ts`, tests | unit tests (run) |

Phase 1 copies the three trigger functions from `20261215090000_alert_triggers.sql` and changes only:
(a) the per-tenant lock in auto-assign, (b) a `RULE_ENGINE_ERROR` audit row in every exception handler,
(c) audit rows for ticket status change and reassignment. Thresholds and comparisons (`>=` for LARGE_TXN)
are unchanged until decision D-1.

## 2. Next phases (not started; each needs the input listed)

| # | Phase | Needs before starting |
|---|---|---|
| 4 | **Run the DB test suite** against a Supabase test project (`TEST_DATABASE_URL`), fix whatever it finds. Turns ~20 UNVERIFIED rows into PASS/FAIL | A test project with the main website migrations + these migrations applied |
| 5 | Resolve migration ownership (H-2): one repo owns `alerts`/`notifications`/`kyc_gate_check` SQL; the other deletes its copies | Decision D-3 |
| 6 | KYC enforcement at the operation boundary (C-1): see §3 contract | A real transfer / card / payment RPC (decision D-6) |
| 7 | Seed `alert_rules` for new tenants (M-10): `AFTER INSERT` trigger on `tenant_workspaces` | OK to add a trigger to an existing table |
| 8 | Per-user read state for team notifications (M-7): `notification_reads(notification_id, user_id)` + RLS; website bell change | Website change in `finova-ai` |
| 9 | "Was this you?" answers (M-6): `alert_responses` table + SECURITY DEFINER `answer_was_this_you(alert_id, answer)` limited to the alert's own customer; "No" → RED notification to ADMIN + FINANCE | Decision D-5 + website UI |
| 10 | Approval workflow (R75) for any future sensitive action: `action_requests` (preview JSON, requested_by, idempotency_key UNIQUE, status), `approve_action()` checks approver ≠ requester, same tenant, role; executes in the same transaction; audit with before/after | Only when a sensitive action is actually requested |
| 11 | Job-failure alerting (R73): `finova_cron_status()` → a notification to SUPER_ADMIN when a job failed N times in a row | — |
| 12 | `agent_raise_ticket` idempotency key (L-2) | — |
| 13 | Voice: OTP verification, call summaries, tickets (R94, R96, R97) | Only after phases 4–6 verified; OTP provider + consent text |

## 3. Decisions the owner must make (not guessed)

- **D-1 LARGE_TXN boundary.** Does exactly ₹10,00,000 alert? Today it does (`>=`). The brief says "above" (`>`).
  A one-character change in `transactions_alert_check`, plus the explanation text in `src/jobs/explainAlerts.ts`.
- **D-2 Compliance role.** Add a `COMPLIANCE_OFFICER` role to `user_role_type`? This touches the main website's
  enum, auth and RLS. Until then compliance = ADMIN.
- **D-3 Migration owner.** Recommended: this repo owns every agent/notification object, and the main repo keeps only
  website tables. Then check which `kyc_gate_check` is live:
  `SELECT pg_get_functiondef('public.kyc_gate_check(uuid,text)'::regprocedure);`
- **D-4 RAG source.** Keep direct `match_ai_chunks`, which is tenant- and role-scoped inside Postgres with no extra
  hop, or call the Railway backend? Calling Railway needs a service-to-service auth design: it must receive the
  user's JWT and enforce the same scoping.
- **D-5 "Was this you?" flow.** What happens on "No": freeze request, ticket, or call? Per R75, a freeze must go
  through approval.
- **D-6 KYC enforcement contract for the first real money/card RPC** (write it into that RPC; do not rely on the browser):
  ```sql
  -- inside e.g. public.execute_transfer(...) SECURITY DEFINER, caller = auth.uid()
  v_gate := public.kyc_gate_check(auth.uid(), 'transfer');   -- records alert + notifications
  IF NOT (v_gate->>'allowed')::boolean THEN
      RETURN jsonb_build_object('status','HELD','code','KYC01','message', v_gate->>'message');  -- no money moves
  END IF;
  -- ... perform the transfer ...
  ```
  Return instead of `RAISE` so the alert and notifications commit. If the gate itself errors, the whole call
  fails, so it fails closed.

## 4. Explicitly out of scope now

- The Maker–Checker council (later phase per the brief).
- Any change in the main website repo.
- Applying migrations, deploying to Render, pushing to GitHub.
