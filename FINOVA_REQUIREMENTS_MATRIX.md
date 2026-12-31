# Finova — Requirements Matrix

Each requirement from the audit brief appears once; overlapping wording across sections is merged into one row.
Percentages in the summary are computed from these rows, not from files.

**Status legend**

| Status | Meaning in this matrix |
|---|---|
| PASS | Implemented, and verified by a test executed in this audit **or** by direct inspection of a static property (grant, column default, wiring, absence of a write path) |
| PARTIAL | Implemented, but part of the requirement is missing or differs |
| MISSING | Not implemented |
| UNSAFE | Implemented with a security or reliability defect |
| UNVERIFIED | Implemented (code-reviewed), but correctness depends on runtime database behaviour that **no executed test covered**. `tests/db/*` cover most of these but were skipped (no `TEST_DATABASE_URL`) |

`Baseline` = state at commit `411b80c`. `Now` = state at `main` `defb6ba` (final verification 2026-12-24, see `FINOVA_FINAL_COMPLETION_REPORT.md`).

## Main Agent

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R01 | Main Agent only for ADMIN and SUPER_ADMIN | PASS | PASS | `src/agents/router.ts` `agentForRole`; `tests/agents.test.ts` router + `GET /me` |
| R02 | Coordinates / requests info from specialist agents | PASS | PASS | `ask_agent` tool, `runAgent` depth limit, `AGENT_ROLES` check; test "main agent can ask a specialist" |
| R03 | Receives all RED alerts and escalations | UNVERIFIED | UNVERIFIED | `transactions_alert_check` + `support_ticket_events` notify role ADMIN on RED; `escalate_red_alerts`; DB tests skipped |
| R04 | ADMIN sees only own bank (agent layer) | PASS | PASS | every tool `.eq('tenant_id', ctx.auth.tenantId)` + `sameTenant()`; tests "list_alerts is tenant-scoped", "sameTenant drops rows" |
| R05 | SUPER_ADMIN access follows explicit rules | PARTIAL | PARTIAL | identity fail-closed (`src/auth.ts`, `is_authorized_super_admin()`); agent scope = own tenant only, implicitly; rule not documented as policy (Audit M-9) |
| R06 | Role / tenant / ids never taken from user or LLM | PASS | PASS | `src/auth.ts`; tests "takes role and tenant from profiles, ignoring the request body", "role in the request body is ignored" |

## Finance Agent and rules

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R07 | > 20 transactions/day → alert | UNVERIFIED | UNVERIFIED | `v_count > r.max_txn_count_per_day` (`20261215090000` §2); DB test "21st … 22nd no duplicate" skipped |
| R08 | Daily amount above bank limit → alert | UNVERIFIED | UNVERIFIED | `v_sum_inr > r.max_amount_per_day_inr`, INR via `exchange_rates` |
| R09 | ≥ 5 transactions within 60 s → RED | UNVERIFIED | UNVERIFIED | window `(created_at-60s, created_at]`, one BURST per window |
| R10 | Single transaction above large limit → RED | PARTIAL | UNVERIFIED | D-1 approved 2026-12-23: `>` in `20261223090000`; boundary DB test written, not run |
| R11 | Defaults 20 / ₹2,00,000 / 5 in 60 s / ₹10,00,000 | PASS | PASS | `alert_rules` column defaults + `get_effective_alert_rules` fallback |
| R12 | Limits configurable per bank | PASS | PASS | one `alert_rules` row per tenant; ADMIN column-level `UPDATE` grant; rule reads tenant row |
| R13 | No hard-coded production thresholds | PARTIAL | PARTIAL | tenants created after the seed fall back to SQL constants (Audit M-10) |
| R14 | No duplicate alerts for the same event | UNVERIFIED | UNVERIFIED | partial unique indexes + per-customer advisory lock + `ON CONFLICT DO NOTHING` |
| R15 | Gemini explains alert reasons | PASS | PASS | `src/jobs/explainAlerts.ts`; tests "explains from details only" |
| R16 | Gemini never decides whether a threshold was crossed | PASS | PASS | rules are SQL; AI only sees already-raised alerts |
| R17 | Email bank and customer when rules fire | UNVERIFIED | UNVERIFIED | trigger creates PENDING notifications (DB, skipped); dispatcher emails them (unit-tested) |
| R18 | Daily report at 9 AM IST | PASS | PASS | cron `30 3 * * *` UTC; `istDate(-1)`; test "defaults to yesterday in India time" |
| R19 | Report sent to ADMIN and finance team | UNVERIFIED | UNVERIFIED | `store_daily_report` notifies ADMIN + FINANCE_ANALYST roles; DB test skipped |
| R20 | Report has severity, txn ref, customer ref, reason, investigation status | PARTIAL | UNVERIFIED | Phase 2: `alert_items` in `daily_report_stats` + deterministic item list (TS unit-tested; SQL not executed) |
| R21 | Never expose one customer's data to another | PASS | PASS | customer tools filter `user_id = caller`; guardrail tests |

