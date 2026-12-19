-- Only future settled 5d fetches populate this pair. The mutable close remains
-- available to its existing consumers. Never infer observation times for old rows.
ALTER TABLE daily_prices
    ADD COLUMN IF NOT EXISTS first_yf_factor double precision,
    ADD COLUMN IF NOT EXISTS first_yf_observed_at timestamptz;
