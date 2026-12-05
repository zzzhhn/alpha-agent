-- Copy trading moves only simulated cash. The sleeve is not available to
-- manual order submission or settlement until explicitly released by stop.
CREATE TABLE sim_copy_subscription (
    id bigserial PRIMARY KEY,
    account_id bigint NOT NULL REFERENCES sim_account(id) ON DELETE CASCADE,
    source_account_id bigint NOT NULL REFERENCES sim_account(id) ON DELETE CASCADE,
    account_cohort_id integer NOT NULL,
    source_cohort_id integer NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','stopped')),
    budget double precision NOT NULL CHECK (budget>0 AND budget<=100000000),
    ratio double precision NOT NULL CHECK (ratio>0 AND ratio<=1),
    max_weight double precision NOT NULL CHECK (max_weight>0 AND max_weight<=1),
    cash double precision NOT NULL CHECK (cash>=0 AND cash<'Infinity'::float8),
    fees double precision NOT NULL DEFAULT 0,
    slippage_cost double precision NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    stopped_at timestamptz,
    CHECK (account_id<>source_account_id)
);
CREATE UNIQUE INDEX sim_copy_one_open_subscription ON sim_copy_subscription(account_id)
    WHERE status IN ('active','paused');
CREATE INDEX sim_copy_source_open ON sim_copy_subscription(source_account_id,source_cohort_id)
    WHERE status IN ('active','paused');

CREATE TABLE sim_copy_position (
    subscription_id bigint NOT NULL REFERENCES sim_copy_subscription(id) ON DELETE CASCADE,
    ticker text NOT NULL,
    instrument_id bigint NOT NULL REFERENCES sim_instrument(id),
    qty integer NOT NULL CHECK (qty>=0),
    avg_cost double precision NOT NULL CHECK (avg_cost>=0 AND avg_cost<'Infinity'::float8),
    realized_pnl double precision NOT NULL DEFAULT 0,
    mark_price double precision,
    mark_at timestamptz,
    mark_checked_at timestamptz,
    price_quality text,
    PRIMARY KEY(subscription_id,ticker)
);

-- Transactional outbox for source fills and execution receipts for the copy.
-- Its source-order key is never reused after pause, stop or settings changes.
CREATE TABLE sim_copy_event (
    id bigserial PRIMARY KEY,
    subscription_id bigint NOT NULL REFERENCES sim_copy_subscription(id) ON DELETE CASCADE,
    source_order_id bigint REFERENCES sim_order(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('bot_fill','initial_sync','realign')),
    ticker text NOT NULL,
    instrument_id bigint NOT NULL REFERENCES sim_instrument(id),
    side text NOT NULL CHECK (side IN ('buy','sell')),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','filled','skipped','expired','cancelled')),
    reason text,
    source_qty integer,
    source_position_qty integer,
    source_pre_nav double precision,
    source_price double precision,
    source_filled_at timestamptz,
    requested_qty integer CHECK (requested_qty>=0),
    fee_bps double precision NOT NULL CHECK (fee_bps>=0 AND fee_bps<10000),
    slippage_bps double precision NOT NULL CHECK (slippage_bps>=0 AND slippage_bps<10000),
    fill_qty integer CHECK (fill_qty>0),
    fill_price double precision,
    fee double precision,
    slippage_cost double precision,
    filled_at timestamptz,
    created_at timestamptz NOT NULL,
    accepted_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    execution_evidence jsonb,
    UNIQUE(subscription_id,source_order_id),
    CHECK ((kind='bot_fill')=(source_order_id IS NOT NULL)),
    CHECK (accepted_at>=created_at AND expires_at>accepted_at)
);
CREATE INDEX sim_copy_event_pending ON sim_copy_event(accepted_at,id) WHERE status='pending';
CREATE INDEX sim_copy_event_subscription ON sim_copy_event(subscription_id,id DESC);
CREATE INDEX sim_copy_event_subscription_pending ON sim_copy_event(subscription_id,id) WHERE status='pending';
