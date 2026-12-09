# Phase 2 — Domain Model & Data Invariants (narrative)

This document accompanies the executable DDL in `db/migrations/`. It explains
*why* the model is shaped the way it is.

## Aggregate map

```
User ──1:1── KycProfile (tier state machine, watchlist, addresses)
User ──1:N── Device ──1:N── AuthSession        (ONE ACTIVE device at a time)
User ──N:M── Business (via BusinessMember: 5 roles)
User ──1:N── Wallet ──1:1── LedgerAccount ──1:N── LedgerEntry ──N:1── LedgerTransaction
User ──1:N── VirtualAccount, Card, SavingsGoal, Loan, Dispute, Transfer, Beneficiary
Business ──1:N── PosTerminal, TerminalTransaction, ExpenseCard, Retail*
```

## Money representation

Every monetary column is `BIGINT` **kobo** (`1 NGN = 100 kobo`), guarded by
`assert_kobo()` CHECKs and the branded `Kobo` type in the backend. JSON APIs
carry kobo as decimal **strings** (`KoboString`) because JSON numbers cannot
represent int64 safely. Formatting to `₦1,234.56` happens only at the
presentation edge.

## Why two balance columns on `wallets`

* `available_balance_kobo` — spendable now.
* `ledger_balance_kobo` — includes in-flight holds (`>= available` enforced).
  When a disbursement is indeterminate (timeout/D06), the debit has already
  posted to suspense; if the wallet portion is held, the split between these
  two columns preserves the customer's view without breaking the journal.

## Journal lifecycle

```
POST journal (idempotency_key UNIQUE)
   ├─ conflict? → replay original (safe retry)
   ├─ lock wallets ORDER BY id FOR UPDATE   ← serializes concurrent debits
   ├─ validate ΣΔ == 0 and no negative balances
   ├─ insert ledger_entries (append-only)
   └─ update wallet balances
COMMIT → deferred constraint trigger re-validates Σ debits == Σ credits
```

Failure of an external disbursement posts a **compensating reversal**: the
mirror journal (directions flipped) referencing `reversal_of_id`, and the
original flips to `REVERSED`. Reversals are themselves idempotent.

## KYC tier machine

Evidence requirements are enforced twice: application-side (`KycService.assertEvidence`)
and schema-side (`kyc_tier*_requires_*` CHECKs). Downgrade paths are first-class
transitions (`NIN_REVALIDATION_FAILED`, `ADDRESS_REJECTED`, `BVN_WATCHLIST`,
`LEGACY_UNLINKED_FUNDED` → PND), never silent tier edits.

## Effective-dated configuration

Tier limits (`tier_limit_configs`), savings APY (`savings_apy_config`), and
merchant fees (`merchant_fee_schedules`) are versioned, effective-dated rows
with `EXCLUDE USING gist` non-overlap constraints — **never hardcoded**, so a
CBN circular only needs a config insert, not a deploy.

## Offline-first retail (Moniebook-lite)

Retail tables carry `client_updated_at` watermarks and client-generated UUIDs;
`retail_stock_movements` is append-only. Sync resolves by last-writer-wins on
the watermark with movement replay for stock accuracy.
