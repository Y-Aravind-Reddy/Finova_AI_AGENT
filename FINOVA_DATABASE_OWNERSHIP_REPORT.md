# Finova — Database Ownership Conflict Report

Date: 2026-12-23. Method: a static comparison of the SQL files in both repos. The main website repo was **read only and not modified**. Production was **not** contacted.

**Which definition is live in production is UNVERIFIED.** It can only be read from the database (see "How to confirm what is live"). Nothing here was applied.

- Agents repo: `supabase/migrations/` (10 files, 14-digit versions).
- Main repo: `supabase/migrations/` has 48 files, mostly 8-digit versions, with several variants of one change (`v5`, `v5_final`, `v5_revised`, `v5_final_revised`, `reconciliation_v5`) and no documented order. It also has the base schema `supabase-schema.sql`.

## 1. Migration version collisions (blocking)

Supabase CLI records migrations by **version number** in `supabase_migrations.schema_migrations`. Two different files with one version means the second is treated as already applied.

| Version | Agents repo file | Main repo file | Same content? |
|---|---|---|---|
| 20261212090000 | alerts_notifications_foundation | alerts_notifications_foundation | **No.** The super-admin policies differ (see 3.5); everything else matches. |
| 20261218090000 | jobs_and_cron | kyc_gate_check | **No.** These are different migrations. |
| 20261221090000 | super_admin_email_from_vault | notifications_realtime_columns | **No.** |
| 20261222090000 | red_alert_sms | alert_rules_sms_grants | **No.** The main file supports the agents one (grants and constraints) but differs. |

The agents migrations `20261215`, `20261219*`, `20261220` and `20261223*` have no version clash.

## 2. Objects defined in both repos

"Identical" means the SQL text matches after whitespace normalisation.

### 2.1 Tables and constraints

| Object | Status | Notes |
|---|---|---|
| `alert_rules`, `alerts`, `notifications`, `onboarding_progress` | Identical (`CREATE TABLE IF NOT EXISTS`) | The first file to run wins; the second is a no-op. |
| `chk_alert_rules_positive`, `chk_alerts_rule_code`, `chk_alerts_severity`, `chk_alerts_status`, `chk_notifications_email_status`, `chk_notifications_recipient`, `chk_notifications_severity`, `chk_onboarding_steps_object` | Identical | **Dependency:** `chk_notifications_recipient` lists the roles and must change for D-2. `chk_alerts_rule_code` must change for D-5 (`CUSTOMER_DISPUTE`). |
| SMS columns on `alert_rules` (agents 20261222) | Agents only | Agents adds `chk_alert_rules_sms_cap`. Main's 20261222 adds `chk_alert_rules_max_sms_per_hour` **only if no max_sms_per_hour constraint exists**. If main runs first, both could exist; they are equivalent but redundant. |

### 2.2 Functions

| Function | Status | Difference | Recommended authoritative |
|---|---|---|---|
| `alert_rules_before_update()` | Identical | — | Either (keep one copy). |
| `alerts_before_update()` | Identical | — | Either. |
| `write_system_audit_log(...)` | Identical | — | Either. |
| `secure_audit_log_handler()` (trigger function on `audit_logs`) | **Different** | Main (`20261102_finova_rls_v5_final_revised` / `v5_revised`) overwrites tenant and actor from the session. With no session (triggers fired by cron or jobs) that **drops** the passed tenant and actor. Agents (`20261215`) keeps the passed values when there is no session, and still overwrites them when a session exists. | **Agents version.** Without it, the audit rows written by triggers and jobs lose tenant and actor. The DB test `RULE_ENGINE_ERROR` fails if the main version is live, so it doubles as a detector. |
| `kyc_gate_check(uuid, text DEFAULT 'transfer')` | **Different**, same signature | **Main:** self-only (`auth.uid() = p_user_id`); requires an Active profile; inserts directly into alerts and notifications; audit only when a new alert is created. **Agents:** allows same-tenant staff and SUPER_ADMIN (role check without `is_authorized_super_admin()`, finding L-1); uses `raise_alert` / `create_notification`; audits `KYC_GATE_HELD` on every hold; sanitises the action text; also defines `assert_kyc_verified` (RAISE `KYC01`). | **Merged version**: the agents structure (helpers, sanitising, audit on every hold) plus main's Active-profile requirement plus `is_authorized_super_admin()` for the SUPER_ADMIN branch. A single migration, written only after D-3. |
| `is_authorized_super_admin()` | Agents only (20261221, reads the Vault secret `finova_super_admin_email`) | Main policies hard-code the owner's email instead. | Agents version. |

### 2.3 Triggers

