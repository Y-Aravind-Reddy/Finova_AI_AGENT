# Step 8: connect the main website (finova-ai) to the agents service

Use this file in the **finova-ai** repo (copy it to `finova-ai/docs/`, together with `AGENT_BUILD_SPEC.md`).
Spec section 5 lists the work; this file adds the exact contract of the live service.

Agents service: **https://finova-ai-agent.onrender.com** (Render free plan: the first call after 15 min idle takes ~1 min).

---

## 1. Environment (main website)
```
AGENTS_API_URL=https://finova-ai-agent.onrender.com
```
On the agents service (Render), `ALLOWED_ORIGINS` and `PUBLIC_APP_URL` must contain the website's URL.

## 2. Proxy in `server.ts`
Same pattern as the existing `/api/rag-proxy/*` routes.

- `app.all('/api/agents/*')` → `${AGENTS_API_URL}/api/agents/*` (keep the path after `/api/agents`).
- Forward the `Authorization: Bearer <supabase access token>` header and the JSON body. Do not add role or tenant; the service reads them from `profiles`.
- Timeout **120 s** (Render wake-up). Return the upstream status and JSON unchanged.
- Never forward `x-cron-secret`, and do not proxy `/api/jobs/*` (pg_cron calls those directly).
- Keep `/api/ai/chat` exactly as it is.

## 3. Agents API (signed-in users)

### `GET /api/agents/me`
```json
{ "role": "CUSTOMER", "agent": "customer", "label": "Customer Assistant", "tools": ["search_policy", "my_transactions", "..."] }
```
`agent` is one of `main | finance | support | customer`. Use `label` as the assistant name in the UI.

### `POST /api/agents/chat`
Request:
```json
{ "message": "Which customers crossed limits today?", "thread_id": "optional uuid from an earlier answer" }
```
Response 200:
```json
{
  "answer": "plain text, '-' bullets, no markdown headings",
  "steps": [{ "tool": "list_alerts", "args": { "date": "today" }, "ok": true, "summary": "3 result(s)" }],
  "sources": [{ "title": "KYC Policy", "document_id": "uuid", "similarity": 0.82 }],
  "thread_id": "uuid or null",
  "agent": "finance"
}
```
- Send `thread_id` back on the next message to keep the conversation. Threads are stored in `ai_chat_threads` with `metadata.agent_mode = true`. Messages go in `ai_chat_messages` (role `user` / `assistant`; telemetry holds `agent`, `model` and `steps`).
- `steps` is the "Agent steps" panel. `sources` is the citations list.

Errors (all JSON `{ error, details }`):

| Status | Meaning | UI |
|---|---|---|
| 400 | empty message, over 4000 chars, or bad thread_id | show the details |
| 401 / 403 | not signed in, inactive account | sign in again |
| 404 | thread not found (another user's) | start a new thread |
| 429 | more than 10 messages a minute | "Please wait a minute" |
| 503 | Gemini busy | "The assistant is busy, try again" + retry button |
| no response for over 5 s | Render waking up | show "Waking up the agent…" until it answers |

## 4. Notifications (bell): Supabase Realtime, no agents service involved
Table `public.notifications` (RLS already applied: a user only gets their own rows and their role's rows in their tenant):

`id, tenant_id, recipient_user_id, recipient_role, severity (RED|ORANGE|NORMAL|SUCCESS), title, body, link, alert_id, is_read, created_at`
(`email_*` columns are server-only.)

- Load: `select id, severity, title, body, link, is_read, created_at from notifications order by created_at desc limit 30`. RLS filters the rows.
- Realtime: `supabase.channel('notifications').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications' }, ...)`. RLS applies to Realtime, so no client-side filter is needed for security.
- Mark as read: `update notifications set is_read = true where id = ...`. Only `is_read` is updatable.
- RED items: red + pulse. Click → navigate to `link` (an app path such as `/admin/fraud-aml`, `/support/tickets`, `/customer/transactions`, `/customer/kyc`, `/customer/support`, `/customer/dashboard`, `/admin/reports`, `/admin/case-management`, `/admin/kyc-verification`, `/finance/fraud-detection`, `/support/dashboard`). Each one must exist as a route, or redirect to the nearest page.

## 5. Admin pages
- **`AdminAlertRulesPage.tsx`** edits `public.alert_rules` (one row per tenant; ADMIN of the tenant can read and update). Editable columns:
  `max_txn_count_per_day, max_amount_per_day_inr, burst_count (>1), burst_window_seconds, large_txn_inr, onboarding_reminder_hours, max_onboarding_reminders (>=0), red_ticket_escalation_minutes`. All must be > 0 except where noted. `updated_at` and `updated_by` are set by a trigger, and every change is audited.
  SMS for RED alerts: `sms_enabled` (boolean, default false: show it as a switch) and `max_sms_per_hour` (1-500). Staff need a phone number in `profiles.phone` to receive SMS.
- **`AdminAlertsPage.tsx`** lists `public.alerts`:
  `id, rule_code, severity, status (OPEN|ACKNOWLEDGED|CLOSED), customer_user_id, transaction_id, ticket_id, details, ai_explanation, created_at, alert_date, escalated_at`.
  Only `status` is updatable; acknowledging stamps `acknowledged_at` and `acknowledged_by`.
- **Reports** (`/admin/reports`): `public.daily_reports` has `tenant_id, report_date, body, stats (jsonb), model, created_at`. ADMIN and FINANCE_ANALYST can read their tenant's reports.

## 6. Role dashboards
- **Finance:** the alerts list (RLS shows transaction rules only) with `ai_explanation` ("Explanation pending" while null).
- **Support:** tickets sorted RED first. A ticket is RED if `priority` is Urgent or Critical, or it has an `EMERGENCY_TICKET` alert (`alerts.ticket_id`).
- **Customer:** an onboarding checklist card from `public.onboarding_progress` (own row): `steps` jsonb with keys `profile, kyc_upload, ocr_verified, first_login_done`, plus `completed`.
  During sign-up, insert or update the own row (`user_id`, `tenant_id`, `steps`, `completed`, `last_seen_at` only). Set `completed = true` when all steps are true.
- Customers never see alerts, risk scores or thresholds. Held money shows "Your transaction is under routine review."

## 7. KYC gate
Before a transfer, card action or large payment, call
`supabase.rpc('kyc_gate_check', { p_user_id: <own id>, p_action: 'transfer' })` →
`{ allowed: true }` or `{ allowed: false, code: 'KYC01', message: 'Please upload your KYC documents to continue.' }`.
If not allowed, show the message and link to `/customer/kyc`. The alert and notifications are created by the database.

## 8. AI Assistant page
- An "Agent mode" switch. Off: the existing `/api/ai/chat`, unchanged. On: `/api/agents/chat`.
- Show `label` from `/api/agents/me`, the answer, a collapsible "Agent steps" list (`tool`, `summary`, ok/failed) and the sources.

## Done when
`npm run lint` and `npm run build` pass in finova-ai. Also check by hand:
- the bell receives a new notification without a reload;
- agent chat works for each role;
- `/api/ai/chat` still works.

## Compliance Agent: direct access (optional website change)
`GET /api/agents/me` now also returns `agents: [{ name, label }]`, the agents this user may talk to. For ADMIN and
SUPER_ADMIN that is main, finance, support and compliance; every other role gets only its own.
To let an admin talk to one directly, show these as a selector and send the choice with the message:
`POST /api/agents/chat { "message": "...", "agent": "compliance" }`. Without `agent` nothing changes.
The service checks the choice against the verified role (403 otherwise).
