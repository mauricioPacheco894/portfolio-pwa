-- Fix FX handling in portfolio returns, cost basis, and history RPCs
--
-- Aligns the Supabase RPCs with the app's frozen historical-FX accounting
-- (src/utils/frozenInvested.ts):
-- 1. get_portfolio_history freezes invested_usd and invested_mxn at each
--    transaction's historical FX rate instead of revaluing net cash flow
--    every day (which turned daily FX moves into phantom cash flows in TWR).
--    value_usd and value_mxn continue to be marked to market each day.
-- 2. get_portfolio_positions and get_realized_pnl fall back to the historical
--    USD-MXN close when a USD transaction has fx_rate NULL or < 2, and exclude
--    fees from MXN cost/proceeds so USD and MXN stay consistent with
--    frozenInvested.

-- ---------------------------------------------------------------------------
-- get_portfolio_positions: historical FX fallback and fees excluded in MXN
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_portfolio_positions(p_portfolio_id uuid)
 RETURNS SETOF position_summary
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path = public
AS $function$
declare
  r record;
  t_shares numeric;
  t_avg_price numeric;
  t_invested_mxn numeric;
  v_ticker text;
  v_qty numeric;
  v_price numeric;
  v_tx_currency text;
  v_tx_fx numeric;
  v_fallback_fx numeric;
  v_earliest_fx numeric;

  pos_map jsonb := '{}'::jsonb;
  ticker_list text[] := array[]::text[];
  item jsonb;

  prices_map jsonb;
  currencies_map jsonb;

  v_current_price numeric;
  v_total_invested numeric;
  v_current_value numeric;
  v_unrealized_pnl numeric;
  v_pnl_percent numeric;
  v_currency text;
begin
  select
    jsonb_object_agg(ticker, price),
    jsonb_object_agg(ticker, currency)
  into prices_map, currencies_map
  from asset_prices;

  select price into v_fallback_fx
  from asset_prices
  where ticker = 'USD-MXN'
  limit 1;

  select close_price into v_earliest_fx
  from historical_prices
  where ticker = 'USD-MXN' and close_price > 0
  order by date asc
  limit 1;

  for r in (
      select ticker, type, quantity, price_per_unit, fees, fx_rate, date AS tx_date
      from transactions
      where portfolio_id = p_portfolio_id
      order by date asc, created_at asc, id asc
  ) loop

    if pos_map ? r.ticker then
       item := pos_map -> r.ticker;
       t_shares := (item ->> 's')::numeric;
       t_avg_price := (item ->> 'a')::numeric;
       t_invested_mxn := coalesce((item ->> 'mxn')::numeric, 0);
    else
       t_shares := 0; t_avg_price := 0; t_invested_mxn := 0;
    end if;

    v_tx_currency := coalesce(
      currencies_map ->> r.ticker,
      case when upper(r.ticker) like '%:BMV' or upper(r.ticker) like '%.MX' then 'MXN' else 'USD' end
    );

    if v_tx_currency = 'MXN' then
      v_tx_fx := 1;
    elsif r.fx_rate is not null and r.fx_rate >= 2 then
      v_tx_fx := r.fx_rate;
    else
      select hp.close_price into v_tx_fx
      from historical_prices hp
      where hp.ticker = 'USD-MXN'
        and hp.date <= r.tx_date::date
        and hp.close_price > 0
      order by hp.date desc
      limit 1;
      v_tx_fx := coalesce(v_tx_fx, v_earliest_fx, v_fallback_fx, 20);
    end if;

    v_qty := r.quantity * public.split_factor(r.ticker, r.tx_date::date);
    v_price := r.price_per_unit / public.split_factor(r.ticker, r.tx_date::date);

    if r.type = 'BUY' then
       if (t_shares + v_qty) > 0 then
         t_avg_price := ((t_shares * t_avg_price) + (v_qty * v_price)) / (t_shares + v_qty);
       end if;

       t_shares := t_shares + v_qty;
       t_invested_mxn := t_invested_mxn + (v_qty * v_price * v_tx_fx);

    elsif r.type = 'SELL' then
       if t_shares > 0 then
         t_invested_mxn := t_invested_mxn - (t_invested_mxn * (v_qty / t_shares));
       end if;
       t_shares := t_shares - v_qty;
       if t_shares <= 0.000001 then
          t_invested_mxn := 0;
       end if;
    end if;

    pos_map := jsonb_set(pos_map, array[r.ticker], jsonb_build_object('s', t_shares, 'a', t_avg_price, 'mxn', t_invested_mxn));

    if not (ticker_list @> array[r.ticker]) then
      ticker_list := ticker_list || r.ticker;
    end if;
  end loop;

  foreach v_ticker in array ticker_list loop
      item := pos_map -> v_ticker;
      t_shares := (item ->> 's')::numeric;
      t_avg_price := (item ->> 'a')::numeric;
      t_invested_mxn := coalesce((item ->> 'mxn')::numeric, 0);

      if t_shares > 0.000001 then
          v_current_price := coalesce((prices_map ->> v_ticker)::numeric, 0);
          v_currency := coalesce(
            currencies_map ->> v_ticker,
            case when upper(v_ticker) like '%:BMV' or upper(v_ticker) like '%.MX' then 'MXN' else 'USD' end
          );

          v_total_invested := t_shares * t_avg_price;
          v_current_value := t_shares * v_current_price;
          v_unrealized_pnl := v_current_value - v_total_invested;

          if v_total_invested > 0 then
            v_pnl_percent := (v_unrealized_pnl / v_total_invested) * 100;
          else
            v_pnl_percent := 0;
          end if;

          return next row(
            v_ticker, t_shares, t_avg_price, v_total_invested, v_current_value,
            v_unrealized_pnl, v_pnl_percent, v_currency, t_invested_mxn
          )::public.position_summary;
      end if;
  end loop;
