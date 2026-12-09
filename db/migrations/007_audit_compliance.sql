-- ============================================================================
-- 007_audit_compliance.sql — append-only audit_logs, AML/NFIU reporting hooks
-- (STR/CTR/ITR), notification log, security/risk events
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- audit_logs — append-only (UPDATE/DELETE blocked by trigger). Every privileged
-- action and PII access lands here for DPO auditability (NDPA 2023).
-- ---------------------------------------------------------------------------
CREATE TABLE audit_logs (
    id               BIGSERIAL PRIMARY KEY,
    actor_user_id    UUID,
    actor_type       VARCHAR(20) NOT NULL DEFAULT 'USER',  -- USER | ADMIN | SYSTEM | SUPPORT
    action           VARCHAR(80) NOT NULL,                 -- e.g. KYC.TIER_UPGRADE, DEVICE.PAIR
    entity_type      VARCHAR(60) NOT NULL,
    entity_id        VARCHAR(60),
    before_state     JSONB,
    after_state      JSONB,
    ip_address       INET,
    device_id        UUID,
    request_id       UUID,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_actor ON audit_logs(actor_user_id, created_at DESC);
CREATE INDEX idx_audit_entity ON audit_logs(entity_type, entity_id);
CREATE INDEX idx_audit_action_time ON audit_logs(action, created_at DESC);

CREATE OR REPLACE FUNCTION forbid_audit_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'AUDIT_IMMUTABLE: audit_logs cannot be %', TG_OP
        USING ERRCODE = 'raise_exception';
END;
$$;
CREATE TRIGGER trg_audit_immutable
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION forbid_audit_mutation();

-- ---------------------------------------------------------------------------
-- aml_reports — NFIU auto-flagging within 24h SLA
--   STR: suspicious transactions (risk engine hooks)
--   CTR: cash transactions ≥ ₦5,000,000 (individual) / ₦10,000,000 (corporate)
--   ITR: international transfers ≥ $10,000
-- ---------------------------------------------------------------------------
CREATE TABLE aml_reports (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_type        aml_report_type NOT NULL,
    status             aml_report_status NOT NULL DEFAULT 'FLAGGED',
    user_id            UUID REFERENCES users(id),
    business_id        UUID,
    related_entity_type VARCHAR(40),
    related_entity_id  UUID,
    amount_kobo        BIGINT,
    currency           currency_code NOT NULL DEFAULT 'NGN',
    narrative          TEXT NOT NULL,
    filing_deadline_at TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '24 hours',
    filed_at           TIMESTAMPTZ,
    filed_by           UUID REFERENCES users(id),
    nfiu_reference     VARCHAR(80),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_aml_due ON aml_reports(status, filing_deadline_at) WHERE status IN ('FLAGGED', 'DRAFT');
CREATE TRIGGER trg_aml_updated BEFORE UPDATE ON aml_reports FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- risk_events — scored events feeding the watchlist/STR hooks
-- ---------------------------------------------------------------------------
CREATE TABLE risk_events (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID NOT NULL REFERENCES users(id),
    event_type     VARCHAR(60) NOT NULL,       -- VELOCITY | DEVICE_CHANGE | WATCHLIST_HIT | STRUCTURING…
    risk_score     SMALLINT NOT NULL CHECK (risk_score BETWEEN 0 AND 100),
    payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
    action_taken   VARCHAR(40),                -- NONE | WATCHLIST_HOLD | STR_FLAG | PND | FREEZE
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_risk_user ON risk_events(user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- notification_log — outbound comms (PII must be masked before logging)
-- ---------------------------------------------------------------------------
CREATE TABLE notification_log (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        UUID REFERENCES users(id),
    channel        VARCHAR(12) NOT NULL,       -- SMS | EMAIL | PUSH | IN_APP
    template_code  VARCHAR(60) NOT NULL,
    masked_target  VARCHAR(60) NOT NULL,       -- e.g. +234****5678, a***@e***.com
    payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
    provider_message_id VARCHAR(80),
    status         VARCHAR(20) NOT NULL DEFAULT 'QUEUED',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- daily_limit_counters — fast lookup for tier daily-outflow + device 24h caps
-- (the authoritative limits live in tier_limit_configs; this is usage)
-- ---------------------------------------------------------------------------
CREATE TABLE daily_limit_counters (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL REFERENCES users(id),
    counter_date      DATE NOT NULL DEFAULT current_date,
    counter_kind      VARCHAR(30) NOT NULL,     -- TIER_OUTFLOW | DEVICE_NEW | ATM_DAILY | CASH_WEEKLY
    used_kobo         BIGINT NOT NULL DEFAULT 0 CHECK (used_kobo >= 0),
    window_start      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, counter_date, counter_kind)
);

COMMIT;
