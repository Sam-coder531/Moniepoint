-- ============================================================================
-- 001_core_enums.sql — extensions, shared enums, and helper functions
-- Money invariant: EVERY monetary column is BIGINT kobo. 1 NGN = 100 kobo.
-- Never introduce FLOAT/DOUBLE/REAL anywhere in this schema.
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;      -- gen_random_uuid(), digest()
CREATE EXTENSION IF NOT EXISTS citext;        -- case-insensitive emails/usernames
CREATE EXTENSION IF NOT EXISTS btree_gist;    -- EXCLUDE constraints with = on enum/text + range overlap

-- ---------------------------------------------------------------------------
-- Shared enums
-- ---------------------------------------------------------------------------
CREATE TYPE currency_code          AS ENUM ('NGN');
CREATE TYPE account_direction      AS ENUM ('DEBIT', 'CREDIT');   -- normal balance side
CREATE TYPE entry_direction        AS ENUM ('DEBIT', 'CREDIT');
CREATE TYPE ledger_account_type    AS ENUM (
    'WALLET', 'SYSTEM_CASH', 'SYSTEM_SETTLEMENT', 'SYSTEM_FEE_INCOME',
    'SYSTEM_REWARDS_EXPENSE', 'SYSTEM_INTEREST_EXPENSE', 'SYSTEM_LOAN_RECEIVABLE',
    'SYSTEM_LOAN_INTEREST_INCOME', 'SYSTEM_SUSPENSE', 'SYSTEM_REVERSAL_CLEARING'
);
CREATE TYPE ledger_tx_kind         AS ENUM (
    'DEPOSIT', 'TRANSFER_OUT', 'TRANSFER_IN', 'BILL_VEND', 'CARD_CHARGE',
    'FEE', 'CASHBACK', 'REFERRAL_REWARD', 'HONEYMOON_BONUS', 'SAVINGS_INTEREST',
    'SAVINGS_TRANSFER', 'LOAN_DISBURSEMENT', 'LOAN_REPAYMENT', 'LOAN_INTEREST',
    'POS_SETTLEMENT', 'REVERSAL', 'ADJUSTMENT', 'CASH_WITHDRAWAL', 'REMITTANCE'
);
CREATE TYPE ledger_tx_status       AS ENUM ('PENDING', 'POSTED', 'REVERSED', 'FAILED');
CREATE TYPE wallet_status          AS ENUM ('ACTIVE', 'PND', 'FROZEN', 'CLOSED'); -- PND = Post No Debit/Credit
CREATE TYPE wallet_owner_type      AS ENUM ('PERSONAL', 'BUSINESS');
CREATE TYPE kyc_tier               AS ENUM ('TIER_0', 'TIER_1', 'TIER_2', 'TIER_3');
CREATE TYPE kyc_status             AS ENUM (
    'UNVERIFIED', 'PENDING_VERIFICATION', 'VERIFIED', 'REJECTED',
    'REVALIDATION_FAILED', 'WATCHLIST_HOLD', 'DOWNGRADED', 'FROZEN'
);
CREATE TYPE kyc_transition_reason  AS ENUM (
    'BVN_VERIFIED', 'NIN_VERIFIED', 'BVN_AND_NIN_VERIFIED', 'GOVERNMENT_ID_VERIFIED',
    'LIVENESS_PASSED', 'ADDRESS_VERIFIED', 'DUAL_AUTH_APPROVED',
    'NIN_REVALIDATION_FAILED', 'ADDRESS_REJECTED', 'BVN_WATCHLIST',
    'LEGACY_UNLINKED_FUNDED', 'MANUAL_ADMIN', 'LIMIT_TOKEN_UPGRADE'
);
CREATE TYPE device_status          AS ENUM ('ACTIVE', 'REVOKED', 'PENDING_VERIFICATION');
CREATE TYPE session_status         AS ENUM ('ACTIVE', 'INVALIDATED', 'EXPIRED');
CREATE TYPE transfer_status        AS ENUM (
    'PENDING', 'PENDING_AUTHORIZATION', 'PROCESSING', 'COMPLETED', 'FAILED', 'REVERSED', 'ON_HOLD'
);
CREATE TYPE disbursement_channel   AS ENUM ('MONNIFY', 'NIP', 'USSD', 'INTERNAL');
CREATE TYPE virtual_account_status AS ENUM ('ACTIVE', 'SUSPENDED', 'CLOSED');
CREATE TYPE card_type              AS ENUM ('PHYSICAL', 'VIRTUAL', 'EXPENSE');
CREATE TYPE card_status            AS ENUM ('REQUESTED', 'ACTIVE', 'FROZEN', 'BLOCKED', 'EXPIRED');
CREATE TYPE terminal_model         AS ENUM ('MINI_POS', 'SMART_POS');
CREATE TYPE terminal_status        AS ENUM ('INVENTORY', 'ASSIGNED', 'ACTIVE', 'SUSPENDED', 'FAULTY', 'DECOMMISSIONED');
CREATE TYPE loan_status            AS ENUM (
    'OFFERED', 'APPLIED', 'UNDERWRITING', 'APPROVED', 'DISBURSED',
    'REPAYING', 'COMPLETED', 'DEFAULTED', 'WRITTEN_OFF', 'REJECTED'
);
CREATE TYPE savings_goal_status    AS ENUM ('ACTIVE', 'PAUSED', 'COMPLETED', 'BROKEN');
CREATE TYPE reward_kind            AS ENUM ('TRANSFER_CASHBACK', 'AIRTIME_CASHBACK', 'DINING_CASHBACK',
                                            'HONEYMOON_BONUS', 'REFERRAL_REWARD', 'MERCHANT_REWARD');
