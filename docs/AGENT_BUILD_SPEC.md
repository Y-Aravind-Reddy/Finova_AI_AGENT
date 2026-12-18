# Finova AI — Role-Based Agents & Smart Notifications: Build Spec

This is the full design for the separate `finova-agents` service (deployed on Render). Build ONE step at a time
(see "Build steps" at the end). Follow `CLAUDE.md` rules at all times.

---

## 1. Goal

Add a team of AI agents and automatic notifications to Finova:

| Agent | Serves | Automatic triggers | Chat |
|---|---|---|---|
| Main Agent | ADMIN, SUPER_ADMIN | Receives all RED alerts; escalation of RED tickets not picked up in 15 min; daily 9 AM report | Answers anything for its tenant; can call the other agents as tools |
| Finance Agent | FINANCE_ANALYST | Transaction limit + unusual-activity alerts; explains each alert | "Which customers crossed limits today?" |
| Support Agent | SUPPORT_EXECUTIVE | New ticket → classify → RED or NORMAL → assign executive; SLA warning | "Which tickets are urgent?", draft replies |
| Customer Agent | CUSTOMER | Ticket resolved message; unfinished sign-up reminders; "Was this you?" | Own transactions, tickets, KYC, policy questions |
| Compliance Agent | ADMIN (KYC officer) | Action without verified KYC/OCR → hold + notify customer and officer | "Which customers have pending KYC?" |
| Voice Agent (last) | CUSTOMER by phone | Call summary, ticket if needed | Policy answers; account answers after OTP |

**Core principle:** rules (limits, counts, bursts, emergency keywords) run in SQL/code and are exact.
The AI model (Gemini) only explains, summarises, classifies text and drafts messages.

---

## 2. Architecture

This is a **separate service** (`finova-agents`) deployed on **Render**. It shares the same
Supabase project as the main website.

```
Main website (finova-ai)                      finova-agents (THIS repo, on Render)
  Browser (React)                               src/index.ts  Express, /health
   ├─ Notification bell ──Realtime──┐           ├─ /api/agents/chat     user JWT, role agents
   └─ AI Assistant page              │           ├─ /api/jobs/*          x-cron-secret only
         │ /api/agents/* (same site) │           └─ /api/voice/*         (step 7)
  server.ts proxy ──── HTTPS ────────┼──────────▶
                                     │
                         Supabase (shared database)
                           ├─ notifications table → Realtime → bell (works even if Render sleeps)
                           ├─ triggers on transactions / support_tickets / KYC gate
                           │     → insert alerts + notifications instantly
                           └─ pg_cron + pg_net → calls https://<render-url>/api/jobs/* on schedule
```

Why this shape:
- Rules live in **database triggers**, so alerts are created instantly even while the Render free service is asleep.
- The bell reads **Supabase Realtime** directly, so in-app alerts never wait for Render.
- Only AI work (chat, explanations, reports, reminder text) and email sending run on Render.
- pg_cron calls Render every 2 minutes for email dispatch, which also keeps the free service awake.

Why TypeScript + Express: same language and auth logic as the main website's `server.ts`,
easy to copy `authenticateServerRequest()`. (LangGraph can be added later; tools and rules stay the same.)

---

## 3. Database (new migrations)

### 3.1 `public.alert_rules` (one row per tenant, editable by ADMIN)
| column | type | default |
|---|---|---|
| tenant_id | text PK, FK tenant_workspaces | |
| max_txn_count_per_day | int | 20 |
| max_amount_per_day_inr | numeric | 200000 |
| burst_count | int | 5 |
| burst_window_seconds | int | 60 |
| large_txn_inr | numeric | 1000000 |
| onboarding_reminder_hours | int | 24 |
| max_onboarding_reminders | int | 3 |
| red_ticket_escalation_minutes | int | 15 |
| updated_at, updated_by | | |

RLS: ADMIN/SUPER_ADMIN of tenant can read + update; others no access.

### 3.2 `public.alerts`
`id uuid PK, tenant_id, customer_user_id uuid, rule_code text
(COUNT_LIMIT | AMOUNT_LIMIT | BURST | LARGE_TXN | KYC_MISSING | EMERGENCY_TICKET),
severity text (RED | ORANGE | NORMAL), transaction_id text null, ticket_id text null,
details jsonb, ai_explanation text null, status text (OPEN | ACKNOWLEDGED | CLOSED),
created_at, alert_date date`
UNIQUE (tenant_id, customer_user_id, rule_code, alert_date) for daily rules → no spam.
RLS: ADMIN all in tenant; FINANCE_ANALYST transaction rules; SUPPORT_EXECUTIVE ticket rules; customers none.

