# Moniepoint-Style Dual-Mode Fintech Platform (Nigeria)

Production-ready architecture, schema, backend, API contract, and test suite for a Nigerian
dual-mode fintech platform: **Personal Banking + Business Banking + POS/Agent Operations +
Savings + Bill Payments + Cashflow-Based Credit**, modeled on Moniepoint and built to CBN
2026 regulations (3-Tier KYC, BVN/mobile-app security mandates, cash withdrawal caps) and
NFIU/NDPA 2023 compliance.

## Project configuration

| Item | Value |
|---|---|
| Backend | NestJS (TypeScript) · PostgreSQL 16 · Redis 7 · BullMQ |
| Mobile | React Native (Expo) |
| Web Admin / Merchant Portal | Next.js |
| Payment & BaaS provider | Monnify by Moniepoint (Sandbox → Live) + Sponsor MFB/DMB |
| Launch scope | Phase 1 wallets/transfers/bills/cards · Phase 2 Moniebook-lite + RBAC · Phase 3 POS + loans |
| Deployment | AWS (ECS Fargate) behind ALB, static outbound NAT IP for disbursement whitelisting |

## Repository map

```
docs/
  01-architecture.md            Phase 1 — service boundaries, event flows, failure recovery
  02-data-model.md              Domain model & invariants narrative
  03-security-compliance.md     Phase 5 — security, AML/NFIU, NDPA program
  04-ui-component-tree.md       Phase 4 — mobile & web screen/component maps
db/
  migrations/*.sql              Phase 2 — complete PostgreSQL DDL (kobo BIGINT, double-entry)
backend/                        Phase 3 — NestJS modules (ledger, payments, transfers, kyc, devices…)
  test/*.spec.ts                Phase 5 — concurrency, webhook-spoofing, tier-cap, device-cap tests
api-contract/
  openapi.yaml                  Phase 4 — OpenAPI 3.1 contract
  dto/*.ts                      Phase 4 — shared TypeScript DTOs
```

## Non-negotiable financial invariants

1. All money is **integer kobo (BIGINT)** — never FLOAT/DOUBLE.
2. Every balance change posts a **balanced double-entry journal** (Σ debits == Σ credits).
3. Wallet updates take **pessimistic row locks** (`SELECT … FOR UPDATE`) in deterministic order.
4. Every financial endpoint carries an **idempotency key (UUID)** — retries never double-post.
5. Definitive external disbursement failure triggers an automatic **compensating reversal entry**.

## Quick start

```bash
cd backend && npm install && npm run test        # run the compliance/concurrency suite
psql "$DATABASE_URL" -f db/migrations/001_core_enums.sql   # apply migrations in order
```
