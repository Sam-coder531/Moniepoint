-- ============================================================================
-- 001_system_accounts.sql — seed the immutable system ledger accounts the
-- application code references by account_code. Run AFTER migrations 001-007.
-- ============================================================================

BEGIN;

INSERT INTO ledger_accounts (account_code, account_type, normal_balance, is_system) VALUES
    ('SYS_CASH_MN',                'SYSTEM_CASH',               'DEBIT',  true),
    ('SYS_SETTLEMENT',             'SYSTEM_SETTLEMENT',         'CREDIT', true),
    ('SYS_FEE_INCOME',             'SYSTEM_FEE_INCOME',         'CREDIT', true),
    ('SYS_REWARDS_EXPENSE',        'SYSTEM_REWARDS_EXPENSE',    'DEBIT',  true),
    ('SYS_INTEREST_EXPENSE',       'SYSTEM_INTEREST_EXPENSE',   'DEBIT',  true),
    ('SYS_LOAN_RECEIVABLE',        'SYSTEM_LOAN_RECEIVABLE',    'DEBIT',  true),
    ('SYS_LOAN_INTEREST_INCOME',   'SYSTEM_LOAN_INTEREST_INCOME','CREDIT', true),
    ('SYS_SUSPENSE',               'SYSTEM_SUSPENSE',           'CREDIT', true),
    ('SYS_REVERSAL_CLEARING',      'SYSTEM_REVERSAL_CLEARING',  'CREDIT', true)
ON CONFLICT (account_code) DO NOTHING;

-- Starter reward rules (config-driven — the engine reads these, never code)
INSERT INTO reward_rules (kind, code, config) VALUES
    ('TRANSFER_CASHBACK', 'INTERBANK_FLAT_50',
     '{"type":"FLAT","value_kobo":5000,"cap_kobo":50000,"qualifying":{"channel":"INTERBANK","min_amount_kobo":100000}}'),
    ('AIRTIME_CASHBACK', 'AIRTIME_PCT_2',
     '{"type":"PERCENT","value_bps":200,"cap_kobo":20000,"qualifying":{"category":"AIRTIME"}}'),
    ('DINING_CASHBACK', 'DINING_PCT_5',
     '{"type":"PERCENT","value_bps":500,"cap_kobo":100000,"qualifying":{"merchant_category":"DINING","channel":"POS"}}'),
    ('HONEYMOON_BONUS', 'NEW_USER_90D',
     '{"type":"PERCENT","value_bps":100,"cap_kobo":100000,"qualifying":{"account_age_days":90}}'),
    ('REFERRAL_REWARD', 'REFERRAL_TIERED',
     '{"type":"TIERED","milestones":[{"qualifying_tx_count":5,"value_kobo":50000},{"qualifying_tx_count":20,"value_kobo":250000}]}')
ON CONFLICT (code) DO NOTHING;

COMMIT;