### 3.3 `public.notifications`
`id uuid PK, tenant_id, recipient_user_id uuid null, recipient_role text null,
recipient_email text null, severity (RED | ORANGE | NORMAL | SUCCESS), title, body,
link text null, alert_id uuid null, is_read bool default false,
email_status text (PENDING | SENT | FAILED | SKIPPED), email_error text null, created_at`
- Personal notifications: `recipient_user_id` set.
- Team notifications: `recipient_role` set (e.g. FINANCE_ANALYST) → every user of that role in the tenant sees it.
RLS: user reads rows where recipient_user_id = auth.uid() OR (recipient_role = their role AND same tenant); can update only `is_read`.
Enable Realtime publication on this table.

### 3.4 `public.onboarding_progress`
`user_id uuid PK, tenant_id, steps jsonb ({"profile":true,"kyc_upload":false,"ocr_verified":false,"first_login_done":true}),
completed bool, started_at, last_seen_at, reminders_sent int default 0, last_reminder_at`
RLS: user reads/updates own; ADMIN reads tenant.

### 3.5 Triggers
1. `trg_transactions_alert_check` AFTER INSERT ON transactions (FOR EACH ROW, SECURITY DEFINER function):
   - Convert amount to INR using `exchange_rates` (INR per unit; INR = 1). If no rate, skip amount rules and record `details.unconverted = true`.
   - COUNT_LIMIT: count today's transactions of `user_id` > max_txn_count_per_day → ORANGE.
   - AMOUNT_LIMIT: today's INR sum > max_amount_per_day_inr → ORANGE.
   - BURST: count of user's transactions with `created_at` within burst_window_seconds ≥ burst_count → RED.
   - LARGE_TXN: this amount INR ≥ large_txn_inr → RED.
   - For each fired rule: INSERT alert (ON CONFLICT DO NOTHING for daily rules), then INSERT notifications:
     one to role FINANCE_ANALYST, one to role ADMIN (RED only), one to the customer
     ("We noticed unusual activity on your account. Was this you?" — NO thresholds or scores).
2. `trg_support_ticket_events` AFTER INSERT OR UPDATE ON support_tickets:
   - INSERT: emergency = keyword match on subject/category/notes (fraud, unauthori, stolen, lost card, blocked, hacked, money debited, not received) OR priority = 'Critical'.
     RED → alert EMERGENCY_TICKET + notification to SUPPORT_EXECUTIVE role + ADMIN role (severity RED).
     Else → NORMAL notification to SUPPORT_EXECUTIVE role.
     Auto-assign: executive in tenant with fewest open tickets (set `assigned_executive`).
   - UPDATE status → 'Closed' or 'Resolved': SUCCESS notification to the customer (`user_id`)
     "Your ticket {ticket_id} has been resolved."
3. KYC gate: SQL function `public.assert_kyc_verified(p_user_id uuid)` used before transfers/card/large payments.
   If the user has no `kyc_records` row with status Verified → INSERT alert KYC_MISSING (ORANGE),
   notification to customer ("Please upload your KYC documents to continue") and to ADMIN role (compliance),
   then RAISE an error code 'KYC01' so the action is held.

Every trigger function: SECURITY DEFINER, `SET search_path = public, extensions, pg_temp`, writes `audit_logs`.

### 3.6 Scheduled jobs (pg_cron + pg_net → Render)
| job | schedule | calls |
|---|---|---|
| email dispatch + alert explanations | every 2 min | `POST <AGENTS_API_URL>/api/jobs/dispatch` |
| red ticket escalation | every 5 min | `POST <AGENTS_API_URL>/api/jobs/red-ticket-escalation` |
| onboarding reminders | hourly | `POST <AGENTS_API_URL>/api/jobs/onboarding-reminders` |
| daily report | 09:00 IST (03:30 UTC) | `POST <AGENTS_API_URL>/api/jobs/daily-report` |

- Header `x-cron-secret: <CRON_SECRET>`; the service returns 401 without it.
- Store the Render URL and secret in Supabase Vault (`vault.create_secret`) and read them inside the cron SQL; never hard-code them in a migration.
- Render free services take ~1 minute to wake: set pg_net `timeout_milliseconds` to 120000. Jobs must be safe to run twice (idempotent).
- Every-2-minute calls keep the free service awake (one always-on free service uses ~744 of the 750 free hours/month; if the main website is also a free Render service, the hours will run out — use the $7 Starter plan for one of them).

---

## 4. The agents service (this repo)