CREATE TYPE reward_status          AS ENUM ('PENDING', 'QUALIFIED', 'CREDITED', 'EXPIRED', 'REVOKED');
CREATE TYPE dispute_type           AS ENUM ('FAILED_WITHDRAWAL', 'DUPLICATE_DEBIT', 'FRAUDULENT_TX',
                                            'POS_DECLINED', 'BILL_VEND_FAILURE', 'WRONG_RECIPIENT_RECALL');
CREATE TYPE dispute_status         AS ENUM ('OPEN', 'UNDER_REVIEW', 'AWAITING_MERCHANT', 'RESOLVED_REFUNDED',
                                            'RESOLVED_REJECTED', 'ESCALATED', 'WITHDRAWN');
CREATE TYPE aml_report_type        AS ENUM ('STR', 'CTR', 'ITR');
CREATE TYPE aml_report_status      AS ENUM ('FLAGGED', 'DRAFT', 'FILED_24H', 'ESCALATED', 'CLEARED');
CREATE TYPE business_type          AS ENUM ('SOLE_PROPRIETORSHIP', 'PARTNERSHIP', 'LIMITED_LIABILITY', 'NGO', 'TRUST');
CREATE TYPE business_member_role   AS ENUM ('ADMIN', 'BUSINESS_MANAGER', 'ACCOUNTANT', 'AUDITOR', 'CASHIER');
CREATE TYPE webhook_process_status AS ENUM ('RECEIVED', 'QUEUED', 'PROCESSED', 'DUPLICATE', 'FAILED');
CREATE TYPE recon_status          AS ENUM ('MATCHED', 'UNMATCHED_INTERNAL', 'UNMATCHED_PROVIDER', 'AMOUNT_MISMATCH', 'RESOLVED');

-- ---------------------------------------------------------------------------
-- Helper: assert an amount is a sane kobo value (guards against accidental
-- multiplication by 100 on already-kobo values at the SQL boundary).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_kobo(p_amount BIGINT)
RETURNS BIGINT
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
    IF p_amount IS NULL OR p_amount < 0 THEN
        RAISE EXCEPTION 'assert_kobo: amount must be >= 0 kobo, got %', p_amount;
    END IF;
    IF p_amount > 900000000000000000 THEN -- 9 quadrillion NGN, absurd ceiling
        RAISE EXCEPTION 'assert_kobo: amount % exceeds sanity ceiling', p_amount;
    END IF;
    RETURN p_amount;
END;
$$;

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;

COMMIT;
