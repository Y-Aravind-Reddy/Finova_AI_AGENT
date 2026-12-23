# Finova — Separate Supabase Test Project Guide

Goal: run the 38 skipped database tests (`tests/db/*`) and the RLS checks against a **throwaway Supabase project** that holds no customer data. The assistant never needs, and must not be given, production credentials.

## 1. Create the test project

1. In the Supabase dashboard, create a **new** project (for example `finova-test`). Use a different organisation or name so it cannot be confused with production.
2. Use the same Postgres major version as production (Settings → Infrastructure).
3. Never copy production **data**. Copy schema only (section 3, option A).

## 2. Extensions (Database → Extensions, or SQL)

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
-- supabase_vault is installed by default on Supabase projects
```

## 3. Build the schema

### Option A — recommended: schema-only copy of production (the owner runs this)

```bash
# Run by the OWNER on their own machine. Schema only: no rows are copied.
supabase db dump --db-url "<production connection string>" --schema public -f prod_schema.sql
# Review prod_schema.sql: it must contain no INSERT/COPY of data.
psql "<TEST project connection string>" -f prod_schema.sql
```

This reproduces exactly what is live, including which `kyc_gate_check` and `secure_audit_log_handler` exist, without guessing the migration order. Then apply the two new, unapplied migrations from this repo, in order:

1. `supabase/migrations/20261223090000_rule_engine_hardening.sql`
2. `supabase/migrations/20261223100000_daily_report_alert_items.sql`

### Option B — replay from source (only if A is impossible)

Apply main repo `supabase-schema.sql`, then the main migrations, then the agents migrations in version order. **Risk:** the main repo has several variants of the same change (v5, v5_final, v5_revised …) and no documented order, so the result may not match production. Record every file you applied.

## 4. Vault and cron — keep them pointed away from production

The agents migration `20261218090000_jobs_and_cron.sql` schedules pg_cron jobs that call the URL stored in Vault.

- **Do not** store the production Render URL or the production cron secret in the test project's Vault. A test project with those values would call production jobs (emails, daily reports).
- Either leave `finova_agents_api_url` unset (the jobs then do nothing and log), or point it at a local or staging service with its own secret.
- Set `finova_super_admin_email` to a test address on a reserved domain (for example `owner@test.finova.invalid`).
- If you do not want any schedules, unschedule them in the test project with `SELECT cron.unschedule(jobname) FROM cron.job;`.

## 5. Seed data (test project only)

The DB tests **create their own data** inside a transaction and roll it back:
- random tenant ids `test_tenant_*`
- users with `@test.finova.invalid` emails, inserted into `auth.users`, with `handle_new_user` creating the profiles
- a Sam/Zoe support pair

The only seed they rely on is:

| Table | Needed rows |
|---|---|
| `exchange_rates` | INR base rows. At minimum `INR` = 1 and one foreign currency (for example `USD`) so `amount_to_inr` works. Main repo seeds already include these. |
| `alert_rules` | No seed needed. The tests insert per-tenant rules (150,000 daily amount, 1,000,000 large, and so on). |

For manual RLS checks, create **two tenants** and one user per role in each:
- tenant A and tenant B
- SUPER_ADMIN, ADMIN, FINANCE_ANALYST, SUPPORT_EXECUTIVE and CUSTOMER
- COMPLIANCE_OFFICER too, if D-2 is approved

Use the dashboard's Auth → Add user with `@test.finova.invalid` emails, then set `profiles.role`, `tenant_id` and `status`.

## 6. Environment variables (local `.env` for tests, never committed)

| Variable | Value |
|---|---|
| `TEST_DATABASE_URL` | Test project **direct** connection string (port 5432, role `postgres`). The tests insert into `auth.users` and use `SET LOCAL ROLE authenticated`, which needs this role. |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Test project values, only if you also run the service locally against it. |
| `GEMINI_API_KEY`, `RESEND_API_KEY`, Twilio vars | Leave empty for DB tests. Unit tests fake them. |

## 7. Commands

```bash
npm run lint
npm run build
npm test                                   # unit tests; DB tests skip without TEST_DATABASE_URL
TEST_DATABASE_URL="postgresql://postgres:...@db.<test-ref>.supabase.co:5432/postgres" \
  npx vitest run tests/db --no-file-parallelism
```

`--no-file-parallelism` avoids two DB test files competing for the same advisory locks and rows. Each test still runs in `BEGIN … ROLLBACK`.

**Expected:** all `tests/db/*` pass. If the `RULE_ENGINE_ERROR` test fails because no audit row exists, the main-repo `secure_audit_log_handler` is live (see the ownership report, section 2.2).

## 8. RLS test strategy

The tests switch identity inside a transaction:

```sql
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"<user uuid>","role":"authenticated"}', true);
```

For every table and role pair, check:
1. **Own tenant:** the role sees exactly the rows it should.
2. **Other tenant:** zero rows; INSERT and UPDATE are rejected.
3. **Customer:** only their own rows. No `risk_score` or threshold columns are readable (column grants).
4. **Customer cannot change** `profiles.role`, `profiles.tenant_id` or `status`.
5. **Functions:** `kyc_gate_check` for another user returns not-allowed or an error; jobs-only functions (`daily_report_stats`, `record_rule_engine_error`, `claim_notification_emails`) are **not executable** by `authenticated`.
6. **anon:** no rows from any Finova table.

Existing DB tests already cover cross-tenant alerts and notifications and customer visibility. The new tests in this audit do not add tenant-isolation checks, except the per-tenant lock check (see `FINOVA_NEXT_PHASE_PLAN.md`).

## 9. Tear-down

Delete the test project when finished, or keep it with no real data. Never reuse its keys in production.