end;
$function$;

-- ---------------------------------------------------------------------------
-- get_realized_pnl: historical FX fallback and fees excluded in MXN
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_realized_pnl(p_portfolio_id uuid)
 RETURNS TABLE(ticker text, total_sold_amount numeric, total_cost_basis numeric, realized_pnl numeric, currency text, total_cost_basis_mxn numeric, total_sold_amount_mxn numeric, realized_pnl_mxn numeric)
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path = public
AS $function$
declare
    r record;
    t_avg_price numeric := 0;
    t_shares numeric := 0;
    t_invested_mxn numeric := 0;
    v_qty numeric;
    v_price numeric;
    v_tx_currency text;
    v_tx_fx numeric;
    v_fallback_fx numeric;
    v_earliest_fx numeric;
    costs_map jsonb := '{}'::jsonb;
    results_map jsonb := '{}'::jsonb;
    ticker_item jsonb;
begin
    select ap.price into v_fallback_fx
    from asset_prices ap
    where ap.ticker = 'USD-MXN'
    limit 1;

    select hp.close_price into v_earliest_fx
    from historical_prices hp
    where hp.ticker = 'USD-MXN' and hp.close_price > 0
    order by hp.date asc
    limit 1;

    for r in (
        select t.ticker, t.type, t.quantity, t.price_per_unit, t.fees, t.fx_rate, t.date AS tx_date, a.currency
        from transactions t
        left join asset_prices a on t.ticker = a.ticker
        where t.portfolio_id = p_portfolio_id
        order by t.date asc, t.created_at asc, t.id asc
    ) loop
        if costs_map ? r.ticker then
            ticker_item := costs_map -> r.ticker;
            t_shares := (ticker_item ->> 's')::numeric;
            t_avg_price := (ticker_item ->> 'a')::numeric;
            t_invested_mxn := coalesce((ticker_item ->> 'mxn')::numeric, 0);
        else
            t_shares := 0; t_avg_price := 0; t_invested_mxn := 0;
        end if;

        v_tx_currency := coalesce(
            r.currency,
            case when upper(r.ticker) like '%:BMV' or upper(r.ticker) like '%.MX' then 'MXN' else 'USD' end
        );

        if v_tx_currency = 'MXN' then
            v_tx_fx := 1;
        elsif r.fx_rate is not null and r.fx_rate >= 2 then
            v_tx_fx := r.fx_rate;
        else
            select hp.close_price into v_tx_fx
            from historical_prices hp
            where hp.ticker = 'USD-MXN'
              and hp.date <= r.tx_date::date
              and hp.close_price > 0
            order by hp.date desc
            limit 1;
            v_tx_fx := coalesce(v_tx_fx, v_earliest_fx, v_fallback_fx, 20);
        end if;

        v_qty := r.quantity * public.split_factor(r.ticker, r.tx_date::date);
        v_price := r.price_per_unit / public.split_factor(r.ticker, r.tx_date::date);

        if r.type = 'BUY' then
            if (t_shares + v_qty) > 0 then
               t_avg_price := ((t_shares * t_avg_price) + (v_qty * v_price)) / (t_shares + v_qty);
            end if;
            t_shares := t_shares + v_qty;
            t_invested_mxn := t_invested_mxn + (v_qty * v_price * v_tx_fx);

            costs_map := jsonb_set(costs_map, array[r.ticker], jsonb_build_object('s', t_shares, 'a', t_avg_price, 'mxn', t_invested_mxn));

        elsif r.type = 'SELL' then
            declare
                v_sale_net numeric := (v_qty * v_price);
                v_cost_basis numeric := v_qty * t_avg_price;
                v_realized_gain numeric := v_sale_net - v_cost_basis;

                v_sale_net_mxn numeric := (v_qty * v_price * v_tx_fx);
                v_cost_basis_mxn numeric := case when t_shares > 0 then t_invested_mxn * (v_qty / t_shares) else 0 end;
                v_realized_gain_mxn numeric := v_sale_net_mxn - v_cost_basis_mxn;

                res_item jsonb := coalesce(results_map -> r.ticker, '{"sold": 0, "cost": 0, "pnl": 0, "sold_mxn": 0, "cost_mxn": 0, "pnl_mxn": 0}'::jsonb);
            begin
                results_map := jsonb_set(results_map, array[r.ticker], jsonb_build_object(
                    'sold', (res_item ->> 'sold')::numeric + v_sale_net,
                    'cost', (res_item ->> 'cost')::numeric + v_cost_basis,
                    'pnl', (res_item ->> 'pnl')::numeric + v_realized_gain,
                    'curr', v_tx_currency,
                    'sold_mxn', (res_item ->> 'sold_mxn')::numeric + v_sale_net_mxn,
                    'cost_mxn', (res_item ->> 'cost_mxn')::numeric + v_cost_basis_mxn,
                    'pnl_mxn', (res_item ->> 'pnl_mxn')::numeric + v_realized_gain_mxn
                ));
            end;
            if t_shares > 0 then
                t_invested_mxn := t_invested_mxn - (t_invested_mxn * (v_qty / t_shares));
            end if;
            t_shares := t_shares - v_qty;
            if t_shares <= 0.000001 then
                t_invested_mxn := 0;
            end if;
            costs_map := jsonb_set(costs_map, array[r.ticker], jsonb_build_object('s', t_shares, 'a', t_avg_price, 'mxn', t_invested_mxn));
        end if;
    end loop;

    return query
    select
        key,
        (value ->> 'sold')::numeric,
        (value ->> 'cost')::numeric,
        (value ->> 'pnl')::numeric,
        (value ->> 'curr')::text,
        (value ->> 'cost_mxn')::numeric,
        (value ->> 'sold_mxn')::numeric,
        (value ->> 'pnl_mxn')::numeric
    from jsonb_each(results_map);
