# Finova — Architecture Decisions (awaiting approval)

Date: 2026-12-23.

| Decision | Status |
|---|---|
| D-1 | **APPROVED 2026-12-23 — implemented in code** (not applied to any database) |
| D-2 | ON HOLD |
| D-3 | **APPROVED 2026-12-23 — Option 1** (main website repo owns migrations); consolidation not started, see below |
| D-4 | ON HOLD |
| D-5 | ON HOLD |

Each decision lists what it changes, where, the order of work after approval, and the risks. Decisions interact; see "Dependencies between decisions" at the end.

---

## D-1 — LARGE_TXN fires only *above* ₹10,00,000 — APPROVED, implemented

**Done (2026-12-23):** `>` in `20261223090000_rule_engine_hardening.sql` (header item 5); explainAlerts wording "above"; DB boundary test flipped (exactly 1,000,000 → none, 1,000,000.01 → alert); static test allows only this one changed line and asserts `>`. Mutation check: reverting to `>=` fails 2 static tests. The DB test has not run (no test database). Not applied to any database.

**Proposal.** A transaction of exactly ₹10,00,000 (after INR conversion) does **not** raise `LARGE_TXN`. Only an amount strictly greater than `alert_rules.large_txn_inr` does.

**Why.** The spec wording is "above ₹10 lakh". The live trigger uses `>=` (requirement R10 is PARTIAL for this reason). The other limit rules already use "greater than": `AMOUNT_LIMIT` fires when the day's total is `> daily_amount_limit_inr`.

**Current state (verified in code).**
- `transactions_alert_check` (migration `20261215090000`, copied unchanged into the new `20261223090000_rule_engine_hardening.sql`) has `IF v_amount_inr >= r.large_txn_inr`.
- `src/jobs/explainAlerts.ts` RULE_MEANING says "at or above".
- `tests/db/alertTriggers.test.ts` "large boundary" test pins the current `>=` behaviour on purpose.

**Implementation after approval.**
1. Change `>=` to `>` in `20261223090000_rule_engine_hardening.sql`. The file is not applied anywhere yet, so editing it is safe. Otherwise, add a new migration.
2. Change the explainAlerts wording to "above".
3. Flip the DB boundary test: exactly 1,000,000 → no alert; 1,000,000.01 → alert.
4. Update the static migration test that asserts the original lines are kept: it should allow this single intended change.
5. Update R10 in the requirements matrix.

**Risks.** Very low. One edge value stops alerting. `amount_to_inr` rounding can make a foreign amount land exactly on the limit; that case also becomes "no alert", which is consistent with the rule.

---

## D-2 — Separate COMPLIANCE_OFFICER role

**Proposal.** Add a sixth role, `COMPLIANCE_OFFICER`. It is tenant-scoped and read-mostly, with access to KYC records, fraud cases, alerts, the audit log of its own tenant and policy documents. It has no access to role assignment or tenant settings, and it never sees another tenant. The Compliance agent becomes reachable directly by this role, not only through the Main agent.

**Why.** Today compliance work is done by ADMIN or SUPER_ADMIN through `ask_agent`. That gives compliance staff more power than they need, which breaks least privilege.

**Impact (verified spread).**

| Place | Change needed |
|---|---|
| Main repo `supabase-schema.sql` enum `user_role_type` | `ALTER TYPE … ADD VALUE 'COMPLIANCE_OFFICER'`. The new value cannot be used in the same transaction, so it needs its own migration that runs first. |
| Main repo `get_auth_role()` and RLS policies (kyc_records, fraud_cases, audit_logs, alerts) | Add the role to the policies that should include it. |
| `notifications.chk_notifications_recipient` (defined in both repos) | Add the role to the allowed recipient list. |
| Main repo admin role-assign RPC (`20261138…`) | Decide who may grant this role (proposal: ADMIN of the same tenant and SUPER_ADMIN). |
| Main repo website routes and menus | New dashboard or route guard. Main repo work. |
| Agents `src/auth.ts` ROLES, `agentForRole` (exhaustive switch), `AGENT_ROLES.compliance` | Add the role and route it to the Compliance agent. |
| `kyc_gate_check` notification role | Optionally notify COMPLIANCE_OFFICER on KYC holds. |
| `match_ai_chunks` / `ai_knowledge_documents.allowed_roles` | Add the role to the relevant documents. |
| Railway RAG `config.py CANONICAL_ROLES` | Add the role. Railway rejects unknown roles. |

