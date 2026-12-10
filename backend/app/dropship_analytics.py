"""
Drop ship analytics (Analytics > eBay > Drop ship, and Analytics > Amazon > Drop ship). Owner / admin only.
Mounted at /admin/dropship-analytics/*.

  GET /overview   ?channel=ebay|amazon  &store=<ebay store or amazon account; empty / all = every one>  &start=YYYY-MM-DD  &end=YYYY-MM-DD

Read-only. Everything comes from tables that already exist:
  dropship_jobs                 one row per order sent down the drop ship chain (stage, timestamps, supplier order, ship method)
  ebay_orders / ebay_order_lines, amazon_orders / amazon_order_lines     what the buyer paid, fees, refunds, who and where
  po_headers / po_lines         the purchase order made for the job (parts cost, distributor)
  supplier_invoices             what the distributor actually invoiced (parts, shipping and total) once it has synced
  analytics_ebay_orders / amazon_analytics_daily     the whole channel, only to show drop ship as a share of it

COST, best source first: distributor invoice  ->  the quote taken before ordering  ->  the PO's parts total.
MARGIN counts only orders already placed with the distributor and with a known cost:
    items + shipping collected - refunds - channel fees - what the distributor charged (parts + shipping).
Sales tax is left out everywhere. Cancelled orders are left out of sales.
"""
import logging
from datetime import date
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.analytics import _rows, connected_stores
from app.auth import require_admin
from app.availability import line_units_sql
from app.database import get_db
from app.dropship_auto import _PLACED, _SHIPPED, _ensure as _ensure_jobs

log = logging.getLogger(__name__)
router = APIRouter(prefix="/dropship-analytics", tags=["admin-dropship-analytics"], dependencies=[Depends(require_admin)])

ORDERED = "('placed', 'review_tracking', 'done')"          # the distributor has our order
ATTENTION = "('problem', 'held', 'return_needed', 'review_shipping')"

# The quote the page saved before ordering is JSON text; a number that is not a number must never break the report.
_NUM = "'^-?[0-9]+([.][0-9]+)?$'"


def _qnum(path: str) -> str:
    return (
        f"(select case when v ~ {_NUM} then v::numeric end from (select case when j.quote like '{{%' then j.quote::jsonb #>> '{path}' end as v) x)"
    )


def _has(db: Session, table: str) -> bool:
    return bool(db.execute(text("select to_regclass(:t) is not null"), {"t": f"public.{table}"}).scalar())


