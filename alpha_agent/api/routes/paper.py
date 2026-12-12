"""GET/POST /api/paper/* — per-user paper-trading simulator.

All routes require auth via require_user. Account is auto-created on first
access (UPSERT pattern). Fill simulation runs in the daily cron, not here.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
from datetime import UTC, date, datetime
from functools import lru_cache
from typing import Any, Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from alpha_agent.api.dependencies import get_db_pool
from alpha_agent.auth.dependencies import require_user
from alpha_agent.market_session import latest_completed_xnys_session, xnys_close
from alpha_agent.paper.accounts import change_account, create_account, create_bot_account, guard_no_copy, resolve_account
from alpha_agent.paper.daily_valuation import read_daily_closes
from alpha_agent.paper.fill_engine import market_order_window
from alpha_agent.paper.market_order_identity import market_identity_verified, read_market_instrument

router = APIRouter(prefix="/api/paper", tags=["paper"])
PAPER_FEE_BPS = 10.0

# ── Pydantic models ──────────────────────────────────────────────────────────

class AccountSummary(BaseModel):
    slot: int | None
    is_default: bool
    strategy: str
    account_id: int
    kind: Literal['human', 'bot']
    name: str
    status: str
    initial_cash: float


class AccountListResponse(BaseModel):
    accounts: list[AccountSummary]


class CreateBotAccountRequest(BaseModel):
    kind: Literal['human', 'bot'] | None = None
    request_id: UUID | None = None
    strategy: Literal['standard', 'tactical5'] = 'standard'
    name: str = Field(..., min_length=1, max_length=80)
    initial_cash: float = Field(..., gt=0, allow_inf_nan=False)


class AccountUpdate(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    archive: bool = False


class PositionOut(BaseModel):
    ticker: str
    qty: int
    manual_qty: int | None = None
    copy_qty: int | None = None
    avg_cost: float
    current_price: float | None
    unrealized_pnl: float | None
    unrealized_pct: float | None
    price_quality: str | None = None
    mark_at: str | None = None


class ValuationSnapshot(BaseModel):
    portfolio_value: float
    unrealized_pnl: float
    total_return_pct: float | None
    valued_at: str
    market_date: str
    valuation_quality: str


class ReferenceValuation(ValuationSnapshot):
    newest_mark_at: str


class ValuationIssue(BaseModel):
    ticker: str
    quality: str
    as_of: str | None


class AccountResponse(BaseModel):
    account_id: int
    manual_fee_bps: float | None = None
    cash: float
    reserved_cash: float
    available_cash: float
    initial_cash: float
    portfolio_value: float | None
    total_return_pct: float | None
    unrealized_pnl: float | None
    realized_pnl: float
    positions: list[PositionOut]
    pending_orders: int
    reset_count: int
    valuation_quality: str | None = None
    valued_at: str | None = None
    last_valid_valuation: ValuationSnapshot | None = None
    reference_valuation: ReferenceValuation | None = None
    valuation_issues: list[ValuationIssue] = Field(default_factory=list)


class PlaceOrderRequest(BaseModel):
    ticker: str = Field(..., min_length=1, max_length=10)
    side: str = Field(..., pattern="^(buy|sell)$")
    order_type: str = Field(..., pattern="^(market|limit)$")
    qty: int = Field(..., gt=0)
    limit_price: float | None = None
    # Pick attribution is supplied together for a recommendation order.
    # Legacy clients supplied only the date, ticker and run.
    pick_date: date | None = None
    pick_ticker: str | None = Field(default=None, max_length=10)
    pick_run_id: int | None = Field(default=None, gt=0)
    pick_mode: Literal["short", "long"] | None = None
    pick_side: Literal["long", "short"] | None = None


class OrderResponse(BaseModel):
    order_id: int
    status: str
    signal_date: str
    message: str


class OrderOut(BaseModel):
    id: int
    ticker: str
    side: str
    order_type: str
    qty: int
    limit_price: float | None
    signal_date: str
    fill_date: str | None
    fill_price: float | None
    status: str
    fail_reason: str | None = None
    pick_date: str | None = None
    pick_ticker: str | None = None
    source_run_id: int | None = None
    source_policy_id: str | None = None
    source_payload_hash: str | None = None
    reserved_notional: float = 0.0
    fee_bps: float = 0.0
    transaction_cost: float = 0.0
    cohort_id: int = 0
    bot_run_id: str | None = None
    execution_model: str = 'daily_close_v1'
    accepted_at: str | None = None
    expires_at: str | None = None
    filled_at: str | None = None
    cancel_requested_at: str | None = None
    reference_price: float | None = None
    slippage_bps: float = 0.0
    execution_evidence: dict | None = None


class OrderListResponse(BaseModel):
    orders: list[OrderOut]
    total: int


class EquityPoint(BaseModel):
    date: str
    portfolio_value: float | None
    benchmark_index: float | None
    valuation_quality: str | None = None
    valued_at: str | None = None


class EquityCurveResponse(BaseModel):
    series: list[EquityPoint]
    base_date: str | None


class ResetResponse(BaseModel):
    reset_count: int
    cash: float
    message: str


class TickerAttribution(BaseModel):
    ticker: str
    realized_pnl: float
    unrealized_pnl: float | None
    pick_linked_trades: int
    self_directed_trades: int
    latest_pick_date: str | None = None
    copy_trades: int = 0
    source_type: str = Field(pattern="^(pick|manual|copy|mixed)$")


class AttributionResponse(BaseModel):
    tickers: list[TickerAttribution]


# ── Helpers ──────────────────────────────────────────────────────────────────

async def _get_or_create_account(pool: Any, user_id: int) -> dict[str, Any]:
    """Compatibility name: legacy routes can resolve only the human account."""
    return await resolve_account(pool, user_id)


def _account_summary(account: dict[str, Any]) -> AccountSummary:
    return AccountSummary(
        account_id=account['id'], kind=account['kind'], name=account['name'],
        status=account['status'], initial_cash=account['initial_cash'],
        slot=account.get('slot', 1), is_default=account.get('is_default', True),
        strategy=account.get('strategy', 'standard'),
    )


def _require_human(account: dict[str, Any]) -> None:
    if account.get('archived_at'):
        raise HTTPException(409, '已归档账户只读')
    if account.get('kind', 'human') != 'human':
        raise HTTPException(status_code=403, detail="manual changes require a human account")


def _is_en_locale() -> bool:
    return os.environ.get("LOCALE", "zh") == "en"


def _insufficient_cash_message(ticker: str, est_cost: float, cash: float) -> str:
    return (
        f"Insufficient cash: buying {ticker} costs an estimated ${est_cost:,.2f}, "
        f"but available cash is ${cash:,.2f}"
        if _is_en_locale()
        else f"现金不足：买入 {ticker} 预计需要 ${est_cost:,.2f}，可用现金仅 ${cash:,.2f}"
    )


def _insufficient_position_message(ticker: str, qty: int, held_qty: int) -> str:
    return (
        f"Insufficient position: you hold {held_qty} shares of {ticker}, cannot sell {qty}"
        if _is_en_locale()
        else f"持仓不足：{ticker} 现持有 {held_qty} 股，无法卖出 {qty} 股"
    )


def _price_unavailable_message(ticker: str) -> str:
    return (
        f"No trusted close is available for {ticker}; the order was not reserved"
        if _is_en_locale()
        else f"{ticker} 暂无可信收盘价，无法预留资金，订单未提交"
    )


def _market_identity_unavailable(ticker: str) -> HTTPException:
    detail = (f"Security identity could not be verified for {ticker}" if _is_en_locale()
              else f"{ticker} 的证券身份待核验")
    return HTTPException(status_code=400, detail=detail)


async def _market_order_admission(
    conn: Any, ticker: str, signal: date, now: datetime,
) -> tuple[int, float, datetime, dict]:
    target, deadline = market_order_window(signal)
    instrument = await read_market_instrument(conn, ticker)
    if not market_identity_verified(ticker, target, instrument):
        raise _market_identity_unavailable(ticker)
    session = latest_completed_xnys_session(now)
    quote = (await read_daily_closes(conn, [ticker], session)).get(ticker)
    if quote is None:
        raise HTTPException(status_code=400, detail=_price_unavailable_message(ticker))
    if instrument is None:
        await conn.execute("INSERT INTO sim_instrument(ticker) VALUES($1) ON CONFLICT(ticker) DO NOTHING", ticker)
        instrument = await read_market_instrument(conn, ticker)
        if instrument is None or not market_identity_verified(ticker, target, instrument):
            raise _market_identity_unavailable(ticker)
    return instrument['id'], quote['close'], xnys_close(deadline), {
        'execution_model': 'daily_close_v1', 'reference_date': session.isoformat(),
        'target_session_date': target.isoformat(), 'quote_deadline_session_date': deadline.isoformat(),
    }


def _canonical_payload_hash(payload: Any) -> str:
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except json.JSONDecodeError:
            payload = payload
    canonical = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


async def _resolve_pick_provenance(
    conn: Any,
    body: PlaceOrderRequest,
) -> tuple[int | None, str | None, str | None]:
    """Verify a pick-linked order against the immutable product ledger.

    The client identifies the run; the server derives policy and payload hash
    from the ledger so neither can be forged by a browser request.
    """
    supplied = (body.pick_date, body.pick_ticker, body.pick_run_id)
    if not any(value is not None for value in (*supplied, body.pick_mode, body.pick_side)):
        return None, None, None
    if not all(value is not None for value in supplied):
        raise HTTPException(
            status_code=400,
            detail="pick_date, pick_ticker and pick_run_id must be set together",
        )
    if body.pick_ticker.upper() != body.ticker.upper():
        raise HTTPException(status_code=400, detail="pick_ticker must match ticker")
    if body.pick_side is not None and body.pick_mode is None:
        raise HTTPException(status_code=400, detail="pick_side requires pick_mode")
    if body.pick_mode is not None:
        from alpha_agent.api.routes.picks import resolve_canonical_order_source

        policy_id, payload = await resolve_canonical_order_source(
            conn, run_id=body.pick_run_id, market_date=body.pick_date,
            ticker=body.ticker.upper(), mode=body.pick_mode, side=body.pick_side or "long",
        )
        return body.pick_run_id, policy_id, _canonical_payload_hash(payload)
    row = await conn.fetchrow(
        """
        SELECT rr.id, rr.scheduled_for_date, rr.weight_policy_id,
               rs.user_visible_payload_json
        FROM research_run rr
        JOIN rating_snapshot rs ON rs.run_id = rr.id
        WHERE rr.id=$1 AND rr.status='complete' AND rs.ticker=$2
          AND rs.eligible=true
        """,
        body.pick_run_id,
        body.ticker.upper(),
    )
    if row is None or row["scheduled_for_date"] != body.pick_date:
        raise HTTPException(status_code=400, detail="pick provenance is not canonical")
    return (
        int(row["id"]),
        row["weight_policy_id"],
        _canonical_payload_hash(row["user_visible_payload_json"]),
    )


@lru_cache(maxsize=1)
def _xnys_calendar():
    # Keep the pandas-backed calendar import off the application startup path.
    # It is only needed when an order is placed, and is cached thereafter.
    import exchange_calendars as xcals

    return xcals.get_calendar("XNYS")


def _paper_signal_session(now: datetime | None = None) -> date:
    """Map an order instant to the latest applicable US market session.

    Fills select the first daily close strictly after signal_date. Using the
    server's UTC calendar date after the US close can therefore skip the next
    US session. The New York date, rolled back across weekends and exchange
    holidays, preserves the intended D+1-session fill.
    """
    instant = now or datetime.now(UTC)
    if instant.tzinfo is None:
        instant = instant.replace(tzinfo=UTC)
    new_york_date = instant.astimezone(ZoneInfo("America/New_York")).date()
    return _xnys_calendar().date_to_session(
        new_york_date, direction="previous"
    ).date()


# ── Routes ───────────────────────────────────────────────────────────────────

@router.get("/accounts", response_model=AccountListResponse)
async def list_accounts(user_id: int = Depends(require_user)) -> AccountListResponse:
    pool = await get_db_pool()
    await resolve_account(pool, user_id)
    rows = await pool.fetch(
        "SELECT * FROM sim_account WHERE user_id=$1 "
        "ORDER BY CASE kind WHEN 'human' THEN 0 ELSE 1 END, slot NULLS LAST, id",
        user_id,
    )
    return AccountListResponse(accounts=[_account_summary(dict(row)) for row in rows])


@router.post("/accounts", response_model=AccountSummary, status_code=201)
async def add_bot_account(
    body: CreateBotAccountRequest,
    user_id: int = Depends(require_user),
) -> AccountSummary:
    pool = await get_db_pool()
    if body.kind is None and body.request_id is None and body.strategy == 'standard':
        account = await create_bot_account(pool, user_id, body.name, body.initial_cash)
    elif body.kind and body.request_id:
        account = await create_account(pool, user_id, body)
    else:
        raise HTTPException(422, '需要指定账户类型和创建请求编号')
    return _account_summary(account)


@router.patch("/accounts/{account_id}", response_model=AccountSummary)
async def edit_account(account_id: int, body: AccountUpdate, user_id: int = Depends(require_user)):
    return _account_summary(await change_account(await get_db_pool(), user_id, account_id, body))


@router.get("/accounts/{account_id}", response_model=AccountResponse)
async def get_scoped_account(
    account_id: int,
    user_id: int = Depends(require_user),
) -> AccountResponse:
    return await _read_account(await get_db_pool(), user_id, account_id)


@router.get("/account", response_model=AccountResponse)
async def get_account(
    user_id: int = Depends(require_user),
) -> AccountResponse:
    return await _read_account(await get_db_pool(), user_id)


async def _book_positions(pool, account, cohort):
    """Read both sleeves in one snapshot, including cash when there are no lots."""
    if account.get('kind') == 'bot':
        return await pool.fetch("SELECT * FROM sim_position WHERE account_id = $1 AND cohort_id = $2",
                                account['id'], cohort), 0.0
    rows = await pool.fetch("""
        WITH book AS (
            SELECT a.cash, s.id AS sid, COALESCE(s.cash,0) AS copy_cash
            FROM sim_account a LEFT JOIN sim_copy_subscription s
              ON s.account_id=a.id AND s.account_cohort_id=$2 AND s.status IN ('active','paused')
            WHERE a.id=$1 AND a.reset_count=$2
        ), lots AS (
            SELECT ticker,qty,avg_cost,realized_pnl,price_quality,false AS copied FROM sim_position
            WHERE account_id=$1 AND cohort_id=$2
            UNION ALL
            SELECT ticker,qty,avg_cost,realized_pnl,price_quality,true FROM sim_copy_position
            WHERE subscription_id=(SELECT sid FROM book)
        )
        SELECT b.cash AS manual_cash,b.copy_cash,l.ticker,
               SUM(qty) AS qty,COALESCE(SUM(qty*avg_cost)/NULLIF(SUM(qty),0),0) AS avg_cost,
               SUM(realized_pnl) AS realized_pnl,
               bool_or(qty>0 AND price_quality='corporate_action_blocked') AS blocked,
               COALESCE(SUM(qty) FILTER (WHERE NOT copied),0) AS manual_qty,
               COALESCE(SUM(qty) FILTER (WHERE copied),0) AS copy_qty
        FROM book b LEFT JOIN lots l ON true
        GROUP BY b.cash,b.copy_cash,l.ticker ORDER BY l.ticker
        """, account['id'], cohort)
    copy_cash = rows[0].get('copy_cash', 0.0) if rows else 0.0
    if rows:
        account['cash'] = rows[0].get('manual_cash', account['cash']) + copy_cash
    return [row for row in rows if row['ticker'] is not None], copy_cash


async def _read_account(
    pool: Any, user_id: int, account_id: int | None = None, *, now: datetime | None = None,
) -> AccountResponse:
    account = await resolve_account(pool, user_id, account_id)
    account_id: int = account["id"]
    cohort_id = int(account["reset_count"] or 0)

    position_rows, copy_cash = await _book_positions(pool, account, cohort_id)
    positions = [row for row in position_rows if row["qty"] > 0]
    tickers = [r["ticker"] for r in positions]
    is_bot = account.get('kind') == 'bot'
    from alpha_agent.paper.bot_valuation import display_valuation, last_valid_valuation, summarize_marks

    now = now or datetime.now(UTC)
    session = None
    if is_bot:
        valuation = summarize_marks([dict(row) for row in positions], account['cash'], now)
        display = display_valuation([dict(row) for row in positions], dict(account), valuation, now)
    else:
        from alpha_agent.paper.daily_valuation import summarize_daily_closes

        session = latest_completed_xnys_session(now)
        closes = await read_daily_closes(pool, tickers, session, include_reference=True)
        for p in positions:
            if p.get('blocked'):
                closes.pop(p['ticker'], None)
        valuation = summarize_daily_closes(positions, closes, account['cash'], session)
        reference = valuation['reference_valuation']
        if reference:
            initial_cash = account['initial_cash']
            reference['total_return_pct'] = (
                (reference['portfolio_value'] / initial_cash - 1) * 100 if initial_cash > 0 else None
            )
        display = {'valuation_issues': valuation['valuation_issues'], 'reference_valuation': reference}

    # Closed rows remain the durable realized-PnL ledger. Fetching all rows in
    # the same indexed query avoids both a correctness hole and another DB trip.
    total_realized_pnl = sum(row["realized_pnl"] or 0.0 for row in position_rows)
    pos_out: list[PositionOut] = []
    for p in positions:
        ticker = p["ticker"]
        mark = valuation['marks'][ticker]
        current = mark['price']
        pnl_price = current if is_bot or mark['quality'] == 'session_close' else None
        unr = (pnl_price - p["avg_cost"]) * p["qty"] if pnl_price is not None else None
        unr_pct = (pnl_price / p["avg_cost"] - 1) * 100.0 if pnl_price and p["avg_cost"] else None
        pos_out.append(PositionOut(
            ticker=ticker,
            qty=p["qty"],
            manual_qty=p.get('manual_qty'),
            copy_qty=p.get('copy_qty'),
            avg_cost=p["avg_cost"],
            current_price=current,
            unrealized_pnl=unr,
            unrealized_pct=unr_pct,
            price_quality=mark['quality'],
            mark_at=mark['as_of'].isoformat() if mark['as_of'] else None,
        ))

    cash = account["cash"]
    pending_count = await pool.fetchval(
        "SELECT COUNT(*) FROM sim_order "
        "WHERE account_id = $1 AND cohort_id = $2 AND status = 'pending'",
        account_id,
        cohort_id,
    ) or 0
    if pending_count and session is not None and await pool.fetchval(
        "SELECT EXISTS (SELECT 1 FROM sim_order WHERE account_id=$1 AND cohort_id=$2 "
        "AND status='pending' AND execution_model='daily_close_v1' AND signal_date<$3)",
        account_id, cohort_id, session,
    ):
        valuation.update(portfolio_value=None, unrealized_pnl=None, valuation_quality='orders_pending', valued_at=None)
        display['reference_valuation'] = None
    portfolio_value = valuation['portfolio_value']
    last_valid = await last_valid_valuation(pool, dict(account), now) if is_bot or portfolio_value is None else None
    initial_cash = account["initial_cash"]
    total_return_pct = (
        (portfolio_value - initial_cash) / initial_cash * 100.0
        if portfolio_value is not None and initial_cash > 0 else None
    )
    reserved_cash = await pool.fetchval(
        "SELECT COALESCE(SUM(reserved_notional), 0) FROM sim_order "
        "WHERE account_id=$1 AND cohort_id=$2 AND side='buy' AND status='pending'",
        account_id,
        cohort_id,
    ) or 0.0

    return AccountResponse(
        account_id=account_id,
        manual_fee_bps=None if is_bot else PAPER_FEE_BPS,
        cash=cash,
        reserved_cash=float(reserved_cash) + copy_cash,
        available_cash=max(0.0, float(cash) - copy_cash - float(reserved_cash)),
        initial_cash=initial_cash,
        portfolio_value=portfolio_value,
        total_return_pct=total_return_pct,
        unrealized_pnl=valuation['unrealized_pnl'],
        realized_pnl=total_realized_pnl,
        positions=pos_out,
        pending_orders=int(pending_count),
        reset_count=account["reset_count"],
        valuation_quality=valuation['valuation_quality'],
        valued_at=valuation['valued_at'].isoformat() if valuation['valued_at'] else None,
        last_valid_valuation=last_valid,
        **display,
    )


@router.post("/order", response_model=OrderResponse, status_code=201)
async def place_order(
    body: PlaceOrderRequest,
    user_id: int = Depends(require_user),
    account_id: int | None = None,
) -> OrderResponse:
    if body.order_type == "limit" and body.limit_price is None:
        raise HTTPException(status_code=400, detail="limit_price required for limit orders")
    if body.order_type == "limit" and body.limit_price is not None and body.limit_price <= 0:
        raise HTTPException(status_code=400, detail="limit_price must be positive")

    pool = await get_db_pool()
    now = datetime.now(UTC)
    signal_session = _paper_signal_session(now)
    ticker = body.ticker.strip().upper()

    async with pool.acquire() as conn:
        async with conn.transaction():
            account = await resolve_account(conn, user_id, account_id)
            _require_human(account)
            account_id = int(account["id"])
            account = dict(await conn.fetchrow(
                "SELECT * FROM sim_account WHERE id=$1 AND user_id=$2 "
                "AND kind='human' FOR UPDATE",
                account_id, user_id,
            ))
            _require_human(account)
            cohort_id = int(account["reset_count"] or 0)
            source_run_id, source_policy_id, source_payload_hash = (
                await _resolve_pick_provenance(conn, body)
            )

            if body.side == "sell":
                position = await conn.fetchrow(
                    "SELECT qty FROM sim_position "
                    "WHERE account_id=$1 AND cohort_id=$2 AND ticker=$3 FOR UPDATE",
                    account_id,
                    cohort_id,
                    ticker,
                )
                held_qty = int(position["qty"]) if position else 0
                pending_sell = await conn.fetchval(
                    "SELECT COALESCE(SUM(qty), 0) FROM sim_order "
                    "WHERE account_id=$1 AND cohort_id=$2 AND ticker=$3 "
                    "AND side='sell' AND status='pending'",
                    account_id,
                    cohort_id,
                    ticker,
                ) or 0
                available_qty = max(0, held_qty - int(pending_sell))
                if available_qty < body.qty:
                    raise HTTPException(
                        status_code=400,
                        detail=_insufficient_position_message(
                            ticker,
                            body.qty,
                            available_qty,
                        ),
                    )

            instrument_id = reference_price = expires_at = execution_evidence = None
            if body.order_type == "market":
                instrument_id, reference_price, expires_at, execution_evidence = (
                    await _market_order_admission(conn, ticker, signal_session, now)
                )
            reserved_notional = 0.0
            if body.side == "buy":
                estimate = body.limit_price if body.order_type == "limit" else reference_price
                est_notional = float(estimate) * body.qty
                reserved_notional = est_notional * (1.0 + PAPER_FEE_BPS / 10000.0)
                already_reserved = await conn.fetchval(
                    "SELECT COALESCE(SUM(reserved_notional), 0) FROM sim_order "
                    "WHERE account_id=$1 AND cohort_id=$2 AND side='buy' "
                    "AND status='pending'",
                    account_id,
                    cohort_id,
                ) or 0.0
                available_cash = float(account["cash"]) - float(already_reserved)
                if reserved_notional > available_cash:
                    raise HTTPException(
                        status_code=400,
                        detail=_insufficient_cash_message(
                            ticker,
                            reserved_notional,
                            available_cash,
                        ),
                    )
            order_id: int = await conn.fetchval(
                """
                INSERT INTO sim_order
                    (account_id, ticker, side, order_type, qty, limit_price,
                     signal_date, pick_date, pick_ticker, source_run_id,
                     source_policy_id, source_payload_hash, reserved_notional,
                     fee_bps, cohort_id, instrument_id, reference_price, expires_at, execution_evidence)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb)
                RETURNING id
                """,
                account_id,
                ticker,
                body.side,
                body.order_type,
                body.qty,
                body.limit_price,
                signal_session,
                body.pick_date,
                body.pick_ticker.upper() if body.pick_ticker else None,
                source_run_id,
                source_policy_id,
                source_payload_hash,
                reserved_notional,
                PAPER_FEE_BPS,
                cohort_id,
                instrument_id,
                reference_price if body.order_type == "market" else None,
                expires_at,
                json.dumps(execution_evidence) if execution_evidence else None,
            )

    if body.order_type == "limit" and body.limit_price is not None:
        message = (
            f"限价单已提交，将在收盘价穿越 ${body.limit_price:.2f} 时成交（最多 5 个交易日）"
            if os.environ.get("LOCALE", "zh") != "en"
            else f"Limit order submitted; fills when close crosses ${body.limit_price:.2f} (up to 5 trading days)"
        )
    else:
        message = ("市价单已提交，按下一交易日收盘价撮合。缺报价时可撤销，最多待核一交易日。"
                   if not _is_en_locale() else
                   "Market order submitted for the next session close. Missing quotes allow one review session or cancellation.")

    return OrderResponse(
        order_id=order_id,
        status="pending",
        signal_date=signal_session.isoformat(),
        message=message,
    )


@router.get("/orders", response_model=OrderListResponse)
async def list_orders(
    status: str = "all",
    limit: int = 50,
    offset: int = 0,
    user_id: int = Depends(require_user),
) -> OrderListResponse:
    return await _read_orders(await get_db_pool(), user_id, status, limit, offset)


@router.get("/accounts/{account_id}/orders", response_model=OrderListResponse)
async def list_scoped_orders(
    account_id: int,
    status: str = "all",
    limit: int = 50,
    offset: int = 0,
    user_id: int = Depends(require_user),
) -> OrderListResponse:
    return await _read_orders(await get_db_pool(), user_id, status, limit, offset, account_id)


def _small_execution_evidence(value: Any) -> dict | None:
    if isinstance(value, str):
        if len(value) > 16000:
            return {'reason': 'evidence_too_large'}
        try:
            value = json.loads(value)
        except ValueError:
            return None
    if not isinstance(value, dict):
        return None
    output = {key: value[key] for key in (
        'execution_model', 'session_date', 'status', 'reason', 'reference_price',
        'fill_price', 'slippage_bps', 'filled_at', 'confirmed_at',
        'reference_date', 'target_session_date', 'quote_deadline_session_date',
    ) if key in value and isinstance(value[key], (str, int, float, bool, type(None)))}
    dates = value.get('missing_quote_dates')
    if isinstance(dates, list):
        output['missing_quote_dates'] = [
            day for day in dates if isinstance(day, str) and len(day) == 10
        ]
    if isinstance(value.get('bar'), dict):
        output['bar'] = {key: value['bar'][key] for key in (
            'start', 'end', 'source', 'fetched_at', 'open', 'close', 'price_basis',
        ) if key in value['bar'] and isinstance(value['bar'][key], (str, int, float, type(None)))}
    output = {key: item[:300] if isinstance(item, str) else item for key, item in output.items()}
    if 'bar' in output:
        output['bar'] = {key: item[:300] if isinstance(item, str) else item for key, item in output['bar'].items()}
    return output


async def _read_orders(
    pool: Any, user_id: int, status: str = "all", limit: int = 50,
    offset: int = 0, account_id: int | None = None,
) -> OrderListResponse:
    account = await resolve_account(pool, user_id, account_id)
    account_id: int = account["id"]
    cohort_id = int(account["reset_count"] or 0)

    valid_statuses = {"pending", "filled", "expired", "cancelled", "failed", "all"}
    if status not in valid_statuses:
        raise HTTPException(status_code=400, detail=f"status must be one of {valid_statuses}")
    if limit < 1 or offset < 0:
        raise HTTPException(status_code=400, detail="limit must be positive and offset non-negative")

    if status == "all":
        rows = await pool.fetch(
            "SELECT * FROM sim_order WHERE account_id=$1 AND cohort_id=$2 "
            "ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4",
            account_id, cohort_id, min(limit, 200), offset,
        )
        total = await pool.fetchval(
            "SELECT COUNT(*) FROM sim_order WHERE account_id=$1 AND cohort_id=$2",
            account_id, cohort_id,
        ) or 0
    else:
        rows = await pool.fetch(
            "SELECT * FROM sim_order WHERE account_id=$1 AND cohort_id=$2 "
            "AND status=$3 ORDER BY created_at DESC, id DESC LIMIT $4 OFFSET $5",
            account_id, cohort_id, status, min(limit, 200), offset,
        )
        total = await pool.fetchval(
            "SELECT COUNT(*) FROM sim_order "
            "WHERE account_id=$1 AND cohort_id=$2 AND status=$3",
            account_id, cohort_id, status,
        ) or 0

    orders = [
        OrderOut(
            id=r["id"],
            ticker=r["ticker"],
            side=r["side"],
            order_type=r["order_type"],
            qty=r["qty"],
            limit_price=r["limit_price"],
            signal_date=r["signal_date"].isoformat(),
            fill_date=r["fill_date"].isoformat() if r["fill_date"] else None,
            fill_price=r["fill_price"],
            status=r["status"],
            fail_reason=r["fail_reason"],
            pick_date=r["pick_date"].isoformat() if r["pick_date"] else None,
            pick_ticker=r["pick_ticker"],
            source_run_id=r["source_run_id"],
            source_policy_id=r["source_policy_id"],
            source_payload_hash=r["source_payload_hash"],
            reserved_notional=float(r["reserved_notional"] or 0.0),
            fee_bps=float(r["fee_bps"] or 0.0),
            transaction_cost=float(r["transaction_cost"] or 0.0),
            cohort_id=int(r["cohort_id"] or 0),
            bot_run_id=str(r['bot_run_id']) if r.get('bot_run_id') else None,
            execution_model=r.get('execution_model') or 'daily_close_v1',
            accepted_at=r['accepted_at'].isoformat() if r.get('accepted_at') else None,
            expires_at=r['expires_at'].isoformat() if r.get('expires_at') else None,
            filled_at=r['filled_at'].isoformat() if r.get('filled_at') else None,
            cancel_requested_at=r['cancel_requested_at'].isoformat() if r.get('cancel_requested_at') else None,
            reference_price=r.get('reference_price'),
            slippage_bps=float(r.get('slippage_bps') or 0),
            execution_evidence=_small_execution_evidence(r.get('execution_evidence')),
        )
        for r in rows
    ]
    return OrderListResponse(orders=orders, total=int(total))


@router.delete("/order/{order_id}", status_code=204)
async def cancel_order(
    order_id: int,
    user_id: int = Depends(require_user),
    account_id: int | None = None,
) -> Response:
    pool = await get_db_pool()
    account = await resolve_account(pool, user_id, account_id)
    _require_human(account)
    account_id = account["id"]
    cohort_id = int(account["reset_count"] or 0)

    cancelled = await pool.fetchrow(
        "UPDATE sim_order SET status='cancelled',fail_reason=NULL,"
        "execution_evidence=CASE WHEN order_type='market' AND execution_evidence IS NOT NULL "
        "THEN execution_evidence || '{\"status\":\"cancelled\",\"reason\":\"cancelled_by_user\"}'::jsonb "
        "ELSE execution_evidence END "
        "WHERE id=$1 AND account_id=$2 AND cohort_id=$3 "
        "AND status='pending' RETURNING id",
        order_id,
        account_id,
        cohort_id,
    )
    if cancelled is not None:
        return Response(status_code=204)

    order = await pool.fetchrow(
        "SELECT status FROM sim_order "
        "WHERE id=$1 AND account_id=$2 AND cohort_id=$3",
        order_id,
        account_id,
        cohort_id,
    )
    if order is None:
        raise HTTPException(status_code=404, detail="order not found")
    raise HTTPException(
        status_code=400,
        detail=f"cannot cancel order with status '{order['status']}'",
    )


@router.get("/equity-curve", response_model=EquityCurveResponse)
async def equity_curve(
    user_id: int = Depends(require_user),
) -> EquityCurveResponse:
    return await _read_equity_curve(await get_db_pool(), user_id)


@router.get("/accounts/{account_id}/equity-curve", response_model=EquityCurveResponse)
async def scoped_equity_curve(
    account_id: int,
    user_id: int = Depends(require_user),
) -> EquityCurveResponse:
    return await _read_equity_curve(await get_db_pool(), user_id, account_id)


async def _read_equity_curve(
    pool: Any, user_id: int, account_id: int | None = None,
) -> EquityCurveResponse:
    account = await resolve_account(pool, user_id, account_id)
    account_id: int = account["id"]
    cohort_id = int(account["reset_count"] or 0)

    rows = await pool.fetch(
        "SELECT as_of_date,portfolio_value,benchmark_close,benchmark_close_at,valuation_quality,valued_at "
        "FROM sim_equity_daily WHERE account_id=$1 AND cohort_id=$2 "
        "AND valuation_quality IS DISTINCT FROM 'pre_account_invalid' ORDER BY as_of_date ASC",
        account_id,
        cohort_id,
    )
    if not rows:
        return EquityCurveResponse(series=[], base_date=None)

    is_bot = account.get('kind') == 'bot'
    now = datetime.now(UTC)
    base_bench = None
    series = []
    for row in rows:
        quality = row.get('valuation_quality')
        portfolio = row['portfolio_value']
        if not is_bot and quality is None:
            quality, portfolio = 'legacy_unverified', None
        benchmark = None
        price = row.get('benchmark_close')
        stamp = row.get('benchmark_close_at')
        if (stamp and price is not None and math.isfinite(price) and price > 0
                and quality in {'session_close', 'cash_only'}):
            try:
                close = xnys_close(row['as_of_date'])
            except ValueError:  # Legacy rows can include non-trading dates.
                close = None
            valued = row.get("valued_at")
            if (close is not None and stamp == close and close <= now
                    and (not is_bot or (isinstance(valued, datetime) and valued.utcoffset() is not None
                                        and close <= valued <= now))):
                benchmark = float(price)
                if base_bench is None and portfolio is not None and 0 < portfolio < math.inf:
                    base_bench = benchmark
        series.append(EquityPoint(
            date=row['as_of_date'].isoformat(),
            portfolio_value=portfolio,
            benchmark_index=benchmark / base_bench * 100.0 if benchmark and base_bench else None,
            valuation_quality=quality,
            valued_at=row['valued_at'].isoformat() if row.get('valued_at') else None,
        ))
    return EquityCurveResponse(series=series, base_date=rows[0]["as_of_date"].isoformat())


@router.post("/accounts/{account_id}/reset", response_model=ResetResponse)
async def reset_bot_account(account_id: int, user_id: int = Depends(require_user)):
    pool = await get_db_pool()
    async with pool.acquire() as conn, conn.transaction():
        a = await conn.fetchrow("SELECT * FROM sim_account WHERE id=$1 AND user_id=$2 AND kind='bot' "
                                "AND archived_at IS NULL FOR UPDATE", account_id, user_id)
        if not a:
            raise HTTPException(404, "account not found")
        if await conn.fetchval("""SELECT EXISTS(SELECT 1 FROM sim_bot_config WHERE account_id=$1
                AND config->>'schedule_enabled'='true') OR EXISTS(SELECT 1 FROM sim_order WHERE account_id=$1
                AND status='pending') OR EXISTS(SELECT 1 FROM sim_bot_run WHERE account_id=$1
                AND status IN ('queued','running'))""", account_id):
            raise HTTPException(409, '请暂停定时，等待运行和挂单结束')
        await guard_no_copy(conn, account_id)
        await conn.execute('UPDATE sim_account SET cash=initial_cash,reset_at=now(),reset_count=reset_count+1 '
                           'WHERE id=$1', account_id)
        return ResetResponse(reset_count=a['reset_count']+1, cash=a['initial_cash'], message='账户已重置')


@router.post("/reset", response_model=ResetResponse)
async def reset_account(
    user_id: int = Depends(require_user),
    account_id: int | None = None,
) -> ResetResponse:
    pool = await get_db_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            account = await resolve_account(conn, user_id, account_id)
            _require_human(account)
            account_id = int(account["id"])
            account = dict(await conn.fetchrow(
                "SELECT * FROM sim_account WHERE id=$1 AND user_id=$2 "
                "AND kind='human' FOR UPDATE",
                account_id, user_id,
            ))
            _require_human(account)
            await guard_no_copy(conn, account_id)
            initial_cash = float(account["initial_cash"])
            old_cohort = int(account["reset_count"] or 0)
            await conn.execute(
                "UPDATE sim_order SET status='cancelled' "
                "WHERE account_id=$1 AND cohort_id=$2 AND status='pending'",
                account_id,
                old_cohort,
            )
            # Positions and equity stay attached to the old cohort for audit;
            # the increment creates an empty current book without rewriting it.
            new_reset_count = old_cohort + 1
            await conn.execute(
                "UPDATE sim_account SET cash=$1, reset_count=$2, reset_at=now() "
                "WHERE id=$3",
                initial_cash,
                new_reset_count,
                account_id,
            )
    return ResetResponse(
        reset_count=new_reset_count,
        cash=initial_cash,
        message="账户已重置",
    )


@router.get("/attribution", response_model=AttributionResponse)
async def get_attribution(
    user_id: int = Depends(require_user),
) -> AttributionResponse:
    """Per-ticker PnL plus the observable source mix of filled orders.

    PnL remains ticker-level because sim_position stores one blended cost basis.
    `source_type` therefore describes provenance, not a fabricated PnL split.
    """
    return await _read_attribution(await get_db_pool(), user_id)


@router.get("/accounts/{account_id}/attribution", response_model=AttributionResponse)
async def scoped_attribution(
    account_id: int,
    user_id: int = Depends(require_user),
) -> AttributionResponse:
    return await _read_attribution(await get_db_pool(), user_id, account_id)


async def _read_attribution(
    pool: Any, user_id: int, account_id: int | None = None,
) -> AttributionResponse:
    account = await resolve_account(pool, user_id, account_id)
    account_id: int = account["id"]
    cohort_id = int(account["reset_count"] or 0)

    positions, _ = await _book_positions(pool, account, cohort_id)
    trade_counts = await pool.fetch(
        """
        SELECT ticker,
               COUNT(*) FILTER (WHERE pick_date IS NOT NULL) AS pick_linked,
               COUNT(*) FILTER (WHERE pick_date IS NULL AND NOT copied) AS self_directed,
               COUNT(*) FILTER (WHERE copied) AS copy_trades,
               MAX(pick_date) AS latest_pick_date
        FROM (SELECT ticker,pick_date,false AS copied FROM sim_order
              WHERE account_id=$1 AND cohort_id=$2 AND status='filled'
              UNION ALL SELECT e.ticker,NULL,true FROM sim_copy_event e
              JOIN sim_copy_subscription s ON e.subscription_id=s.id
              WHERE s.account_id=$1 AND s.account_cohort_id=$2 AND e.status='filled') trades
        GROUP BY ticker
        """,
        account_id,
        cohort_id,
    )

    pos_by_ticker = {p["ticker"]: p for p in positions}
    counts_by_ticker = {r["ticker"]: r for r in trade_counts}
    all_tickers = set(pos_by_ticker) | set(counts_by_ticker)

    live_tickers = [t for t, p in pos_by_ticker.items() if p["qty"] > 0]
    is_bot = account.get('kind') == 'bot'
    if is_bot:
        from alpha_agent.paper.bot_valuation import effective_mark

        closes = {ticker: effective_mark(dict(pos_by_ticker[ticker]), datetime.now(UTC))['price']
                  for ticker in live_tickers}
    else:
        quotes = await read_daily_closes(pool, live_tickers, latest_completed_xnys_session())
        closes = {ticker: quote['close'] for ticker, quote in quotes.items()
                  if not pos_by_ticker[ticker].get('blocked')}

    rows: list[TickerAttribution] = []
    for ticker in sorted(all_tickers):
        pos = pos_by_ticker.get(ticker)
        realized = pos["realized_pnl"] if pos else 0.0
        unrealized = 0.0
        if pos and pos["qty"] > 0:
            current = closes.get(ticker)
            if current is not None:
                unrealized = (current - pos["avg_cost"]) * pos["qty"]
            else:
                unrealized = None
        counts = counts_by_ticker.get(ticker)
        pick_linked = int(counts["pick_linked"]) if counts else 0
        self_directed = int(counts["self_directed"]) if counts else 0
        copied = int(counts.get('copy_trades', 0)) if counts else 0
        source_type = (
            "mixed"
            if sum(bool(n) for n in (pick_linked, self_directed, copied)) > 1
            else "copy" if copied
            else "pick"
            if pick_linked
            else "manual"
        )
        rows.append(TickerAttribution(
            ticker=ticker,
            realized_pnl=realized,
            unrealized_pnl=unrealized,
            pick_linked_trades=pick_linked,
            self_directed_trades=self_directed,
            copy_trades=copied,
            latest_pick_date=(
                counts["latest_pick_date"].isoformat()
                if counts and counts["latest_pick_date"]
                else None
            ),
            source_type=source_type,
        ))
    return AttributionResponse(tickers=rows)
