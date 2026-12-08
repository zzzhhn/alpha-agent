-- Owner-authorized, one-shot administrative operation. Execute in a SERIALIZABLE
-- transaction with owner email, source ID, destination ID, close date and
-- expected position count. Zero returned rows = nothing copied.
WITH locked AS MATERIALIZED (
    SELECT a.* FROM sim_account a JOIN users u ON u.id=a.user_id
    WHERE u.email=$1 AND a.id IN ($2,$3) AND a.kind='bot' AND a.status='active'
      AND a.archived_at IS NULL ORDER BY a.id FOR UPDATE OF a
), src AS (
    SELECT * FROM locked WHERE id=$2 AND strategy='standard'
), dst AS (
    SELECT * FROM locked WHERE id=$3 AND strategy='tactical5' AND cash=initial_cash
), fills AS (
    SELECT o.*,sum(CASE side WHEN 'buy' THEN qty ELSE -qty END)
        OVER (PARTITION BY ticker ORDER BY filled_at,o.id) AS balance,
        sum(CASE side WHEN 'buy' THEN qty ELSE -qty END) OVER (PARTITION BY ticker) AS net
    FROM sim_order o JOIN src s ON s.id=o.account_id AND o.cohort_id=s.reset_count
    WHERE o.status='filled'
), entries AS (
    SELECT DISTINCT ON (ticker) ticker,id,net,filled_at,fill_date FROM fills
    WHERE side='buy' AND balance=qty AND filled_at IS NOT NULL AND fill_date IS NOT NULL
    ORDER BY ticker,filled_at DESC,id DESC
), positions AS MATERIALIZED (
    SELECT p.*,e.id AS entry_order_id,e.filled_at,e.fill_date FROM sim_position p
    JOIN src s ON s.id=p.account_id AND p.cohort_id=s.reset_count
    JOIN entries e ON e.ticker=p.ticker AND e.net=p.qty
    WHERE p.qty>0 AND p.mark_price>0 AND p.price_quality='session_close'
      AND (p.mark_at AT TIME ZONE 'America/New_York')::date=$4::date
      AND e.fill_date<=$4::date AND p.avg_cost>0 AND p.instrument_id IS NOT NULL
), seed AS (
    INSERT INTO sim_bot_opening_book(account_id,cohort_id,source_account_id,source_cohort_id,
        previous_cash,cash,equity,session_date,lots)
    SELECT d.id,d.reset_count+1,s.id,s.reset_count,d.cash,s.cash,v.portfolio_value,$4::date,
        (SELECT jsonb_agg(jsonb_build_object('ticker',ticker,'qty',qty,'avg_cost',avg_cost,
            'entry_order_id',entry_order_id,'fill_date',fill_date,'filled_at',filled_at,
            'mark_price',mark_price) ORDER BY ticker) FROM positions)
    FROM src s CROSS JOIN dst d JOIN sim_bot_config c ON c.account_id=d.id
    JOIN sim_equity_daily v ON v.account_id=s.id AND v.cohort_id=s.reset_count
       AND v.as_of_date=$4::date AND v.valuation_quality='session_close'
    WHERE s.user_id=d.user_id AND $5::int BETWEEN 1 AND (c.config->>'max_positions')::int
      AND (SELECT count(*) FROM positions)=$5
      AND (SELECT count(*) FROM sim_position WHERE account_id=s.id AND cohort_id=s.reset_count AND qty>0)=$5
      AND abs(v.portfolio_value-s.cash-(SELECT sum(qty*mark_price) FROM positions))<0.01
      AND NOT EXISTS (SELECT FROM sim_equity_daily WHERE account_id IN (s.id,d.id) AND as_of_date>$4::date)
      AND NOT EXISTS (SELECT FROM sim_position WHERE account_id=d.id)
      AND NOT EXISTS (SELECT FROM sim_order WHERE account_id=d.id OR (account_id=s.id AND status='pending'))
      AND NOT EXISTS (SELECT FROM sim_bot_run WHERE account_id IN (s.id,d.id) AND status IN ('queued','running'))
      AND NOT EXISTS (SELECT FROM sim_copy_subscription WHERE source_account_id=d.id AND status<>'stopped')
    ON CONFLICT DO NOTHING RETURNING *
), opened AS (
    INSERT INTO sim_position(account_id,cohort_id,ticker,qty,avg_cost,opened_at,instrument_id,
                             mark_price,mark_at,price_quality)
    SELECT b.account_id,b.cohort_id,p.ticker,p.qty,p.avg_cost,p.filled_at,p.instrument_id,
           p.mark_price,p.mark_at,p.price_quality FROM positions p CROSS JOIN seed b RETURNING ticker
), baseline AS (
    INSERT INTO sim_equity_daily(account_id,cohort_id,as_of_date,portfolio_value,cash,
        unrealized_pnl,realized_pnl,benchmark_close,benchmark_close_at,valuation_quality,valued_at)
    SELECT b.account_id,b.cohort_id,b.session_date,b.equity,b.cash,
           (SELECT sum(qty*(mark_price-avg_cost)) FROM positions),0,v.benchmark_close,
           v.benchmark_close_at,'session_close',b.created_at
    FROM seed b JOIN sim_equity_daily v ON v.account_id=b.source_account_id
      AND v.cohort_id=b.source_cohort_id AND v.as_of_date=b.session_date
)
UPDATE sim_account a SET reset_count=b.cohort_id,initial_cash=b.equity,cash=b.cash
FROM seed b WHERE a.id=b.account_id
RETURNING a.id,a.cash,a.initial_cash,(SELECT count(*) FROM opened) AS copied