def _base_sql(channel: str, with_invoices: bool) -> str:
    """One row per drop ship job of the channel with the order's money and the job's cost, in the same columns for both channels."""
    if channel == "ebay":
        order_join = (
            "left join ebay_orders o on o.ebay_order_id = j.ebay_order_id "
            "left join lateral (select sum(l.quantity * coalesce(l.unit_price, 0)) as items, sum(coalesce(l.fees, 0)) as fees, "
            f"sum({line_units_sql('l')}) as units, min(l.sale_date) as first_sale from ebay_order_lines l where l.ebay_order_id = j.ebay_order_id) ls on true"
        )
        cols = (
            "lower(coalesce(j.store, o.store)) as store, coalesce(ls.first_sale, o.created_at_ebay, j.created_at)::date as day, "
            "coalesce(o.cancelled, false) as cancelled, coalesce(ls.items, 0) as items, coalesce(ls.units, 0) as units, coalesce(ls.fees, 0) as fees, "
            "coalesce(o.shipping_charged, 0) as ship_in, coalesce(o.refund_total, 0) as refunds, upper(o.buyer_state) as buyer_state"
        )
    else:
        order_join = (
            "left join amazon_orders o on 'amazon:' || o.amazon_order_id = j.ebay_order_id "
            "left join lateral (select sum(l.quantity * coalesce(l.unit_price, 0)) as items, sum(coalesce(l.fees, 0)) as fees, "
            "sum(l.quantity * coalesce(l.pieces_per_sale, 1)) as units, sum(coalesce(l.refund_total, 0)) as refunds, min(l.sale_date) as first_sale "
            "from amazon_order_lines l where l.amazon_order_id = o.amazon_order_id and l.account = o.account) ls on true"
        )
        cols = (
            "lower(coalesce(j.store, o.account)) as store, coalesce(ls.first_sale, o.created_at_amazon, j.created_at)::date as day, "
            "coalesce(o.cancelled, false) as cancelled, coalesce(ls.items, 0) as items, coalesce(ls.units, 0) as units, coalesce(ls.fees, 0) as fees, "
            "coalesce(o.shipping_charged, 0) as ship_in, coalesce(ls.refunds, 0) as refunds, upper(o.buyer_state) as buyer_state"
        )
    ref = "j.ebay_order_id" if channel == "ebay" else "regexp_replace(j.ebay_order_id, '^amazon:', '')"
    inv = (
        "left join lateral (select sum(si.invoice_amount) as inv, sum(si.item_amount) as item, sum(si.special_charges) as spec "
        "from supplier_invoices si where si.supplier = 'autodist' and j.supplier_order is not null and si.order_number = j.supplier_order "
        "and (j.supplier_mode is null or si.mode = j.supplier_mode)) iv on true"
        if with_invoices
        else "left join lateral (select null::numeric as inv, null::numeric as item, null::numeric as spec) iv on true"
    )
    return f"""
    select j.id, {ref} as ref, j.stage, j.po_id, j.supplier_order, j.ship_method, j.ship_service, j.problem, j.created_at,
           {_PLACED} as placed_at, {_SHIPPED} as shipped_at,
           {cols},
           o.buyer_country as buyer_country, po.vendor,
           (j.stage in {ORDERED}) as ordered,
           case when iv.inv is not null then iv.inv when {_qnum('{totals,invoice_total}')} is not null then {_qnum('{totals,invoice_total}')} else po.parts end as cost,
           case when iv.inv is not null then 'invoice' when {_qnum('{totals,invoice_total}')} is not null then 'quote' when po.parts is not null then 'po' end as cost_src,
           coalesce(iv.item, {_qnum('{totals,sales_amount}')}, po.parts) as parts_cost,
           coalesce(iv.spec, {_qnum('{totals,special_charge}')}) as ship_cost
      from dropship_jobs j
      {order_join}
      left join lateral (select sum(pl.quantity * pl.rate) as parts, max(h.vendor_name) as vendor
                           from po_headers h join po_lines pl on pl.po_id = h.id where h.id = j.po_id and h.status <> 'cancelled') po on true
      {inv}
     where j.channel = :ch
    """


def _scope(channel: str, store: Optional[str], start, end, connected: list[str]) -> tuple[str, dict]:
    """Filter on the base rows (alias b). Same store / date rules as the channel's own analytics."""
    w = ["(cast(:store as text) is null or b.store = cast(:store as text))"]
    p: dict[str, Any] = {"ch": channel, "store": store, "start": start, "end": end}
    if channel == "ebay":
        w.append("b.store = any(cast(:connected as text[]))")   # only stores connected on the Live listings screen, like the eBay tab
        p["connected"] = connected
    w.append("(cast(:start as date) is null or b.day >= cast(:start as date))")
    w.append("(cast(:end as date) is null or b.day <= cast(:end as date))")
    return " and ".join(w), p


# A job that is on the drop ship road at all (taken off it = 'dismissed'), and the three subsets the numbers are drawn from.
_ACTIVE = "b.stage <> 'dismissed'"
_SOLD = "b.stage <> 'dismissed' and not b.cancelled"                       # sales
_COSTED = "b.ordered and not b.cancelled and b.cost is not null"          # margin
_MARGIN = "(b.items + b.ship_in - b.refunds - b.fees - b.cost)"
_HRS = "extract(epoch from ({a} - {b})) / 3600.0"


def _hours(later: str, earlier: str) -> str:
    return f"case when {later} is not null and {earlier} is not null and {later} >= {earlier} then {_HRS.format(a=later, b=earlier)} end"


