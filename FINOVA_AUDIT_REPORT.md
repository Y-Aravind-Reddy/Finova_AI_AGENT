# Finova Agents Service — Audit Report

Audit date: 2026-12-23 · Repo: `finova-agents` (this folder), branch `main` at `411b80c`
Scope: read-only audit of this repo, plus read-only inspection of the main website repo
(`finova-ai`, found at `Desktop/finova-ai---luxury-enterprise-fintech-platform (1)`) to verify
schema, RLS and execution paths. Nothing in the main website was modified. No secrets are reproduced here.

Per-requirement statuses are in `FINOVA_REQUIREMENTS_MATRIX.md`. The fix order is in `FINOVA_IMPLEMENTATION_PLAN.md`.

## 1. Baseline (commands actually run before any change)

| Command | Result |
|---|---|
| `npm run lint` (`tsc --noEmit`) | clean, 0 errors |
| `npm run build` (`tsc -p tsconfig.build.json`) | clean |
| `npm test` (vitest) | 9 files passed, 2 skipped · **190 tests passed, 31 skipped** |

The 31 skipped tests are `tests/db/alertTriggers.test.ts` and `tests/db/jobs.test.ts`. They run only when
`TEST_DATABASE_URL` points at a disposable Postgres that has the main website schema plus these migrations.
`TEST_DATABASE_URL` is empty, and this machine has no Docker, `psql` or Supabase CLI. **So no trigger, RLS
policy or SQL job function has been executed by any test.** Every database behaviour in this report is verified
by code review only, and the matrix marks it `UNVERIFIED`.

## 2. What exists (verified by reading the code)

| Area | Implementation | Evidence |
|---|---|---|
| HTTP app | Express 5, CORS allow-list, 1 MB JSON limit, JSON 404/400/413, `GET /health` without DB | `src/app.ts`, `tests/health.test.ts` |
| Auth | Bearer JWT → `auth.getUser` → `profiles` via the **user's own client**; Active only; SUPER_ADMIN only for `AUTHORIZED_SUPER_ADMIN_EMAIL` (fails closed) | `src/auth.ts`, `tests/auth.test.ts` |
| Service role | `adminClient()` used only by `src/jobs/*`; a test fails the build otherwise | `src/lib/supabase.ts`, `tests/serviceRoleIsolation.test.ts` |
| Jobs API | `/api/jobs/*` requires `x-cron-secret` (constant-time compare, fails closed when unset) | `src/routes/jobs.ts`, `tests/jobs.test.ts` |
| Agents API | `POST /api/agents/chat`, `GET /api/agents/me`; role → agent from verified profile; 10/min limiter + DB limiter; threads saved; `agent_audit` row per chat | `src/routes/agents.ts`, `tests/agents.test.ts` |
| Agents | Main (ADMIN/SUPER_ADMIN, delegates via `ask_agent`), Finance, Support, Customer; Compliance reachable only through Main | `src/agents/*` |
| Tools | Every query uses the caller's RLS client, filters `tenant_id = caller tenant`, and post-filters rows (`sameTenant`). Customer tools filter `user_id = caller`; `risk_score` never selected for customers | `src/agents/tools.ts` |
| Guardrail | Deterministic pre-check (customer asking for thresholds / other customers → refused without calling the model) and post-check (customer answer with scores/thresholds/rule codes/foreign emails → replaced) | `src/agents/guardrail.ts` |
| Tables | `alert_rules`, `alerts`, `notifications`, `onboarding_progress`, `daily_reports`, `sms_deliveries`, all with RLS and column-level grants | `supabase/migrations/20261212090000_*`, `20261218090000_*`, `20261222090000_*` |
| Rule engine | `AFTER INSERT` trigger on `transactions`: COUNT_LIMIT (> limit), AMOUNT_LIMIT (> limit, INR), BURST (≥ count in window), LARGE_TXN (**≥** limit); per-customer advisory lock; unique indexes prevent duplicates; IST day | `20261215090000_alert_triggers.sql` §2 |
| Tickets | `BEFORE INSERT` auto-assign (least open tickets), `AFTER INSERT/UPDATE` emergency keywords → RED alert + notifications; resolved → customer SUCCESS notification | same file §3 |
| KYC | `kyc_gate_check()` (records alert + notifications, returns JSON) and `assert_kyc_verified()` (raises `KYC01`) | same file §4 |
| Jobs | Email dispatch (lease + `SKIP LOCKED`, Resend `Idempotency-Key`, 4 attempts), alert explanations, RED escalation, onboarding reminders (max N, then support), daily report (SQL numbers, AI prose, numbers-only fallback), RED SMS (Twilio, off by default, hourly cap) | `src/jobs/*`, `20261218090000_jobs_and_cron.sql`, `20261222090000_red_alert_sms.sql` |
| Scheduling | pg_cron → `call_agents_job()` → pg_net with URL + secret read from Vault; 120 s timeout; dispatch every 2 min, escalation every 5 min, reminders hourly, report 03:30 UTC (09:00 IST) | `20261218090000_jobs_and_cron.sql` §8 |
| Voice | Twilio webhooks behind `VOICE_AGENT_ENABLED` + signature check; **policy answers only** from documents marked `voice_public`; account questions, emergencies and angry callers → transfer | `src/voice/*`, `src/routes/voice.ts`, `tests/voice.test.ts` |
| Website (main repo) | `/api/agents/*` proxy forwarding `Authorization`; NotificationBell + NotificationsPage on Realtime; AdminAlertsPage, AdminAlertRulesPage, FinanceAlertsPanel, Agent mode; `onboardingProgress` service; `kycGate.ts` | main repo `server.ts:1028`, `src/components/**`, `src/services/**` |

