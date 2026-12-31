# Deploy and connect: finova-ai-agent on Render

Live service: **https://finova-ai-agent.onrender.com**  ·  Repo: `Y-Aravind-Reddy/Finova_AI_AGENT` (branch `main`)

## 1. Render service settings
Dashboard → **finova-ai-agent** → **Settings**

| Setting | Value |
|---|---|
| Runtime | Node |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm start` |
| Health check path | `/health` |
| Auto-deploy | On (deploys every push to `main`) |

(`--include=dev` is needed: `NODE_ENV=production` would otherwise skip TypeScript.)

## 2. Environment variables
Dashboard → **finova-ai-agent** → **Environment** → add each, then **Save, rebuild and deploy**.

| Key | Value |
|---|---|
| `NODE_VERSION` | `22` |
| `NODE_ENV` | `production` |
| `SUPABASE_URL` | same as local `.env` |
| `SUPABASE_ANON_KEY` | same as local `.env` |
| `SUPABASE_SERVICE_ROLE_KEY` | same as local `.env` |
| `GEMINI_API_KEY` | same as local `.env` |
| `GEMINI_FAST_MODEL`, `GEMINI_MAIN_MODEL` | leave empty for the defaults |
| `RESEND_API_KEY` | same as local `.env` |
| `NOTIFY_FROM_EMAIL` | an address on a domain verified in Resend (empty = emails SKIPPED) |
| `CRON_SECRET` | a long random value, **the same one you put in Vault (step 3)** |
| `ALLOWED_ORIGINS` | the main website URL(s), comma separated, e.g. `https://finova.example.com` |
| `PUBLIC_APP_URL` | the main website URL (used in email links) |
| `AUTHORIZED_SUPER_ADMIN_EMAIL` | the one SUPER_ADMIN email |
| `VOICE_AGENT_ENABLED` | `false` |

Do **not** set `PORT` (Render sets it).

## 3. Supabase: Vault secrets for pg_cron
SQL editor of the Supabase project (run once; all migrations are already applied):

```sql
SELECT vault.create_secret('https://finova-ai-agent.onrender.com', 'finova_agents_api_url');
SELECT vault.create_secret('<the CRON_SECRET value from Render>',  'finova_agents_cron_secret');
```

Change one later:
```sql
SELECT vault.update_secret(id, '<new value>') FROM vault.secrets WHERE name = 'finova_agents_cron_secret';
```

## 4. Verify
```sql
-- the four schedules exist
SELECT jobname, schedule FROM cron.job WHERE jobname LIKE 'finova-agents-%';

-- call one job now (safe to repeat), wait ~1-2 minutes, then read the response
SELECT public.call_agents_job('/api/jobs/red-ticket-escalation');
SELECT status_code, content, error_msg FROM net._http_response ORDER BY created DESC LIMIT 3;
--   200 + {"ok":true,...}  -> connected
--   401                    -> Vault secret differs from Render CRON_SECRET
--   timeout / NULL         -> service was asleep; run it again

-- later: scheduled runs
SELECT j.jobname, d.status, d.return_message, d.start_time
FROM cron.job_run_details d JOIN cron.job j USING (jobid)
WHERE j.jobname LIKE 'finova-agents-%' ORDER BY d.start_time DESC LIMIT 10;
```

From a terminal:
```
curl https://finova-ai-agent.onrender.com/health          -> 200 {"status":"ok",...}
curl -X POST https://finova-ai-agent.onrender.com/api/jobs/dispatch   -> 401 (no secret)
```

## Notes
- Free plan: the service sleeps after 15 min idle (first call ~1 min). The 2-minute dispatch job keeps it awake,
  which uses ~744 of the 750 free hours/month. If the main website is also a free Render service, put one of
  them on the Starter plan.
- Logs: Dashboard → finova-ai-agent → **Logs** (JSON lines; no tokens or keys are logged).

## 5. Voice agent (optional, step 7)
It answers policy questions from documents an admin marked public, and transfers to a human for emergencies
(stolen card, fraud, money debited...), angry callers, and after 2 failed answers. Steps 1 to 4 set this up.
Step 5 adds account answers (after an SMS code), call summaries and tickets. Without step 5, account questions
are transferred and nothing is stored.

1. Mark the documents callers may hear (Supabase SQL editor):
   ```sql
   UPDATE public.ai_knowledge_documents
   SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"voice_public": true}'::jsonb
   WHERE id = '<document uuid>';
   ```
   (Migration `20261220090000_voice_public_policy.sql` must be applied first.)
2. Twilio console → Phone Numbers → your number → Voice: **A call comes in** → Webhook, `POST`,
   `https://finova-ai-agent.onrender.com/api/voice/incoming`