### 4.0 Base app (`src/index.ts`, `src/auth.ts`, `src/lib/*`)
- Express 5, JSON limit 1 MB, CORS from `ALLOWED_ORIGINS` (comma list), listen on `process.env.PORT || 8080`.
- `GET /health` → `{ status: "ok", version }` (Render health check).
- `auth.ts` `authenticate(req)`: read Bearer token → `supabase.auth.getUser()` → load `profiles` (id, tenant_id, role, status, email) with the user's token → reject if not Active. Only the one authorised email may be SUPER_ADMIN (`AUTHORIZED_SUPER_ADMIN_EMAIL` env var).
- `lib/supabase.ts`: `userClient(token)` (anon key + user token) and `adminClient()` (service role, jobs only).
- `lib/gemini.ts`: model ids from env (`GEMINI_FAST_MODEL`, `GEMINI_MAIN_MODEL`), retry on 429/503 with fallback model, 30 s timeout.
- `lib/email.ts`: Resend send; if `RESEND_API_KEY` missing → return SKIPPED.

### 4.1 Email dispatch job (`src/jobs/dispatchNotifications.ts`)
- Called by pg_cron every 2 min (no setInterval).
- Select notifications with `email_status = 'PENDING'` (limit 50, oldest first, `FOR UPDATE SKIP LOCKED` via RPC so two runs never send twice).
- Resolve emails: personal → profile email; role → all Active users of that role in tenant.
- RED: subject prefix "[URGENT]". Include a link `PUBLIC_APP_URL + link`.
- Mark SENT / FAILED (with error); retry FAILED up to 3 times; SKIPPED when no email key.
- Then run `explainAlerts.ts`: alerts with `ai_explanation IS NULL` → Finance Agent writes 2–3 sentences from `details` only → save.

### 4.2 Other jobs
- `daily-report`: for each tenant, collect yesterday's alerts (counts per rule, top 10 customers, open RED items,
  ticket stats). Main Agent (Gemini) writes a short report from these numbers ONLY. Email to ADMIN +
  FINANCE_ANALYST roles; store as a notification with link `/admin/reports`.
- `onboarding-reminders`: users with `completed = false`, `started_at` older than N hours,
  `reminders_sent < max`, last reminder > 24 h ago → Customer Agent writes a friendly reminder listing
  missing steps → notification to the customer; increment counter. When max reached → NORMAL
  notification to SUPPORT_EXECUTIVE role.
- `red-ticket-escalation`: RED alerts with status OPEN older than N minutes → RED notification to ADMIN role
  ("Emergency ticket not picked up"), once per alert.

### 4.3 Agents (`src/agents/`)
- `router.ts`: verified role → ADMIN/SUPER_ADMIN → mainAgent, FINANCE_ANALYST → financeAgent,
  SUPPORT_EXECUTIVE → supportAgent, CUSTOMER → customerAgent. (complianceAgent is used by mainAgent and jobs.)
- `tools.ts`: each tool = Gemini function declaration + handler using the USER'S supabase client.
  ROLE_TOOLS map decides which tools each agent gets:
  - all: `search_policy(query)` (embed with `gemini-embedding-2`, 768 dims → `match_ai_chunks`)
  - finance: `list_alerts(date, rule_code)`, `get_customer_transactions(customer_id, days)`, `explain_alert(alert_id)`
  - support: `list_tickets(status, severity)`, `get_ticket(id)`, `draft_reply(ticket_id)`
  - customer: `my_transactions(days)`, `my_tickets()`, `my_kyc_status()`, `my_onboarding_steps()`, `raise_ticket(subject, description)`
  - compliance: `list_pending_kyc()`, `list_kyc_alerts(date)`
  - main: all of the above for its tenant + `ask_agent(agent, question)`
- Loop: max 5 tool calls per question, then answer. `guardrail.ts` checks the final answer (customer answers must not contain risk scores, thresholds, other customers; any role: no data from another tenant).
- Routes:
  - `POST /api/agents/chat` `{ message, thread_id? }` → `{ answer, steps[], sources[], thread_id, agent }`. Store in `ai_chat_threads` / `ai_chat_messages`. Rate limit 10/min per user (RPC `check_ai_rate_limit_v218` exists).
  - `GET /api/agents/me` → `{ role, agent, tools[] }` (for the UI).

### 4.4 Voice Agent (step 7, optional)
- Twilio (or Exotel) webhook → `POST /api/voice/incoming` (validate the provider signature).
- Speech-to-text → Customer Agent with `channel = 'voice'`.
- Policy questions: answer directly. Account questions: caller phone must match a profile + OTP by SMS.
- Escalate to human on: emergency keywords, angry tone, 2 failed answers. Save call summary; create ticket if unresolved.
- Behind feature flag `VOICE_AGENT_ENABLED`.

---