Overall the codebase is careful. It applies the CLAUDE.md rules consistently: `SECURITY DEFINER` with a pinned
`search_path`, `REVOKE` before `GRANT`, an audit row for every write, leases for every job, and fixed customer wording.

## 3. Findings

Severity: **Critical** = a stated security requirement is not enforced. **High** = wrong or unsafe behaviour
under realistic conditions. **Medium** = gap in a stated requirement. **Low** = hardening.

### Critical

**C-1. KYC is not enforced at any authoritative boundary.** (Requirement: Compliance, KYC hold enforcement.)
- `assert_kyc_verified()` and `kyc_gate_check()` exist, but **no database operation calls them**.
- In the main website, `checkKycGate()` is called only from the browser (`src/components/CustomerCardsView.tsx:90`)
  before card actions. Those card actions only change React state and `localStorage`. They never reach the database.
- No transfer or payment execution path exists in either repo. Authenticated users have only `SELECT` on
  `transactions` (main repo `20261125_*:89-91`), so customers cannot create transactions at all.
- Today the KYC "hold" is therefore a UI message. A real transfer or card RPC added later would not be gated
  unless it calls the gate itself.
- **This cannot be fixed safely here**: there is no transfer or card operation to put the guard in, and inventing
  one would be guessing at banking behaviour. See Plan §3 for the exact contract a future transfer RPC must follow.

### High

**H-1. Ticket auto-assignment is not concurrency-safe.** `support_tickets_auto_assign()` reads open-ticket
counts with no lock. Two tickets inserted at the same moment both see the same counts and both go to the same
executive. Fix: a per-tenant transaction advisory lock before the count. → **Fixed in Phase 1.**

**H-2. Two repos define the same database objects differently.**
- The main website has its own `20261218090000_kyc_gate_check.sql`. Its `kyc_gate_check` only allows self-checks,
  inserts directly, and has different notification text. Its own `20261212090000_alerts_notifications_foundation.sql`
  is an older copy with the owner email hard-coded in the policies.
- Whichever repo's SQL ran last defines production behaviour. Which version is live is **UNVERIFIED**.
- Not fixed in code. It needs an ownership decision (Plan §3, D-3).

**H-3. Rule-engine failures leave no durable trace.** Every trigger wraps its body in
`EXCEPTION WHEN OTHERS THEN RAISE WARNING`. This is correct in that a bug never blocks a customer transaction.
But a failed rule check silently drops the alert, and the WARNING exists only in Postgres logs. A bank would
never know a LARGE_TXN alert was missed. Fix: also write a `RULE_ENGINE_ERROR` audit row from the handler,
which can be monitored. → **Fixed in Phase 1.**

### Medium

**M-1. Daily report lacks per-alert lines.** The requirement asks for severity, transaction ref, customer ref,
reason and investigation status. `daily_report_stats()` returns counts, the top 10 customers, and the first 10
**open RED** items only. The AI may also restate numbers, and nothing checks them. → **Fixed in Phase 2**: SQL
returns per-alert items, and a deterministic item list is appended to the AI summary.

**M-2. LARGE_TXN boundary.** The code fires at `amount_inr >= large_txn_inr`; the requirement wording says
"above". Daily count and amount correctly use `>`. Needs an owner decision (D-1); not changed.

**M-3. Customer-facing AI text is not validated.** The onboarding reminder sends Gemini output to customers
(in-app + email) with only a length clip. Chat answers are guarded; this path is not. → **Fixed in Phase 3.**

**M-4. RAG-unavailable fallback is left to the model.** When `search_policy` fails, the model receives a raw
error string and decides what to say. → **Fixed in Phase 3** with a deterministic instruction and a fallback
answer when the model returns nothing.