@router.get("/overview")
def overview(
    channel: str = Query("ebay", pattern="^(ebay|amazon)$"),
    store: Optional[str] = Query(default=None, max_length=80),
    start: Optional[date] = None,
    end: Optional[date] = None,
    db: Session = Depends(get_db),
):
    _ensure_jobs(db)
    store = (store or "").strip().lower() or None
    if store in ("all", "__all__"):
        store = None
    if channel == "ebay" and not _has(db, "ebay_orders"):
        raise HTTPException(409, "The eBay order tables don't exist yet.")
    if channel == "amazon" and not _has(db, "amazon_orders"):
        raise HTTPException(409, "The Amazon order tables don't exist yet.")

    base = _base_sql(channel, _has(db, "supplier_invoices"))
    where, p = _scope(channel, store, start, end, connected_stores(db) if channel == "ebay" else [])
    B = f"with b as ({base}) "

    def q(sql: str, extra: Optional[dict] = None) -> list[dict]:
        return _rows(db, B + sql, {**p, **(extra or {})})

    kpi = q(
        f"""select count(*) as jobs,
                   count(*) filter (where b.stage = 'dismissed') as taken_off,
                   count(*) filter (where {_ACTIVE}) as orders,
                   count(*) filter (where {_SOLD}) as live_orders,
                   count(*) filter (where {_ACTIVE} and b.cancelled) as cancelled_orders,
                   coalesce(sum(b.units) filter (where {_SOLD}), 0) as units,
                   coalesce(sum(b.items) filter (where {_SOLD}), 0) as items,
                   coalesce(sum(b.ship_in) filter (where {_SOLD}), 0) as shipping_collected,
                   coalesce(sum(b.refunds) filter (where {_SOLD}), 0) as refunds,
                   coalesce(sum(b.fees) filter (where {_SOLD}), 0) as fees,
                   count(*) filter (where {_ACTIVE} and b.stage = 'done') as shipped,
                   count(*) filter (where {_ACTIVE} and b.ordered) as ordered,
                   count(*) filter (where {_ACTIVE} and b.stage in ('problem')) as problems,
                   count(*) filter (where {_ACTIVE} and b.stage = 'held') as held,
                   count(*) filter (where {_ACTIVE} and b.stage = 'return_needed') as return_needed,
                   count(*) filter (where {_ACTIVE} and b.stage in ('review_shipping', 'review_po', 'po_confirmed', 'review_quote', 'placing')) as to_order,
                   count(*) filter (where {_ACTIVE} and b.stage in ('placed', 'review_tracking')) as in_transit,
                   count(*) filter (where {_COSTED}) as costed_orders,
                   count(*) filter (where {_ACTIVE} and b.ordered and not b.cancelled and b.cost is null) as uncosted_orders,
                   coalesce(sum(b.items) filter (where {_COSTED}), 0) as m_items,
                   coalesce(sum(b.ship_in) filter (where {_COSTED}), 0) as m_shipping,
                   coalesce(sum(b.refunds) filter (where {_COSTED}), 0) as m_refunds,
                   coalesce(sum(b.fees) filter (where {_COSTED}), 0) as m_fees,
                   coalesce(sum(b.cost) filter (where {_COSTED}), 0) as m_cost,
                   coalesce(sum(b.parts_cost) filter (where {_COSTED}), 0) as m_parts,
                   coalesce(sum(b.ship_cost) filter (where {_COSTED}), 0) as m_ship_cost,
                   count(*) filter (where {_COSTED} and b.ship_cost is not null) as ship_cost_known,
                   coalesce(sum({_MARGIN}) filter (where {_COSTED}), 0) as margin,
                   count(*) filter (where {_COSTED} and {_MARGIN} < 0) as loss_orders,
                   coalesce(sum({_MARGIN}) filter (where {_COSTED} and {_MARGIN} < 0), 0) as loss_total,
                   count(*) filter (where {_COSTED} and b.cost_src = 'invoice') as src_invoice,
                   count(*) filter (where {_COSTED} and b.cost_src = 'quote') as src_quote,
                   count(*) filter (where {_COSTED} and b.cost_src = 'po') as src_po,
                   avg({_hours('b.placed_at', 'b.created_at')}) filter (where {_ACTIVE}) as avg_h_to_order,
                   percentile_cont(0.5) within group (order by {_hours('b.placed_at', 'b.created_at')}) filter (where {_ACTIVE}) as med_h_to_order,
                   avg({_hours('b.shipped_at', 'b.placed_at')}) filter (where {_ACTIVE}) as avg_h_supplier_ship,
                   percentile_cont(0.5) within group (order by {_hours('b.shipped_at', 'b.placed_at')}) filter (where {_ACTIVE}) as med_h_supplier_ship,
                   avg({_hours('b.shipped_at', 'b.created_at')}) filter (where {_ACTIVE}) as avg_h_total,
                   percentile_cont(0.5) within group (order by {_hours('b.shipped_at', 'b.created_at')}) filter (where {_ACTIVE}) as med_h_total,
                   count(*) filter (where {_ACTIVE} and {_hours('b.shipped_at', 'b.created_at')} <= 24) as shipped_24h,
                   count(*) filter (where {_ACTIVE} and {_hours('b.shipped_at', 'b.created_at')} <= 48) as shipped_48h,
                   count(*) filter (where {_ACTIVE} and {_hours('b.shipped_at', 'b.created_at')} is not null) as shipped_known,
                   min(b.day) filter (where {_ACTIVE}) as first_date, max(b.day) filter (where {_ACTIVE}) as last_date
              from b where {where}"""
    )[0]

    by_store = q(
        f"""select b.store,
                   count(*) filter (where {_ACTIVE}) as orders,
                   coalesce(sum(b.units) filter (where {_SOLD}), 0) as units,
                   coalesce(sum(b.items) filter (where {_SOLD}), 0) as items,
                   coalesce(sum(b.refunds) filter (where {_SOLD}), 0) as refunds,
                   count(*) filter (where {_ACTIVE} and b.ordered) as ordered,
                   count(*) filter (where {_ACTIVE} and b.stage = 'done') as shipped,
                   count(*) filter (where {_ACTIVE} and b.stage in ('problem', 'held', 'return_needed')) as stuck,
                   count(*) filter (where {_COSTED}) as costed_orders,
                   coalesce(sum(b.items + b.ship_in) filter (where {_COSTED}), 0) as m_sales,
                   coalesce(sum(b.cost) filter (where {_COSTED}), 0) as m_cost,
                   coalesce(sum({_MARGIN}) filter (where {_COSTED}), 0) as margin
              from b where {where} group by b.store order by items desc"""
    )

    monthly = q(
        f"""select to_char(date_trunc('month', b.day), 'YYYY-MM') as month, b.store,
                   count(*) filter (where {_ACTIVE}) as orders,
                   coalesce(sum(b.items) filter (where {_SOLD}), 0) as items,
                   coalesce(sum(b.refunds) filter (where {_SOLD}), 0) as refunds,
                   coalesce(sum(b.cost) filter (where {_COSTED}), 0) as m_cost,
                   coalesce(sum({_MARGIN}) filter (where {_COSTED}), 0) as margin
              from b where {where} and {_ACTIVE} group by 1, 2 order by 1, 2"""
    )

    stages = q(f"select b.stage, count(*) as orders from b where {where} group by b.stage order by orders desc")

    suppliers = q(
        f"""select coalesce(nullif(b.vendor, ''), 'No PO yet') as supplier,
                   count(*) filter (where {_ACTIVE}) as orders,
                   count(*) filter (where {_COSTED}) as costed_orders,
                   coalesce(sum(b.cost) filter (where {_COSTED}), 0) as m_cost,
                   coalesce(sum(b.parts_cost) filter (where {_COSTED}), 0) as m_parts,
                   coalesce(sum(b.ship_cost) filter (where {_COSTED}), 0) as m_ship_cost,
                   coalesce(sum({_MARGIN}) filter (where {_COSTED}), 0) as margin,
                   avg({_hours('b.placed_at', 'b.created_at')}) filter (where {_ACTIVE}) as avg_h_to_order,
                   avg({_hours('b.shipped_at', 'b.placed_at')}) filter (where {_ACTIVE}) as avg_h_supplier_ship,
                   count(*) filter (where {_ACTIVE} and b.stage in ('problem', 'held', 'return_needed')) as stuck
              from b where {where} and {_ACTIVE} group by 1 order by orders desc limit 12"""
    )

    methods = q(
        f"""select coalesce(nullif(b.ship_method, ''), 'Not chosen yet') as method,
                   count(*) filter (where {_ACTIVE}) as orders,
                   coalesce(sum(b.ship_cost) filter (where {_COSTED}), 0) as ship_cost,
                   count(*) filter (where {_COSTED} and b.ship_cost is not null) as ship_cost_known,
                   coalesce(sum(b.ship_in) filter (where {_COSTED} and b.ship_cost is not null), 0) as ship_collected
              from b where {where} and {_ACTIVE} group by 1 order by orders desc limit 10"""
    )

    buyer_service = q(
        f"""select coalesce(nullif(b.ship_service, ''), 'Not given') as service, count(*) as orders
              from b where {where} and {_ACTIVE} group by 1 order by orders desc limit 8"""
    )

    weekday = q(
        f"""select extract(dow from b.day)::int as dow, count(*) as orders, coalesce(sum(b.items) filter (where {_SOLD}), 0) as items
              from b where {where} and {_ACTIVE} group by 1 order by 1"""
    )

    states = q(
        f"""select b.buyer_state as state, count(*) as orders, coalesce(sum(b.items) filter (where {_SOLD}), 0) as items
              from b where {where} and {_ACTIVE} and b.buyer_state is not null and coalesce(b.buyer_country, 'United States') in ('United States', 'US')
              group by 1 order by items desc limit 51"""
    )

    # Orders that cost more than they brought in, and the ones that were slowest. Always the same filters as the numbers above.
    losses = q(
        f"""select b.ref, b.store, b.day, b.stage, b.items + b.ship_in as sales, b.refunds, b.fees, b.cost, b.cost_src, {_MARGIN} as margin
              from b where {where} and {_COSTED} and {_MARGIN} < 0 order by {_MARGIN} asc limit 10"""
    )
    recent = q(
        f"""select b.ref, b.store, b.day, b.stage, b.units, b.items + b.ship_in as sales, b.refunds, b.fees, b.cost, b.cost_src, b.vendor,
                   b.ship_method, b.cancelled,
                   case when {_COSTED} then {_MARGIN} end as margin,
                   {_hours('b.placed_at', 'b.created_at')} as h_to_order, {_hours('b.shipped_at', 'b.created_at')} as h_total
              from b where {where} and {_ACTIVE} order by b.day desc, b.id desc limit 40"""
    )
    # Needs a person right now: not limited by the dates, so nothing stuck hides outside the range.
    attention = _rows(
        db,
        B
        + f"""select b.ref, b.store, b.stage, b.problem, b.created_at, b.day
                from b where b.stage in {ATTENTION} and (cast(:store as text) is null or b.store = cast(:store as text))
                {"and b.store = any(cast(:connected as text[]))" if channel == "ebay" else ""}
                order by b.created_at asc limit 15""",
        {k: v for k, v in p.items() if k in ("ch", "store", "connected")},
    )

    items = _top_items(db, channel, p)
    share = _channel_share(db, channel, store, start, end, p.get("connected") or [])

    return {
        "channel": channel, "store": store, "start": start, "end": end,
        "kpi": kpi, "by_store": by_store, "monthly": monthly, "stages": stages, "suppliers": suppliers,
        "methods": methods, "buyer_service": buyer_service, "weekday": weekday, "states": states,
        "losses": losses, "recent": recent, "attention": attention, "items": items, "share": share,
    }