## Support Agent

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R22 | Auto-assign to least-busy executive in same tenant | UNVERIFIED | UNVERIFIED | `support_tickets_auto_assign` |
| R23 | Assignment is concurrency-safe | UNSAFE | UNVERIFIED | Phase 1: per-tenant `pg_advisory_xact_lock` (`20261223090000`); concurrency DB test written, not run |
| R24 | RED for fraud, stolen card, account blocked, money debited not received | UNVERIFIED | UNVERIFIED | keyword list covers all four (`fraud`, `stolen`, `blocked`, `money debited`, `not received`) + Urgent/Critical |
| R25 | Other tickets → normal notification | UNVERIFIED | UNVERIFIED | NORMAL to SUPPORT_EXECUTIVE role |
| R26 | RED escalated to ADMIN if not acknowledged in 15 min | UNVERIFIED | UNVERIFIED | `escalate_red_alerts`; cron every 5 min → 15–20 min in practice |
| R27 | Draft replies with Gemini | PASS | PASS | `draft_reply` tool; test |
| R28 | Replies never sent without approval | PASS | PASS | no tool or route sends a reply (inspected) |
| R29 | Audit assignment, acknowledgement, escalation, resolution | PARTIAL | UNVERIFIED | Phase 1 adds `TICKET_STATUS_CHANGED` / `TICKET_REASSIGNED`; DB test written, not run |

## Customer Agent

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R30 | Notify customer when ticket closed | UNVERIFIED | UNVERIFIED | `support_ticket_events` UPDATE → SUCCESS notification |
| R31 | Onboarding reminder 24 h after unfinished signup | UNVERIFIED | UNVERIFIED | `onboarding_reminder_candidates` / `record_onboarding_reminder` |
| R32 | At most three reminders | UNVERIFIED | UNVERIFIED | `reminders_sent < max_onboarding_reminders` re-checked atomically |
| R33 | After the 3rd reminder, notify support | UNVERIFIED | UNVERIFIED | `notify_stalled_onboarding` (24 h after last reminder, once) |
| R34 | Ask "Was this you?" on unusual activity | PARTIAL | PARTIAL | question sent; no answer capture (Audit M-6, D-5) |
| R35 | Answers only from own account/ticket/KYC/policy | PASS | PASS | `my_*` tools; tests "own rows only" |
| R36 | Tenant isolation for customers | PASS | PASS | tenant + user filters + `sameTenant` |
| R37 | Never reveal another customer's data | PASS | PASS | guardrail pre/post checks; tests |

## Compliance Agent / KYC

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R38 | Accessible to authorised KYC / compliance personnel | PARTIAL | PARTIAL | ADMIN directly (chat `agent: "compliance"`) or via `ask_agent`; no separate role (D-2 on hold) |
| R39 | Transfers, card ops, large payments blocked without KYC | MISSING | MISSING | no server-side operation exists to guard; browser-only check (Audit C-1) |
| R40 | Enforcement is database-side, not AI | PARTIAL | PARTIAL | `assert_kyc_verified` / `kyc_gate_check` exist; not wired to any operation |
| R41 | Customer told to upload documents | UNVERIFIED | UNVERIFIED | `kyc_gate_check` notification |
| R42 | Compliance officer notified | PARTIAL | PARTIAL | goes to ADMIN role (no compliance role) |
| R43 | Hold reason + audit event recorded | UNVERIFIED | UNVERIFIED | alert `details.action` + `KYC_GATE_HELD` audit |
| R44 | No Gemini auto-approval; KYC workflow not bypassed | PASS | PASS | no tool writes `kyc_records`; Compliance Agent read-only |

