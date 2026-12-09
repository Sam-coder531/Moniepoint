# Database

Apply in lexical order, then the seed:

```bash
psql "$DATABASE_URL" -f db/migrations/001_core_enums.sql
psql "$DATABASE_URL" -f db/migrations/002_identity_kyc.sql
psql "$DATABASE_URL" -f db/migrations/003_ledger_wallets.sql
psql "$DATABASE_URL" -f db/migrations/004_banking_products.sql
psql "$DATABASE_URL" -f db/migrations/005_business_pos.sql
psql "$DATABASE_URL" -f db/migrations/006_credit_disputes.sql
psql "$DATABASE_URL" -f db/migrations/007_audit_compliance.sql
psql "$DATABASE_URL" -f db/seeds/001_system_accounts.sql
```

## Invariants enforced at the schema level

| Invariant | Mechanism |
|---|---|
| Σ debits == Σ credits per journal | `trg_balanced_journal` — CONSTRAINT trigger, DEFERRABLE INITIALLY DEFERRED |
| No negative wallet balances | `prevent_negative_wallet_balance` trigger + `wallets_non_negative_*` CHECKs |
| Ledger entries immutable | `trg_entries_immutable` blocks UPDATE/DELETE |
| Audit logs immutable | `trg_audit_immutable` blocks UPDATE/DELETE |
| Idempotent postings | `uq_ledger_tx_idempotency` UNIQUE on `ledger_transactions(idempotency_key)` |
| One ACTIVE device per user | partial UNIQUE index `uq_devices_one_active_per_user` |
| All money in kobo | every amount column is `BIGINT` + `assert_kobo` CHECK guards |
| KYC tier evidence gates | `kyc_tier{,2,3}_requires_*` CHECK constraints |
| 120-day dispute window | `disputes_120_day_window` CHECK |
| Adult onboarding | `users_dob_adult_check` (18+) |
| Non-overlapping limit/APY windows | `EXCLUDE USING gist` on effective-dated config tables |
