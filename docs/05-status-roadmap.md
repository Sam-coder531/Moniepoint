# Project Status & Roadmap

Honest, current status of what is implemented, what is scaffolded, and what is
planned. Updated alongside code changes.

## Legend

| Symbol | Meaning |
|---|---|
| ✅ | Implemented + covered by the automated test suite |
| 🟡 | Partially implemented (interface/scaffold exists, live wiring pending) |
| ⬜ | Planned (designed in docs/OpenAPI, not yet coded) |

## 1. Backend core (NestJS + PostgreSQL + Redis/BullMQ)

| Area | Status | Notes |
|---|---|---|
| PostgreSQL schema (7 migrations + seeds) | ✅ | Double-entry triggers, negative-balance guards, immutable ledger/audit, idempotency keys, CBN tier constraints |
| Double-entry ledger service | ✅ | FOR UPDATE row locking, idempotent posting, compensating reversals — race-tested |
| CBN limit policy engine | ✅ | Tier limits, deposit traps, 24h device cap, cash caps, watchlist, AML thresholds — pure + tested |
| Monnify webhook ingress | ✅ | HMAC-SHA512 raw-body, IP allowlist, unsigned-mode boot guard, inbox dedupe |
| Webhook processing worker | ✅ | Idempotent, ≤12 retries, auto-reversal on FAILED_DISBURSEMENT |
| Transfer orchestration | ✅ | All regulatory gates → name enquiry → debit → disbursement → reversal/TSQ |
| TSQ polling worker | ✅ | Backoff 30s→15m, 24h horizon, escalation to reconciliation |
| KYC 3-tier state machine | ✅ | Upgrade evidence matrix, downgrades, watchlist, PND workflows |
| Device security | ✅ | Single-device binding, OTP+biometric+PIN pairing, 24h ₦20k cap |
| Deposit-trap protection | ✅ | TIER_1/2 cap breaches → suspense + tier-upgrade prompt |
| PaymentRailAdapter + Monnify adapter | 🟡 | Code-complete; certified against Monnify sandbox pending credentials |
| HTTP controllers (auth, wallets, transfers, bills, savings, cards, business, POS, loans, disputes) | ⬜ | Fully specified in `api-contract/openapi.yaml`; domain services exist for transfers/KYC/ledger |
| Auth module (JWT, refresh rotation, OTP delivery, argon2id) | ⬜ | Schema ready (`users`, `otp_codes`, `auth_sessions`) |
| BullMQ live wiring | 🟡 | Queue contracts defined; TSQ/webhook schedulers are DI stubs until Redis wiring |
| Reconciliation worker | ⬜ | Tables ready (`reconciliation_runs`, `reconciliation_discrepancies`) |
| Rewards engine worker | ⬜ | Rules seeded in `reward_rules`; `rewards_ledger` ready |
| Loan underwriting + repayment sweeps | ⬜ | Tables ready (`loans`, `loan_offers`, `loan_sweep_events`) |
| Bill-vend orchestration | 🟡 | Adapter methods complete (validate/vend/requery); service + controllers pending |
| Savings interest accrual worker | ⬜ | Versioned APY config ready (`savings_apy_config`) |

## 2. Clients

| Area | Status | Notes |
|---|---|---|
| API contract (OpenAPI 3.1) + shared TS DTOs | ✅ | Single source of truth for all clients |
| Mobile app (React Native/Expo) | ⬜ | Complete screen/component maps in `docs/04-ui-component-tree.md` |
| Web admin / merchant portal (Next.js) | ⬜ | Complete route/component map in `docs/04-ui-component-tree.md` |

## 3. Infrastructure & compliance operations

| Area | Status | Notes |
|---|---|---|
| CI (typecheck, tests, SQL validation, money-type guard) | ✅ | `.github/workflows/ci.yml` |
| Deployment (Terraform, ALB, PgBouncer, static egress IP) | ⬜ | Architecture in `docs/01-architecture.md` |
| KMS/Secrets Manager PII envelope encryption wiring | 🟡 | Schema columns are BYTEA-ready; KMS integration pending |
| Monitoring/alerting (D06 egress drift, recon discrepancies, AML SLA) | ⬜ | Runbook topics listed in `docs/03-security-compliance.md` |
| NFIU filing integration (STR/CTR/ITR) | 🟡 | Auto-flag hooks tested; filing channel integration pending |
| NDPA DPO workflows | 🟡 | Tables + consent ledger ready; operational tooling pending |

## 4. Launch phases

1. **Phase 1 — MVP** (personal + business wallets, transfers, bills, cards):
   remaining = HTTP controllers, auth module, live queue wiring, Monnify sandbox
   certification, mobile app core screens.
2. **Phase 2 — SME**: Moniebook-lite retail module, business RBAC UI, statements.
3. **Phase 3 — Scale**: POS terminal push + fleet management, working-capital
   loans, full admin portal, reconciliation automation.

## 5. Before real transactions (hard requirements)

- Complete controller layer + auth, pass load tests against a real PostgreSQL
  cluster (not the test fakes) with failover drills.
- Monnify **sandbox → live** certification: static egress IP whitelisting,
  disbursement authorization flows (email OTP / TVC), webhook allowlisting.
- External penetration test; PCI-DSS scope review for card data; key management
  audit (KMS envelope encryption for BVN/NIN/PII).
- Operated by (or partnered with) a **CBN-licensed institution** — this codebase
  enforces the rules but does not confer a license. NIBSS/NIP access via sponsor
  bank or Monnify. Verify current CBN capital requirements for the chosen route.
- UAT with the compliance team: AML/NFIU filing dry-run, NDPA processes, DPO
  audit trail review.