## Database and isolation

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R45 | `alert_rules`, `alerts`, `notifications`, `onboarding_progress` exist with tenant association | PASS | PASS | `tenant_id NOT NULL REFERENCES tenant_workspaces` |
| R46 | Every new table has RLS + policies in the same migration | PASS | PASS | all six new tables `ENABLE ROW LEVEL SECURITY`; `sms_deliveries` deliberately has no policies (deny all) |
| R47 | RLS enforces tenant boundaries (new tables) | UNVERIFIED | UNVERIFIED | policies reviewed; DB test "tenant A staff cannot see tenant B" skipped |
| R48 | CUSTOMER only own records | UNVERIFIED | UNVERIFIED | notifications / onboarding policies; customers have no alerts policy |
| R49 | FINANCE_ANALYST only permitted finance data | UNVERIFIED | UNVERIFIED | alerts policy limits to transaction rules |
| R50 | SUPPORT_EXECUTIVE only permitted support data | PARTIAL | PARTIAL | can read all tenant transactions incl. `risk_score` (main repo policy, Audit M-11) |
| R51 | SUPER_ADMIN access controlled and audited | PARTIAL | PARTIAL | Vault email check, fail-closed; RLS reads not auditable |
| R52 | Service role never in browser or user routes | PASS | PASS | `tests/serviceRoleIsolation.test.ts` |
| R53 | One source of truth for shared DB objects | UNSAFE | UNSAFE | D-3 approved 2026-12-23 (main repo owns migrations) but not yet carried out; duplicates and version collisions remain |
| R54 | Indexes for rule and job queries | PASS | PASS | `idx_transactions_user_created_at`, `idx_support_tickets_tenant_exec_status`, partial queue indexes |

## Rule engine

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R55 | Transaction rules concurrency-safe | UNVERIFIED | UNVERIFIED | per-customer advisory lock |
| R56 | Correct IST day boundaries | PASS | PASS | `Asia/Kolkata` in SQL; `istDate` unit-tested |
| R57 | Deterministic emergency classification | PASS | PASS | fixed keyword list, no AI |
| R58 | Rule failures never block business and are traceable | PARTIAL | UNVERIFIED | Phase 1 writes `RULE_ENGINE_ERROR` audit rows from every handler (static test passes; not executed on DB) |
| R59 | Efficient at large transaction volumes | PARTIAL | PARTIAL | per-insert day re-sum (Audit L-4) |

## Notifications

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R60 | Notifications table + Realtime | PASS | PASS | publication (main repo publishes a column list without email fields) |
| R61 | Read / unread status per recipient | PARTIAL | PARTIAL | team rows share one `is_read` (Audit M-7) |
| R62 | RED / ORANGE / NORMAL severities | PASS | PASS | CHECK constraint (+ SUCCESS) |
| R63 | Tenant + recipient isolation | UNVERIFIED | UNVERIFIED | policy reviewed; DB test skipped |
| R64 | Email via Resend for customer, bank, escalation, KYC, reports | PASS | PASS | one dispatcher for every notification; `tests/jobs.test.ts` |
| R65 | SMS behind a provider interface, env documented, not claimed live | PASS | PASS | `src/lib/sms.ts` (Twilio), off by default, no credentials configured; **not operational** |
| R66 | Idempotent with retry + error tracking | PASS | PASS | Idempotency-Key, attempts, `email_error`; unit tests |

## Scheduling and Render

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R67 | `GET /health` | PASS | PASS | `tests/health.test.ts`; 2026-12-24 runtime: built server started, `GET /health` → 200 `{"status":"ok"}` |
| R68 | Job endpoints require secret | PASS | PASS | 401 on missing/wrong/unset secret; tests; 2026-12-24 runtime: no secret → 401 |
| R69 | Job locking (no overlapping work) | UNVERIFIED | UNVERIFIED | leases + `SKIP LOCKED` in SQL; DB tests skipped |
| R70 | Retry and failure handling | PASS | PASS | isolated sub-jobs, 502 without stack; tests |
| R71 | pg_cron every 2 min, URL + secret from Vault | PASS | PASS | `call_agents_job`; static migration tests |
| R72 | Scheduler secret never in frontend | PASS | PASS | Vault + Render env only |
| R73 | Logs and monitoring | PARTIAL | PARTIAL | JSON logs + `finova_cron_status()`; no alerting on repeated failure |
| R74 | Render plan limits documented | PASS | PASS | `docs/DEPLOY_RENDER.md` |

## Security and approval workflow

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R75 | PREVIEW → APPROVAL → ACTION → AUDIT for sensitive actions | MISSING | MISSING | no sensitive action exists yet (nothing to approve); build before any such action |
| R76 | Permissions checked server-side, tenant-scoped | PASS | PASS | auth + RLS client + tool filters |
| R77 | Idempotency keys on actions | PARTIAL | PARTIAL | emails yes; `agent_raise_ticket` no (Audit L-2) |
| R78 | No automatic freeze / transfer / KYC approval | PASS | PASS | no such code path |
| R79 | CORS only `ALLOWED_ORIGINS` | PASS | PASS | tests; 2026-12-24 runtime: foreign `Origin` gets no `Access-Control-Allow-Origin` |
| R80 | `.env` never committed | PASS | PASS | `.gitignore`; not tracked |

