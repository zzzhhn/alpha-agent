-- An opening balance is not an order. Keep both the original lot clock and
-- the destination's prior capital without transferring fills or credentials.
CREATE TABLE sim_bot_opening_book (
    account_id bigint PRIMARY KEY REFERENCES sim_account(id),
    cohort_id integer NOT NULL,
    source_account_id bigint NOT NULL REFERENCES sim_account(id),
    source_cohort_id integer NOT NULL,
    previous_cash double precision NOT NULL,
    cash double precision NOT NULL,
    equity double precision NOT NULL,
    session_date date NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    lots jsonb NOT NULL CHECK (jsonb_array_length(lots)>0),
    CHECK (account_id<>source_account_id)
);
