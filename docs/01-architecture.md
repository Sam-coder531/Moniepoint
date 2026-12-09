# Phase 1 — System Architecture & Domain Model

## 1. High-level topology

```
                            ┌────────────────────────────────────────────────────────┐
                            │                     EDGE / WAF (AWS)                   │
                            │   ALB + AWS WAF · TLS 1.3 · mTLS for partner callbacks │
                            └───────────────┬────────────────────────────────────────┘
                                            │
        ┌──────────────┬────────────────────┼─────────────────────┬──────────────────┐
        │              │                    │                     │                  │
┌───────▼──────┐ ┌─────▼──────┐  ┌──────────▼─────────┐  ┌────────▼────────┐  ┌─────▼──────┐
│  Mobile API  │ │  Web BFF   │  │  Webhook Receiver  │  │  USSD Gateway   │  │ Partner API│
│  (NestJS)    │ │  (Next.js  │  │  (NestJS, raw-body)│  │  Adapter        │  │ (PSDP/     │
│  /api/v1/*   │ │   SSR)     │  │  /webhooks/monnify │  │  (session FSM)  │  │  ISO20022) │
└───────┬──────┘ └─────┬──────┘  └──────────┬─────────┘  └────────┬────────┘  └─────┬──────┘
        │              │                    │  enqueue            │                 │
        └──────────────┴───────┬────────────┴──────────┬──────────┴─────────────────┘
                               │                       │
                        ┌──────▼──────┐         ┌──────▼──────────────────────────────┐
                        │  Core API   │         │  Redis 7 + BullMQ                  │
                        │  Services   │◄───────►│  queues: webhook-events, transfers, │
                        │ (NestJS     │         │  tsq-poll, reconciliation, rewards, │
                        │  modular)   │         │  notifications, loan-sweeps         │
                        └──────┬──────┘         └─────────────────────────────────────┘
                               │
              ┌────────────────┼───────────────────┬──────────────────┐
              │                │                   │                  │
      ┌───────▼──────┐ ┌───────▼───────┐  ┌────────▼────────┐ ┌──────▼──────────┐
      │ PostgreSQL 16│ │ Object store  │  │ Provider Adapters│ │ Risk / Watchlist│
      │ (primary +   │ │ (S3: KYC docs,│  │ PaymentRailAdapter│ │ Engine (rules + │
      │  read replica│ │  receipts,    │  │ ├ MonnifyAdapter │ │  score hooks)   │
      │  + PgBouncer)│ │  statements)  │  │ ├ NpsIso20022    │ └─────────────────┘
      └──────────────┘ └───────────────┘  │ └ UssdGateway    │
                                          └────────┬────────┘
                                                   │ static outbound NAT IP (allowlisted)
                                          ┌────────▼────────┐
                                          │ Monnify / NIBSS │
                                          │ Sponsor MFB/DMB │
                                          └─────────────────┘
```

## 2. Service boundaries (bounded contexts)

| Context | Owns | Never touches |
|---|---|---|
| **Identity & Access** | users, credentials, sessions, OTP, transaction PIN, device registry/binding | ledger balances |
| **KYC & Compliance** | kyc_profiles, tier state machine, doc capture, revalidation, watchlist, limits config | money movement |
| **Ledger** | ledger_accounts, ledger_transactions, ledger_entries, wallet balances, idempotency | provider HTTP calls |
| **Payments (rail)** | PaymentRailAdapter, virtual accounts, disbursements, name-enquiry, TSQ, webhooks | business rules on limits |
| **Transfers & Billings** | transfer orchestration, bill vend lifecycle, beneficiaries, scheduled sweeps | journal posting format |
| **Cards** | card lifecycle, channel toggles, per-channel limits, freeze/block, PIN ops | KYC decisions |
| **Business & RBAC** | businesses, business_members, roles/permissions, expense cards, statements | personal wallet policy |
| **POS & Agent Network** | terminals (MINI/SMART), agent/cluster hierarchies, fee schedules, push-checkout, self-service tickets | ledger internals |
| **Savings & Rewards** | savings_goals, auto-save schedules, APY config (versioned), rewards_ledger, honeymoon/referral rules | KYC tiers |
| **Credit** | cashflow underwriting signals, loan offers, loan state machine, repayment sweeps | direct ledger writes (must go via Ledger) |
| **Disputes & Recon** | disputes/chargebacks, SLA clocks, reconciliation worker, discrepancy queue | user auth |
| **Audit & Data Protection** | audit_logs (append-only), NDPA consent, DSR workflows, log masking | domain mutations |

Every context talks to money **only through the Ledger service**. No service writes
`ledger_entries` directly.

## 3. Domain model (aggregate view)

```
User 1──* Device (single ACTIVE mobile device at a time)
User 1──1 KycProfile (tier state machine, watchlist status)
User 1──* BusinessMembership *──1 Business
User 1──* Wallet (NGN personal; per-business wallets keyed by business_id)
Wallet 1──1 LedgerAccount (ACCOUNT_TYPE = WALLET)
LedgerAccount 1──* LedgerEntry *──1 LedgerTransaction (balanced journal)
User 1──* VirtualAccount (reserved accounts; income-split config)
User 1──* Card, SavingsGoal, Loan, Dispute
Business 1──* PosTerminal (serial-unique), ExpenseCard, FeeSchedule versions
```

### Money representation

* **All amounts are BIGINT kobo.** `1 NGN = 100 kobo`. Application code uses a branded
  `Kobo` type (`type Kobo = bigint`), never `number` floats, never `NUMERIC` floats.
* Display formatting (`₦1,234.56`) happens only at the presentation edge.

## 4. Double-entry ledger design

