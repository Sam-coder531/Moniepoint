-- ============================================================================
-- 006_credit_disputes.sql — cashflow-backed working-capital loans, disputes &
-- chargebacks (120-day window), automated reconciliation
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- loan_offers — pre-qualified offers from the cashflow underwriting engine
-- ---------------------------------------------------------------------------
CREATE TABLE loan_offers (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                 UUID REFERENCES users(id),
    business_id             UUID REFERENCES businesses(id),
    max_amount_kobo         BIGINT NOT NULL CHECK (max_amount_kobo > 0),
    interest_rate_bps       INT NOT NULL CHECK (interest_rate_bps >= 0),
    tenor_days              INT NOT NULL CHECK (tenor_days > 0),
    scoring_snapshot        JSONB NOT NULL,       -- inflow volume, consistency, balance history, chargeback rate
    eligibility_score       SMALLINT NOT NULL CHECK (eligibility_score BETWEEN 0 AND 100),
    expires_at              TIMESTAMPTZ NOT NULL,
    accepted_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT loan_offer_owner CHECK ((user_id IS NOT NULL)::INT + (business_id IS NOT NULL)::INT = 1)
);
CREATE INDEX idx_loan_offers_live ON loan_offers(user_id, business_id) WHERE accepted_at IS NULL;

-- ---------------------------------------------------------------------------
-- loans — workflow: OFFERED → APPLIED → UNDERWRITING → APPROVED → DISBURSED
--          → REPAYING → COMPLETED (48h decision SLA tracked via decision_due_at)
-- ---------------------------------------------------------------------------
CREATE TABLE loans (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    loan_offer_id           UUID REFERENCES loan_offers(id),
    user_id                 UUID REFERENCES users(id),
    business_id             UUID REFERENCES businesses(id),
    reference               VARCHAR(60) NOT NULL UNIQUE,
    idempotency_key         UUID NOT NULL UNIQUE,
    principal_kobo          BIGINT NOT NULL CHECK (principal_kobo > 0),
    interest_rate_bps       INT NOT NULL CHECK (interest_rate_bps >= 0),
    total_repayable_kobo    BIGINT NOT NULL CHECK (total_repayable_kobo > 0),
    outstanding_kobo        BIGINT NOT NULL CHECK (outstanding_kobo >= 0),
    tenor_days              INT NOT NULL,
    status                  loan_status NOT NULL DEFAULT 'APPLIED',
    decision_due_at         TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '48 hours',
    approved_by             UUID REFERENCES users(id),
    approved_at             TIMESTAMPTZ,
    disbursed_ledger_tx_id  UUID REFERENCES ledger_transactions(id),
    disbursement_transfer_id UUID REFERENCES transfers(id),
    first_repayment_date    DATE,
    maturity_date           DATE,
    days_in_arrears         INT NOT NULL DEFAULT 0,
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT loans_owner CHECK ((user_id IS NOT NULL)::INT + (business_id IS NOT NULL)::INT = 1)
);
CREATE INDEX idx_loans_status ON loans(status, decision_due_at);
CREATE TRIGGER trg_loans_updated BEFORE UPDATE ON loans FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE loan_repayment_schedule (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    loan_id           UUID NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
    installment_no    INT NOT NULL,
    due_date          DATE NOT NULL,
    principal_kobo    BIGINT NOT NULL CHECK (principal_kobo >= 0),
    interest_kobo     BIGINT NOT NULL CHECK (interest_kobo >= 0),
    total_due_kobo    BIGINT NOT NULL CHECK (total_due_kobo >= 0),
    paid_kobo         BIGINT NOT NULL DEFAULT 0,
    status            VARCHAR(20) NOT NULL DEFAULT 'SCHEDULED', -- SCHEDULED | PARTIAL | PAID | OVERDUE
    UNIQUE (loan_id, installment_no)
);

-- repayment sweeps from incoming business settlements
CREATE TABLE loan_sweep_events (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    loan_id            UUID NOT NULL REFERENCES loans(id),
    source_ledger_tx_id UUID REFERENCES ledger_transactions(id),  -- inbound settlement
    sweep_ledger_tx_id  UUID REFERENCES ledger_transactions(id),  -- repayment debit
    amount_kobo        BIGINT NOT NULL CHECK (amount_kobo > 0),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- disputes — user/merchant dispute portal
-- Card disputes: submission window enforced app-side (120 days) + CHECK here
-- via occurred_at relationship; mistaken transfers route to RECALL, not chargeback
-- ---------------------------------------------------------------------------
CREATE TABLE disputes (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dispute_number        VARCHAR(30) NOT NULL UNIQUE,
    user_id               UUID NOT NULL REFERENCES users(id),
    business_id           UUID,
    type                  dispute_type NOT NULL,
    related_transfer_id   UUID REFERENCES transfers(id),
    related_terminal_tx_id UUID REFERENCES terminal_transactions(id),
    related_bill_payment_id UUID REFERENCES bill_payments(id),
    amount_kobo           BIGINT NOT NULL CHECK (amount_kobo > 0),
    original_tx_occurred_at TIMESTAMPTZ,
    description           TEXT NOT NULL,
    evidence_keys         JSONB NOT NULL DEFAULT '[]'::jsonb,  -- s3 keys of receipts/screenshots
    status                dispute_status NOT NULL DEFAULT 'OPEN',
    sla_due_at            TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '48 hours',   -- 24-48 business-hour SLA tracked app-side
    resolution_note       TEXT,
    refund_ledger_tx_id   UUID REFERENCES ledger_transactions(id),
    resolved_by           UUID REFERENCES users(id),
    resolved_at           TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT disputes_120_day_window CHECK (
        original_tx_occurred_at IS NULL
        OR original_tx_occurred_at >= created_at - INTERVAL '120 days'
    )
);
CREATE INDEX idx_disputes_status ON disputes(status, sla_due_at);
CREATE TRIGGER trg_disputes_updated BEFORE UPDATE ON disputes FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- reconciliation — worker runs comparing internal PENDING txs vs provider
-- ---------------------------------------------------------------------------
CREATE TABLE reconciliation_runs (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at      TIMESTAMPTZ,
    scope             VARCHAR(40) NOT NULL,     -- TRANSFERS | BILLS | TERMINAL | SETTLEMENT
    scanned_count     INT NOT NULL DEFAULT 0,
    matched_count     INT NOT NULL DEFAULT 0,
    discrepancy_count INT NOT NULL DEFAULT 0,
    status            VARCHAR(20) NOT NULL DEFAULT 'RUNNING'
);

CREATE TABLE reconciliation_discrepancies (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id              UUID NOT NULL REFERENCES reconciliation_runs(id),
    entity_type         VARCHAR(30) NOT NULL,   -- TRANSFER | BILL_PAYMENT | TERMINAL_TX
    entity_id           UUID NOT NULL,
    internal_status     VARCHAR(30) NOT NULL,
    provider_status     VARCHAR(30),
    internal_amount_kobo BIGINT,
    provider_amount_kobo BIGINT,
    status              recon_status NOT NULL DEFAULT 'UNMATCHED_INTERNAL',
    resolved_action     VARCHAR(40),            -- SETTLE | REVERSE | MANUAL_REFUND | IGNORE
    resolved_by         UUID REFERENCES users(id),
    resolved_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_recon_open ON reconciliation_discrepancies(status) WHERE status <> 'RESOLVED';

COMMIT;