Role literals appear in about 23 main-repo migrations and 19 main-repo source files, so this is a cross-repo change.

**Implementation after approval.**
1. Enum migration (alone).
2. Policy and constraint migration.
3. Agents code and tests.
4. Railway config.
5. Website. It must be a coordinated release: a user with the new role and an old service is rejected by `auth.ts` with 403, which fails safe.

**Risks.**
- **Medium.** Enum values cannot be removed easily.
- A policy missed in one table either denies access (safe) or, if written loosely, leaks data. Each policy needs a cross-tenant RLS test.
- This depends on D-3: one migration owner must ship it.

---

## D-3 — One authoritative owner for shared Supabase objects and migrations — APPROVED (Option 1)

**What approval changes now (this repo):** new SQL written here is a *proposal* for the main website repo, not a migration this repo applies. CLAUDE.md conventions were updated to say so. The two unapplied files `20261223090000` and `20261223100000` are proposals to be copied into the main repo's history (keep their 14-digit versions; neither collides).

**Still blocked (needs the owner):** the consolidation steps need the live definitions (ownership report §4) from a schema-only copy, and every change to the main repo is made by the owner or in a session opened in that repo. Not done here: no file renumbered, no reconciliation migration written, main repo untouched.

**Proposal.**
- **Option 1, recommended:** make the **main website repo** (`finova-ai`) the single owner of the `supabase/migrations` history for the shared project.
- This repo (agents) stops shipping migrations and proposes SQL as PRs to the main repo, or as review files under `supabase/proposed/`.
- Every migration gets a unique 14-digit version.
- Objects currently defined twice get one definition each, chosen per `FINOVA_DATABASE_OWNERSHIP_REPORT.md`.
- **Option 2:** split by domain, with disjoint objects and version ranges. Not recommended, because the alert foundation objects are already shared by both domains.

**Why.**
- There are three version **collisions**: `20261218090000`, `20261221090000` and `20261222090000` have different content in each repo.
- `20261212090000` has the same name in both repos but different policies.
- Supabase CLI keys `schema_migrations` by version, so one repo's migration would be recorded as "applied" when it never was.
- Main's `20261212090000` would restore policies that hard-code an email address if it were re-run.
- Requirement R53 is UNSAFE ("one source of truth") for this reason.

**Implementation after approval.** See `FINOVA_DATABASE_OWNERSHIP_REPORT.md` → "Consolidation steps".
1. Read the live definitions in a **schema-only copy** (never production).
2. Pick the authoritative SQL.
3. Renumber the colliding versions.
4. Write one reconciliation migration that `CREATE OR REPLACE`s each shared object to its chosen definition.
5. Mark the superseded files as historical.

**Risks.**
- **High if done wrong.** Applying the reconciliation to production changes live policies.
- It must be reviewed and applied by the owner, after it passes in the test project (`FINOVA_TEST_ENVIRONMENT_GUIDE.md`).

---

## D-4 — Use the Railway RAG backend for policy answers, with safe fallback

**Proposal.**
- The Customer, Support and Compliance agents' `search_policy` tool calls the Railway RAG backend (`POST /chat`, with the user's own Supabase JWT forwarded) instead of Supabase pgvector `match_ai_chunks`.
- If Railway is down, slow (more than about 15 s) or returns `found:false`, the agent returns the existing safe answer (`POLICY_UNAVAILABLE`, added in this audit). It never invents policy.

**Facts that matter (verified in the main repo `rag-backend/`).**
- Railway verifies the JWT itself and loads role and tenant from `profiles`, so security rule 1 still holds.
- Its corpus is **different**: FAISS plus SQLite plus PDFs on the Railway disk. It is not `ai_document_chunks`. Documents must be uploaded there.
  - **Its storage needs a persistent Railway Volume, or the index is lost on redeploy.**