**M-5. Audit trail for support is partial.** Auto-assignment, alert acknowledgement and escalation are audited.
Ticket status changes (resolution) and manual reassignment are not audited by these triggers. → **Fixed in Phase 1**
(the `AFTER UPDATE` trigger writes `TICKET_STATUS_CHANGED` / `TICKET_REASSIGNED`).

**M-6. "Was this you?" has no answer path.** The customer receives the question, but there is no way to reply
yes or no, and nothing records the answer. Needs product design plus website UI (Plan §3, D-5).

**M-7. Team notifications share one read flag.** For role broadcasts (`recipient_role`), one staff member marking
a notification read marks it read for the whole team. Needs a per-user read table plus a website change (Plan, later phase).

**M-8. No compliance / KYC-officer role.** The schema has five roles. The Compliance Agent is reachable only by
ADMIN through `ask_agent`, and "compliance officer" notifications go to the ADMIN role. Needs a role decision (D-2).

**M-9. SUPER_ADMIN scope is implicit.** SUPER_ADMIN is identity-checked (env + Vault, fail-closed) and routed to
the Main Agent. However, every tool filters by the SUPER_ADMIN's own `tenant_id`, so cross-bank access through
the agent is effectively none. That is safe, but it is not written down as a rule. RLS lets a verified SUPER_ADMIN
read all alerts, and those reads are not audited (Postgres cannot audit SELECT through RLS).

**M-10. New tenants get no `alert_rules` row.** `get_effective_alert_rules()` falls back to SQL constants equal
to the spec defaults. So "no hard-coded thresholds" holds only for tenants created before the seed ran.

**M-11. SUPPORT_EXECUTIVE can read every transaction in its tenant, including `risk_score`.** This is the main
repo policy `staff_tenant_transactions_select`. The requirement says support should access only "permitted
support data". Main-repo change; not made here.

### Low

- **L-1.** `kyc_gate_check` (this repo's version) lets `SUPER_ADMIN` call it without `is_authorized_super_admin()`.
  The impact is low: the worst case is that it writes an alert or notification. Left alone because of H-2;
  fix it in whichever repo becomes the owner.
- **L-2.** `agent_raise_ticket` has no idempotency key. A client retry creates a second ticket (capped at 5 per day per customer).
- **L-3.** RED escalation runs every 5 minutes, so the "15 minutes" is 15–20 minutes in practice. That is documented, not changed.
- **L-4.** AMOUNT_LIMIT re-sums the customer's day and converts currency per row on every insert. This is fine at
  normal volumes; at hundreds of transactions per customer per day it would be worth a running total.
- **L-5.** The main repo migrations contain the owner's personal email hard-coded in RLS policies (in git). This repo
  moved it to Vault in `20261221090000`. Recommend the same in the main repo.
- **L-6.** Tool results (ticket descriptions written by customers) reach staff agents unmarked. Staff agents have
  no write tools, so injection can only produce misleading text, not actions.
- **L-7.** The DB-level AI rate limiter fails open if the RPC errors. The in-process limiter still applies.

## 4. Things verified as correct (not just present)

- Role and tenant never come from the body: `tests/auth.test.ts` "takes role and tenant from profiles, ignoring
  the request body", and `tests/agents.test.ts` "role in the request body is ignored".
- `match_ai_chunks` (main repo `20261133_*`) is `SECURITY DEFINER` and filters by the caller's tenant **and**
  `allowed_roles` via `auth.uid()`. Policy search cannot cross banks.
- Customers cannot insert `transactions`, so `created_at` (which the burst and day windows use) is set only by
  trusted writers.
- The email dispatcher never double-sends on retry: one email per recipient with
  `Idempotency-Key = finova-notification-<id>-<email>`, plus a 5-minute lease and `SKIP LOCKED` (unit-tested; SQL side unverified).
- Customer "Was this you?" text contains no rule, threshold or amount (`tests/migrations.test.ts`).
- Staff agents have no write tools. `draft_reply` only loads the ticket, and nothing sends a reply.
- No tool writes `alert_rules`, `kyc_records` or `alerts`. The AI cannot change limits or approve KYC.
- `.env` is git-ignored and not tracked (`git ls-files`).

## 5. Operational notes (Render)

- On the free plan the service sleeps after 15 minutes idle; waking takes about 1 minute. The 2-minute cron keeps
  it awake (~744 of 750 free hours/month). This is documented in `docs/DEPLOY_RENDER.md`.
- **Free Render cannot guarantee delivery timing.** A restart or wake-up delay can push an escalation or email by
  minutes. Rules and in-app notifications are unaffected because they run in Postgres.
- Monitoring today consists of structured logs plus `finova_cron_status()`. Nothing alerts anyone when a job keeps failing.