## Gemini and RAG

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R81 | Gemini never decides authorisation, limits, KYC; no model SQL | PASS | PASS | no tool can do these |
| R82 | Retrieved docs / user input treated as untrusted | PARTIAL | PARTIAL | prompt rule + read-only staff tools; tool output not delimited (Audit L-6) |
| R83 | Cite policy sources | PASS | PASS | `sources[]` from `search_policy` |
| R84 | Fallback when RAG unavailable | PARTIAL | PASS | Phase 3: deterministic unavailable message + empty-answer fallback; unit tests |
| R85 | Validate model output before use | PARTIAL | PARTIAL | customer-facing: chat guardrail + Phase 3 onboarding validator; report facts now deterministic (Phase 2). Staff-facing alert explanations / report summary are only length-clipped |
| R86 | Use the Railway RAG backend | PARTIAL | PARTIAL | uses `match_ai_chunks` directly (same data, tenant + role scoped); decision D-4 |

## API and website integration

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R87 | Authenticated agent chat API | PASS | PASS | `POST /api/agents/chat` |
| R88 | APIs for alerts, assignment, notifications, holds, coordination | PARTIAL | PARTIAL | website reads these tables directly under RLS; service exposes chat + me only |
| R89 | Website proxies `/api/agents/*` with the user's token | PASS | PASS | main repo `server.ts:1028` |
| R90 | Notification bell on authorised notifications | PASS | PASS | main repo `NotificationBell.tsx` (Realtime, RLS) |
| R91 | Agent mode and alert pages integrated | PASS | PASS | main repo `FinovaAiAssistantPage`, `AdminAlertsPage`, `AdminAlertRulesPage`, `FinanceAlertsPanel` |
| R92 | End-to-end verified on deployed services | UNVERIFIED | UNVERIFIED | not exercised in this audit |

## Voice Agent (last phase)

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R93 | Policy answers via RAG | PARTIAL | PARTIAL | `voice_search_public_policy` (documents an ADMIN marked public), not Railway |
| R94 | OTP before account information | MISSING | UNVERIFIED | built 2026-12-31: `voice_start_otp` / `voice_verify_otp` (`20261231090000`, not applied yet); tests pass locally |
| R95 | Human transfer for emergency / angry / low confidence | PASS | PASS | `tests/voice.test.ts` |
| R96 | Save call summaries | MISSING | UNVERIFIED | built 2026-12-31: `voice_finish_call` writes `voice_calls.summary` (not applied yet) |
| R97 | Create support tickets when needed | MISSING | UNVERIFIED | built 2026-12-31: ticket for emergencies and unanswered transfers (not applied yet) |
| R98 | No account data before verification | PASS | PASS | voice path has no account access at all |

## Deployment readiness and tooling (added 2026-12-24)

| ID | Requirement | Baseline | Now | Evidence / notes |
|---|---|---|---|---|
| R99 | Environment variables documented | — | PARTIAL | `.env.example` lacks `SMS_ENABLED`, `TWILIO_SMS_FROM`, `LOG_LEVEL` (used in `src/`); the SMS pair is documented in README and `docs/DEPLOY_RENDER.md` |
| R100 | Render deployment configuration ready | — | PASS | `render.yaml`: `npm ci --include=dev && npm run build`, `npm start`, `healthCheckPath: /health`, secrets `sync: false`; build and start verified locally. Note `autoDeploy: true` |
| R101 | Static analysis: type check and ESLint | — | PARTIAL | `tsc --noEmit` (strict) passes; ESLint is not installed or configured |

## Summary (98 requirements at baseline, 101 now)

| Status | Baseline | % | Now | % |
|---|---|---|---|---|
| PASS | 45 | 45.9% | 47 | 46.5% |
| PARTIAL | 22 | 22.4% | 19 | 18.8% |
| MISSING | 5 | 5.1% | 5 | 5.0% |
| UNSAFE | 2 | 2.0% | 1 | 1.0% |
| UNVERIFIED | 24 | 24.5% | 29 | 28.7% |

Moving rows from PARTIAL/UNSAFE to UNVERIFIED is deliberate. Those fixes are SQL that this machine cannot
execute, so they are not counted as PASS until `tests/db/*` runs against a test database.
