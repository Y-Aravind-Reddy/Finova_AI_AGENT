# CLAUDE.md — Finova Agents Service

Read this file first in every session. The full design is in `docs/AGENT_BUILD_SPEC.md`.

## What this project is
A SEPARATE backend service for the Finova AI website. It runs the AI agents
(Main/Admin, Finance, Support, Customer, Compliance, Voice) and sends notifications.
It is deployed on **Render** and connected to the main Finova website later.

- Main website repo: `finova-ai` (React + Express). It is NOT in this folder. Do not try to edit it.
- Both projects use the SAME Supabase project (same database, same users, same RLS).
- Five roles: SUPER_ADMIN, ADMIN, FINANCE_ANALYST, SUPPORT_EXECUTIVE, CUSTOMER.
- Each bank is a tenant (`tenant_id`). Data from one tenant must never reach another.

## Stack
- Node.js 22 + TypeScript + Express 5 (ESM, run with `tsx` in dev, compiled with `tsc` for production)
- `@supabase/supabase-js` for database and auth checks
- `@google/genai` for Gemini (function calling)
- Resend for email
- Vitest for tests

## Commands (create these in package.json)
- `npm run dev` — start locally on port 8080 with tsx watch
- `npm run build` — `tsc` to `dist/`
- `npm start` — `node dist/index.js` (Render start command)
- `npm test` — vitest
- `npm run lint` — `tsc --noEmit`

## Folder structure
```
src/
  index.ts          Express app, CORS, /health, route registration
  auth.ts           verifies Supabase JWT, loads role/tenant/status from profiles
  lib/              supabase.ts (user client + admin client), gemini.ts, email.ts, logger.ts
  agents/           router.ts, tools.ts, mainAgent.ts, financeAgent.ts, supportAgent.ts,
                    customerAgent.ts, complianceAgent.ts, guardrail.ts
  jobs/             dispatchNotifications.ts, dailyReport.ts, onboardingReminders.ts,
                    redTicketEscalation.ts, explainAlerts.ts
  routes/           agents.ts (/api/agents/*), jobs.ts (/api/jobs/*), voice.ts (later)
supabase/migrations/   SQL for new tables/triggers (applied to the shared Supabase project)
tests/
render.yaml
```

## Existing tables in the shared database (do not rename or drop)
`profiles, transactions, support_tickets, kyc_records, fraud_cases, audit_logs,
customer_accounts, tenant_workspaces, exchange_rates (INR per 1 unit of foreign currency),
ai_chat_threads, ai_chat_messages, ai_knowledge_documents, ai_document_chunks`
SQL function `match_ai_chunks(query_embedding vector(768), match_threshold, match_count)` searches policy documents
(embedding model `gemini-embedding-2`, 768 dimensions).

## Security rules (never break these)
1. Role and tenant ALWAYS come from `profiles` via the verified Supabase JWT (`Authorization: Bearer`), never from the request body or the user's message.
2. `/api/agents/*` routes use a Supabase client created with the USER'S token so RLS applies.
3. `SUPABASE_SERVICE_ROLE_KEY` is used ONLY in `src/jobs/*` (called by pg_cron with `x-cron-secret`). Never in `/api/agents/*`.
4. `/api/jobs/*` must reject requests without the correct `x-cron-secret` header (401).
5. Every new table gets RLS enabled + policies in the same migration.
6. Every action that changes data writes a row to `audit_logs`.
7. Never commit `.env`. Keep `.env.example` with variable names only.
8. Customers never see internal risk scores, thresholds or other customers. For held money: "Your transaction is under routine review."
9. Limits and thresholds are decided by SQL/code rules, never by the AI model. The AI only explains, summarises, classifies text and drafts messages.
10. CORS: allow only origins in `ALLOWED_ORIGINS`.

## Render notes
- Free web services sleep after 15 minutes with no requests and take about 1 minute to wake.
- So: rules run as database triggers in Supabase (work even when Render sleeps), in-app notifications use Supabase Realtime directly from the website, and pg_cron calls `/api/jobs/*` on a schedule (this also keeps the service awake).
- Never rely on `setInterval` loops or the local filesystem; Render can restart the service at any time.
- Must listen on `process.env.PORT` and expose `GET /health`.

## Conventions
- Migrations: 14-digit unique timestamp, e.g. `20261212090000_notifications.sql`; idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`).
- Migration ownership (decision D-3, approved 2026-12-23): the main website repo `finova-ai` owns the migration history of the shared Supabase project. SQL written here is a proposal to be copied into that repo with a version that is unique across both repos; never reuse a version number that exists in either repo. See `FINOVA_DATABASE_OWNERSHIP_REPORT.md`.
- `SECURITY DEFINER` functions must `SET search_path = public, extensions, pg_temp`.
- Small focused changes, one build step per task. After each task: run `npm run lint`, `npm run build`, `npm test`, then summarise what changed and how to test it.