def _top_items(db: Session, channel: str, p: dict) -> dict:
    """Best sellers among the drop shipped lines. Parts cost of a line = the PO's cost of that product, split across lines of the same
    product in the order; the margin here is therefore PARTS margin (no shipping, fees or refunds)."""
    if channel == "ebay":
        frm = (
            "from dropship_jobs j join ebay_order_lines l on l.ebay_order_id = j.ebay_order_id "
            "left join ebay_orders o on o.ebay_order_id = j.ebay_order_id "
            "left join lateral (select count(*) as n from ebay_order_lines l2 where l2.ebay_order_id = l.ebay_order_id and l2.product_id is not distinct from l.product_id) pn on true"
        )
        key, title, label = "l.ebay_item_id", "max(l.title)", "max(l.custom_label)"
        store, day = "lower(coalesce(j.store, o.store))", "coalesce(l.sale_date, o.created_at_ebay, j.created_at)::date"
        units = line_units_sql("l")
        cancelled = "coalesce(o.cancelled, false)"
    else:
        frm = (
            "from dropship_jobs j join amazon_order_lines l on 'amazon:' || l.amazon_order_id = j.ebay_order_id "
            "left join amazon_orders o on o.id = l.order_pk "
            "left join lateral (select count(*) as n from amazon_order_lines l2 where l2.order_pk = l.order_pk and l2.product_id is not distinct from l.product_id) pn on true"
        )
        key, title, label = "coalesce(l.asin, l.sku)", "max(l.title)", "max(l.sku)"
        store, day = "lower(coalesce(j.store, o.account))", "coalesce(l.sale_date, o.created_at_amazon, j.created_at)::date"
        units = "l.quantity * coalesce(l.pieces_per_sale, 1)"
        cancelled = "coalesce(o.cancelled, false)"
    flt = (
        f"j.channel = :ch and j.stage <> 'dismissed' and not {cancelled} and {key} is not null "
        f"and (cast(:store as text) is null or {store} = cast(:store as text)) "
        + (f"and {store} = any(cast(:connected as text[])) " if channel == "ebay" else "")
        + f"and (cast(:start as date) is null or {day} >= cast(:start as date)) and (cast(:end as date) is null or {day} <= cast(:end as date))"
    )
    sql = f"""
        select {key} as item, {title} as title, {label} as label,
               sum({units}) as units, sum(l.quantity * coalesce(l.unit_price, 0)) as revenue, count(distinct j.id) as orders,
               coalesce(sum(pc.c / greatest(pn.n, 1)) filter (where j.stage in {ORDERED} and pc.c is not null), 0) as parts_cost,
               coalesce(sum(l.quantity * coalesce(l.unit_price, 0) - pc.c / greatest(pn.n, 1)) filter (where j.stage in {ORDERED} and pc.c is not null), 0) as parts_margin,
               count(*) filter (where j.stage in {ORDERED} and pc.c is not null) as costed_lines
          {frm}
          left join lateral (select sum(pl.quantity * pl.rate) as c from po_lines pl join po_headers h on h.id = pl.po_id and h.status <> 'cancelled'
                              where pl.po_id = j.po_id and pl.product_id = l.product_id) pc on true
         where {flt} group by {key} order by %s desc limit 12"""
    keep = {k: v for k, v in p.items() if k in ("ch", "store", "start", "end", "connected")}
    return {"by_revenue": _rows(db, sql % "revenue", keep), "by_units": _rows(db, sql % "units", keep), "by_margin": _rows(db, sql % "parts_margin", keep)}


