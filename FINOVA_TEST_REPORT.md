# Finova — Test Report

Run on 2026-12-23, Windows 11, Node 22, in this repo. Commands and results are as observed, not summarised from memory.

## 1. Commands and results

| Command | Before (commit `411b80c`) | After (this session) |
|---|---|---|
| `npm run lint` | exit 0 | exit 0 |
| `npm run build` | exit 0 | exit 0 |
| `npm test` | 9 files passed, 2 skipped · 190 passed, 31 skipped | 9 files passed, 2 skipped · **225 passed, 38 skipped, 0 failed** |

```
 Test Files  9 passed | 2 skipped (11)
      Tests  225 passed | 38 skipped (263)
```

**Skipped = not run.** The 38 skipped tests are `tests/db/alertTriggers.test.ts` and `tests/db/jobs.test.ts`.
They need `TEST_DATABASE_URL`: a disposable Supabase test project or local `supabase start` with the main
website schema and every migration in `supabase/migrations/` applied. This machine has no Docker, `psql` or
Supabase CLI, and the variable is empty. **No SQL in this repo, old or new, was executed in this audit.**

There is no separate linter (ESLint); "lint" in this project is `tsc --noEmit`. There are no integration tests
against deployed services.

## 2. Coverage of the brief's test list (§11)

| Required test | Unit / static (executed) | Database (written, **not run**) |
|---|---|---|
| Each role's access restrictions | router, tool map, guardrail, `/me`, auth role tests | RLS per role on alerts |
| Cross-tenant access denial | `list_alerts is tenant-scoped`, `sameTenant drops rows` | `tenant A staff cannot see tenant B` |
| Customer-to-customer denial | `my_transactions own rows only`, `my_tickets never returns another customer ticket` | `customer cannot read another customer's notifications` |
| Finance thresholds | — | count, burst, large, FX conversion |
| Exactly 20 vs > 20 | — | `21st … exactly one; 22nd no duplicate` |
| Daily amount boundaries | — | **new**: exactly ₹2,00,000 → none; +₹1 → alert |
| 5 transactions within 60 s | — | `5 in 60 s -> one BURST RED` |
| Large single transaction | — | existing + **new** boundary (pins current `>=`, decision D-1) |
| Duplicate event prevention | — | 22nd txn, 6th burst txn, KYC same day |
| Least-busy assignment | — | **new**: 4 tickets over 2 executives → 2/2 |
| Concurrent assignment | static: lock taken before counting | **new**: second session holds the tenant lock → insert blocks until release (no data committed) |
| RED escalation after 15 min | job wrapper | `open > 15 min -> one ADMIN notification, once` |
| Three-reminder maximum | job flow, fallback text, **new** validator | `25 h -> 1 reminder; after max -> support once` |
| KYC hold enforcement | static: gate functions exist | gate returns KYC01 + 2 notifications; **boundary enforcement cannot be tested: no operation exists (C-1)** |
| Unauthorized approval denial | **not possible: no approval workflow exists (R75)** | — |
| Notification recipient isolation | — | customer/role/tenant isolation tests |
| Scheduler authentication | missing / wrong / unset secret → 401; user token not accepted | job functions not callable by a logged-in user |
| Email retry + idempotency | idempotency key per recipient, FAILED retried, run twice sends once | claim twice, lease + max attempts |
| RAG failure fallback | **new**: embedding/RPC failure → fixed instruction; empty answer → fixed message | — |
| Rule failure does not block (new) | static: every handler records `RULE_ENGINE_ERROR` | **new**: broken FX function → txn still inserted, error audited |
| Status / reassignment audit (new) | static | **new** |
| Daily report items (new) | line format, budget, RED first, old-DB fallback | **new**: RED first, ticket/KYC excluded |

## 3. How to run the skipped tests

1. Create a separate Supabase project for tests. **Never the production project.**
2. Build the schema as in `FINOVA_TEST_ENVIRONMENT_GUIDE.md` (schema-only copy, then the two new migrations).
3. `TEST_DATABASE_URL=postgresql://postgres:<pw>@db.<ref>.supabase.co:5432/postgres npm test`

Each DB test runs inside `BEGIN … ROLLBACK`. The concurrency test opens a second connection that only takes an
advisory lock and rolls back, so nothing is committed.

## Update 2026-12-23 (D-1 approved)

Actual output: lint exit 0, build exit 0, **226 passed, 38 skipped, 0 failed** (264).
- +1 static test: LARGE_TXN uses `>` and not `>=`.
- DB large-boundary test now expects exactly 1,000,000 → no alert and 1,000,000.01 → alert (not run).
- DB lock test rewritten to be deterministic and to check the lock is per tenant (not run).
- Mutation check: putting `>=` back makes 2 static tests fail; file restored.
