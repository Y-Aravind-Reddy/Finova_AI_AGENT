# Finova — Next Phase Plan

Date: 2026-12-23. This continues `FINOVA_IMPLEMENTATION_PLAN.md`, where phases 1–3 are done. Nothing has been applied to any database, deployed or pushed.

## 1. Review of the 7 new DB tests (written in phase 1–3, not yet run)

All 7 run inside `BEGIN … ROLLBACK`, use random `test_tenant_*` ids and `@test.finova.invalid` users, and **skip** without `TEST_DATABASE_URL`. They have never been executed.

| # | File / test | What it verifies | Assertions correct? | Notes |
|---|---|---|---|---|
| 1 | alertTriggers: amount boundary | ₹150,000 + ₹50,000 = ₹200,000 at a 200k limit → no alert; +₹1 → `AMOUNT_LIMIT` | Yes. Matches `>` in the trigger. | — |
| 2 | alertTriggers: large boundary | exactly 1,000,000 → none; 1,000,000.01 → `LARGE_TXN` | Yes | Flipped after D-1 was approved (2026-12-23). |
| 3 | alertTriggers: least-busy | With Sam and Zoe, 4 tickets split 2/2 | Yes | Deterministic: the trigger orders by open count, then `profiles.created_at`, then id. |
| 4 | alertTriggers: assignment lock | **Hardened in this phase**, see below | Yes | Was timing-based; now deterministic. |
| 5 | alertTriggers: status/reassign audit | `TICKET_STATUS_CHANGED` target contains `Open -> In Progress`; `TICKET_REASSIGNED` written | Yes | — |
| 6 | alertTriggers: RULE_ENGINE_ERROR | Replaces `amount_to_inr` with a failing version inside the test transaction; the transaction is still inserted, no alerts, one audit row | Yes | The `CREATE OR REPLACE` is rolled back with the test. It also detects which `secure_audit_log_handler` is live: the main version would drop the no-session row and the test fails. |
| 7 | jobs: alert_items | RED first; ticket and KYC alerts excluded; total = 2; customer name and ref | Yes | Uses the fixed ticket id `TCK-J-1`. This is safe (rolled back), but a random id would be cleaner. |

**Tenant isolation:** the 7 new tests do not test it themselves, except the hardened lock test, which now proves the lock is **per tenant**. Cross-tenant RLS is covered by the earlier DB tests (alerts and notifications visibility).

**Concurrency:** test 4 is the only concurrency test. It proves serialisation through the advisory lock, not the full outcome of two concurrent commits.

**Isolation smells (pre-existing, rolled back):**
- `tests/db/jobs.test.ts` `beforeEach` runs a global `UPDATE notifications SET email_status='SENT'`.
- Vitest runs test files in parallel. Use `--no-file-parallelism` for `tests/db`.

### Change made in this phase: lock test hardened

`tests/db/alertTriggers.test.ts`, "ticket assignment takes a per-tenant lock …":

- **Before:** it held the tenant lock in a second session, waited 500 ms and asserted the insert had not finished. On a slow database this could pass for the wrong reason, and it did not show the lock was per tenant.
- **Now:**
  1. With tenant **B's** lock held, a tenant **A** ticket insert must finish (within 5 s). This proves the lock is per tenant, not global.
  2. With tenant **A's** lock held, a tenant A insert is started. The test polls `pg_locks` until **this test's backend** shows an ungranted advisory lock (up to 5 s). This is deterministic and does not rely on timing.
  3. After ROLLBACK of the other session, the insert finishes (with a 5 s timeout, so a hang fails instead of freezing the run).
- The second session only takes locks and rolls back. It writes nothing.

## 2. Ordered plan

| Phase | Work | Blocked by | Who |
|---|---|---|---|
| 4 | Create the test Supabase project; schema-only copy; apply the two new migrations; run `tests/db` | Owner creates the project (`FINOVA_TEST_ENVIRONMENT_GUIDE.md`) | Owner, then assistant |
| 5 | Record which `kyc_gate_check`, `secure_audit_log_handler`, super-admin policies and Realtime publication are live | Phase 4 | Owner runs the read-only queries |
| 6 | D-3 consolidation (**approved**: main repo owns migrations): renumber colliding versions, write one reconciliation migration, test in the test project | phase 5 | Assistant drafts, owner applies |
| 7 | D-1 boundary change — **done in code 2026-12-23**; ships with the proposal migration `20261223090000` | Phase 4 to run the DB test | — |
| 8 | D-5 "Was this you?" function, tests and the customer screen spec | D-5 approval plus the owner's answers (case table, where it is asked) | Assistant (SQL/tests), main repo for the UI |
| 9 | D-4 Railway policy source behind a flag, with timeout and fallback | D-4 approval; Railway Volume confirmed | Assistant |
| 10 | D-2 COMPLIANCE_OFFICER: enum, policies, agents, Railway, website | D-2 approval, phase 6 | Cross-repo |
| 11 | KYC enforcement at the first money-moving RPC (`FINOVA_KYC_ENFORCEMENT_DESIGN.md`) | A product decision on the first transfer/payment feature | Cross-repo |
| 12 | Full RLS test matrix (all roles × tables × two tenants) | Phase 4 | Assistant |
| 13 | Production rollout checklist re-run (`FINOVA_DEPLOYMENT_CHECKLIST.md`) | All the above | Owner |

## 3. Not doing without explicit approval

Auto-freezing accounts, reversals, KYC approval, card blocking, applying any migration to production, deploying, pushing to GitHub, editing the main website repo.
