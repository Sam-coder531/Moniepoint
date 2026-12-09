# Security Plan — Server-Side OTP, Transaction PIN & Biometric Verification

> Reference architecture for the authentication and sensitive-action controls of
> the dual-mode financial platform. The implementation in `backend/src/auth/verification.service.ts`
> + `backend/src/devices/device.service.ts` follows this plan.

## 1. Threat model (what this plan defends against)

| Threat | Example | Control |
|---|---|---|
| Client-flag spoofing | Attacker sets `x-tx-pin-verified: true` | **Flags removed.** Clients submit credentials (PIN, OTP code, signed assertion); validity is decided server-side only |
| OTP interception/reuse | SMS code read by malware, replayed | Single-use consumption (atomic UPDATE `WHERE consumed_at IS NULL`), 5-minute expiry, 3-attempt limit, purpose-scoped |
| PIN brute force | Script tries 0000–9999 | scrypt KDF, per-attempt audit, escalating counter, **lockout at 5 failures** (`PIN_LOCKED`, 423) |
| Biometric replay/forgery | Client crafts `biometricVerified: true`, or replays a captured assertion | Assertion = signature over `userId\|deviceId\|nonce\|timestamp` verified against a **public key registered server-side at pairing** (`devices.attestation_key`); ±2-minute window; nonce consumed once |
| Device takeover | Thief pairs a new device | Pairing requires PIN + OTP + biometric **together**; previous device revoked + sessions invalidated in the same transaction; 24h new-device caps |
| Account enumeration | Timing attacks on PIN compare | `timingSafeEqual` for all secret comparisons |
| Webhook forgery | Fake provider callbacks credit wallets | IP allowlist + HMAC-SHA512 over raw body + provider-event-id dedupe (`webhook-security.service.ts`) |
| Replay of idempotent calls | Double-spend by retrying `/transfers` | Idempotency registry with request-hash conflict detection; replay returns the original result |

## 2. Credential flows

### 2.1 Transaction PIN
- **Set/changed:** only after an authenticated session + fresh OTP; stored as
  `users.transaction_pin_hash` — scrypt (N=16384, r=8, p=1) with per-user salt;
  production deployments may swap in argon2id (`@node-rs/argon2`) — the store
  format `kdf$N$r$p$salt$hash` is migration-friendly.
- **Verified:** `VerificationService.verifyTransactionPin()` on every sensitive
  action. 5 consecutive failures → `PIN_LOCKED` (support review; audit trail).

### 2.2 OTP
- 6-digit, generated with CSPRNG, **hashed at rest** (HMAC of the code),
  delivered over the user's registered channel only.
- Single-use: consumed atomically on success; wrong codes burn attempts.
- Purposes are scoped (`TX_AUTH`, `DEVICE_PAIR`, `BVN_UNLINK`, …); an OTP
  issued for one purpose can never satisfy another.

### 2.3 Biometric
- Platform authenticator (device secure enclave / biometric) signs a canonical
  payload `userId|deviceId|nonce|timestamp`.
- The verification key is **registered server-side during device pairing**
  (`devices.attestation_key`) — the trust root lives in the database, not the
  client. Stolen assertions expire in ±2 minutes and nonces are single-use.

## 3. Sensitive-action guard (replaces the client-flag design)

Previously the guard read `x-tx-pin-verified` / `x-mfa-verified` /
`x-biometric-verified` headers and trusted them — **spoofable by any HTTP
client**. The guard now consumes raw credentials and verifies them server-side:

```
POST /devices/:id/activate  (or any SensitiveActionGuard route)
Headers:
  x-tx-pin: <PIN>
  x-mfa-code: <OTP>
  x-biometric-assertion: {"userId":..,"deviceId":..,"nonce":..,"timestampMs":..,"signature":..}
```

Each credential is verified independently; failure of any one returns
`403 MFA_REQUIRED`. Every attempt (pass or fail) is written to `audit_logs`.

## 4. Supporting controls (already in the codebase)

- **Webhook pipeline:** IP allowlist (live Monnify egress), HMAC-SHA512 raw-body
  verification with `timingSafeEqual`, provider-event-id idempotency, BullMQ
  retries with exponential backoff (TSQ re-query, never blind auto-reversal).
- **Ledger integrity:** single atomic transaction per journal, `SELECT FOR
  UPDATE`, DB check constraint `Σdebits = Σcredits` on a DEFERRABLE trigger,
  integer kobo (`BIGINT`) end to end.
- **Device binding:** one ACTIVE device per user, device fingerprint pins
  sessions, 24h new-device transfer caps (CBN May-2026), revocation cascade.
- **KYC state machine:** tier transitions with re-verification deadlines and
  automatic downgrades (NIN revalidation, address verification, BVN watchlist).
- **Auth base:** JWT access + refresh rotation with reuse detection, Argon2id
  passwords, dynamic login throttling (sharp 15-minute windows, progressive
  lockouts), session registry.

## 5. Operations & key management

- Secrets (webhook secret, JWT keys, attestation pepper) come from a managed
  secret store / environment injection — never committed (see `docs/03-deployment-architecture.md`).
- Audit logs are append-only; OTP/PIN secrets are stored hashed, never logged.
- Pen-test checklist before live: webhook forgery attempts, MFA bypass attempts
  (header tampering), OTP brute force, device-pairing abuse, idempotency replay
  storms.

## 6. Rollout plan

1. **Dev:** current implementation (`VerificationService`, upgraded
   `SensitiveActionGuard`, upgraded `DeviceService`) — done.
2. **Staging:** wire real SMS/email OTP delivery (provider adapter), swap scrypt
   → argon2id if required by policy, external pen-test.
3. **Live:** enable `PIN_LOCKED` support workflow, monitor
   `AUTH.*_FAILED` audit rates as alerting signals.