- It generates its own answer. The agent would pass that answer along as a quotation with its `sources[{document,pages}]`, not re-summarise it as fact.
- The voice path has **no user JWT** and must keep using `voice_search_public_policy`.
- `CANONICAL_ROLES` in Railway must be updated if D-2 is approved.

**Implementation after approval.**
1. Add `RAG_API_URL` to the environment (no secret: the user's JWT is the credential).
2. Add a new tool implementation behind a flag `POLICY_SOURCE=railway|supabase`, default `supabase`.
3. Add a timeout and the fallback.
4. Add tests with a faked HTTP server.
5. Switch the flag per environment.

**Risks.**
- **Medium.** Two corpora can disagree.
- Adds latency.
- Adds one more service that must stay awake.
- The user's JWT is sent to one more service. It is the owner's own service, over HTTPS.

**Open question for the owner:** is Railway the long-term corpus? Should `ai_document_chunks` be retired, or kept in sync?

---

## D-5 — Customer answers "No, this wasn't me"

**Proposal.** When a customer answers **NO** to "Was this you?" on a held or alerted transaction, the system does all of the following in **one database transaction**:
1. Records the response: who, when, which transaction and the answer. It writes `audit_logs` `CUSTOMER_DISPUTED_TXN`.
2. Raises a **RED** security alert (new rule code `CUSTOMER_DISPUTE`) for that tenant, deduplicated per transaction.
3. Opens an investigation case: a `fraud_cases` row, or a `support_tickets` row with a high-priority category if `fraud_cases` cannot be written by this path. **The owner chooses which.**
4. Notifies authorised staff of the same tenant: ADMIN and FINANCE_ANALYST, plus COMPLIANCE_OFFICER if D-2 is approved. RED alerts follow the existing email path, and the SMS path if it is enabled.
5. Tells the customer only: "Thanks — we've flagged this for our security team. Your transaction is under routine review." No scores, no thresholds.

**What it does NOT do:** it does not freeze the account, reverse money, block cards or change KYC. Each of those needs a human decision through a separate, approved workflow (owner instruction).

**Why a database function.** The answer must be recorded even if Render is asleep. The customer must only be able to answer for their **own** transaction, and RLS cannot express "insert an alert for my own transaction" without giving customers INSERT on alerts.

**Proposed shape (design only, not written):** `public.customer_report_transaction(p_transaction_id uuid, p_was_me boolean)`.
- SECURITY DEFINER, `search_path = public, extensions, pg_temp`.
- Checks `auth.uid()` = the transaction's customer user and that the profile is Active and in the same tenant.
- Takes a row lock on the transaction.
- Is idempotent: a second answer for the same transaction returns the first.
- Grants EXECUTE to `authenticated` only. Answering YES records the response and the audit row only.

**Needed from the owner before building:**
- Where "Was this you?" is shown (website screen, email or SMS link).
- Case table choice: `fraud_cases` columns (not yet verified for this use) or `support_tickets`.
- Whether YES closes the existing alert or only annotates it.

**Risks.**
- **Low to medium.** A new SECURITY DEFINER function needs strict ownership checks and tests: a customer of tenant A cannot report a tenant B transaction or another customer's transaction.

---

## Dependencies between decisions

- **D-3 first.** D-1 (SQL change), D-2 (enum and policies) and D-5 (new function) all add or change shared database objects. Without one migration owner they would add more duplicates.
- **D-2 ↔ D-4.** A new role must also be added to Railway `CANONICAL_ROLES`, or compliance officers get rejected by the RAG backend.
- **D-2 ↔ D-5.** The list of who is notified on a dispute depends on D-2.
- **D-1** is independent and can ship in the same migration as the other rule changes.

## Also pending owner input (not architectural decisions)

- **KYC enforcement (finding C-1):** cannot be built until a real money-moving operation exists. Design only: `FINOVA_KYC_ENFORCEMENT_DESIGN.md`.
- **Which `kyc_gate_check` and `secure_audit_log_handler` are live:** must be read from a schema-only copy. See the ownership report.