3. Render environment:

   | Key | Value |
   |---|---|
   | `VOICE_AGENT_ENABLED` | `true` |
   | `TWILIO_AUTH_TOKEN` | Twilio console → Account → Auth Token |
   | `VOICE_NUMBER_TENANTS` | `+91XXXXXXXXXX=<tenant_id>` (one pair per bank number, comma separated) |
   | `VOICE_TRANSFER_NUMBER` | the human support line, e.g. `+91XXXXXXXXXX` |
   | `VOICE_WEBHOOK_BASE_URL` | `https://finova-ai-agent.onrender.com` (must match the URL in Twilio exactly) |

4. Call the number. Logs show `voice call` / `voice turn` lines (call id + outcome; the caller's words are never logged).

5. Account answers, summaries and tickets:
   1. Apply `supabase/migrations/20261231090000_voice_account_access.sql`.
   2. Make one random value (`openssl rand -hex 32`). Store it in the SQL editor
      (`SELECT vault.create_secret('<value>', 'finova_voice_secret');`) and in Render as `VOICE_DB_SECRET`.
   3. Turn on SMS in Render: `SMS_ENABLED=true`, `TWILIO_ACCOUNT_SID`, `TWILIO_SMS_FROM` (section 6, India DLT note included).
   4. Twilio console → your number → Voice → **Call status changes**: `POST`
      `https://finova-ai-agent.onrender.com/api/voice/status`. This writes the summary when a caller hangs up.
   5. Each customer needs their own real number in `profiles.phone`. Sign-up fills in `+1 (212) 555-0100` when
      none is given; a number shared by several customers can never be verified and goes to a human.

   Rules (in SQL): one code per call, 3 attempts, 5 minutes, 3 codes per customer per hour. Codes are typed on the
   keypad, never spoken. ADMIN and SUPPORT_EXECUTIVE can read their own bank's `voice_calls`.
   A ticket is opened for emergencies, when the transfer is not answered, and when no support line is set.

   **Personal data:** `voice_calls` keeps the caller's number and short questions (numbers of 3+ digits removed).
   Decide how long to keep it and tell callers.

Twilio waits about 15 s for an answer. If the free service is asleep the first call fails, which is one more
reason to keep the 2-minute pg_cron dispatch job running.

## 6. SMS for RED alerts (optional, Twilio)
When the database creates a **RED** notification, every Active staff member of that role in the bank
(ADMIN, FINANCE_ANALYST or SUPPORT_EXECUTIVE) with a phone number in `profiles.phone` gets one short SMS.
Customers never get SMS from this. The text has no names, amounts or account details:
`Finova URGENT: Emergency ticket TCK-42. Open: https://<site>/support/tickets`.
It runs inside the existing 2-minute `/api/jobs/dispatch` job; no new cron job.

1. Apply `supabase/migrations/20261222090000_red_alert_sms.sql` in the SQL editor.
2. Render environment:

   | Key | Value |
   |---|---|
   | `SMS_ENABLED` | `true` (master switch; anything else = no SMS) |
   | `TWILIO_ACCOUNT_SID` | Twilio console → Account → Account SID (`AC...`) |
   | `TWILIO_AUTH_TOKEN` | Twilio console → Account → Auth Token |
   | `TWILIO_SMS_FROM` | the Twilio number or approved sender ID (empty = `TWILIO_PHONE_NUMBER`) |
   | `PUBLIC_APP_URL` | the website URL, so the SMS carries a link |

3. Turn it on per bank (off by default) and set the cost cap:
   ```sql
   UPDATE public.alert_rules SET sms_enabled = TRUE, max_sms_per_hour = 20 WHERE tenant_id = '<tenant_id>';
   ```
4. Give staff a phone number. `98765 43210` and `+91 98765 43210` both work (Indian numbers get `+91`):
   ```sql
   UPDATE public.profiles SET phone = '+919876543210' WHERE id = '<staff user id>';
   ```
5. Test: create a RED alert (for example a transaction above `large_txn_inr`). Within 2 minutes the dispatch
   response shows `"sms":{"enabled":true,"claimed":1,"sent":1,...}`, and:
   ```sql
   SELECT status, error, count(*) FROM public.sms_deliveries GROUP BY 1, 2;
   ```

Rules: only RED notifications from the last hour; one SMS per person per notification; Twilio answering `400`
(bad or blocked number) is final (`SKIPPED`); `401`, `429`, `5xx` and network errors are retried up to 3 times.
Deliveries over `max_sms_per_hour` are `SKIPPED` with `Hourly SMS cap reached.`

**India:** SMS to Indian numbers needs TRAI DLT registration (company, sender ID and the message template)
before carriers deliver it. Until then, test with a Twilio trial account and your own verified number.
