-- A renewal changes the tactical clock, never the fill ledger or cash.
CREATE TABLE sim_bot_tactical_renewal (
    account_id bigint NOT NULL REFERENCES sim_account(id),
    cohort_id integer NOT NULL,
    ticker text NOT NULL,
    entry_order_id bigint NOT NULL REFERENCES sim_order(id),
    renewed_by_run_id uuid NOT NULL REFERENCES sim_bot_run(id),
    reviewed_at timestamptz NOT NULL,
    next_cycle_session date NOT NULL,
    PRIMARY KEY (account_id, cohort_id, ticker, entry_order_id, next_cycle_session)
);

CREATE INDEX idx_sim_order_tactical_fills ON sim_order(account_id,cohort_id,ticker,filled_at,id)
    WHERE status='filled' AND filled_at IS NOT NULL;
