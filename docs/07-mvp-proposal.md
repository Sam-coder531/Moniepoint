# MVP Proposal — Scope, Milestones, Acceptance & Commercial Terms

> Scope and delivery plan for the MVP of the dual-mode financial platform
> (client-facing super-app + business dashboard + agent/POS network, built on the
> reference backend in this repository). Commercial figures are agreed
> separately; this document fixes **scope, acceptance, timeline and payment
> structure**.

## 1. MVP scope

### In scope (MVP)
- **Customer app (Flutter):** onboarding + BVN/NIN KYC tiering, wallet,
  virtual accounts (funded via provider collections), transfers with name
  enquiry, bill payments & airtime (provider aggregators), savings
  (fixed/flexible targets), cards management, loans (credit scoring hook),
  transaction history/receipts, notifications, 24/7 in-app support.
- **Business dashboard (web):** business onboarding, roles & permissions,
  bulk transfers (CSV), collections/virtual accounts, settlement & reconciliation
  views, invoicing, payroll-lite, transaction export.
- **Agent/POS network:** Float deposit → cash-out (withdraw/deposit) with
  commission engine, terminal management, agent hierarchy & liquidity controls.
- **Backend (this repo's reference implementation as the base):** ledger &
  double-entry journal, transfers orchestrator + TSQ, webhooks, compliance
  limits (CBN tiers), MFA/device binding, audit — hardened and integrated with
  real providers.
- **Integrations:** KYC provider (BVN/NIN), card processor, licensed
  bank/MFB partner (settlement accounts), bill-payment aggregator, Monnify
  (collections + payouts).
- **Compliance & ops:** CBN-aligned limits (configurable), AML watchlist hooks,
  support tooling (disputes, PND/AML flags), audit exports.

### Explicit exclusions (MVP)
- Company incorporation and the **microfinance bank licence application**
  (12–24 months) — the MVP runs under a licensed partner (bank/MFB) sponsorship
  with segregated accounts.
- NIBSS NIP direct membership (comes with the licence/sponsor arrangement).
- Crypto, cross-border remittance/forex, investment products, credit scoring
  from scratch (uses provider scoring or simple rules initially).
- Full agent network build-out (only the MVP float/commission subset).
- BI/data platform, native multi-language support beyond EN + major Nigerian
  languages, hardware POS device firmware.

## 2. Milestones, deliverables & acceptance tests

| Milestone | Deliverables | Acceptance tests |
|---|---|---|
| **M0 — Foundations** (weeks 1–2) | Cloud env (AWS, EU/SA region), CI/CD, secrets, sandbox accounts (KYC, cards, billing, Monnify), ledger service wired to real PostgreSQL | `npm ci && npm test` green (63 tests); migrations apply clean on a fresh DB; webhook sandbox round-trip posts a balanced journal |
| **M1 — Core money movement** (weeks 3–6) | Auth + KYC tiering, wallet + virtual accounts, transfers + name enquiry, webhooks + TSQ, limits engine, MFA/device binding | E2E demo suite (6 scenarios: deposit, transfer, failed-transfer reversal, concurrency, ledger audit, integration) green against a real DB; idempotent retries debit exactly once; concurrent debits never overdraw |
| **M2 — Customer super-app** (weeks 7–12) | Flutter app (all MVP screens), bill pay & airtime, savings, cards, loans entry, notifications | UAT script: onboard → fund → transfer → bill pay → savings deposit, each with receipt + balance coherence (wallet == ledger) |
| **M3 — Business dashboard** (weeks 10–14) | Web dashboard, bulk transfers, roles/permissions, settlement & recon views, exports | Bulk transfer of 500 rows: all-or-nothing semantics per row, rejected rows report reasons; permission tests (role A cannot see role B data) |
| **M4 — Agent/POS + hardening** (weeks 12–16) | Agent flows (float, cash-out, commissions), terminal management, pen-test fixes, load test, ops runbooks | Agent cash-out commissions settle to correct ledgers; p95 transfer API < 800 ms at projected load; zero open criticals from pen-test |
| **M5 — Pilot** (weeks 17–20) | Closed beta on partner sandbox → limited live, support tooling, monitoring/alerts | Pilot exit criteria: 2 weeks of live traffic with 0 ledger imbalance events, 100% webhook reconciliations matched |

Milestones overlap where noted (M3 starts during M2; M4 during M3).

## 3. Timeline (indicative)

- **20 weeks (≈5 months)** from kickoff to pilot exit with the team below.
- Licensing path runs in parallel (sponsor-bank arrangement for MVP; MFB
  licence application prepared alongside, 12–24 months).

## 4. Team & ownership

- **Team:** full-stack/backend (2), mobile (Flutter) (2), web dashboard (1),
  DevOps/SRE (1), QA/automation (1), product/design (1), compliance advisor
  (part-time/consulting).
- **Source code ownership:** all custom source code is delivered to the client
  under the MIT licence (see `LICENSE`) and hosted in the client's GitHub
  organisation — the client owns 100% of the custom code.
- **Third-party accounts** (AWS, Monnify, KYC provider, card processor,
  Apple/Google developer accounts, domain/DNS) are **registered in the client's
  company name** with company billing and 2FA under client control. Contractor
  access is via least-privilege IAM roles, revocable at any time.

## 5. Commercial terms (structure)

- **Milestone-based payments:** 20% at kickoff (M0), 30% at M1 acceptance,
  30% at M2+M3 acceptance, 20% at pilot exit (M5). Each payment is due on
  written acceptance of the milestone's acceptance tests.
- **Monthly running costs** (cloud, third-party SaaS, SMS/OTP, monitoring) are
  paid directly by the client to the providers — estimates provided separately.
- **Warranty:** 60-day post-launch warranty on delivered code (defects at no
  cost); ongoing support/retainer optional.

## 6. Risks & assumptions

- Assumes a licensed partner (bank/MFB) arrangement is secured by M1 — if the
  licence path is used instead, add 12–24 months before live money movement.
- Assumes BVN/NIN KYC provider APIs are provisioned (business account KYC is
  provider-dependent).
- Provider sandbox→live parity (Monnify, cards) verified in M0 to de-risk M1.
