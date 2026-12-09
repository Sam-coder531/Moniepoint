-- ============================================================================
-- 004_banking_products.sql — virtual accounts, transfers/disbursements,
-- beneficiaries, cards, bill payments, savings, rewards, interest config
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- virtual_accounts — Monnify reserved accounts bound to a wallet
-- ---------------------------------------------------------------------------
CREATE TABLE virtual_accounts (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               UUID REFERENCES users(id),
    business_id           UUID,
    wallet_id             UUID NOT NULL REFERENCES wallets(id),
    account_number        VARCHAR(11) NOT NULL UNIQUE,
    bank_code             VARCHAR(10) NOT NULL,
    bank_name             VARCHAR(80) NOT NULL,
    account_name          VARCHAR(200) NOT NULL,
    provider              VARCHAR(20) NOT NULL DEFAULT 'MONNIFY',
    provider_reference    VARCHAR(120),
    provider_customer_ref VARCHAR(120),
    bvn_on_file           BOOLEAN NOT NULL DEFAULT FALSE,   -- max-limit profile requires BVN+NIN
    nin_on_file           BOOLEAN NOT NULL DEFAULT FALSE,
    income_split_config   JSONB NOT NULL DEFAULT '{}'::jsonb,
    limit_profile_code    VARCHAR(40),
    status                virtual_account_status NOT NULL DEFAULT 'ACTIVE',
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT va_one_owner CHECK ((user_id IS NOT NULL)::INT + (business_id IS NOT NULL)::INT = 1)
);
CREATE INDEX idx_va_wallet ON virtual_accounts(wallet_id);
CREATE TRIGGER trg_va_updated BEFORE UPDATE ON virtual_accounts FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- name_enquiries — mandatory pre-transfer account verification records
-- ---------------------------------------------------------------------------
CREATE TABLE name_enquiries (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES users(id),
    account_number      VARCHAR(11) NOT NULL,
    bank_code           VARCHAR(10) NOT NULL,
    account_name_returned VARCHAR(200) NOT NULL,     -- from bank records (authoritative)
    provider_reference  VARCHAR(120),                -- Monnify nameEnquiryRef / sessionRef
    is_verified_match   BOOLEAN NOT NULL DEFAULT FALSE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_name_enq_user ON name_enquiries(user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- transfers — every outbound money movement (internal, NIP, disbursement)
-- ---------------------------------------------------------------------------
CREATE TABLE transfers (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference                 VARCHAR(60) NOT NULL UNIQUE,
    idempotency_key           UUID NOT NULL,
    user_id                   UUID NOT NULL REFERENCES users(id),
    business_id               UUID,
    wallet_id                 UUID NOT NULL REFERENCES wallets(id),
    source_ledger_tx_id       UUID REFERENCES ledger_transactions(id),   -- debit journal
    reversal_ledger_tx_id     UUID REFERENCES ledger_transactions(id),   -- compensating reversal
    channel                   disbursement_channel NOT NULL,
    amount_kobo               BIGINT NOT NULL CHECK (amount_kobo > 0),
    fee_kobo                  BIGINT NOT NULL DEFAULT 0 CHECK (fee_kobo >= 0),
    destination_account_number VARCHAR(11) NOT NULL,
    destination_bank_code     VARCHAR(10) NOT NULL,
    destination_account_name  VARCHAR(200) NOT NULL,
    name_enquiry_id           UUID NOT NULL REFERENCES name_enquiries(id),
    beneficiary_id            UUID,
    provider                  VARCHAR(20) NOT NULL DEFAULT 'MONNIFY',
    provider_reference        VARCHAR(120),
    provider_session_ref      VARCHAR(120),
    status                    transfer_status NOT NULL DEFAULT 'PENDING',
    failure_reason            TEXT,
    tsq_attempts              SMALLINT NOT NULL DEFAULT 0,
    next_tsq_at               TIMESTAMPTZ,
    completed_at              TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT transfers_idem_unique UNIQUE (user_id, idempotency_key)
);
CREATE INDEX idx_transfers_status_tsq ON transfers(status, next_tsq_at) WHERE status IN ('PENDING', 'PROCESSING');
CREATE INDEX idx_transfers_user_time ON transfers(user_id, created_at DESC);
CREATE TRIGGER trg_transfers_updated BEFORE UPDATE ON transfers FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- disbursements — provider-side disbursement instructions (single & batch)
-- ---------------------------------------------------------------------------
CREATE TABLE disbursements (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transfer_id           UUID REFERENCES transfers(id),
    batch_id              UUID,                            -- groups batch submissions
    provider              VARCHAR(20) NOT NULL DEFAULT 'MONNIFY',
    provider_reference    VARCHAR(120),
    amount_kobo           BIGINT NOT NULL CHECK (amount_kobo > 0),
    destination_account_number VARCHAR(11) NOT NULL,
    destination_bank_code VARCHAR(10) NOT NULL,
    destination_account_name VARCHAR(200) NOT NULL,
    narration             VARCHAR(200),
    requires_authorization BOOLEAN NOT NULL DEFAULT FALSE,  -- PENDING_AUTHORIZATION (email OTP / TVC)
    authorization_ref     VARCHAR(120),
    status                transfer_status NOT NULL DEFAULT 'PENDING',
    provider_response     JSONB,
    d06_ip_whitelist_error BOOLEAN NOT NULL DEFAULT FALSE,  -- static NAT IP drift alert
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_disbursements_status ON disbursements(status, created_at);
CREATE INDEX idx_disbursements_batch ON disbursements(batch_id) WHERE batch_id IS NOT NULL;
CREATE TRIGGER trg_disb_updated BEFORE UPDATE ON disbursements FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- beneficiaries — saved transfer recipients
-- ---------------------------------------------------------------------------
CREATE TABLE beneficiaries (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_number     VARCHAR(11) NOT NULL,
    bank_code          VARCHAR(10) NOT NULL,
    account_name       VARCHAR(200) NOT NULL,
    nickname           VARCHAR(80),
    is_favorite        BOOLEAN NOT NULL DEFAULT FALSE,
    last_used_at       TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, account_number, bank_code)
);

-- ---------------------------------------------------------------------------
-- cards — physical / virtual / expense cards with independent channel toggles
-- ---------------------------------------------------------------------------
CREATE TABLE cards (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               UUID REFERENCES users(id),
    business_id           UUID,
    wallet_id             UUID NOT NULL REFERENCES wallets(id),
    card_type             card_type NOT NULL,
    brand                 VARCHAR(20) NOT NULL DEFAULT 'VERVE',
    masked_pan_last4      CHAR(4) NOT NULL,
    pan_fingerprint       TEXT NOT NULL UNIQUE,          -- HMAC of full PAN; PAN itself in HSM/token vault
    expiry_month          SMALLINT NOT NULL,
    expiry_year           SMALLINT NOT NULL,
    cvv_hash              TEXT NOT NULL,
    status                card_status NOT NULL DEFAULT 'REQUESTED',
    allow_web             BOOLEAN NOT NULL DEFAULT TRUE,
    allow_pos             BOOLEAN NOT NULL DEFAULT TRUE,
    allow_atm             BOOLEAN NOT NULL DEFAULT TRUE,
    daily_spend_limit_kobo     BIGINT NOT NULL DEFAULT 2000000 CHECK (daily_spend_limit_kobo >= 0),
    web_spend_limit_kobo       BIGINT DEFAULT 0,
    pos_spend_limit_kobo       BIGINT DEFAULT 0,
    atm_spend_limit_kobo       BIGINT DEFAULT 0,
    delivery_method       VARCHAR(30),                   -- HOME_DELIVERY | AGENT_PICKUP
    pickup_code_hash      TEXT,                          -- 48h delivery or instant agent pickup code
    pickup_code_expires_at TIMESTAMPTZ,
    pin_hash              TEXT,
    frozen_at             TIMESTAMPTZ,
    blocked_at            TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT cards_one_owner CHECK ((user_id IS NOT NULL)::INT + (business_id IS NOT NULL)::INT = 1)
);
CREATE INDEX idx_cards_user ON cards(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX idx_cards_business ON cards(business_id) WHERE business_id IS NOT NULL;
CREATE TRIGGER trg_cards_updated BEFORE UPDATE ON cards FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- bill_payments — airtime/data/electricity/cable/internet vend lifecycle
-- ---------------------------------------------------------------------------
CREATE TABLE billers (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_biller_id VARCHAR(60) NOT NULL UNIQUE,
    category          VARCHAR(30) NOT NULL,   -- AIRTIME | DATA | ELECTRICITY | CABLE_TV | INTERNET
    name              VARCHAR(120) NOT NULL,
    is_active         BOOLEAN NOT NULL DEFAULT TRUE,
    validation_required BOOLEAN NOT NULL DEFAULT TRUE,
    metadata          JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE bill_payments (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference           VARCHAR(60) NOT NULL UNIQUE,
    idempotency_key     UUID NOT NULL,
    user_id             UUID NOT NULL REFERENCES users(id),
    wallet_id           UUID NOT NULL REFERENCES wallets(id),
    biller_id           UUID NOT NULL REFERENCES billers(id),
    product_code        VARCHAR(60),
    customer_identifier VARCHAR(60) NOT NULL,   -- phone, meter number, smartcard number
    customer_name_validated VARCHAR(200),
    amount_kobo         BIGINT NOT NULL CHECK (amount_kobo > 0),
    fee_kobo            BIGINT NOT NULL DEFAULT 0 CHECK (fee_kobo >= 0),
    cashback_kobo       BIGINT NOT NULL DEFAULT 0,
    ledger_tx_id        UUID REFERENCES ledger_transactions(id),
    provider_reference  VARCHAR(120),
    token               VARCHAR(200),           -- electricity token / reference
    status              transfer_status NOT NULL DEFAULT 'PENDING',
    requery_attempts    SMALLINT NOT NULL DEFAULT 0,
    failure_reason      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, idempotency_key)
);
CREATE INDEX idx_bills_status ON bill_payments(status, created_at);
CREATE TRIGGER trg_bills_updated BEFORE UPDATE ON bill_payments FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- savings — goal vaults + versioned APY config (NEVER hardcoded in app code)
-- ---------------------------------------------------------------------------
CREATE TABLE savings_apy_config (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_code       VARCHAR(40) NOT NULL,      -- FLEX | GOAL_30 | GOAL_90 | BUSINESS
    apy_basis_points   INT NOT NULL CHECK (apy_basis_points BETWEEN 0 AND 20000),
    accrual_method     VARCHAR(20) NOT NULL DEFAULT 'DAILY_ACT/365',
    effective_from     TIMESTAMPTZ NOT NULL DEFAULT now(),
    effective_to       TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT apy_no_overlap EXCLUDE USING gist (
        product_code WITH =, tstzrange(effective_from, effective_to) WITH &&
    )
);
INSERT INTO savings_apy_config (product_code, apy_basis_points) VALUES
    ('FLEX', 800), ('GOAL_30', 1100), ('GOAL_90', 1400), ('BUSINESS', 900);

CREATE TABLE savings_goals (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               UUID REFERENCES users(id),
    business_id           UUID,
    wallet_id             UUID NOT NULL REFERENCES wallets(id),
    vault_ledger_account_id UUID NOT NULL REFERENCES ledger_accounts(id),
    name                  VARCHAR(120) NOT NULL,
    product_code          VARCHAR(40) NOT NULL DEFAULT 'GOAL_90',
    target_amount_kobo    BIGINT NOT NULL CHECK (target_amount_kobo > 0),
    saved_amount_kobo     BIGINT NOT NULL DEFAULT 0 CHECK (saved_amount_kobo >= 0),
    interest_earned_kobo  BIGINT NOT NULL DEFAULT 0,
    auto_save_amount_kobo BIGINT NOT NULL DEFAULT 0,
    auto_save_cron        VARCHAR(40),           -- e.g. '0 6 * * 1' weekly Mondays 6am
    auto_save_next_at     TIMESTAMPTZ,
    goal_date             DATE,
    status                savings_goal_status NOT NULL DEFAULT 'ACTIVE',
    started_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at          TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT goals_one_owner CHECK ((user_id IS NOT NULL)::INT + (business_id IS NOT NULL)::INT = 1)
);
CREATE INDEX idx_goals_autosave ON savings_goals(auto_save_next_at) WHERE status = 'ACTIVE' AND auto_save_cron IS NOT NULL;
CREATE TRIGGER trg_goals_updated BEFORE UPDATE ON savings_goals FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- daily interest accrual postings (audit trail)
CREATE TABLE savings_interest_accruals (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    savings_goal_id   UUID NOT NULL REFERENCES savings_goals(id),
    accrual_date      DATE NOT NULL,
    principal_kobo    BIGINT NOT NULL,
    interest_kobo     BIGINT NOT NULL CHECK (interest_kobo >= 0),
    apy_basis_points  INT NOT NULL,
    ledger_tx_id      UUID REFERENCES ledger_transactions(id),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (savings_goal_id, accrual_date)
);

-- ---------------------------------------------------------------------------
-- rewards_ledger — cashback / honeymoon / referral engine
-- ---------------------------------------------------------------------------
CREATE TABLE reward_rules (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind              reward_kind NOT NULL,
    code              VARCHAR(60) NOT NULL UNIQUE,
    config            JSONB NOT NULL,          -- {type: 'FLAT'|'PERCENT', value_kobo|bps, cap_kobo, qualifying…}
    is_active         BOOLEAN NOT NULL DEFAULT TRUE,
    valid_from        TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_to          TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE rewards_ledger (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID NOT NULL REFERENCES users(id),
    rule_id            UUID NOT NULL REFERENCES reward_rules(id),
    kind               reward_kind NOT NULL,
    status             reward_status NOT NULL DEFAULT 'PENDING',
    amount_kobo        BIGINT NOT NULL CHECK (amount_kobo >= 0),
    source_reference   VARCHAR(80),             -- transfer ref / referee user / terminal tx
    qualifying_count   INT NOT NULL DEFAULT 0,
    ledger_tx_id       UUID REFERENCES ledger_transactions(id),  -- when CREDITED
    expires_at         TIMESTAMPTZ,
    credited_at        TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_rewards_user ON rewards_ledger(user_id, status);
CREATE INDEX idx_rewards_pending ON rewards_ledger(created_at) WHERE status IN ('PENDING', 'QUALIFIED');

-- referral qualification progress
CREATE TABLE referral_progress (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    referrer_user_id   UUID NOT NULL REFERENCES users(id),
    referee_user_id    UUID NOT NULL UNIQUE REFERENCES users(id),
    qualifying_tx_count INT NOT NULL DEFAULT 0,
    qualifying_volume_kobo BIGINT NOT NULL DEFAULT 0,
    milestone_unlocked VARCHAR(40),
    reward_credits       INT NOT NULL DEFAULT 0,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- cash_withdrawals — rolling-window CBN 2026 withdrawal cap tracking
-- (individual ₦500k/week, ATM ₦100k/day; corporate ₦5m/week)
-- ---------------------------------------------------------------------------
CREATE TABLE cash_withdrawals (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL REFERENCES users(id),
    business_id       UUID,
    channel           VARCHAR(20) NOT NULL,      -- ATM | POS_CASHOUT | OTC_CHEQUE
    amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
    terminal_id       UUID,
    occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    week_bucket       DATE NOT NULL DEFAULT (date_trunc('week', now()))::date
);
CREATE INDEX idx_cash_wd_user_week ON cash_withdrawals(user_id, week_bucket);
CREATE INDEX idx_cash_wd_user_day  ON cash_withdrawals(user_id, occurred_at);

COMMIT;
