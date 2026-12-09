-- ============================================================================
-- 003_ledger_wallets.sql — wallets, ledger_accounts, ledger_transactions,
-- ledger_entries, api idempotency, webhook inbox.
--
-- INVARIANTS ENFORCED HERE (defense-in-depth on top of the application):
--   1. Σ debits == Σ credits per ledger_transaction   (deferred constraint trigger)
--   2. wallet balances can never go negative          (row trigger + CHECK)
--   3. ledger_entries are immutable                   (update/delete blocked)
--   4. idempotency_key is UNIQUE per posting          (safe retries)
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- ledger_accounts
-- ---------------------------------------------------------------------------
CREATE TABLE ledger_accounts (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_code        VARCHAR(40) NOT NULL UNIQUE,    -- e.g. WALLET:u:<uuid>, SYS_FEE_INCOME
    account_type        ledger_account_type NOT NULL,
    normal_balance      account_direction NOT NULL,     -- WALLET/SYS_* expenses = DEBIT-normal; income/liability = CREDIT-normal
    owner_user_id       UUID REFERENCES users(id),
    owner_business_id   UUID,                           -- FK added in 005
    currency            currency_code NOT NULL DEFAULT 'NGN',
    is_system           BOOLEAN NOT NULL DEFAULT FALSE,
    is_active           BOOLEAN NOT NULL DEFAULT TRUE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT one_owner CHECK (
        (owner_user_id IS NOT NULL)::INT + (owner_business_id IS NOT NULL)::INT <= 1
        OR is_system
    )
);
CREATE INDEX idx_ledger_accounts_owner_user ON ledger_accounts(owner_user_id);
CREATE INDEX idx_ledger_accounts_owner_biz  ON ledger_accounts(owner_business_id);

-- ---------------------------------------------------------------------------
-- wallets — spendable balance lives here, ALWAYS consistent with the ledger
-- ---------------------------------------------------------------------------
CREATE TABLE wallets (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                   UUID REFERENCES users(id),
    business_id               UUID,                          -- FK added in 005
    owner_type                wallet_owner_type NOT NULL,
    ledger_account_id         UUID NOT NULL UNIQUE REFERENCES ledger_accounts(id),
    currency                  currency_code NOT NULL DEFAULT 'NGN',
    available_balance_kobo    BIGINT NOT NULL DEFAULT 0,
    ledger_balance_kobo       BIGINT NOT NULL DEFAULT 0,     -- includes in-flight (PENDING) holds
    status                    wallet_status NOT NULL DEFAULT 'ACTIVE',
    daily_outflow_used_kobo   BIGINT NOT NULL DEFAULT 0,     -- reset by daily rollover job
    daily_outflow_date        DATE NOT NULL DEFAULT current_date,
    version                   BIGINT NOT NULL DEFAULT 0,     -- optimistic fallback
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT wallets_one_owner CHECK (
        (user_id IS NOT NULL)::INT + (business_id IS NOT NULL)::INT = 1
    ),
    CONSTRAINT wallets_non_negative_available CHECK (available_balance_kobo >= 0),
    CONSTRAINT wallets_non_negative_ledger    CHECK (ledger_balance_kobo >= 0),
    CONSTRAINT wallets_ledger_ge_available    CHECK (ledger_balance_kobo >= available_balance_kobo),
    CONSTRAINT wallets_amounts_are_kobo       CHECK (
        assert_kobo(available_balance_kobo) = available_balance_kobo
        AND assert_kobo(ledger_balance_kobo) = ledger_balance_kobo
    )
);
CREATE INDEX idx_wallets_user ON wallets(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX idx_wallets_business ON wallets(business_id) WHERE business_id IS NOT NULL;
CREATE TRIGGER trg_wallets_updated BEFORE UPDATE ON wallets FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Ultimate guard: even a buggy raw UPDATE cannot push a wallet negative.
CREATE OR REPLACE FUNCTION prevent_negative_wallet_balance()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.available_balance_kobo < 0 THEN
        RAISE EXCEPTION 'NEGATIVE_BALANCE: wallet % available would become % kobo',
            NEW.id, NEW.available_balance_kobo
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.ledger_balance_kobo < 0 THEN
        RAISE EXCEPTION 'NEGATIVE_BALANCE: wallet % ledger would become % kobo',
            NEW.id, NEW.ledger_balance_kobo
            USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.ledger_balance_kobo < NEW.available_balance_kobo THEN
        RAISE EXCEPTION 'BALANCE_INVARIANT: wallet % ledger % < available %',
            NEW.id, NEW.ledger_balance_kobo, NEW.available_balance_kobo;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER trg_wallets_no_negative
    BEFORE INSERT OR UPDATE ON wallets
    FOR EACH ROW EXECUTE FUNCTION prevent_negative_wallet_balance();

-- ---------------------------------------------------------------------------
-- ledger_transactions — the journal header
-- ---------------------------------------------------------------------------
CREATE TABLE ledger_transactions (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key   UUID NOT NULL,
    reference         VARCHAR(60) NOT NULL UNIQUE,        -- business reference (transfer ref, vend ref…)
    kind              ledger_tx_kind NOT NULL,
    status            ledger_tx_status NOT NULL DEFAULT 'POSTED',
    narration         VARCHAR(240) NOT NULL,
    total_amount_kobo BIGINT NOT NULL CHECK (total_amount_kobo > 0),
    reversal_of_id    UUID REFERENCES ledger_transactions(id),
    external_ref      VARCHAR(120),                        -- provider reference
    metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
    posted_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_ledger_tx_idempotency ON ledger_transactions(idempotency_key);
CREATE INDEX idx_ledger_tx_kind_time ON ledger_transactions(kind, posted_at DESC);
CREATE INDEX idx_ledger_tx_external ON ledger_transactions(external_ref) WHERE external_ref IS NOT NULL;

-- ---------------------------------------------------------------------------
-- ledger_entries — immutable lines; every entry belongs to one journal
-- ---------------------------------------------------------------------------
CREATE TABLE ledger_entries (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id      UUID NOT NULL REFERENCES ledger_transactions(id),
    account_id          UUID NOT NULL REFERENCES ledger_accounts(id),
    direction           entry_direction NOT NULL,
    amount_kobo         BIGINT NOT NULL CHECK (amount_kobo > 0),
    balance_after_kobo  BIGINT,                             -- informational snapshot
    narrative           VARCHAR(240),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT entries_amounts_are_kobo CHECK (assert_kobo(amount_kobo) = amount_kobo)
);
CREATE INDEX idx_entries_tx ON ledger_entries(transaction_id);
CREATE INDEX idx_entries_account_time ON ledger_entries(account_id, created_at DESC);

-- Entries are append-only: no UPDATE / DELETE, ever (audit + replay safety).
CREATE OR REPLACE FUNCTION forbid_ledger_entry_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE: ledger_entries cannot be %', TG_OP
        USING ERRCODE = 'raise_exception';
END;
$$;
CREATE TRIGGER trg_entries_immutable
    BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION forbid_ledger_entry_mutation();

-- ---------------------------------------------------------------------------
-- THE balanced-journal guarantee.
-- A DEFERRABLE constraint trigger runs at COMMIT time, so multi-row postings
-- are validated as a whole: SUM(debits) must equal SUM(credits) exactly.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_balanced_journal()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    v_debits  BIGINT;
    v_credits BIGINT;
    v_count   INT;
BEGIN
    SELECT
        COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'DEBIT'), 0),
        COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'CREDIT'), 0),
        COUNT(*)
    INTO v_debits, v_credits, v_count
    FROM ledger_entries
    WHERE transaction_id = NEW.transaction_id;

    IF v_count < 2 THEN
        RAISE EXCEPTION 'UNBALANCED_JOURNAL: transaction % has % entries (need >= 2)',
            NEW.transaction_id, v_count;
    END IF;
    IF v_debits <> v_credits THEN
        RAISE EXCEPTION 'UNBALANCED_JOURNAL: transaction % debits % != credits %',
            NEW.transaction_id, v_debits, v_credits;
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_balanced_journal
    AFTER INSERT ON ledger_entries
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION enforce_balanced_journal();

