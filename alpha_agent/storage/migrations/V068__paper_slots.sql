ALTER TABLE sim_account
    ADD COLUMN slot smallint DEFAULT 1,
    ADD COLUMN is_default boolean NOT NULL DEFAULT true,
    ADD COLUMN strategy text NOT NULL DEFAULT 'standard',
    ADD COLUMN request_id uuid,
    ADD COLUMN archived_at timestamptz,
    ADD CONSTRAINT paper_slot_valid CHECK (
      (archived_at IS NULL AND slot IS NOT NULL AND slot BETWEEN 1 AND 5)
      OR (archived_at IS NOT NULL AND slot IS NULL AND NOT is_default AND status='disabled')),
    ADD CONSTRAINT paper_strategy_valid CHECK (strategy='standard' OR (strategy='tactical5' AND kind='bot')),
    ADD UNIQUE (user_id,request_id), ADD UNIQUE (user_id,kind,slot);
ALTER TABLE sim_account DROP CONSTRAINT sim_account_user_kind_key;
CREATE UNIQUE INDEX sim_account_default ON sim_account(user_id,kind) WHERE is_default;