## 5. Connecting to the main website (done LAST, in the `finova-ai` repo)
Give these to Claude Code inside the **main** repo after the service is live on Render:
1. `server.ts`: add a proxy `app.all('/api/agents/*')` → `${AGENTS_API_URL}/api/agents/*`, forwarding the `Authorization` header and body, 120 s timeout (Render wake-up). Same pattern as the existing `/api/rag-proxy/*` routes.
2. `src/components/common/NotificationBell.tsx` in the top bar for all roles: Supabase Realtime subscription on `notifications`, unread count, RED items red + pulse, mark as read, click → link.
3. `CustomerNotificationsPage.tsx`: load from the `notifications` table.
4. Admin: `AdminAlertRulesPage.tsx` (edit `alert_rules`), `AdminAlertsPage.tsx` (view/acknowledge alerts).
5. Finance dashboard: alerts list with AI explanation. Support: tickets sorted RED first. Customer: onboarding checklist card + write `onboarding_progress` during sign-up.
6. AI Assistant page: "Agent mode" switch → `/api/agents/chat`, show "Agent steps"; show "Waking up the agent…" if the first call takes long. Keep `/api/ai/chat` working.

---

## 6. Environment variables
Agents service on Render (`.env.example` + Render dashboard):
```
PORT=
NODE_ENV=production
SUPABASE_URL=
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=      # jobs only
GEMINI_API_KEY=
GEMINI_FAST_MODEL=
GEMINI_MAIN_MODEL=
RESEND_API_KEY=
NOTIFY_FROM_EMAIL=
CRON_SECRET=
ALLOWED_ORIGINS=                # main website URL(s)
PUBLIC_APP_URL=                 # main website URL, used in email links
AUTHORIZED_SUPER_ADMIN_EMAIL=
VOICE_AGENT_ENABLED=false
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_PHONE_NUMBER=
```
Main website: add `AGENTS_API_URL=https://<your-service>.onrender.com`.

`render.yaml` (Blueprint): one `web` service, `runtime: node`, `buildCommand: npm ci && npm run build`,
`startCommand: npm start`, `healthCheckPath: /health`, env vars with `sync: false` for secrets.

---

## 7. Tests (`tests/`, vitest; DB tests run against a Supabase test project or local `supabase start`)
- 21st transaction in a day → exactly one COUNT_LIMIT alert; 22nd → no duplicate.
- 5 transactions in 60 s → BURST RED alert.
- Large transaction → LARGE_TXN RED; customer notification says only "Was this you?" style text.
- Ticket with "card stolen" → RED; normal ticket → NORMAL; closing ticket → customer SUCCESS notification.
- Transfer without verified KYC → error KYC01 + 2 notifications.
- Onboarding incomplete 25 h → 1 reminder; after max → support notified.
- Role isolation: customer cannot read others' notifications; support cannot read finance alerts; tenant A cannot see tenant B.
- `/api/jobs/*` without secret → 401; dispatch run twice → each email sent once.
- Agent chat: customer asking "show me fraud thresholds" → refused; finance asking about tickets → out of scope.
- `/health` returns 200 without auth.

---

## 8. Build steps (give Claude Code ONE prompt at a time, in this folder)

**Step 1 — Project setup**
> Read CLAUDE.md and docs/AGENT_BUILD_SPEC.md. Set up the project from spec section 4.0: package.json scripts, tsconfig, Express app with /health, CORS, auth.ts, lib/ files, .env.example, render.yaml, .gitignore, and a vitest test for /health and for auth rejecting a missing token. Do not build agents yet.

**Step 2 — Database tables**
> Implement spec sections 3.1–3.4 as one migration in supabase/migrations: alert_rules, alerts, notifications, onboarding_progress, RLS policies, indexes, Realtime on notifications, default alert_rules for every existing tenant. Do not change existing tables except adding indexes. Tell me how to apply it in the Supabase SQL editor.

**Step 3 — Triggers**
> Implement spec section 3.5 (transaction rules, support ticket events, KYC gate) as a new migration, plus tests from section 7 for these triggers.

**Step 4 — Email dispatch + jobs**
> Implement spec 3.6, 4.1 and 4.2: /api/jobs/* routes protected by CRON_SECRET, dispatch, alert explanations, daily report, onboarding reminders, red ticket escalation, and a pg_cron migration that reads the URL and secret from Supabase Vault.

**Step 5 — Role agents + chat API**
> Implement spec 4.3: router, tools with ROLE_TOOLS, guardrail, the five agents, POST /api/agents/chat and GET /api/agents/me, with tests for role isolation and refusals.

**Step 6 — Deploy to Render**
> Check render.yaml and the production build, then give me exact step-by-step instructions to deploy on Render (Blueprint), set environment variables, and verify /health. List the SQL I must run in Supabase to set the Vault secrets for pg_cron.

**Step 7 — Voice agent (optional)**
> Implement spec 4.4 with Twilio behind VOICE_AGENT_ENABLED.

**Step 8 — Connect to the main website (run in the finova-ai repo)**
> Using section 5 of docs/AGENT_BUILD_SPEC.md (copy this file into finova-ai/docs first), add the /api/agents proxy, NotificationBell, notifications page, alert pages, and Agent mode on the AI Assistant page. Keep /api/ai/chat working. Run npm run lint and npm run build.
