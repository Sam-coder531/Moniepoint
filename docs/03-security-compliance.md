# Phase 5 — Security, Compliance & Automated Test Suite

## 1. Security architecture

| Layer | Control | Implementation |
|---|---|---|
| Transport | TLS 1.3 everywhere; HSTS; mTLS for partner callbacks | ALB + API gateway |
| AuthN | argon2id password + PIN hashes; JWT access (15m) + rotating refresh | `users.password_hash`, `auth_sessions` |
| AuthZ | KYC tier gates + business RBAC matrix + wallet PND states | `role_permissions`, guards |
| Device | Single ACTIVE device per user (partial unique index), fingerprint binding, new-device 24h cap | `devices`, `DeviceBindingGuard` |
| MFA | OTP + biometric + transaction PIN for sensitive actions (device pairing, limit increases, password resets) | `SensitiveActionGuard` |
| Webhooks | IP allowlist + HMAC-SHA512 raw-body signatures + constant-time compare + unsigned-mode boot guard | `monnify.webhook-security.ts` |
| PII | AES-256-GCM envelope encryption at rest (KMS), masked logging, NDPA consent ledger | `kyc_documents`, `ndpa_consents` |
| Money | kobo BIGINT, balanced double-entry, FOR UPDATE locks, idempotency keys, compensating reversals | `LedgerService` + DB triggers |
| Egress | Static NAT IP allowlisted for disbursements (D06 drift alert) | `MonnifyClient` error mapping |
| Audit | Append-only `audit_logs` (UPDATE/DELETE blocked by trigger) | DB trigger `trg_audit_immutable` |

### Webhook security detail (CRITICAL)

1. `assertWebhookSourceAllowed` — leftmost `X-Forwarded-For` must be in
   `WEBHOOK_IP_ALLOWLIST` (Live: `35.242.133.146`).
2. `verifyMonnifySignature` — `HMAC-SHA512(clientSecret, rawBody)` as exactly
   128 lowercase hex chars, compared with `crypto.timingSafeEqual`.
3. Sandbox does not sign webhooks: unsigned acceptance requires
   `ALLOW_UNSIGNED_SANDBOX_WEBHOOKS=true` **and** `NODE_ENV=sandbox`;
   `loadConfig()` throws at startup otherwise (process refuses to boot).
4. 200 OK only after verification; processing is async with ≤12 retries and
   `provider_event_id` dedupe.

## 2. AML / NFIU program (24-hour reporting)

| Report | Trigger | Hook |
|---|---|---|
| **CTR** | cash tx ≥ ₦5,000,000 (individual) / ₦10,000,000 (corporate) | `amlReportTypeFor` → `aml_reports` row with `filing_deadline_at = now()+24h` |
| **ITR** | international transfer ≥ $10,000 | same |
| **STR** | risk engine score ≥ threshold (velocity, structuring, watchlist) | `risk_events` → STR draft |

Cash withdrawal tracking (`cash_withdrawals`) enforces CBN 2026 rolling-week
caps (₦500k individual / ₦5m corporate; ATM ₦100k/day) with **no** deposit caps.

## 3. NDPA 2023 / GAID 2025

- Consent ledger (`ndpa_consents`) with policy versions and withdrawal support.
- Data subject requests (`data_subject_requests`): deletion is *statutorily
  held* while AML 5-year retention obligations apply (`statutory_hold`).
- All PII access writes an `audit_logs` row (DPO auditability).

## 4. Automated test suite

Located in `backend/test/` — run with `cd backend && npm test` (50 tests).

| Spec | Covers |
|---|---|
| `ledger.concurrency.spec.ts` | **Concurrent withdrawal races**: two ₦7k withdrawals against ₦10k (exactly one wins); 20-way debit storm (exactly 10 win, ledger balanced); unbalanced-journal rejection; idempotent retry + concurrent identical retries (single debit); compensating reversal restores wallet and is itself idempotent |
| `webhook.security.spec.ts` | **Signature spoofing**: forged sig, tampered body replay, wrong secret, uppercase-hex, malformed/missing signatures, unsigned-mode matrix (prod/staging/sandbox), IP allowlist + X-Forwarded-For handling, config boot guard |
| `tier-deposit-cap.spec.ts` | **TIER 1/2 deposit traps**: ₦300k/₦500k cap boundaries (exact ± 1 kobo), TIER_0 holds nothing, TIER_3 unlimited, outbound daily ceilings, institution-lower-than-CBN caps |
| `new-device-limit.spec.ts` | **24h ₦20,000 device cap** boundaries and expiry, weekly cash caps (₦500k/₦5m), ATM ₦100k/day, watchlist holds, name-enquiry mismatch block, CTR/ITR thresholds |
| `limits.integration.spec.ts` | Real-PostgreSQL integration (auto-skips without `TEST_DATABASE_URL`): genuine `SELECT … FOR UPDATE` race + deferred balanced-journal trigger |

The concurrency spec drives the **production `LedgerService`** through a
lock-faithful in-memory DB double (`test/support/fake-db.ts`) that models
row-lock blocking, idempotent unique-index conflicts, and transactional
rollback — removing the locking code from `LedgerService` makes the race
tests fail deterministically.

## 5. Threat-model notes (money-safety focused)

| Threat | Mitigation |
|---|---|
| Spoofed disbursement-confirmation webhook | HMAC raw-body + IP allowlist + unsigned-mode boot guard |
| Retry storm double-debits | API `idempotency_key` + ledger UNIQUE + webhook `provider_event_id` UNIQUE |
| TOCTOU balance race | `SELECT … FOR UPDATE` in deterministic order; DB CHECK + trigger as backstop |
| Provider says "failed" but money moved | Definitive vs Indeterminate classification; TSQ + reconciliation before any reversal; reversals only on definitive failure |
| Stolen session on new device | Device binding + OTP + biometric + PIN; old session invalidated; 24h cap limits blast radius |
| Balance-cap evasion via inbound spam | Deposit trap: hold in suspense + return-to-sender + tier-upgrade prompt |
| Insider tampering | Append-only ledger entries + audit logs (DB triggers block UPDATE/DELETE) |
