-- ============================================================================
-- 005_business_pos.sql — businesses, RBAC members, POS terminals & agent
-- network, fee schedules, terminal transactions, Moniebook-lite retail tables.
-- Also closes the business_id FK loop left open by earlier migrations.
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- businesses — multi-business support (one owner, many businesses)
-- ---------------------------------------------------------------------------
CREATE TABLE businesses (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id         UUID NOT NULL REFERENCES users(id),
    name                  VARCHAR(200) NOT NULL,
    business_type         business_type NOT NULL DEFAULT 'SOLE_PROPRIETORSHIP',
    rc_number             VARCHAR(20),
    industry              VARCHAR(80),
    phone_e164            VARCHAR(20),
    email                 CITEXT,
    address_line1         VARCHAR(200),
    city                  VARCHAR(100),
    state                 VARCHAR(60),
    is_pos_agent          BOOLEAN NOT NULL DEFAULT FALSE,
    cac_verified_at       TIMESTAMPTZ,
    status                VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_businesses_owner ON businesses(owner_user_id);
CREATE TRIGGER trg_businesses_updated BEFORE UPDATE ON businesses FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Close FK loops opened in 002-004
ALTER TABLE corporate_profiles
    ADD CONSTRAINT fk_corp_business FOREIGN KEY (business_id) REFERENCES businesses(id);
ALTER TABLE ledger_accounts
    ADD CONSTRAINT fk_ledger_acct_business FOREIGN KEY (owner_business_id) REFERENCES businesses(id);
ALTER TABLE wallets
    ADD CONSTRAINT fk_wallets_business FOREIGN KEY (business_id) REFERENCES businesses(id);
ALTER TABLE virtual_accounts
    ADD CONSTRAINT fk_va_business FOREIGN KEY (business_id) REFERENCES businesses(id);
ALTER TABLE transfers
    ADD CONSTRAINT fk_transfers_business FOREIGN KEY (business_id) REFERENCES businesses(id);
ALTER TABLE cards
    ADD CONSTRAINT fk_cards_business FOREIGN KEY (business_id) REFERENCES businesses(id);
ALTER TABLE savings_goals
    ADD CONSTRAINT fk_goals_business FOREIGN KEY (business_id) REFERENCES businesses(id);
ALTER TABLE cash_withdrawals
    ADD CONSTRAINT fk_cash_wd_business FOREIGN KEY (business_id) REFERENCES businesses(id);

-- ---------------------------------------------------------------------------
-- business_members — granular RBAC (5 roles)
-- ADMIN: full control, team mgmt, payouts, loans
-- BUSINESS_MANAGER: operations, approvals, expense caps
-- ACCOUNTANT: reconciliation, statements, initiate payouts (for approval)
-- AUDITOR: read-only ledger/statements/audit trails
-- CASHIER: receive payments + view store/terminal inflows only (NO outbound)
-- ---------------------------------------------------------------------------
CREATE TABLE business_members (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id        UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    user_id            UUID NOT NULL REFERENCES users(id),
    role               business_member_role NOT NULL,
    expense_cap_kobo   BIGINT,                    -- for BUSINESS_MANAGER / CASHIER cards
    can_approve_payouts BOOLEAN NOT NULL DEFAULT FALSE,
    can_initiate_payouts BOOLEAN NOT NULL DEFAULT FALSE,
    invited_by         UUID REFERENCES users(id),
    joined_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    status             VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    UNIQUE (business_id, user_id)
);
CREATE INDEX idx_biz_members_user ON business_members(user_id);

-- permission matrix (data-driven so future roles don't need migrations)
CREATE TABLE role_permissions (
    role           business_member_role NOT NULL,
    permission     VARCHAR(60) NOT NULL,          -- payout.initiate, payout.approve, ledger.read…
    is_granted     BOOLEAN NOT NULL,
    PRIMARY KEY (role, permission)
);
INSERT INTO role_permissions (role, permission, is_granted) VALUES
    ('ADMIN',            'payout.initiate', true),  ('ADMIN',            'payout.approve', true),
    ('ADMIN',            'team.manage', true),      ('ADMIN',            'loan.apply', true),
    ('ADMIN',            'ledger.read', true),      ('ADMIN',            'statement.export', true),
    ('BUSINESS_MANAGER', 'payout.initiate', true),  ('BUSINESS_MANAGER', 'payout.approve', true),
    ('BUSINESS_MANAGER', 'expense.manage', true),   ('BUSINESS_MANAGER', 'ledger.read', true),
    ('ACCOUNTANT',       'payout.initiate', true),  ('ACCOUNTANT',       'payout.approve', false),
    ('ACCOUNTANT',       'ledger.read', true),      ('ACCOUNTANT',       'reconcile.run', true),
    ('AUDITOR',          'ledger.read', true),      ('AUDITOR',          'audit.read', true),
    ('AUDITOR',          'payout.initiate', false), ('CASHIER',          'payment.receive', true),
    ('CASHIER',          'inflow.view', true),      ('CASHIER',          'payout.initiate', false);

-- ---------------------------------------------------------------------------
-- pos_terminals — terminal lifecycle by serial number + cluster hierarchies
-- ---------------------------------------------------------------------------
CREATE TABLE pos_clusters (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_cluster_id  UUID REFERENCES pos_clusters(id),
    name               VARCHAR(120) NOT NULL,
    aggregator_user_id UUID REFERENCES users(id),
    commission_bps     INT NOT NULL DEFAULT 0 CHECK (commission_bps BETWEEN 0 AND 10000),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE pos_terminals (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    serial_number       VARCHAR(60) NOT NULL UNIQUE,
    model               terminal_model NOT NULL,
    status              terminal_status NOT NULL DEFAULT 'INVENTORY',
    business_id         UUID REFERENCES businesses(id),
    agent_user_id       UUID REFERENCES users(id),
    cluster_id          UUID REFERENCES pos_clusters(id),
    fee_schedule_id     UUID,
    terminal_fee_kobo   BIGINT NOT NULL DEFAULT 0,
    cac_verified        BOOLEAN NOT NULL DEFAULT FALSE,   -- POS agents need CAC registration
    last_heartbeat_at   TIMESTAMPTZ,
    app_version         VARCHAR(20),
    assigned_at         TIMESTAMPTZ,
    activated_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_terminals_business ON pos_terminals(business_id) WHERE business_id IS NOT NULL;
CREATE TRIGGER trg_terminals_updated BEFORE UPDATE ON pos_terminals FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- merchant_fee_schedules — versioned: percent below threshold, flat cap above,
-- flat transfer fees, agent commission splits
-- ---------------------------------------------------------------------------
CREATE TABLE merchant_fee_schedules (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code                    VARCHAR(40) NOT NULL,
    version                 INT NOT NULL,
    percent_fee_bps         INT NOT NULL DEFAULT 0,        -- e.g. 60 bps = 0.6%
    threshold_kobo          BIGINT NOT NULL DEFAULT 0,     -- above threshold: flat fee
    flat_fee_above_kobo     BIGINT NOT NULL DEFAULT 0,
    transfer_flat_fee_kobo  BIGINT NOT NULL DEFAULT 0,
    agent_commission_bps    INT NOT NULL DEFAULT 0,
    aggregator_share_bps    INT NOT NULL DEFAULT 0,
    effective_from          TIMESTAMPTZ NOT NULL DEFAULT now(),
    effective_to            TIMESTAMPTZ,
    UNIQUE (code, version)
);
ALTER TABLE pos_terminals
    ADD CONSTRAINT fk_terminal_fee_schedule FOREIGN KEY (fee_schedule_id) REFERENCES merchant_fee_schedules(id);

-- ---------------------------------------------------------------------------
-- terminal_transactions — POS card withdrawals/purchases, pay-with-transfer
-- ---------------------------------------------------------------------------
CREATE TABLE terminal_transactions (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    terminal_id           UUID NOT NULL REFERENCES pos_terminals(id),
    merchant_reference    VARCHAR(60) NOT NULL UNIQUE,   -- push-checkout idempotency
    business_id           UUID NOT NULL REFERENCES businesses(id),
    wallet_id             UUID REFERENCES wallets(id),   -- merchant settlement wallet
    type                  VARCHAR(30) NOT NULL,          -- CARD_WITHDRAWAL | CARD_PURCHASE | PAY_WITH_TRANSFER
    amount_kobo           BIGINT NOT NULL CHECK (amount_kobo > 0),
    merchant_fee_kobo     BIGINT NOT NULL DEFAULT 0,
    agent_commission_kobo BIGINT NOT NULL DEFAULT 0,
    pan_last4             CHAR(4),
    auth_code             VARCHAR(12),
    rrn                   VARCHAR(24),                   -- retrieval reference number
    status                transfer_status NOT NULL DEFAULT 'PENDING',
    settlement_ledger_tx_id UUID REFERENCES ledger_transactions(id),
    is_settled            BOOLEAN NOT NULL DEFAULT FALSE,
    settled_at            TIMESTAMPTZ,
    customer_phone_e164   VARCHAR(20),
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_term_tx_status ON terminal_transactions(status, created_at);
CREATE INDEX idx_term_tx_business ON terminal_transactions(business_id, created_at DESC);
CREATE TRIGGER trg_term_tx_updated BEFORE UPDATE ON terminal_transactions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- terminal_support_tickets — POS self-service issue reporting / swap requests
-- ---------------------------------------------------------------------------
CREATE TABLE terminal_support_tickets (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    terminal_id    UUID NOT NULL REFERENCES pos_terminals(id),
    reported_by    UUID NOT NULL REFERENCES users(id),
    category       VARCHAR(40) NOT NULL,      -- HARDWARE | SOFTWARE | TRANSACTION | SWAP_REQUEST
    description    TEXT NOT NULL,
    status         VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    sla_due_at     TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '48 hours',
    resolved_at    TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Moniebook-lite: offline-first retail SME (inventory, checkout, CRM)
-- Rows carry client-generated UUIDs + sync timestamps for offline merge.
-- ---------------------------------------------------------------------------
CREATE TABLE retail_products (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id       UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    sku               VARCHAR(60) NOT NULL,
    name              VARCHAR(200) NOT NULL,
    category          VARCHAR(80),
    unit_price_kobo   BIGINT NOT NULL CHECK (unit_price_kobo >= 0),
    cost_price_kobo   BIGINT NOT NULL DEFAULT 0,
    quantity_on_hand  INT NOT NULL DEFAULT 0,
    reorder_level     INT NOT NULL DEFAULT 0,
    is_active         BOOLEAN NOT NULL DEFAULT TRUE,
    client_updated_at TIMESTAMPTZ,             -- offline-first sync watermark
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (business_id, sku)
);

CREATE TABLE retail_customers (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id       UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name              VARCHAR(200) NOT NULL,
    phone_e164        VARCHAR(20),
    email             CITEXT,
    notes             TEXT,
    total_spent_kobo  BIGINT NOT NULL DEFAULT 0,
    client_updated_at TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE retail_invoices (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id        UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    invoice_number     VARCHAR(40) NOT NULL,
    retail_customer_id UUID REFERENCES retail_customers(id),
    terminal_id        UUID REFERENCES pos_terminals(id),
    subtotal_kobo      BIGINT NOT NULL CHECK (subtotal_kobo >= 0),
    discount_kobo      BIGINT NOT NULL DEFAULT 0,
    total_kobo         BIGINT NOT NULL CHECK (total_kobo >= 0),
    amount_paid_kobo   BIGINT NOT NULL DEFAULT 0,
    payment_method     VARCHAR(20),             -- CASH | CARD | TRANSFER | SPLIT
    status             VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    issued_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    client_updated_at  TIMESTAMPTZ,
    UNIQUE (business_id, invoice_number)
);

CREATE TABLE retail_invoice_lines (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id        UUID NOT NULL REFERENCES retail_invoices(id) ON DELETE CASCADE,
    product_id        UUID REFERENCES retail_products(id),
    description       VARCHAR(200) NOT NULL,
    quantity          INT NOT NULL CHECK (quantity > 0),
    unit_price_kobo   BIGINT NOT NULL CHECK (unit_price_kobo >= 0),
    line_total_kobo   BIGINT NOT NULL CHECK (line_total_kobo >= 0)
);

-- inventory movements (offline-safe append-only)
CREATE TABLE retail_stock_movements (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id       UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    product_id        UUID NOT NULL REFERENCES retail_products(id),
    movement_type     VARCHAR(20) NOT NULL,     -- SALE | PURCHASE | ADJUSTMENT | RETURN
    quantity_delta    INT NOT NULL,
    reference         VARCHAR(60),
    client_updated_at TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
