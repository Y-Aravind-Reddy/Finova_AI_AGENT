# Finova — KYC Enforcement Design (first real transfer/payment)

Status: **design only. KYC is NOT enforced today** (audit finding C-1, Critical). Nothing here has been built.

This document does not define or claim a transfer API. No money-moving operation exists in either repo yet.

## 1. Where things stand (verified)

- The only KYC check before a money action is in the browser: `checkKycGate` in the main repo (`CustomerCardsView.tsx:90`, `kycGate.ts`). It calls the `kyc_gate_check` RPC. A user who skips the UI or calls the API directly is not stopped.
- Card actions are stored in browser `localStorage`. They are not database operations.
- Authenticated users have only SELECT on `transactions`. No client-facing INSERT path exists, so today there is nothing to protect. **The gap opens the day a transfer or payment feature is added.**
- `kyc_gate_check` and `assert_kyc_verified` exist, but nothing in the database calls them on a write.

## 2. Rule

**Every operation that moves money or creates a payment must pass a KYC check inside the database, in the same transaction as the write.** A UI check is only for the user's convenience. The decision is made in SQL (security rule 9), never by the AI model.

## 3. Proposed boundary

One SECURITY DEFINER function per money-moving operation. Customers get **no** direct INSERT on `transactions`. Illustrative name: `public.request_transfer(...)`. The real name and parameters come with the product feature.

```
request_transfer(p_from_account uuid, p_to <beneficiary ref>, p_amount numeric(15,2),
                 p_currency text, p_idempotency_key text) RETURNS jsonb
SECURITY DEFINER  SET search_path = public, extensions, pg_temp
```

Steps, all in one transaction:

| # | Step | How |
|---|---|---|
| 1 | Authenticated customer | `v_uid := auth.uid()`; NULL → RAISE. Load `profiles` (role, tenant_id, status). Role must be CUSTOMER and status Active. Never take role or tenant from parameters (rule 1). |
| 2 | Tenant validation | The source account's `tenant_id` must equal the profile's `tenant_id`. The beneficiary is resolved within the same tenant, or through an approved cross-bank path defined later. |
| 3 | Account ownership | `SELECT … FROM customer_accounts WHERE id = p_from_account AND user_id = v_uid AND tenant_id = v_tenant FOR UPDATE`. If there is no row, return a generic error. Do not reveal whether the account exists. |
| 4 | KYC status | `PERFORM` the merged `kyc_gate_check(v_uid, 'transfer')` (see the ownership report). If not allowed, see step 7. |
| 5 | Input checks | Amount > 0, at most 2 decimals, known currency (`exchange_rates`), and the idempotency key is unique per user. A repeat key returns the first result. |
| 6 | Write | Insert the `transactions` row (status as the business defines it, for example `PENDING`). Balance changes, if any, happen in this same transaction. The existing `transactions_alert_check` trigger then runs the limit rules. |
| 7 | KYC hold | If KYC fails: **do not RAISE.** RAISE would roll back the `KYC_MISSING` alert and the notification that `kyc_gate_check` just wrote. Instead, return `{status:'HELD', code:'KYC01', message:'Please complete your KYC verification to continue.'}` with no transaction written. The alert, notification and `KYC_GATE_HELD` audit row commit. |
| 8 | Audit | Write an `audit_logs` row `TRANSFER_REQUESTED` (or `TRANSFER_HELD_KYC`) through `write_system_audit_log`, with the tenant, actor, account (masked) and amount. No risk scores. |
| 9 | Response to customer | Only a status and a friendly message. For a limit hold: "Your transaction is under routine review." (rule 8). |

**Grants.** `REVOKE ALL … FROM PUBLIC, anon; GRANT EXECUTE … TO authenticated`. No INSERT or UPDATE grant on `transactions` or `customer_accounts` for `authenticated`.

## 4. Atomicity and concurrency

- One function call is one transaction. The account row is locked with `FOR UPDATE`, so two parallel transfers from one account serialise. The daily-limit trigger then sees the first one.
- The idempotency key has a unique index on `(user_id, idempotency_key)`. A double click returns the same result.
- If the KYC status changes during the call, it has no effect: the check happens inside the transaction, after the lock.
- Errors other than a KYC hold RAISE, so nothing partial is stored.

## 5. Failure handling

| Failure | Behaviour |
|---|---|
| Not logged in / not CUSTOMER / not Active | RAISE `insufficient_privilege`; the API returns 403. |
| Account not owned or wrong tenant | RAISE a generic "account not available". |
| KYC not verified | Return HELD/KYC01; the alert, notification and audit commit; no money moves. |
| Rule trigger fails | The transaction still commits. `RULE_ENGINE_ERROR` is audited (already built in `20261223090000`). |
| DB unavailable | The website shows a generic retry message; nothing is written. |

## 6. Tests required before it ships (test project only)

1. A verified customer creates a transfer: one transaction row, one audit row.
2. An unverified customer: no transaction row; a HELD/KYC01 result; one `KYC_MISSING` alert, one notification and a `KYC_GATE_HELD` audit row, all committed.
3. A customer of tenant A using a tenant B account: rejected, and nothing is written.
4. Customer X using customer Y's account in the same tenant: rejected.
5. Staff roles and anon calling it: rejected.
6. The same idempotency key twice: one row.
7. Two parallel calls on one account: serialised (the `pg_locks` technique from the hardened lock test).
8. A direct `INSERT INTO transactions` as `authenticated`: permission denied.

## 7. What is needed from the owner

- The product definition of the first money-moving feature: transfer, bill payment or card top-up; beneficiary model; whether balances are kept in `customer_accounts`.
- Allowed statuses for new transactions and who approves held ones (approval workflow; owner instruction: no automatic approvals).
- Approval of D-3 (who owns the migration) and of the merged `kyc_gate_check`.

Until these exist, KYC stays **MISSING/UNSAFE** in the requirements matrix and must not be reported as enforced.