-- ---------------------------------------------------------------------------
-- api_idempotency_keys — HTTP-edge idempotency for financial endpoints.
-- Stores the response of the first successful execution; retries replay it.
-- ---------------------------------------------------------------------------
CREATE TABLE api_idempotency_keys (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key  UUID NOT NULL,
    user_id          UUID NOT NULL REFERENCES users(id),
    endpoint         VARCHAR(120) NOT NULL,
    request_hash     VARCHAR(64) NOT NULL,               -- sha256 of canonical request body (never CHAR: blank-padding breaks equality)
    response_status  SMALLINT,
    response_body    JSONB,
    state            VARCHAR(20) NOT NULL DEFAULT 'IN_PROGRESS', -- IN_PROGRESS | COMPLETED | FAILED
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at     TIMESTAMPTZ,
    UNIQUE (user_id, endpoint, idempotency_key)
);
CREATE INDEX idx_idem_inprogress ON api_idempotency_keys(state, created_at) WHERE state = 'IN_PROGRESS';

-- ---------------------------------------------------------------------------
-- webhook_events — inbox for provider webhooks (idempotent processing, ≤12 retries)
-- ---------------------------------------------------------------------------
CREATE TABLE webhook_events (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider            VARCHAR(30) NOT NULL DEFAULT 'MONNIFY',
    provider_event_id   VARCHAR(120) NOT NULL,          -- dedupe key
    event_type          VARCHAR(80) NOT NULL,
    signature_valid     BOOLEAN NOT NULL,
    raw_body            JSONB NOT NULL,
    process_status      webhook_process_status NOT NULL DEFAULT 'RECEIVED',
    attempts            SMALLINT NOT NULL DEFAULT 0,
    last_error          TEXT,
    received_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at        TIMESTAMPTZ,
    UNIQUE (provider, provider_event_id)
);
CREATE INDEX idx_webhook_unprocessed ON webhook_events(process_status, received_at)
    WHERE process_status IN ('RECEIVED', 'QUEUED', 'FAILED');

COMMIT;