end;
$function$;

-- ---------------------------------------------------------------------------
-- get_portfolio_history: freeze invested cash flows at historical FX per trade
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_portfolio_history(p_portfolio_id uuid)
 RETURNS TABLE(history_date date, value_usd numeric, value_mxn numeric, invested_usd numeric, invested_mxn numeric)
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path = public
AS $function$
DECLARE
  v_first_tx_date date;
  v_earliest_fx numeric;
  v_fallback_fx numeric;
BEGIN
  SELECT MIN(t.date::date) INTO v_first_tx_date
  FROM transactions t
  WHERE t.portfolio_id = p_portfolio_id;

  IF v_first_tx_date IS NULL THEN
    RETURN;
  END IF;

  SELECT close_price INTO v_earliest_fx
  FROM historical_prices
  WHERE ticker = 'USD-MXN' AND close_price > 0
  ORDER BY date ASC
  LIMIT 1;

  SELECT price INTO v_fallback_fx
  FROM asset_prices
  WHERE ticker = 'USD-MXN'
  LIMIT 1;

  RETURN QUERY
  WITH RECURSIVE
  dates AS (
    SELECT v_first_tx_date AS d
    UNION ALL
    SELECT d + 1
    FROM dates
    WHERE d < current_date
  ),
  business_days AS (
    SELECT d FROM dates
    WHERE extract(isodow from d) < 6
  ),
  tx_frozen AS (
    SELECT
      t.ticker,
      t.date::date AS tx_date,
      (CASE WHEN t.type = 'BUY' THEN t.quantity ELSE -t.quantity END)
        * public.split_factor(t.ticker, t.date::date) AS adj_shares,
      CASE
        WHEN t.type = 'BUY' THEN t.quantity * t.price_per_unit
        ELSE -t.quantity * t.price_per_unit
      END AS signed_amount,
      COALESCE(
        ap.currency,
        CASE WHEN upper(t.ticker) LIKE '%:BMV' OR upper(t.ticker) LIKE '%.MX' THEN 'MXN' ELSE 'USD' END
      ) AS tx_currency,
      t.fx_rate,
      COALESCE(
        (SELECT hp.close_price FROM historical_prices hp WHERE hp.ticker = 'USD-MXN' AND hp.date <= t.date::date AND hp.close_price > 0 ORDER BY hp.date DESC LIMIT 1),
        v_earliest_fx,
        v_fallback_fx,
        20
      ) AS tx_hist_fx
    FROM transactions t
    LEFT JOIN asset_prices ap ON ap.ticker = t.ticker
    WHERE t.portfolio_id = p_portfolio_id
      AND t.type IN ('BUY', 'SELL')
  ),
  tx_flows AS (
    SELECT
      tf.ticker,
      tf.tx_date,
      tf.adj_shares,
      tf.tx_currency,
      CASE
        WHEN tf.tx_currency = 'MXN' THEN tf.signed_amount / tf.tx_hist_fx
        ELSE tf.signed_amount
      END AS flow_usd,
      CASE
        WHEN tf.tx_currency = 'MXN' THEN tf.signed_amount
        WHEN tf.fx_rate IS NOT NULL AND tf.fx_rate >= 2 THEN tf.signed_amount * tf.fx_rate
        ELSE tf.signed_amount * tf.tx_hist_fx
      END AS flow_mxn
    FROM tx_frozen tf
  ),
  daily_shares_safe AS (
    SELECT
      bd.d AS curr_date,
      ut.ticker,
      ut.tx_currency,
      COALESCE((
        SELECT SUM(tf.adj_shares)
        FROM tx_flows tf
        WHERE tf.ticker = ut.ticker
          AND tf.tx_date <= bd.d
      ), 0) AS shares,
      COALESCE((
        SELECT SUM(tf.flow_usd)
        FROM tx_flows tf
        WHERE tf.ticker = ut.ticker
          AND tf.tx_date <= bd.d
      ), 0) AS invested_usd,
      COALESCE((
        SELECT SUM(tf.flow_mxn)
        FROM tx_flows tf
        WHERE tf.ticker = ut.ticker
          AND tf.tx_date <= bd.d
      ), 0) AS invested_mxn
    FROM business_days bd
    CROSS JOIN (
      SELECT DISTINCT tf2.ticker, tf2.tx_currency
      FROM tx_flows tf2
    ) ut
  ),
  daily_prices AS (
    SELECT
      ds.curr_date,
      ds.ticker,
      ds.tx_currency,
      ds.shares,
      ds.invested_usd,
      ds.invested_mxn,
      COALESCE(
        (SELECT hp.close_price FROM historical_prices hp WHERE hp.ticker = ds.ticker AND hp.date <= ds.curr_date ORDER BY hp.date DESC LIMIT 1),
        0
      ) AS raw_price,
      (SELECT hp.close_price FROM historical_prices hp WHERE hp.ticker = 'USD-MXN' AND hp.date <= ds.curr_date ORDER BY hp.date DESC LIMIT 1) AS usd_mxn_rate
    FROM daily_shares_safe ds
    WHERE ds.shares > 0 OR ds.invested_usd != 0 OR ds.invested_mxn != 0
  )
  SELECT
    dp.curr_date AS history_date,
    SUM(
      CASE
        WHEN dp.tx_currency = 'MXN' THEN (dp.shares * dp.raw_price / dp.usd_mxn_rate)
        ELSE (dp.shares * dp.raw_price)
      END
    ) AS value_usd,
    SUM(
      CASE
        WHEN dp.tx_currency = 'MXN' THEN (dp.shares * dp.raw_price)
        ELSE (dp.shares * dp.raw_price * dp.usd_mxn_rate)
      END
    ) AS value_mxn,
    SUM(dp.invested_usd) AS invested_usd,
    SUM(dp.invested_mxn) AS invested_mxn
  FROM daily_prices dp
  WHERE dp.usd_mxn_rate IS NOT NULL
  GROUP BY dp.curr_date
  ORDER BY dp.curr_date ASC;
END;
$function$;

-- ---------------------------------------------------------------------------
-- split_factor: pin search_path to satisfy security advisor
-- ---------------------------------------------------------------------------

ALTER FUNCTION public.split_factor(text, date) SET search_path = public;