def _channel_share(db: Session, channel: str, store: Optional[str], start, end, connected: list[str]) -> dict:
    """The whole channel for the same filters, so the page can say what share of sales is drop shipped. Never fails the report."""
    try:
        if channel == "ebay":
            if not _has(db, "analytics_ebay_orders"):
                return {"total": [], "available": False}
            rows = _rows(
                db,
                "select lower(o.store) as store, count(*) as orders, coalesce(sum(o.net_sales), 0) as net_sales from analytics_ebay_orders o "
                "where lower(o.store) = any(cast(:c as text[])) and (cast(:s as text) is null or lower(o.store) = cast(:s as text)) "
                "and (cast(:a as date) is null or o.sale_date >= cast(:a as date)) and (cast(:e as date) is null or o.sale_date <= cast(:e as date)) group by 1",
                {"c": connected, "s": store, "a": start, "e": end},
            )
        else:
            if not _has(db, "amazon_analytics_daily"):
                return {"total": [], "available": False}
            rows = _rows(
                db,
                "select lower(account) as store, coalesce(sum(orders), 0) as orders, coalesce(sum(revenue - refunds), 0) as net_sales from amazon_analytics_daily "
                "where (cast(:s as text) is null or lower(account) = cast(:s as text)) and (cast(:a as date) is null or day >= cast(:a as date)) "
                "and (cast(:e as date) is null or day <= cast(:e as date)) group by 1",
                {"s": store, "a": start, "e": end},
            )
        return {"total": rows, "available": True}
    except Exception:
        db.rollback()
        log.exception("could not read the channel totals for the drop ship share")
        return {"total": [], "available": False}