| Trigger | Status |
|---|---|
| `trg_alert_rules_before_update`, `trg_alerts_before_update` | Identical (DROP IF EXISTS + CREATE). |
| `trg_secure_audit_log` | Both repos create it on `audit_logs`; the body is the function above. Whichever function was defined last is live. |
| Agents-only: `transactions_alert_check`, `support_tickets_auto_assign`, `support_ticket_events`, KYC and onboarding triggers (20261215) | No clash. |

### 2.4 Indexes

All indexes in the foundation file are identical in both repos (`IF NOT EXISTS`):
- `uq_alerts_*` partial unique dedup indexes
- `alerts`, `notifications` and `onboarding_progress` indexes
- helper indexes on `transactions`, `support_tickets`, `kyc_records`, `profiles`

There is no conflict, only duplication.

### 2.5 Policies

| Policy group | Status | Recommended |
|---|---|---|
| Tenant and staff policies on alert_rules, alerts, notifications, onboarding_progress | Identical | Either. |
| `super_admin_*` policies on the same tables | **Different.** Main compares `auth.jwt()->>'email'` with a **hard-coded address**. Agents (20261212 plus 20261221) uses `is_authorized_super_admin()` from Vault. | **Agents version.** Main's `20261212090000` must **never be re-run** after the agents one: it would restore the hard-coded email. |

### 2.6 Grants

Grants on `alert_rules`, `alerts`, `notifications`, `onboarding_progress`, `write_system_audit_log`, `kyc_gate_check` and `GRANT USAGE ON SCHEMA` are identical, with narrow column-level grants and no broad public-schema grants.

Main's 20261222 grants UPDATE on the SMS columns only if they exist; the agents migration does the same. This is compatible.

### 2.7 Realtime publication

| | Definition |
|---|---|
| Agents (20261212) | Adds `notifications` to `supabase_realtime` (whole table) if it is absent. |
| Main (20261221) | Re-adds it **with a column list**: id, tenant_id, recipient_user_id, recipient_role, severity, title, body, link, alert_id, is_read, created_at. This excludes the email delivery fields. |

**Recommended: the main version.** It exposes less, and RLS still applies to Realtime. Make sure the agents file is never run after it, because the agents file only adds the table when it is absent, so re-running it is harmless. Confirm on the live database.

## 3. Dependencies to respect when consolidating

- `transactions_alert_check` depends on `amount_to_inr`, `exchange_rates`, `alert_rules` and `raise_alert`.
- `raise_alert` depends on `create_notification`.
- Everything that writes audit rows depends on `write_system_audit_log` and `secure_audit_log_handler`.
- The `notifications` dispatcher job (`claim_notification_emails`) depends on the email columns that main's Realtime column list deliberately leaves out. That is fine: Realtime and the job are separate.
- `kyc_gate_check` depends on `kyc_records`, `profiles`, `alerts` and `notifications`. The website `kycGate.ts` calls it with RPC from the browser, so the merged version must keep the same signature and return shape.
- The pg_cron jobs (agents `20261218`) depend on the Vault secrets `finova_agents_api_url` and `finova_agents_cron_secret`.
- The `user_role_type` enum, defined in main's `supabase-schema.sql`, is used by both repos' policies (relevant to D-2).

## 4. How to confirm what is live (owner runs this read-only, in a schema-only copy or read-only SQL editor)

```sql
SELECT pg_get_functiondef('public.kyc_gate_check(uuid,text)'::regprocedure);
SELECT pg_get_functiondef('public.secure_audit_log_handler()'::regprocedure);
SELECT polname, pg_get_expr(polqual, polrelid) FROM pg_policy WHERE polname LIKE 'super_admin_%';
SELECT * FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'notifications';
SELECT conname FROM pg_constraint WHERE conrelid = 'public.alert_rules'::regclass;
SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version;
```

Paste only function bodies and names into review. Never paste secrets, the Vault contents or data rows.

## 5. Consolidation steps (after D-3 is approved)

1. The owner takes a schema-only copy of production into the test project (`FINOVA_TEST_ENVIRONMENT_GUIDE.md`).
2. Run section 4 there and record which definition of each object is live.
3. In the chosen owner repo, write **one** reconciliation migration with a new unique 14-digit version. It must `CREATE OR REPLACE` each object in section 2 to its recommended definition:
   - `secure_audit_log_handler`: the agents version
   - `super_admin_*` policies: the agents version
   - Realtime: the main column list
   - `kyc_gate_check`: the merged version
   - drop the redundant SMS constraint if both exist
4. Renumber the colliding files so every version is unique. A file already applied keeps its version in the owner repo; the other repo's copy becomes documentation only.
5. Run `npm test` with `TEST_DATABASE_URL` against the test project and run the RLS tests.
6. The owner reviews and applies to production by hand. No automatic application.
