-- Optional, compact end-of-day evidence. No historical marks are inferred.
-- Null is deliberate: rollout and older accounts must remain distinguishable.
ALTER TABLE sim_bot_valuation_job ADD COLUMN IF NOT EXISTS review_closes jsonb;
