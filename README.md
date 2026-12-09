# Nigerian Dual-Mode Fintech Platform

A production-grade reference implementation of a Moniepoint-style fintech
platform for Nigeria: **Personal Banking · Business Banking · POS/Agent
Operations · Savings · Bill Payments · Cashflow-Backed Credit**, engineered
against **CBN 2026 regulations** (3-Tier KYC, BVN/mobile-app security mandates,
cash withdrawal caps) and NFIU/NDPA 2023 compliance.

> ⚠️ **Disclaimer** — This repository is an engineering reference and starter
> kit. It is **not** a licensed financial institution and does not by itself
> confer any banking, MFB, or payments licence. Operating a live payments or
> banking service in Nigeria requires CBN licensing, a sponsor bank/MFB
> relationship, NIBSS membership, and PCI-DSS certification. Regulatory
> obligations remain with the deploying institution. Use synthetic data only —
> never commit real BVN/NIN/PII.

## Tech stack

| Layer | Choice |
|---|---|
| Backend | NestJS (TypeScript) · PostgreSQL 16 · Redis 7 · BullMQ |
| Mobile | React Native (Expo) |
| Web admin / merchant portal | Next.js |
| Payment & BaaS | Monnify by Moniepoint (Sandbox → Live) + sponsor MFB/DMB |
| Deployment | AWS (ECS Fargate) · static outbound NAT IP for disbursement whitelisting |

## Non-negotiable financial invariants

1. All money is **integer kobo (`BIGINT`)** — floating-point is forbidden for
   balances and fees (branded `Kobo` type at compile time).
2. Every balance change posts a **balanced double-entry journal**
   (Σ debits == Σ credits), enforced again by a deferred DB constraint trigger.
3. Wallet updates take **pessimistic row locks** (`SELECT … FOR UPDATE`) in
   deterministic order — concurrent withdrawals cannot double-spend.
4. Every financial endpoint carries an **idempotency key (UUID)** — retries
   replay, never double-post.
5. A definitive external disbursement failure triggers an automatic
   **compensating reversal journal** restoring the wallet.

## Repository map

```
docs/
  01-architecture.md            Service boundaries, event-driven flows, failure recovery
  02-data-model.md              Domain model & data invariants
  03-security-compliance.md     Security layers, AML/NFIU program, NDPA, threat model
  04-ui-component-tree.md       Mobile & web screen/component maps
db/
  migrations/001–007            Complete PostgreSQL DDL (ledger, KYC, POS, credit, AML)
  seeds/                        System ledger accounts + reward rules
backend/
  src/ledger/                   Double-entry ledger (locking + idempotency)
  src/payments/                 PaymentRailAdapter, Monnify client/webhooks, NPS/USSD interfaces
  src/transfers/                Transfer orchestration + TSQ polling worker
  src/kyc/                      CBN 3-tier state machine
  src/devices/                  Single-device binding + 24h new-device cap
  src/compliance/               Pure CBN limit policies, deposit-trap guard
  test/                         50-test compliance suite (see below)
api-contract/
  openapi.yaml                  OpenAPI 3.1 contract
  dto/                          Shared TypeScript DTOs (kobo-string money)
```

## Quick start

```bash
# 1. Database (apply in order)
psql "$DATABASE_URL" -f db/migrations/001_core_enums.sql   # … through 007, then db/seeds/

# 2. Backend
cd backend
cp .env.example .env          # fill in Monnify sandbox credentials
npm install
npm run typecheck             # strict TS: noUnusedLocals, isolatedModules
npm test                      # 50 tests: races, webhook spoofing, tier traps, device caps

# 3. Real-Postgres integration tests (optional)
TEST_DATABASE_URL=postgresql://… npm run test:integration
```

## Compliance coverage (CBN 2026)

- **3-Tier KYC** — TIER_0 → TIER_3 with electronic BVN/NIN verification (never
  self-declared), liveness + photo ID at TIER_2, dual-auth + proof of address at
  TIER_3; automated downgrade/PND/watchlist workflows.
- **Deposit-trap protection** — inbound credits that would breach TIER_1/2
  cumulative balance caps (₦300k/₦500k) are held in suspense and returned with
  a tier-upgrade prompt.
- **May-2026 device rules** — one active device per user (hardware
  fingerprint), OTP + biometric + PIN pairing, hard ₦20,000 cap for 24 hours on
  a new device, 24-hour suspicious-BVN watchlist holds.
- **Cash withdrawal caps** — rolling week: ₦500,000 individual / ₦5,000,000
  corporate, ATM ₦100,000/day. No cumulative deposit caps.
- **AML/NFIU hooks** — auto STR/CTR (₦5m/₦10m cash)/ITR ($10k+) flags with
  24-hour reporting SLA; NDPA 2023 consent ledger + data-subject requests with
  statutory AML retention holds.

## Automated test suite

| Spec | Covers |
|---|---|
| `ledger.concurrency.spec.ts` | Concurrent withdrawal races (FOR UPDATE serialization), 20-way debit storm, idempotent retries, compensating reversals |
| `webhook.security.spec.ts` | HMAC-SHA512 signature spoofing matrix, raw-body tampering, unsigned-mode guard, IP allowlist |
| `tier-deposit-cap.spec.ts` | TIER 1/2 deposit-cap traps at ±1 kobo, daily outflow ceilings |
| `new-device-limit.spec.ts` | 24h ₦20,000 device cap, weekly cash caps, watchlist holds, name-enquiry mismatch |
| `limits.integration.spec.ts` | Real PostgreSQL: genuine row-lock races + deferred balanced-journal trigger |

## Security highlights

- Webhook ingress: source-IP allowlist + `monnify-signature` HMAC-SHA512 over
  the **raw body** (128 lowercase hex, constant-time compare). Unsigned
  sandbox mode is a **boot-time hard failure** outside `NODE_ENV=sandbox`.
- PII (BVN/NIN/account numbers) encrypted at rest; masked in logs; append-only
  `audit_logs` and `ledger_entries` (DB triggers block UPDATE/DELETE).
- Full security/threat model: [`docs/03-security-compliance.md`](docs/03-security-compliance.md).

## License

MIT — see [LICENSE](LICENSE).
