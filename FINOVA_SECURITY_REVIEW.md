# Finova — Security Review

Scope: this repo (agents service + its migrations), and the main website only where it touches these objects.
Reviewed 2026-12-23. No secrets are reproduced here.

## 1. Trust boundaries

| Boundary | Control | Status |
|---|---|---|
| Browser → website → `/api/agents/*` | Website proxy forwards the user's `Authorization` only; the service verifies the JWT with Supabase and loads role/tenant/status from `profiles` using the **user's** client | Verified (tests) |
| Agent → database | Every tool uses the caller's RLS client, filters by the caller's tenant (and user for customers), and drops foreign-tenant rows again in code | Verified (unit tests); RLS itself unverified at runtime |
| Agent → model | Model sees only its role's tools; the loop re-checks tool ownership; max 5 tool calls; `ask_agent` only for ADMIN/SUPER_ADMIN and one level deep | Verified (tests) |
| Model → user (customer) | Deterministic pre-refusal; post-check replaces answers containing scores, thresholds, rule codes or foreign emails | Verified (tests) |
| pg_cron → `/api/jobs/*` | `x-cron-secret`, constant-time compare, fails closed when unset; secret + URL in Vault | Verified (tests) |
| Jobs → database | Service role, only via SECURITY DEFINER functions granted to `service_role` only; build fails if the service role is used outside `src/jobs` | Verified (static test) |
| Twilio → `/api/voice/*` | Feature flag + `X-Twilio-Signature`; no account access at all; tenant from the dialled number | Verified (tests) |

## 2. Findings and status

| ID | Finding | Severity | Status after this session |
|---|---|---|---|
| C-1 | KYC not enforced at any operation boundary (browser-only check; card actions are `localStorage`; no transfer path) | Critical | **Open.** Cannot be fixed without a real operation to guard; contract in Plan D-6 |
| H-1 | Ticket auto-assign race | High | Fixed in SQL (`20261223090000`), not yet executed |
| H-2 | Same DB objects defined differently in two repos (`kyc_gate_check`, foundation) | High | **Open**; owner decision D-3 |
| H-3 | Silent rule-engine failures | High | Fixed in SQL (`RULE_ENGINE_ERROR` audit rows), not yet executed |
| M-3 | Unvalidated AI text to customers (onboarding) | Medium | Fixed + tested |
| M-4 | RAG failure handled by the model; DB error text sent to the model | Medium | Fixed + tested |
| M-9 | SUPER_ADMIN scope implicit; RLS reads not auditable | Medium | Open (document the rule; consider an audited RPC for cross-tenant views) |
| M-11 | SUPPORT_EXECUTIVE reads all tenant transactions incl. `risk_score` (main repo policy) | Medium | Open (main repo) |
| L-1 | This repo's `kyc_gate_check` accepts any profile with role SUPER_ADMIN without `is_authorized_super_admin()` | Low | Open (fix in whichever repo owns the function) |
| L-2 | `agent_raise_ticket` lacks an idempotency key | Low | Open |
| L-5 | Main repo migrations hard-code the owner's personal email in RLS policies (in git) | Low (privacy) | Open (main repo); this repo already uses Vault |
| L-6 | Tool results containing customer-written text are not marked as untrusted | Low | Open; staff agents have no write tools, which limits impact |
| L-7 | DB AI rate limiter fails open on RPC error (local limiter still applies) | Low | Accepted |

## 3. Checks that passed

- No secrets in tracked files (`.env` ignored and untracked; migrations are checked for JWTs, keys and emails by `tests/migrations.test.ts`).
- Every SECURITY DEFINER function pins `search_path = public, extensions, pg_temp` (static test over all migrations, including the two new ones).
- Every new table enables RLS; `sms_deliveries` has no policies (deny by default); app users get column-level `UPDATE` only (`is_read`, `status`, thresholds).
- No blanket `GRANT`/`REVOKE` on the schema; no `DISABLE ROW LEVEL SECURITY`; no policy uses `USING (true)`.
- Customers cannot insert `transactions`, `alerts` or `notifications`; they cannot change role or tenant through these objects.
- The AI cannot execute SQL, change `alert_rules`, approve KYC, send replies, or move money: no tool exists for any of these.
- Customer "Was this you?" and KYC texts contain no thresholds, scores, amounts or rule names.

## 4. New code in this session — self-review

- `record_rule_engine_error`: SECURITY DEFINER with pinned path, `REVOKE` from PUBLIC/anon/authenticated, nested exception handler so it cannot raise. Inputs are server-generated (function names, SQLSTATE, SQLERRM). SQLERRM may contain key values, which are visible only to roles that can read `audit_logs` in that tenant.
- Advisory lock key is `hashtext('finova_ticket_assign:' || tenant_id)`. A hash collision across tenants would only serialise unrelated inserts briefly; it cannot leak data. The lock is transaction-scoped, so it cannot leak past commit or rollback.
- `alert_items` exposes customer name and profile id to ADMIN and FINANCE_ANALYST of the same tenant only. That is the same audience and tenant as the existing `top_customers` field, and the list is restricted to the rules FINANCE_ANALYST may already read.
- The `POLICY_UNAVAILABLE` change removes database error text from model input.
