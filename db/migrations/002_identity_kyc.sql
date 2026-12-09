-- ============================================================================
-- 002_identity_kyc.sql — users, devices, sessions, 3-tier KYC, corporate KYC,
-- watchlist, NDPA consent, configurable tier limits
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------
CREATE TABLE users (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email                 CITEXT NOT NULL UNIQUE,
    phone_e164            VARCHAR(20) NOT NULL UNIQUE,           -- +2348012345678
    username              CITEXT UNIQUE,
    password_hash         TEXT NOT NULL,                          -- argon2id
    transaction_pin_hash  TEXT NOT NULL,                          -- argon2id, 4-6 digits
    first_name            VARCHAR(120) NOT NULL,
    last_name             VARCHAR(120) NOT NULL,
    middle_name           VARCHAR(120),
    date_of_birth         DATE,                                   -- required by TIER_1+
    gender                VARCHAR(20),
    email_verified_at     TIMESTAMPTZ,
    phone_verified_at     TIMESTAMPTZ,
    bvn_hash              TEXT UNIQUE,                            -- sha256(BVN + pepper); raw never stored in clear
    bvn_last4             CHAR(4),
    nin_hash              TEXT UNIQUE,
    nin_last4             CHAR(4),
    is_bvn_phone_locked   BOOLEAN NOT NULL DEFAULT FALSE,         -- once-in-a-lifetime BVN phone update rule
    referral_code         VARCHAR(16) UNIQUE NOT NULL DEFAULT upper(substr(encode(gen_random_bytes(8),'hex'),1,10)),
    referred_by_user_id   UUID REFERENCES users(id),
    status                VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',  -- ACTIVE | SUSPENDED | CLOSED
    is_locked             BOOLEAN NOT NULL DEFAULT FALSE,
    failed_login_count    SMALLINT NOT NULL DEFAULT 0,
    last_login_at         TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT users_dob_adult_check
        CHECK (date_of_birth IS NULL OR date_of_birth <= current_date - INTERVAL '18 years')
);
CREATE INDEX idx_users_referral ON users(referred_by_user_id) WHERE referred_by_user_id IS NOT NULL;
CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- devices — CBN May-2026: exactly ONE ACTIVE mobile device per user
-- ---------------------------------------------------------------------------
CREATE TABLE devices (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_fingerprint    TEXT NOT NULL,          -- hardware attestation digest (keystore-backed)
    device_name           VARCHAR(120),
    platform              VARCHAR(30) NOT NULL,   -- ios | android
    app_version           VARCHAR(20),
    os_version            VARCHAR(20),
    push_token            TEXT,
    status                device_status NOT NULL DEFAULT 'PENDING_VERIFICATION',
    attestation_key       TEXT,                           -- device public key, registered server-side at pairing
    activated_at          TIMESTAMPTZ,
    new_device_cap_until  TIMESTAMPTZ,            -- 24h window: ₦20,000 cap applies while set
    revoked_at            TIMESTAMPTZ,
    last_seen_at          TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, device_fingerprint)
);
CREATE INDEX idx_devices_active ON devices(user_id) WHERE status = 'ACTIVE';
-- at most one ACTIVE device per user (partial unique index = the invariant)
CREATE UNIQUE INDEX uq_devices_one_active_per_user ON devices(user_id) WHERE status = 'ACTIVE';
CREATE TRIGGER trg_devices_updated BEFORE UPDATE ON devices FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- auth_sessions — every session bound to a device
-- ---------------------------------------------------------------------------
CREATE TABLE auth_sessions (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id               UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id             UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    refresh_token_hash    TEXT NOT NULL UNIQUE,
    status                session_status NOT NULL DEFAULT 'ACTIVE',
    ip_address            INET,
    user_agent            TEXT,
    expires_at            TIMESTAMPTZ NOT NULL,
    invalidated_reason    VARCHAR(60),            -- NEW_DEVICE_ACTIVATED | LOGOUT | ADMIN | EXPIRED
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_sessions_user_status ON auth_sessions(user_id, status);
CREATE TRIGGER trg_sessions_updated BEFORE UPDATE ON auth_sessions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- otp_codes — login, device pairing, sensitive actions
-- ---------------------------------------------------------------------------
CREATE TABLE otp_codes (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID REFERENCES users(id) ON DELETE CASCADE,
    channel            VARCHAR(12) NOT NULL,      -- SMS | EMAIL | PUSH
    purpose            VARCHAR(40) NOT NULL,      -- LOGIN | DEVICE_PAIR | PIN_RESET | PASSWORD_RESET | TX_AUTH | TIER_UPGRADE
    code_hash          TEXT NOT NULL,             -- argon2id / hmac
    attempts_remaining SMALLINT NOT NULL DEFAULT 3,
    consumed_at        TIMESTAMPTZ,
    expires_at         TIMESTAMPTZ NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_otp_lookup ON otp_codes(user_id, purpose) WHERE consumed_at IS NULL;

-- ---------------------------------------------------------------------------
-- kyc_profiles — 3-tier CBN state machine (one row per user)
-- ---------------------------------------------------------------------------
CREATE TABLE kyc_profiles (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                   UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    tier                      kyc_tier NOT NULL DEFAULT 'TIER_0',
    status                    kyc_status NOT NULL DEFAULT 'UNVERIFIED',
    bvn_verified_at           TIMESTAMPTZ,
    nin_verified_at           TIMESTAMPTZ,
    government_id_type        VARCHAR(40),        -- NIN_SLIP | INTL_PASSPORT | DRIVERS_LICENCE | PVC
    government_id_number_enc  BYTEA,              -- envelope-encrypted
    government_id_expires_at  DATE,
    liveness_check_passed_at  TIMESTAMPTZ,
    liveness_score            SMALLINT,
    address_line1             VARCHAR(200),
    address_line2             VARCHAR(200),
    city                      VARCHAR(100),
    state                     VARCHAR(60),
    lga                       VARCHAR(100),
    address_verified_at       TIMESTAMPTZ,
    address_doc_type          VARCHAR(40),        -- ELECTRICITY | WASTE | WATER | TENANCY
    address_doc_dated         DATE,
    dual_auth_approved_by     UUID REFERENCES users(id),   -- admin approver (TIER_3)
    dual_auth_approved_at     TIMESTAMPTZ,
    tier_upgraded_at          TIMESTAMPTZ,
    last_revalidation_at      TIMESTAMPTZ,
    next_revalidation_due     DATE,
    rejection_reason          TEXT,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT kyc_tier3_requires_address CHECK (
        tier < 'TIER_3'::kyc_tier OR (address_verified_at IS NOT NULL AND dual_auth_approved_at IS NOT NULL)
    ),
    CONSTRAINT kyc_tier2_requires_id CHECK (
        tier < 'TIER_2'::kyc_tier OR (bvn_verified_at IS NOT NULL AND nin_verified_at IS NOT NULL
            AND government_id_type IS NOT NULL AND liveness_check_passed_at IS NOT NULL)
    ),
    CONSTRAINT kyc_tier1_requires_single_id CHECK (
        tier < 'TIER_1'::kyc_tier OR (bvn_verified_at IS NOT NULL OR nin_verified_at IS NOT NULL)
    )
);
CREATE INDEX idx_kyc_tier_status ON kyc_profiles(tier, status);
CREATE TRIGGER trg_kyc_updated BEFORE UPDATE ON kyc_profiles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- kyc tier transition history (audit of the state machine)
CREATE TABLE kyc_tier_transitions (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    from_tier      kyc_tier NOT NULL,
    to_tier        kyc_tier NOT NULL,
    reason         kyc_transition_reason NOT NULL,
    actor_user_id  UUID REFERENCES users(id),     -- admin/system
    metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_kyc_transitions_user ON kyc_tier_transitions(user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- tier_limit_configs — configurable limits (CBN ceilings are the defaults;
-- institutions may set LOWER caps). Effective-dated rows, never hardcoded.
-- ---------------------------------------------------------------------------
CREATE TABLE tier_limit_configs (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tier                      kyc_tier NOT NULL,
    daily_outflow_limit_kobo  BIGINT NOT NULL CHECK (daily_outflow_limit_kobo >= 0),
    max_balance_kobo          BIGINT NOT NULL CHECK (max_balance_kobo >= 0),  -- 0 = unlimited (TIER_3)
    single_tx_limit_kobo      BIGINT NOT NULL DEFAULT 0,
    effective_from            TIMESTAMPTZ NOT NULL DEFAULT now(),
    effective_to              TIMESTAMPTZ,
    created_by                UUID REFERENCES users(id),
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT no_overlapping_limit_window EXCLUDE USING gist (
        tier WITH =, tstzrange(effective_from, effective_to) WITH &&
    )
);
-- CBN standard ceilings as of 2026
INSERT INTO tier_limit_configs (tier, daily_outflow_limit_kobo, max_balance_kobo, single_tx_limit_kobo) VALUES
    ('TIER_0', 0, 0, 0),                              -- cannot transact / hold balance
    ('TIER_1', 5000000, 30000000, 5000000),           -- ₦50,000/day outflow, ₦300,000 balance cap
    ('TIER_2', 20000000, 50000000, 20000000),         -- ₦200,000/day outflow, ₦500,000 balance cap
    ('TIER_3', 500000000, 0, 500000000);              -- ₦5,000,000/day (token-upgradable), unlimited balance

-- ---------------------------------------------------------------------------
-- kyc_documents — encrypted document blobs (S3 object keys), PII masked in logs
-- ---------------------------------------------------------------------------
CREATE TABLE kyc_documents (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    document_type     VARCHAR(60) NOT NULL,
    storage_key       TEXT NOT NULL,               -- s3://… (SSE-KMS)
    file_hash_sha256  CHAR(64) NOT NULL,
    mime_type         VARCHAR(60) NOT NULL,
    expires_at        DATE,
    reviewed_by       UUID REFERENCES users(id),
    reviewed_at       TIMESTAMPTZ,
    review_decision   VARCHAR(20),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_kyc_docs_user ON kyc_documents(user_id);

-- ---------------------------------------------------------------------------
-- corporate_profiles — CAC onboarding for business accounts
-- ---------------------------------------------------------------------------
CREATE TABLE corporate_profiles (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id               UUID NOT NULL,        -- FK added in 005 (businesses created there)
    rc_number                 VARCHAR(20) NOT NULL UNIQUE,
    company_name              VARCHAR(240) NOT NULL,
    business_type             business_type NOT NULL,
    cac_certificate_key       TEXT NOT NULL,
    cac_status_report_key     TEXT,
    memart_key                TEXT,
    board_resolution_key      TEXT,
    proof_of_address_key      TEXT,
    address_verified_at       TIMESTAMPTZ,
    verification_status       kyc_status NOT NULL DEFAULT 'PENDING_VERIFICATION',
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_corp_updated BEFORE UPDATE ON corporate_profiles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- directors / authorized signatories / beneficial owners ≥5% equity — full KYC each
CREATE TABLE corporate_signatories (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    corporate_id       UUID NOT NULL REFERENCES corporate_profiles(id) ON DELETE CASCADE,
    user_id            UUID REFERENCES users(id),   -- linked app user when onboarded
    full_name          VARCHAR(240) NOT NULL,
    role               VARCHAR(40) NOT NULL,        -- DIRECTOR | SIGNATORY | BENEFICIAL_OWNER
    equity_percent_bps SMALLINT NOT NULL DEFAULT 0 CHECK (equity_percent_bps BETWEEN 0 AND 10000),
    bvn_hash           TEXT,
    nin_hash           TEXT,
    full_kyc_passed    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT beneficial_owner_kyc CHECK (role <> 'BENEFICIAL_OWNER' OR equity_percent_bps < 500 OR full_kyc_passed)
);

-- ---------------------------------------------------------------------------
-- watchlist_entries — 24-hour suspicious BVN watchlist (WATCHLIST_HOLD)
-- ---------------------------------------------------------------------------
CREATE TABLE watchlist_entries (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reason             VARCHAR(120) NOT NULL,
    risk_score         SMALLINT NOT NULL CHECK (risk_score BETWEEN 0 AND 100),
    source             VARCHAR(40) NOT NULL,        -- RISK_ENGINE | NIBSS | SUPPORT | NFIU
    hold_until         TIMESTAMPTZ NOT NULL,        -- now() + 24h default
    resolved_at        TIMESTAMPTZ,
    resolved_by        UUID REFERENCES users(id),
    resolution_note    TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_watchlist_active ON watchlist_entries(user_id) WHERE resolved_at IS NULL;

-- ---------------------------------------------------------------------------
-- ndpa_consents — NDPA 2023 / GAID 2025 consent tracking
-- ---------------------------------------------------------------------------
CREATE TABLE ndpa_consents (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose          VARCHAR(80) NOT NULL,          -- DATA_PROCESSING | MARKETING | CREDIT_BUREAU | KYC_SHARE
    granted          BOOLEAN NOT NULL,
    policy_version   VARCHAR(20) NOT NULL,
    granted_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    withdrawn_at     TIMESTAMPTZ,
    ip_address       INET
);
CREATE INDEX idx_ndpa_user ON ndpa_consents(user_id, purpose);

-- data subject requests (deletion subject to AML retention)
CREATE TABLE data_subject_requests (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID NOT NULL REFERENCES users(id),
    request_type       VARCHAR(30) NOT NULL,        -- DELETION | ACCESS | RECTIFICATION | PORTABILITY
    status             VARCHAR(30) NOT NULL DEFAULT 'RECEIVED',
    statutory_hold     BOOLEAN NOT NULL DEFAULT TRUE,  -- AML 5-year retention blocks hard delete
    resolved_at        TIMESTAMPTZ,
    resolved_by        UUID REFERENCES users(id),
    notes              TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