System accounts (seeded, immutable):

| account_code | purpose |
|---|---|
| `SYS_CASH_MN` | provider/collection cash (Monnify virtual-account inflow) |
| `SYS_SETTLEMENT` | merchant/agent settlement clearing |
| `SYS_FEE_INCOME` | platform fee income |
| `SYS_REWARDS_EXPENSE` | cashback/rewards expense |
| `SYS_INTEREST_EXPENSE` | savings interest expense |
| `SYS_LOAN_RECEIVABLE` | loan principal receivable |
| `SYS_LOAN_INTEREST_INCOME` | loan interest income |
| `SYS_SUSPENSE` | in-flight suspense (vend/disbursement pending) |
| `SYS_REVERSAL_CLEARING` | compensating reversals clearing |

**Journal posting contract** (single code path — `LedgerService.postJournal`):

1. Open a DB transaction; `INSERT ledger_transactions` with `idempotency_key` (UNIQUE) — a
   conflict returns the original transaction (safe retry).
2. Lock every affected wallet account **in deterministic order** (`ORDER BY account_id`) with
   `SELECT … FOR UPDATE` to serialize concurrent debits.
3. Assert `Σ debits == Σ credits` and non-negative resulting spendable balances
   (DB CHECK + application guard + `prevent_negative_balance` trigger as defense-in-depth).
4. Insert `ledger_entries`, update `wallet_balances`, commit.

## 5. Event-driven flows (BullMQ queues)

| Queue | Producers | Consumers | Notes |
|---|---|---|---|
| `webhook-events` | Webhook Receiver | MonnifyWebhookWorker | 200 OK only after HMAC verify; idempotent; ≤12 retries |
| `transfers` | TransferOrchestrator | TransferWorker | disbursement + compensation on definitive failure |
| `tsq-poll` | TransferWorker / Reconciliation | TsqWorker | Transaction Status Query backoff polling |
| `reconciliation` | cron (5 min) | ReconciliationWorker | PENDING vs provider settlement; flags discrepancies |
| `rewards` | ledger commits | RewardsWorker | cashback/honeymoon/referral rules |
| `notifications` | all domains | NotificationWorker | email/SMS/push; masked PII in logs |
| `loan-sweeps` | settlement events | LoanSweepWorker | repay from incoming business settlements |
| `kyc-revalidation` | cron / admin | KycRevalidationWorker | NIN revalidation, watchlist pulls |

### Failure-recovery strategy

| Failure | Detection | Recovery |
|---|---|---|
| Disbursement API **definitive** failure (e.g. invalid account) | adapter throws `DefinitiveFailureError` | automatic **compensating reversal journal** (`SYS_REVERSAL_CLEARING`), user notified, status `FAILED` |
| Disbursement API **timeout / unknown** | adapter throws `IndeterminateError` | hold in `PENDING`, enqueue TSQ polling with exponential backoff (30s→15m, up to 24h), then reconciliation sweep |
| Provider webhook lost | reconciliation worker gap detection | TSQ poll discovers terminal state and settles idempotently |
| Worker crash mid-job | BullMQ stalled-job detection | job redelivered; idempotency keys make reprocessing safe |
| Double webhook delivery | `webhook_events.provider_event_id` UNIQUE | second delivery discarded as duplicate |
| Redis outage | queue enqueue failure | financial API degrades to synchronous settle-or-pend; ledger state always source of truth in Postgres |
| Region loss | RDS Multi-AZ + cross-region replica | PITR restore; ledger is append-only so replay is deterministic |

**Exactly-once money effect** is achieved with *at-least-once delivery + idempotent consumers*
(idempotency keys at API edge, `provider_event_id` at webhook edge, journal reference
uniqueness at ledger edge).

## 6. CBN 2026 compliance engine (runtime)

* **3-Tier KYC state machine** — `TIER_0 → TIER_1 → TIER_2 → TIER_3` with dual-approval at
  Tier 3, automated downgrade/freeze paths (`DOWNGRADE_NIN_REVALIDATION_FAILED`,
  `WATCHLIST_HOLD`, `PND_LEGACY_UNLINKED`).
* **Deposit trap protection** — inbound credit that would breach TIER_1/2 cumulative balance
  caps is held in `SYS_SUSPENSE` and returned to sender with an instant tier-upgrade prompt.
* **May-2026 device rules** — single active device per user (hardware fingerprint), new-device
  24-hour ₦20,000 cap, 24-hour suspicious-BVN `WATCHLIST_HOLD`.
* **Cash withdrawal caps** — rolling-week tracker: ₦500,000/week individual (ATM ₦100,000/day),
  ₦5,000,000/week corporate. No cumulative deposit caps.
* **AML/NFIU** — auto STR/CTR (₦5m individual / ₦10m corporate cash)/ITR ($10k+) event hooks
  with 24-hour reporting SLA.

## 7. Deployment & environments

* **Environments:** `sandbox` (Monnify sandbox, `ALLOW_UNSIGNED_SANDBOX_WEBHOOKS=true`),
  `staging`, `production` (Live keys; `ALLOW_UNSIGNED_SANDBOX_WEBHOOKS` **must** be false or
  the process refuses to boot).
* **Egress:** all provider calls leave through a static NAT IP (allowlisted by Monnify for
  disbursement — D06 error class maps to an ops alert if the IP drifts).
* **Secrets:** AWS Secrets Manager/KMS envelope encryption for BVN/NIN/PII columns
  (`pgcrypto` AES-256-GCM at rest + application-level field encryption).
* **Scale:** stateless API pods; PgBouncer transaction pooling; read replicas for statements
  and analytics; ledger writes pinned to primary.
