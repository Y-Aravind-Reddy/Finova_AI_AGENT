# Finova AI — Agents Service

The backend service that runs the AI agents and smart notifications for the **Finova AI** banking website.
It is a separate service from the main website (`finova-ai`). Both share the same Supabase project
(database, users and Row Level Security). Each bank is a tenant, and one tenant's data never reaches another.

Live service: **https://finova-ai-agent.onrender.com** (`GET /health`)

## What it does

| Part | Description |
|---|---|
| **Role agents** | A chat API with one agent per role: Main/Admin, Finance, Support, Customer, plus a Compliance agent and a guardrail. Gemini function calling, with tools limited to each role. |
| **Alert rules** | Database triggers in Supabase flag risky transactions, emergency support tickets and missing KYC. They keep working while Render sleeps. |
| **Notifications** | In-app notifications through Supabase Realtime, emails through Resend, and SMS through Twilio for RED alerts (staff only, off by default). |
| **Scheduled jobs** | `pg_cron` calls `/api/jobs/*` on a schedule: email dispatch, AI explanations of alerts, RED alert escalation, onboarding reminders and the daily report. |
| **Voice agent** (optional) | A Twilio phone line. Answers public policy questions, answers account questions after an SMS code, transfers to a person, saves a call summary and opens a ticket when nobody could help. Turned off unless `VOICE_AGENT_ENABLED=true`. |

The AI only explains, summarises, classifies text and drafts messages. Limits and thresholds are always decided by SQL and code rules.

## Stack

Node.js 22 · TypeScript · Express 5 · `@supabase/supabase-js` · `@google/genai` (Gemini) · Resend · Vitest · deployed on Render

## Architecture

```
Main website (finova-ai)
   │  /api/agents/* proxy (with the user's Supabase token)
   ▼
Agents service (Render) ───► Gemini
   │  user-token client: RLS applies
   ▼
Supabase (shared) ── triggers create alerts + notifications
   │  pg_cron + pg_net (x-cron-secret)
   └────────► /api/jobs/* on Render ───► Resend (email), Twilio (SMS)
```

## API

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/health` | anyone | health check |
| GET | `/api/agents/me` | signed-in user | the user's role, agent, label and tools |
| POST | `/api/agents/chat` | signed-in user | `{ message, thread_id? }` → `{ answer, steps, sources, thread_id, agent }` |
| POST | `/api/jobs/dispatch` | pg_cron | send pending emails, SMS for RED alerts, and explain new alerts |
| POST | `/api/jobs/red-ticket-escalation` | pg_cron | escalate RED alerts that were not acknowledged |
| POST | `/api/jobs/onboarding-reminders` | pg_cron | remind customers who have not finished sign-up |
| POST | `/api/jobs/daily-report` | pg_cron | the daily report for each bank |
| POST | `/api/voice/incoming`, `/respond`, `/otp`, `/dialed`, `/status` | Twilio | the voice agent (when enabled) |

`/api/agents/*` needs `Authorization: Bearer <Supabase access token>`. `/api/jobs/*` needs the `x-cron-secret` header.
The full contract for the website is in [docs/STEP8_MAIN_WEBSITE.md](docs/STEP8_MAIN_WEBSITE.md).

## Security

- Role and tenant always come from `profiles`, through the verified Supabase JWT. They are never read from the request body or the chat message.
- `/api/agents/*` uses a Supabase client created with the user's own token, so RLS applies.
- The service role key is used only by `src/jobs/*`, and those routes reject any request without the correct cron secret (401).
- Every new table has RLS enabled. Every change to data is written to `audit_logs`.
- Customers never see risk scores, thresholds or other customers' data.
- CORS allows only the origins listed in `ALLOWED_ORIGINS`.

## Project layout

```
src/
  index.ts, app.ts   Express app, CORS, /health, routes
  auth.ts            verifies the Supabase JWT and loads role/tenant/status
  lib/               Supabase clients, Gemini, email, logger
  agents/            router, tools, guardrail, role agents
  jobs/              scheduled job runners
  routes/            /api/agents, /api/jobs, /api/voice
  voice/             Twilio voice agent
supabase/migrations/ SQL for tables, triggers, job functions and pg_cron
tests/               Vitest tests (tests/db needs TEST_DATABASE_URL)
docs/                build spec, Render deploy guide, website contract
render.yaml          Render Blueprint
```

## Run locally

```bash
npm install
# create .env with the variables below
npm run dev        # http://localhost:8080
```

| Command | What it does |
|---|---|
| `npm run dev` | start with tsx watch |
| `npm run build` | compile to `dist/` |
| `npm start` | run `dist/index.js` (Render start command) |
| `npm test` | Vitest |
| `npm run lint` | type check (`tsc --noEmit`) |

### Environment variables

Never commit `.env`. On Render, set these in the dashboard.

| Variable | Purpose |
|---|---|
| `PORT` | port to listen on (Render sets it) |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | shared Supabase project |
| `SUPABASE_SERVICE_ROLE_KEY` | scheduled jobs only |
| `GEMINI_API_KEY`, `GEMINI_FAST_MODEL`, `GEMINI_MAIN_MODEL` | Gemini |
| `RESEND_API_KEY`, `NOTIFY_FROM_EMAIL` | email. Without a key, emails are marked SKIPPED |
| `SMS_ENABLED`, `TWILIO_SMS_FROM` (+ `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`) | SMS for RED alerts. Off unless `SMS_ENABLED=true` |
| `CRON_SECRET` | the shared secret pg_cron sends in `x-cron-secret` |
| `ALLOWED_ORIGINS` | website URLs allowed by CORS, comma separated |
| `PUBLIC_APP_URL` | website URL used in email links |
| `AUTHORIZED_SUPER_ADMIN_EMAIL` | the only account allowed to act as SUPER_ADMIN |
| `VOICE_AGENT_ENABLED`, `TWILIO_*`, `VOICE_*` | the optional voice agent |
| `TEST_DATABASE_URL` | tests only: a test database, never production |

## Database

Apply the files in [supabase/migrations/](supabase/migrations/) in order, in the Supabase SQL editor. They are safe to run again.
After deploying, store the Render URL and the cron secret in Supabase Vault, as described in [docs/DEPLOY_RENDER.md](docs/DEPLOY_RENDER.md). Then check the connection:

```sql
select * from finova_cron_status();
```

## Deploy

Render → New → Blueprint → pick this repo. The full steps are in [docs/DEPLOY_RENDER.md](docs/DEPLOY_RENDER.md).
The free plan sleeps after 15 minutes with no requests and takes about a minute to wake. The pg_cron calls keep it awake.

## Docs

- [docs/AGENT_BUILD_SPEC.md](docs/AGENT_BUILD_SPEC.md): full design and build steps
- [docs/DEPLOY_RENDER.md](docs/DEPLOY_RENDER.md): deploy, Vault setup, voice agent and SMS
- [docs/STEP8_MAIN_WEBSITE.md](docs/STEP8_MAIN_WEBSITE.md): how the main website connects
